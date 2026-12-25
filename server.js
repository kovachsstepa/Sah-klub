const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const CLUB_PASSWORD = process.env.CLUB_PASSWORD || 'skakac2026';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin2026';

const TIME_CONTROLS = new Array(
  { id: '1+0', label: '1+0', min: 1, inc: 0 },
  { id: '3+0', label: '3+0', min: 3, inc: 0 },
  { id: '3+2', label: '3+2', min: 3, inc: 2 },
  { id: '5+0', label: '5+0', min: 5, inc: 0 },
  { id: '5+3', label: '5+3', min: 5, inc: 3 },
  { id: '10+0', label: '10+0', min: 10, inc: 0 },
  { id: '10+5', label: '10+5', min: 10, inc: 5 },
  { id: '15+10', label: '15+10', min: 15, inc: 10 },
  { id: 'none', label: 'Bez sata', min: 0, inc: 0 }
);

const users = new Map();
const socketToUser = new Map();
const games = new Map();
const challenges = new Map();
const alerts = new Array();
const clubH2HStore = new Map();

let nextId = 1;

let tournament = {
  active: false,
  format: 'swiss',
  tcId: '5+3',
  round: 0,
  totalRounds: 5,
  players: {},
  pairings: new Array(),
  rrSchedule: new Array(),
  roundHistory: new Array()
};

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

function getTc(id) {
  return TIME_CONTROLS.find((t) => t.id === id) || TIME_CONTROLS.at(4);
}

function nowTime() {
  return new Date().toLocaleTimeString('sr-RS', { hour12: false });
}

