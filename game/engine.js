// engine.js — the whole game of Telefunken as plain functions on a state object.
//
// This file knows NOTHING about websockets, browsers or the network. The server
// calls these functions; the functions change the state and return either
// { ok: true } or { error: "why not" }. That makes the rules easy to test.
//
// Conventions:
//   - Players are referred to by their seat index (0, 1, 2 ...).
//   - drawPile[0] is the TOP of the draw pile.
//   - discard[discard.length - 1] is the TOP of the discard pile.
//   - state.phase is one of:
//       "dealerDraw"  first dealer is chosen (waiting for someone to start)
//       "draw"        current player must draw (others may buy the discard)
//       "play"        current player may lay down / add / discard
//       "roundOver"   round finished, scores shown
//       "gameOver"    all 7 rounds done

import { buildDeck, shuffle, handPoints, isJoker, RANKS } from "./cards.js";
import { CONTRACTS, getContract, checkContract } from "./contracts.js";
import { detectMeld, addToMeld } from "./melds.js";

// House rules in one place, so they're easy to find and change.
export const RULES = {
  MIN_PLAYERS: 3,
  MAX_PLAYERS: 6,
  HAND_SIZE: 11,
  CHIPS: 7,
  BUY_PENALTY_CARDS: 2,       // buying the discard: you also take this many cards from the pile
  ON_TURN_BUY_DRAW_CARDS: 1,  // ...and when you buy ON YOUR OWN TURN you still get your normal draw card too
  DEALER_GUESS_CHIPS: 1,      // chips the dealer wins by guessing the flipped card
  JOKER_WIN_COUNT: 4,         // dealt this many jokers in your starting hand = you win the round
  EARTHQUAKE_MULTIPLIER: 3,   // everyone else's points are multiplied by this
  CHIP_PENALTY_ABOVE: 4,      // finishing with MORE than this many chips...
  CHIP_PENALTY: 100,          // ...costs this many points
};

export const TOTAL_ROUNDS = CONTRACTS.length; // 7

// The dealer's chip guess: any rank from 2 to Ace, or a joker.
export const GUESS_OPTIONS = [...RANKS, "JOKER"];

function log(state, text) {
  state.log.push(text);
  if (state.log.length > 60) state.log.shift();
}

// Seat-order helpers that skip anyone who has left the game.
const active = (state) => state.players.filter((p) => !p.left);
export function nextSeat(state, from) {
  const n = state.players.length;
  for (let k = 1; k <= n; k++) {
    const i = (from + k) % n;
    if (!state.players[i].left) return i;
  }
  return from;
}

// ---------------------------------------------------------------------------
// Setting up a game and a round
// ---------------------------------------------------------------------------

// Each player's chips have their own color so everyone can tell whose is whose.
// These are the starting colors by seat; players can pick their own.
export const DEFAULT_CHIP_COLORS = ["#d64545", "#e8a33d", "#3fa7d6", "#9b6bd6", "#4cbf7a", "#d6709b", "#e0d24a", "#8d9aa6"];

