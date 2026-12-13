const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createClient, createCache, UpstreamError } = require('../src/cricbuzz');
const { liveList, scorecardClassic, scorecardLower, commMiniscore } = require('./fixtures');

const silent = { error() {}, warn() {} };

async function serve(opts) {
  const server = createApp({ log: silent, ...opts }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(base + p);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  };
  return { get, base, close: () => new Promise((r) => server.close(r)) };
}

function fakeUpstream(routes) {
  const calls = [];
  const fn = async (path) => {
    calls.push(path);
    const r = routes[path];
    if (r instanceof Error) throw r;
    if (r === undefined) throw new UpstreamError('no fixture', 404);
    return r;
  };
  fn.calls = calls;
  return fn;
}

test('GET /api/matches/live returns every match, ads skipped', async (t) => {
  const up = fakeUpstream({ 'matches/v1/live': liveList });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  const r = await s.get('/api/matches/live');
  assert.equal(r.status, 200);
  assert.equal(r.json.matches.length, 5);
  assert.equal(r.json.stale, false);
  assert.ok(Date.parse(r.json.updatedAt));
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('responses are cached: repeated requests make one upstream call', async (t) => {
  const up = fakeUpstream({ 'matches/v1/live': liveList });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  await Promise.all([s.get('/api/matches/live'), s.get('/api/matches/live'), s.get('/api/matches/live')]);
  await s.get('/api/matches/live');
  assert.equal(up.calls.length, 1);
});

test('serves stale data with a warning when a refresh fails', async (t) => {
  let fail = false;
  const up = async () => {
    if (fail) throw new UpstreamError('The cricket data provider timed out.', 504);
    return liveList;
  };
  const s = await serve({ fetchJson: up, ttlSeconds: 0.001 });
  t.after(s.close);
  assert.equal((await s.get('/api/matches/live')).status, 200);
  fail = true;
  await new Promise((r) => setTimeout(r, 5));
  const r = await s.get('/api/matches/live');
  assert.equal(r.status, 200);
  assert.equal(r.json.stale, true);
  assert.match(r.json.warning, /timed out/);
});

test('upstream failures map to proper status codes without leaking details', async (t) => {
  const up = fakeUpstream({ 'matches/v1/recent': new UpstreamError('The cricket data provider quota or rate limit was reached. Try again later.', 503), 'matches/v1/upcoming': new Error('boom secret-key-value') });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  const quota = await s.get('/api/matches/recent');
  assert.equal(quota.status, 503);
  assert.match(quota.json.error, /quota/);
  const crash = await s.get('/api/matches/upcoming');
  assert.equal(crash.status, 500);
  assert.equal(crash.json.error, 'Unexpected server error.');
  assert.doesNotMatch(crash.text, /secret-key-value/);
});

test('scorecard endpoint validates the id and normalizes data', async (t) => {
  const up = fakeUpstream({ 'mcenter/v1/101/hscard': scorecardClassic });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  assert.equal((await s.get('/api/matches/abc/scorecard')).status, 400);
  assert.equal((await s.get('/api/matches/1%2F..%2F/scorecard')).status, 400);
  assert.equal((await s.get('/api/matches/999/scorecard')).status, 404);
  const r = await s.get('/api/matches/101/scorecard');
  assert.equal(r.status, 200);
  assert.equal(r.json.scorecard.innings.length, 2);
  assert.equal(up.calls.filter((c) => c.includes('abc')).length, 0);
});

test('bad list type is rejected, unknown API path is a JSON 404', async (t) => {
  const s = await serve({ fetchJson: fakeUpstream({}) });
  t.after(s.close);
  assert.equal((await s.get('/api/matches/everything')).status, 400);
  const r = await s.get('/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.json.error, 'Not found.');
});

test('without an API key, data routes answer 503 and health reports it', async (t) => {
  const s = await serve({ fetchJson: null });
  t.after(s.close);
  assert.equal((await s.get('/api/matches/live')).status, 503);
  assert.equal((await s.get('/api/matches/1/scorecard')).status, 503);
  const h = await s.get('/api/health');
  assert.equal(h.status, 200);
  assert.deepEqual([h.json.status, h.json.apiKeyConfigured], ['ok', false]);
});

test('only public/ is served: source, env and dependencies are not reachable', async (t) => {
  const s = await serve({ fetchJson: null });
  t.after(s.close);
  const home = await s.get('/');
  assert.equal(home.status, 200);
  assert.match(home.text, /Live<strong>Cricket/);
  assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(home.headers.get('x-powered-by'), null);
  for (const p of ['/server.js', '/src/app.js', '/.env', '/package.json', '/node_modules/axios/package.json', '/../server.js', '/%2e%2e/server.js']) {
    assert.equal((await s.get(p)).status, 404, p);
  }
});

test('client: retries once on network error, never on 4xx, and caps calls per minute', async () => {
  let calls = 0;
  const flaky = { get: async () => { calls++; if (calls === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return { data: { ok: 1 } }; } };
  assert.deepEqual(await createClient({ http: flaky })('x'), { ok: 1 });
  assert.equal(calls, 2);

  let denied = 0;
  const forbidden = { get: async () => { denied++; throw Object.assign(new Error('403'), { response: { status: 403 }, config: { headers: { 'X-RapidAPI-Key': 'k' } } }); } };
  const err = await createClient({ http: forbidden })('x').catch((e) => e);
  assert.equal(denied, 1);
  assert.equal(err.status, 502);
  assert.equal(err.config, undefined); // the key-bearing axios config is not carried along

  const ok = { get: async () => ({ data: '' }) };
  const capped = createClient({ http: ok, maxPerMinute: 2 });
  assert.deepEqual(await capped('a'), {}); // empty body => empty object
  await capped('b');
  await assert.rejects(capped('c'), (e) => e.status === 503);
});

test('cache keeps at most maxEntries keys', async () => {
  const cached = createCache({ maxEntries: 2 });
  let loads = 0;
  const load = async () => ++loads;
  await cached('a', 60000, load);
  await cached('b', 60000, load);
  await cached('c', 60000, load);
  await cached('a', 60000, load); // evicted, so loaded again
  assert.equal(loads, 4);
});

test('scorecard: id 0 is rejected, unknown ids (empty upstream body or upstream 400) answer 404', async (t) => {
  const { toUpstreamError } = require('../src/cricbuzz');
  const up = fakeUpstream({
    'mcenter/v1/99999999/hscard': {}, // what the real API returns for an id it does not know
    'mcenter/v1/555/hscard': toUpstreamError({ response: { status: 400 } }),
    'mcenter/v1/151613/hscard': { scorecard: [], ismatchcomplete: false, status: 'Match starts at Dec 13, 08:30 GMT' },
  });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  assert.equal((await s.get('/api/matches/0/scorecard')).status, 400);
  assert.equal((await s.get('/api/matches/007/scorecard')).status, 400);
  const unknown = await s.get('/api/matches/99999999/scorecard');
  assert.equal(unknown.status, 404);
  assert.match(unknown.json.error, /No match/);
  assert.equal((await s.get('/api/matches/555/scorecard')).status, 404);
  const notStarted = await s.get('/api/matches/151613/scorecard'); // a real fixture with no innings yet is still a match
  assert.equal(notStarted.status, 200);
  assert.equal(notStarted.json.scorecard.innings.length, 0);
  assert.equal(up.calls.includes('mcenter/v1/0/hscard'), false);
});

test('scorecard: a match from the live list with an empty scorecard (toss only) is 200, not 404', async (t) => {
  const up = fakeUpstream({ 'matches/v1/live': liveList, 'mcenter/v1/401/hscard': {} });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  assert.equal((await s.get('/api/matches/401/scorecard')).status, 404); // not seen in a list yet
  await s.get('/api/matches/live');
  const r = await s.get('/api/matches/401/scorecard');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.scorecard.innings, []);
});

test('scorecard: unfinished matches carry the live miniscore; finished ones make no extra call; a miniscore failure is not fatal', async (t) => {
  const up = fakeUpstream({
    'mcenter/v1/101/hscard': scorecardClassic, 'mcenter/v1/101/comm': commMiniscore,
    'mcenter/v1/201/hscard': scorecardLower,
    'mcenter/v1/102/hscard': scorecardClassic, 'mcenter/v1/102/comm': new UpstreamError('The cricket data provider timed out.', 504),
  });
  const s = await serve({ fetchJson: up });
  t.after(s.close);
  const live = await s.get('/api/matches/101/scorecard');
  assert.equal(live.json.scorecard.live.bowlers[0].name, 'Spinner');
  const done = await s.get('/api/matches/201/scorecard');
  assert.equal(done.json.scorecard.live, null);
  assert.equal(up.calls.includes('mcenter/v1/201/comm'), false);
  const flaky = await s.get('/api/matches/102/scorecard');
  assert.equal(flaky.status, 200);
  assert.equal(flaky.json.scorecard.live, null);
  assert.equal(flaky.json.scorecard.innings.length, 2);
});

test('rate limit: per IP, 429 with Retry-After and a JSON error; health is never limited', async (t) => {
  const up = fakeUpstream({ 'matches/v1/live': liveList });
  const s = await serve({ fetchJson: up, rateLimitPerMinute: 3, trustProxy: 1 });
  t.after(s.close);
  const from = (ip) => ({ headers: { 'X-Forwarded-For': ip } });
  const get = (p, ip) => fetch(s.base + p, from(ip));
  for (let i = 0; i < 3; i++) assert.equal((await get('/api/matches/live', '203.0.113.1')).status, 200);
  const over = await get('/api/matches/live', '203.0.113.1');
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.match((await over.json()).error, /Too many requests/);
  assert.equal((await get('/api/matches/live', '203.0.113.2')).status, 200); // another visitor is unaffected
  assert.equal((await get('/api/health', '203.0.113.1')).status, 200);
  assert.equal(up.calls.length, 1); // limited or not, the shared cache still answers
});

test('usage: counts upstream calls and cache hits/misses, local requests only, no secrets', async (t) => {
  const http = { get: async () => ({ status: 200, data: liveList }) };
  const fetchJson = createClient({ key: 'secret-key-value', http, log: { log() {}, warn() {} } });
  const s = await serve({ fetchJson, trustProxy: 1 });
  t.after(s.close);
  await s.get('/api/matches/live');
  await s.get('/api/matches/live');
  const u = await s.get('/api/usage');
  assert.equal(u.status, 200);
  assert.equal(u.json.upstream.calls, 1);
  assert.deepEqual(u.json.upstream.byEndpoint, { 'matches/v1/live': 1 });
  assert.deepEqual([u.json.cache.misses, u.json.cache.hits], [1, 1]);
  assert.equal(u.json.upstream.projectedPer30Days, null); // too early to project
  assert.match(u.json.upstream.note, /10 minutes/);
  assert.doesNotMatch(u.text, /secret-key-value/);
  const remote = await fetch(s.base + '/api/usage', { headers: { 'X-Forwarded-For': '198.51.100.7' } });
  assert.equal(remote.status, 404);
});

test('client stats and logs: retries, failures by status and timings, grouped per endpoint, key never logged', async () => {
  const lines = [];
  const log = { log: (l) => lines.push(l), warn: (l) => lines.push(l) };
  let n = 0;
  const http = { get: async () => { n++; if (n === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); if (n === 3) throw Object.assign(new Error('429'), { response: { status: 429 } }); return { status: 200, data: {} }; } };
  const f = createClient({ key: 'secret-key-value', http, log });
  await f('mcenter/v1/123/hscard'); // fails once, then succeeds on retry
  await assert.rejects(f('mcenter/v1/456/hscard'));
  assert.deepEqual(f.stats.byEndpoint, { 'mcenter/v1/:id/hscard': 3 });
  assert.deepEqual([f.stats.calls, f.stats.ok, f.stats.failed, f.stats.retries], [3, 1, 2, 1]);
  assert.deepEqual(f.stats.failuresByStatus, { ECONNRESET: 1, 429: 1 });
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^\[upstream\] mcenter\/v1\/123\/hscard 200 \d+ms$/);
  assert.ok(lines.every((l) => !l.includes('secret-key-value')));
});

test('cache stats: hits, joined in-flight loads, misses and stale fallbacks', async () => {
  const cached = createCache();
  let fail = false;
  const load = async () => { if (fail) throw new Error('down'); return 1; };
  await Promise.all([cached('a', 60000, load), cached('a', 60000, load)]);
  await cached('a', 60000, load);
  fail = true;
  await cached('a', 0, load);
  assert.deepEqual(cached.stats, { hits: 1, joined: 1, misses: 2, staleServed: 1 });
});

test('after a 429 the client stops calling the provider until its reset time (1 min to 1 h)', async (t) => {
  let calls = 0;
  const http = { get: async () => { calls++; throw Object.assign(new Error('429'), { response: { status: 429, headers: { 'x-ratelimit-requests-reset': '603609' } } }); } };
  const f = createClient({ http, log: { log() {}, warn() {} } });
  const first = await f('matches/v1/live').catch((e) => e);
  assert.equal(first.status, 503);
  const again = await f('matches/v1/recent').catch((e) => e); // refused locally, provider not called
  assert.equal(again.status, 503);
  assert.match(again.message, /quota or rate limit/);
  assert.equal(calls, 1);
  assert.equal(f.stats.blockedByQuota, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3600 * 1000 + 1 }); // capped at 1 h, not 7 days
  await f('matches/v1/live').catch(() => {});
  assert.equal(calls, 2);
});

test('client: daily budget stops calls once used up, without a retry', async () => {
  let calls = 0;
  const ok = { get: async () => { calls++; return { data: { ok: 1 } }; } };
  const daily = createClient({ http: ok, maxPerDay: 2, log: { log() {}, warn() {} } });
  await daily('a');
  await daily('b');
  const err = await daily('c').catch((e) => e);
  assert.equal(err.status, 503);
  assert.match(err.message, /budget/);
  assert.equal(calls, 2);
  assert.equal(daily.stats.blockedByDailyCap, 1);
  const unlimited = createClient({ http: ok, log: { log() {}, warn() {} } }); // maxPerDay 0 = off
  for (let i = 0; i < 5; i++) await unlimited('x');
});

test('scorecard: finished matches are cached for hours, live ones expire with the normal TTL', async (t) => {
  const { scorecardLower } = require('./fixtures'); // complete match
  const up = fakeUpstream({ 'mcenter/v1/201/hscard': scorecardLower, 'mcenter/v1/101/hscard': scorecardClassic, 'mcenter/v1/101/comm': {} });
  const s = await serve({ fetchJson: up, ttlSeconds: 0.001 });
  t.after(s.close);
  for (let i = 0; i < 3; i++) {
    await s.get('/api/matches/201/scorecard');
    await s.get('/api/matches/101/scorecard');
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(up.calls.filter((c) => c === 'mcenter/v1/201/hscard').length, 1);
  assert.equal(up.calls.filter((c) => c === 'mcenter/v1/101/hscard').length, 3);
});
