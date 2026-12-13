const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeMatchList, normalizeScorecard, normalizeMiniscore, keepIfNotBehind, matchPhase } = require('../src/normalize');
const { liveList, scorecardClassic, scorecardLower, commMiniscore } = require('./fixtures');

test('match list: skips ad entries and keeps every match in every category', () => {
  const matches = normalizeMatchList(liveList);
  assert.deepEqual(matches.map((m) => m.id), [101, 102, 201, 301, 401]);
  assert.deepEqual([...new Set(matches.map((m) => m.category))], ['international', 'league', 'domestic', 'women']);
});

test('match list: maps teams, innings scores, venue and phase', () => {
  const [m] = normalizeMatchList(liveList);
  assert.equal(m.series, 'Testland tour of Mockistan');
  assert.equal(m.format, 'TEST');
  assert.equal(m.isLive, true);
  assert.deepEqual(m.venue, { ground: 'Fixture Oval', city: 'Stubville' });
  assert.deepEqual(m.teams[0], { name: 'Testland', short: 'TST', innings: [{ runs: 210, wickets: 4, overs: 55.3, declared: false }] });
  assert.equal(m.teams[1].innings[0].wickets, 10);
});

test('match list: missing data stays null instead of being invented', () => {
  const m = normalizeMatchList(liveList).find((x) => x.id === 301);
  assert.equal(m.status, null);
  assert.deepEqual(m.teams[0], { name: null, short: null, innings: [] });
  assert.deepEqual(m.teams[1], { name: null, short: null, innings: [] });
  assert.equal(normalizeMatchList(liveList).find((x) => x.id === 102).teams[0].innings.length, 0);
});

test('match list: tolerates empty, null and malformed input', () => {
  for (const raw of [null, undefined, {}, '', { typeMatches: null }, { typeMatches: [{ seriesMatches: [null, 5, { seriesAdWrapper: { matches: [{}] } }] }] }]) {
    assert.deepEqual(normalizeMatchList(raw), []);
  }
});

test('match phase classification', () => {
  assert.equal(matchPhase('In Progress'), 'live');
  assert.equal(matchPhase('Innings Break'), 'live');
  assert.equal(matchPhase('Complete'), 'finished');
  assert.equal(matchPhase('Abandon'), 'finished');
  assert.equal(matchPhase('Preview'), 'upcoming');
  assert.equal(matchPhase(undefined), 'unknown');
});

test('scorecard (camelCase format): innings, batting, bowling, extras, fall of wickets', () => {
  const sc = normalizeScorecard(scorecardClassic);
  assert.equal(sc.isComplete, false);
  assert.equal(sc.status, 'Testland trail by 40 runs');
  assert.equal(sc.innings.length, 2);
  const [first, second] = sc.innings;
  assert.equal(first.battingTeam, 'Mockistan');
  assert.equal(first.bowlingTeam, 'Testland');
  assert.deepEqual([first.runs, first.wickets, first.overs, first.runRate], [250, 10, 80.1, 3.12]);
  assert.deepEqual(first.batters.map((b) => b.name), ['A Opener', 'B Second']); // yet-to-bat player dropped
  assert.equal(first.batters[0].captain, true);
  assert.equal(first.bowlers[0].noBalls, 1);
  assert.equal(first.extras.legByes, 4);
  assert.deepEqual(first.fallOfWickets.map((w) => w.runs), [10, 150]); // sorted by score
  assert.deepEqual(second.batters.map((b) => b.notOut), [true, true]);
  assert.equal(second.extras, null);
});

test('scorecard (lowercase format): same output shape, bowling team inferred', () => {
  const sc = normalizeScorecard(scorecardLower);
  assert.equal(sc.isComplete, true);
  assert.equal(sc.status, 'Mock Mavericks won by 5 wkts');
  const [first, second] = sc.innings;
  assert.equal(first.battingTeam, 'Stub Strikers');
  assert.equal(first.bowlingTeam, 'Mock Mavericks');
  assert.equal(second.bowlingTeam, 'Stub Strikers');
  assert.equal(first.batters[0].strikeRate, 175);
  assert.equal(first.batters[0].notOut, true);
  assert.equal(first.batters[0].keeper, true);
  assert.equal(first.extras.total, 7);
  assert.deepEqual(first.fallOfWickets, [{ wicket: null, batter: 'G Early', runs: 20, over: 2.4 }]);
});

