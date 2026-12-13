// Sell now / Mark unsold: the server requires a reason, refuses unauthorized users, audits the
// decision, and a refused request leaves the auction exactly as it was.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, setupTournament, startLot, bid } = require('./helpers');

// Everything a manual decision could touch, for before/after comparisons.
function snapshot(s, tid) {
  const q = s.auction.store.q;
  return JSON.stringify({
    auction: q('SELECT * FROM auctions WHERE tournament_id = ?').get(tid),
    teams: q('SELECT id, remaining_budget FROM teams WHERE tournament_id = ? ORDER BY id').all(tid),
    players: q('SELECT id, status, sold_team_id, sold_price FROM players WHERE tournament_id = ? ORDER BY id').all(tid),
    purchases: q('SELECT COUNT(*) AS n FROM purchases WHERE tournament_id = ?').get(tid).n,
    bids: q('SELECT COUNT(*) AS n FROM bids WHERE tournament_id = ?').get(tid).n,
    audit: q('SELECT COUNT(*) AS n FROM audit_logs WHERE tournament_id = ?').get(tid).n,
  });
}

const INVALID = [
  ['no body', undefined, /Give a reason/],
  ['no reason field', {}, /Give a reason/],
  ['empty reason', { reason: '' }, /Give a reason/],
  ['whitespace-only reason', { reason: ' \t\n  ' }, /Give a reason/],
  ['a reason over 500 characters', { reason: 'x'.repeat(501) }, /at most 500 characters/],
  ['501 characters once trimmed', { reason: `  ${'y'.repeat(501)}  ` }, /at most 500 characters/],
  ['a number instead of text', { reason: 12345 }, /must be text/],
  ['an object instead of text', { reason: { text: 'hi' } }, /must be text/],
];

for (const [action, label] of [['sell-now', 'Sell now'], ['unsold-now', 'Mark unsold']]) {
  test(`${label}: missing, blank, too long or non-text reasons are refused with 400 and change nothing`, async (t) => {
    const s = await startServer();
    t.after(s.close);
    const ctx = await setupTournament(s);
    const lot = await startLot(ctx);
    assert.equal((await bid(ctx.owners[0], ctx.tid, lot.player.id, 100000)).status, 200);
    const before = snapshot(s, ctx.tid);
    for (const [what, body, message] of INVALID) {
      const r = await ctx.org.post(`/tournaments/${ctx.tid}/auction/${action}`, body);
      assert.equal(r.status, 400, `${what}: ${r.text}`);
      assert.match(r.json.error, message, what);
      assert.equal(snapshot(s, ctx.tid), before, `${what} changed the database`);
    }
    // The lot is still open and still takes bids.
    assert.equal((await bid(ctx.owners[1], ctx.tid, lot.player.id, 110000)).status, 200);
  });

  test(`${label}: unauthorized users are refused (403/401) even with a valid reason, and nothing changes`, async (t) => {
    const s = await startServer();
    t.after(s.close);
    const ctx = await setupTournament(s);
    const other = await setupTournament(s, { name: 'Other Cup' });
    const lot = await startLot(ctx);
    assert.equal((await bid(ctx.owners[0], ctx.tid, lot.player.id, 100000)).status, 200);
    const before = snapshot(s, ctx.tid);
    const body = { reason: 'Trying to close it' };
    const path = `/tournaments/${ctx.tid}/auction/${action}`;
    assert.equal((await ctx.owners[0].post(path, body)).status, 403, 'leading owner');
    assert.equal((await ctx.owners[1].post(path, body)).status, 403, 'other owner');
    assert.equal((await ctx.viewer.post(path, body)).status, 403, 'viewer');
    assert.equal((await other.org.post(path, body)).status, 403, 'organizer of another tournament');
    assert.equal((await s.client().post(path, body)).status, 401, 'not logged in');
    // Unauthorized users get 403 before the reason is even looked at.
    assert.equal((await ctx.viewer.post(path, {})).status, 403, 'viewer, no reason');
    assert.equal(snapshot(s, ctx.tid), before);
  });
}

