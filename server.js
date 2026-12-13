try {
  process.loadEnvFile(); // reads .env when present
} catch {
  // no .env file: rely on real environment variables
}

const path = require('path');
const { createApp, rateLimit } = require('./src/app');
const { createClient } = require('./src/cricbuzz');
const { createAuction } = require('./src/auction');

const key = (process.env.RAPIDAPI_KEY || '').trim();
const PORT = Number(process.env.PORT) || 3001;

// TRUST_PROXY: empty = not behind a proxy; a number = how many proxies sit in front (usually 1);
// anything else is passed to Express as is (e.g. "loopback"). Never "true": clients could fake their address.
const tp = (process.env.TRUST_PROXY || '').trim();
const trustProxy = !tp || tp === 'false' ? false : /^\d+$/.test(tp) ? Number(tp) : tp;

// The auction system keeps its own SQLite database (and uploaded images next to it).
const auction = createAuction({
  dbFile: process.env.AUCTION_DB_PATH || path.join(__dirname, 'data', 'auction.db'),
  rateLimit,
});

const app = createApp({
  fetchJson: key ? createClient({ key, maxPerMinute: Number(process.env.UPSTREAM_MAX_PER_MINUTE) || 30, maxPerDay: Number(process.env.UPSTREAM_MAX_PER_DAY) || 0 }) : null,
  ttlSeconds: Number(process.env.CACHE_TTL_SECONDS) || 60,
  rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE) || 120,
  trustProxy,
  mount: (a) => a.use('/api/auction', auction.router),
});

const server = app.listen(PORT, (err) => {
  // Express 5 passes bind errors (e.g. port already in use) here instead of throwing.
  if (err) {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use: another server (maybe an older copy of this one) is running. Stop it or set PORT in .env.`
      : `Could not start the server: ${err.message}`);
    process.exit(1);
  }
  console.log(`Live Cricket running at http://localhost:${PORT} (auction: /auction.html)`);
  if (!key) console.warn('RAPIDAPI_KEY is not set: add it to .env. Score endpoints will answer 503 until then.');
});

auction.attach(server);

// PM2 (and Ctrl+C) send SIGINT/SIGTERM: finish open requests, then exit; force it after 3 s.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`${signal} received: shutting down`);
    auction.engine.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
