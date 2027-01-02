const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.get('/lobby-bg.png', (req, res) => res.sendFile(path.join(__dirname, 'lobby-bg.png.')));
app.get('/manifest.json', (req, res) => res.sendFile(path.join(__dirname, 'manifest.json')));
app.get('/sw.js', (req, res) => res.sendFile(path.join(__dirname, 'sw.js')));
app.get('/icon-192.png', (req, res) => res.sendFile(path.join(__dirname, 'icon-192.png')));
app.get('/icon-512.png', (req, res) => res.sendFile(path.join(__dirname, 'icon-512.png')));
app.get('/index.html', (req, res) => res.redirect('/'));



const CLUB_PASSWORD = process.env.CLUB_PASSWORD || 'skakac2026';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin2026';

const TIME_CONTROLS = new Array(
  { id: '5+0', label: '5+0', min: 5, inc: 0 },
  { id: '5+3', label: '5+3', min: 5, inc: 3 },
  { id: '10+0', label: '10+0', min: 10, inc: 0 },
  { id: '10+3', label: '10+3', min: 10, inc: 3 },
  { id: '15+0', label: '15+0', min: 15, inc: 0 },
  { id: '15+10', label: '15+10', min: 15, inc: 10 },
  { id: '25+10', label: '25+10', min: 25, inc: 10 },
  { id: '60+30', label: '60+30', min: 60, inc: 30 },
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
const LATIN_WORD_MIN3_RE = /^[a-zA-ZčćžšđČĆŽŠĐ]{3,}$/;

function validateFullName(rawName) {
  const parts = String(rawName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length < 2) return null;
  if (!parts.every((p) => LATIN_WORD_MIN3_RE.test(p))) return null;
  return parts
    .map((p) => p.toLocaleLowerCase('sr'))
    .join(' ');
}

const DISCONNECT_GRACE_MS = 60 * 1000;

let tournamentReg = {
  open: false,
  title: '',
  startAt: null,
  tcId: '5+3',
  format: 'swiss',
  totalRounds: 5,
  entries: new Map()
};

function getRegSummary() {
  const list = Array.from(tournamentReg.entries.values())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'sr'));
  return {
    open: tournamentReg.open,
    title: tournamentReg.title,
    startAt: tournamentReg.startAt,
    tcId: tournamentReg.tcId,
    format: tournamentReg.format,
    totalRounds: tournamentReg.totalRounds,
    players: list
  };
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
        seed: p.seed || 0,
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
        (a.seed || 0) - (b.seed || 0) ||
        a.name.localeCompare(b.name, 'sr')
    );
}

