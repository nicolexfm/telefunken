// client.js — everything that runs in the browser.
//
// The big idea: the screen is a FUNCTION of the state.
//   1. The server sends us a "room" object (our private view of the game).
//   2. We store it in `room` and call render(), which rebuilds the HTML from it.
//   3. When the player clicks something, we send a request to the server.
//      We never change the game ourselves; we wait for the server's new state.
//
// Clicks are handled with ONE listener on the whole page ("event delegation"):
// any element with data-act="something" triggers the handler of that name.

const socket = io();

// ---------------------------------------------------------------------------
// Saved info (so a refresh puts you back in your seat)
// ---------------------------------------------------------------------------

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
  del(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};

// A random id that identifies THIS browser as a player. It lets us reconnect to our seat.
let token = store.get("tf_token");
if (!token) {
  token = (crypto.randomUUID && crypto.randomUUID()) || `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  store.set("tf_token", token);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let room = null; // latest view from the server (null = not in a room)

// The card order you arranged by hand, remembered between visits.
// (Card ids that no longer exist are simply ignored.)
function loadOrder() {
  try {
    const saved = JSON.parse(store.get("tf_order") || "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

const urlCode = (new URLSearchParams(location.search).get("room") || "").toUpperCase().slice(0, 4);
const ui = {
  name: store.get("tf_name") || "",
  code: urlCode,
  selected: new Set(),      // card ids selected in my hand
  builder: null,            // { contractId, groups: [[ids], [ids]], active } while laying down
  sortMode: store.get("tf_sortmode") || "suit", // "suit" | "rank" | "custom" (you arranged the cards yourself)
  order: loadOrder(),       // your own card order (card ids), used when sortMode is "custom"
  boardPref: store.get("tf_board"), // "open" | "closed" | null (null = open only on wide screens)
  drag: null,               // the card being dragged right now
  suppressUntil: 0,         // ignore the click the browser sends right after a drag
  rerender: false,          // a screen update that arrived mid-drag, applied when you let go
  modal: null,              // "rules" | "log" | null
  peek: false,              // hide the round/game results to look at the table
  phaseKey: "",
  seenCards: new Set(),     // so only newly arrived cards play the "deal" animation
  felt: loadLook("tf_felt", { h: 140, l: 35 }),   // table color (hue 0-360, brightness)
  velvet: loadLook("tf_velvet2", { h: 140, l: 22 }), // home page color
  back: loadLook("tf_back", { h: 222, l: 48 }),   // card back color
  chip: loadLook("tf_chip", null),                // my chip color (null = my starting color)
  chipSent: "",
  showCounts: store.get("tf_counts") !== "no",    // show card counts on the draw and discard piles
  nameDraft: null,          // what you've typed in the "change name" box (survives screen updates)
  lastSend: { type: "", at: 0 },
  lastView: "",
  knownHand: null,          // card ids I held at the last update (to spot newly picked-up cards)
  freshHand: new Set(),     // cards I picked up (drew or bought), highlighted until my turn ends
  lastTurnKey: "",
  roundSeen: "",
  flips: new Map(),         // waiting room: player name -> when their chip started flipping
  guessPick: null,          // the card the dealer has picked for the chip guess
  guessSeen: undefined,     // which chip-guess result I've already seen (so the popup shows once)
  quakeRound: null,         // the round whose terremoto already shook my screen
};

// ---------------------------------------------------------------------------
// Colors: the felt, the card backs and your chips are each a spectrum (hue + brightness).
// ---------------------------------------------------------------------------
const LOOKS = {
  felt: { label: "Table color", min: 14, max: 52, def: { h: 140, l: 35 } },
  back: { label: "Card back color", min: 25, max: 72, def: { h: 222, l: 48 } },
  chip: { label: "Your chip color", min: 30, max: 75, def: null },
  velvet: { label: "Home page color", min: 10, max: 40, def: { h: 140, l: 22 } },
};
function loadLook(key, fallback) {
  try {
    const v = JSON.parse(store.get(key));
    if (v && Number.isFinite(v.h) && Number.isFinite(v.l)) return v;
  } catch {}
  // older versions saved one of six named colors: carry that over to the felt
  const old = { red: 355, orange: 22, yellow: 46, green: 140, blue: 215, purple: 275 }[store.get("tf_theme")];
  if (key === "tf_felt" && old !== undefined) return { h: old, l: 35 };
  return fallback;
}
function hslHex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return "#" + [f(0), f(8), f(4)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function hexHsl(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round(((h * 60) + 360) % 360), l: Math.round(l * 100) };
}
const chipHex = (look) => hslHex(look.h, 70, look.l);
function applyLook() {
  const st = document.documentElement.style, f = ui.felt, b = ui.back;
  st.setProperty("--felt-hi", `hsl(${f.h} 58% ${f.l}%)`);
  st.setProperty("--felt", `hsl(${f.h} 62% ${Math.max(6, f.l - 9)}%)`);
  st.setProperty("--felt-lo", `hsl(${f.h} 66% ${Math.max(4, f.l - 21)}%)`);
  const v = ui.velvet;
  st.setProperty("--velvet-hi", `hsl(${v.h} 48% ${v.l}%)`);
  st.setProperty("--velvet", `hsl(${v.h} 54% ${Math.max(5, v.l - 10)}%)`);
  st.setProperty("--velvet-lo", `hsl(${v.h} 60% ${Math.max(3, v.l - 17)}%)`);
  st.setProperty("--back-1", `hsl(${b.h} 60% ${b.l}%)`);
  st.setProperty("--back-2", `hsl(${b.h} 64% ${Math.max(10, b.l - 8)}%)`);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", "#1d120b");
}
applyLook();

// The real "Telefunken" lettering font (public/fonts/Casino3DLines-Italic.ttf), if you've added it.
document.fonts?.load('40px "Casino3D"').then((f) => { if (f.length) document.documentElement.classList.add("casino-font"); }).catch(() => {});

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

const RANK_VALUE = { 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13, A: 14 };
const rankLabel = (v) => ({ 11: "J", 12: "Q", 13: "K", 14: "A" }[v] ?? String(v));
const SUIT_NAME = { "♠": "spades", "♥": "hearts", "♦": "diamonds", "♣": "clubs" };
const SUIT_ORDER = { "♠": 0, "♥": 1, "♣": 2, "♦": 3 };
const RANK_PLURAL = { J: "Jacks", Q: "Queens", K: "Kings", A: "Aces" };

function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "error" ? 3800 : 2600);
}

// ---------------------------------------------------------------------------
// Talking to the server
// ---------------------------------------------------------------------------

function shakeScreen() {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const parts = [document.getElementById("app"), document.getElementById("tabletop")].filter(Boolean);
  parts.forEach((e) => e.classList.remove("quake-shake"));
  void document.body.offsetWidth; // restart the animation
  parts.forEach((e) => e.classList.add("quake-shake"));
  setTimeout(() => parts.forEach((e) => e.classList.remove("quake-shake")), 1100);
}

// Two-click confirm without a browser popup: the first click changes the button's text,
// a second click within 4 seconds goes ahead.
function confirmInline(el, text) {
  if (el.dataset.armed === "1") return true;
  el.dataset.armed = "1";
  const old = el.textContent;
  el.textContent = text;
  setTimeout(() => { el.dataset.armed = ""; el.textContent = old; }, 4000);
  return false;
}

function ask(event, payload, onOk) {
  socket.emit(event, payload, (res) => {
    if (res?.error) toast(res.error, "error");
    else if (onOk) onOk(res);
  });
}

// Moves that change the table are only sent once per half second, so a double click
// can never send the same move twice.
const ONCE = new Set(["draw", "buy", "discard", "layDown", "undo"]);
function send(type, extra = {}, onOk) {
  const now = performance.now();
  if (ONCE.has(type) && ui.lastSend.type === type && now - ui.lastSend.at < 500) return;
  ui.lastSend = { type, at: now };
  ask("game:action", { type, ...extra }, onOk);
}

socket.on("connect", () => {
  $("#conn").hidden = true;
  // After a refresh or a dropped connection, take our seat back.
  const code = store.get("tf_room");
  if (code) {
    socket.emit("room:join", { code, token, name: ui.name }, (res) => {
      if (res?.error) {
        store.del("tf_room");
        room = null;
        render();
      }
    });
  }
});
socket.on("disconnect", () => { $("#conn").hidden = false; });
socket.on("room:kicked", () => {
  store.del("tf_room");
  room = null;
  history.replaceState(null, "", location.pathname);
  render();
  toast("You were removed from the room.", "error");
});

socket.on("room", (view) => {
  // The server sometimes repeats itself (e.g. when someone reconnects). Redrawing an identical
  // screen would only risk swallowing a click that is in progress, so skip those.
  const sig = JSON.stringify(view);
  if (sig === ui.lastView && room) return;
  ui.lastView = sig;
  // Whoever just ticked "Ready" gets a little coin flip on their chip (everyone sees it).
  if (room && !room.game && !view.game) {
    view.members.forEach((m, i) => {
      const was = room.members[i];
      if (!was || i === view.hostIndex || was.name !== m.name) return;
      if (m.ready && !was.ready) ui.flips.set(m.name, { t: Date.now(), kind: "flip" });   // stands up
      if (!m.ready && was.ready) ui.flips.set(m.name, { t: Date.now(), kind: "fall" });   // lies back down
    });
  }
  // A chip that has just arrived at the table starts upright and slowly falls into its resting position.
  if (!view.game) {
    const known = new Set(room && !room.game ? room.members.map((m) => m.name) : []);
    view.members.forEach((m, i) => {
      if (i === view.hostIndex || known.has(m.name)) return;
      ui.flips.set(m.name, { t: Date.now() + (room ? 150 : 900), kind: "drop" });   // 900: wait for the screen to fade in
    });
  }
  room = view;
  // Draw is held back for a moment at the start of each turn; re-enable the buttons when it's over.
  clearTimeout(ui.waitTimer);
  if (view.game?.drawWait > 0) {
    ui.waitTimer = setTimeout(() => { if (room?.game) { room.game.drawWait = 0; render(); } }, view.game.drawWait + 40);
  }
  const mine = view.members?.[view.me];
  if (mine && ui.chip && mine.chipColor !== chipHex(ui.chip) && ui.chipSent !== chipHex(ui.chip)) {
    ui.chipSent = chipHex(ui.chip);
    ask("room:chipColor", { color: ui.chipSent });
  }
  if (mine && mine.name !== ui.name) { ui.name = mine.name; store.set("tf_name", mine.name); }
  store.set("tf_room", view.code);
  history.replaceState(null, "", `?room=${view.code}`);

  const g = view.game;
  if (g) {
    // Reset the "peek" toggle whenever a new round/phase begins.
    const key = `${g.round}-${g.phase}`;
    if (key !== ui.phaseKey) { ui.phaseKey = key; ui.peek = false; }
    // Forget selections for cards I no longer hold.
    const ids = new Set(g.hand.map((c) => c.id));
    for (const id of [...ui.selected]) if (!ids.has(id)) ui.selected.delete(id);
    if (ui.builder) {
      ui.builder.groups = ui.builder.groups.map((grp) => grp.filter((id) => ids.has(id)));
      if (!(g.phase === "play" && g.turn === g.me)) ui.builder = null;
    }
    // Work out which cards are NEW (so they can be highlighted and not get lost).
    const turnKey = `${g.round}-${g.turn}`;
    const roundKey = `${g.round}`;
    if (ui.knownHand === null || ui.roundSeen !== roundKey) {
      ui.freshHand = new Set(); // new round or first load: nothing is "new"
    } else {
      const arrived = g.hand.filter((c) => !ui.knownHand.has(c.id)).map((c) => c.id);
      // Cards I get on my own turn (draw, or buy + draw) replace any older highlights,
      // such as cards I bought out of turn. Out of turn, highlights just pile up.
      if (arrived.length && g.turn === g.me) ui.freshHand = new Set();
      for (const id of arrived) ui.freshHand.add(id);
      if (ui.lastTurnKey !== turnKey) {
        // My turn just ended: forget the highlights.
        if (ui.lastTurnKey.split("-")[1] === String(g.me)) ui.freshHand = new Set();
      }
    }
    // The dealer's chip guess: show the result once per round.
    const gk = g.guess ? `${view.code}-${g.guess.round}-${g.guess.card.id}` : "";
    if (ui.guessSeen === undefined) ui.guessSeen = gk;
    // ¡Terremoto! shakes the screen once per round.
    if (g.phase === "roundOver" && g.roundResult?.earthquake && ui.quakeRound !== `${view.code}-${g.round}`) {
      ui.quakeRound = `${view.code}-${g.round}`;
      shakeScreen();
    }
    ui.roundSeen = roundKey;
    ui.lastTurnKey = turnKey;
    ui.knownHand = new Set(g.hand.map((c) => c.id));
    for (const id of [...ui.freshHand]) if (!ui.knownHand.has(id)) ui.freshHand.delete(id);
  }
  render();
});

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

function cardHTML(card, { tag = "span", cls = "", attrs = "", extra = "" } = {}) {
  const joker = card.rank === "JOKER";
  const red = card.suit === "♥" || card.suit === "♦";
  const classes = `card ${joker ? "joker" : red ? "red" : "black"} ${cls}`.trim();
  const inner = joker
    ? `<span class="corner"><b>★</b></span><span class="pip">★</span><span class="jtxt">JOKER</span>`
    : `<span class="corner"><b>${card.rank}</b><i>${card.suit}</i></span><span class="pip">${card.suit}</span><span class="corner br"><b>${card.rank}</b><i>${card.suit}</i></span>`;
  return `<${tag} class="${classes}" ${attrs}>${inner}${extra}</${tag}>`;
}

const cardName = (c) => (c.rank === "JOKER" ? "Joker" : `${c.rank} of ${SUIT_NAME[c.suit]}`);

function chipsHTML(n) {
  // 7 starting chips; chips won beyond that (the dealer's guess) show as extra gold-ringed ones.
  return Array.from({ length: Math.max(7, n) }, (_, i) => `<span class="chip ${i < n ? "full" : ""} ${i >= 7 ? "bonus" : ""}"></span>`).join("");
}

function contractOf(g, id) {
  return g.contracts.find((c) => c.id === id);
}

function dialHTML(round, total, { animate = false } = {}) {
  const p = Math.max(0, (round - 1)) / (total - 1);
  const stations = Array.from({ length: total }, (_, i) =>
    `<span class="st ${i + 1 === round ? "on" : ""}" style="--i:${i}">${i + 1}</span>`).join("");
  return `<div class="dial" style="--p:${p}" role="img" aria-label="Round ${round} of ${total}">${stations}<div class="scale"></div><div class="needle"></div></div>`;
}

// ---------------------------------------------------------------------------
// Home and lobby
// ---------------------------------------------------------------------------

// Two sliders: one for the color (a rainbow) and one for how light or dark it is.
function spectrumHTML(kind, label = LOOKS[kind].label, { sample = true } = {}) {
  const L = LOOKS[kind];
  const look = ui[kind] ?? (kind === "chip" ? hexHsl(room?.members?.[room.me]?.chipColor ?? "#d64545") : L.def);
  // A sample of what you're choosing. It reads the same CSS colors the game uses, so it updates as you drag.
  const preview = kind === "chip"
    ? `<span class="swatch chipsw"><span class="chips" style="--chip:${chipHex(look)}"><span class="chip full"></span><span class="chip full"></span><span class="chip full"></span><span class="chip full"></span></span></span>`
    : kind === "felt"
      ? `<span class="swatch feltsw" aria-hidden="true">Table</span>`
      : `<span class="swatch backsw" aria-hidden="true"><i></i><i></i><i></i></span>`;
  return `<div class="spectrum" data-kind="${kind}" style="--h:${look.h};--lmin:${L.min}%;--lmax:${L.max}%">
    <div class="spec-head"><span class="muted">${label}</span><button type="button" class="linkish small" data-act="resetLook" data-kind="${kind}">Reset</button></div>
    ${sample ? `<div class="spec-preview">${preview}</div>` : ""}
    <input type="range" class="hue" min="0" max="360" value="${look.h}" data-range="${kind}" data-part="h" aria-label="${label}: color">
    <input type="range" class="shade" min="${L.min}" max="${L.max}" value="${look.l}" data-range="${kind}" data-part="l" aria-label="${label}: lighter or darker">
  </div>`;
}

const CODE_CHIP_COLORS = ["#8c1d2f", "#1f2f55", "#1f5a3c", "#5a2a6b"];
// The four chips stay in the page; typing only changes their classes, so CSS can animate the change smoothly.
function codeChipsHTML(code) {
  return Array.from({ length: 4 }, (_, i) => {
    const ch = code[i] ?? "";
    return `<span class="cchip ${ch ? "on" : ""}" style="--cc:${CODE_CHIP_COLORS[i]}"><i></i><b>${esc(ch)}</b></span>`;
  }).join("");
}
function updateCodeChips(code) {
  document.querySelectorAll("#codeChips .cchip").forEach((chip, i) => {
    const ch = code[i] ?? "";
    chip.classList.toggle("on", !!ch);
    if (ch) chip.querySelector("b").textContent = ch; // when a letter is deleted its text stays until the chip has faded out
  });
}

function homeHTML() {
  return `
  <main class="home"><div class="home-inner">
    <h1 class="wordmark">Telefunken</h1>
    <p class="tagline">The table is waiting.</p>
    <label class="codelabel" for="code">Enter your table code</label>
    <div class="codebox">
      <div class="cchips" id="codeChips" aria-hidden="true">${codeChipsHTML(ui.code)}</div>
      <input id="code" class="code-input" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" value="${esc(ui.code)}" aria-label="Table code (4 letters)">
    </div>
    <div class="home-form">
      <input id="name" class="pill-input" maxlength="16" autocomplete="nickname" value="${esc(ui.name)}" placeholder="Your name at the table" aria-label="Your name">
      <button class="pill ${ui.code ? "gold" : "outline"}" data-act="join">Join table</button>
      <div class="or">or</div>
      <button class="pill ${ui.code ? "outline" : "gold"}" data-act="create">Host a new table</button>
    </div>
    <div class="home-links">
      <button class="linkish" data-act="rules">How to play</button>
      <details class="colors"><summary class="linkish">Colors</summary>
        ${spectrumHTML("velvet", undefined, { sample: false })}
        ${spectrumHTML("felt", "Table color", { sample: false })}
      </details>
    </div>
  </div></main>${overlayHTML()}`;
}

const FELT_PRESETS = [["Burgundy", 350, 30], ["Green", 140, 35], ["Blue", 215, 35], ["Purple", 275, 32], ["Teal", 185, 32]];
const SEAT_ANGLES = [-120, -60, 0, 60, 120, 180]; // where the 6 seats sit around the oval, in degrees

function lobbyHTML() {
  const r = room;
  const tiles = r.code.split("").map((ch) => `<span class="lchip">${esc(ch)}</span>`).join("");
  const seats = Array.from({ length: r.maxPlayers }, (_, i) => {
    const a = (SEAT_ANGLES[i] * Math.PI) / 180;
    const pos = `left:${(50 + 50 * Math.cos(a)).toFixed(2)}%;top:${(50 + 50 * Math.sin(a)).toFixed(2)}%`;
    const m = r.members[i];
    if (!m) return `<div class="oseat open" style="${pos}"><span class="avatar"></span><span class="oname">Open seat</span></div>`;
    const badge = i === r.hostIndex ? "Host · Ready" : m.ready ? "Ready" : "Not ready";
    const f = ui.flips.get(m.name), age = f ? Date.now() - f.t : Infinity;
    const lying = i !== r.hostIndex && !m.ready;
    const anim = f && age < ({ flip: 1000, fall: 700, drop: 1700 }[f.kind] ?? 0) ? f.kind : "";
    const flip = `${lying ? "lying" : ""} ${anim}" style="${anim ? `animation-delay:${-age}ms;` : ""}--chip:${m.chipColor}`;
    return `<div class="oseat ${m.connected ? "" : "off"}" style="${pos}">
      <span class="avatar ${flip}"><b>${esc([...m.name][0]?.toUpperCase() ?? "?")}</b></span>
      <span class="oname">${esc(m.name)}${i === r.me ? " · you" : ""}</span>
      <span class="obadge ${i === r.hostIndex || m.ready ? "ready" : ""}">${m.connected ? badge : "Offline"}</span>
      ${r.isHost && i !== r.me ? `<button class="oremove" data-act="kick" data-index="${i}">Remove</button>` : ""}
    </div>`;
  }).join("");
  const enough = r.members.length >= r.minPlayers;
  const waitingOn = r.members.filter((m) => !m.ready).length;
  const myReady = r.members[r.me]?.ready || r.me === r.hostIndex;
  const preset = FELT_PRESETS.find(([, h]) => Math.abs(ui.felt.h - h) < 8);
  const presets = FELT_PRESETS.map(([name, h, l]) =>
    `<button type="button" class="fpreset ${preset?.[0] === name ? "on" : ""}" style="--f:hsl(${h} 58% ${l}%)" data-act="feltPreset" data-h="${h}" data-l="${l}" title="${name}" aria-label="${name} felt"></button>`).join("");
  return `
  <main class="lobby"><div class="lobby-inner">
    <header class="lobby-head">
      <span class="brand">Telefunken</span>
      <span class="lobby-head-r"><span class="muted-caps">Waiting room</span><button class="linkish" data-act="leave">Leave table</button></span>
    </header>
    <div class="lobby-body">
      <div class="oval-stage">
        <div class="oval-wrap">
        <div class="oval">
          <div class="oval-mid">
            <div class="muted-caps">Table ${esc(r.code)}</div>
            <div class="oval-title">${enough ? "Ready when you are" : "Waiting for players…"}</div>
            <div class="oval-sub">${r.members.length} of ${r.maxPlayers} seated</div>
          </div>
        </div>
        <div class="oval-seats">${seats}</div>
        </div>
      </div>
      <aside class="side">
        <section class="card-panel">
          <div class="muted-caps">Invite friends</div>
          <div class="lchips" aria-label="Room code ${esc(r.code)}">${tiles}</div>
          <button class="pill outline small" data-act="copy">Copy invite link</button>
        </section>
        <section class="card-panel">
          <div class="muted-caps">Your felt · <span class="gold">${preset ? preset[0] : "Custom"}</span></div>
          <div class="fpresets">${presets}</div>
          <details class="colors"><summary class="linkish">More colors</summary>${spectrumHTML("felt", "Table color", { sample: false })}</details>
        </section>
        <section class="card-panel">
          <div class="muted-caps">House rules</div>
          <div class="rules-grid"><span>7 rounds</span><span>7 contracts</span><span>Jokers wild</span><span>7 chips each</span></div>
          <div class="rules-note">${r.members.length < 5 ? "3 to 4 players use two decks." : "5 to 6 players use three decks."}</div>
        </section>
        <button class="pill outline ${myReady ? "ready-on" : ""}" data-act="ready">${myReady ? "Ready ✓" : "I'm ready"}</button>
        ${r.isHost
          ? `<button class="pill gold" data-act="start" ${enough && !waitingOn ? "" : "disabled"}>Deal the cards</button>
             <p class="side-note">${!enough ? `Host starts the game · needs ${r.minPlayers}+ players` : waitingOn ? `Waiting for ${waitingOn} ${waitingOn === 1 ? "player" : "players"} to click “I'm ready”` : "Everyone's ready. Deal when you like."}</p>`
          : `<p class="side-note">Waiting for ${esc(r.members[r.hostIndex]?.name ?? "the host")} to deal the cards.</p>`}
        <button class="linkish" data-act="settings">Your name and chip color</button>
      </aside>
    </div>
  </div></main>${overlayHTML()}`;
}

// ---------------------------------------------------------------------------
// The game screen
// ---------------------------------------------------------------------------

// Three ways your hand can be ordered:
//   "suit"   sorted by suit, then rank     (new cards slot into place by themselves)
//   "rank"   sorted by rank, then suit     (same)
//   "custom" exactly how you dragged them  (new cards are added on the right)
function sortedHand(g) {
  const cards = [...g.hand];

  if (ui.sortMode === "suit" || ui.sortMode === "rank") {
    const key = (c) => {
      if (c.rank === "JOKER") return [99, 0];
      return ui.sortMode === "rank"
        ? [RANK_VALUE[c.rank], SUIT_ORDER[c.suit]]
        : [SUIT_ORDER[c.suit], RANK_VALUE[c.rank]];
    };
    return cards.sort((a, b) => {
      const [a1, a2] = key(a), [b1, b2] = key(b);
      return a1 - b1 || a2 - b2;
    });
  }

  // custom: follow your saved order, then put any cards we haven't placed yet at the end
  const byId = new Map(cards.map((c) => [c.id, c]));
  const ordered = [];
  for (const id of ui.order) {
    if (byId.has(id)) { ordered.push(byId.get(id)); byId.delete(id); }
  }
  return [...ordered, ...byId.values()];
}

function seatHTML(g, i, compact = false) {
  const p = g.players[i];
  const need = p.contractsLeft.map((id) => {
    const c = contractOf(g, id);
    return `<span class="need" title="${esc(c.name)}: ${esc(c.desc)}">${esc(c.short)}</span>`;
  }).join("");
  return `
  <div class="seat ${g.turn === i && (g.phase === "draw" || g.phase === "play") ? "turn" : ""} ${p.connected ? "" : "offline"} ${p.left ? "left" : ""}">
    <div class="seat-top">
      <i class="chipdot" style="--chip:${p.chipColor}" title="${esc(p.name)}'s chip color"></i>
      <span class="name">${esc(p.name)}</span>
      ${i === g.me && !g.spectator ? '<span class="badge you">you</span>' : ""}
      ${g.dealer === i ? '<span class="badge" title="Dealer">D</span>' : ""}
      ${p.laidDown ? '<span class="badge down">down</span>' : ""}
      ${p.left ? '<span class="badge gone">left</span>' : !p.connected ? '<span class="badge gone">reconnecting…</span>' : ""}
    </div>
    <div class="seat-meta">${compact
      ? `<span>${p.score} pts</span><span class="cardcount" title="${p.cards} cards in hand"><i class="mini">${p.cards}</i></span>`
      : `<span>${p.cards} cards</span><span>${p.score} pts</span>`}</div>
    <div class="chips" style="--chip:${p.chipColor}" title="${p.chips} chips">${chipsHTML(p.chips)}</div>
    <div class="needs" title="Contracts still to complete">${need || '<span class="need">all done</span>'}</div>
  </div>`;
}

// A fan of face-down cards (at most 7 drawn, the plate says the real number)
function fanHTML(n) {
  const shown = Math.min(n, 7);
  return `<div class="fan" aria-hidden="true">${Array.from({ length: shown }, (_, k) => `<i class="fb" style="--i:${k};--n:${shown}"></i>`).join("")}</div>`;
}

// Watching a game: the seat nearest you is shown here, with buttons to take over a disconnected seat.
function spectatorDockHTML(g) {
  const seats = (g.takeable ?? []).map((t) =>
    `<button class="btn small primary" data-act="takeSeat" data-index="${t.index}">Take over ${esc(t.name)}'s seat</button>`).join(" ");
  return `<section class="dock watching" aria-label="Watching">
    <div class="dock-head">
      <span class="me-plate">${seatHTML(g, g.me)}</span>
      <span class="status">${statusText(g)}</span>
      <span class="grow"></span>
      ${seats}
      <button class="btn small ghost" data-act="leave">Stop watching</button>
    </div>
  </section>`;
}

