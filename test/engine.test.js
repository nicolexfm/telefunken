import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  RULES, createGame, startRound, nextRound, drawFromPile, buyDiscard,
  layDown, addCards, newMeld, discard, autoTurn, viewFor, undo, renamePlayer, setChipColor, DEFAULT_CHIP_COLORS,
} from "../game/engine.js";
import { buildDeck } from "../game/cards.js";
import { c, hand } from "./helpers.js";

// Build a rigged deck: three 11-card hands, the flipped discard, then the draw pile (top first).
function rigged({ hands, discardCard, pile }) {
  return [...hands.flat(), discardCard, ...pile];
}

const junk = () => hand("2♣", "4♦", "6♠", "8♥", "10♣", "Q♦", "3♠", "5♥", "7♦", "9♠", "K♣");

function newGame() {
  const state = createGame(["Ana", "Ben", "Cara"]);
  state.dealer = 0; // so Ben (seat 1) goes first
  return state;
}

describe("Setup", () => {
  test("first dealer is whoever gets the first diamond", () => {
    const state = createGame(["Ana", "Ben", "Cara"]);
    const last = state.dealerDraw[state.dealerDraw.length - 1];
    assert.equal(last.card.suit, "♦");
    assert.equal(state.dealer, last.player);
    // nobody before that got a diamond
    assert.ok(state.dealerDraw.slice(0, -1).every((d) => d.card.suit !== "♦"));
  });

  test("a round deals 11 each, one discard, the rest is the pile", () => {
    const state = newGame();
    startRound(state);
    assert.ok(state.players.every((p) => p.hand.length === 11));
    assert.equal(state.discard.length, 1);
    assert.equal(state.drawPile.length, buildDeck(3).length - 34);
    assert.equal(state.turn, 1);
    assert.equal(state.phase, "draw");
  });

  test("starting the game with nextRound() deals round 1", () => {
    const state = newGame();
    assert.ok(nextRound(state, state.dealer, "7").ok);
    assert.equal(state.round, 1);
  });
});

describe("Drawing", () => {
  test("draw adds a card and moves to the play phase", () => {
    const state = newGame();
    startRound(state);
    assert.ok(drawFromPile(state, 1).ok);
    assert.equal(state.players[1].hand.length, 12);
    assert.equal(state.phase, "play");
  });

  test("you can't draw out of turn or twice", () => {
    const state = newGame();
    startRound(state);
    assert.ok(drawFromPile(state, 2).error);
    drawFromPile(state, 1);
    assert.ok(drawFromPile(state, 1).error);
  });

  test("an empty draw pile is refilled from the discards", () => {
    const state = newGame();
    startRound(state);
    state.discard = [c("2♠"), c("3♠"), c("4♠"), c("5♠")];
    state.drawPile = [];
    assert.ok(drawFromPile(state, 1).ok);
    assert.equal(state.discard.length, 1);
    assert.equal(state.drawPile.length, 2); // 3 reshuffled, 1 drawn
  });
});

describe("Buying the discard", () => {
  test("out of turn: costs a chip, gives discard + 2 cards, turn is unchanged", () => {
    const state = newGame();
    startRound(state);
    const top = state.discard[0];
    const res = buyDiscard(state, 2);
    assert.ok(res.ok);
    assert.equal(res.onTurn, false);
    assert.equal(state.players[2].chips, RULES.CHIPS - 1);
    assert.equal(state.players[2].hand.length, 11 + 1 + RULES.BUY_PENALTY_CARDS);
    assert.ok(state.players[2].hand.some((x) => x.id === top.id));
    assert.equal(state.turn, 1);
    assert.equal(state.phase, "draw");
  });

  test("the discard can only be bought once", () => {
    const state = newGame();
    startRound(state);
    buyDiscard(state, 2);
    assert.ok(buyDiscard(state, 0).error);
  });

  test("on your own turn it replaces your draw", () => {
    const state = newGame();
    startRound(state);
    const res = buyDiscard(state, 1);
    assert.equal(res.onTurn, true);
    assert.equal(state.phase, "play");
    assert.ok(drawFromPile(state, 1).error);
  });

  test("can't buy after the current player has drawn", () => {
    const state = newGame();
    startRound(state);
    drawFromPile(state, 1);
    assert.ok(buyDiscard(state, 2).error);
  });

  test("can't buy the card you just discarded", () => {
    const state = newGame();
    startRound(state);
    drawFromPile(state, 1);
    discard(state, 1, state.players[1].hand[0].id);
    assert.ok(buyDiscard(state, 1).error);
    assert.ok(buyDiscard(state, 2).ok);
  });

  test("you need a chip", () => {
    const state = newGame();
    startRound(state);
    state.players[2].chips = 0;
    assert.match(buyDiscard(state, 2).error, /chips/);
  });
});