export function createGame(names) {
  const n = names.length;
  const state = {
    round: 0,
    phase: "dealerDraw",
    dealer: 0,
    turn: 0,
    players: names.map((name, i) => ({
      name,
      chipColor: DEFAULT_CHIP_COLORS[i % DEFAULT_CHIP_COLORS.length],
      hand: [],
      chips: RULES.CHIPS,
      laidDown: false,
      laidContract: null,
      contractsLeft: CONTRACTS.map((c) => c.id),
      score: 0,
      left: false, // true once the game has gone on without them (see removePlayer)
    })),
    drawPile: [],
    discard: [],
    melds: [],
    nextMeldId: 1,
    discardBuyable: false,
    lastDiscarder: null,
    log: [],
    roundResult: null,
    final: null,
    dealerDraw: [],
    guess: null, // the dealer's chip guess for the round that was just dealt (see startRound)
    // The score sheet: sheet[seat][contractId] = { kind, laid, score }
    //   kind "down"  = laid down this round, round not finished yet (shown as a dot)
    //   kind "score" = round finished, this is the points they took
    //   kind "out"   = they went out (0 points, shown as //)
    //   kind "quake" = they went out with an earthquake (0 points, shown as ///)
    sheet: names.map(() => ({})),
    undo: [], // snapshots taken before each lay-down move this turn (see saveUndo)
  };

  // Like in real life: deal one card at a time around the table until
  // somebody gets a diamond. That player is the first dealer.
  const deck = shuffle(buildDeck(n));
  for (let i = 0; i < deck.length; i++) {
    const player = i % n;
    state.dealerDraw.push({ player, card: deck[i] });
    if (deck[i].suit === "♦") {
      state.dealer = player;
      break;
    }
  }
  const dealer = state.players[state.dealer].name;
  const starter = state.players[(state.dealer + 1) % n].name;
  log(state, `${dealer} was dealt the first diamond and deals. ${starter} goes first.`);
  return state;
}

// Deal a new round. `deck` can be passed in for tests (a rigged, ordered deck).
export function startRound(state, deck = null, guess = null) {
  const n = state.players.length;
  const cards = deck ? [...deck] : shuffle(buildDeck(active(state).length));

  // The dealer's chip chance: before dealing, the dealer guesses a rank (2 to Ace, or joker). A card
  // is flipped from the bottom of the freshly shuffled deck (it stays there, so nobody's hand is revealed).
  // A correct guess wins the dealer an extra chip.
  state.guess = null;
  let buried = false;
  if (guess && cards.length > 0) {
    const flipped = cards[cards.length - 1];
    // A joker that gets flipped over is buried: it goes back into the deck at a random spot.
    if (isJoker(flipped)) { cards.pop(); cards.splice(Math.floor(Math.random() * cards.length), 0, flipped); buried = true; }
    const correct = flipped.rank === guess;
    const dealerPlayer = state.players[state.dealer];
    if (correct) dealerPlayer.chips += RULES.DEALER_GUESS_CHIPS;
    state.guess = { round: state.round + 1, player: state.dealer, guess, card: flipped, correct, buried };
    log(state, correct
      ? `${dealerPlayer.name} guessed ${guess === "JOKER" ? "a joker" : guess} and the card flipped was ${flipped.rank === "JOKER" ? "a joker" : flipped.rank + flipped.suit}. Extra chip!`
      : `${dealerPlayer.name} guessed ${guess === "JOKER" ? "a joker" : guess}, but the flipped card was ${flipped.rank === "JOKER" ? "a joker" : flipped.rank + flipped.suit}. No chip.`);
  }

  state.round += 1;
  state.melds = [];
  for (const p of state.players) {
    p.hand = p.left ? [] : cards.splice(0, RULES.HAND_SIZE);
    p.laidDown = false;
    p.laidContract = null;
  }
  // The first card turned face up to start the discard pile can't be a joker: a joker that turns up is
  // shuffled back into the deck and the next card is turned instead.
  let first = cards.shift();
  while (isJoker(first) && cards.some((c) => !isJoker(c))) {
    cards.splice(1 + Math.floor(Math.random() * cards.length), 0, first);
    log(state, "A joker was turned up to start the discard pile, so it was shuffled back into the deck.");
    first = cards.shift();
  }
  state.discard = [first];
  state.drawPile = cards;
  state.turn = nextSeat(state, state.dealer);
  state.phase = "draw";
  state.discardBuyable = true;
  state.lastDiscarder = null;
  state.undo = [];
  state.roundResult = null;
  log(state, `Round ${state.round} begins. ${state.players[state.dealer].name} dealt.`);

  // Four jokers in the starting hand wins the round on the spot (jokers collected later don't count).
  for (let k = 1; k <= n; k++) {
    const i = (state.dealer + k) % n;
    if (state.players[i].left) continue;
    if (state.players[i].hand.filter(isJoker).length >= RULES.JOKER_WIN_COUNT) {
      finishRound(state, i, { jokerWin: true });
      break;
    }
  }
}

