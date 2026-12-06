// contracts.js — the 7 contracts as DATA, plus one function that checks any of them.
//
// Over the 7 rounds every player completes each contract exactly once. They can
// do them in any order: each round you pick one you haven't done yet.

import { makeSet, arrangeRun } from "./melds.js";

export const CONTRACTS = [
  { id: "clean-trio", name: "One clean trio", short: "1/3", desc: "3 of a kind, all different suits, no joker", groups: [{ kind: "set", size: 3, clean: true }] },
  { id: "two-trios",  name: "Two trios",      short: "2/3",   desc: "Two sets of 3 of a kind",                   groups: [{ kind: "set", size: 3 }, { kind: "set", size: 3 }] },
  { id: "one-four",   name: "One four",       short: "1/4",   desc: "4 of a kind",                               groups: [{ kind: "set", size: 4 }] },
  { id: "two-fours",  name: "Two fours",      short: "2/4",   desc: "Two sets of 4 of a kind",                   groups: [{ kind: "set", size: 4 }, { kind: "set", size: 4 }] },
  { id: "one-five",   name: "One five",       short: "1/5",   desc: "5 of a kind",                               groups: [{ kind: "set", size: 5 }] },
  { id: "two-fives",  name: "Two fives",      short: "2/5",   desc: "Two sets of 5 of a kind",                   groups: [{ kind: "set", size: 5 }, { kind: "set", size: 5 }] },
  { id: "escalada",   name: "Escalera",       short: "Escalera", board: "E", desc: "A run of 7 in one suit",                   groups: [{ kind: "run", size: 7 }] },
];

export function getContract(id) {
  return CONTRACTS.find((c) => c.id === id);
}

// groups = array of card-arrays the player wants to lay down (runs may be in any order).
// Returns { melds: [...] } if it satisfies the contract, otherwise { error }.
export function checkContract(contract, groups) {
  if (groups.length !== contract.groups.length) {
    return { error: `${contract.name} needs ${contract.groups.length} group(s)` };
  }

  // Only ONE joker in the whole contract (not one per set).
  if (groups.flat().filter((c) => c.rank === "JOKER").length > 1) {
    return { error: "A contract can only use one joker" };
  }

  const melds = [];
  for (let i = 0; i < groups.length; i++) {
    const rule = contract.groups[i];
    const cards = groups[i];

    if (cards.length !== rule.size) {
      return { error: `Group ${i + 1} must be exactly ${rule.size} cards` };
    }

    const meld = rule.kind === "set"
      ? makeSet(cards, { clean: rule.clean })
      : arrangeRun(cards);

    if (meld.error) return { error: `Group ${i + 1}: ${meld.error}` };
    melds.push(meld);
  }
  return { melds };
}
