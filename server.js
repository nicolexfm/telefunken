// server.js — the web server + the real-time connection between players.
//
// Three jobs:
//   1. Serve the website files in /public.
//   2. Keep "rooms": a group of friends playing one game.
//   3. Receive each player's requested move over a WebSocket (Socket.IO),
//      ask the game engine if it's legal, and send everyone their updated view.
//
// The server is the referee. Browsers only ASK to do things.

import express from "express";
import { createServer } from "node:http";
import { Server } from "socket.io";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RULES, createGame, nextRound, drawFromPile, buyDiscard, layDown,
  addCards, newMeld, discard, autoTurn, viewFor, undo, renamePlayer, setChipColor, DEFAULT_CHIP_COLORS,
  removePlayer, nextSeat, takeOverSeat,
} from "./game/engine.js";

// ---------------------------------------------------------------------------
// Disconnect rules (all times in milliseconds, easy to change here)
// ---------------------------------------------------------------------------
// 1. Drop mid-round and come back in the same round: carry on as normal.
// 2. While you're gone, your turns play themselves: draw, then discard your highest card.
//    (Never lays down, never buys, never spends chips.) AUTO_PLAY_MS gives a short grace
//    period first, so a phone screen locking for a moment doesn't cost you a turn.
// 3. Between rounds, the next deal waits for everyone who is disconnected.
// 4. After DEAL_WITHOUT_MS, anyone at the table can press "Deal without <name>".
//    That player is out for the rest of the game (they can still come back and watch).
// (The TF_... environment variables are only there so the tests can use short waits.)
const AUTO_PLAY_MS = Number(process.env.TF_AUTO_PLAY_MS ?? 10 * 1000);
const DEAL_WITHOUT_MS = Number(process.env.TF_DEAL_WITHOUT_MS ?? 2 * 60 * 1000);
// A room with nobody connected is deleted after this long.
const EMPTY_ROOM_MS = 30 * 60 * 1000;

// Safety limits, so a stranger who finds the link can't fill up the server.
const MAX_ROOMS = 10;            // tables that can exist at the same time
const MAX_SPECTATORS = 8;        // people watching one table

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_req, res) => res.json({ ok: true }));

const httpServer = createServer(app);
const io = new Server(httpServer);

// ---------------------------------------------------------------------------
// Rooms (kept in memory: if the server restarts, games in progress are lost)
// ---------------------------------------------------------------------------

// room = {
//   code, hostToken, game (or null),
//   members: [{ token, name, socketId, connected }],   // index = seat number
//   spectators: [{ token, name, socketId, connected }], // watching a game that has already started
//   lastActive
// }
const rooms = new Map();

const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I or O: easy to read out loud

function makeCode() {
  for (;;) {
    let code = "";
    for (let i = 0; i < 4; i++) code += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)];
    if (!rooms.has(code)) return code;
  }
}

function cleanName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 16);
}

function memberIndex(room, token) {
  return room.members.findIndex((m) => m.token === token);
}

// What one member should see right now.
// Players the next deal is waiting for: disconnected, but not yet dealt out of the game.
function waitingFor(room) {
  const g = room.game;
  if (!g) return [];
  return room.members
    .map((m, i) => ({ m, i }))
    .filter(({ m, i }) => !m.connected && !g.players[i]?.left)
    .map(({ m, i }) => ({ index: i, name: m.name, dealWithoutIn: Math.max(0, (m.disconnectedAt ?? 0) + DEAL_WITHOUT_MS - Date.now()) }));
}

function spectatorIndex(room, token) {
  return (room.spectators ?? []).findIndex((s) => s.token === token);
}

// Seats a spectator may take over right now: the player is disconnected (not dealt out) and a
// round is being played, so the newcomer carries on with that exact hand without skipping a turn.
function takeableSeats(room) {
  const g = room.game;
  if (!g || (g.phase !== "draw" && g.phase !== "play")) return [];
  return room.members.map((m, i) => ({ m, i }))
    .filter(({ m, i }) => !m.connected && !g.players[i]?.left)
    .map(({ m, i }) => ({ index: i, name: m.name }));
}

