const axios = require('axios');

const HOST = 'cricbuzz-cricket.p.rapidapi.com';

class UpstreamError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status; // HTTP status our API should answer with
  }
}

// Map an axios failure to a safe error. Never keep err.config: it holds the API key header.
function toUpstreamError(err) {
  const status = err.response?.status;
  if (status === 401 || status === 403) return new UpstreamError('The cricket data provider rejected the API key. Check RAPIDAPI_KEY and your RapidAPI subscription.', 502);
  if (status === 429) return new UpstreamError('The cricket data provider quota or rate limit was reached. Try again later.', 503);
  // Cricbuzz answers 400 for ids it does not know (e.g. 0), so treat it like 404.
  if (status === 404 || status === 400) return new UpstreamError('The cricket data provider has no data for this request.', 404);
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') return new UpstreamError('The cricket data provider timed out.', 504);
  return new UpstreamError(`The cricket data provider is unavailable${status ? ` (HTTP ${status})` : ''}.`, 502);
}

// Returns fetchJson(path) for the Cricbuzz API with a timeout, one retry on network/5xx errors,
// a cap on upstream calls per minute, and an optional daily budget (maxPerDay, 0 = off) so the monthly
// RapidAPI quota cannot run out: set it to your plan's monthly limit / 30.
// fetchJson.stats counts every call made (each one counts against the RapidAPI quota).
// log gets one line per call: path, status and time only, never headers (they hold the key).
function createClient({ key, timeout = 8000, retries = 1, maxPerMinute = 30, maxPerDay = 0, http, log = console } = {}) {
  const client = http || axios.create({
    baseURL: `https://${HOST}`,
    timeout,
    headers: { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': HOST },
  });
  let windowStart = Date.now();
  let used = 0;
  let dayStart = Date.now();
  let usedToday = 0;
  let pausedUntil = 0; // after a 429: no calls until the provider's reset time (refused calls still hit RapidAPI)
  const stats = { calls: 0, ok: 0, failed: 0, retries: 0, blockedByCap: 0, blockedByDailyCap: 0, blockedByQuota: 0, totalMs: 0, byEndpoint: {}, failuresByStatus: {} };

  async function fetchJson(path) {
    if (Date.now() - windowStart >= 60_000) {
      windowStart = Date.now();
      used = 0;
    }
    if (Date.now() - dayStart >= 86_400_000) {
      dayStart = Date.now();
      usedToday = 0;
    }
    if (maxPerDay && usedToday >= maxPerDay) {
      stats.blockedByDailyCap++;
      throw new UpstreamError("Today's budget of data-provider calls is used up. It resets within 24 hours.", 503);
    }
    if (Date.now() < pausedUntil) {
      stats.blockedByQuota++;
      throw toUpstreamError({ response: { status: 429 } });
    }
    if (used >= maxPerMinute) {
      stats.blockedByCap++;
      throw new UpstreamError('Too many upstream requests this minute. Try again shortly.', 503);
    }
    const endpoint = path.replace(/\/\d+(?=\/|$)/g, '/:id'); // group per endpoint, not per match
    for (let attempt = 0; ; attempt++) {
      used++;
      usedToday++;
      stats.calls++;
      stats.byEndpoint[endpoint] = (stats.byEndpoint[endpoint] || 0) + 1;
      if (attempt) stats.retries++;
      const t0 = Date.now();
      try {
        const res = await client.get(path);
        const ms = Date.now() - t0;
        stats.ok++;
        stats.totalMs += ms;
        log.log(`[upstream] ${path} ${res.status ?? 200} ${ms}ms`);
        return res.data && typeof res.data === 'object' ? res.data : {}; // 204 / empty body => no data
      } catch (err) {
        const status = err.response?.status;
        const ms = Date.now() - t0;
        stats.failed++;
        stats.totalMs += ms;
        const label = status || err.code || 'network';
        stats.failuresByStatus[label] = (stats.failuresByStatus[label] || 0) + 1;
        if (status === 429) {
          // Wait as long as the provider says (Retry-After or RapidAPI's reset, in seconds), 1 min to 1 h:
          // a monthly quota is re-checked hourly rather than waiting days after an upgrade.
          const h = err.response.headers || {};
          const wait = Number(h['retry-after']) || Number(h['x-ratelimit-requests-reset']) || 60;
          pausedUntil = Date.now() + Math.min(Math.max(wait, 60), 3600) * 1000;
        }
        log.warn(`[upstream] ${path} failed (${label}) ${ms}ms${attempt ? ' (retry)' : ''}${status === 429 ? `, no calls until ${new Date(pausedUntil).toISOString()}` : ''}`);
        const retryable = !status || status >= 500;
        if (attempt < retries && retryable && used < maxPerMinute && !(maxPerDay && usedToday >= maxPerDay)) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        throw toUpstreamError(err);
      }
    }
  }
  fetchJson.stats = stats;
  return fetchJson;
}

// TTL cache with in-flight de-duplication and stale fallback when a refresh fails.
// cached.stats: hits (fresh copy served), joined (waited on a load already running), misses (a load
// was started: costs upstream calls), staleServed (a load failed and old data was served instead).
function createCache({ maxEntries = 200 } = {}) {
  const store = new Map();
  const inflight = new Map();
  const stats = { hits: 0, joined: 0, misses: 0, staleServed: 0 };
  async function cached(key, ttlMs, loader) {
    const hit = store.get(key);
    // ttlMs may be a function of the cached value (e.g. finished matches keep far longer)
    if (hit && Date.now() - hit.at < (typeof ttlMs === 'function' ? ttlMs(hit.value) : ttlMs)) {
      stats.hits++;
      return { ...hit, stale: false };
    }
    if (inflight.has(key)) {
      stats.joined++;
      return inflight.get(key);
    }
    stats.misses++;
    const p = (async () => {
      try {
        const entry = { value: await loader(), at: Date.now() };
        store.delete(key);
        store.set(key, entry);
        if (store.size > maxEntries) store.delete(store.keys().next().value);
        return { ...entry, stale: false };
      } catch (err) {
        if (hit) {
          stats.staleServed++;
          return { ...hit, stale: true, error: err };
        }
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, p);
    return p;
  }
  cached.stats = stats;
  return cached;
}

module.exports = { createClient, createCache, UpstreamError, toUpstreamError };
