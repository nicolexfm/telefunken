import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildDeck, cardPoints, handPoints } from "../game/cards.js";
import { makeSet, makeRun, arrangeRun, detectMeld, addToMeld } from "../game/melds.js";
import { CONTRACTS, getContract, checkContract } from "../game/contracts.js";
import { c, hand } from "./helpers.js";

describe("Deck & points", () => {
  test("2 decks = 108 cards (52 + 2 jokers, twice)", () => assert.equal(buildDeck(4).length, 108));
  test("3 decks = 162 cards", () => assert.equal(buildDeck(6).length, 162));
  test("3-4 players use 2 decks, 5-6 players use 3", () => {
    assert.equal(buildDeck(3).length, 108);
    assert.equal(buildDeck(4).length, 108);
    assert.equal(buildDeck(5).length, 162);
    assert.equal(buildDeck(6).length, 162);
  });
  test("all card ids are unique", () => {
    const ids = buildDeck(4).map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length);
  });
  test("points: ace 15, joker 50, face 10, number = value", () => {
    assert.equal(cardPoints(c("A♠")), 15);
    assert.equal(cardPoints(c("JOKER")), 50);
    assert.equal(cardPoints(c("K♥")), 10);
    assert.equal(cardPoints(c("7♦")), 7);
  });
  test("hand total", () => assert.equal(handPoints(hand("A♠", "JOKER", "5♦")), 70));
});

describe("Sets", () => {
  test("normal trio with duplicate suits is fine", () => assert.ok(!makeSet(hand("7♠", "7♠", "7♥")).error));
  test("trio with one joker is fine", () => assert.ok(!makeSet(hand("7♠", "7♥", "JOKER")).error));
  test("two jokers rejected", () => assert.ok(makeSet(hand("7♠", "JOKER", "JOKER")).error));
  test("mixed ranks rejected", () => assert.ok(makeSet(hand("7♠", "8♠", "7♥")).error));
  test("clean trio: 3 different suits OK", () => assert.ok(!makeSet(hand("9♠", "9♥", "9♦"), { clean: true }).error));
  test("clean trio: duplicate suit rejected", () => assert.ok(makeSet(hand("9♠", "9♠", "9♦"), { clean: true }).error));
  test("clean trio: joker rejected", () => assert.ok(makeSet(hand("9♠", "9♥", "JOKER"), { clean: true }).error));
});

describe("Runs (ordered)", () => {
  test("5-6-7 of hearts OK", () => assert.ok(!makeRun(hand("5♥", "6♥", "7♥")).error));
  test("joker fills a gap", () => {
    const r = makeRun(hand("5♥", "JOKER", "7♥"));
    assert.ok(!r.error);
    assert.equal(r.low, 5);
    assert.equal(r.high, 7);
  });
  test("Q-K-A OK (ace high)", () => assert.ok(!makeRun(hand("Q♠", "K♠", "A♠")).error));
  test("A-2-3 rejected (ace can't be low)", () => assert.ok(makeRun(hand("A♠", "2♠", "3♠")).error));
  test("K-A-2 wrap rejected", () => assert.ok(makeRun(hand("K♠", "A♠", "2♠")).error));
  test("mixed suits rejected", () => assert.ok(makeRun(hand("5♥", "6♠", "7♥")).error));
  test("out of order rejected", () => assert.ok(makeRun(hand("5♥", "7♥", "6♥")).error));
  test("joker can't push the run past the ace", () => assert.ok(makeRun(hand("Q♠", "K♠", "A♠", "JOKER")).error));
  test("joker can't push the run below 2", () => assert.ok(makeRun(hand("JOKER", "2♠", "3♠")).error));
});

