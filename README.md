# Telefunken

A multiplayer Telefunken card game that runs in the browser. One person starts a game, shares a 4-letter code, and friends join from their own phones or laptops.

This README is written to teach: how to run it, how it's put together, and how a single click travels through the whole system.

## Run it

You need [Node.js](https://nodejs.org) (version 18 or newer).

```bash
npm install     # downloads the two libraries we use (express, socket.io)
npm start       # starts the server
```

Open http://localhost:3000. To try a multiplayer game by yourself, open the page in a normal window and in a private/incognito window (each browser is one player), plus a third in another browser.

```bash
npm test        # runs the automated tests of the rules and the server
```

### Playing with real friends

- **Same Wi-Fi:** find your computer's local address (for example `192.168.1.20`), then friends open `http://192.168.1.20:3000`.
- **Over the internet (recommended):** deploy it. On [Render](https://render.com), for example: push this folder to GitHub, create a *Web Service* from the repo, set the build command to `npm install` and the start command to `npm start`. You get a public `https://...` link to share. Free plans put the server to sleep when idle, so the first visit can take a minute.
- **Quick test from your own computer:** a tunnel such as `cloudflared tunnel --url http://localhost:3000` gives you a temporary public link.

Games live in the server's memory. If the server restarts, games in progress are lost.

## How it's built

Three layers, from the inside out:

```
game/        THE RULES. Plain JavaScript functions. No network, no browser.
server.js    THE REFEREE. Keeps rooms, receives requests, asks the rules if they're legal.
public/      THE SCREEN. HTML + CSS + JavaScript running in each player's browser.
```

### game/ (the rules)

| File | What it does |
|---|---|
| `cards.js` | Builds the deck (every card gets a unique `id`), shuffles, and scores cards. |
| `melds.js` | Is this group a legal set or run? Can this card be added to it? Handles jokers, ace-high-only, no wrap-around. |
| `contracts.js` | The 7 contracts as **data**, plus one function that checks any of them. |
| `engine.js` | The whole game: dealing, turns, buying the discard, laying down, scoring, the earthquake, chips. |

The engine works on one **state** object and exposes functions like `drawFromPile(state, player)`. Each returns `{ ok: true }` or `{ error: "why not" }`. Because it knows nothing about networks, it is easy to test, which is why most of the tests live here.

### server.js (the referee)

The server never trusts the browser. A browser only **asks** ("I'd like to discard card 42"); the server checks with the engine and, if legal, sends everyone their updated view.

Each player gets their **own view** of the game (`viewFor` in `engine.js`): your hand in full, but only card *counts* for everyone else. Nobody's cards are ever sent to the wrong browser, so nobody can cheat by opening developer tools.

### public/ (the screen)

`client.js` follows one rule: **the screen is a function of the state.** The server sends a state; `render()` rebuilds the HTML from it. The browser never changes the game itself; it waits for the server's reply. This is the same idea behind frameworks like React.

## How one click travels

You tap a card and press **Discard**:

1. `client.js` handles the click (one listener on the whole page, reading `data-act="discard"`) and sends `game:action { type: "discard", cardId: 42 }` over the WebSocket.
2. `server.js` receives it, works out which seat you are from your saved player token, and calls `discard(state, seat, 42)` in the engine.
3. The engine checks: your turn? you drew already? you really hold card 42? If anything fails it returns `{ error }` and the server sends that error back; your screen shows it as a message.
4. If it passes, the engine moves the card and passes the turn.
5. The server sends **each** player their personal view. Every browser calls `render()` and the table updates for all of them within a fraction of a second.

## The interesting problem: buying out of turn

In most card games only the current player can act. In Telefunken anyone can buy the discard. That's a **race condition**: two players might click at the same moment.

The server solves it by processing messages one at a time. The first request that arrives wins; the second finds the discard already taken and gets an error. (There used to be a few-second wait after each discard to give people time to react; it was removed, so the next player can draw right away.)

## Rules I had to decide

Your description left some things open. These are the choices I made, all easy to change:

| Question | What I did | Where to change it |
|---|---|---|
| Cards taken when buying the discard | The discard plus **2** from the pile, 1 chip. On your own turn you also keep your normal draw (`ON_TURN_BUY_DRAW_CARDS`), so 4 cards in all | `BUY_PENALTY_CARDS` in `engine.js` |
| Who wins a buying race | First request to arrive, not seating order | `buyDiscard` in `engine.js` |
| Buying after laying down | Not allowed for the rest of that round | `buyDiscard` in `engine.js` |
| When the discard can be bought | Until the current player draws. Not by whoever just discarded it. Only the top card, once per discard | `buyDiscard` |
| What counts as an earthquake | You lay down **and** go out **in the same turn**, when **no other player has laid down** | `finishRound` |
| Which contract a round counts for | The one you lay down. If you never lay down, your first unfinished one is credited | `finishRound` |
| Contract sizes | Exactly 3, 4, 5 or 7 cards when laying down; extra cards are added afterwards | `contracts.js` |
| Adding a joker to a set that has one | Not allowed. A contract may use only one joker in total (`contracts.js`) | `melds.js` |
| Leaving yourself with no cards | You must keep one card so you can discard to go out | `engine.js` |
| Player count and decks | 3 to 6 players. 3 to 4 use 2 decks, 5 to 6 use 3 | `deckCount` in `cards.js`, `MAX_PLAYERS` |
| Chip penalty | More than 4 chips left at the end: minus 100 | `CHIP_PENALTY_*` |

The dealer's bonus chip: before each deal the dealer guesses a card (2 to Ace or Joker). The bottom card of the new deck is flipped; a correct guess wins 1 chip (`DEALER_GUESS_CHIPS`). Only the dealer can deal the next round (anyone can if the dealer is offline).

If a friend's phone drops offline during their turn, anyone can press **Skip** to draw and discard for them so the game never gets stuck. When they reconnect they get their seat and hand back automatically.

## The scoreboard and your hand

- **Scoreboard** (the *Scores* button): player names across the top, one row per contract (1/3, 2/3, 1/4, 2/4, 1/5, 2/5, and E for Escalera at the bottom) and a Total row. A small dot in a box's corner means that player laid that contract down. When the round ends the points they took are written in. `//` means they went out (0 points) and `///` means they went out with a terremoto. Players who never laid down get their points written in their first unfinished contract, without a dot. On wide screens it sits beside the table; on a phone it opens as a window. The engine keeps this in `state.sheet` (`game/engine.js`), and `boardHTML` in `public/client.js` draws it.
- **Your hand:** drag cards left and right to arrange them however you like, or press *Suit* or *Rank* to sort. Your order is remembered in your browser. The drag code is the last section of `public/client.js`.
- **Piles:** click the draw pile to draw, or the discard pile to buy it (it buys at once, with no confirmation). They glow when you're allowed.
- **Adding to melds:** cards added to a set (3 or more of a kind) go into the discard pile under the top card, and the set shows "+N added". Cards added to a run stay on the table (`addCards` in `engine.js`).
- **Highlights:** cards you picked up (drew or bought) glow yellow with a NEW tag in your hand until your turn ends (`freshHand` in `public/client.js`).
- **Undo:** on your turn, *Undo* takes back your last add or new meld, one step at a time (`undo` in `engine.js`). Laying down your contract can't be undone, and discarding makes everything final.
- **Name and color:** your name in the top bar opens a window to rename yourself mid-game (`renamePlayer` in `engine.js`, `room:rename` in `server.js`) and pick a color theme. The theme is only for you and is remembered in your browser.
- **Look:** a walnut frame, a felt table with the other players seated around it (fans of face-down cards), a paper scoresheet, gold lettering. Colors and fonts are CSS variables at the top of `public/style.css`, and the whole "casino skin" is the last big section of that file. The six felt colors are the `:root[data-theme="..."]` blocks near the top. The wood, felt and paper textures are generated in CSS (`--wood-tex`, `--felt-tex`, `--paper-tex`), so you can swap them for real photos with `url(...)`. Fonts (Rye for titles, Poiret One and Josefin Sans in-game) load from Google Fonts in `public/index.html`. Seating is decided by `opponentSlots` in `public/client.js`.

## Where to go next (good exercises)

1. **Change a rule.** Set `BUY_PENALTY_CARDS` to 1 and run `npm test`. Which tests fail, and why?
2. **Add a rule test first.** Write a test in `test/engine.test.js` for something you'd like (for example, a rule about the last card), watch it fail, then make it pass.
3. **Persist games.** Save `rooms` to a file or a database so a server restart doesn't end games.
4. **Sound and animation.** Add a sound when you buy a discard, or animate the card flying to the pile.
5. **Chat.** Add a `chat` message to `server.js` and a small box in `client.js`.
6. **Bots.** Write a function that picks a move for an empty seat (`autoTurn` in `engine.js` is a start).

## Project map

```
telefunken/
├── server.js            web server + rooms + WebSocket messages
├── game/                the rules (no network)
├── public/              index.html, style.css, client.js
├── test/                automated tests (npm test)
└── package.json
```

## Settings (the name button, top right)

- **Colors are sliders** (a rainbow for the color, one for light/dark): table felt, card backs and your chips. Felt and card backs are only for you and are remembered in your browser. Your **chip color** is sent to the server (`room:chipColor`, `setChipColor` in `engine.js`) so everyone sees whose chips are whose; each seat starts with its own color (`DEFAULT_CHIP_COLORS`). The home and waiting-room backgrounds follow your felt color.
- **Card counts** on the draw and discard piles can be switched off.
- **The "Telefunken" lettering:** put `Casino3DLines-Italic.ttf` in `public/fonts/` and it is used automatically (see the note in that folder). Until then plain gold block letters (Alfa Slab One, `.wordmark` in `style.css`) are used. The room code never uses it.

- **Layout:** the six action buttons are always visible (grayed out when unusable). Opponents sit around the table with their melds in small tiles under their names (a blue badge shows their card count); yours are in the middle. The scoreboard slides in over the table from the Scores button, so the table keeps the full width. The color settings show a sample of what you're choosing. A terremoto shakes everyone's screen.

- **Home page:** velvet background with casino-chip code entry (letters you type fill the chips), a name field, Join table and Host a new table. The *Colors* link under it holds the home page color and table color sliders.

- **Waiting room:** an oval table with a seat per player (chip-colored avatar, name, Ready badge), invite code chips, felt color presets, house rules, a Ready toggle (`room:ready` in `server.js`) and a host-only *Deal the cards* button. Ready is just a signal; the host can deal with 3+ players.
- **Screen glides:** home to waiting room to game uses the browser's View Transitions: the title and the table morph into their new places (`render()` in `client.js`; names set in `style.css`). Browsers without it just swap screens.
- **Home title:** the same lettering as the game (your Casino3D font if installed), bigger. The home and waiting room backgrounds are green by default; *Colors* on the home page has Home page color and Table color.
- **Ready flip:** when a player ticks Ready, only their chip does a coin flip (`.avatar.flip` in `style.css`, tracked in `ui.flips`).

## Latest visual touches
- Waiting room: players who aren't ready have their chip lying down; "I'm ready" flips it upright (coin flip), un-readying drops it back down.
- Waiting room → game: the round table stretches into the rectangular table and fades with the rest of the screen.
- Home title uses the game's hatched block lettering (Casino3D font if installed, otherwise a hatched fallback); default background is felt green.
- Opponent hand size is shown as a fanned card icon with just the number.
- The felt table is now one element (`#tabletop` in `public/index.html`, styled at the end of `style.css`, moved by `syncTable()` in `client.js`). The waiting-room oval and the game table are invisible boxes that tell it where to go, so it reshapes itself between them.
- New chips at the waiting-room table start upright and fall slowly (`chipdrop`); card-count icon is dark red with gold edging.
- Home screen: "Host a new table" is the highlighted button until a code is typed, then "Join table" takes over.
- The host can't deal the first round until every player has clicked "I'm ready" (checked on the server in `room:start`, and the Deal button stays greyed out with a note saying how many are still waiting).
- Dealer's chip guess: a rack of face-down cards on felt where your chip slides onto your pick (`.rack` in `style.css`, `dealControls` in `client.js`). The result popup, "The flip" (`guessResultModal`), shows your chip, turns the real card over, then says whether you won an extra chip.
- Decks: 3 to 4 players use 2 decks, 5 to 6 use 3 (`deckCount` in `game/cards.js`).
- Four jokers dealt in your starting hand win the round at once (`RULES.JOKER_WIN_COUNT`, checked in `startRound`). Everyone else scores their hand normally, not tripled. (Two players can't both get four jokers: at most 6 jokers are in play.)
- One-second draw delay at the start of every turn (`DRAW_DELAY_MS` in `server.js`): the player whose turn it is can't draw, or buy on their own turn, until it passes, so others can buy the discard first.
- Small screens: your melds tray and the piles/log now have their own rows so they can't cover each other.

## Watching and taking over a seat (v2.4)

- Anyone who joins with the room code after the game has started becomes a **spectator**: they see the table, melds, scores and log, but nobody's hand.
- If a player disconnects **during a round**, spectators see a **Take over <name>'s seat** button. The new player continues that exact hand, score and chips straight away, so no turns are skipped.
- If the original player comes back after that, they watch as a spectator.
- Limits (top of `server.js`): `MAX_ROOMS` = 10 tables at once, `MAX_SPECTATORS` = 8 people watching one table.

## Putting it online (Render)

The site runs on [Render](https://render.com) straight from a GitHub repository.

1. **Put the code on GitHub.** In GitHub Desktop: *File → Add Local Repository*, pick this folder, create the repository, then *Publish repository*. The `.gitignore` file keeps `node_modules` out.
2. **Create the web service.** On Render: *New → Web Service*, connect GitHub, choose the repository, then fill in:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free**
3. **Share the link** Render gives you (something like `https://telefunken.onrender.com`).

Good to know:
- On the free plan the site goes to sleep after 15 minutes with nobody on it. The first person to open it waits about a minute while it wakes up. A game in progress keeps it awake.
- Games are kept in memory, so a restart or redeploy ends any game in progress. Publish updates when nobody is playing.
- Every time you push a change to GitHub, Render rebuilds and redeploys automatically.
- The server reads the port from Render (`process.env.PORT`), so there's nothing to configure. `/health` is a quick check that the server is up.

## When someone disconnects (v2.4)

- **Same round:** if you drop and come back before the round ends, you carry on as if nothing happened (refreshing the page does the same).
- **Your turns play themselves while you're gone:** if you're not back within 2 minutes, you draw a card and discard your highest one. It never lays down, buys or spends chips. The other players can press **Skip** to play your turn sooner.
- **The next deal waits for you.** Between rounds, the dealer can't deal while anyone is disconnected. Come back in time and you join the next round normally.
- **Deal without:** after 2 minutes, anyone at the table can press "Deal without <name>". That player is out for the rest of the game and finishes last, but can rejoin to watch.
- **Empty rooms** are deleted after 30 minutes with nobody connected.

The waits are constants at the top of `server.js` (`AUTO_PLAY_MS`, `DEAL_WITHOUT_MS`, `EMPTY_ROOM_MS`). The tests for these rules are in `test/disconnect.test.js`.

## Latest changes
- Jokers can't be discarded (unless your hand is all jokers).
- A joker flipped at any point is buried in the deck; a joker as the first discard is shuffled back in and the next card is turned.
- Adding a joker to an escalera asks whether it goes high or low (only when both ends are open).
- Scoreboard lists escalera first (rows and legend) and no longer re-slides or loses scroll when the board updates.
- Meld labels no longer show "added" or "joker as …".
- The draw/discard piles are centered on the table at every player count; on short screens with a top opponent the log line hides (use Log).
