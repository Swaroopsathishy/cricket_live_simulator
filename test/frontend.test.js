// Frontend rendering and fetching (public/core.js), fed through the real normalizer like the browser is.
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderList, renderMatch, getJson, getSections } = require('../public/core');
const { normalizeMatchList, normalizeScorecard, normalizeMiniscore } = require('../src/normalize');
const { liveList, scorecardClassic, scorecardLower, commMiniscore } = require('./fixtures');

const matches = normalizeMatchList(liveList);
const liveMatch = matches.find((m) => m.id === 101); // Testland (TST) v Mockistan (MOK), in progress
const ENTITY = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITY[e]).replace(/\s+/g, ' ').replace(/ ([:,)])/g, '$1').trim();
const matchPage = (scorecard, m = liveMatch) => renderMatch({ name: 'match', id: String(m ? m.id : 0) }, { scorecard }, m, '#/live');

test('live match card: teams, innings score and overs, live badge, status, category group', () => {
  const index = new Map();
  const html = renderList({ name: 'live' }, { matches }, index);
  const t = text(html);
  assert.match(t, /Testland 210\/4 \(55\.3 ov\)/);
  assert.match(t, /Mockistan 250 \(80\.1 ov\)/); // all out: no "/10"
  assert.match(t, /Day 2: Session 1 - Testland trail by 40 runs/);
  assert.match(html, /class="badge live"/);
  assert.match(html, /href="#\/match\/101"/);
  assert.ok(!t.includes('Stub Strikers won')); // the Live tab shows matches in play only
  assert.equal(index.get('101').series, 'Testland tour of Mockistan'); // remembered for the match page
});

test('list rendering escapes API text (no HTML injection)', () => {
  const evil = { ...liveMatch, series: '<img src=x onerror=alert(1)>', teams: [{ name: '<script>x</script>', innings: [] }, { name: 'B', innings: [] }] };
  const html = renderList({ name: 'home' }, { matches: [evil] });
  assert.ok(!html.includes('<script>') && !html.includes('<img'));
  assert.match(html, /&lt;script&gt;/);
});

test('team names: short codes in the scorecard are matched to the full team names', () => {
  // Real Cricbuzz data names a side "England Lions" in one innings and "ENGA" in another.
  const sc = normalizeScorecard({
    scorecard: [
      { inningsid: 1, batteamname: 'Testland', batteamsname: 'TST', score: 300, wickets: 10, overs: 90 },
      { inningsid: 2, batteamname: 'MOK', batteamsname: 'MOK', score: 250, wickets: 10, overs: 80.1 },
      { inningsid: 3, batteamname: 'TST', batteamsname: 'TST', score: 78, wickets: 1, overs: 24 },
    ],
    ismatchcomplete: false,
  });
  const t = text(matchPage(sc));
  assert.match(t, /Testland 300 \(90 ov\) & 78\/1 \(24 ov\)/); // both innings under one team
  assert.match(t, /Mockistan 250 \(80\.1 ov\)/);
  assert.match(t, /Bowling Mockistan/); // bowling side filled in for the short-code innings
  assert.ok(!/\bMOK\b|\bTST\b/.test(t.replace(/Testland|Mockistan/g, '')));
});

test('multiple innings: each innings has a section, newest first and open, numbered per team', () => {
  const sc = normalizeScorecard({
    scorecard: [
      { inningsid: 1, batteamname: 'Testland', score: 300, wickets: 10, overs: 90 },
      { inningsid: 2, batteamname: 'Mockistan', score: 250, wickets: 10, overs: 80 },
      { inningsid: 3, batteamname: 'Testland', score: 78, wickets: 1, overs: 24 },
    ],
  });
  const html = matchPage(sc);
  const sections = [...html.matchAll(/<details class="innings" data-inn="(\d+)"( open)?>/g)].map((m) => [m[1], Boolean(m[2])]);
  assert.deepEqual(sections, [['3', true], ['2', false], ['1', false]]);
  assert.match(text(html), /Testland · 2nd innings 78\/1/);
  assert.match(text(html), /Mockistan · 1st innings 250/);
});

