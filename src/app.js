const express = require('express');
const path = require('path');
const { createCache, UpstreamError } = require('./cricbuzz');
const { normalizeMatchList, normalizeScorecard, normalizeMiniscore, keepIfNotBehind } = require('./normalize');

const LISTS = { live: 'matches/v1/live', recent: 'matches/v1/recent', upcoming: 'matches/v1/upcoming' };

// Per-IP limit on the data routes, in fixed one-minute windows. A browser tab polls at most 3 feeds
// every 30 s (about 6 requests a minute), so the default of 120 leaves room for clicking around and
// for several people sharing one network address.
// shortcut: in-memory and per process, so it needs a single instance (see ecosystem.config.js); use a shared store if you ever scale out.
function rateLimit({ max, windowMs = 60_000, onLimit }) {
  let windowStart = Date.now();
  let hits = new Map();
  return (req, res, next) => {
    if (Date.now() - windowStart >= windowMs) {
      windowStart = Date.now();
      hits = new Map(); // a fresh map each window also keeps memory bounded
    }
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    const resetSeconds = Math.max(1, Math.ceil((windowStart + windowMs - Date.now()) / 1000));
    res.set({ 'RateLimit-Limit': String(max), 'RateLimit-Remaining': String(Math.max(0, max - n)), 'RateLimit-Reset': String(resetSeconds) });
    if (n <= max) return next();
    onLimit(req, n === max + 1); // second argument: first refusal for this address in this window
    res.set('Retry-After', String(resetSeconds));
    res.status(429).json({ error: `Too many requests from your network. Please wait ${resetSeconds} seconds and try again.` });
  };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// fetchJson: (path) => Promise<rawJson>, or null when no API key is configured.
// trustProxy: Express "trust proxy" value. Set it when running behind a reverse proxy (e.g. 1 for one
// hop), or every visitor shares the proxy's address and therefore one rate-limit bucket.
// mount(app): optional hook to add more routes (the auction system) before the /api 404 handler.
function createApp({ fetchJson, ttlSeconds = 60, log = console, rateLimitPerMinute = 120, trustProxy = false, mount } = {}) {
  const app = express();
  const cached = createCache();
  const startedAt = Date.now();
  let rateLimited = 0;
  const knownIds = new Set(); // match ids seen in any list: these are real matches even with an empty scorecard
  const ttl = ttlSeconds * 1000;
  // Recent and upcoming lists change slowly: 30 minutes is plenty and saves quota on every page that shows them.
  const ttlFor = { live: ttl, recent: Math.max(ttl, 1_800_000), upcoming: Math.max(ttl, 1_800_000) };

  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use((req, res, next) => {
    // HTTPS is terminated by the host or a reverse proxy; tell browsers to stay on it.
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000');
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    });
    next();
  });

  // Only the public/ folder is served: source files, .env and node_modules stay private.
  app.use(express.static(path.join(__dirname, '..', 'public'), { dotfiles: 'deny' }));

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', apiKeyConfigured: Boolean(fetchJson), uptimeSeconds: Math.round(process.uptime()) });
  });

  // API usage since the server started. Counts only, but kept to requests from the machine itself.
  app.get('/api/usage', (req, res) => {
    if (!LOOPBACK.has(req.ip)) return res.status(404).json({ error: 'Not found.' });
    const up = fetchJson && fetchJson.stats;
    const hours = (Date.now() - startedAt) / 3_600_000;
    const perHour = up && hours > 0 ? up.calls / hours : 0;
    const settled = hours >= 1 / 6; // a projection from the first minutes after a start is mostly noise
    res.set('Cache-Control', 'no-store');
    res.json({
      since: new Date(startedAt).toISOString(),
      upstream: up ? {
        ...up,
        avgResponseMs: up.calls ? Math.round(up.totalMs / up.calls) : null,
        callsPerHour: settled ? Math.round(perHour) : null,
        projectedPer30Days: settled ? Math.round(perHour * 24 * 30) : null, // at the rate seen since start: compare with your RapidAPI plan
        ...(!settled && { note: 'Projections appear after 10 minutes of uptime.' }),
      } : null,
      cache: cached.stats,
      rateLimitedRequests: rateLimited,
    });
  });

  app.use('/api/matches', rateLimit({ max: rateLimitPerMinute, onLimit: (req, first) => { rateLimited++; if (first) log.warn(`[ratelimit] ${req.ip} went over ${rateLimitPerMinute} requests a minute`); } }));

  const send = (res, result, data) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      updatedAt: new Date(result.at).toISOString(),
      stale: result.stale,
      ...(result.stale && { warning: `Showing the last data we have. ${result.error.message}` }),
      ...data,
    });
  };

  const fail = (res, err) => {
    const status = err.status || 500;
    if (status >= 500) log.error(`[api] ${status} ${err.message}`); // message only: never the axios config
    res.status(status).json({ error: err.status ? err.message : 'Unexpected server error.' });
  };

  app.get('/api/matches/:type', async (req, res) => {
    const endpoint = LISTS[req.params.type];
    if (!endpoint) return res.status(400).json({ error: 'Type must be live, recent or upcoming.' });
    if (!fetchJson) return res.status(503).json({ error: 'RAPIDAPI_KEY is not configured on the server.' });
    try {
      const result = await cached(`list:${req.params.type}`, ttlFor[req.params.type], async () => {
        const matches = normalizeMatchList(await fetchJson(endpoint));
        matches.forEach((m) => knownIds.add(m.id));
        return matches;
      });
      send(res, result, { matches: result.value });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/matches/:id/scorecard', async (req, res) => {
    if (!/^[1-9]\d{0,9}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid match id.' });
    if (!fetchJson) return res.status(503).json({ error: 'RAPIDAPI_KEY is not configured on the server.' });
    try {
      // A finished match's scorecard never changes: keep it 6 hours instead of refetching every minute.
      const result = await cached(`card:${req.params.id}`, (card) => (card.isComplete ? Math.max(ttl, 21_600_000) : ttl), async () => {
        const card = normalizeScorecard(await fetchJson(`mcenter/v1/${req.params.id}/hscard`));
        // Unknown ids come back as 200 with an empty body: no status and no innings. Some real matches
        // (e.g. toss done, no ball bowled) look the same, so only ids never seen in a list are a 404.
        if (!card.status && !card.innings.length && !knownIds.has(Number(req.params.id))) throw new UpstreamError('No match was found with this id.', 404);
        // The scorecard can trail play by several overs and never names the bowler; the commentary
        // feed's miniscore has both. Unfinished matches only (one extra call), and optional: a failure, or a
        // miniscore older than the scorecard, leaves it null.
        card.live = !card.isComplete && card.innings.length
          ? keepIfNotBehind(normalizeMiniscore(await fetchJson(`mcenter/v1/${req.params.id}/comm`).catch(() => null)), card)
          : null;
        return card;
      });
      send(res, result, { scorecard: result.value });
    } catch (err) {
      fail(res, err);
    }
  });

  if (mount) mount(app);

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => fail(res, err));

  return app;
}

module.exports = { createApp, rateLimit };