describe("Laying down, adding, going out", () => {
  // Ben (seat 1) holds two fives (5s and 6s) + a 9♣. The top of the pile is a 5♥.
  function fivesGame() {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("5♠", "5♥", "5♦", "5♣", "5♠", "6♠", "6♥", "6♦", "6♣", "6♠", "9♣"), junk()],
      discardCard: c("K♦"),
      pile: hand("5♥", "2♦", "3♦", "4♦"),
    }));
    return state;
  }

  test("can't lay down before drawing", () => {
    const state = fivesGame();
    const ids = state.players[1].hand.map((x) => x.id);
    assert.ok(layDown(state, 1, "two-fives", [ids.slice(0, 5), ids.slice(5, 10)]).error);
  });

  test("a full round: lay down, add a card, discard last card = earthquake", () => {
    const state = fivesGame();
    drawFromPile(state, 1); // draws 5♥
    const h = state.players[1].hand;
    const fives = h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id);
    const sixes = h.filter((x) => x.rank === "6").map((x) => x.id);
    const res = layDown(state, 1, "two-fives", [fives, sixes]);
    assert.ok(res.ok, res.error);
    assert.equal(state.melds.length, 2);
    assert.ok(state.players[1].laidDown);
    assert.ok(!state.players[1].contractsLeft.includes("two-fives"));

    // 2 cards left: 9♣ and the spare 5♥. Add 5♥ to the fives.
    const spare = state.players[1].hand.find((x) => x.rank === "5");
    const fivesMeld = state.melds.find((m) => m.rank === "5");
    assert.ok(addCards(state, 1, fivesMeld.id, [spare.id]).ok);
    // The added card leaves the table and goes into the discard pile (under the top card)
    const m5 = state.melds.find((m) => m.rank === "5");
    assert.equal(m5.cards.length, 5);
    assert.equal(m5.added, 1);
    assert.equal(state.discard[state.discard.length - 2].id, spare.id);
    assert.equal(state.discard[state.discard.length - 1].rank, "K"); // top card unchanged

    // Last card: discarding it ends the round.
    const out = discard(state, 1, state.players[1].hand[0].id);
    assert.ok(out.wentOut);
    assert.equal(state.phase, "roundOver");

    const result = state.roundResult;
    assert.ok(result.earthquake);
    assert.equal(result.rows[1].roundScore, 0);
    assert.equal(result.rows[0].multiplier, 3);
    assert.equal(result.rows[0].roundScore, result.rows[0].points * 3);
    // Players who never laid down are credited with their first unfinished contract.
    assert.equal(result.rows[0].contractId, "clean-trio");
    assert.ok(!state.players[0].contractsLeft.includes("clean-trio"));
  });

  test("no earthquake if you laid down on an EARLIER turn, even if nobody else laid down", () => {
    const state = fivesGame();
    drawFromPile(state, 1); // draws 5♥
    const h = state.players[1].hand;
    assert.ok(layDown(state, 1, "two-fives", [
      h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id),
      h.filter((x) => x.rank === "6").map((x) => x.id),
    ]).ok);
    // Ben keeps the spare 5 and discards the 9; play goes round the table.
    discard(state, 1, state.players[1].hand.find((x) => x.rank === "9").id);
    for (const p of [2, 0]) { drawFromPile(state, p); discard(state, p, state.players[p].hand.find((x) => x.rank !== "JOKER").id); }
    // Next turn: Ben draws, adds his spare 5, and goes out with his last card.
    drawFromPile(state, 1);
    const spare = state.players[1].hand.find((x) => x.rank === "5");
    assert.ok(addCards(state, 1, state.melds.find((m) => m.rank === "5").id, [spare.id]).ok);
    const out = discard(state, 1, state.players[1].hand[0].id);
    assert.ok(out.wentOut);
    assert.equal(state.roundResult.earthquake, false);
    assert.equal(state.sheet[1]["two-fives"].kind, "out");
  });

  test("no earthquake if someone else had already laid down", () => {
    const state = fivesGame();
    drawFromPile(state, 1);
    state.players[2].laidDown = true;
    state.players[2].laidContract = "clean-trio";
    state.players[2].contractsLeft = state.players[2].contractsLeft.slice(1);
    const h = state.players[1].hand;
    layDown(state, 1, "two-fives", [
      h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id),
      h.filter((x) => x.rank === "6").map((x) => x.id),
    ]);
    addCards(state, 1, state.melds.find((m) => m.rank === "5").id, [state.players[1].hand.find((x) => x.rank === "5").id]);
    discard(state, 1, state.players[1].hand[0].id);
    assert.equal(state.roundResult.earthquake, false);
    assert.equal(state.roundResult.rows[0].multiplier, 1);
    // Cara laid down her own contract, so she keeps that credit.
    assert.equal(state.roundResult.rows[2].contractId, "clean-trio");
  });

  test("you must keep a card to discard", () => {
    const state = fivesGame();
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    const fives = h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id);
    const sixes = h.filter((x) => x.rank === "6").map((x) => x.id);
    layDown(state, 1, "two-fives", [fives, sixes]);
    const meldId = state.melds[0].id;
    const both = state.players[1].hand.map((x) => x.id);
    assert.match(addCards(state, 1, meldId, both).error, /Keep at least one card/);
  });

  test("can't add to melds before laying down", () => {
    const state = fivesGame();
    drawFromPile(state, 1);
    assert.ok(addCards(state, 1, 1, [state.players[1].hand[0].id]).error);
  });

  test("an invalid contract is rejected and the hand is unchanged", () => {
    const state = fivesGame();
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    const fives = h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id);
    const almostSixes = [...h.filter((x) => x.rank === "6").slice(0, 4), h.find((x) => x.rank === "9")].map((x) => x.id);
    const before = h.length;
    const res = layDown(state, 1, "two-fives", [fives, almostSixes]);
    assert.match(res.error, /same rank/);
    assert.equal(state.players[1].hand.length, before);
    assert.equal(state.melds.length, 0);
  });

  test("can't use a contract twice", () => {
    const state = fivesGame();
    drawFromPile(state, 1);
    state.players[1].contractsLeft = state.players[1].contractsLeft.filter((id) => id !== "two-fives");
    const h = state.players[1].hand;
    assert.match(
      layDown(state, 1, "two-fives", [h.slice(0, 5).map((x) => x.id), h.slice(5, 10).map((x) => x.id)]).error,
      /already completed/
    );
  });

  test("new melds after laying down; runs added at either end", () => {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("4♠", "4♥", "4♦", "5♣", "6♣", "7♣", "9♠", "9♠", "9♥", "J♦", "J♠"), junk()],
      discardCard: c("K♦"),
      pile: hand("8♠", "2♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    const ids = (pred) => h.filter(pred).map((x) => x.id);
    assert.ok(layDown(state, 1, "clean-trio", [ids((x) => x.rank === "4")]).ok);
    assert.ok(newMeld(state, 1, ids((x) => x.suit === "♣")).ok); // 5♣ 6♣ 7♣ run
    const run = state.melds.find((m) => m.kind === "run");
    assert.equal(run.low, 5);
    assert.equal(run.high, 7);
    assert.ok(newMeld(state, 1, ids((x) => x.rank === "9")).ok); // set of 9s
    assert.ok(newMeld(state, 1, ids((x) => x.rank === "J")).error); // only two jacks
  });

  test("a joker doesn't steal the spot a real card needs", () => {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("4♠", "4♥", "4♦", "5♣", "6♣", "7♣", "JOKER", "8♣", "2♠", "3♥", "K♥"), junk()],
      discardCard: c("K♦"),
      pile: hand("9♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    layDown(state, 1, "clean-trio", [h.filter((x) => x.rank === "4").map((x) => x.id)]);
    newMeld(state, 1, h.filter((x) => x.suit === "♣" && ["5", "6", "7"].includes(x.rank)).map((x) => x.id));
    const run = state.melds.find((m) => m.kind === "run");
    const both = state.players[1].hand.filter((x) => x.rank === "JOKER" || x.rank === "8").map((x) => x.id);
    assert.ok(addCards(state, 1, run.id, both).ok);
    const updated = state.melds.find((m) => m.id === run.id);
    assert.equal(updated.high, 9); // 5 6 7 8 JOKER(9)
  });

  test("addCards is all-or-nothing", () => {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("4♠", "4♥", "4♦", "5♣", "6♣", "7♣", "8♣", "2♠", "3♥", "K♥", "K♠"), junk()],
      discardCard: c("K♦"),
      pile: hand("9♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    layDown(state, 1, "clean-trio", [h.filter((x) => x.rank === "4").map((x) => x.id)]);
    newMeld(state, 1, h.filter((x) => x.suit === "♣" && ["5", "6", "7"].includes(x.rank)).map((x) => x.id));
    const run = state.melds.find((m) => m.kind === "run");
    const eight = state.players[1].hand.find((x) => x.rank === "8");
    const king = state.players[1].hand.find((x) => x.rank === "K");
    const handBefore = state.players[1].hand.length;
    assert.ok(addCards(state, 1, run.id, [eight.id, king.id]).error);
    assert.equal(state.players[1].hand.length, handBefore);
    assert.equal(state.melds.find((m) => m.id === run.id).cards.length, 3);
  });
});