function broadcastLobby() {
  const online = Array.from(users.values())
    .filter((u) => u.socketId)
    .map((u) => ({
      name: u.name,
      inGame: Boolean(u.gameId),
   inTournament: Boolean(tournament && tournament.active && tournament.players && tournament.players[u.name])

    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sr'));

  const openChallenges = Array.from(challenges.values());
  const tSummary = {
    active: tournament.active,
    title: tournament.title || '',
    startedAt: tournament.startedAt || null,
    nextRoundAt: tournament.nextRoundAt || null,
    players: tournament.players || {},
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
      black: g.black,
            watchBlocked: Boolean(g.watchBlocked),

    }));

  for (const u of users.values()) {
    if (u.socketId) {
      io.to(u.socketId).emit('lobby:update', {
        online,
        challenges: openChallenges,
        tournament: tSummary,
        tournamentReg: getRegSummary(),
        activeGames,
        h2h: getH2HForPlayer(u.name)
      });
    }
  }
  io.emit('lobby:games', activeGames);
}
function gamePayload(g) {
  const now = Date.now();
  const isFirst = (g.plyCount || 0) === 0;
  return {
    id: g.id,
    white: g.white,
    black: g.black,
    watchBlocked: Boolean(g.watchBlocked),

    fen: g.fen,
    turn: g.turn,
    tc: g.tc,
    whiteMs: g.status === 'active' && !isFirst && g.turn === 'w' ? Math.max(0, g.whiteMs - Math.max(0, now - (g.lastTick || now))) : g.whiteMs,
    blackMs: g.status === 'active' && !isFirst && g.turn === 'b' ? Math.max(0, g.blackMs - Math.max(0, now - (g.lastTick || now))) : g.blackMs,
    plyCount: g.plyCount || 0,
    firstMoveLeftMs: isFirst && g.firstMoveDeadline ? Math.max(0, g.firstMoveDeadline - now) : 0,
    hasFirstMoveLimit: Boolean(isFirst && g.firstMoveDeadline),
    tournament: g.tournament,
    status: g.status,
    result: g.result,
    reason: g.reason,
    fenHistory: Array.isArray(g.fenHistory) ? g.fenHistory : [g.fen],
        pgn: (() => {
      const c = new Chess();
      for (const san of (Array.isArray(g.moves) ? g.moves : [])) {
        try { c.move(san); } catch (_) {}
      }
      return c.pgn({ maxWidth: 0, newline: ' ' }).replace(/\[.*?\]\s*/g, '').trim();
    })(),

    drawOfferBy: g.drawOfferBy || null,
    legalMoves: g.status === 'active' ? new Chess(g.fen).moves({ verbose: true }).map((m) => m.from + m.to) : []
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
    fenHistory: [chess.fen()],
        moves: [],

    turn: 'w',
    tc,
    initialWhiteMs: startMs,
    whiteMs: startMs,
    blackMs: startMs,
          lastTick: now,
    plyCount: 0,
    firstMoveDeadline: null,
  

    tournament: isTournament,
    status: 'active',
    result: null,
    reason: null
  };
  games.set(g.id, g);
  for (const activeG of games.values()) {
    if (!activeG || !activeG.watchers) continue;
    let changed = false;
    if (activeG.watchers.delete(white)) changed = true;
    if (activeG.watchers.delete(black)) changed = true;
    if (changed) {
      const list = Array.from(activeG.watchers);
      for (const n of [activeG.white, activeG.black]) {
        const usr = users.get(n);
        if (usr && usr.socketId) {
          io.to(usr.socketId).emit('game:watchers', { gameId: activeG.id, watchers: list });
        }
      }
    }
  }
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
    const stillActive = Array.from(games.values()).some((x) => x && x.tournament && x.status === 'active');
    const maxRounds = tournament.format === 'rr' ? (tournament.rrSchedule || []).length : tournament.totalRounds;
    if (!stillActive && tournament.active && tournament.round < maxRounds) {
                    const breakMs = (Number(tournament.round || 1) % 3 === 0 ? 3 : 1) * 60 * 1000;
        tournament.nextRoundAt = Date.now() + breakMs;


    }
  }

  for (const name of new Array(g.white, g.black)) {
    const u = users.get(name);
    if (!u) continue;
    u.gameId = null;
    u.mustCloseBoard = false;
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
    if ((g.plyCount || 0) === 0 && (!g.tournament || g.firstMoveDeadline)) {
      g.lastTick = now;
      if (typeof g.initialWhiteMs === 'number') {
        g.whiteMs = g.initialWhiteMs;
      }
            if (g.firstMoveDeadline && now >= g.firstMoveDeadline) {
        if (g.tournament) {
          finishGame(g, '0-1', 'Beli nije povukao prvi potez za 30 sekundi');
        } else {
          finishGame(g, '0-0', 'Isteklo 30 sekundi za prvi potez (0-0)');
        }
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
function shuffleNames(names) {
  const arr = names.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr.at(i);
    arr.splice(i, 1, arr.at(j));
    arr.splice(j, 1, tmp);
  }
  return arr;
}

function buildRoundRobin(names, rrCycles = 2) {
  const list = names.slice();
  if (list.length % 2 === 1) list.push(null);
  const rounds = new Array();
  const n = list.length;
  for (let r = 0; r < n - 1; r++) {
    const pairs = new Array();
    for (let i = 0; i < n / 2; i++) {
      const a = list.at(i);
      const b = list.at(n - 1 - i);
      if (r % 2 === 0) pairs.push(new Array(a, b));
      else pairs.push(new Array(b, a));
    }
    rounds.push(pairs);
    list.splice(1, 0, list.pop());
  }
  if (Number(rrCycles) === 1) return rounds;
  const secondHalf = rounds.map((pairs) =>
    pairs.map((p) => new Array(p.at(1), p.at(0)))
  );
  return rounds.concat(secondHalf);
}

    

function pickColors(a, b) {
  const pa = tournament.players[a];
  const pb = tournament.players[b];
  if (pa.whites <= pb.whites) return new Array(a, b);
  return new Array(b, a);
}

function generateSwissPairs() {
  const pool = computeStandings().map((s) => s.name);
  const pairs = new Array();
  if (pool.length % 2 === 1) {
    let byeIdx = pool.length - 1;
    for (let i = pool.length - 1; i >= 0; i--) {
      const candidate = pool.at(i);
      if (!tournament.players[candidate].hadBye) {
        byeIdx = i;
        break;
      }
    }
    const byePlayer = pool.splice(byeIdx, 1).at(0);
    tournament.players[byePlayer].hadBye = true;
    tournament.players[byePlayer].score += 1;
    pairs.push({ white: byePlayer, black: 'SLOBODAN', result: '1-0 (bye)', gameId: null });
  }

  function backtrack(rem) {
    if (rem.length === 0) return new Array();
    const first = rem.at(0);
    for (let i = 1; i < rem.length; i++) {
      const opp = rem.at(i);
      if (!tournament.players[first].opponents.includes(opp)) {
        const rest = rem.slice(1, i).concat(rem.slice(i + 1));
        const sub = backtrack(rest);
        if (sub !== null) return new Array(new Array(first, opp)).concat(sub);
      }
    }
    const fallback = rem.at(1);
    const rest = rem.slice(2);
    const sub = backtrack(rest);
    return sub !== null ? new Array(new Array(first, fallback)).concat(sub) : null;
  }

  const matched = backtrack(pool) || new Array();
  for (const pairItem of matched) {
    const colors = pickColors(pairItem.at(0), pairItem.at(1));
    const white = colors.at(0);
    const black = colors.at(1);
    tournament.players[white].opponents.push(black);
    tournament.players[black].opponents.push(white);
    tournament.players[white].whites += 1;
    const g = createGame(white, black, tournament.tcId, true);
    pairs.push({ white, black, result: null, gameId: g.id });
  }
  return pairs;
}

function startNextRound() {
  for (const g of games.values()) {
    if (g.tournament && g.status === 'active') {
      return 'Prvo moraju da se završe sve turnirske partije.';
    }
  }
  if (tournament.format === 'rr') {
    if (tournament.round >= tournament.rrSchedule.length) {
      return 'Sva kola su već odigrana.';
    }
    const raw = tournament.rrSchedule.at(tournament.round);
    tournament.round += 1;
    tournament.pairings = new Array();
    for (const pairItem of raw) {
      const a = pairItem.at(0);
      const b = pairItem.at(1);
      if (!a || !b) {
        const p = a || b;
        tournament.players[p].score += 1;
        tournament.pairings.push({ white: p, black: 'SLOBODAN', result: '1-0 (bye)', gameId: null });
      } else {
        tournament.players[a].opponents.push(b);
        tournament.players[b].opponents.push(a);
        const g = createGame(a, b, tournament.tcId, true);
        tournament.pairings.push({ white: a, black: b, result: null, gameId: g.id });
      }
    }
  } else {
    if (tournament.round >= tournament.totalRounds) {
      return 'Dostignut je planirani broj kola.';
    }
    tournament.round += 1;
    tournament.pairings = generateSwissPairs();
  }
  if (!Array.isArray(tournament.roundHistory)) tournament.roundHistory = new Array();
  const rNum = Number(tournament.round) || 1;
  if (rNum === 1) tournament.roundHistory = new Array();
  const initialGames = (tournament.pairings || new Array()).map((p) => ({
    white: p.white || 'Beli',
    black: p.black || 'Crni',
    result: p.result ? String(p.result) : 'U toku'
  }));
  const existingIdx = tournament.roundHistory.findIndex((r) => r.round === rNum);
  if (existingIdx >= 0) {
    tournament.roundHistory.at(existingIdx).games = initialGames;
  } else {
    tournament.roundHistory.push({ round: rNum, games: initialGames });
    tournament.roundHistory.sort((a, b) => a.round - b.round);
  }

  broadcastLobby();
  return null;
}
const sessionChat = [];
let chatClearTimer = null;

io.on('connection', (socket) => {
  socket.emit('init:meta', { timeControls: TIME_CONTROLS });

  socket.on('auth:login', ({ name, password, deviceId }) => {
    const clean = validateFullName(name);
    if (!clean) {
      return socket.emit(
        'auth:error',
        'Unesite puno ime i prezime latinicom (i ime i prezime moraju imati više od 2 slova).'
      );
    }

    const isAdmin = password === ADMIN_PASSWORD;
    if (!isAdmin && password !== CLUB_PASSWORD) {
      return socket.emit('auth:error', 'Pogrešna šifra.');
    }
    const devId = String(deviceId || '').trim().slice(0, 80);
    const existing = users.get(clean);

    if (existing && existing.socketId && existing.socketId !== socket.id) {
      const activeSock = io.sockets.sockets.get(existing.socketId);
      if (activeSock && activeSock.connected) {
        activeSock.disconnect(true);
      }
      socketToUser.delete(existing.socketId);
    }

    const user = existing || { name: clean, socketId: null, deviceId: null, isAdmin: false, gameId: null };
    user.socketId = socket.id;
    user.deviceId = devId || user.deviceId || socket.id;
    user.isAdmin = isAdmin;
    user.lastSeen = Date.now();
    if (tournamentReg.open && tournamentReg.entries.has(clean)) {
      tournamentReg.entries.get(clean).lastSeen = Date.now();
    }

    users.set(clean, user);
    socketToUser.set(socket.id, clean);
    try {
      if (chatClearTimer) { clearTimeout(chatClearTimer); chatClearTimer = null; }
      socket.emit('chat:history', sessionChat);
    } catch (_) {}

    socket.emit('auth:ok', { name: clean, isAdmin });
    socket.emit('h2h:sync', getH2HForPlayer(clean));
    if (isAdmin) socket.emit('admin:alerts', alerts);
    if (user.gameId && games.has(user.gameId)) {
      socket.emit('game:state', gamePayload(games.get(user.gameId)));
    }
    broadcastLobby();
  });

  socket.on('challenge:send', ({ to, tcId }) => {
    const from = socketToUser.get(socket.id);
    const cleanTo = normPlayerKey(to);
    if (!from || !cleanTo || from === cleanTo) return;
    if ((tournament.active || tournament.lockedScreen) && (tournament.players[from] || tournament.players[cleanTo])) return;

    const uFrom = users.get(from);
    const uTo = users.get(cleanTo);
    if (uFrom) uFrom.mustCloseBoard = false;
    if (uTo) uTo.mustCloseBoard = false;

    for (const entry of Array.from(challenges.entries())) {
      const cid = entry.at(0);
      const ch = entry.at(1);
      if (ch && ch.from === from && ch.to === cleanTo) {
        challenges.delete(cid);
      }
    }

    const id = 'C' + nextId++;
    challenges.set(id, { id, from, to: cleanTo, tcId: getTc(tcId).id });
    broadcastLobby();
  });

  socket.on('challenge:decline', (payload) => {
    const me = socketToUser.get(socket.id);
    if (!me) return;
    const reqId = payload && typeof payload === 'object' ? payload.id : payload;
    const reqFrom = normPlayerKey(payload && typeof payload === 'object' ? payload.from : '');
    const notifyNames = new Set(new Array(me));

    for (const entry of Array.from(challenges.entries())) {
      const cid = entry.at(0);
      const ch = entry.at(1);
      if (!ch) continue;
      const isParticipant = ch.to === me || ch.from === me;
      if (!isParticipant) continue;
      if (
        (reqId && String(cid) === String(reqId)) ||
        (reqFrom && (ch.from === reqFrom || ch.to === reqFrom)) ||
        (!reqId && !reqFrom)
      ) {
        notifyNames.add(ch.from);
        notifyNames.add(ch.to);
        challenges.delete(cid);
      }
    }

    for (const name of notifyNames) {
      const u = users.get(name);
      if (u && u.socketId) {
        io.to(u.socketId).emit('challenge:closed', { returnToLobby: true });
      }
    }
    broadcastLobby();
  });

  socket.on('chat:send', (data) => {
    const from = socketToUser.get(socket.id);
    const text = typeof data === 'string'
      ? data.trim()
      : String((data && (data.text || data.message)) || '').trim();
    if (!text) return;

    const chatMsg = {
      user: from || (data && data.user),
      text: text.slice(0, 300),
      time: new Date().toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' })
    };
    try {
      if (chatClearTimer) { clearTimeout(chatClearTimer); chatClearTimer = null; }
      sessionChat.push(chatMsg);
      if (sessionChat.length > 200) sessionChat.shift();
    } catch (_) {}
    io.emit('chat:message', chatMsg);
  });

  socket.on('challenge:accept', ({ id }) => {
    const me = socketToUser.get(socket.id);
    const ch = challenges.get(id);
    if (!me || !ch || ch.to !== me) return;
    if ((tournament.active || tournament.lockedScreen) && (tournament.players[me] || tournament.players[ch.from])) return;

    const uMe = users.get(me);
    const uFrom = users.get(ch.from);
    if ((uMe && uMe.gameId && games.has(uMe.gameId)) || (uFrom && uFrom.gameId && games.has(uFrom.gameId))) return;

    for (const entry of Array.from(challenges.entries())) {
      const cid = entry.at(0);
      const item = entry.at(1);
      if (item && (item.from === ch.from || item.to === ch.from || item.from === ch.to || item.to === ch.to)) {
        challenges.delete(cid);
      }
    }
    const pair = Math.random() < 0.5 ? new Array(ch.from, ch.to) : new Array(ch.to, ch.from);
    createGame(pair.at(0), pair.at(1), ch.tcId, false);
        const createdFree = Array.from(games.values()).find((x) => x && !x.tournament && x.status === 'active' && (x.white === ch.to || x.black === ch.to));
    if (createdFree) createdFree.challengedPlayer = ch.to;

    broadcastLobby();
  });

  socket.on('game:closeBoard', () => {
    const me = socketToUser.get(socket.id);
    const u = users.get(me);
    if (!u) return;
    u.mustCloseBoard = false;
    broadcastLobby();
  });

  socket.on('game:abort', ({ gameId } = {}) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    if (g.tournament) return;
    if (g.white !== me && g.black !== me) return;
    if ((g.plyCount || 0) > 0) return;
        
finishGame(g, '0-0', 'Partija prekinuta pre prvog poteza');
  });

  socket.on('game:move', ({ gameId, from, to, promotion }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    const isWhiteTurn = g.turn === 'w';
    if ((isWhiteTurn && g.white !== me) || (!isWhiteTurn && g.black !== me)) return;

    const chess = new Chess(g.fen);
    let move = null;
    try {
      move = chess.move({ from, to, promotion: promotion || 'q' });
    } catch {
      move = null;
    }
    if (!move) {
      socket.emit('game:state', gamePayload(g));
      return;
    }
    if (g.drawOfferBy && g.drawOfferBy !== me) {
      g.drawOfferBy = null;
      [g.white, g.black].forEach((n) => {
        const usr = users.get(n);
        if (usr && usr.socketId) io.to(usr.socketId).emit('game:drawOfferCleared');
      });
    }

    const now = Date.now();
    const isFirstPly = (g.plyCount || 0) === 0;
    if (g.tc.min > 0 && (!isFirstPly || (g.tournament && !g.firstMoveDeadline))) {
      const elapsed = now - g.lastTick;
      if (isWhiteTurn) {
        g.whiteMs = Math.max(0, g.whiteMs - elapsed);
        if (g.whiteMs === 0) return finishGame(g, '0-1', 'Isteklo vreme belom');
        g.whiteMs += g.tc.inc * 1000;
      } else {
        g.blackMs = Math.max(0, g.blackMs - elapsed);
        if (g.blackMs === 0) return finishGame(g, '1-0', 'Isteklo vreme crnom');
        g.blackMs += g.tc.inc * 1000;
      }
    } else if (g.tc.min > 0 && isFirstPly && isWhiteTurn) {
      g.whiteMs += g.tc.inc * 1000;
    }

    g.plyCount = (g.plyCount || 0) + 1;
    g.firstMoveDeadline = null;
    g.fen = chess.fen();
        if (Array.isArray(g.moves)) g.moves.push(move.san);
    else g.moves = [move.san];

    if (Array.isArray(g.fenHistory)) g.fenHistory.push(g.fen);
    else g.fenHistory = [g.fen];
    g.turn = chess.turn();
    g.lastTick = now;

    if (chess.isCheckmate()) {
      return finishGame(g, isWhiteTurn ? '1-0' : '0-1', 'Mat');
    }
    if (chess.isDraw()) {
      return finishGame(g, '1/2-1/2', 'Remi');
    }

    const payload = gamePayload(g);
    for (const name of new Array(g.white, g.black)) {
      const u = users.get(name);
      if (u && u.socketId) io.to(u.socketId).emit('game:state', payload);
    }
    io.to(`watch:${g.id}`).emit('watch:state', payload);
  });
  function emitWatchers(g) {
    if (!g) return;
    const list = g.watchers ? Array.from(g.watchers) : [];
    for (const n of [g.white, g.black]) {
      const usr = users.get(n);
      if (usr && usr.socketId) {
        io.to(usr.socketId).emit('game:watchers', { gameId: g.id, watchers: list });
      }
    }
  }
  socket.on('game:toggleWatchLock', ({ gameId } = {}) => {
    const uName = socketToUser.get(socket.id);
    if (!uName) return;
    const g = games.get(gameId);
    if (!g || g.status !== 'active') return;
    if (g.white !== uName && g.black !== uName) return;

    g.watchBlocked = !g.watchBlocked;
    if (g.watchBlocked) {
      io.to(`watch:${g.id}`).emit('watch:blocked', { gameId: g.id });
    }
    io.to(g.id).emit('game:watchLockState', { gameId: g.id, watchBlocked: Boolean(g.watchBlocked) });
    broadcastLobby();
  });

  socket.on('game:watch', ({ gameId } = {}) => {
    const me = socketToUser.get(socket.id);
    const uMe = me ? users.get(me) : null;
    if (uMe && uMe.gameId && games.has(uMe.gameId)) return;
    const g = games.get(gameId);
    if (!g) return;
        if (g.watchBlocked) {
      socket.emit('watch:blocked', { gameId: g.id });
      return;
    }

    socket.join(`watch:${g.id}`);
    if (me && me !== g.white && me !== g.black) {
      if (!g.watchers) g.watchers = new Set();
      g.watchers.add(me);
      emitWatchers(g);
    }
    socket.emit('watch:state', gamePayload(g));
  });

  socket.on('game:unwatch', ({ gameId } = {}) => {
    if (!gameId) return;
    socket.leave(`watch:${gameId}`);
    const g = games.get(gameId);
    const me = socketToUser.get(socket.id);
    if (g && me && g.watchers && g.watchers.delete(me)) {
      emitWatchers(g);
    }
  });

  socket.on('game:resign', ({ gameId }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    if (g.white === me) finishGame(g, '0-1', 'Predaja belog');
    else if (g.black === me) finishGame(g, '1-0', 'Predaja crnog');
  });

  socket.on('game:offerDraw', ({ gameId } = {}) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    if (me !== g.white && me !== g.black) return;

    const turn = g.chess && typeof g.chess.turn === 'function'
      ? g.chess.turn()
      : (typeof g.fen === 'string' ? g.fen.split(' ')[1] : null);
    const myColor = me === g.white ? 'w' : 'b';
    if (turn && turn !== myColor) return;

    if (!g.drawOfferCount) g.drawOfferCount = {};
    const used = g.drawOfferCount[me] || 0;
    if (used >= 2) {
      socket.emit('game:drawLimitReached', { used: 2, max: 2 });
      return;
    }

    if (g.drawOfferBy === me) return;

    g.drawOfferCount[me] = used + 1;
    g.drawOfferBy = me;

    const opponentName = me === g.white ? g.black : g.white;
    const opp = users.get(opponentName);
    if (opp && opp.socketId) {
      io.to(opp.socketId).emit('game:drawOffered', {
        gameId: g.id,
        from: me,
        used: g.drawOfferCount[me],
        max: 2,
      });
    }

    socket.emit('game:drawOfferSent', {
      gameId: g.id,
      used: g.drawOfferCount[me],
      max: 2,
    });
  });

  socket.on('game:acceptDraw', ({ gameId }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    if (g.white !== me && g.black !== me) return;
    if (!g.drawOfferBy || g.drawOfferBy === me) return;
    g.drawOfferBy = null;

    finishGame(g, '1/2-1/2', 'Remi dogovorom');
  });

  if (tournament && tournament.lockedScreen) {
    socket.emit('tournament:finished', {
      standings: computeStandings(),
      endedAt: tournament.endedAt || Date.now(),
      unlockAt: tournament.unlockAt || null
    });
  }

  socket.on('admin:dismissStandings', () => {
    const u = users.get(socketToUser.get(socket.id));
    if (!u || !u.isAdmin) return;
    tournament.lockedScreen = false;
    tournament.unlockAt = null;
    io.emit('tournament:dismissed');
  });

  socket.on('player:visibility', ({ state }) => {
    const me = socketToUser.get(socket.id);
    if (!me) return;
    const u = users.get(me);
    const activeGame = u && u.gameId ? games.get(u.gameId) : null;
    if (!activeGame || activeGame.status !== 'active') return;
    if (state === 'hidden') {
      pushAlert(`${me} je napustio ekran ili prebacio tab.`);
    } else if (state === 'visible') {
      pushAlert(`${me} se vratio na ekran.`);
    }
  });
    function launchTournamentFromNames(names, { title, format, tcId, totalRounds, rrCycles }) {
    const uniqueNames = Array.from(new Set(names));
    if (uniqueNames.length < 2) {
      return 'Potrebna su bar 2 prijavljena igrača.';
    }

    for (const g of Array.from(games.values())) {
      if (g && g.status === 'active' && !g.tournament) {
        if (uniqueNames.includes(g.white) || uniqueNames.includes(g.black)) {
          finishGame(g, '0-0', 'Prekinuto zbog početka turnira');
        }
      }
    }

    const cleanTitle = String(title || '').trim().slice(0, 80);
    const cycles = Number(rrCycles) === 1 ? 1 : 2;
    const shuffled = shuffleNames(uniqueNames);
    tournamentReg.open = false;
    tournamentReg.startAt = null;
    tournamentReg.entries.clear();

    const fmt = format === 'rr' ? 'rr' : 'swiss';
    tournament = {
      active: true,
      title: cleanTitle,
      format: fmt,
      rrCycles: cycles,
      tcId: getTc(tcId).id,
      round: 0,
      totalRounds: Math.max(1, Math.min(15, Number(totalRounds) || 5)),
      players: {},
      pairings: new Array(),
      rrSchedule: fmt === 'rr' ? buildRoundRobin(shuffled, cycles) : new Array(),
      roundHistory: new Array()
    };
    shuffled.forEach((n, idx) => {
      tournament.players[n] = {
        name: n,
        score: 0,
        opponents: new Array(),
        whites: 0,
        hadBye: false,
        seed: idx + 1
      };
    });
    return startNextRound();
  }
  global.launchTournamentFromNames = launchTournamentFromNames;

  function startRegisteredTournament() {
    const eligible = Array.from(tournamentReg.entries.keys());
    return launchTournamentFromNames(eligible, {
      title: tournamentReg.title,
      format: tournamentReg.format,
      tcId: tournamentReg.tcId,
      totalRounds: tournamentReg.totalRounds,
      rrCycles: tournamentReg.rrCycles
    });
  }

 socket.on('admin:openTournamentReg', ({ title, startAt, tcId, format, totalRounds, rrCycles } = {}) => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin) return;
    const cleanTitle = String(title || '').trim().slice(0, 80);
    const parsedStart = Number(startAt);
    if (!cleanTitle) {
      return socket.emit('admin:msg', 'Unesite naziv turnira.');
    }
    if (!Number.isFinite(parsedStart) || parsedStart <= Date.now() - 5000) {
      return socket.emit('admin:msg', 'Unesite ispravno vreme početka turnira.');
    }
    tournamentReg = {
      open: true,
      title: cleanTitle,
      startAt: parsedStart,
      tcId: getTc(tcId).id,
      format: format === 'rr' ? 'rr' : 'swiss',
      rrCycles: Number(rrCycles) === 1 ? 1 : 2,
      totalRounds: Math.max(1, Math.min(15, Number(totalRounds) || 5)),
      entries: new Map()
    };
    broadcastLobby();
  });
  socket.on('admin:cancelTournamentReg', () => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin) return;
    tournamentReg.open = false;
    tournamentReg.startAt = null;
    tournamentReg.entries.clear();
    broadcastLobby();
  });



    socket.on('admin:startTournament', ({ format, tcId, totalRounds, rrCycles }) => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin) return;
    const names = Array.from(users.values())
      .filter((u) => u.socketId)
      .map((u) => u.name);
    if (names.length < 2) {
      return socket.emit('admin:msg', 'Potrebna su bar 2 prijavljena igrača.');
    }

    const cycles = Number(rrCycles) === 1 ? 1 : 2;
    const shuffled = shuffleNames(names);
    tournament = {
      active: true,
      format: format === 'rr' ? 'rr' : 'swiss',
      rrCycles: cycles,
      tcId: getTc(tcId).id,
      round: 0,
      totalRounds: Math.max(1, Math.min(15, Number(totalRounds) || 5)),
      players: {},
      pairings: new Array(),
      rrSchedule: format === 'rr' ? buildRoundRobin(shuffled, cycles) : new Array(),
      roundHistory: new Array()
    };
    shuffled.forEach((n, idx) => {
      tournament.players[n] = {
        name: n,
        score: 0,
        opponents: new Array(),
        whites: 0,
        hadBye: false,
        seed: idx + 1
      };
    });
    const err = startNextRound();
    if (err) socket.emit('admin:msg', err);
  });


  socket.on('tournament:register', () => {
    const me = socketToUser.get(socket.id);
    if (!me || !tournamentReg.open) return;
    if (!validateFullName(me)) {
      return socket.emit(
        'tournament:regError',
        'Unesite puno ime i prezime latinicom (i ime i prezime moraju imati više od 2 slova).'
      );
    }
    tournamentReg.entries.set(me, { name: me, lastSeen: Date.now() });
    broadcastLobby();
  });

  socket.on('tournament:unregister', () => {
    const me = socketToUser.get(socket.id);
    if (!me || !tournamentReg.open) return;
    tournamentReg.entries.delete(me);
    broadcastLobby();
  });

  socket.on('admin:startTournament', ({ format, tcId, totalRounds }) => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin) return;
    const names = Array.from(users.values())
      .filter((u) => u.socketId)
      .map((u) => u.name);
    if (names.length < 2) {
      return socket.emit('admin:msg', 'Potrebna su bar 2 prijavljena igrača.');
    }

    tournament = {
      active: true,
      format: format === 'rr' ? 'rr' : 'swiss',
      tcId: getTc(tcId).id,
      round: 0,
      totalRounds: Math.max(1, Math.min(15, Number(totalRounds) || 5)),
      players: {},
      pairings: new Array(),
      rrSchedule: format === 'rr' ? buildRoundRobin(names) : new Array(),
      roundHistory: new Array()
    };
    for (const n of names) {
      tournament.players[n] = { name: n, score: 0, opponents: new Array(), whites: 0, hadBye: false };
    }
    const err = startNextRound();
    if (err) socket.emit('admin:msg', err);
  });

  socket.on('admin:nextRound', () => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin || !tournament.active) return;
    const err = startNextRound();
        if (tournament) tournament.nextRoundAt = 0;
    broadcastLobby();

    if (err) socket.emit('admin:msg', err);
  });
    socket.on('admin:abortTournament', () => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin || !tournament || !tournament.active) return;

    for (const g of Array.from(games.values())) {
      if (g && g.tournament && g.status === 'active') {
        finishGame(g, '0-0', 'Turnir je prekinut od strane administratora');
      }
    }

    for (const u of users.values()) {
      u.gameId = null;
      u.mustCloseBoard = false;
    }

    tournament = {
      active: false,
      lockedScreen: false,
      format: 'swiss',
      tcId: '5+3',
      round: 0,
      totalRounds: 5,
      players: {},
      pairings: [],
      rrSchedule: [],
      roundHistory: []
    };

    io.emit('tournament:aborted');
    broadcastLobby();
  });


  socket.on('admin:kickUser', ({ target }) => {
    const me = users.get(socketToUser.get(socket.id));
    if (!me || !me.isAdmin) return;
    const u = users.get(target);
    if (u && u.socketId) {
      const s = io.sockets.sockets.get(u.socketId);
      u.socketId = null;
      if (s) s.disconnect(true);
      broadcastLobby();
    }
  });
  socket.on('rematch:offer', ({ to, tcId } = {}) => {
        if (typeof tournament !== 'undefined' && tournament && tournament.status && tournament.status !== 'idle' && tournament.status !== 'none') return;

    const from = socketToUser.get(socket.id);
    const targetName = normPlayerKey(to);
    if (!from || !targetName || from === targetName) return;
    socket.emit('rematch:sent', { to: targetName, message: 'Zahtev za revanš je poslat' });
    const targetUser = users.get(targetName);
    if (targetUser && targetUser.socketId) {
      io.to(targetUser.socketId).emit('rematch:incoming', {
        from,
        tcId: getTc(tcId).id
      });
    }
  });

  socket.on('rematch:decline', ({ from } = {}) => {
    const me = socketToUser.get(socket.id);
    const senderName = normPlayerKey(from);
    if (!me) return;
    socket.emit('rematch:declined', { by: me, message: 'Zahtev za revanš je odbijen' });
    const senderUser = users.get(senderName);
    if (senderUser && senderUser.socketId) {
      io.to(senderUser.socketId).emit('rematch:declined', {
        by: me,
        message: 'Zahtev za revanš je odbijen'
      });
    }
  });

  socket.on('rematch:accept', ({ from, tcId } = {}) => {
       if (typeof tournament !== 'undefined' && tournament && tournament.status && tournament.status !== 'idle' && tournament.status !== 'none') return;

    const me = socketToUser.get(socket.id);
    const senderName = normPlayerKey(from);
    if (!me || !senderName || me === senderName) return;
    const uMe = users.get(me);
    const uFrom = users.get(senderName);
    if ((uMe && uMe.gameId && games.has(uMe.gameId)) || (uFrom && uFrom.gameId && games.has(uFrom.gameId))) return;
    const pair = Math.random() < 0.5 ? new Array(senderName, me) : new Array(me, senderName);
    createGame(pair.at(0), pair.at(1), getTc(tcId).id, false);
    broadcastLobby();
  });

  socket.on('disconnect', () => {
    const name = socketToUser.get(socket.id);
    socketToUser.delete(socket.id);
    try {
      if (socketToUser.size === 0 && !chatClearTimer) {
        chatClearTimer = setTimeout(() => {
          if (socketToUser.size === 0) sessionChat.length = 0;
          chatClearTimer = null;
        }, 20000);
      }
    } catch (_) {}

    if (!name) return;
    const u = users.get(name);
    if (u && u.socketId === socket.id) {
      u.socketId = null;
      u.lastSeen = Date.now();
      if (tournamentReg.open && tournamentReg.entries.has(name)) {
        tournamentReg.entries.get(name).lastSeen = Date.now();
      }
      for (const g of games.values()) {
        if (g.watchers && g.watchers.delete(name)) emitWatchers(g);
      }
      broadcastLobby();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server radi na portu ${PORT}`);
});

setInterval(() => {
  if (tournamentReg.open && tournamentReg.startAt && Date.now() >= Number(tournamentReg.startAt)) {
    let err = null;
    try {
      err = global.launchTournamentFromNames(Array.from(tournamentReg.entries.keys()), {
        title: tournamentReg.title,
        format: tournamentReg.format,
        tcId: tournamentReg.tcId,
        totalRounds: tournamentReg.totalRounds,
                rrCycles: tournamentReg.rrCycles

      });
    } catch (e) {
      err = String((e && e.message) || e || 'Greška pri pokretanju turnira');
    }

    if (err) {
      tournamentReg.open = false;
      tournamentReg.startAt = null;
      tournamentReg.entries.clear();
      pushAlert(`Automatski start turnira nije uspeo: ${err}`);
      broadcastLobby();
    }
    return;
  }

  if (!tournament) return;

  if (tournament.lockedScreen) {
    if (tournament.unlockAt && Date.now() >= tournament.unlockAt) {
      tournament.lockedScreen = false;
      tournament.unlockAt = null;
      io.emit('tournament:dismissed');
    }
    return;
  }

  if (!tournament.active) return;

  if (tournament.nextRoundAt && Date.now() >= Number(tournament.nextRoundAt)) {
    tournament.nextRoundAt = null;
    try {
      startNextRound();
    } catch (e) {
      pushAlert(`Automatsko sledeće kolo nije uspelo: ${String((e && e.message) || e)}`);
      broadcastLobby();
    }
    return;
  }

  const maxR = tournament.format === 'rr' ? tournament.rrSchedule.length : tournament.totalRounds;
  if (!maxR || tournament.round < maxR) return;
  for (const g of games.values()) {
    if (g && g.tournament && g.status === 'active') return;
  }
  tournament.active = false;
  tournament.lockedScreen = true;
  tournament.endedAt = Date.now();
    tournament.unlockAt = null;
        tournament.nextRoundAt = 0;
        tournament.status = 'finished';

  io.emit('tournament:finished', {
    title: tournament.title || '',
    tcId: tournament.tcId,
    startedAt: tournament.startedAt || null,
    standings: computeStandings(),
    endedAt: tournament.endedAt,
    unlockAt: tournament.unlockAt
  });
}, 1000);