test('scorecard: empty or junk input gives no innings', () => {
  for (const raw of [null, {}, { scoreCard: null }, { scorecard: [null, 'x'] }]) {
    assert.deepEqual(normalizeScorecard(raw).innings, []);
  }
});

test('overs: list-feed "x.6" (a completed over) becomes x+1, other values are kept', () => {
  const { inningsOvers } = require('../src/normalize');
  // Real API pairs seen in testing: list 19.6 / scorecard 20, list 17.6 / scorecard 18.
  assert.deepEqual([19.6, 17.6, 103.6, 17.4, 20, 0.6, 5.1].map(inningsOvers), [20, 18, 104, 17.4, 20, 1, 5.1]);
  assert.equal(inningsOvers(null), null);
  assert.equal(inningsOvers('12.6'), 13);
  const m = normalizeMatchList({ typeMatches: [{ matchType: 'International', seriesMatches: [{ seriesAdWrapper: { matches: [{ matchInfo: { matchId: 9 }, matchScore: { team1Score: { inngs1: { runs: 147, wickets: 4, overs: 19.6 } } } }] } }] }] })[0];
  assert.equal(m.teams[0].innings[0].overs, 20);
});

test('scorecard: declared innings are flagged in both formats', () => {
  const lower = normalizeScorecard({ scorecard: [{ inningsid: 1, batteamname: 'A', score: 400, wickets: 7, isdeclared: true }, { inningsid: 2, batteamname: 'B', score: 10, isdeclared: false }] });
  assert.deepEqual(lower.innings.map((i) => i.declared), [true, false]);
  const classic = normalizeScorecard({ scoreCard: [{ inningsId: 1, batTeamDetails: { batTeamName: 'A' }, scoreDetails: { runs: 300, wickets: 5, isDeclared: true } }] });
  assert.equal(classic.innings[0].declared, true);
});

test('miniscore: current batters and bowler, fresher totals, empty slots dropped', () => {
  const ms = normalizeMiniscore(commMiniscore);
  assert.deepEqual(ms.batters.map((b) => [b.name, b.runs, b.onStrike]), [['C Current', 47, true], ['D Partner', 13, false]]);
  assert.deepEqual(ms.bowlers.map((b) => [b.name, b.overs, b.wickets, b.current]), [['Spinner', 11.3, 1, true]]);
  assert.deepEqual(ms.innings.find((i) => i.id === 2), { id: 2, runs: 213, wickets: 4, overs: 56.3, declared: false });
  assert.equal(ms.requiredRate, null);
  assert.match(ms.lastWicket, /X Gone/);
  assert.equal(normalizeMiniscore({}), null);
  assert.equal(normalizeMiniscore(null), null);
});

test('miniscore: "x.6" overs become x+1 and a miniscore behind the scorecard is dropped', () => {
  const at = (overs, inningsId = 2) => normalizeMiniscore({ miniscore: { ...commMiniscore.miniscore, inningsid: inningsId, inningsscores: { inningsscore: [{ inningsid: inningsId, runs: 1, wickets: 0, overs }] } } });
  assert.equal(at(20.6).innings[0].overs, 21);
  const card = normalizeScorecard(scorecardClassic); // latest innings: id 2 at 55.3 overs
  assert.ok(keepIfNotBehind(at(56.1), card)); // ahead: kept
  assert.ok(keepIfNotBehind(at(55.3), card)); // level: kept
  assert.equal(keepIfNotBehind(at(54.6), card), null); // 54.6 = 55.0, behind 55.3: dropped
  assert.equal(keepIfNotBehind(at(10, 1), card), null); // still on an earlier innings: dropped
  assert.equal(keepIfNotBehind(null, card), null);
});