// Deals the next round. Only the dealer may do it (unless the dealer is offline, then anyone can, so
// the game never gets stuck), and the dealer must make their chip guess first (see startRound).
// The dealer for round 2+ is already decided when the previous round ends (finishRound).
export function nextRound(state, p = state.dealer, guess = null, { dealerOnline = true } = {}) {
  if (state.phase !== "dealerDraw" && state.phase !== "roundOver") return { error: "The round isn't finished yet" };
  if (p !== state.dealer && dealerOnline) return { error: `Only the dealer (${state.players[state.dealer].name}) can deal` };
  if (!GUESS_OPTIONS.includes(guess)) return { error: "The dealer must guess a card first" };
  startRound(state, null, guess);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// If the draw pile runs out, shuffle the discard pile (except its top card) back in.
function refillPile(state) {
  if (state.drawPile.length === 0 && state.discard.length > 1) {
    const top = state.discard.pop();
    state.drawPile = shuffle(state.discard);
    state.discard = [top];
    log(state, "The draw pile ran out and was reshuffled.");
  }
}

function drawCards(state, count) {
  const drawn = [];
  for (let i = 0; i < count; i++) {
    refillPile(state);
    if (state.drawPile.length === 0) break;
    drawn.push(state.drawPile.shift());
  }
  return drawn;
}

// Looks up cards in a hand by id. Fails if any id is missing or repeated.
function takeFromHand(hand, ids) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) {
    return { error: "Invalid card selection" };
  }
  const cards = [];
  for (const id of ids) {
    const card = hand.find((c) => c.id === id);
    if (!card) return { error: "You don't have that card" };
    cards.push(card);
  }
  return { cards };
}

function removeFromHand(hand, cards) {
  for (const card of cards) {
    hand.splice(hand.findIndex((c) => c.id === card.id), 1);
  }
}