// What a spectator sees: the table from seat 0's side, but nobody's hand and no buttons that act.
function spectatorView(room, s) {
  const base = roomView(room, 0);
  return {
    ...base,
    me: -1,
    isHost: false,
    spectator: { name: room.spectators[s].name },
    game: base.game && {
      ...base.game,
      spectator: true,
      hand: [],
      canBuy: false,
      canUndo: false,
      canDeal: false,
      drawWait: 0,
      takeable: takeableSeats(room),
    },
  };
}

function roomView(room, idx) {
  const waiting = waitingFor(room);
  const betweenRounds = room.game && (room.game.phase === "roundOver" || room.game.phase === "dealerDraw");
  return {
    code: room.code,
    me: idx,
    isHost: room.members[idx]?.token === room.hostToken,
    hostIndex: memberIndex(room, room.hostToken),
    members: room.members.map((m) => ({ name: m.name, connected: m.connected, chipColor: m.chipColor, ready: m.ready === true || m.token === room.hostToken })),
    minPlayers: RULES.MIN_PLAYERS,
    maxPlayers: RULES.MAX_PLAYERS,
    game: room.game
      ? {
          ...viewFor(room.game, idx, room.members.map((m) => m.connected)),
          // The dealer can't deal while someone is still disconnected (see the disconnect rules above).
          canDeal: viewFor(room.game, idx).canDeal && waiting.length === 0,
          waitingFor: betweenRounds ? waiting : [],
          // Milliseconds the player whose turn it is must still wait before drawing (see DRAW_DELAY_MS).
          drawWait: idx === room.game.turn && room.game.phase === "draw" ? Math.max(0, (room.drawOpenAt ?? 0) - Date.now()) : 0,
        }
      : null,
  };
}

// Send each connected member THEIR OWN view of the room.
// A short pause at the start of every turn: the player can't draw (or buy on their own turn) for a second,
// so everyone else has a moment to buy the discard first.
const DRAW_DELAY_MS = 1000;
function noteTurn(room) {
  const g = room.game;
  if (!g) return;
  const key = `${g.round}:${g.turn}:${g.phase}`;
  if (key !== room.turnKey && g.phase === "draw") room.drawOpenAt = Date.now() + DRAW_DELAY_MS;
  room.turnKey = key;
}
const mustWait = (room, g, p) => g.phase === "draw" && g.turn === p && Date.now() < (room.drawOpenAt ?? 0);
const WAIT_MSG = "Hold on a second, so others can buy the discard";

function broadcast(room) {
  room.lastActive = Date.now();
  room.version = (room.version ?? 0) + 1; // counts every change, so timers can tell if anything happened
  noteTurn(room);
  room.members.forEach((m, i) => {
    if (m.connected && m.socketId) io.to(m.socketId).emit("room", roomView(room, i));
  });
  (room.spectators ?? []).forEach((sp, i) => {
    if (sp.connected && sp.socketId) io.to(sp.socketId).emit("room", spectatorView(room, i));
  });
  scheduleAutoPlay(room);
  scheduleDealWithoutRefresh(room);
}

// If it's a disconnected player's turn, play it for them after AUTO_PLAY_MS.
function scheduleAutoPlay(room) {
  clearTimeout(room.autoTimer);
  const g = room.game;
  if (!g || (g.phase !== "draw" && g.phase !== "play")) return;
  const m = room.members[g.turn];
  if (!m || m.connected) return;
  if (!room.members.some((x) => x.connected)) return; // nobody is watching: wait for someone to come back
  const version = room.version;
  const wait = Math.max(0, (m.disconnectedAt ?? 0) + AUTO_PLAY_MS - Date.now());
  room.autoTimer = setTimeout(() => {
    const now = room.game;
    if (!now || room.version !== version) return; // something changed meanwhile
    if (room.members[now.turn]?.connected) return; // they came back in time
    const result = autoTurn(now, now.turn);
    if (!result?.error) broadcast(room);
  }, Math.max(wait, DRAW_DELAY_MS + 200)); // never sooner than the normal pause for buying the discard
  room.autoTimer.unref?.();
}