function oppHTML(g, i, canAdd) {
  const melds = g.melds.filter((m) => m.owner === i);
  return `<div class="opp">${seatHTML(g, i, true)}
    ${melds.length ? `<div class="opp-melds">${melds.map((m) => meldHTML(g, m, canAdd)).join("")}</div>` : ""}</div>`;
}

// Where the other players sit around the table, spread out evenly. They are listed clockwise
// starting from your left. One opponent sits across from you; two sit left and right;
// with more, the first is on the left, the last on the right and the rest across the top.
// Small screens put everybody across the top (their boxes wrap instead of overlapping).
const narrowQuery = window.matchMedia("(max-width: 720px)");
narrowQuery.addEventListener?.("change", () => render());
function opponentSlots(g) {
  const n = g.players.length;
  const opps = Array.from({ length: n - 1 }, (_, k) => (g.me + 1 + k) % n);
  if (narrowQuery.matches || opps.length === 1) return { left: null, top: opps, right: null };
  return { left: opps[0], top: opps.slice(1, -1), right: opps[opps.length - 1] };
}

function meldHTML(g, m, canAdd) {
  const rankName = RANK_PLURAL[m.rank] ?? `${m.rank}s`;
  const caption = m.kind === "set"
    ? `Set of ${rankName}`
    : `Run ${m.suit} ${rankLabel(m.low)} to ${rankLabel(m.high)}`;
  const cards = m.cards.map((c) => cardHTML(c)).join("");
  return `
  <div class="meld ${canAdd ? "target" : ""}" data-meld="${m.id}" ${canAdd ? 'data-act="addTo" tabindex="0" role="button"' : ""} aria-label="${esc(caption)}">
    <div class="cap">${esc(caption)}${m.added ? `<sup class="added" title="${m.added} more card${m.added > 1 ? "s were" : " was"} added to this set (they went to the discard pile)">+${m.added}</sup>` : ""}</div>
    <div class="row">${cards}</div>
  </div>`;
}