describe("Turns, scoring and the end of the game", () => {
  test("discarding passes the turn and opens a buying window", () => {
    const state = newGame();
    startRound(state);
    drawFromPile(state, 1);
    const card = state.players[1].hand[0];
    assert.ok(discard(state, 1, card.id).ok);
    assert.equal(state.turn, 2);
    assert.equal(state.phase, "draw");
    assert.equal(state.discard[state.discard.length - 1].id, card.id);
    assert.ok(state.discardBuyable);
  });

  test("the deal passes to the next player when a round ends, and only the dealer can deal", () => {
    const state = newGame();
    startRound(state);
    const dealer = state.dealer;
    // seat on turn lays down and goes out
    const me = state.turn;
    state.players[me].laidDown = true;
    state.players[me].hand = [state.players[me].hand[0]];
    state.phase = "play";
    assert.ok(discard(state, me, state.players[me].hand[0].id).ok);
    assert.equal(state.phase, "roundOver");
    const next = (dealer + 1) % 3;
    assert.equal(state.dealer, next); // D has already moved
    assert.match(nextRound(state, (next + 1) % 3, "7").error, /Only the dealer/);
    assert.match(nextRound(state, next, null).error, /guess/);
    assert.equal(state.phase, "roundOver");
    assert.ok(nextRound(state, next, "7").ok);
    assert.equal(state.round, 2);
    assert.equal(state.turn, (next + 1) % 3);
  });

  test("if the dealer is offline, anyone can deal", () => {
    const state = newGame();
    const other = (state.dealer + 1) % 3;
    assert.ok(nextRound(state, other, "7", { dealerOnline: false }).ok);
  });

  test("final scores: more than 4 chips left costs 100 points", () => {
    const state = newGame();
    state.round = 6;
    startRound(state, rigged({
      hands: [junk(), hand("A♠", "A♥", "A♦", "A♣", "A♠", "K♠", "K♥", "K♦", "K♣", "K♠", "9♣"), junk()],
      discardCard: c("2♦"),
      pile: hand("A♥"),
    }));
    // Everyone is on their last contract.
    for (const p of state.players) p.contractsLeft = ["escalada"];
    state.players[2].chips = 4; // exactly 4 is fine
    state.players[0].chips = 2;
    // Ben goes out with one card
    drawFromPile(state, 1);
    state.players[1].laidDown = true;
    state.players[1].laidContract = "escalada";
    state.players[1].contractsLeft = [];
    state.players[1].hand = [c("2♠")];
    discard(state, 1, state.players[1].hand[0].id);
    assert.equal(state.phase, "gameOver");
    const byName = Object.fromEntries(state.final.map((r) => [r.name, r]));
    assert.equal(byName.Ben.chipPenalty, 100); // 7 chips
    assert.equal(byName.Cara.chipPenalty, 0); // 4 chips
    assert.equal(byName.Ana.chipPenalty, 0); // 2 chips
    assert.equal(byName.Ben.finalScore, byName.Ben.score - 100);
    assert.equal(state.final[0].rank, 1);
  });

  test("skipping an offline player draws and discards for them", () => {
    const state = newGame();
    startRound(state);
    const res = autoTurn(state, 1);
    assert.ok(res.ok);
    assert.equal(state.turn, 2);
    assert.equal(state.players[1].hand.length, 11);
  });
});