test('current batters and bowlers come from the live miniscore, striker and current bowler marked', () => {
  const sc = { ...normalizeScorecard(scorecardClassic), live: normalizeMiniscore(commMiniscore) };
  const t = text(matchPage(sc));
  assert.match(t, /At the crease: C Current \* 47 \(63\) · D Partner 13 \(22\)/);
  assert.match(t, /Bowling: Spinner \* 11\.3-1-42-1/);
  assert.match(t, /Last wicket: X Gone/);
});

test('without a miniscore, batters at the crease come from the scorecard; no bowler line is invented', () => {
  const t = text(matchPage(normalizeScorecard(scorecardClassic)));
  assert.match(t, /At the crease: C Current 45 \(60\) · D Partner 12 \(20\)/);
  assert.ok(!t.includes('Bowling: '));
});

test('finished match: no live details even if a miniscore is present', () => {
  const sc = { ...normalizeScorecard(scorecardLower), live: normalizeMiniscore(commMiniscore) };
  const t = text(matchPage(sc, matches.find((m) => m.id === 201)));
  assert.match(t, /Mock Mavericks won by 5 wkts/);
  assert.ok(!t.includes('At the crease') && !t.includes('Bowling: Spinner'));
});

test('stale scorecard: header shows the fresher live total and the innings carries a lag note', () => {
  const sc = { ...normalizeScorecard(scorecardClassic), live: normalizeMiniscore(commMiniscore) };
  const t = text(matchPage(sc));
  assert.match(t, /Testland 213\/4 \(56\.3 ov\)/); // live total in the header, not the scorecard's 210/4
  assert.match(t, /Live 213\/4 \(56\.3 ov\): the details below can be a few balls behind/);
  assert.match(t, /Testland 210\/4 \(55\.3 ov\)/); // the innings section keeps the scorecard's own figures

  const inStep = { ...normalizeScorecard(scorecardClassic), live: { ...normalizeMiniscore(commMiniscore), innings: [{ id: 2, runs: 210, wickets: 4, overs: 55.3 }] } };
  assert.ok(!text(matchPage(inStep)).includes('a few balls behind'));
});

test('missing scorecard: a match with no innings yet says so, with teams and back link', () => {
  const upcoming = matches.find((m) => m.id === 102);
  const html = matchPage(normalizeScorecard({}), upcoming);
  assert.match(text(html), /Scorecard not available yet/);
  assert.match(text(html), /Testland vs Mockistan/);
  assert.match(html, /href="#\/live"/);
});

test('API errors: network failure, JSON error bodies (e.g. 429) and non-JSON responses get clear messages', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(getJson('/api/matches/live'), /Can't reach the server/);
  global.fetch = async () => new Response(JSON.stringify({ error: 'Too many requests from your network. Please wait 20 seconds and try again.' }), { status: 429 });
  await assert.rejects(getJson('/api/matches/live'), /Too many requests/);
  global.fetch = async () => new Response('<html>Bad gateway</html>', { status: 502 });
  await assert.rejects(getJson('/api/matches/live'), /HTTP 502/);
  global.fetch = async () => new Response('', { status: 200 });
  await assert.rejects(getJson('/api/matches/live'), /empty response/);
});

test('category pages: one failed feed shows the others with a stale warning; all failing is an error', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const ok = (body) => new Response(JSON.stringify({ updatedAt: '2026-12-13T10:00:00.000Z', stale: false, ...body }), { status: 200 });
  global.fetch = async (url) => (url.endsWith('/recent') ? new Response(JSON.stringify({ error: 'The cricket data provider timed out.' }), { status: 504 }) : ok({ matches }));
  const body = await getSections(['live', 'upcoming', 'recent']);
  assert.equal(body.stale, true);
  assert.match(body.warning, /timed out/);
  assert.equal(body.sections[0].matches.length, matches.length);
  assert.equal(body.sections[1].matches.length, 0); // same matches again: shown once only
  const html = renderList({ name: 'international' }, body);
  assert.match(text(html), /Live & today's/);

  global.fetch = async () => ok({ matches, stale: true, warning: 'Showing the last data we have.' });
  assert.equal((await getSections(['live'])).warning, 'Showing the last data we have.'); // server-side staleness passes through

  global.fetch = async () => new Response(JSON.stringify({ error: 'down' }), { status: 502 });
  await assert.rejects(getSections(['live', 'recent']), /down/);
});