function statusText(g) {
  const turnName = esc(g.players[g.turn].name);
  if (g.spectator) {
    if (g.takeable?.length) return "You're watching. A player is disconnected: you can take over their seat and keep playing their hand.";
    return "You're watching this game.";
  }
  if (g.players[g.me].left) return "The game continued without you. You can keep watching.";
  if ((g.phase === "draw" || g.phase === "play") && g.turn !== g.me && !g.players[g.turn].connected) {
    return `${turnName} is reconnecting. If they're not back within 2 minutes, their turn plays itself. <button class="btn small ghost" data-act="skip">Skip ${turnName}</button>`;
  }
  const mine = g.turn === g.me;
  const down = g.players[g.me].laidDown;
  if (g.phase === "draw") {
    if (mine) return g.canBuy
      ? "Your turn. Draw from the pile, or buy the discard."
      : "Your turn. Draw a card from the pile.";
    return g.canBuy ? `${turnName} is drawing. You can still buy the discard.` : `${turnName} is drawing.`;
  }
  if (g.phase === "play") {
    if (!mine) return `${turnName} is playing.`;
    if (ui.builder) return "Choose the cards for each group, then lay them down.";
    return down
      ? "Add to melds, lay down new ones, then discard a card."
      : "Lay down a contract, or select a card and discard it.";
  }
  if (g.phase === "dealerDraw") return "Waiting for the first deal.";
  const back = ` <button class="btn small ghost" data-act="showScores">Back to results</button>`;
  if (g.phase === "roundOver") return "Round over." + (ui.peek ? back : "");
  if (g.phase === "gameOver") return "Game over." + (ui.peek ? back : "");
  return "";
}

