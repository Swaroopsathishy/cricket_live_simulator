# Live Cricket

Live cricket scores and full scorecards from the Cricbuzz Cricket API on RapidAPI.

## Setup

1. Install Node.js 20.12 or newer.
2. `npm install`
3. Put your RapidAPI key in `.env` (copy `.env.example` if `.env` is missing):
   `RAPIDAPI_KEY=your-key`. Subscribe to the "Cricbuzz Cricket" API (host `cricbuzz-cricket.p.rapidapi.com`) first.
4. `npm start`, then open http://localhost:3001

`npm test` runs the automated tests (server, normalizer and frontend rendering; no API key, network or browser needed).

For a server that stays up and restarts itself after a crash, use PM2: see [Running in production](#running-in-production-pm2).

## How it works

- `server.js` starts the app. `src/app.js` has the routes, `src/cricbuzz.js` the RapidAPI client and cache, `src/normalize.js` turns raw API data into clean objects.
- `public/` is the website, and the only folder the server exposes. `public/core.js` holds the page's rendering and fetching logic (no DOM access, so `test/frontend.test.js` runs it in Node); `public/app.js` wires it to the page.
- The browser only talks to this server. The API key never leaves the server.
- Website pages: Home and Live use the live feed; Recent and Upcoming their own feeds; the International, Domestic, Leagues and Women pages combine live, upcoming and recent matches of that category.
- If `npm start` says the port is already in use, an older copy of the server is still running (it will not have picked up `.env` changes): stop it (`npm run pm2:stop` if PM2 runs it), or set another `PORT`.

| Route | What it returns |
|---|---|
| `GET /api/matches/live` | Live and today's matches, all categories (cached 20 s) |
| `GET /api/matches/recent` | Recent results (cached 30 min) |
| `GET /api/matches/upcoming` | Upcoming fixtures (cached 30 min) |
| `GET /api/matches/:id/scorecard` | Full scorecard for one match (cached 20 s). For an unfinished match it also carries `live`: the current batters, the bowlers in action and the latest totals, from the commentary feed's miniscore, which is usually fresher than the scorecard (`null` if that feed fails or is behind the scorecard). 400 for a malformed id, 404 for an id the provider does not know |
| `GET /api/health` | Server status and whether a key is configured. Never rate-limited: use it for uptime checks |
| `GET /api/usage` | RapidAPI call counts, cache hits and misses, rate-limit refusals. Answers only requests from the server machine itself (404 for others) |

The `/api/matches/...` routes allow `RATE_LIMIT_PER_MINUTE` requests a minute from one IP address. Above that they answer `429` with a `Retry-After` header and a JSON `error` message that the page shows. One open tab makes about 2 to 6 requests a minute.

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `RAPIDAPI_KEY` | none | Required for scores |
| `PORT` | 3001 | Port to listen on |
| `CACHE_TTL_SECONDS` | 60 | Cache time for live scores and live scorecards (finished scorecards: 6 hours) |
| `UPSTREAM_MAX_PER_MINUTE` | 30 | Hard cap on RapidAPI calls per minute, shared by all visitors |
| `UPSTREAM_MAX_PER_DAY` | none | Daily budget of RapidAPI calls. Set it to your plan's monthly limit / 30 |
| `RATE_LIMIT_PER_MINUTE` | 120 | Requests per minute allowed from one IP to `/api/matches/...` |
| `TRUST_PROXY` | empty | Number of reverse proxies in front of the app (usually `1` on a host). Leave empty only when visitors reach Node directly |
| `AUCTION_DB_PATH` | `data/auction.db` | Auction database file (SQLite). Uploaded images go in `data/uploads/` |

`.env.example` lists them all with notes. After changing `.env`, restart: `npm run pm2:restart`.

## RapidAPI usage and quota

Every visitor shares one server-side cache, so RapidAPI usage depends on **which pages are being watched**, not on how many people watch them. With the defaults (pages refresh every 30 s, cache 20 s):

| Page watched non-stop | RapidAPI calls a minute | Calls in 30 days |
|---|---|---|
| Home or Live | 1 | about 43,000 |
| A category page (live + recent + upcoming) | about 1.1 | about 46,000 |
| One live match's scorecard (scorecard + miniscore) | 2 | about 86,000 |
| A finished match's scorecard | almost 0 (kept 6 hours) | under 200 |

Nobody watching costs nothing. Tabs in the background stop refreshing. `UPSTREAM_MAX_PER_MINUTE` (30) is the hard ceiling: about 1.3 million calls in 30 days at most. Set it from your plan: monthly limit / 43,200 = calls a minute you can afford non-stop. When the cap is hit, visitors see the last cached scores with a warning, not an error.

These figures use the default `CACHE_TTL_SECONDS` of 60. To use less, raise it further, and set `UPSTREAM_MAX_PER_DAY` to your plan's monthly limit / 30: that guarantees the quota lasts the whole month. Once the day's budget is spent, visitors see the last saved scores with a warning until it resets.

**The free BASIC plan allows only 200 requests a month.** That's about 3 hours of one page being watched. On that plan, set `UPSTREAM_MAX_PER_DAY=6`: the quota then lasts the month, but scores only update from RapidAPI about 6 times a day. It's enough for trying the app, not for following matches. For real use, pick a paid plan sized with the table above. When RapidAPI answers 429 (quota or rate limit reached), the server stops calling it until the reset time RapidAPI reports, re-checking at most once an hour. Visitors meanwhile see the last cached scores, or a clear "quota reached" message. `npm run usage` shows these refusals as `blockedByQuota`.

**Watching usage**

- `npm run usage` (on the server) prints the counts since the last start: calls per endpoint, failures by status, average response time, cache hits and misses, rate-limit refusals, and after 10 minutes a 30-day projection.
- Every RapidAPI call is logged as one line: `[upstream] mcenter/v1/151217/hscard 200 241ms`, or `failed (429)` / `failed (ECONNABORTED)` on errors. Headers, and so the key, are never logged. See them with `npm run pm2:logs`.
- The RapidAPI dashboard shows the authoritative monthly total. The counts here reset when the server restarts.

## Running in production (PM2)

PM2 keeps the server running, restarts it after a crash, and keeps its logs. Install it once on the machine: `npm install -g pm2` (it is a tool, not a project dependency).

| Task | Command |
|---|---|
| Start (or reload if already running; never starts a second copy) | `npm run pm2:start` |
| Restart after changing code or `.env` | `npm run pm2:restart` |
| Stop | `npm run pm2:stop` |
| Remove from PM2 | `npm run pm2:delete` |
| Status, restarts, uptime | `npm run pm2:status` (or `pm2 ls`) |
| Logs (live) | `npm run pm2:logs` |
| API usage | `npm run usage` |

`ecosystem.config.js` runs **exactly one** process. The cache, the RapidAPI cap and the per-IP limit live in memory, so more instances would multiply RapidAPI usage. A crashed process is restarted with an increasing delay; after 10 failed starts in a row (for example, the port is taken), PM2 gives up and `pm2 ls` shows `errored`: read the logs. Don't also run `npm start` while PM2 runs the app: the second copy will refuse to start because the port is in use.

**Start at boot.** Linux: `pm2 startup` (run the command it prints), then `pm2 save`. Windows has no `pm2 startup`: use the `pm2-installer` project or a Task Scheduler task that runs `pm2 resurrect` at log-on, after `pm2 save`.

**Logs** are in `~/.pm2/logs/`. Install rotation once so they don't grow forever: `pm2 install pm2-logrotate`.

## Deploying

**Requirements:** Node.js 20.12 or newer; a RapidAPI subscription to "Cricbuzz Cricket" sized as above; HTTPS in front of the app.

**Option A: a Node host (Render, Railway, Fly.io, Heroku-style).** These provide HTTPS and restarts themselves, so PM2 isn't needed there.
1. Push the code (`.env` is in `.gitignore` and must never be committed).
2. Build command `npm ci`, start command `npm start`.
3. In the host's environment-variable settings, set `RAPIDAPI_KEY` and `TRUST_PROXY=1`, plus any other setting you want to change. Let the host set `PORT`.
4. Point the host's health check at `/api/health`.

**Option B: your own Linux server (VPS).**
1. Install Node.js 20+ and PM2. Copy the project, run `npm ci --omit=dev`, and create `.env` from `.env.example`: set `RAPIDAPI_KEY` and `TRUST_PROXY=1`, then `chmod 600 .env`.
2. `npm run pm2:start`, then `pm2 startup` and `pm2 save`.
3. Put a reverse proxy in front for HTTPS: Caddy is simplest. Its whole config is `cricket.example.com { reverse_proxy 127.0.0.1:3001 }`, and it gets and renews the certificate itself. With nginx, use `proxy_pass http://127.0.0.1:3001;` with `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` and `proxy_set_header X-Forwarded-Proto $scheme;`, and Certbot for the certificate.
4. Keep port 3001 closed to the internet (firewall); only 80 and 443 should be open.

**Why `TRUST_PROXY` matters.** Behind a proxy, Node sees every visitor as the proxy's address. With `TRUST_PROXY` empty, all visitors share one rate-limit bucket, `/api/usage` treats them all as local, and HTTPS isn't detected (no HSTS header). With `TRUST_PROXY=1` the app reads the visitor's real address from the proxy's `X-Forwarded-For` header. Don't set it when there is no proxy: visitors could then fake their address.

**Checks after deploying**
- `https://your-domain/api/health` shows `"apiKeyConfigured": true`.
- `/.env`, `/server.js`, `/package.json` and `/api/usage` all answer 404 from outside.
- Responses carry `Strict-Transport-Security` (HTTPS is detected).
- `npm run usage` on the server after a day; compare the projection with your plan.

## Maintenance

- **Updates:** `npm audit` regularly, and `npm update` then `npm test` before `npm run pm2:restart`.
- **Rotate the RapidAPI key** in the RapidAPI dashboard if it may have leaked; put the new one in `.env` (or the host's settings) and restart.
- **If scores stop:** `npm run pm2:logs` shows the reason. `failed (401/403)` means a bad key or subscription; `failed (429)` means your plan's quota or rate limit was reached; timeouts mean the provider is slow (cached scores keep showing meanwhile).
- The provider sometimes changes its data format. `src/normalize.js` reads both known scorecard formats; if fields go missing, compare a raw response with it.

## Cricket auction (`/auction.html`)

A real-time player auction for clubs, colleges, academies and local tournaments, served by the same server. The Live Cricket pages and `/api/matches` routes are unchanged. There's an "Auction" link in the Live Cricket menu.

**Roles** (fixed when the account is created; one account per role):
- **Organizer:** creates tournaments (teams, budgets, increments, squad, overseas and category limits, countdown, visibility). Also imports players, approves or rejects owners and viewers, runs the auction (start, next or chosen player, pause or resume, sell now, mark unsold, withdraw, reverse a sale, re-auction unsold, end), and exports results as CSV. It sees the audit log.
- **Team owner:** registers with a tournament's 8-character join code and a team name. Once approved and given a team, they bid for that team only.
- **Viewer:** joins with the code (auto-approved if the organizer allows it) and watches read-only.
- **Presentation screen** (`#/t/<id>/present`, button on every tournament page): a full-screen view for a projector, with the large player card, current bid, leader, countdown, SOLD/UNSOLD animation and team budgets.

**Players:** CSV, Excel `.xlsx` or JSON (download the CSV template from the Players tab). Uploads are previewed and validated before anything is saved: required fields, roles (Batsman, Bowler, All-rounder, Wicketkeeper), amounts like `20 lakh` or `1.5 crore`, and duplicate IDs. Rows can be edited or removed in the preview. Alternatively, load the **international demonstration players**. These are 14 real players whose details were fetched from the Cricbuzz API by `node scripts/build-demo-players.js`. The script can be resumed: 10 more names on its list (Buttler, Williamson, Rashid Khan and others) were not fetched because the RapidAPI quota ran out, and rerunning it adds them. They come without photos, and their base price and category come from the tournament's settings. The two sources are never mixed in one tournament. Once the auction starts, the list is frozen. While paused, the organizer can edit or remove waiting or unsold players, and each change needs a reason that is written to the audit log.

**How bidding works:** the server owns the auction. Every bid is checked inside one database transaction. The checks are: the auction is live, the player is on the block, the bid meets the next minimum bid and the maximum increment, and the team isn't already the leader. They also cover the remaining budget minus the money still needed to fill the minimum squad at base prices, and the squad, overseas and category limits. Two bids for the same amount: the first one wins and the second is told the price has moved. Each accepted bid resets the countdown. When it ends, the server sells to the leader or marks the player unsold, and a restart resumes or settles lots whose time ran out.

**Architecture:** `src/auction/`:
- `db.js`: SQLite schema and transactions.
- `auth.js`: scrypt password hashes and sessions.
- `players.js`: CSV/XLSX/JSON parsing and validation.
- `engine.js`: bids, timers, sold/unsold.
- `service.js`: tournaments, teams, registrations and role-filtered views.
- `routes.js`: REST API under `/api/auction`.
- `socket.js`: Socket.IO, one room per tournament and audience.

The front end is `public/auction.html|css|js`. Each tournament is separate in the database (every query is scoped by tournament) and in Socket.IO (rooms `t:<id>:organizer`, `t:<id>:viewer`, one per owner). Nothing is shared between tournaments in memory except the map of their timers.

**Security:**
- Accounts: passwords are hashed with scrypt. Logins give the same answer for an unknown email and a wrong password, and are limited to 10 per minute per IP. Sessions use a random token in an HttpOnly, SameSite=Strict cookie, and only its hash is stored.
- Requests: writes must be JSON and come from this site's origin, and socket connections are checked the same way. The server reads the role, team, tournament and budget from its own records, never from the browser.
- Uploads: images must be real PNG, JPEG or WebP (checked by content) and at most 2 MB. They are served only to logged-in users. Spreadsheets are limited to 5 MB and 2000 rows, the zip size is capped, and exported CSVs are protected against formula injection.
- Audit: every important action is written to the audit log with who did it and when.

**Running it:**
- Needs Node 22.13 or later for the built-in `node:sqlite` module. Node prints a one-line "SQLite is an experimental feature" warning at startup. It's harmless.
- The database is `data/auction.db` (WAL mode), and uploaded images are in `data/uploads/`.
- **Backup:** `npm run backup` works while the app is running. It writes a consistent copy of the database and the images to `backups/auction-<date-time>/` and checks the copy's integrity. Run it before and after every auction, and keep copies off this machine. Don't copy `auction.db` by hand while the app runs: the latest changes may still be in `auction.db-wal`.
- **Restore:**
  1. `npm run pm2:stop`.
  2. Move the current `data/` folder aside, for example rename it to `data-old`.
  3. Create a new `data/` folder. Copy the backup's `auction.db` and `uploads/` folder into it, but not any `-wal`/`-shm` files.
  4. `npm run pm2:start`.

  An auction that was live resumes. A countdown that expired while the app was down is settled at start-up.
- Run **one** instance, which is the PM2 setup above: timers and Socket.IO rooms live in that process.

**Scaling limit:** one process with SQLite comfortably handles many tournaments with hundreds of viewers each. Running several instances behind a load balancer would need PostgreSQL (row locks for bids), a Socket.IO Redis adapter, and timers moved to a job queue or a leader process. Those changes aren't needed for club-scale auctions.