describe("What each player sees", () => {
  test("you see your own hand but only card counts for others", () => {
    const state = newGame();
    startRound(state);
    const view = viewFor(state, 0);
    assert.equal(view.hand.length, 11);
    assert.equal(view.players[1].cards, 11);
    assert.equal(view.players[1].hand, undefined);
    // the draw pile contents are never sent
    assert.equal(typeof view.pile, "number");
    assert.equal(view.drawPile, undefined);
  });

  test("canBuy follows the rules", () => {
    const state = newGame();
    startRound(state);
    assert.equal(viewFor(state, 2).canBuy, true);
    drawFromPile(state, 1);
    assert.equal(viewFor(state, 2).canBuy, false);
  });
});

describe("Score sheet", () => {
  // Ben (seat 1) lays down two fives and has a spare 5 and a 9 left.
  function benLaidDown() {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("5♠", "5♥", "5♦", "5♣", "5♠", "6♠", "6♥", "6♦", "6♣", "6♠", "9♣"), junk()],
      discardCard: c("K♦"),
      pile: hand("5♥", "2♦", "3♦", "4♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    layDown(state, 1, "two-fives", [
      h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id),
      h.filter((x) => x.rank === "6").map((x) => x.id),
    ]);
    return state;
  }
  function benGoesOut(state) {
    const spare = state.players[1].hand.find((x) => x.rank === "5");
    addCards(state, 1, state.melds.find((m) => m.rank === "5").id, [spare.id]);
    discard(state, 1, state.players[1].hand[0].id);
  }

  test("laying down puts a dot on the sheet; nothing else is marked", () => {
    const state = benLaidDown();
    assert.deepEqual(state.sheet[1]["two-fives"], { kind: "down", laid: true, score: null });
    assert.deepEqual(state.sheet[0], {});
    assert.deepEqual(state.sheet[2], {});
    assert.equal(viewFor(state, 0).sheet[1]["two-fives"].kind, "down");
  });

  test("going out with an earthquake writes /// and everyone else's tripled score", () => {
    const state = benLaidDown();
    benGoesOut(state);
    const rows = state.roundResult.rows;
    assert.deepEqual(state.sheet[1]["two-fives"], { kind: "quake", laid: true, score: 0 });
    // players who never laid down are credited with their first unfinished contract
    assert.deepEqual(state.sheet[0]["clean-trio"], { kind: "score", laid: false, score: rows[0].roundScore });
    assert.equal(rows[0].roundScore, rows[0].points * 3);
  });

  test("going out without an earthquake writes // ; others who laid down keep their dot", () => {
    const state = benLaidDown();
    state.players[2].laidDown = true;
    state.players[2].laidContract = "clean-trio";
    state.players[2].contractsLeft = state.players[2].contractsLeft.slice(1);
    state.sheet[2]["clean-trio"] = { kind: "down", laid: true, score: null };
    benGoesOut(state);
    assert.deepEqual(state.sheet[1]["two-fives"], { kind: "out", laid: true, score: 0 });
    const caraPoints = state.roundResult.rows[2].points;
    assert.deepEqual(state.sheet[2]["clean-trio"], { kind: "score", laid: true, score: caraPoints });
  });

  test("the sheet keeps earlier rounds when a new round starts", () => {
    const state = benLaidDown();
    benGoesOut(state);
    nextRound(state, state.dealer, "7");
    assert.equal(state.sheet[1]["two-fives"].kind, "quake");
    assert.ok(state.sheet[0]["clean-trio"]);
  });
});