function builderHTML(g) {
  const me = g.players[g.me];
  const b = ui.builder;
  if (!b.contractId) {
    const pills = me.contractsLeft.map((id) => {
      const c = contractOf(g, id);
      return `<button class="need pick" data-act="pickContract" data-id="${id}" title="${esc(c.desc)}">${esc(c.name)}</button>`;
    }).join("");
    return `<div class="builder">
      <div class="status">Which contract are you laying down?</div>
      <div class="needs">${pills}</div>
      <div class="actions"><button class="btn ghost" data-act="cancelBuilder">Cancel</button></div>
    </div>`;
  }
  const c = contractOf(g, b.contractId);
  const byId = new Map(g.hand.map((card) => [card.id, card]));
  const groups = c.groups.map((rule, i) => {
    const ids = b.groups[i] ?? [];
    const what = rule.kind === "run" ? "run, same suit" : rule.clean ? "different suits, no joker" : "same rank";
    return `<button class="group ${b.active === i ? "active" : ""}" data-act="group" data-index="${i}">
      <span class="g-title"><span>Group ${i + 1}: ${rule.size} cards</span><span>${ids.length}/${rule.size}</span></span>
      <span class="hint">${what}</span>
      <span class="g-cards">${ids.map((id) => cardHTML(byId.get(id))).join("")}</span>
    </button>`;
  }).join("");
  const ready = c.groups.every((rule, i) => (b.groups[i] ?? []).length === rule.size);
  return `<div class="builder">
    <div class="status">${esc(c.name)}: ${esc(c.desc)}</div>
    <div class="builder-groups">${groups}</div>
    <p class="hint">Tap cards in your hand to put them in the highlighted group. Tap again to take one out. A run's cards can be in any order.</p>
    <div class="actions">
      <button class="btn ghost" data-act="cancelBuilder">Cancel</button>
      <button class="btn primary" data-act="submitLay" ${ready ? "" : "disabled"}>Lay down</button>
    </div>
  </div>`;
}

// The same six buttons are always on screen (grayed out when they can't be used right now),
// so the hand below never jumps up and down.
function actionsHTML(g) {
  const mine = g.turn === g.me;
  const me = g.players[g.me];
  const drawing = g.phase === "draw";
  const playing = g.phase === "play" && mine;
  const sel = ui.selected.size;
  // Jokers can't be discarded (unless a hand is all jokers).
  const pickedJoker = sel === 1 && (g.hand ?? []).some((c) => ui.selected.has(c.id) && c.rank === "JOKER") && (g.hand ?? []).some((c) => c.rank !== "JOKER");
  const btn = (act, label, { on, cls = "", title = "" }) =>
    `<button class="btn ${cls}" data-act="${act}" ${on ? "" : "disabled"} ${title ? `title="${esc(title)}"` : ""}>${label}</button>`;
  return [
    btn("draw", "Draw from pile", { on: drawing && mine && !g.drawWait, cls: drawing && mine ? "primary" : "" }),
    btn("buy", "Buy discard · 1 chip", { on: !!g.canBuy && !(mine && g.drawWait), title: mine && drawing ? `You take the discard plus ${g.buyPenalty} cards, and your draw` : `You take the discard plus ${g.buyPenalty} cards from the pile` }),
    btn("openBuilder", "Lay down contract", { on: playing && !me.laidDown && !ui.builder, cls: playing && !me.laidDown ? "primary" : "" }),
    btn("newMeld", `New meld${sel && me.laidDown ? ` (${sel})` : ""}`, { on: playing && me.laidDown && sel >= 3 }),
    btn("undo", "Undo", { on: playing && !!g.canUndo, title: "Take back your last add or new meld (laying down your contract is final)" }),
    btn("discard", "Discard", { on: playing && sel === 1 && !ui.builder && !pickedJoker, title: pickedJoker ? "Jokers can't be discarded" : "", cls: playing && me.laidDown ? "primary" : "" }),
  ].join("");
}

function handHTML(g) {
  const builderIds = new Map();
  if (ui.builder) ui.builder.groups.forEach((grp, gi) => grp.forEach((id) => builderIds.set(id, gi + 1)));
  return sortedHand(g).map((c) => {
    const sel = ui.selected.has(c.id);
    const grp = builderIds.get(c.id);
    const isNew = !ui.seenCards.has(c.id);
    return cardHTML(c, {
      tag: "button",
      cls: `${sel ? "sel" : ""} ${grp ? "dim" : ""} ${isNew ? "new" : ""} ${ui.freshHand.has(c.id) ? "fresh" : ""}`,
      attrs: `type="button" data-act="card" data-card="${c.id}" aria-pressed="${sel || !!grp}" aria-label="${cardName(c)}"`,
      extra: grp ? `<span class="gbadge">${grp}</span>` : "",
    });
  }).join("");
}

function handPoints(g) {
  return g.hand.reduce((sum, c) => {
    if (c.rank === "JOKER") return sum + 50;
    if (c.rank === "A") return sum + 15;
    if (["J", "Q", "K"].includes(c.rank)) return sum + 10;
    return sum + Number(c.rank);
  }, 0);
}

// ---------------------------------------------------------------------------
// The scoreboard
// ---------------------------------------------------------------------------

const wideQuery = window.matchMedia("(min-width: 1100px)");
const isWide = () => wideQuery.matches;
// Open by default on wide screens (docked beside the table), closed by default on phones.
// Once you press the Scores button your choice is remembered.
const boardOpen = () => !!ui.boardOpen;
wideQuery.addEventListener?.("change", () => render());

// n parallel diagonal lines, drawn as a little picture
function slashes(n) {
  const xs = n === 2 ? [9, 16] : [6, 12, 18];
  const lines = xs.map((x) => `<line x1="${x}" y1="23" x2="${x + 8}" y2="5"/>`).join("");
  return `<svg class="slashes" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">${lines}</svg>`;
}

// One box of the scoreboard (one player, one contract)
function cellHTML(cell) {
  if (!cell) return "<td></td>";
  const mark = cell.laid ? '<i class="mark"></i>' : ""; // the dot in the corner = laid down
  let body = "";
  let label = "Laid down";
  if (cell.kind === "out") { body = slashes(2); label = "Went out"; }
  else if (cell.kind === "quake") { body = slashes(3); label = "Went out with a terremoto"; }
  else if (cell.kind === "score") { body = `<span class="n">${cell.score}</span>`; label = `${cell.score} points`; }
  return `<td class="c-${cell.kind}" title="${label}">${mark}${body}</td>`;
}

function boardHTML(g) {
  // Players across the top, one row per contract (1/3, 2/3 ... and "E" for Escalera last), a Total row at the bottom.
  // Hover or long-press a contract label to see its full name.
  const head = g.players.map((p, i) =>
    `<th scope="col" class="who ${i === g.me ? "me" : ""}" title="${esc(p.name)}">${esc(p.name)}</th>`).join("");
  const ordered = g.contracts; // in playing order, so Escalera is the last row
  const rows = ordered.map((c) => `
    <tr>
      <th scope="row" class="rowh" title="${esc(c.name)}: ${esc(c.desc)}">${esc(c.board ?? c.short)}</th>
      ${g.players.map((p, i) => cellHTML(g.sheet?.[i]?.[c.id])).join("")}
    </tr>`).join("");
  const totals = `<tr class="totals"><th scope="row" class="rowh" title="Total points">Total</th>${g.players.map((p) => `<td class="tot">${p.score}</td>`).join("")}</tr>`;
  return `
  <aside class="board" aria-label="Scoreboard">
    <div class="board-head">
      <h2>Scoreboard</h2>
      <button class="btn small ghost" data-act="toggleBoard">Close</button>
    </div>
    <div class="board-scroll">
      <table class="sheet" style="--np:${g.players.length}">
        <thead><tr><th></th>${head}</tr></thead>
        <tbody>${rows}${totals}</tbody>
      </table>
    </div>
    <p class="legend">
      <span><b>E</b> escalera</span>
      <span><i class="mark"></i> laid down</span>
      <span>${slashes(2)} went out</span>
      <span>${slashes(3)} ¡terremoto!</span>
    </p>
  </aside>`;
}

