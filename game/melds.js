// melds.js — is this group of cards a legal set or run? Can I add this card to it?
//
// A "meld" is a group of cards on the table. Every function here is PURE:
// it takes cards in, and returns either a meld object or { error: "..." }.
// It never changes its inputs, and it knows nothing about players or turns.

import { RANK_VALUE, isJoker } from "./cards.js";

// ---------- SETS (3+ of a kind) ----------

// clean = true is the "clean trio": exactly 3 cards, all different suits, no jokers.
export function makeSet(cards, { clean = false } = {}) {
  if (cards.length < 3) return { error: "A set needs at least 3 cards" };

  const jokers = cards.filter(isJoker);
  const naturals = cards.filter((c) => !isJoker(c));

  if (jokers.length > 1) return { error: "Only one joker is allowed per set" };
  if (naturals.length === 0) return { error: "A set needs real cards, not just jokers" };

  const rank = naturals[0].rank;
  if (!naturals.every((c) => c.rank === rank)) {
    return { error: "All cards in a set must have the same rank" };
  }

  if (clean) {
    if (cards.length !== 3) return { error: "A clean trio is exactly 3 cards" };
    if (jokers.length > 0) return { error: "A clean trio cannot contain a joker" };
    const suits = new Set(cards.map((c) => c.suit));
    if (suits.size !== 3) return { error: "A clean trio needs 3 different suits" };
  }

  return { kind: "set", rank, cards: [...cards], hasJoker: jokers.length === 1 };
}

// ---------- RUNS (3+ in a row, same suit) ----------

// makeRun needs the cards IN ORDER from low to high. That removes any guessing
// about where a joker sits. (arrangeRun below sorts them for the player.)
export function makeRun(cardsInOrder) {
  const cards = cardsInOrder;
  if (cards.length < 3) return { error: "A run needs at least 3 cards" };

  const jokers = cards.filter(isJoker);
  if (jokers.length > 1) return { error: "Only one joker is allowed per run" };

  const firstIndex = cards.findIndex((c) => !isJoker(c));
  if (firstIndex === -1) return { error: "A run needs real cards, not just jokers" };
  const first = cards[firstIndex];
  const suit = first.suit;

  // Work out what rank the run STARTS at from the first real card.
  const start = RANK_VALUE[first.rank] - firstIndex;
  const end = start + cards.length - 1;

  if (start < 2) return { error: "A run can't go below 2 (the ace is high only)" };
  if (end > 14) return { error: "A run can't go past the ace" };

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (isJoker(card)) continue;
    if (card.suit !== suit) return { error: "All cards in a run must be the same suit" };
    if (RANK_VALUE[card.rank] !== start + i) {
      return { error: "Cards are not in consecutive order" };
    }
  }

  return {
    kind: "run",
    suit,
    low: start,
    high: end,
    cards: [...cards],
    hasJoker: jokers.length === 1,
  };
}

// Players pick cards in any order; this puts them in run order for them.
// A joker fills the one gap if there is one, otherwise it extends the run
// upward (or downward if the run already ends at the ace).
export function arrangeRun(cards) {
  if (cards.length < 3) return { error: "A run needs at least 3 cards" };

  const jokers = cards.filter(isJoker);
  if (jokers.length > 1) return { error: "Only one joker is allowed per run" };

  const naturals = cards.filter((c) => !isJoker(c));
  if (naturals.length === 0) return { error: "A run needs real cards, not just jokers" };

  const suit = naturals[0].suit;
  if (!naturals.every((c) => c.suit === suit)) {
    return { error: "All cards in a run must be the same suit" };
  }

  const sorted = [...naturals].sort((a, b) => RANK_VALUE[a.rank] - RANK_VALUE[b.rank]);
  for (let i = 1; i < sorted.length; i++) {
    if (RANK_VALUE[sorted[i].rank] === RANK_VALUE[sorted[i - 1].rank]) {
      return { error: "A run can't contain two cards of the same rank" };
    }
  }

  const lo = RANK_VALUE[sorted[0].rank];
  const hi = RANK_VALUE[sorted[sorted.length - 1].rank];
  const gaps = hi - lo + 1 - sorted.length; // ranks missing between the lowest and highest

  if (jokers.length === 0) {
    if (gaps > 0) return { error: "Cards are not consecutive" };
    return makeRun(sorted);
  }

  if (gaps > 1) return { error: "Cards are not consecutive (the gap is too big for one joker)" };

  const joker = jokers[0];
  let ordered;
  if (gaps === 1) {
    // Slot the joker into the hole.
    ordered = [];
    let expected = lo;
    for (const card of sorted) {
      if (RANK_VALUE[card.rank] !== expected) {
        ordered.push(joker);
        expected++;
      }
      ordered.push(card);
      expected++;
    }
  } else if (hi < 14) {
    ordered = [...sorted, joker];
  } else if (lo > 2) {
    ordered = [joker, ...sorted];
  } else {
    return { error: "The joker has nowhere to go in that run" };
  }
  return makeRun(ordered);
}

// For brand-new melds (after laying down): figure out if the cards are a set or a run.
export function detectMeld(cards) {
  if (cards.length < 3) return { error: "A new meld needs at least 3 cards" };
  const naturals = cards.filter((c) => !isJoker(c));
  if (naturals.length === 0) return { error: "A meld needs real cards, not just jokers" };
  const sameRank = naturals.every((c) => c.rank === naturals[0].rank);
  return sameRank ? makeSet(cards) : arrangeRun(cards);
}

// ---------- ADDING TO A MELD ----------

// end is only used for runs: "low" or "high" (which side to extend).
// Returns a NEW meld, never changes the old one.
export function addToMeld(meld, card, end) {
  if (meld.kind === "set") {
    if (isJoker(card)) {
      if (meld.hasJoker) return { error: "That set already has a joker" };
      return { ...meld, cards: [...meld.cards, card], hasJoker: true };
    }
    if (card.rank !== meld.rank) return { error: "Card doesn't match the set's rank" };
    return { ...meld, cards: [...meld.cards, card] };
  }

  // run
  if (end !== "low" && end !== "high") return { error: "Say which end to add to" };
  const targetRank = end === "low" ? meld.low - 1 : meld.high + 1;
  if (targetRank < 2) return { error: "Can't extend below 2" };
  if (targetRank > 14) return { error: "Can't extend past the ace" };

  if (isJoker(card)) {
    if (meld.hasJoker) return { error: "That run already has a joker" };
  } else if (card.suit !== meld.suit || RANK_VALUE[card.rank] !== targetRank) {
    return { error: "Card doesn't fit that end of the run" };
  }

  const cards = end === "low" ? [card, ...meld.cards] : [...meld.cards, card];
  return {
    ...meld,
    cards,
    low: end === "low" ? targetRank : meld.low,
    high: end === "high" ? targetRank : meld.high,
    hasJoker: meld.hasJoker || isJoker(card),
  };
}