describe("No buying after laying down", () => {
  test("a player who has laid down can't buy the discard, and the button is hidden", () => {
    const state = newGame();
    startRound(state);
    state.players[2].laidDown = true;
    assert.match(buyDiscard(state, 2).error, /after laying down/);
    assert.equal(state.players[2].chips, RULES.CHIPS); // and no chip was spent
    assert.equal(viewFor(state, 2).canBuy, false);
    assert.equal(viewFor(state, 0).canBuy, true);
  });

  test("it applies on your own turn too, but only until the round ends", () => {
    const state = newGame();
    startRound(state);
    state.players[1].laidDown = true; // seat 1 is on turn
    assert.ok(buyDiscard(state, 1).error);
    state.phase = "roundOver";
    nextRound(state, state.dealer, "7");
    assert.equal(state.players[1].laidDown, false);
    assert.ok(buyDiscard(state, 0).ok || buyDiscard(state, 2).ok);
  });
});

describe("Undo", () => {
  // Ben (seat 1) has drawn, then lays down "one five" (final), and still holds a spare 5, five 6s and a 9.
  function benDown() {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("5♠", "5♥", "5♦", "5♣", "5♠", "6♠", "6♥", "6♦", "6♣", "6♠", "9♣"), junk()],
      discardCard: c("K♦"),
      pile: hand("5♥", "2♦", "3♦", "4♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    const fives = h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id);
    assert.ok(layDown(state, 1, "one-five", [fives]).ok);
    return state;
  }
  const sixes = (state, n) => state.players[1].hand.filter((x) => x.rank === "6").slice(0, n).map((x) => x.id);

  test("laying down your contract can NOT be undone", () => {
    const state = benDown();
    assert.equal(state.players[1].laidDown, true);
    assert.equal(viewFor(state, 1).canUndo, false);
    assert.match(undo(state, 1).error, /nothing to undo/);
    assert.equal(state.players[1].laidDown, true);
    assert.equal(state.melds.length, 1);
    assert.equal(state.sheet[1]["one-five"].kind, "down");
  });

  test("adding a card to a meld can be undone", () => {
    const state = benDown();
    const spare = state.players[1].hand.find((x) => x.rank === "5");
    const handBefore = state.players[1].hand.map((x) => x.id);
    const pileSize = state.discard.length;
    assert.ok(addCards(state, 1, state.melds[0].id, [spare.id]).ok);
    assert.equal(viewFor(state, 1).canUndo, true);
    assert.equal(viewFor(state, 0).canUndo, false); // only the player on turn sees it
    assert.ok(undo(state, 1).ok);
    assert.deepEqual(state.players[1].hand.map((x) => x.id), handBefore);
    assert.equal(state.melds[0].added ?? 0, 0);
    assert.equal(state.discard.length, pileSize);
    assert.equal(state.players[1].laidDown, true); // laying down itself stays
    assert.equal(viewFor(state, 1).canUndo, false);
  });

  test("a new meld can be undone, and moves are undone one at a time, newest first", () => {
    const state = benDown();
    assert.ok(newMeld(state, 1, sixes(state, 3)).ok);
    const spare = state.players[1].hand.find((x) => x.rank === "5");
    assert.ok(addCards(state, 1, state.melds[0].id, [spare.id]).ok);
    assert.equal(state.melds.length, 2);

    assert.ok(undo(state, 1).ok); // the add
    assert.equal(state.melds.length, 2);
    assert.ok(state.players[1].hand.some((x) => x.id === spare.id));
    assert.ok(undo(state, 1).ok); // the new meld
    assert.equal(state.melds.length, 1);
    assert.equal(state.players[1].hand.filter((x) => x.rank === "6").length, 5);
    assert.match(undo(state, 1).error, /nothing to undo/);
  });

  test("you can't undo someone else's move, or after your turn has ended", () => {
    const state = benDown();
    newMeld(state, 1, sixes(state, 3));
    assert.ok(undo(state, 2).error); // not Cara's turn
    discard(state, 1, state.players[1].hand[0].id);
    assert.equal(state.undo.length, 0);
    assert.ok(undo(state, 1).error);
    assert.ok(undo(state, 2).error); // Cara hasn't even drawn yet
  });
});

describe("Renaming", () => {
  test("a name change shows up in the game, the log and the results", () => {
    const state = newGame();
    startRound(state);
    state.roundResult = { rows: [{ player: 1, name: "Ben" }] };
    assert.ok(renamePlayer(state, 1, "Benji").ok);
    assert.equal(state.players[1].name, "Benji");
    assert.equal(state.roundResult.rows[0].name, "Benji");
    assert.match(state.log[state.log.length - 1], /Ben is now called Benji/);
    assert.equal(viewFor(state, 0).players[1].name, "Benji");
  });
});

