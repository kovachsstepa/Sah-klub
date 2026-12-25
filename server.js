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

const TIME_CONTROLS = [
  { id: '1+0', label: '1+0', min: 1, inc: 0 },
  { id: '3+0', label: '3+0', min: 3, inc: 0 },
  { id: '3+2', label: '3+2', min: 3, inc: 2 },
  { id: '5+0', label: '5+0', min: 5, inc: 0 },
  { id: '5+3', label: '5+3', min: 5, inc: 3 },
  { id: '10+0', label: '10+0', min: 10, inc: 0 },
  { id: '10+5', label: '10+5', min: 10, inc: 5 },
  { id: '15+10', label: '15+10', min: 15, inc: 10 },
  { id: 'none', label: 'Bez sata', min: 0, inc: 0 }
];

const users = new Map();
const socketToUser = new Map();
const games = new Map();
const challenges = new Map();
const alerts = [];
const chatMessages = [];

let nextId = 1;

let tournament = {
  active: false,
  format: 'swiss',
  tcId: '5+3',
  round: 0,
  totalRounds: 5,
  players: {},
  pairings: [],
  rrSchedule: [],
    roundHistory: []

};

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

function getTc(id) {
  return TIME_CONTROLS.find((t) => t.id === id) || TIME_CONTROLS[4];
}

