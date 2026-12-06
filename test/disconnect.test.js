// The disconnect rules: auto-play, the deal waiting for missing players, and "Deal without".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { io as connect } from "socket.io-client";
import { removePlayer, nextSeat, createGame, startRound } from "../game/engine.js";

// Short waits so the test doesn't take minutes.
process.env.TF_AUTO_PLAY_MS = "300";
process.env.TF_DEAL_WITHOUT_MS = "600";
const { httpServer, io: serverIo, rooms } = await import("../server.js");

await new Promise((resolve) => httpServer.listen(0, resolve));
const url = `http://localhost:${httpServer.address().port}`;
const sockets = [];
function client(name) {
  const socket = connect(url, { forceNew: true });
  const me = { socket, name, token: `${name}-token-${Math.random()}`, view: null };
  socket.on("room", (v) => (me.view = v));
  me.emit = (event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));
  sockets.push(socket);
  return me;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
after(() => { sockets.forEach((s) => s.close()); serverIo.close(); });

test("engine: a removed player gets no cards and is skipped in turn order", () => {
  const g = createGame(["A", "B", "C", "D"]);
  g.phase = "roundOver";
  g.dealer = 0;
  assert.ok(removePlayer(g, 2).ok);
  assert.equal(nextSeat(g, 1), 3);
  startRound(g);
  assert.equal(g.players[2].hand.length, 0);
  assert.equal(g.players[1].hand.length, 11);
  // Can't go below 2 players, and can't remove mid-round
  assert.ok(removePlayer(g, 1).error);
});

test("engine: removing the dealer passes the deal on", () => {
  const g = createGame(["A", "B", "C", "D"]);
  g.phase = "roundOver";
  g.dealer = 1;
  assert.ok(removePlayer(g, 1).ok);
  assert.equal(g.dealer, 2);
});

test("server: turns auto-play, the deal waits, and Deal without works", async () => {
  const [ana, ben, cara, dan] = [client("Ana"), client("Ben"), client("Cara"), client("Dan")];
  const { code } = await ana.emit("room:create", { name: "Ana", token: ana.token });
  for (const p of [ben, cara, dan]) {
    await p.emit("room:join", { code, name: p.name, token: p.token });
    await p.emit("room:ready", {});
  }
  assert.ok((await ana.emit("room:start")).ok);
  await wait(80);
  const seats = [ana, ben, cara, dan];
  const room = rooms.get(code);
  const g = room.game;
  await seats[g.dealer].emit("game:action", { type: "next", guess: "7" });
  await wait(80);

  // Whoever's turn it is drops out: their turn plays itself.
  const gone = g.turn;
  seats[gone].socket.disconnect();
  await wait(100);
  assert.equal(g.turn, gone, "not auto-played straight away");
  await wait(1400);
  assert.notEqual(g.turn, gone, "auto-played after the grace period");
  assert.equal(g.players[gone].hand.length, 11);

  // Force the end of the round: the next deal must wait for the missing player.
  g.phase = "roundOver";
  if (g.dealer === gone) g.dealer = nextSeat(g, gone);
  const here = seats.filter((_, i) => i !== gone);
  room.members[gone].disconnectedAt = Date.now(); // restart their clock for this part of the test
  await here[0].emit("room:rename", { name: here[0].name + "x" });
  await wait(80);
  const dealerSeat = seats[g.dealer];
  assert.equal(dealerSeat.view.game.canDeal, false);
  assert.equal(dealerSeat.view.game.waitingFor[0].index, gone);
  assert.match((await dealerSeat.emit("game:action", { type: "next", guess: "7" })).error, /Waiting for/);
  // Too soon for "Deal without"
  assert.ok((await here[0].emit("game:dealWithout", { index: gone })).error);
  await wait(800);
  assert.equal(dealerSeat.view.game.waitingFor[0].dealWithoutIn, 0, "button appears on its own");
  assert.ok((await here[0].emit("game:dealWithout", { index: gone })).ok);
  await wait(80);
  assert.equal(dealerSeat.view.game.canDeal, true);
  assert.ok((await dealerSeat.emit("game:action", { type: "next", guess: "7" })).ok);
  assert.equal(g.players[gone].hand.length, 0);
  assert.equal(g.players[gone].left, true);

  // The player who left can come back and watch.
  const back = client("Back");
  back.token = seats[gone].token;
  assert.ok((await back.emit("room:join", { code, token: back.token })).ok);
  await wait(80);
  assert.equal(back.view.game.players[gone].left, true);
  assert.equal(back.view.game.hand.length, 0);
});

test("server: spectators watch, can take over a disconnected seat mid-round, and the original comes back as a spectator", async () => {
  const [a, b, c] = [client("Ari"), client("Bo"), client("Cy")];
  const { code } = await a.emit("room:create", { name: "Ari", token: a.token });
  for (const p of [b, c]) {
    await p.emit("room:join", { code, name: p.name, token: p.token });
    await p.emit("room:ready", {});
  }
  await a.emit("room:start");
  const room = rooms.get(code);
  const g = room.game;
  const seats = [a, b, c];
  await seats[g.dealer].emit("game:action", { type: "next", guess: "7" });

  // Someone new joins mid-game: they become a spectator and see no cards.
  const sam = client("Sam");
  const joined = await sam.emit("room:join", { code, name: "Sam", token: sam.token });
  assert.equal(joined.spectator, true);
  await wait(80);
  assert.equal(sam.view.game.spectator, true);
  assert.equal(sam.view.game.hand.length, 0);
  assert.deepEqual(sam.view.game.takeable, []);
  // Spectators can't play
  assert.ok((await sam.emit("game:action", { type: "draw" })).error);

  // A player (not on turn) drops: Sam can take over, keeping their exact hand.
  const gone = (g.turn + 1) % 3;
  const handBefore = g.players[gone].hand.map((x) => x.id);
  const scoreBefore = g.players[gone].score;
  const goneToken = seats[gone].token;
  seats[gone].socket.disconnect();
  await wait(100);
  assert.equal(sam.view.game.takeable[0].index, gone);
  assert.ok((await sam.emit("room:takeSeat", { index: gone })).ok);
  await wait(80);
  assert.equal(g.players[gone].name, "Sam");
  assert.deepEqual(sam.view.game.hand.map((x) => x.id), handBefore);
  assert.equal(g.players[gone].score, scoreBefore);
  assert.equal(sam.view.game.spectator, undefined);

  // The original player comes back: they watch now.
  const back = client("Back2");
  back.token = goneToken;
  const res = await back.emit("room:join", { code, token: goneToken });
  assert.equal(res.spectator, true);
  await wait(80);
  assert.equal(back.view.game.hand.length, 0);
});

test("server: only a limited number of tables can exist at once", async () => {
  const made = [];
  let refused = null;
  for (let i = 0; i < 12; i++) {
    const p = client(`T${i}`);
    const res = await p.emit("room:create", { name: `T${i}`, token: p.token });
    if (res.error) { refused = res.error; break; }
    made.push(res.code);
  }
  assert.match(refused, /busy/);
  assert.equal(rooms.size, 10);
});
