// Shared test helpers: build cards from short text like "7♠" or "JOKER".
let nextId = 1000;
export const c = (text) =>
  text === "JOKER"
    ? { id: nextId++, suit: null, rank: "JOKER" }
    : { id: nextId++, suit: text.slice(-1), rank: text.slice(0, -1) };
export const hand = (...texts) => texts.map(c);