function gameHTML() {
  const g = room.game;
  const n = g.players.length;
  const order = Array.from({ length: n }, (_, i) => (g.me + i) % n);
  const slots = opponentSlots(g);
  const myTurn = g.turn === g.me && g.phase === "play" && !g.spectator;
  const iAmDown = g.players[g.me].laidDown;
  const canAdd = myTurn && iAmDown && !ui.builder && ui.selected.size > 0;

  // Everyone else's melds sit next to their seat; mine sit in the middle of the table, closest to my hand.
  const myMelds = g.melds.filter((m) => m.owner === g.me);
  const lanes = "";
  const mineDock = myMelds.length
    ? `<div class="mine-melds ${canAdd ? "can-add" : ""}"><div class="lane-name">${g.spectator ? `${esc(g.players[g.me].name)}'s melds` : "Your melds"}${canAdd ? " · tap one to add your selected cards" : ""}</div><div class="lane-melds">${myMelds.map((m) => meldHTML(g, m, canAdd)).join("")}</div></div>`
    : "";
  const noMelds = g.melds.length === 0 && (g.phase === "draw" || g.phase === "play");

  const top = g.discardTop;
  const canDraw = g.phase === "draw" && g.turn === g.me && !g.spectator;
  // Both piles are buttons. They glow when you're allowed to take from them right now.
  const piles = `
    <div class="piles">
      <button type="button" class="pile pile-btn ${canDraw ? "can" : ""}" data-act="pileDraw" aria-label="Draw pile${ui.showCounts ? `, ${g.pile} cards` : ""}. Click to draw a card.">
        <span class="card back" aria-hidden="true"></span>
        <span class="label">Draw pile${ui.showCounts ? `<br>${g.pile} cards` : ""}</span>
      </button>
      <button type="button" class="pile pile-btn ${g.canBuy ? "can" : ""}" data-act="pileBuy" aria-label="Discard pile${ui.showCounts ? `, ${g.discardCount} cards` : ""}. Click to buy the top card.">
        ${top ? cardHTML(top, { attrs: `aria-label="Top discard: ${cardName(top)}"` }) : '<span class="pile-empty"></span>'}
        <span class="label">Discard${ui.showCounts ? `<br>${g.discardCount} ${g.discardCount === 1 ? "card" : "cards"}` : ""}</span>
      </button>
    </div>`;

  const feed = g.log.slice(-2).map((line) => `<p>${esc(line)}</p>`).join("");
  const me = g.players[g.me];

  // Scoreboard: docked beside the table on wide screens, a pop-up window on small ones.
  const showBoard = boardOpen();
  const docked = false; // the scoreboard slides in over the table so the table keeps the full width
  const drawerFresh = showBoard && !ui.boardWasOpen;   // slide in only when it opens, not on every redraw
  ui.boardWasOpen = showBoard;
  const boardOverlay = showBoard && !docked
    ? `<div class="modal-back drawer-back" data-act="toggleBoard"><div class="modal drawer ${drawerFresh ? "" : "still"}" role="dialog" aria-modal="true" aria-label="Scoreboard">${boardHTML(g)}</div></div>`
    : "";

  return `
  <div class="game">
    <header class="bar">
      <span class="brand">Telefunken</span>
      ${g.round ? dialHTML(g.round, g.totalRounds) : dialHTML(1, g.totalRounds)}
      <div class="bar-right">
        <button class="btn small ghost namebtn" data-act="settings" title="Change your name, colors and other settings">${esc(g.spectator ? room.spectator?.name ?? "" : me.name)} ▾</button>
        <button class="btn small ghost" data-act="toggleBoard" aria-pressed="${showBoard}">Scores</button>
        <button class="btn small ghost" data-act="log">Log</button>
        <button class="btn small ghost" data-act="rules">Rules</button>
        <span class="roomtag" title="Room code">${esc(room.code)}</span>
        ${g.spectator ? "" : `<button class="btn small ghost" data-act="leaveGame" title="Leave this game">Leave</button>`}
      </div>
    </header>

    <section class="stage ${docked ? "with-board" : ""}" style="--np:${n}" aria-label="Table">
      <div class="table">
        <div class="opp-row top">${slots.top.map((i) => oppHTML(g, i, canAdd)).join("")}</div>
        <div class="opp-col left">${slots.left !== null ? oppHTML(g, slots.left, canAdd) : ""}</div>
        <div class="center">
          <div class="center-top"></div>
          ${piles}
          <div class="center-below">
            <div class="lanes">
              ${lanes}
              ${noMelds ? `<p class="empty-note">Nothing on the table yet. If someone lays down and goes out in the same turn, before anyone else lays down, everyone else's points triple. ¡Terremoto!</p>` : ""}
            </div>
            <div class="feed" aria-live="polite">${feed}</div>
          </div>
        </div>
        <div class="opp-col right">${slots.right !== null ? oppHTML(g, slots.right, canAdd) : ""}</div>
        ${mineDock}
      </div>
      ${docked ? boardHTML(g) : ""}
    </section>

    ${g.spectator ? spectatorDockHTML(g) : `<section class="dock" aria-label="Your hand">
      <div class="dock-head">
        <span class="me-plate">${seatHTML(g, g.me)}</span>
        <span class="status">${statusText(g)}</span>
        <span class="grow"></span>
        <span><strong>${g.hand.length}</strong> cards · <strong>${handPoints(g)}</strong> pts in hand</span>
        <span class="chips" style="--chip:${me.chipColor}" title="${me.chips} chips">${chipsHTML(me.chips)}</span>
        <span class="sortbar" role="group" aria-label="Arrange your hand">
          <button class="btn small ghost ${ui.sortMode === "suit" ? "on" : ""}" data-act="sortBy" data-mode="suit">Suit</button>
          <button class="btn small ghost ${ui.sortMode === "rank" ? "on" : ""}" data-act="sortBy" data-mode="rank">Rank</button>
          <span class="hint">${ui.sortMode === "custom" ? "your order" : "or drag cards"}</span>
        </span>
      </div>
      ${ui.builder ? builderHTML(g) : ""}
      <div class="hand" id="hand">${handHTML(g)}</div>
      <div class="actions">${actionsHTML(g)}</div>
    </section>`}

    ${boardOverlay}
    ${modalHTML(g)}
  </div>`;
}

// ---------------------------------------------------------------------------
// Modals: dealer reveal, round results, final standings, rules, log
// ---------------------------------------------------------------------------

// Windows that can open on any screen (home, waiting room, game)
function overlayHTML() {
  if (ui.modal === "rules") return rulesModal();
  if (ui.modal === "settings" && room) return settingsModal();
  return "";
}

function settingsModal() {
  const current = room.members[room.me]?.name ?? ui.name;
  const value = ui.nameDraft ?? current;
  return `<div class="modal-back" data-act="closeModal"><div class="modal settings" role="dialog" aria-modal="true" aria-label="Your settings">
    <h2>Your settings</h2>
    <div class="field"><label for="newName">Your name (everyone sees the change right away)</label>
      <div class="name-row"><input id="newName" maxlength="16" autocomplete="off" value="${esc(value)}"><button class="btn primary" data-act="saveName">Save</button></div>
    </div>
    ${spectrumHTML("chip", "Your chip color (everyone sees this, so they know whose chips are whose)")}
    ${spectrumHTML("felt", "Table color (only you see this)")}
    ${spectrumHTML("back", "Card back color (only you see this)")}
    <button type="button" class="toggle ${ui.showCounts ? "on" : ""}" data-act="toggleCounts" role="switch" aria-checked="${ui.showCounts}"><i></i><span>Show card counts on the draw and discard piles</span></button>
    <div class="modal-actions"><button class="btn" data-act="closeModal">Done</button></div>
  </div></div>`;
}

function jokerEndModal(g) {
  const m = g.melds.find((x) => x.id === ui.jokerPick.meldId);
  if (!m) { ui.jokerPick = null; return ""; }
  const hint = (rank) => (ui.jokerPick.only ? `<small>joker as ${rankLabel(rank)}</small>` : "");
  return `<div class="modal-back" data-act="closeModal"><div class="modal jokerend" role="dialog" aria-modal="true" aria-label="Where does the joker go?">
    <h2>Where does the joker go?</h2>
    <p class="muted">Run ${esc(m.suit)} ${rankLabel(m.low)} to ${rankLabel(m.high)}</p>
    <div class="jokerchoice">
      <button class="btn primary" data-act="jokerEnd" data-end="low">Low end ${hint(m.low - 1)}</button>
      <button class="btn primary" data-act="jokerEnd" data-end="high">High end ${hint(m.high + 1)}</button>
    </div>
    <div class="modal-actions"><button class="btn ghost" data-act="closeModal">Cancel</button></div>
  </div></div>`;
}

function modalHTML(g) {
  if (ui.jokerPick) return jokerEndModal(g);
  if (ui.modal === "settings") return settingsModal();
  if (ui.modal === "rules") return rulesModal();
  if (ui.modal === "log") return logModal(g);
  if (g.phase === "dealerDraw") return dealerModal(g);
  if (guessResultPending(g)) return guessResultModal(g);
  if (ui.peek) return "";
  if (g.phase === "roundOver") return roundModal(g);
  if (g.phase === "gameOver") return gameOverModal(g);
  return "";
}

function dealerModal(g) {
  const figures = g.dealerDraw.map((d, i) => {
    const last = i === g.dealerDraw.length - 1;
    return `<figure class="${last ? "win" : ""}" style="animation-delay:${i * 0.4}s">
      ${cardHTML(d.card)}<figcaption>${esc(g.players[d.player].name)}</figcaption></figure>`;
  }).join("");
  const dealer = g.players[g.dealer].name;
  const first = g.players[(g.dealer + 1) % g.players.length].name;
  return `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="Choosing the dealer">
    <h2>Who deals first?</h2>
    <p class="muted">Cards were dealt around the table until someone got a diamond.</p>
    <div class="reveal">${figures}</div>
    <p><strong>${esc(dealer)}</strong> deals. <strong>${esc(first)}</strong> plays first.</p>
    ${dealControls(g, 1)}
  </div></div>`;
}

const guessLabel = (r) => (r === "JOKER" ? "Joker" : r);

// The dealer's chip guess: pick a card (2 to Ace or Joker), then deal. Only the dealer sees the button.
function dealControls(g, roundNo) {
  const dealer = esc(g.players[g.dealer].name);
  // Someone is disconnected: the deal waits for them (and after a while anyone can deal without them).
  if (g.waitingFor?.length) {
    const lines = g.waitingFor.map((w) => w.dealWithoutIn > 0
      ? `<li><strong>${esc(w.name)}</strong> is reconnecting…</li>`
      : g.spectator ? `<li><strong>${esc(w.name)}</strong> hasn't come back.</li>`
      : `<li><strong>${esc(w.name)}</strong> hasn't come back. <button class="btn small ghost" data-act="dealWithout" data-index="${w.index}">Deal without ${esc(w.name)}</button></li>`).join("");
    return `<div class="waitbox">
        <p class="muted center-text">Round ${roundNo} will be dealt once everyone is back.</p>
        <ul class="waitlist">${lines}</ul>
        ${g.waitingFor.some((w) => w.dealWithoutIn > 0) ? `<p class="muted small center-text">If they don't come back in a couple of minutes, you can deal without them. They'll be out for the rest of the game.</p>` : ""}
      </div>
      ${g.phase === "roundOver" ? '<div class="modal-actions"><button class="btn ghost" data-act="peek">Look at the table</button></div>' : ""}`;
  }
  if (!g.canDeal) {
    return `<p class="muted center-text">Waiting for <strong>${dealer}</strong> to guess a card and deal round ${roundNo}.</p>
    ${g.phase === "roundOver" ? '<div class="modal-actions"><button class="btn ghost" data-act="peek">Look at the table</button></div>' : ""}`;
  }
  // A rack of face-down cards on felt: your chip slides onto the one you pick.
  const picks = g.guessOptions.map((r) =>
    `<button type="button" class="rackcard ${ui.guessPick === r ? "on" : ""} ${r === "JOKER" ? "jk" : ""}" data-act="pickGuess" data-rank="${r}" aria-pressed="${ui.guessPick === r}" aria-label="${guessLabel(r)}">
      <span class="rk">${r === "JOKER" ? "★<small>Joker</small>" : r}</span>${ui.guessPick === r ? `<i class="rackchip" style="--chip:${g.players[g.me]?.chipColor ?? "#8c1d2f"}"></i>` : ""}
    </button>`).join("");
  return `<div class="guessbox">
      <p class="guessline"><strong>Chip chance</strong> · Put your chip on the card you think will be flipped. Right guess wins an extra chip.</p>
      <div class="rack">${picks}</div>
    </div>
    <div class="modal-actions">
      ${g.phase === "roundOver" ? '<button class="btn ghost" data-act="peek">Look at the table</button>' : ""}
      <button class="btn primary" data-act="next" ${ui.guessPick ? "" : "disabled"}>${ui.guessPick ? `Guess ${guessLabel(ui.guessPick)} and deal round ${roundNo}` : "Pick a card to deal"}</button>
    </div>`;
}

const guessKey = (g) => (g.guess ? `${room.code}-${g.guess.round}-${g.guess.card.id}` : "");
const guessResultPending = (g) => !!g.guess && g.guess.round === g.round && ui.guessSeen !== guessKey(g) && ["draw", "play", "roundOver", "gameOver"].includes(g.phase);

function guessResultModal(g) {
  const r = g.guess;
  const who = esc(g.players[r.player].name);
  // The flip plays once; if the screen redraws while it is running it carries on from where it was.
  const key = guessKey(g);
  if (ui.flipRun?.key !== key) ui.flipRun = { key, t: Date.now() };
  const age = Date.now() - ui.flipRun.t;
  const delay = age < 2600 ? `style="--age:${-age}ms"` : "";
  const done = age >= 2600 ? "done" : "";
  return `<div class="modal-back" data-act="seeGuess"><div class="modal guessres ${r.correct ? "good" : "miss"} ${done}" ${delay} role="dialog" aria-modal="true" aria-label="Chip guess result">
    <h2>The flip</h2>
    <p class="muted"><strong>${who}</strong> put a chip on <strong>${guessLabel(r.guess)}</strong>.</p>
    <div class="flipstage">
      <div class="gchip" style="--chip:${g.players[r.player].chipColor}"><span>${r.guess === "JOKER" ? "★" : esc(r.guess)}</span></div>
      <span class="flip-arrow">→</span>
      <div class="flipcard"><div class="flipinner">
        <div class="ff back"><span>?</span></div>
        <div class="ff front">${cardHTML(r.card)}</div>
      </div></div>
    </div>
    <div class="flipverdict">
      <div class="verdict">${r.correct ? "Extra chip! +1" : "No extra chip"}</div>
      <p class="muted">The flipped card was <strong>${cardName(r.card)}</strong>.</p>
    </div>
    <div class="modal-actions"><button class="btn primary" data-act="seeGuess">Play</button></div>
  </div></div>`;
}

function roundModal(g) {
  const r = g.roundResult;
  const rows = r.rows.filter((row) => !row.left).map((row) => {
    const c = contractOf(g, row.contractId);
    const detail = row.player === r.outPlayer
      ? (r.jokerWin ? "Dealt four jokers" : "Went out")
      : `${row.points} pts left${row.multiplier > 1 ? ` × ${row.multiplier}` : ""}`;
    return `<li class="res-row ${row.player === r.outPlayer ? "out" : ""}">
      <div class="res-head">
        <strong class="grow">${esc(row.name)}${row.player === g.me && !g.spectator ? " (you)" : ""}</strong>
        <span class="res-score">${row.roundScore > 0 ? "+" : ""}${row.roundScore}</span>
        <span class="res-total">${row.total} total</span>
      </div>
      <div class="res-sub">${detail} · ${esc(c.name)}${row.laid ? "" : " (credited)"}</div>
      ${row.hand.length ? `<div class="res-cards">${row.hand.map((card) => cardHTML(card)).join("")}</div>` : ""}
    </li>`;
  }).join("");
  const next = g.round + 1;
  return `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="Round results">
    <h2>Round ${g.round} is over</h2>
    ${r.jokerWin ? `<div class="quake jokerwin">Four jokers!<small>${esc(g.players[r.outPlayer].name)} was dealt four jokers and wins the round. Everyone else scores the points in their hand.</small></div>` : ""}
    ${r.earthquake ? `<div class="quake">¡Terremoto!<small>${esc(g.players[r.outPlayer].name)} laid down and went out in one turn, before anyone else laid down. Everyone else's points are tripled.</small></div>` : ""}
    <ul class="results">${rows}</ul>
    ${dealControls(g, next)}
  </div></div>`;
}

function gameOverModal(g) {
  const rows = g.final.map((row) => {
    const why = (row.chipPenalty ? `${row.score} pts, minus ${row.chipPenalty} for ${row.chips} unused chips` : `${row.score} pts`) + (row.left ? " · left the game" : "");
    return `<li class="stand ${row.rank === 1 ? "first" : ""}">
      <span class="rank">${row.rank}</span>
      <div><strong>${esc(row.name)}${row.player === g.me && !g.spectator ? " (you)" : ""}</strong><div class="why">${esc(why)}</div></div>
      <span class="final">${row.finalScore}</span>
    </li>`;
  }).join("");
  const winners = g.final.filter((r) => r.rank === 1).map((r) => esc(r.name));
  return `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="Final standings">
    <h2>${winners.join(" and ")} win${winners.length > 1 ? "" : "s"}</h2>
    <p class="muted">Lowest score wins.</p>
    <ul class="standings">${rows}</ul>
    <div class="modal-actions">
      <button class="btn ghost" data-act="peek">Look at the table</button>
      <button class="btn ghost" data-act="leave">Leave room</button>
      ${room.isHost ? '<button class="btn primary" data-act="start">Play again</button>' : '<span class="muted">Waiting for the host to start a new game.</span>'}
    </div>
  </div></div>`;
}

function logModal(g) {
  const lines = [...g.log].reverse().map((l) => `<li>${esc(l)}</li>`).join("");
  return `<div class="modal-back" data-act="closeModal"><div class="modal rules" role="dialog" aria-modal="true" aria-label="Game log">
    <h2>What happened</h2><ul>${lines || "<li>Nothing yet.</li>"}</ul>
    <div class="modal-actions"><button class="btn primary" data-act="closeModal">Close</button></div>
  </div></div>`;
}

function rulesModal() {
  return `<div class="modal-back" data-act="closeModal"><div class="modal rules" role="dialog" aria-modal="true" aria-label="Rules">
    <h2>How Telefunken works here</h2>
    <h3>The goal</h3>
    <p>Play 7 rounds. The lowest total score wins. Each round you try to lay down one of the 7 contracts; every player completes each contract exactly once.</p>
    <h3>The contracts</h3>
    <ul>
      <li>One clean trio: 3 of a kind, all different suits, no joker</li>
      <li>Two trios, one four of a kind, two fours, one five, two fives</li>
      <li>Escalera: a run of 7 in one suit (ace is high only, no wrapping)</li>
    </ul>
    <p>Everyone can be going for a different contract in the same round. Jokers are wild, but a contract can use only one joker in total, and they can't be swapped out.</p>
    <h3>A turn</h3>
    <ul>
      <li>Draw a card from the pile.</li>
      <li>Optionally lay down your contract. After that you can add cards to any meld on the table (yours or anyone's; cards added to a set of 3 or more of a kind go into the discard pile, under the top card, while runs keep theirs on the table) and lay down new sets or runs of 3 or more.</li>
      <li>Discard one card. To go out you must discard your last card.</li>
    </ul>
    <h3>Buying the discard</h3>
    <p>Anyone can buy the top discard for 1 chip, until the next player draws. You take the discard plus ${room?.game?.buyPenalty ?? 2} cards from the pile. On your own turn you also get your normal draw, so you take the discard, ${room?.game?.buyPenalty ?? 2} penalty cards and 1 draw card. Out of turn, you don't discard and play continues where it left off. Each player starts with 7 chips. Once you've laid down your contract, you can't buy for the rest of that round. You can click the draw pile or the discard pile to take from it; clicking the discard pile buys straight away, with no confirmation. If the draw pile runs out, the discard pile is shuffled to make a new one.</p>
    <h3>Undo</h3>
    <p>While you're on your turn, <strong>Undo</strong> takes back your last add or new meld, one step at a time. Laying down your contract can't be undone, and once you discard, everything is final.</p>
    <h3>Scoring</h3>
    <p>When someone goes out, everyone adds up the cards left in their hand: ace 15, joker 50, king/queen/jack 10, other cards face value. If you didn't lay down, you're credited with your first unfinished contract.</p>
    <h3>The dealer's chip chance</h3>
    <p>Before each deal, the dealer guesses a card (2 through Ace, or Joker). A card is flipped from the new deck. Guess right and the dealer wins an extra chip. Only the dealer can deal the next round.</p>
    <p><strong>¡Terremoto!</strong> If you lay down and go out in the same turn, before any other player has laid down, everyone else's points are tripled. Laying down on one turn and going out on a later turn is a normal finish.</p>
    <p>At the end, anyone with more than 4 chips left loses 100 points.</p>
    <div class="modal-actions"><button class="btn primary" data-act="closeModal">Got it</button></div>
  </div></div>`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
  // If a screen update arrives while you are dragging a card, wait until you let go.
  if (ui.drag?.active) { ui.rerender = true; return; }
  const app = $("#app");
  const draftBox = $("#newName");
  const hadFocus = !!draftBox && document.activeElement === draftBox;
  if (draftBox) ui.nameDraft = draftBox.value;
  const stageScroll = app.querySelector(".stage")?.scrollTop ?? 0;
  const dockScroll = app.querySelector(".dock")?.scrollTop ?? 0;
  ui.keepScroll = { drawer: app.querySelector(".drawer")?.scrollTop ?? 0, board: app.querySelector(".board-scroll")?.scrollTop ?? 0 };

  const screen = !room ? "home" : !room.game ? "lobby" : "game";
  const html = screen === "home" ? homeHTML() : screen === "lobby" ? lobbyHTML() : gameHTML();
  // Changing screens (home -> waiting room -> game) glides: the title and the table morph into their new shape.
  const prevScreen = ui.screen;
  const reduced = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  // Waiting room <-> game: one real table element reshapes itself (see syncTable); everything else fades.
  const tableMove = !!prevScreen && prevScreen !== screen && prevScreen !== "home" && screen !== "home";
  // Other screen changes (home <-> waiting room ...) glide with the browser's view transition.
  const glide = !!prevScreen && prevScreen !== screen && !tableMove && !reduced && !!document.startViewTransition;
  ui.screen = screen;
  if (glide) {
    app.dataset.glide = "1";
    document.documentElement.dataset.vt = `${prevScreen}-${screen}`;
    const vt = document.startViewTransition(() => { app.innerHTML = html; afterRender(app, stageScroll, dockScroll, hadFocus); syncTable({ snap: true }); });
    vt.finished.finally(() => { delete app.dataset.glide; delete document.documentElement.dataset.vt; });
    return;
  }
  const ghosts = tableMove && prevScreen === "lobby" && !reduced ? ghostLobby(app) : [];
  const brandFrom = tableMove ? app.querySelector(".brand")?.getBoundingClientRect() : null;
  app.innerHTML = html;
  afterRender(app, stageScroll, dockScroll, hadFocus);
  syncTable({ instant: !tableMove });
  if (tableMove && !reduced) enterScreen(app, ghosts, brandFrom);
}

// ---- the one table -------------------------------------------------------
// #tabletop is a single felt table that lives behind the screens. The waiting room's oval and the game's
// rectangle are transparent boxes that only say where it should be; it glides (and changes shape) between them.
function syncTable({ instant = false, snap = false } = {}) {
  const tt = $("#tabletop");
  if (!tt) return;
  const el = document.querySelector("#app .oval") || document.querySelector("#app .stage .table");
  const wasOn = tt.classList.contains("on");
  const quick = snap ? "snap" : "jump";
  if (!el) {
    if (snap) tt.classList.add(quick);
    tt.classList.remove("on");
    if (snap) { void tt.offsetWidth; tt.classList.remove(quick); }
    return;
  }
  const r = el.getBoundingClientRect();
  const jump = instant || snap || !wasOn;
  if (jump) tt.classList.add(snap ? "snap" : "jump");
  tt.dataset.mode = el.classList.contains("oval") ? "lobby" : "game";
  Object.assign(tt.style, { left: `${r.left + window.scrollX}px`, top: `${r.top + window.scrollY}px`, width: `${r.width}px`, height: `${r.height}px` });
  tt.classList.add("on");
  if (jump) { void tt.offsetWidth; tt.classList.remove("jump", "snap"); }
}
window.addEventListener("resize", () => syncTable({ instant: true }));

// The old waiting room stays on screen for a moment, fading away on top of the reshaping table.
function ghostLobby(app) {
  const old = app.querySelector(".lobby");
  if (!old) return [];
  const fg = old.cloneNode(true);
  fg.classList.add("lobby-ghost", "ghost-fg");
  fg.querySelector(".brand")?.style.setProperty("visibility", "hidden");
  const bg = document.createElement("div");
  bg.className = "lobby lobby-ghost ghost-bg";
  document.body.append(bg, fg);
  setTimeout(() => { bg.remove(); fg.remove(); }, 900);
  return [bg, fg];
}

function enterScreen(app, ghosts, brandFrom) {
  const root = app.firstElementChild;
  root?.classList.add("enter");
  app.classList.add("entering");
  setTimeout(() => { root?.classList.remove("enter"); app.classList.remove("entering"); }, 1600);
  const brand = app.querySelector(".brand");
  if (brand && brandFrom) {
    const to = brand.getBoundingClientRect();
    const s = to.width ? brandFrom.width / to.width : 1;
    brand.animate(
      [{ transformOrigin: "0 0", transform: `translate(${brandFrom.left - to.left}px, ${brandFrom.top - to.top}px) scale(${s})` }, { transformOrigin: "0 0", transform: "none" }],
      { duration: 900, easing: "cubic-bezier(0.65, 0, 0.35, 1)" });
  }
}

// Keep the draw/discard piles clear of the floating "Your melds" tray, however tall it grows.
function fitTray() {
  const table = document.querySelector(".stage .table");
  const tray = table?.querySelector(".mine-melds");
  if (!table) return;
  table.style.setProperty("--tray-h", tray ? `${tray.offsetHeight + 24}px` : "0px");
  const center = table.querySelector(".center");
  if (!center || !window.matchMedia("(min-width: 721px)").matches) return;
  center.style.setProperty("--ctop", "0px");
  const rows = getComputedStyle(table).gridTemplateRows.split(" ").map(parseFloat);
  const piles = center.querySelector(".piles");
  if (!piles || !(rows[0] > 0)) return;
  const need = table.getBoundingClientRect().top + rows[0] + 10 - piles.getBoundingClientRect().top;
  // A top opponent's melds are in the way: slide the middle block down, keeping it centered in what's left.
  center.style.setProperty("--cbot", "0px");
  center.classList.remove("tight");
  if (need > 0) {
    center.style.setProperty("--ctop", `${rows[0] + 10}px`);
    center.style.setProperty("--cbot", `${tray.offsetHeight + 8}px`);
    // Not enough room left for the log line too: the Log button still has it.
    const feed = center.querySelector(".feed");
    if (feed && feed.getBoundingClientRect().bottom > tray.getBoundingClientRect().top) center.classList.add("tight");
  }
}
window.addEventListener("resize", () => fitTray());

function afterRender(app, stageScroll, dockScroll, hadFocus) {
  if (room?.game) {
    room.game.hand.forEach((c) => ui.seenCards.add(c.id));
    const stage = app.querySelector(".stage");
    const dock = app.querySelector(".dock");
    if (stage) stage.scrollTop = stageScroll;
    if (dock) dock.scrollTop = dockScroll;
    const keep = ui.keepScroll;
    if (keep) {
      const drawer = app.querySelector(".drawer"), board = app.querySelector(".board-scroll");
      if (drawer) drawer.scrollTop = keep.drawer;
      if (board) board.scrollTop = keep.board;
    }
    layoutHand();
    fitTray();
  }
  if (hadFocus) {
    const box = $("#newName");
    if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
  }
}

// Overlap the hand's cards so they always fit on one row, however many there are.
function layoutHand() {
  const hand = $("#hand");
  if (!hand) return;
  const cards = [...hand.querySelectorAll(".card")];
  hand.classList.remove("scrolls");
  if (cards.length < 2) return;
  const cw = cards[0].getBoundingClientRect().width;
  const avail = hand.clientWidth - 8;
  const gap = 6;
  const natural = cards.length * cw + (cards.length - 1) * gap;
  let step = natural <= avail ? cw + gap : (avail - cw) / (cards.length - 1);
  if (step < 20) { step = 20; hand.classList.add("scrolls"); }
  cards.forEach((card, i) => { card.style.marginLeft = i === 0 ? "0" : `${step - cw}px`; });
}
window.addEventListener("resize", layoutHand);

// ---------------------------------------------------------------------------
// Clicks
// ---------------------------------------------------------------------------

function toggleCard(id) {
  const b = ui.builder;
  if (b && b.contractId) {
    // While building a contract, tapping a card puts it in (or takes it out of) the active group.
    const contract = room.game.contracts.find((c) => c.id === b.contractId);
    const inGroup = b.groups.findIndex((grp) => grp.includes(id));
    if (inGroup === b.active) {
      b.groups[inGroup] = b.groups[inGroup].filter((x) => x !== id);
    } else {
      if (inGroup !== -1) b.groups[inGroup] = b.groups[inGroup].filter((x) => x !== id);
      if (b.groups[b.active].length < contract.groups[b.active].size) {
        b.groups[b.active].push(id);
        // Group full? Jump to the next one that still needs cards.
        if (b.groups[b.active].length === contract.groups[b.active].size) {
          const next = contract.groups.findIndex((rule, i) => b.groups[i].length < rule.size);
          if (next !== -1) b.active = next;
        }
      } else {
        toast(`Group ${b.active + 1} is full. Tap another group or take a card out.`, "error");
      }
    }
  } else if (ui.selected.has(id)) {
    ui.selected.delete(id);
  } else {
    ui.selected.add(id);
  }
  render();
}

const handlers = {
  create() {
    if (!ui.name.trim()) return toast("Enter your name first.", "error");
    store.set("tf_name", ui.name.trim());
    ask("room:create", { name: ui.name, token }, ({ code }) => store.set("tf_room", code));
  },
  join() {
    if (!ui.name.trim()) return toast("Enter your name first.", "error");
    if (ui.code.length !== 4) return toast("Room codes have 4 letters.", "error");
    store.set("tf_name", ui.name.trim());
    ask("room:join", { code: ui.code, name: ui.name, token });
  },
  start() { ask("room:start"); },
  kick(el) { ask("room:kick", { index: Number(el.dataset.index) }); },
  leave() {
    ask("room:leave", {}, () => {
      store.del("tf_room");
      room = null;
      ui.selected.clear();
      ui.builder = null;
      history.replaceState(null, "", location.pathname);
      render();
    });
  },
  // Leaving in the middle of a game: ask once more first, because your turns will play
  // themselves and the table can deal the next round without you.
  leaveGame(el) {
    const g = room.game;
    const midGame = g && g.phase !== "gameOver" && !g.players[g.me]?.left;
    if (midGame && !confirmInline(el, "Leave the game? Click again")) return;
    handlers.leave();
  },
  ready() { ask("room:ready", {}); },
  feltPreset(el) {
    ui.felt = { h: Number(el.dataset.h), l: Number(el.dataset.l) };
    store.set("tf_felt", JSON.stringify(ui.felt));
    applyLook();
    render();
  },
  copy() {
    const url = `${location.origin}/?room=${room.code}`;
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(() => toast("Invite link copied."), () => prompt("Copy this link:", url));
    else prompt("Copy this link:", url);
  },

  draw() { send("draw"); },
  buy() { send("buy"); },
  // Clicking the draw pile = the Draw button
  pileDraw() {
    const g = room.game;
    if (g.phase === "draw" && g.turn === g.me) return send("draw");
    if (g.phase === "draw") return toast(`It's ${g.players[g.turn].name}'s turn to draw.`);
    if (g.phase === "play" && g.turn === g.me) return toast("You've already drawn this turn. Discard a card to finish.");
    toast("You can't draw right now.");
  },
  // Clicking the discard pile = Buy discard (no confirmation: it has to be fast)
  pileBuy() {
    const g = room.game;
    if (g.canBuy) return send("buy"); // one click buys, no questions asked
    const me = g.players[g.me];
    if (g.phase !== "draw") return toast("The discard can only be taken before the next player draws.");
    if (me.laidDown) return toast("You've laid down your contract, so you can't buy for the rest of this round.", "error");
    if (me.chips === 0) return toast("You're out of chips.", "error");
    toast("You can't take that card right now.", "error");
  },
  undo() { send("undo", {}, () => { ui.selected.clear(); }); },
  settings() { ui.modal = "settings"; ui.nameDraft = null; render(); },
  saveName() {
    const name = ($("#newName")?.value ?? "").trim();
    if (!name) return toast("Please type a name.", "error");
    ask("room:rename", { name }, () => { ui.nameDraft = null; ui.modal = null; render(); toast("Changes saved."); });
  },
  resetLook(el) {
    const kind = el.dataset.kind;
    ui[kind] = LOOKS[kind].def;
    store.set("tf_" + kind, "");
    ui.settingsDirty = true;
    if (kind === "chip") ask("room:chipColor", { color: null });
    applyLook();
    render();
  },
  toggleCounts() { ui.settingsDirty = true; ui.showCounts = !ui.showCounts; store.set("tf_counts", ui.showCounts ? "yes" : "no"); render(); },
  pickGuess(el) { ui.guessPick = el.dataset.rank; render(); },
  seeGuess() { ui.guessSeen = guessKey(room.game); render(); },
  next() {
    if (!ui.guessPick) return toast("Pick a card to guess first.", "error");
    send("next", { guess: ui.guessPick }, () => { ui.guessPick = null; });
  },
  skip(el) { if (confirmInline(el, "Skip their turn? Click again")) ask("game:skip"); },
  takeSeat(el) {
    const t = room.game.takeable?.find((x) => x.index === Number(el.dataset.index));
    if (!t || !confirmInline(el, `Play ${t.name}'s hand from here?`)) return;
    ask("room:takeSeat", { index: t.index });
  },
  dealWithout(el) {
    const w = room.game.waitingFor.find((x) => x.index === Number(el.dataset.index));
    if (!w || !confirmInline(el, `Sure? ${w.name} will be out for the rest of the game`)) return;
    ask("game:dealWithout", { index: w.index });
  },
  card(el) {
    const id = Number(el.dataset.card);
    // Clicking a different card makes the yellow "new" highlight go away
    if (!ui.freshHand.has(id)) ui.freshHand.clear();
    toggleCard(id);
  },
  discard() {
    const [id] = [...ui.selected];
    const card = room.game.hand?.find((c) => c.id === id);
    if (card?.rank === "JOKER" && room.game.hand.some((c) => c.rank !== "JOKER")) return toast("Jokers can't be discarded.", "error");
    send("discard", { cardId: id }, () => ui.selected.clear());
  },
  newMeld() {
    send("newMeld", { cardIds: [...ui.selected] }, () => { ui.selected.clear(); });
  },
  addTo(el) {
    if (!ui.selected.size) return;
    const g = room.game;
    const meldId = Number(el.dataset.meld);
    const meld = g.melds.find((m) => m.id === meldId);
    const hasJoker = g.hand.some((c) => ui.selected.has(c.id) && c.rank === "JOKER");
    // A joker going onto a run can be low or high, so ask when both ends are open.
    if (meld?.kind === "run" && hasJoker && !meld.hasJoker && meld.low - 1 >= 2 && meld.high + 1 <= 14) {
      ui.jokerPick = { meldId, only: ui.selected.size === 1 };
      return render();
    }
    send("addCards", { meldId, cardIds: [...ui.selected] }, () => { ui.selected.clear(); });
  },
  jokerEnd(el) {
    const pick = ui.jokerPick;
    if (!pick) return;
    ui.jokerPick = null;
    send("addCards", { meldId: pick.meldId, cardIds: [...ui.selected], jokerEnd: el.dataset.end }, () => { ui.selected.clear(); });
    render();
  },

  openBuilder() {
    ui.selected.clear();
    const mine = room.game.players[room.game.me].contractsLeft;
    // With only one contract left there's nothing to choose.
    ui.builder = mine.length === 1 ? newBuilder(mine[0]) : { contractId: null, groups: [], active: 0 };
    render();
  },
  pickContract(el) { ui.builder = newBuilder(el.dataset.id); render(); },
  group(el) { ui.builder.active = Number(el.dataset.index); render(); },
  cancelBuilder() { ui.builder = null; render(); },
  submitLay() {
    const b = ui.builder;
    send("layDown", { contractId: b.contractId, groups: b.groups }, () => { ui.builder = null; ui.selected.clear(); });
  },

  sortBy(el) {
    ui.sortMode = el.dataset.mode; // "suit" or "rank"
    store.set("tf_sortmode", ui.sortMode);
    render();
  },
  toggleBoard(el, event) {
    if (el.classList.contains("modal-back") && event.target.closest(".modal")) return; // clicks inside the window don't close it
    ui.boardOpen = !ui.boardOpen;
    render();
  },
  rules() { ui.modal = "rules"; render(); },
  log() { ui.modal = "log"; render(); },
  closeModal(el, event) {
    if (event.target.closest(".modal") && el.classList.contains("modal-back")) return; // clicks inside the box don't close it
    ui.jokerPick = null;
    if (ui.modal === "settings" && ui.settingsDirty) toast("Changes saved.");
    ui.settingsDirty = false;
    ui.modal = null;
    ui.nameDraft = null;
    render();
  },
  peek() { ui.peek = true; render(); },
  showScores() { ui.peek = false; render(); },
};