// Re-send everyone's view the moment a "Deal without" button becomes available.
function scheduleDealWithoutRefresh(room) {
  clearTimeout(room.dealTimer);
  const next = waitingFor(room).map((w) => w.dealWithoutIn).filter((t) => t > 0);
  if (!room.game || next.length === 0) return;
  if (room.game.phase !== "roundOver" && room.game.phase !== "dealerDraw") return;
  room.dealTimer = setTimeout(() => broadcast(room), Math.min(...next) + 100);
  room.dealTimer.unref?.();
}

// Mark a member as gone (closed the tab, lost signal, or pressed Leave during a game).
function markDisconnected(room, idx) {
  const m = room.members[idx];
  m.connected = false;
  m.socketId = null;
  m.disconnectedAt = Date.now();
}

function reply(ack, result) {
  if (typeof ack === "function") ack(result);
}

// ---------------------------------------------------------------------------
// Game actions: the only things a player can ask for during a game
// ---------------------------------------------------------------------------

const ACTIONS = {
  draw: (g, p, a, room) => (mustWait(room, g, p) ? { error: WAIT_MSG } : drawFromPile(g, p)),
  buy: (g, p, a, room) => (mustWait(room, g, p) ? { error: WAIT_MSG } : buyDiscard(g, p)),
  layDown: (g, p, a) => layDown(g, p, a.contractId, a.groups),
  addCards: (g, p, a) => addCards(g, p, a.meldId, a.cardIds, a.jokerEnd),
  newMeld: (g, p, a) => newMeld(g, p, a.cardIds),
  discard: (g, p, a) => discard(g, p, a.cardId),
  undo: (g, p) => undo(g, p),
  // The dealer deals (after making the chip guess). If the dealer is offline anyone may deal.
  next: (g, p, a, room) => {
    const waiting = waitingFor(room);
    if (waiting.length) return { error: `Waiting for ${waiting.map((w) => w.name).join(" and ")} to reconnect` };
    return nextRound(g, p, a.guess);
  },
};

// ---------------------------------------------------------------------------
// Socket events
// ---------------------------------------------------------------------------