function nowTime() {
  return new Date().toLocaleTimeString('sr-RS', { hour12: false });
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
      return list
    .map((p) => {
      const oppScores = p.opponents
        .map((opp) => tournament.players[opp]?.score ?? 0)
        .sort((x, y) => x - y);

      const buchholz = oppScores.reduce((sum, s) => sum + s, 0);
      const buchholzCut1 =
        oppScores.length > 1 ? buchholz - oppScores[0] : buchholz;
      const buchholzMedian =
        oppScores.length > 2
          ? buchholz - oppScores[0] - oppScores[oppScores.length - 1]
          : 0;
      const wins = p.wins ?? 0;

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
        roundHistory: Array.isArray(tournament.roundHistory) ? tournament.roundHistory : []

  };
    const activeGames = typeof games !== 'undefined' && games
    ? Array.from(games.values ? games.values() : Object.values(games))
                .filter((g) => g && g.status === 'active')

        .map((g) => ({
          id: g.id,
          white: g.white,
          black: g.black
        }))
    : [];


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
  const g = {
    id: 'G' + nextId++,
    white,
    black,
    fen: chess.fen(),
    turn: 'w',
    tc,
    whiteMs: startMs,
    blackMs: startMs,
    lastTick: Date.now(),
    tournament: isTournament,
    status: 'active',
    result: null,
    reason: null
  };
  games.set(g.id, g);
  if (users.get(white)) users.get(white).gameId = g.id;
  if (users.get(black)) users.get(black).gameId = g.id;

  const payload = gamePayload(g);
  for (const name of [white, black]) {
    const u = users.get(name);
    if (u && u.socketId) io.to(u.socketId).emit('game:state', payload);
  }
  return g;
}

function recordTournamentResult(white, black, result) {
  const pw = tournament.players[white];
  const pb = tournament.players[black];
  if (!pw || !pb) return;
  if (result === '1-0') pw.score += 1;
  else if (result === '0-1') pb.score += 1;
  else if (result === '1/2-1/2') {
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
  io.to(`watch:${g.id}`).emit('watch:state', gamePayload(g));

  if (g.tournament) {
    recordTournamentResult(g.white, g.black, result);
    if (!Array.isArray(tournament.roundHistory)) tournament.roundHistory = [];
    const rNum = Number(tournament.round) || 1;
    let bucket = tournament.roundHistory.find((r) => r.round === rNum);
    if (!bucket) {
      bucket = { round: rNum, games: [] };
      tournament.roundHistory.push(bucket);
      tournament.roundHistory.sort((a, b) => a.round - b.round);
    }
    const idx = bucket.games.findIndex((x) => x.white === g.white && x.black === g.black);
    const entry = { white: g.white, black: g.black, result: String(result) };
    if (idx >= 0) bucket.games[idx] = entry;
    else bucket.games.push(entry);
  }

  for (const name of [g.white, g.black]) {
    const u = users.get(name);
    if (!u) continue;
    const isLoser =
      !g.tournament &&
      ((result === '1-0' && name === g.black) ||
        (result === '0-1' && name === g.white) ||
        result === '1/2-1/2');
    u.gameId = null;
    u.mustCloseBoard = isLoser;
    if (u.socketId) io.to(u.socketId).emit('game:state', gamePayload(g));
  }
  games.delete(g.id);
  broadcastLobby();
}


setInterval(() => {
  const now = Date.now();
  for (const g of games.values()) {
    if (g.status !== 'active' || g.tc.min === 0) continue;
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
}, 500);

function buildRoundRobin(names) {
  const list = names.slice();
  if (list.length % 2 === 1) list.push(null);
  const rounds = [];
  const n = list.length;
  for (let r = 0; r < n - 1; r++) {
    const pairs = [];
    for (let i = 0; i < n / 2; i++) {
      const a = list[i];
      const b = list[n - 1 - i];
      if (r % 2 === 0) pairs.push([a, b]);
      else pairs.push([b, a]);
    }
    rounds.push(pairs);
    list.splice(1, 0, list.pop());
  }
    return rounds.concat(rounds.map((pairs) => pairs.map(([a, b]) => [b, a])));

}

function pickColors(a, b) {
  const pa = tournament.players[a];
  const pb = tournament.players[b];
  if (pa.whites <= pb.whites) return [a, b];
  return [b, a];
}

function generateSwissPairs() {
  const pool = computeStandings().map((s) => s.name);
  const pairs = [];
  if (pool.length % 2 === 1) {
    let byeIdx = pool.length - 1;
    for (let i = pool.length - 1; i >= 0; i--) {
      if (!tournament.players[pool[i]].hadBye) {
        byeIdx = i;
        break;
      }
    }
    const byePlayer = pool.splice(byeIdx, 1)[0];
    tournament.players[byePlayer].hadBye = true;
    tournament.players[byePlayer].score += 1;
    pairs.push({ white: byePlayer, black: 'SLOBODAN', result: '1-0 (bye)', gameId: null });
  }

  function backtrack(rem) {
    if (rem.length === 0) return [];
    const first = rem[0];
    for (let i = 1; i < rem.length; i++) {
      const opp = rem[i];
      if (!tournament.players[first].opponents.includes(opp)) {
        const rest = rem.slice(1, i).concat(rem.slice(i + 1));
        const sub = backtrack(rest);
        if (sub !== null) return [[first, opp]].concat(sub);
      }
    }
    const fallback = rem[1];
    const rest = rem.slice(2);
    const sub = backtrack(rest);
    return sub !== null ? [[first, fallback]].concat(sub) : null;
  }

  const matched = backtrack(pool) || [];
  for (const pairItem of matched) {
    const [white, black] = pickColors(pairItem[0], pairItem[1]);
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
    const raw = tournament.rrSchedule[tournament.round];
    tournament.round += 1;
    tournament.pairings = [];
    for (const pairItem of raw) {
      const a = pairItem[0];
      const b = pairItem[1];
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
    tournament.active = false;
tournament.endedAt = Date.now();
io.emit('tournament:finished', { endedAt: tournament.endedAt });

      return 'Dostignut je planirani broj kola.';
    }
    tournament.round += 1;
    tournament.pairings = generateSwissPairs();
  }
    if (!Array.isArray(tournament.roundHistory)) tournament.roundHistory = [];
  const rNum = Number(tournament.round) || 1;
  if (rNum === 1) tournament.roundHistory = [];
  const initialGames = (tournament.pairings || []).map((p) => ({
    white: p.white || 'Beli',
    black: p.black || 'Crni',
    result: p.result ? String(p.result) : 'U toku'
  }));
  const existingIdx = tournament.roundHistory.findIndex((r) => r.round === rNum);
  if (existingIdx >= 0) {
    tournament.roundHistory[existingIdx].games = initialGames;
  } else {
    tournament.roundHistory.push({ round: rNum, games: initialGames });
    tournament.roundHistory.sort((a, b) => a.round - b.round);
  }

  broadcastLobby();
  return null;
}

io.on('connection', (socket) => {
  socket.emit('init:meta', { timeControls: TIME_CONTROLS });

  socket.on('auth:login', ({ name, password }) => {
    const clean = String(name || '').trim().slice(0, 32);
    if (!clean) return socket.emit('auth:error', 'Upiši ime.');
    const isAdmin = password === ADMIN_PASSWORD;
    if (!isAdmin && password !== CLUB_PASSWORD) {
      return socket.emit('auth:error', 'Pogrešna šifra.');
    }
    const existing = users.get(clean);
        if (existing && existing.socketId && existing.socketId !== socket.id) {
      const activeSock = io.sockets.sockets.get(existing.socketId);
      if (activeSock && activeSock.connected) {
        return socket.emit('auth:error', 'jedno isto ime ulogovano, dodajte vaše prezime');
      }
    }

        if (existing && existing.socketId && existing.socketId !== socket.id) {
      socketToUser.delete(existing.socketId);
    }


    const user = existing || { name: clean, socketId: null, isAdmin: false, gameId: null };
    user.socketId = socket.id;
    user.isAdmin = isAdmin;
    users.set(clean, user);
    socketToUser.set(socket.id, clean);

    socket.emit('auth:ok', { name: clean, isAdmin });
    if (isAdmin) socket.emit('admin:alerts', alerts);
    if (user.gameId && games.has(user.gameId)) {
      socket.emit('game:state', gamePayload(games.get(user.gameId)));
    }
    broadcastLobby();
  });
  socket.on('challenge:send', ({ to, tcId }) => {
    const from = socketToUser.get(socket.id);
        if (!from || !to || from === to) return;
    const uFrom = users.get(from);
    const uTo = users.get(to);
        if (uFrom) uFrom.mustCloseBoard = false;
    if (uTo) uTo.mustCloseBoard = false;


    const id = 'C' + nextId++;
    challenges.set(id, { id, from, to, tcId: getTc(tcId).id });
    broadcastLobby();
  });
    socket.on('chat:send', (data) => {
    const from = socketToUser.get(socket.id);
    const text = typeof data === 'string'
      ? data.trim()
      : String(data?.text || data?.message || '').trim();
    if (!text) return;

    io.emit('chat:message', {
      user: from || data?.user || 'Igrač',
      text: text.slice(0, 300),
      time: new Date().toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' })
    });
  });


  socket.on('challenge:accept', ({ id }) => {
    const me = socketToUser.get(socket.id);
    const ch = challenges.get(id);
        if (!me || !ch || ch.to !== me) return;
    const uFrom = users.get(ch.from);
    const uTo = users.get(ch.to);
    if ((uFrom && uFrom.mustCloseBoard) || (uTo && uTo.mustCloseBoard)) return;

    challenges.delete(id);
    const pair = Math.random() < 0.5 ? [ch.from, ch.to] : [ch.to, ch.from];
    createGame(pair[0], pair[1], ch.tcId, false);
    broadcastLobby();
  });
    socket.on('game:closeBoard', () => {
    const me = socketToUser.get(socket.id);
    const u = users.get(me);
    if (!u) return;
    u.mustCloseBoard = false;
    broadcastLobby();
  });


  socket.on('game:move', ({ gameId, from, to, promotion }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    const isWhiteTurn = g.turn === 'w';
    if ((isWhiteTurn && g.white !== me) || (!isWhiteTurn && g.black !== me)) return;

    const now = Date.now();
    if (g.tc.min > 0) {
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
    }

    const chess = new Chess(g.fen);
    let move = null;
    try {
      move = chess.move({ from, to, promotion: promotion || 'q' });
    } catch {
      move = null;
    }
    if (!move) return;

    g.fen = chess.fen();
    g.turn = chess.turn();
    g.lastTick = now;

    if (chess.isCheckmate()) {
      return finishGame(g, isWhiteTurn ? '1-0' : '0-1', 'Mat');
    }
    if (chess.isDraw()) {
      return finishGame(g, '1/2-1/2', 'Remi');
    }

    const payload = gamePayload(g);
    for (const name of [g.white, g.black]) {
      const u = users.get(name);
      if (u && u.socketId) io.to(u.socketId).emit('game:state', payload);
    }
        io.to(`watch:${g.id}`).emit('watch:state', payload);

  });
  socket.on('game:watch', ({ gameId } = {}) => {
    const g = games.get(gameId);
    if (!g) return;
    socket.join(`watch:${g.id}`);
    socket.emit('watch:state', gamePayload(g));
  });

  socket.on('game:unwatch', ({ gameId } = {}) => {
    if (gameId) socket.leave(`watch:${gameId}`);
  });

  socket.on('game:resign', ({ gameId }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    if (g.white === me) finishGame(g, '0-1', 'Predaja belog');
    else if (g.black === me) finishGame(g, '1-0', 'Predaja crnog');
  });
  socket.on('game:offerDraw', ({ gameId }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    const oppName = g.white === me ? g.black : g.white;
    const opp = users.get(oppName);
    if (opp && opp.socketId) {
      io.to(opp.socketId).emit('game:drawOffered', { gameId, from: me });
    }
  });

  socket.on('game:acceptDraw', ({ gameId }) => {
    const me = socketToUser.get(socket.id);
    const g = games.get(gameId);
    if (!me || !g || g.status !== 'active') return;
    if (g.white !== me && g.black !== me) return;
    finishGame(g, '1/2-1/2', 'Remi dogovorom');
  });

  socket.on('player:visibility', ({ state }) => {
    const me = socketToUser.get(socket.id);
    if (!me) return;
    if (state === 'hidden') {
      pushAlert(`${me} je napustio ekran ili prebacio tab.`);
    } else if (state === 'visible') {
      pushAlert(`${me} se vratio na ekran.`);
    }
  });
if (!globalThis.__firstMoveGuard) {
  globalThis.__firstMoveGuard = setInterval(() => {
    const now = Date.now();
    for (const g of games.values()) {
      if (!g || g.status !== 'active') continue;
      if (g.tournament) continue;

      const beforeFirstWhite =
        (g.chess && typeof g.chess.history === 'function' && g.chess.history().length === 0) ||
        (g.turn === 'w' && typeof g.fen === 'string' && g.fen.trim().endsWith(' 0 1'));
      if (!beforeFirstWhite) continue;

      if (!g.firstMoveWaitStart) {
        g.firstMoveWaitStart = now;
        g.initialWhiteMs = g.whiteMs;
      }

      if (typeof g.initialWhiteMs === 'number') {
        g.whiteMs = g.initialWhiteMs;
      }
      g.lastTick = now;

      if (now - g.firstMoveWaitStart >= 40000) {
        g.status = 'ended';
        g.result = '0-0';
        g.reason = 'Isteklo 40 sekundi za prvi potez (0:0)';
        const uw = users.get(g.white);
        const ub = users.get(g.black);
        if (uw && uw.gameId === g.id) uw.gameId = null;
        if (ub && ub.gameId === g.id) ub.gameId = null;
        const payload = gamePayload(g);
        io.emit('game:ended', payload);
        io.to('watch:' + g.id).emit('watch:state', payload);
        broadcastLobby();
        continue;
      }

      if (!g.lastClockHoldEmit || now - g.lastClockHoldEmit >= 1000) {
        g.lastClockHoldEmit = now;
        io.emit('game:state', gamePayload(g));
      }
    }
  }, 100);
}
if (!socket._hasChallengeDecline) {
  socket._hasChallengeDecline = true;
  socket.on('challenge:decline', (payload) => {
    const me = socketToUser.get(socket.id);
    if (!me || typeof challenges === 'undefined' || !(challenges instanceof Map)) return;
    const reqId = payload && typeof payload === 'object' ? payload.id : payload;
    const reqFrom = payload && typeof payload === 'object' ? payload.from : '';

    for (const [cid, ch] of Array.from(challenges.entries())) {
      if (!ch) continue;
      const isParticipant = ch.to === me || ch.from === me;
      if (!isParticipant) continue;
      if (
        (reqId && String(cid) === String(reqId)) ||
        (reqFrom && ch.from === reqFrom && ch.to === me) ||
        (!reqId && !reqFrom && ch.to === me)
      ) {
        challenges.delete(cid);
      }
    }
    if (typeof broadcastLobby === 'function') broadcastLobby();
  });
}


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
      rrSchedule: format === 'rr' ? buildRoundRobin(names) : new Array()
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
    if (err) socket.emit('admin:msg', err);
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

  socket.on('disconnect', () => {
    const name = socketToUser.get(socket.id);
    socketToUser.delete(socket.id);
    if (!name) return;
    const u = users.get(name);
    if (u && u.socketId === socket.id) {
      u.socketId = null;
      pushAlert(`${name} se diskonektovao sa platforme.`);
      broadcastLobby();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server radi na portu ${PORT}`);
});