function newBuilder(contractId) {
  const c = room.game.contracts.find((x) => x.id === contractId);
  return { contractId, groups: c.groups.map(() => []), active: 0 };
}

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-act]");
  if (!el) return;
  const handler = handlers[el.dataset.act];
  if (handler) handler(el, event);
});

// Keyboard: let Enter/Space activate glowing melds, Enter submit the home form.
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && ui.jokerPick) { ui.jokerPick = null; render(); return; }
  if (event.key === "Escape" && ui.modal) { ui.modal = null; ui.nameDraft = null; render(); return; }
  if (event.key === "Enter" && event.target.id === "newName") { handlers.saveName(); return; }
  if (event.key === "Escape" && room?.game && boardOpen()) { handlers.toggleBoard(document.body, event); return; }
  if ((event.key === "Enter" || event.key === " ") && event.target.matches?.(".meld.target")) {
    event.preventDefault();
    handlers.addTo(event.target);
  } else if (event.key === "Enter" && event.target.id === "name") {
    (ui.code.length === 4 ? handlers.join : handlers.create)();
  } else if (event.key === "Enter" && event.target.id === "code") {
    handlers.join();
  }
});

// Your chip color is sent to the server (so others see it) when you let go of the slider.
document.addEventListener("change", (event) => {
  if (event.target.dataset?.range === "chip" && ui.chip) { ui.chipSent = chipHex(ui.chip); ask("room:chipColor", { color: ui.chipSent }); }
});