describe("Where added cards go", () => {
  test("a run keeps every added card on the table", () => {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("4♠", "4♥", "4♦", "5♣", "6♣", "7♣", "8♣", "9♣", "2♠", "3♥", "K♥"), junk()],
      discardCard: c("K♦"),
      pile: hand("9♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    layDown(state, 1, "clean-trio", [h.filter((x) => x.rank === "4").map((x) => x.id)]);
    newMeld(state, 1, h.filter((x) => x.suit === "♣" && ["5", "6", "7"].includes(x.rank)).map((x) => x.id));
    const run = () => state.melds.find((m) => m.kind === "run");
    const discardBefore = state.discard.length;
    const eight = state.players[1].hand.find((x) => x.rank === "8");
    assert.ok(addCards(state, 1, run().id, [eight.id]).ok);
    const nine = state.players[1].hand.find((x) => x.rank === "9" && x.suit === "♣");
    assert.ok(addCards(state, 1, run().id, [nine.id]).ok);
    assert.equal(run().cards.length, 5);
    assert.equal(run().high, 9);
    assert.equal(run().added, undefined);
    assert.equal(state.discard.length, discardBefore); // nothing went to the discard pile
  });

  test("a set sends added cards to the discard pile and keeps accepting cards", () => {
    const state = newGame();
    startRound(state, rigged({
      hands: [junk(), hand("5♠", "5♥", "5♦", "5♣", "5♠", "6♠", "6♥", "6♦", "6♣", "6♠", "9♣"), junk()],
      discardCard: c("K♦"),
      pile: hand("5♥", "2♦", "3♦", "4♦"),
    }));
    drawFromPile(state, 1);
    const h = state.players[1].hand;
    layDown(state, 1, "two-fives", [h.filter((x) => x.rank === "5").slice(0, 5).map((x) => x.id), h.filter((x) => x.rank === "6").map((x) => x.id)]);
    const before = state.discard.length;
    const spare = state.players[1].hand.find((x) => x.rank === "5");
    assert.ok(addCards(state, 1, state.melds.find((m) => m.rank === "5").id, [spare.id]).ok);
    assert.equal(state.discard.length, before + 1);
  });
});

describe("Chip colors", () => {
  test("everyone starts with a different color, and it is visible to all", () => {
    const state = newGame();
    const colors = state.players.map((p) => p.chipColor);
    assert.equal(new Set(colors).size, colors.length);
    assert.equal(colors[0], DEFAULT_CHIP_COLORS[0]);
    assert.deepEqual(viewFor(state, 0).players.map((p) => p.chipColor), colors);
  });
  test("a player can pick a color, but only a valid one", () => {
    const state = newGame();
    assert.ok(setChipColor(state, 1, "#12AB34").ok);
    assert.equal(viewFor(state, 0).players[1].chipColor, "#12ab34");
    assert.ok(setChipColor(state, 1, "red").error);
    assert.ok(setChipColor(state, 1, "#12ab3").error);
    assert.equal(state.players[1].chipColor, "#12ab34");
  });
});

describe("Buying on your own turn", () => {
  test("you get the discard + 2 penalty cards + your normal draw card", () => {
    const state = newGame();
    startRound(state, rigged({ hands: [junk(), junk(), junk()], discardCard: c("K♦"), pile: hand("2♦", "3♦", "4♦", "5♦", "6♦") }));
    assert.equal(state.turn, 1); // Ben goes first, so this is also "first player of the round picks up the discard"
    const before = state.players[1].hand.length;
    const pileBefore = state.drawPile.length;
    assert.ok(buyDiscard(state, 1).ok);
    assert.equal(state.players[1].hand.length, before + 4); // K♦ + 2 + 1
    assert.equal(state.drawPile.length, pileBefore - 3);
    assert.equal(state.players[1].chips, RULES.CHIPS - 1);
    assert.equal(state.phase, "play");
    assert.ok(state.players[1].hand.some((x) => x.rank === "K" && x.suit === "♦"));
  });

  test("out of turn it is still the discard + 2 cards only", () => {
    const state = newGame();
    startRound(state, rigged({ hands: [junk(), junk(), junk()], discardCard: c("K♦"), pile: hand("2♦", "3♦", "4♦", "5♦", "6♦") }));
    const before = state.players[2].hand.length;
    assert.ok(buyDiscard(state, 2).ok);
    assert.equal(state.players[2].hand.length, before + 3);
    assert.equal(state.phase, "draw"); // the turn is unchanged
  });
});