io.on("connection", (socket) => {
  // Which room/seat does this socket belong to? Looked up from what the client claims,
  // then double-checked against the token stored on the server.
  function context() {
    const { code, token } = socket.data;
    const room = rooms.get(code);
    if (!room) return null;
    const idx = memberIndex(room, token);
    if (idx === -1) return null;
    return { room, idx };
  }

  function attach(room, idx, token) {
    const m = room.members[idx];
    m.socketId = socket.id;
    m.connected = true;
    m.disconnectedAt = null;
    socket.data = { code: room.code, token };
    socket.join(room.code);
  }

  socket.on("room:create", (payload, ack) => {
    const name = cleanName(payload?.name);
    const token = String(payload?.token ?? "");
    if (!name) return reply(ack, { error: "Enter your name first" });
    if (token.length < 8) return reply(ack, { error: "Missing player id" });

    if (rooms.size >= MAX_ROOMS) return reply(ack, { error: "All the tables are busy right now. Try again a bit later." });
    const code = makeCode();
    const room = { code, hostToken: token, game: null, members: [], spectators: [], lastActive: Date.now() };
    room.members.push({ token, name, socketId: socket.id, connected: true, chipColor: DEFAULT_CHIP_COLORS[room.members.length % DEFAULT_CHIP_COLORS.length] });
    rooms.set(code, room);
    attach(room, 0, token);
    reply(ack, { ok: true, code });
    broadcast(room);
  });

  // Joining AND reconnecting are the same call: a known token means "I'm back".
  socket.on("room:join", (payload, ack) => {
    const code = String(payload?.code ?? "").toUpperCase().trim();
    const token = String(payload?.token ?? "");
    const room = rooms.get(code);
    if (!room) return reply(ack, { error: "That room doesn't exist. Check the code." });
    if (token.length < 8) return reply(ack, { error: "Missing player id" });

    let idx = memberIndex(room, token);
    // A game is already running: known spectators come back, newcomers join as spectators.
    if (idx === -1 && (room.game || spectatorIndex(room, token) !== -1)) {
      let s = spectatorIndex(room, token);
      if (s === -1) {
        const name = cleanName(payload?.name);
        if (!name) return reply(ack, { error: "Enter your name first" });
        if (room.spectators.filter((x) => x.connected).length >= MAX_SPECTATORS) return reply(ack, { error: "That table has too many people watching" });
        if ([...room.members, ...room.spectators].some((m) => m.name.toLowerCase() === name.toLowerCase())) {
          return reply(ack, { error: "Someone in that room already has that name" });
        }
        room.spectators.push({ token, name, socketId: null, connected: false });
        s = room.spectators.length - 1;
      }
      const sp = room.spectators[s];
      sp.socketId = socket.id;
      sp.connected = true;
      socket.data = { code: room.code, token, spectator: true };
      socket.join(room.code);
      reply(ack, { ok: true, code: room.code, spectator: true });
      return broadcast(room);
    }
    if (idx === -1) {
      const name = cleanName(payload?.name);
      if (!name) return reply(ack, { error: "Enter your name first" });
      if (room.members.length >= RULES.MAX_PLAYERS) return reply(ack, { error: "That room is full" });
      if (room.members.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
        return reply(ack, { error: "Someone in that room already has that name" });
      }
      room.members.push({ token, name, socketId: socket.id, connected: true, chipColor: DEFAULT_CHIP_COLORS[room.members.length % DEFAULT_CHIP_COLORS.length] });
      idx = room.members.length - 1;
    }
    attach(room, idx, token);
    reply(ack, { ok: true, code: room.code });
    broadcast(room);
  });

  socket.on("room:start", (_payload, ack) => {
    const ctx = context();
    if (!ctx) return reply(ack, { error: "You're not in a room" });
    const { room } = ctx;
    if (room.hostToken !== socket.data.token) return reply(ack, { error: "Only the host can start the game" });
    if (room.game && room.game.phase !== "gameOver") return reply(ack, { error: "The game is already running" });
    if (room.members.length < RULES.MIN_PLAYERS) {
      return reply(ack, { error: `You need at least ${RULES.MIN_PLAYERS} players` });
    }
    // The first deal waits until every player has clicked "I'm ready" (the host counts as ready).
    if (!room.game && room.members.some((m) => m.token !== room.hostToken && m.ready !== true)) {
      return reply(ack, { error: "Everyone needs to click “I'm ready” first" });
    }
    room.game = createGame(room.members.map((m) => m.name));
    room.members.forEach((m, i) => { if (m.chipColor) setChipColor(room.game, i, m.chipColor); });
    reply(ack, { ok: true });
    broadcast(room);
  });

  // Host removes someone from the lobby (e.g. a friend who closed their tab).
  socket.on("room:kick", (payload, ack) => {
    const ctx = context();
    if (!ctx) return reply(ack, { error: "You're not in a room" });
    const { room } = ctx;
    if (room.hostToken !== socket.data.token) return reply(ack, { error: "Only the host can do that" });
    if (room.game && room.game.phase !== "gameOver") return reply(ack, { error: "The game has started" });
    const target = room.members[payload?.index];
    if (!target || target.token === room.hostToken) return reply(ack, { error: "Can't remove that player" });
    if (target.socketId) io.to(target.socketId).emit("room:kicked");
    room.members.splice(payload.index, 1);
    room.game = null;
    reply(ack, { ok: true });
    broadcast(room);
  });

  // Anyone can change their own name, even mid-game (names must stay unique in the room).
  socket.on("room:rename", (payload, ack) => {
    const ctx = context();
    if (!ctx) return reply(ack, { error: "You're not in a room" });
    const { room, idx } = ctx;
    const name = cleanName(payload?.name);
    if (!name) return reply(ack, { error: "Please type a name" });
    if (room.members.some((m, i) => i !== idx && m.name.toLowerCase() === name.toLowerCase())) {
      return reply(ack, { error: "Someone here already has that name" });
    }
    if (name === room.members[idx].name) return reply(ack, { ok: true, name });
    room.members[idx].name = name;
    if (room.game) renamePlayer(room.game, idx, name);
    room.lastActive = Date.now();
    reply(ack, { ok: true, name });
    broadcast(room);
  });

  // Pick your chip color (everyone sees it). null goes back to your starting color.
  socket.on("room:chipColor", (payload, ack) => {
    const ctx = context();
    if (!ctx) return reply(ack, { error: "You're not in a room" });
    const { room, idx } = ctx;
    const color = payload?.color == null ? DEFAULT_CHIP_COLORS[idx % DEFAULT_CHIP_COLORS.length] : payload.color;
    if (!/^#[0-9a-f]{6}$/i.test(String(color))) return reply(ack, { error: "That isn't a valid color" });
    room.members[idx].chipColor = String(color).toLowerCase();
    if (room.game) setChipColor(room.game, idx, color);
    reply(ack, { ok: true });
    broadcast(room);
  });

  // Tick "Ready" in the waiting room (just a signal to the host; the host can deal any time with 3+ players).
  socket.on("room:ready", (payload, ack) => {
    const ctx = context();
    if (!ctx) return reply(ack, { error: "You're not in a room" });
    const { room, idx } = ctx;
    if (room.game) return reply(ack, { error: "The game has already started" });
    room.members[idx].ready = payload?.ready === undefined ? !room.members[idx].ready : !!payload.ready;
    reply(ack, { ok: true });
    broadcast(room);
  });

  socket.on("room:leave", (_payload, ack) => {
    if (socket.data?.spectator) {
      const room = rooms.get(socket.data.code);
      const s = room ? spectatorIndex(room, socket.data.token) : -1;
      if (s !== -1) room.spectators.splice(s, 1);
      socket.leave(socket.data.code);
      socket.data = {};
      if (room) broadcast(room);
      return reply(ack, { ok: true });
    }
    const ctx = context();
    if (!ctx) return reply(ack, { ok: true });
    const { room, idx } = ctx;
    socket.leave(room.code);
    socket.data = {};
    if (!room.game) {
      room.members.splice(idx, 1);
      if (room.members.length === 0) rooms.delete(room.code);
      else if (!room.members.some((m) => m.token === room.hostToken)) {
        room.hostToken = room.members[0].token; // the host left: hand the keys to the next person
      }
    } else {
      markDisconnected(room, idx);
      // Leaving on purpose (not a dropped connection): no need to wait for them to come back,
      // so their turns play straight away and "Deal without" is available at once.
      room.members[idx].disconnectedAt = Date.now() - Math.max(AUTO_PLAY_MS, DEAL_WITHOUT_MS);
    }
    reply(ack, { ok: true });
    broadcast(room);
  });

  socket.on("game:action", (payload, ack) => {
    const ctx = context();
    if (!ctx || !ctx.room.game) return reply(ack, { error: "No game in progress" });
    const { room, idx } = ctx;
    const handler = ACTIONS[payload?.type];
    if (!handler) return reply(ack, { error: "Unknown action" });

    const result = handler(room.game, idx, payload, room);
    if (result?.error) return reply(ack, { error: result.error });
    reply(ack, { ok: true });
    broadcast(room);
  });

  // A spectator steps into a disconnected player's seat mid-round and carries on with their hand,
  // score and chips. If the original player comes back later, they watch as a spectator.
  socket.on("room:takeSeat", (payload, ack) => {
    const room = rooms.get(socket.data?.code);
    const s = room ? spectatorIndex(room, socket.data.token) : -1;
    if (!room || s === -1) return reply(ack, { error: "Only someone who is watching can take a seat" });
    const seat = takeableSeats(room).find((x) => x.index === payload?.index);
    if (!seat) return reply(ack, { error: "That seat can't be taken right now" });
    const sp = room.spectators[s];
    const old = room.members[seat.index];
    room.spectators.splice(s, 1);
    room.spectators.push({ token: old.token, name: old.name, socketId: null, connected: false });
    if (room.hostToken === old.token) room.hostToken = sp.token;
    Object.assign(old, { token: sp.token, name: sp.name, socketId: socket.id, connected: true, disconnectedAt: null, ready: true });
    takeOverSeat(room.game, seat.index, sp.name);
    socket.data = { code: room.code, token: sp.token };
    reply(ack, { ok: true });
    broadcast(room);
  });

  // Between rounds: carry on without a player who has been disconnected for DEAL_WITHOUT_MS.
  socket.on("game:dealWithout", (payload, ack) => {
    const ctx = context();
    if (!ctx || !ctx.room.game) return reply(ack, { error: "No game in progress" });
    const { room } = ctx;
    const w = waitingFor(room).find((x) => x.index === payload?.index);
    if (!w) return reply(ack, { error: "That player isn't being waited for" });
    if (w.dealWithoutIn > 0) return reply(ack, { error: `Give ${w.name} a little longer to come back` });
    const result = removePlayer(room.game, w.index);
    if (result?.error) return reply(ack, result);
    // If the host was the one dealt out, the next player still in the game becomes host.
    const g = room.game;
    if (room.hostToken === room.members[w.index].token) {
      let i = nextSeat(g, w.index);
      for (let k = 0; k < room.members.length && !room.members[i].connected; k++) i = nextSeat(g, i);
      room.hostToken = room.members[i].token;
    }
    reply(ack, { ok: true });
    broadcast(room);
  });

  // Anyone can skip the turn of a player who is offline, so the game never gets stuck.
  // (Turns now play themselves after AUTO_PLAY_MS; this is kept as a manual fallback.)
  socket.on("game:skip", (payload, ack) => {
    const ctx = context();
    if (!ctx || !ctx.room.game) return reply(ack, { error: "No game in progress" });
    const { room } = ctx;
    const target = room.game.turn;
    if (room.members[target]?.connected) return reply(ack, { error: "That player is still connected" });
    const result = autoTurn(room.game, target);
    if (result?.error) return reply(ack, { error: result.error });
    reply(ack, { ok: true });
    broadcast(room);
  });

  socket.on("disconnect", () => {
    if (socket.data?.spectator) {
      const room = rooms.get(socket.data.code);
      const sp = room?.spectators[spectatorIndex(room, socket.data.token)];
      if (sp && sp.socketId === socket.id) { sp.connected = false; sp.socketId = null; broadcast(room); }
      return;
    }
    const ctx = context();
    if (!ctx) return;
    const { room, idx } = ctx;
    // Ignore a stale socket (the player already reconnected on a newer one).
    if (room.members[idx].socketId !== socket.id) return;
    markDisconnected(room, idx);
    broadcast(room);
  });
});

// Tidy up rooms that nobody has been connected to for EMPTY_ROOM_MS, so the server doesn't fill up.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.members.some((m) => m.connected) || room.spectators?.some((x) => x.connected)) continue;
    const lastSeen = Math.max(room.lastActive ?? 0, ...room.members.map((m) => m.disconnectedAt ?? 0));
    if (now - lastSeen > EMPTY_ROOM_MS) {
      clearTimeout(room.autoTimer);
      clearTimeout(room.dealTimer);
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

const PORT = process.env.PORT || 3000;
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  httpServer.listen(PORT, () => console.log(`Telefunken is running at http://localhost:${PORT}`));
}

export { httpServer, io, rooms, broadcast };