// Remember what's typed on the home screen without re-rendering (which would lose focus).
document.addEventListener("input", (event) => {
  const range = event.target.dataset?.range;
  if (range) {
    // Sliders update the colors live. We do NOT re-render here, which would drop the slider you're dragging.
    const L = LOOKS[range];
    const cur = ui[range] ?? (range === "chip" ? hexHsl(room?.members?.[room.me]?.chipColor ?? "#d64545") : L.def);
    ui[range] = { ...cur, [event.target.dataset.part]: Number(event.target.value) };
    store.set("tf_" + range, JSON.stringify(ui[range]));
    ui.settingsDirty = true;
    const box = event.target.closest(".spectrum");
    for (const el of document.querySelectorAll(`.spectrum[data-kind="${range}"]`)) el.style.setProperty("--h", ui[range].h);
    if (range === "chip") box.querySelector(".chips")?.style.setProperty("--chip", chipHex(ui[range]));
    else applyLook();
    return;
  }
  if (event.target.id === "name") ui.name = event.target.value;
  if (event.target.id === "code") {
    ui.code = event.target.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
    event.target.value = ui.code;
    updateCodeChips(ui.code);
    // Host is the highlighted choice until a code is typed; then Join takes over.
    document.querySelector("[data-act=join]")?.classList.toggle("gold", !!ui.code);
    document.querySelector("[data-act=join]")?.classList.toggle("outline", !ui.code);
    document.querySelector("[data-act=create]")?.classList.toggle("gold", !ui.code);
    document.querySelector("[data-act=create]")?.classList.toggle("outline", !!ui.code);
  }
});

