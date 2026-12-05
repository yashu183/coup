# Coup Online

Real-time multiplayer Coup for 2–6 players. The Node server is authoritative:
it holds the deck and every hidden card, and each client receives only its own
view, so nobody can peek at opponents' cards via dev tools.

## Run locally

```bash
npm install
npm start            # http://localhost:3000
npm test             # rules engine tests (incl. 300 random full games)
```

Open it on your phone on the same Wi-Fi via `http://<your-PC-IP>:3000`.

## Self-host

**Docker (recommended)**

```bash
docker compose up -d --build     # serves on :7070
COUP_PORT=9090 docker compose up -d --build   # or pick another host port
```

Runs fine on a Raspberry Pi 4/5 too (`node:22-alpine` is multi-arch).

**Bare Node (systemd/pm2):** `npm ci --omit=dev && PORT=3000 npx tsx src/server.ts`

**Reverse proxy:** Socket.IO needs WebSocket upgrades. Caddy does it automatically:

```
coup.example.com {
    reverse_proxy localhost:7070
}
```

nginx: add `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`

Behind CGNAT / no port forwarding? A Cloudflare Tunnel or Tailscale Funnel
pointing at port 7070 works without opening router ports.

| Env var | Default | Meaning |
|---|---|---|
| `COUP_PORT` | 7070 | Docker only: the port you open in the browser (`http://<host>:7070`) |
| `PORT` | 3000 | Port the server listens on inside the container, or directly when run without Docker |
| `LOBBY_GRACE_MS` | 45000 | How long a dropped player keeps their lobby seat (and host role) |

Game timers (reaction window, turn limit, card-choice limit) are per-room settings the host picks in the lobby.

State is in memory, so restarting the server ends running games. Run a single
instance; there's no shared store for horizontal scaling.

## How to play

Host taps **Create room** and shares the 4-letter code or invite link.
Friends join, host taps **Start**. Seat order is random. Refreshing or
briefly losing signal reconnects you to your seat (a token in localStorage).

## Rules implemented

- All 7 actions, 5 characters, 10+ coins forces a Coup, 2-player start with 1 coin (toggle).
- Host-only settings (everyone else sees them read-only), in the lobby and mid-game via the ⚙️ button, where changes apply right away: copies per character (3–9, mid-game changes add/remove deck cards), the 2-player coin rule, and time limits for reactions, turns and card choices (a timeout auto-allows, takes Income, or keeps/loses the default card).
- Original card art, live event ticker, log as sidebar (desktop) or drawer (phone).
- Animated play: the server sends a public event stream (action, challenge, proof, bluff, card lost, coins, draws, strikes, eliminations, win) and each client plays it as a sequence before showing the new state: dealing, flying coins and daggers, CHALLENGE/BLUFF/BLOCK stamps, and a center-stage reveal where everyone watches the loser's cards shuffle until the chosen one flips. Synthesized sound effects with a mute toggle. Server timers add the animation time so it never eats into anyone's decision time.
- Gamified table: pick an avatar, the room code shows as letter tiles, players sit in seats (crown for the host, 🏆 wins tally for the room, empty Invite chairs), quick emoji reactions float up from your seat (rate-limited on the server), the table centre has a deck pile and treasury, and a countdown ring drains around whoever the game is waiting on. Game over reveals every hand, shows a podium and awards (Master Bluffer, Lie Detector, Tycoon, Executioner, Honest Soul, Caught Red-Handed).
- Challenges: liar loses a card; an honest claimant shuffles the revealed card back and draws a new one.
- Blocks: Duke vs Foreign Aid (anyone); Contessa vs Assassinate, Captain/Ambassador vs Steal (target only). Blocks can be challenged.
- If the target challenges an Assassin or Captain and loses, they still get to block afterwards, so the "double loss" case works.
- Assassination coins stay spent even when the action is blocked or fails.
- Exchange: the actor sees their cards plus 2 drawn and keeps as many as they have influence.

## Layout

```
src/engine.ts   pure rules engine (state machine, per-player views)
src/rooms.ts    rooms, reconnect tokens, response timers
src/server.ts   Express + Socket.IO
public/         mobile-first vanilla JS client
test/           vitest suite
```

## Known limits / next ideas

- If a player goes offline on their *own* turn, the game waits for them (only
  challenge/block windows auto-resolve). An idea: a turn timer that auto-plays Income.
- No spectators, text chat, or bots yet. The engine is pure, so adding bots is mostly a new `src/bot.ts`.
- Reformation/Inquisitor expansions not included.