describe("The draw pile running out", () => {
  test("drawing from an empty pile reshuffles the discard pile (keeping the top card)", () => {
    const state = newGame();
    startRound(state, rigged({ hands: [junk(), junk(), junk()], discardCard: c("K♦"), pile: [] }));
    state.discard = hand("2♦", "3♦", "4♦", "5♦", "9♠");
    state.drawPile = [];
    assert.ok(drawFromPile(state, 1).ok);
    assert.equal(state.discard.length, 1);
    assert.equal(state.discard[0].rank, "9"); // top card stays
    assert.equal(state.drawPile.length, 3); // 4 reshuffled, 1 drawn
    assert.match(state.log.join(" "), /reshuffled/);
  });

  test("buying works too when the draw pile is empty", () => {
    const state = newGame();
    startRound(state, rigged({ hands: [junk(), junk(), junk()], discardCard: c("K♦"), pile: [] }));
    state.discard = hand("2♦", "3♦", "4♦", "5♦", "6♦", "9♠");
    state.drawPile = [];
    assert.ok(buyDiscard(state, 2).ok);
    assert.equal(state.players[2].hand.length, 11 + 3);
  });

  test("if there is truly nothing left, drawing is refused politely", () => {
    const state = newGame();
    startRound(state, rigged({ hands: [junk(), junk(), junk()], discardCard: c("K♦"), pile: [] }));
    state.drawPile = [];
    state.discard = hand("9♠");
    assert.match(drawFromPile(state, 1).error, /no cards left/);
  });
});

describe("One joker per contract", () => {
  const J = { id: 900, suit: null, rank: "JOKER" }, J2 = { id: 901, suit: null, rank: "JOKER" };
  function twoTrios(jokersInFirst, jokersInSecond) {
    const state = newGame();
    const h = [...hand("5♠", "5♥", "6♠", "6♥", "6♦", "9♣", "9♦", "K♣", "K♦", "2♣", "3♣")];
    startRound(state, rigged({ hands: [junk(), [...h, J, J2].slice(0, 11), junk()], discardCard: c("K♦"), pile: hand("4♦", "3♦", "2♦") }));
    state.players[1].hand = [...hand("5♠", "5♥", "6♠", "6♥", "6♦"), J, J2, ...hand("9♣", "9♦", "K♣", "2♣")];
    drawFromPile(state, 1);
    const ids = (cards) => cards.map((x) => x.id);
    const find = (r, n) => state.players[1].hand.filter((x) => x.rank === r).slice(0, n);
    const g1 = [...find("5", 2), ...(jokersInFirst ? [J] : find("9", 1))];
    const g2 = [...find("6", 2), ...(jokersInSecond ? [J2] : find("6", 3).slice(2))];
    return layDown(state, 1, "two-trios", [ids(g1), ids(g2)]);
  }
  test("one joker in the whole contract is fine", () => {
    assert.ok(twoTrios(true, false).ok);
  });
  test("a joker in each set of a two-set contract is refused", () => {
    assert.match(twoTrios(true, true).error, /one joker/);
  });
});

describe("The dealer's chip guess", () => {
  const riggedWithBottom = (bottom) => rigged({ hands: [junk(), junk(), junk()], discardCard: c("K♦"), pile: [...hand("2♦", "3♦"), bottom] });
  test("a correct guess wins the dealer a chip", () => {
    const state = newGame();
    startRound(state, riggedWithBottom(c("7♠")), "7");
    assert.equal(state.players[state.dealer].chips, RULES.CHIPS + 1);
    assert.equal(state.guess.correct, true);
    assert.equal(state.guess.card.rank, "7");
    assert.match(state.log.join(" "), /Extra chip/);
  });
  test("a wrong guess wins nothing, but the flipped card is shown", () => {
    const state = newGame();
    startRound(state, riggedWithBottom(c("7♠")), "K");
    assert.equal(state.players[state.dealer].chips, RULES.CHIPS);
    assert.equal(state.guess.correct, false);
    assert.equal(viewFor(state, 1).guess.card.rank, "7");
  });
  test("you can guess a joker", () => {
    const state = newGame();
    startRound(state, riggedWithBottom({ id: 950, suit: null, rank: "JOKER" }), "JOKER");
    assert.equal(state.players[state.dealer].chips, RULES.CHIPS + 1);
  });
  test("the guess has to be a real option, and the flipped card is not removed from the deck", () => {
    const state = newGame();
    assert.match(nextRound(state, state.dealer, "1").error, /guess/);
    assert.match(nextRound(state, state.dealer, "Z").error, /guess/);
    startRound(state, riggedWithBottom(c("7♠")), "7");
    assert.equal(state.drawPile[state.drawPile.length - 1].rank, "7"); // still at the bottom
    assert.equal(viewFor(state, 1).guessOptions.length, 14);
  });
});

