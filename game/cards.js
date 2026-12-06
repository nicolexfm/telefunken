// cards.js — the deck, shuffling, and card point values

export const SUITS = ["♠", "♥", "♦", "♣"];
export const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];

// Position of each rank in a run. Ace is HIGH only (14), so there is no A-2-3.
export const RANK_VALUE = {
  "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
  "10": 10, "J": 11, "Q": 12, "K": 13, "A": 14,
};

export const isJoker = (card) => card.rank === "JOKER";

// 3-4 players: 2 decks. 5-6 players: 3 decks.
export function deckCount(playerCount) {
  return playerCount <= 4 ? 2 : 3;
}

// Every card gets a unique id. With several decks there are many identical
// 7♠ cards, and the server needs to know exactly which one a player means.
export function buildDeck(playerCount) {
  const cards = [];
  let id = 0;
  for (let d = 0; d < deckCount(playerCount); d++) {
    for (const suit of SUITS) {
      for (const rank of RANKS) {
        cards.push({ id: id++, suit, rank });
      }
    }
    cards.push({ id: id++, suit: null, rank: "JOKER" });
    cards.push({ id: id++, suit: null, rank: "JOKER" });
  }
  return cards;
}

// Fisher-Yates shuffle: returns a new shuffled array, leaves the original alone.
export function shuffle(cards) {
  const deck = [...cards];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// Ace 15, Joker 50, face cards 10, everything else face value.
export function cardPoints(card) {
  if (card.rank === "JOKER") return 50;
  if (card.rank === "A") return 15;
  if (["J", "Q", "K"].includes(card.rank)) return 10;
  return Number(card.rank);
}

export function handPoints(cards) {
  return cards.reduce((sum, c) => sum + cardPoints(c), 0);
}