describe("Runs (arranged for the player)", () => {
  test("sorts unordered cards", () => {
    const r = arrangeRun(hand("7♥", "5♥", "6♥"));
    assert.deepEqual(r.cards.map((x) => x.rank), ["5", "6", "7"]);
  });
  test("joker goes into the gap", () => {
    const r = arrangeRun(hand("9♣", "5♣", "JOKER", "6♣", "7♣"));
    assert.deepEqual(r.cards.map((x) => x.rank), ["5", "6", "7", "JOKER", "9"]);
    assert.equal(r.high, 9);
  });
  test("joker extends upward when there is no gap", () => {
    const r = arrangeRun(hand("5♣", "JOKER", "6♣", "7♣"));
    assert.equal(r.high, 8);
  });
  test("joker extends downward when the run ends at the ace", () => {
    const r = arrangeRun(hand("Q♣", "K♣", "A♣", "JOKER"));
    assert.equal(r.low, 11);
    assert.equal(r.high, 14);
  });
  test("two gaps with one joker rejected", () => assert.ok(arrangeRun(hand("5♣", "7♣", "9♣", "JOKER")).error));
  test("duplicate rank rejected", () => assert.ok(arrangeRun(hand("5♣", "5♣", "6♣")).error));
  test("mixed suits rejected", () => assert.ok(arrangeRun(hand("5♣", "6♦", "7♣")).error));
});

describe("Detecting a new meld", () => {
  test("same rank -> set", () => assert.equal(detectMeld(hand("7♠", "7♠", "7♥")).kind, "set"));
  test("set with joker", () => assert.equal(detectMeld(hand("7♠", "JOKER", "7♥")).kind, "set"));
  test("consecutive same suit -> run", () => assert.equal(detectMeld(hand("7♠", "9♠", "8♠")).kind, "run"));
  test("two cards is too few", () => assert.ok(detectMeld(hand("7♠", "7♥")).error));
  test("junk rejected", () => assert.ok(detectMeld(hand("7♠", "9♥", "2♦")).error));
});

describe("Adding to melds", () => {
  test("add matching card to a set", () => {
    const s = makeSet(hand("7♠", "7♥", "7♦"));
    assert.equal(addToMeld(s, c("7♣")).cards.length, 4);
  });
  test("wrong rank rejected", () => assert.ok(addToMeld(makeSet(hand("7♠", "7♥", "7♦")), c("8♣")).error));
  test("can't add a second joker to a set", () => {
    const s = makeSet(hand("7♠", "7♥", "JOKER"));
    assert.ok(addToMeld(s, c("JOKER")).error);
  });
  test("extend run on the high end", () => {
    const r = makeRun(hand("5♥", "6♥", "7♥"));
    assert.equal(addToMeld(r, c("8♥"), "high").high, 8);
  });
  test("extend run on the low end", () => {
    const r = makeRun(hand("5♥", "6♥", "7♥"));
    assert.equal(addToMeld(r, c("4♥"), "low").low, 4);
  });
  test("wrong suit/rank on run rejected", () => {
    const r = makeRun(hand("5♥", "6♥", "7♥"));
    assert.ok(addToMeld(r, c("8♠"), "high").error);
    assert.ok(addToMeld(r, c("9♥"), "high").error);
  });
  test("adding doesn't change the original meld", () => {
    const s = makeSet(hand("7♠", "7♥", "7♦"));
    addToMeld(s, c("7♣"));
    assert.equal(s.cards.length, 3);
  });
});

describe("Contracts", () => {
  test("7 contracts defined", () => assert.equal(CONTRACTS.length, 7));
  test("clean trio contract", () => {
    assert.ok(!checkContract(getContract("clean-trio"), [hand("4♠", "4♥", "4♦")]).error);
  });
  test("two trios, doubling suits allowed", () => {
    const r = checkContract(getContract("two-trios"), [hand("4♠", "4♠", "4♦"), hand("9♥", "9♥", "JOKER")]);
    assert.ok(!r.error);
  });
  test("two trios fails with only one group", () => {
    assert.ok(checkContract(getContract("two-trios"), [hand("4♠", "4♠", "4♦")]).error);
  });
  test("one four needs exactly 4", () => {
    assert.ok(checkContract(getContract("one-four"), [hand("4♠", "4♠", "4♦")]).error);
    assert.ok(!checkContract(getContract("one-four"), [hand("4♠", "4♠", "4♦", "JOKER")]).error);
  });
  test("escalada: run of 7, cards in any order", () => {
    const ok = hand("9♣", "4♣", "5♣", "JOKER", "7♣", "8♣", "3♣");
    assert.ok(!checkContract(getContract("escalada"), [ok]).error);
    const short = hand("3♣", "4♣", "5♣", "6♣", "7♣", "8♣");
    assert.ok(checkContract(getContract("escalada"), [short]).error);
  });
});