describe("Four jokers in the dealt hand", () => {
  // Builds a deck where `jokersFor` is dealt `n` jokers and everyone else gets no jokers at all.
  function deckWithJokers(jokersFor, n) {
    const all = buildDeck(3);
    const jokers = all.filter((x) => x.rank === "JOKER");
    const plain = all.filter((x) => x.rank !== "JOKER");
    const hands = [0, 1, 2].map((i) => (i === jokersFor ? [...jokers.slice(0, n), ...plain.splice(0, 11 - n)] : plain.splice(0, 11)));
    return [...hands.flat(), ...plain, ...jokers.slice(n)];
  }

  test("four jokers win the round straight away, without tripling anyone's points", () => {
    const state = newGame();
    startRound(state, deckWithJokers(2, 4));
    assert.equal(state.phase, "roundOver");
    assert.equal(state.roundResult.jokerWin, true);
    assert.equal(state.roundResult.outPlayer, 2);
    assert.equal(state.roundResult.earthquake, false);
    assert.equal(state.players[2].score, 0);
    for (const i of [0, 1]) {
      const row = state.roundResult.rows[i];
      assert.equal(row.multiplier, 1);
      assert.equal(state.players[i].score, row.points);
    }
  });

  test("three jokers is not enough", () => {
    const state = newGame();
    startRound(state, deckWithJokers(2, 3));
    assert.equal(state.phase, "draw");
    assert.equal(state.roundResult, null);
  });
});

describe("Jokers: discarding, flipping and run ends", () => {
  const fullDeck = (hands, discardCard, pile) => rigged({ hands, discardCard, pile });
  const pileOf = (n) => Array.from({ length: n }, () => c("9♦"));

  test("a joker can't be discarded (unless the hand is all jokers)", () => {
    const state = newGame();
    const benHand = [c("JOKER"), ...junk().slice(1)];
    startRound(state, fullDeck([junk(), benHand, junk()], c("4♥"), pileOf(40)));
    drawFromPile(state, 1);
    const joker = state.players[1].hand.find((x) => x.rank === "JOKER");
    assert.match(discard(state, 1, joker.id).error, /joker/i);
    assert.ok(state.players[1].hand.includes(joker));
    // a hand of only jokers has to be allowed to discard
    state.players[1].hand = [joker];
    state.players[1].laidDown = true;
    assert.ok(discard(state, 1, joker.id).ok);
  });

  test("an offline player's automatic discard never throws a joker", () => {
    const state = newGame();
    const benHand = [c("JOKER"), ...junk().slice(1)];
    startRound(state, fullDeck([junk(), benHand, junk()], c("4♥"), pileOf(40)));
    autoTurn(state, 1);
    assert.notEqual(state.discard[state.discard.length - 1].rank, "JOKER");
  });

  test("a joker turned up to start the discard pile is shuffled back in", () => {
    const state = newGame();
    startRound(state, fullDeck([junk(), junk(), junk()], c("JOKER"), pileOf(40)));
    assert.notEqual(state.discard[0].rank, "JOKER");
    const all = [...state.drawPile, ...state.discard, ...state.players.flatMap((p) => p.hand)];
    assert.equal(all.filter((x) => x.rank === "JOKER").length, 1); // still in the game, in the deck
    assert.equal(state.drawPile.filter((x) => x.rank === "JOKER").length, 1);
  });

  test("a joker flipped for the dealer's chip guess is buried back in the deck", () => {
    const state = newGame();
    const deck = [...junk(), ...junk(), ...junk(), c("4♥"), ...pileOf(30), c("JOKER")];
    const chips = state.players[0].chips;
    startRound(state, deck, "JOKER");
    assert.equal(state.guess.correct, true);
    assert.equal(state.guess.buried, true);
    assert.equal(state.players[0].chips, chips + RULES.DEALER_GUESS_CHIPS);
    assert.equal(state.drawPile.length + state.discard.length + 33, deck.length);
    const all = [...state.drawPile, ...state.discard, ...state.players.flatMap((p) => p.hand)];
    assert.equal(all.filter((x) => x.rank === "JOKER").length, 1);
  });

  test("a joker added to a run goes to the end the player picks", () => {
    for (const [end, low, high] of [["low", 4, 7], ["high", 5, 8], [undefined, 5, 8]]) {
      const state = newGame();
      startRound(state, fullDeck([junk(), [c("JOKER"), ...junk().slice(1)], junk()], c("4♥"), pileOf(40)));
      drawFromPile(state, 1);
      state.players[1].laidDown = true;
      state.melds = [{ id: 1, owner: 0, kind: "run", suit: "♠", low: 5, high: 7, hasJoker: false, cards: hand("5♠", "6♠", "7♠") }];
      const joker = state.players[1].hand.find((x) => x.rank === "JOKER");
      assert.ok(addCards(state, 1, 1, [joker.id], end).ok);
      assert.equal(state.melds[0].low, low);
      assert.equal(state.melds[0].high, high);
      assert.equal(state.melds[0].cards[end === "low" ? 0 : 3].rank, "JOKER");
    }
  });

  test("a joker can't go on an end that doesn't exist", () => {
    const state = newGame();
    startRound(state, fullDeck([junk(), [c("JOKER"), ...junk().slice(1)], junk()], c("4♥"), pileOf(40)));
    drawFromPile(state, 1);
    state.players[1].laidDown = true;
    state.melds = [{ id: 1, owner: 0, kind: "run", suit: "♠", low: 2, high: 4, hasJoker: false, cards: hand("2♠", "3♠", "4♠") }];
    const joker = state.players[1].hand.find((x) => x.rank === "JOKER");
    assert.ok(addCards(state, 1, 1, [joker.id], "low").error);
    assert.ok(addCards(state, 1, 1, [joker.id], "high").ok);
  });
});