function normPlayerKey(name) {
  return String(name || '')
    .toLocaleLowerCase('sr')
    .replace(/[^\p{L}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function h2hPairKey(n1, n2) {
  const a = normPlayerKey(n1);
  const b = normPlayerKey(n2);
  return a < b ? `${a}||${b}` : `${b}||${a}`;
}

function recordClubH2H(whiteName, blackName, result) {
  if (result !== '1-0' && result !== '0-1' && result !== '1/2-1/2') return;
  const w = normPlayerKey(whiteName);
  const b = normPlayerKey(blackName);
  if (!w || !b || w === b) return;
  const key = h2hPairKey(w, b);
  const p1 = w < b ? w : b;
  const p2 = w < b ? b : w;
  const entry = clubH2HStore.get(key) || { p1, p2, w1: 0, w2: 0, draws: 0 };
  if (result === '1/2-1/2') entry.draws += 1;
  else if ((result === '1-0' && w === entry.p1) || (result === '0-1' && b === entry.p1)) entry.w1 += 1;
  else entry.w2 += 1;
  clubH2HStore.set(key, entry);
}

function getH2HForPlayer(playerName) {
  const me = normPlayerKey(playerName);
  const out = {};
  if (!me) return out;
  for (const entry of clubH2HStore.values()) {
    if (entry.p1 === me) {
      out[entry.p2] = { wins: entry.w1, losses: entry.w2, draws: entry.draws };
    } else if (entry.p2 === me) {
      out[entry.p1] = { wins: entry.w2, losses: entry.w1, draws: entry.draws };
    }
  }
  return out;
}

function emitH2HSync(playerName) {
  const u = users.get(playerName);
  if (u && u.socketId) {
    io.to(u.socketId).emit('h2h:sync', getH2HForPlayer(playerName));
  }
}

function pushAlert(text) {
  alerts.unshift({ time: nowTime(), text });
  if (alerts.length > 80) alerts.pop();
  for (const u of users.values()) {
    if (u.isAdmin && u.socketId) {
      io.to(u.socketId).emit('admin:alerts', alerts);
    }
  }
}

function computeStandings() {
  const list = Object.values(tournament.players);
  return list
    .map((p) => {
      const oppScores = p.opponents
        .map((opp) => (tournament.players[opp] ? tournament.players[opp].score : 0))
        .sort((x, y) => x - y);

      const buchholz = oppScores.reduce((sum, s) => sum + s, 0);
      const buchholzCut1 =
        oppScores.length > 1 ? buchholz - oppScores.at(0) : buchholz;
      const buchholzMedian =
        oppScores.length > 2
          ? buchholz - oppScores.at(0) - oppScores.at(oppScores.length - 1)
          : 0;
      const wins = p.wins || 0;

      return {
        name: p.name,
        score: p.score,
        buchholzCut1,
        buchholz,
        buchholzMedian,
        wins,
        played: p.opponents.length
      };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.buchholzCut1 - a.buchholzCut1 ||
        b.buchholz - a.buchholz ||
        b.buchholzMedian - a.buchholzMedian ||
        b.wins - a.wins ||
        a.name.localeCompare(b.name, 'sr')
    );
}

function broadcastLobby() {
  const online = Array.from(users.values())
    .filter((u) => u.socketId)
    .map((u) => ({
      name: u.name,
      inGame: Boolean(u.gameId),
      inTournament: Boolean(tournament.players[u.name])
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const openChallenges = Array.from(challenges.values());
  const tSummary = {
    active: tournament.active,
    format: tournament.format,
    tcId: tournament.tcId,
    round: tournament.round,
    totalRounds: tournament.totalRounds,
    standings: computeStandings(),
    pairings: tournament.pairings,
    roundHistory: Array.isArray(tournament.roundHistory) ? tournament.roundHistory : new Array()
  };
  const activeGames = Array.from(games.values())
    .filter((g) => g && g.status === 'active')
    .map((g) => ({
      id: g.id,
      white: g.white,
      black: g.black
    }));

  io.emit('lobby:update', { online, challenges: openChallenges, tournament: tSummary, activeGames });
  io.emit('lobby:games', activeGames);
}

function gamePayload(g) {
  return {
    id: g.id,
    white: g.white,
    black: g.black,
    fen: g.fen,
    turn: g.turn,
    tc: g.tc,
    whiteMs: g.whiteMs,
    blackMs: g.blackMs,
    lastTick: g.lastTick,
    plyCount: g.plyCount || 0,
    firstMoveDeadline: g.plyCount === 0 ? g.firstMoveDeadline : null,
    tournament: g.tournament,
    status: g.status,
    result: g.result,
    reason: g.reason
  };
}

function createGame(white, black, tcId, isTournament) {
  const chess = new Chess();
  const tc = getTc(tcId);
  const startMs = tc.min * 60 * 1000;
  const now = Date.now();
  const g = {
    id: 'G' + nextId++,
    white,
    black,
    fen: chess.fen(),
    turn: 'w',
    tc,
    initialWhiteMs: startMs,
    whiteMs: startMs,
    blackMs: startMs,
    lastTick: now,
    plyCount: 0,
    firstMoveDeadline: isTournament ? null : now + 40000,
    tournament: isTournament,
    status: 'active',
    result: null,
    reason: null
  };
  games.set(g.id, g);
  if (users.get(white)) users.get(white).gameId = g.id;
  if (users.get(black)) users.get(black).gameId = g.id;

  const payload = gamePayload(g);
  for (const name of new Array(white, black)) {
    const u = users.get(name);
    if (u && u.socketId) io.to(u.socketId).emit('game:state', payload);
  }
  return g;
}

function recordTournamentResult(white, black, result) {
  const pw = tournament.players[white];
  const pb = tournament.players[black];
  if (!pw || !pb) return;
  if (result === '1-0') {
    pw.score += 1;
    pw.wins = (pw.wins || 0) + 1;
  } else if (result === '0-1') {
    pb.score += 1;
    pb.wins = (pb.wins || 0) + 1;
  } else if (result === '1/2-1/2') {
    pw.score += 0.5;
    pb.score += 0.5;
  }
  const pair = tournament.pairings.find(
    (x) => x.white === white && x.black === black && !x.result
  );
  if (pair) pair.result = result;
}

function finishGame(g, result, reason) {
  if (g.status !== 'active') return;
  g.status = 'ended';
  g.result = result;
  g.reason = reason;
  g.firstMoveDeadline = null;
  io.to(`watch:${g.id}`).emit('watch:state', gamePayload(g));

  if (result !== '0-0') {
    recordClubH2H(g.white, g.black, result);
  }

  if (g.tournament) {
    recordTournamentResult(g.white, g.black, result);
    if (!Array.isArray(tournament.roundHistory)) tournament.roundHistory = new Array();
    const rNum = Number(tournament.round) || 1;
    let bucket = tournament.roundHistory.find((r) => r.round === rNum);
    if (!bucket) {
      bucket = { round: rNum, games: new Array() };
      tournament.roundHistory.push(bucket);
      tournament.roundHistory.sort((a, b) => a.round - b.round);
    }
    const idx = bucket.games.findIndex((x) => x.white === g.white && x.black === g.black);
    const entry = { white: g.white, black: g.black, result: String(result) };
    if (idx >= 0) bucket.games.splice(idx, 1, entry);
    else bucket.games.push(entry);
  }

  for (const name of new Array(g.white, g.black)) {
    const u = users.get(name);
    if (!u) continue;
    const isLoser =
      !g.tournament &&
      result !== '0-0' &&
      ((result === '1-0' && name === g.black) ||
        (result === '0-1' && name === g.white) ||
        result === '1/2-1/2');
    u.gameId = null;
    u.mustCloseBoard = isLoser;
    if (u.socketId) io.to(u.socketId).emit('game:state', gamePayload(g));
    emitH2HSync(name);
  }
  games.delete(g.id);
  broadcastLobby();
}

setInterval(() => {
  const now = Date.now();
  for (const g of Array.from(games.values())) {
    if (!g || g.status !== 'active') continue;

    if ((g.plyCount || 0) === 0) {
      g.lastTick = now;
      if (typeof g.initialWhiteMs === 'number') {
        g.whiteMs = g.initialWhiteMs;
      }
      if (!g.tournament && g.firstMoveDeadline && now >= g.firstMoveDeadline) {
        finishGame(g, '0-0', 'Isteklo 40 sekundi za prvi potez (0-0)');
      }
      continue;
    }

    if (g.tc.min === 0) continue;
    const elapsed = now - g.lastTick;
    const remaining = (g.turn === 'w' ? g.whiteMs : g.blackMs) - elapsed;
    if (remaining <= 0) {
      if (g.turn === 'w') {
        g.whiteMs = 0;
        finishGame(g, '0-1', 'Isteklo vreme belom');
      } else {
        g.blackMs = 0;
        finishGame(g, '1-0', 'Isteklo vreme crnom');
      }
    }
  }
}, 250);

function buildRoundRobin(names) {
  const list = names.slice();
  if (list.length % 2 === 1) list.push(null);
  const rounds = new Array();
  const n = list.length;
  for (let r = 0; r < n - 1; r++) {
    const pairs = new Array();
    for (let i = 0; i < n / 2; i++) {
      const a = list.at(i);
      const b = list.at(n - 1 - i);