// ---------------------------------------------------------------------------
// Dragging cards around in your hand (works with a mouse and with a finger)
// ---------------------------------------------------------------------------
//
// We use "pointer events" because one set of code covers mouse, touch and pen.
//   pointerdown -> remember which card was pressed
//   pointermove -> once the pointer has moved a few pixels it's a drag, not a click:
//                  the card follows the pointer and the other cards make room
//   pointerup   -> save the new order (and ignore the click the browser sends next)

const DRAG_START_PX = 8;

document.addEventListener("pointerdown", (event) => {
  if (ui.drag || (event.pointerType === "mouse" && event.button !== 0)) return;
  const card = event.target.closest?.("#hand .card");
  if (!card) return;
  const rect = card.getBoundingClientRect();
  ui.drag = {
    el: card,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    grabX: event.clientX - rect.left, // where on the card you grabbed it
    active: false,
  };
});

document.addEventListener("pointermove", (event) => {
  const d = ui.drag;
  if (!d || event.pointerId !== d.pointerId) return;
  if (!d.active) {
    if (Math.hypot(event.clientX - d.startX, event.clientY - d.startY) < DRAG_START_PX) return;
    d.active = true;
    d.el.classList.add("dragging");
    try { d.el.setPointerCapture(event.pointerId); } catch { /* fine without it */ }
  }
  dragTo(d, event);
});

function dragTo(d, event) {
  const hand = $("#hand");
  d.el.style.translate = ""; // measure everything without the drag offset
  const others = [...hand.children].filter((c) => c !== d.el);

  // The card goes after every other card whose middle is left of the dragged card's middle.
  const middle = event.clientX - d.grabX + d.el.getBoundingClientRect().width / 2;
  const index = others.filter((c) => {
    const r = c.getBoundingClientRect();
    return r.left + r.width / 2 < middle;
  }).length;

  if ([...hand.children].indexOf(d.el) !== index) {
    hand.insertBefore(d.el, others[index] ?? null);
    layoutHand(); // re-space the cards for their new positions
  }

  // Finally, draw the card where the pointer is (up and down movement is limited a little).
  const natural = d.el.getBoundingClientRect();
  const dy = Math.max(-60, Math.min(30, event.clientY - d.startY));
  d.el.style.translate = `${event.clientX - d.grabX - natural.left}px ${dy}px`;
}

function endDrag(event) {
  const d = ui.drag;
  if (!d || event.pointerId !== d.pointerId) return;
  ui.drag = null;
  if (!d.active) return; // it was a plain click: the normal click handler deals with it

  d.el.style.translate = "";
  d.el.classList.remove("dragging");
  ui.suppressUntil = performance.now() + 150; // the browser sends a click after pointerup: ignore it
  ui.order = [...$("#hand").children].map((c) => Number(c.dataset.card));
  ui.sortMode = "custom";
  store.set("tf_order", JSON.stringify(ui.order));
  store.set("tf_sortmode", "custom");
  ui.rerender = false;
  render(); // redraw (this also applies any update that arrived while you were dragging)
}
document.addEventListener("pointerup", endDrag);
document.addEventListener("pointercancel", endDrag);

// Capture phase = this runs before the normal click handler above.
document.addEventListener("click", (event) => {
  if (performance.now() < ui.suppressUntil) {
    event.stopImmediatePropagation();
    event.preventDefault();
  }
}, true);

render();
