// A smoke test of the real server: three "browsers" (socket.io clients) play through setup.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { io as connect } from "socket.io-client";
import { httpServer, io as serverIo } from "../server.js";

await new Promise((resolve) => httpServer.listen(0, resolve));
const url = `http://localhost:${httpServer.address().port}`;
const clients = [];

// A tiny fake browser: remembers the latest room view the server sent it.
function client(name) {
  const socket = connect(url, { forceNew: true });
  const me = { socket, name, token: `${name}-token-${Math.random()}`, view: null };
  socket.on("room", (v) => (me.view = v));
  me.emit = (event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));
  clients.push(me);
  return me;
}
const settle = () => new Promise((r) => setTimeout(r, 80));

after(() => {
  clients.forEach((c) => c.socket.close());
  serverIo.close();
});

test("lobby, start, private hands, actions, reconnect", async () => {
  const [ana, ben, cara] = [client("Ana"), client("Ben"), client("Cara")];

  const created = await ana.emit("room:create", { name: "Ana", token: ana.token });
  assert.ok(created.ok);
  assert.match(created.code, /^[A-Z]{4}$/);

  // Joining: bad code, duplicate name, good joins
  assert.ok((await ben.emit("room:join", { code: "ZZZZ", name: "Ben", token: ben.token })).error);
  assert.ok((await ben.emit("room:join", { code: created.code, name: "ana", token: ben.token })).error);
  assert.ok((await ben.emit("room:join", { code: created.code, name: "Ben", token: ben.token })).ok);
  await settle();
  assert.equal(ana.view.members.length, 2);
  assert.equal(ana.view.isHost, true);
  assert.equal(ben.view.isHost, false);

  // "Ready": the host counts as ready, others tick it themselves
  assert.equal(ana.view.members[0].ready, true);
  assert.equal(ana.view.members[1].ready, false);
  assert.ok((await ben.emit("room:ready", {})).ok);
  await settle();
  assert.equal(ana.view.members[1].ready, true);

  // Can't start with 2 players, and only the host can start
  assert.ok((await ana.emit("room:start")).error);
  assert.ok((await cara.emit("room:join", { code: created.code, name: "Cara", token: cara.token })).ok);
  assert.ok((await ben.emit("room:start")).error);
  // Cara hasn't clicked "I'm ready" yet, so the host can't deal
  assert.match((await ana.emit("room:start")).error, /ready/);
  assert.ok((await cara.emit("room:ready", {})).ok);
  assert.ok((await ana.emit("room:start")).ok);
  await settle();

  // Everyone is at the dealer reveal; then only the dealer (after a chip guess) starts round 1
  assert.equal(ana.view.game.phase, "dealerDraw");
  const seats = [ana, ben, cara];
  const dealer = seats[ana.view.game.dealer], notDealer = seats[(ana.view.game.dealer + 1) % 3];
  assert.equal(dealer.view.game.canDeal, true);
  assert.equal(notDealer.view.game.canDeal, false);
  assert.ok((await notDealer.emit("game:action", { type: "next", guess: "7" })).error);
  assert.ok((await dealer.emit("game:action", { type: "next" })).error); // must guess
  assert.ok((await dealer.emit("game:action", { type: "next", guess: "JOKER" })).ok);
  await settle();
  assert.ok(ana.view.game.guess && ana.view.game.guess.guess === "JOKER");
  for (const p of [ana, ben, cara]) {
    assert.equal(p.view.game.phase, "draw");
    assert.equal(p.view.game.hand.length, 11);
    assert.equal(p.view.game.round, 1);
  }
  // Private hands: nobody receives anyone else's cards
  assert.notDeepEqual(ana.view.game.hand.map((c) => c.id), ben.view.game.hand.map((c) => c.id));
  assert.equal(ana.view.game.players[1].hand, undefined);

  // Out-of-turn draw is refused, cheating attempts are refused
  const game = ana.view.game;
  const starter = [ana, ben, cara][game.turn];
  const other = [ana, ben, cara][(game.turn + 1) % 3];
  assert.ok((await other.emit("game:action", { type: "draw" })).error);
  assert.ok((await starter.emit("game:action", { type: "discard", cardId: 999999 })).error);
  assert.ok((await starter.emit("game:action", { type: "nope" })).error);
  assert.ok((await other.emit("game:action", { type: "layDown", contractId: "clean-trio", groups: "x" })).error);

  // Out-of-turn buy works and shows up for everyone
  assert.ok((await other.emit("game:action", { type: "buy" })).ok);
  await settle();
  assert.equal(other.view.game.players[other.view.game.me].chips, 6);
  assert.equal(starter.view.game.players[other.view.game.me].chips, 6);
  assert.equal(other.view.game.hand.length, 14);

  // The player whose turn it is has to wait a second before drawing, so others can buy first
  assert.match((await starter.emit("game:action", { type: "draw" })).error, /second/);
  assert.ok(starter.view.game.drawWait > 0 && starter.view.game.drawWait <= 1000);
  assert.equal(other.view.game.drawWait, 0);

  // Reconnecting with the same token puts you back in your seat with your hand
  const oldHand = ben.view.game.hand.map((c) => c.id);
  ben.socket.close();
  await settle();
  assert.equal(ana.view.members[1].connected, false);
  const ben2 = client("Ben");
  ben2.token = ben.token;
  assert.ok((await ben2.emit("room:join", { code: created.code, token: ben.token })).ok);
  await settle();
  assert.equal(ben2.view.me, 1);
  assert.deepEqual(ben2.view.game.hand.map((c) => c.id), oldHand);
  assert.equal(ana.view.members[1].connected, true);

  // Renaming mid-game: unique names only, and everyone sees the change
  assert.ok((await ben2.emit("room:rename", { name: "  " })).error);
  assert.ok((await ben2.emit("room:rename", { name: "ANA" })).error);
  assert.ok((await ben2.emit("room:rename", { name: "Benji" })).ok);
  await settle();
  assert.equal(ana.view.members[1].name, "Benji");
  assert.equal(ana.view.game.players[1].name, "Benji");
  assert.equal(cara.view.game.players[1].name, "Benji");

  // Chip colors: visible to everyone, invalid ones refused, null resets
  assert.ok((await ben2.emit("room:chipColor", { color: "nope" })).error);
  assert.ok((await ben2.emit("room:chipColor", { color: "#ff8800" })).ok);
  assert.ok((await ben2.emit("room:ready", { ready: true })).error); // too late: the game has started
  await settle();
  assert.equal(cara.view.game.players[1].chipColor, "#ff8800");
  assert.equal(ana.view.members[1].chipColor, "#ff8800");
  assert.ok((await ben2.emit("room:chipColor", { color: null })).ok);
  await settle();
  assert.notEqual(cara.view.game.players[1].chipColor, "#ff8800");

  // Undo with nothing to undo is refused politely
  const turnPlayer = [ana, ben2, cara][ana.view.game.turn];
  assert.ok((await turnPlayer.emit("game:action", { type: "undo" })).error);
});