test('Sell now with a valid reason: sold to the leader, budget deducted, reason trimmed and audited', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [a, b] = ctx.owners;
  const lot = await startLot(ctx);
  assert.equal((await bid(a, ctx.tid, lot.player.id, 100000)).status, 200);
  assert.equal((await bid(b, ctx.tid, lot.player.id, 120000)).status, 200);
  s.clock.advance(2000);
  const r = await ctx.org.post(`/tournaments/${ctx.tid}/auction/sell-now`, { reason: '   Hammer down: both owners agreed  \n' });
  assert.equal(r.status, 200, r.text);
  const st = (await ctx.org.get(`/tournaments/${ctx.tid}/state`)).json;
  assert.equal(st.auction.player, null);
  assert.equal(st.teams.find((x) => x.id === b.teamId).remainingBudget, 880000);
  assert.equal(st.teams.find((x) => x.id === a.teamId).remainingBudget, 1000000);
  const row = s.auction.store.q("SELECT * FROM audit_logs WHERE tournament_id = ? AND action = 'player_sold'").get(ctx.tid);
  const d = JSON.parse(row.details);
  assert.deepEqual(
    [row.tournament_id, row.user_id, row.created_at, d.playerId, d.teamId, d.price, d.manual, d.reason],
    [ctx.tid, ctx.org.user.id, s.clock.now(), lot.player.id, b.teamId, 120000, true, 'Hammer down: both owners agreed'],
  );
  // The organizer's audit view shows who did it and why.
  const entry = (await ctx.org.get(`/tournaments/${ctx.tid}/audit`)).json.entries.find((e) => e.action === 'player_sold');
  assert.equal(entry.user, ctx.org.user.name);
  assert.equal(entry.details.reason, 'Hammer down: both owners agreed');
  // Sell now still needs a bid: a valid reason does not override that.
  await ctx.org.post(`/tournaments/${ctx.tid}/auction/next`);
  const before = snapshot(s, ctx.tid);
  const none = await ctx.org.post(`/tournaments/${ctx.tid}/auction/sell-now`, { reason: 'No bids, try anyway' });
  assert.equal(none.status, 409);
  assert.equal(snapshot(s, ctx.tid), before);
});

test('Mark unsold with a valid reason (500 characters is allowed): player unsold, no money moves, audited', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [a] = ctx.owners;
  const lot = await startLot(ctx);
  assert.equal((await bid(a, ctx.tid, lot.player.id, 100000)).status, 200); // even with a bid, the organizer can mark unsold
  const reason = 'r'.repeat(500);
  const r = await ctx.org.post(`/tournaments/${ctx.tid}/auction/unsold-now`, { reason: `  ${reason} ` });
  assert.equal(r.status, 200, r.text);
  const st = (await ctx.org.get(`/tournaments/${ctx.tid}/state`)).json;
  assert.equal(st.auction.player, null);
  assert.ok(st.teams.every((x) => x.remainingBudget === 1000000 && x.count === 0));
  assert.equal(s.auction.store.q('SELECT status FROM players WHERE id = ?').get(lot.player.id).status, 'unsold');
  assert.equal(s.auction.store.q('SELECT COUNT(*) AS n FROM purchases WHERE tournament_id = ?').get(ctx.tid).n, 0);
  const row = s.auction.store.q("SELECT * FROM audit_logs WHERE tournament_id = ? AND action = 'player_unsold'").get(ctx.tid);
  const d = JSON.parse(row.details);
  assert.deepEqual([row.user_id, row.created_at, d.playerId, d.manual, d.reason], [ctx.org.user.id, s.clock.now(), lot.player.id, true, reason]);
  // Nothing left on the block: another Mark unsold is refused without writing anything.
  const before = snapshot(s, ctx.tid);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/unsold-now`, { reason: 'again' })).status, 409);
  assert.equal(snapshot(s, ctx.tid), before);
});