function requireTurn(state, p, phase) {
  if (state.phase !== "draw" && state.phase !== "play") return { error: "No round is in progress" };
  if (state.turn !== p) return { error: "It's not your turn" };
  if (state.phase !== phase) {
    return { error: phase === "draw" ? "You've already drawn this turn" : "Draw a card first" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Turn actions
// ---------------------------------------------------------------------------

export function drawFromPile(state, p) {
  const err = requireTurn(state, p, "draw");
  if (err) return err;

  refillPile(state);
  if (state.drawPile.length === 0) return { error: "There are no cards left to draw" };

  state.players[p].hand.push(state.drawPile.shift());
  state.phase = "play";
  state.undo = [];
  state.discardBuyable = false; // once you draw, the old discard is dead
  log(state, `${state.players[p].name} drew a card.`);
  return { ok: true };
}

// Anyone (except whoever just discarded it) can buy the top discard for 1 chip,
// as long as the current player hasn't drawn yet. The buyer also takes penalty cards.
export function buyDiscard(state, p) {
  if (state.phase !== "draw") return { error: "The discard can only be bought before the current player draws" };
  if (!state.discardBuyable || state.discard.length === 0) return { error: "The discard isn't available" };
  if (state.lastDiscarder === p) return { error: "You can't buy the card you just discarded" };

  const me = state.players[p];
  if (me.left) return { error: "You're no longer in this game" };
  if (me.laidDown) return { error: "You can't buy the discard after laying down your contract this round" };
  if (me.chips < 1) return { error: "You're out of chips" };

  me.chips -= 1;
  const card = state.discard.pop();
  const penalty = drawCards(state, RULES.BUY_PENALTY_CARDS);
  me.hand.push(card, ...penalty);
  state.discardBuyable = false;

  if (state.turn === p) {
    // On your own turn buying replaces your DRAW action, but you still get the normal draw card:
    // the discard + 2 penalty cards + 1 draw card.
    me.hand.push(...drawCards(state, RULES.ON_TURN_BUY_DRAW_CARDS));
    state.phase = "play";
    state.undo = [];
    log(state, `${me.name} bought the discard on their turn and drew too (${me.chips} chips left).`);
    return { ok: true, onTurn: true };
  }
  log(state, `${me.name} bought the discard out of turn (${me.chips} chips left).`);
  return { ok: true, onTurn: false };
}

// groups = [[cardId, ...], [cardId, ...]] — one inner list per group the contract needs.
export function layDown(state, p, contractId, groups) {
  const err = requireTurn(state, p, "play");
  if (err) return err;

  const me = state.players[p];
  if (me.laidDown) return { error: "You've already laid down this round" };
  if (!me.contractsLeft.includes(contractId)) return { error: "You've already completed that contract" };
  if (!Array.isArray(groups) || !groups.every(Array.isArray)) return { error: "Invalid groups" };

  const ids = groups.flat();
  const taken = takeFromHand(me.hand, ids);
  if (taken.error) return taken;
  if (me.hand.length - ids.length < 1) {
    return { error: "Keep at least one card: you need it to discard" };
  }

  const cardGroups = groups.map((g) => g.map((id) => me.hand.find((c) => c.id === id)));
  const checked = checkContract(getContract(contractId), cardGroups);
  if (checked.error) return checked;

  // Laying down your contract is final: it can't be undone (adds and new melds after it can).
  state.undo = [];
  removeFromHand(me.hand, taken.cards);
  for (const meld of checked.melds) {
    state.melds.push({ ...meld, id: state.nextMeldId++, owner: p });
  }
  me.laidDown = true;
  me.laidContract = contractId;
  me.laidOnTurn = state.turnCount ?? 0; // which turn they laid down on (see the terremoto rule in finishRound)
  state.sheet[p][contractId] = { kind: "down", laid: true, score: null };
  me.contractsLeft = me.contractsLeft.filter((id) => id !== contractId);
  log(state, `${me.name} laid down: ${getContract(contractId).name}.`);
  return { ok: true };
}

// Add one or more cards to a meld already on the table (yours or anyone's).
export function addCards(state, p, meldId, cardIds, jokerEnd = null) {
  const err = requireTurn(state, p, "play");
  if (err) return err;

  const me = state.players[p];
  if (!me.laidDown) return { error: "Lay down your contract before adding to melds" };

  const index = state.melds.findIndex((m) => m.id === meldId);
  if (index === -1) return { error: "That meld doesn't exist" };

  const taken = takeFromHand(me.hand, cardIds);
  if (taken.error) return taken;
  if (taken.cards.length === 0) return { error: "Select a card first" };
  if (me.hand.length - taken.cards.length < 1) {
    return { error: "Keep at least one card: you need it to discard" };
  }

  // Real cards go first so a joker never steals the spot a real card needs.
  let remaining = [...taken.cards].sort((a, b) => (a.rank === "JOKER") - (b.rank === "JOKER"));
  let meld = state.melds[index];

  let progressed = true;
  while (remaining.length > 0 && progressed) {
    progressed = false;
    for (const card of [...remaining]) {
      // A joker on a run goes to the end the player chose; otherwise whichever end works (high first).
      const ends = meld.kind !== "run" ? [undefined] : isJoker(card) && (jokerEnd === "low" || jokerEnd === "high") ? [jokerEnd] : ["high", "low"];
      for (const end of ends) {
        const result = addToMeld(meld, card, end);
        if (!result.error) {
          meld = result;
          remaining = remaining.filter((c) => c.id !== card.id);
          progressed = true;
          break;
        }
      }
    }
  }
  if (remaining.length > 0) return { error: "Those cards don't fit that meld" };

  saveUndo(state, p);
  // Sets (3+ of a kind) would pile up, so cards added to a SET go into the discard pile instead,
  // tucked UNDER the current top card (the top card, and what can be bought, doesn't change).
  // The set remembers its joker, and we count how many cards were added. Runs keep every card on the table.
  if (meld.kind === "set") {
    const addedIds = new Set(taken.cards.map((c) => c.id));
    state.melds[index] = {
      ...meld, // only commit if EVERY card fit
      cards: meld.cards.filter((c) => !addedIds.has(c.id)),
      added: (meld.added ?? 0) + taken.cards.length,
    };
    state.discard.splice(Math.max(0, state.discard.length - 1), 0, ...taken.cards);
  } else {
    state.melds[index] = meld;
  }
  removeFromHand(me.hand, taken.cards);
  log(state, `${me.name} added ${taken.cards.length} card${taken.cards.length > 1 ? "s" : ""} to a meld.`);
  return { ok: true };
}

// Lay down a brand-new set or run (3+ cards) after your contract is down.
export function newMeld(state, p, cardIds) {
  const err = requireTurn(state, p, "play");
  if (err) return err;

  const me = state.players[p];
  if (!me.laidDown) return { error: "Lay down your contract first" };

  const taken = takeFromHand(me.hand, cardIds);
  if (taken.error) return taken;
  if (me.hand.length - taken.cards.length < 1) {
    return { error: "Keep at least one card: you need it to discard" };
  }

  const meld = detectMeld(taken.cards);
  if (meld.error) return meld;

  saveUndo(state, p);
  removeFromHand(me.hand, taken.cards);
  state.melds.push({ ...meld, id: state.nextMeldId++, owner: p });
  log(state, `${me.name} laid down a new ${meld.kind === "set" ? "set" : "run"}.`);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Undo (adding to melds / laying down new melds; NOT laying down your contract; only on your own turn)
// ---------------------------------------------------------------------------

// Before each of these moves (adding to a meld, a new meld) we save a snapshot
// of everything that move can change. "Undo" puts the most recent snapshot back.
// The snapshots are thrown away when you discard, so a finished turn can't be undone.
function saveUndo(state, p) {
  const me = state.players[p];
  state.undo.push({
    hand: [...me.hand],
    melds: structuredClone(state.melds),
    nextMeldId: state.nextMeldId,
    laidDown: me.laidDown,
    laidContract: me.laidContract,
    contractsLeft: [...me.contractsLeft],
    sheet: structuredClone(state.sheet[p]),
    discard: [...state.discard],
  });
}

export function undo(state, p) {
  const err = requireTurn(state, p, "play");
  if (err) return err;
  const snap = state.undo.pop();
  if (!snap) return { error: "There's nothing to undo" };

  const me = state.players[p];
  me.hand = snap.hand;
  me.laidDown = snap.laidDown;
  me.laidContract = snap.laidContract;
  me.contractsLeft = snap.contractsLeft;
  state.melds = snap.melds;
  state.nextMeldId = snap.nextMeldId;
  state.sheet[p] = snap.sheet;
  state.discard = snap.discard;
  log(state, `${me.name} undid their last move.`);
  return { ok: true };
}

// Players can change their name at any time. Names already written into results are updated too.
export function renamePlayer(state, p, name) {
  const me = state.players[p];
  const old = me.name;
  if (old === name) return { ok: true };
  me.name = name;
  for (const row of state.roundResult?.rows ?? []) if (row.player === p) row.name = name;
  for (const row of state.final ?? []) if (row.player === p) row.name = name;
  log(state, `${old} is now called ${name}.`);
  return { ok: true };
}

export function setChipColor(state, p, color) {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return { error: "That isn't a valid color" };
  state.players[p].chipColor = color.toLowerCase();
  return { ok: true };
}

// Discarding ends your turn. Discarding your last card means you've gone out.
export function discard(state, p, cardId) {
  const err = requireTurn(state, p, "play");
  if (err) return err;

  const me = state.players[p];
  const taken = takeFromHand(me.hand, [cardId]);
  if (taken.error) return taken;
  // Jokers can't be thrown away (unless a hand is nothing but jokers, so nobody gets stuck).
  if (isJoker(taken.cards[0]) && me.hand.some((c) => !isJoker(c))) {
    return { error: "You can't discard a joker" };
  }
  if (me.hand.length === 1 && !me.laidDown) {
    return { error: "You can only go out after laying down" };
  }

  removeFromHand(me.hand, taken.cards);
  state.discard.push(taken.cards[0]);
  state.lastDiscarder = p;
  state.discardBuyable = true;
  state.undo = []; // your turn is over, so there is nothing left to undo

  if (me.hand.length === 0) {
    finishRound(state, p);
    return { ok: true, wentOut: true };
  }

  state.turn = nextSeat(state, state.turn);
  state.turnCount = (state.turnCount ?? 0) + 1; // counts every finished turn
  state.phase = "draw";
  return { ok: true };
}

// For a player who has left or dropped offline: draw and throw away their
// highest-scoring card so the game isn't stuck waiting for them.
export function autoTurn(state, p) {
  if (state.phase !== "draw" && state.phase !== "play") return { error: "No round is in progress" };
  if (state.turn !== p) return { error: "It's not their turn" };

  const me = state.players[p];
  if (state.phase === "draw") {
    refillPile(state);
    if (state.drawPile.length > 0) me.hand.push(state.drawPile.shift());
    state.phase = "play";
    state.discardBuyable = false;
  }
  // Jokers can't be discarded; throw the most expensive other card.
  const pool = me.hand.filter((c) => c.rank !== "JOKER");
  const choices = pool.length > 0 ? pool : me.hand;
  const worst = choices.reduce((a, b) => (handPoints([b]) > handPoints([a]) ? b : a));
  log(state, `${me.name} is disconnected, so they drew and discarded automatically.`);
  return discard(state, p, worst.id);
}

// Someone who was watching takes over a disconnected player's seat mid-round:
// same hand, score and chips, just a new name.
export function takeOverSeat(state, p, name) {
  const pl = state.players[p];
  const old = pl.name;
  pl.name = name;
  log(state, `${name} took over ${old}'s seat.`);
  return { ok: true };
}

// Between rounds, the table can decide to carry on without a player who hasn't come back.
// They're out for the rest of the game: no more hands, no more turns, and they finish last.
export function removePlayer(state, p) {
  if (state.phase !== "roundOver" && state.phase !== "dealerDraw") return { error: "You can only do that between rounds" };
  const pl = state.players[p];
  if (!pl || pl.left) return { error: "That player isn't in the game" };
  if (active(state).length <= 2) return { error: "There wouldn't be enough players left to keep playing" };
  pl.left = true;
  pl.hand = [];
  if (state.dealer === p) state.dealer = nextSeat(state, p);
  log(state, `The game continues without ${pl.name}.`);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

function finishRound(state, outPlayer, { jokerWin = false } = {}) {
  // Earthquake (terremoto): you laid down AND went out in the same turn, before any other player
  // had laid anything down. Laying down on one turn and going out on a later turn is a normal finish.
  // (A four-joker deal wins the round, but it is not an earthquake: nobody's points are tripled.)
  const outer = state.players[outPlayer];
  const sameTurn = outer.laidDown && outer.laidOnTurn === (state.turnCount ?? 0);
  const earthquake = !jokerWin && sameTurn && state.players.every((p, i) => i === outPlayer || !p.laidDown);

  const rows = state.players.map((p, i) => {
    if (p.left) return { player: i, name: p.name, left: true, hand: [], points: 0, multiplier: 1, roundScore: 0, contractId: null, laid: false, total: p.score };
    // Anyone who never laid down is credited with their first unfinished contract.
    let contractId = p.laidContract;
    const laid = p.laidDown;
    if (!laid) {
      contractId = p.contractsLeft[0];
      p.contractsLeft = p.contractsLeft.slice(1);
    }
    const points = jokerWin && i === outPlayer ? 0 : handPoints(p.hand);
    const multiplier = earthquake && i !== outPlayer ? RULES.EARTHQUAKE_MULTIPLIER : 1;
    const roundScore = points * multiplier;
    p.score += roundScore;
    if (contractId) {
      state.sheet[i][contractId] = {
        kind: i === outPlayer ? (earthquake ? "quake" : "out") : "score",
        laid,
        score: roundScore,
      };
    }
    return {
      player: i,
      name: p.name,
      hand: [...p.hand],
      points,
      multiplier,
      roundScore,
      contractId,
      laid,
      total: p.score,
    };
  });

  state.roundResult = { outPlayer, earthquake, jokerWin, rows };
  const out = state.players[outPlayer].name;
  log(state, jokerWin ? `${out} wins the round with four jokers. Everyone else scores the points in their hand.` : earthquake ? `¡Terremoto! ${out} went out and everyone else's points are tripled.` : `${out} went out.`);

  if (state.round >= TOTAL_ROUNDS) {
    state.phase = "gameOver";
    state.final = computeFinal(state);
  } else {
    state.phase = "roundOver";
    // The deal passes to the next player right away, so the dealer button (D) already shows who deals next.
    state.dealer = nextSeat(state, state.dealer);
  }
}

function computeFinal(state) {
  const rows = state.players.map((p, i) => {
    const chipPenalty = p.chips > RULES.CHIP_PENALTY_ABOVE ? RULES.CHIP_PENALTY : 0;
    return { player: i, name: p.name, score: p.score, chips: p.chips, chipPenalty, finalScore: p.score - chipPenalty, left: p.left };
  });
  // Anyone who left the game finishes below everyone who played it out.
  rows.sort((a, b) => (a.left - b.left) || (a.finalScore - b.finalScore));
  rows.forEach((row, i) => {
    row.rank = i > 0 && row.finalScore === rows[i - 1].finalScore && row.left === rows[i - 1].left ? rows[i - 1].rank : i + 1;
  });
  return rows;
}

// ---------------------------------------------------------------------------
// What each player is allowed to see
// ---------------------------------------------------------------------------

// Your own hand in full; everyone else's hand only as a card COUNT.
// The server calls this once per player and sends each their own view, so a
// player can never see another player's cards by poking around in dev tools.
export function viewFor(state, p, connected = []) {
  const me = state.players[p];
  const canBuy =
    state.phase === "draw" &&
    state.discardBuyable &&
    state.discard.length > 0 &&
    state.lastDiscarder !== p &&
    me.chips > 0 &&
    !me.laidDown;

  return {
    round: state.round,
    totalRounds: TOTAL_ROUNDS,
    phase: state.phase,
    dealer: state.dealer,
    turn: state.turn,
    me: p,
    players: state.players.map((pl, i) => ({
      name: pl.name,
      cards: pl.hand.length,
      chips: pl.chips,
      chipColor: pl.chipColor,
      laidDown: pl.laidDown,
      contractsLeft: pl.contractsLeft,
      score: pl.score,
      connected: connected[i] !== false,
      left: pl.left === true,
    })),
    hand: [...me.hand],
    melds: state.melds,
    sheet: state.sheet,
    pile: state.drawPile.length,
    discardTop: state.discard.length ? state.discard[state.discard.length - 1] : null,
    discardCount: state.discard.length,
    lastDiscarder: state.lastDiscarder,
    canBuy,
    canUndo: state.phase === "play" && state.turn === p && state.undo.length > 0,
    buyPenalty: RULES.BUY_PENALTY_CARDS,
    buyOnTurnExtra: RULES.ON_TURN_BUY_DRAW_CARDS,
    log: state.log.slice(-30),
    roundResult: state.roundResult,
    final: state.final,
    dealerDraw: state.phase === "dealerDraw" ? state.dealerDraw : null,
    // Who may press "Deal": the dealer. (The server also holds the deal while anyone is disconnected.)
    canDeal: (state.phase === "dealerDraw" || state.phase === "roundOver") && state.dealer === p,
    guess: state.guess,
    guessOptions: GUESS_OPTIONS,
    contracts: CONTRACTS,
  };
}
