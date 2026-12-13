// The auction engine: bids, budgets, countdowns, sold/unsold, pause/resume, manual resolution, history.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer, setupTournament, startLot, bid, playerRows, fakeClock } = require('./helpers');

const state = async (ctx, who = ctx.org) => (await who.get(`/tournaments/${ctx.tid}/state`)).json;

test('valid bids raise the price, reset the countdown, and the leader wins when it expires', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [a, b] = ctx.owners;
  const lot = await startLot(ctx);
  const pid = lot.player.id;
  assert.equal(lot.nextMinBid, 100000);
  assert.equal((await bid(a, ctx.tid, pid, 100000)).status, 200);
  s.clock.advance(8000);
  assert.equal((await bid(b, ctx.tid, pid, 110000)).status, 200); // countdown restarts at 10 s
  s.clock.advance(9000);
  assert.equal((await state(ctx)).auction.player.id, pid); // 17 s since start, but only 9 s since the last bid
  s.clock.advance(1000);
  const st = await state(ctx);
  assert.equal(st.auction.player, null);
  const teamB = st.teams.find((x) => x.id === b.teamId);
  assert.deepEqual([teamB.remainingBudget, teamB.spent, teamB.count, teamB.squad[0].id, teamB.squad[0].price], [890000, 110000, 1, pid, 110000]);
  assert.equal(st.teams.find((x) => x.id === a.teamId).remainingBudget, 1000000);
  assert.deepEqual(st.progress, { total: 6, sold: 1, unsold: 0, pending: 5, onBlock: 0 });
  const p = (await ctx.org.get(`/tournaments/${ctx.tid}/players`)).json.players.find((x) => x.id === pid);
  assert.deepEqual([p.status, p.soldTeamId, p.soldPrice], ['sold', b.teamId, 110000]);
  const purchases = s.auction.store.q('SELECT * FROM purchases WHERE tournament_id = ?').all(ctx.tid);
  assert.equal(purchases.length, 1);
  // The owner's own view shows the purchase too.
  const mine = (await state(ctx, b)).teams.find((x) => x.mine);
  assert.equal(mine.remainingBudget, 890000);
});

test('invalid bids are rejected: below base, below increment, over max raise, own leading bid, wrong player, non-numbers', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { settings: { maxIncrement: 50000 } });
  const [a, b] = ctx.owners;
  const { player } = await startLot(ctx);
  const tries = [
    [a, player.id, 90000, 400, /at least 100000/],
    [a, player.id, 150001, 400, /at most 150000/],
    [a, player.id, 'lots', 400, /whole amount/],
    [a, player.id, 100000.5, 400, /whole amount/],
    [a, ctx.players[3].id, 100000, 409, /no longer up/],
  ];
  for (const [who, pid, amount, status, msg] of tries) {
    const r = await bid(who, ctx.tid, pid, amount);
    assert.equal(r.status, status, `${amount}: ${r.text}`);
    assert.match(r.json.error, msg);
  }
  assert.equal((await bid(a, ctx.tid, player.id, 100000)).status, 200);
  assert.match((await bid(a, ctx.tid, player.id, 120000)).json.error, /already has the highest bid/);
  assert.match((await bid(b, ctx.tid, player.id, 105000)).json.error, /at least 110000/);
  assert.equal((await bid(b, ctx.tid, player.id, 110000)).status, 200);
  assert.equal((await state(ctx)).auction.currentBid, 110000);
});

test('budget: no bid above the remaining budget, nor above what the minimum squad requires to be kept', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { settings: { minSquad: 3 } });
  const [a] = ctx.owners;
  const { player } = await startLot(ctx);
  const over = await bid(a, ctx.tid, player.id, 1000001);
  assert.equal(over.status, 409);
  assert.match(over.json.error, /Not enough budget/);
  // 2 more places to fill at the cheapest available base price (100000): 200000 must stay.
  const reserve = await bid(a, ctx.tid, player.id, 810000);
  assert.equal(reserve.status, 409);
  assert.match(reserve.json.error, /keep 200000 .* at most 800000/);
  assert.equal((await bid(a, ctx.tid, player.id, 800000)).status, 200);
});

test('squad size, overseas and category limits are enforced per team', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const rows = playerRows(6);
  rows[1][3] = 'Nepal';
  rows[2][3] = 'Nepal';
  rows[3][9] = 'A';
  const ctx = await setupTournament(s, { players: rows, settings: { maxSquad: 2, homeCountry: 'India', maxOverseas: 1, categoryLimits: { A: 1 } } });
  const [a] = ctx.owners;
  const buy = async (pid) => {
    await startLot(ctx, pid);
    assert.equal((await bid(a, ctx.tid, pid, 100000)).status, 200);
    s.clock.advance(10000);
  };
  // Player 2 is from Nepal (overseas, category A).
  await buy(ctx.players[1].id);
  await startLot(ctx, ctx.players[2].id); // also overseas
  assert.match((await bid(a, ctx.tid, ctx.players[2].id, 100000)).json.error, /maximum of 1 overseas/);
  await ctx.org.post(`/tournaments/${ctx.tid}/auction/unsold-now`, { reason: 'test' });
  await startLot(ctx, ctx.players[0].id); // India, category A: category limit A = 1 reached
  assert.match((await bid(a, ctx.tid, ctx.players[0].id, 100000)).json.error, /maximum of 1 category A/);
  await ctx.org.post(`/tournaments/${ctx.tid}/auction/unsold-now`, { reason: 'test' });
  // Limits that affect eligibility cannot be changed once the auction is running.
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}`, { categoryLimits: {} })).status, 409);
});

test('squad full: a team at its maximum squad size cannot bid', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { settings: { maxSquad: 1 } });
  const [a, b] = ctx.owners;
  await startLot(ctx, ctx.players[0].id);
  await bid(a, ctx.tid, ctx.players[0].id, 100000);
  s.clock.advance(10000);
  await startLot(ctx, ctx.players[1].id);
  const full = await bid(a, ctx.tid, ctx.players[1].id, 100000);
  assert.equal(full.status, 409);
  assert.match(full.json.error, /squad is full/);
  assert.equal((await bid(b, ctx.tid, ctx.players[1].id, 100000)).status, 200);
});

test('simultaneous bids: of equal bids exactly one wins; a burst leaves a strictly rising, consistent history', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { teams: 4 });
  const { player } = await startLot(ctx);
  const same = await Promise.all(ctx.owners.map((o) => bid(o, ctx.tid, player.id, 100000)));
  assert.equal(same.filter((r) => r.status === 200).length, 1);
  assert.ok(same.filter((r) => r.status !== 200).every((r) => r.status === 400 || r.status === 409));
  // 40 bids at once from four teams, many conflicting.
  const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => bid(ctx.owners[i % 4], ctx.tid, player.id, 110000 + Math.floor(i / 2) * 10000)));
  const accepted = burst.filter((r) => r.status === 200).map((r) => r.json.bid);
  const rows = s.auction.store.q('SELECT amount, team_id FROM bids WHERE tournament_id = ? ORDER BY id').all(ctx.tid);
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i].amount >= rows[i - 1].amount + 10000, 'every accepted bid beats the previous one by the increment');
    assert.notEqual(rows[i].team_id, rows[i - 1].team_id, 'no team outbids itself');
  }
  assert.equal(rows.length, accepted.length + 1);
  const st = await state(ctx);
  assert.equal(st.auction.currentBid, rows.at(-1).amount);
  assert.equal(st.auction.leader.id, rows.at(-1).team_id);
  s.clock.advance(10000);
  const after = await state(ctx);
  assert.equal(after.teams.find((x) => x.id === rows.at(-1).team_id).remainingBudget, 1000000 - rows.at(-1).amount);
  assert.equal(after.teams.reduce((n, x) => n + x.spent, 0), rows.at(-1).amount); // money moved exactly once
});

test('no bids before the countdown ends: player is unsold; unsold players can be re-auctioned', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const { player } = await startLot(ctx);
  s.clock.advance(9999);
  assert.equal((await state(ctx)).auction.player.id, player.id);
  s.clock.advance(1);
  const st = await state(ctx);
  assert.equal(st.auction.player, null);
  assert.equal(st.progress.unsold, 1);
  assert.ok(st.teams.every((x) => x.remainingBudget === 1000000));
  // Late bid after expiry is refused.
  assert.equal((await bid(ctx.owners[0], ctx.tid, player.id, 100000)).status, 409);
  // Re-auction directly by choosing the player again...
  await startLot(ctx, player.id);
  assert.equal((await bid(ctx.owners[0], ctx.tid, player.id, 100000)).status, 200);
  s.clock.advance(10000);
  assert.equal((await state(ctx)).progress.sold, 1);
  // ...or put all unsold players back in the queue.
  await startLot(ctx);
  s.clock.advance(10000);
  const r = await ctx.org.post(`/tournaments/${ctx.tid}/auction/reauction-unsold`);
  assert.deepEqual(r.json.result, { requeued: 1 });
});

test('pause stops the clock and bidding; resume restores the remaining time (at least 5 s)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [a] = ctx.owners;
  const { player } = await startLot(ctx);
  await bid(a, ctx.tid, player.id, 100000);
  s.clock.advance(3000);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/pause`)).status, 200);
  const paused = await state(ctx);
  assert.deepEqual([paused.tournament.status, paused.auction.endsAt, paused.auction.pausedRemainingMs], ['paused', null, 7000]);
  assert.match((await bid(ctx.owners[1], ctx.tid, player.id, 110000)).json.error, /paused/);
  s.clock.advance(60000); // a long pause: nothing is sold
  assert.equal((await state(ctx)).auction.player.id, player.id);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/next`)).status, 409);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/resume`)).status, 200);
  assert.equal((await state(ctx)).auction.endsAt, s.clock.now() + 7000);
  s.clock.advance(7000);
  assert.equal((await state(ctx)).progress.sold, 1);
});

test('organizer manual resolution (sell now, unsold now, withdraw, reverse a sale) is audited with reasons', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [a] = ctx.owners;
  let { player } = await startLot(ctx);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/sell-now`, { reason: 'x' })).status, 409); // no bids yet
  await bid(a, ctx.tid, player.id, 150000);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/sell-now`, { reason: 'Hammer down early' })).status, 200);
  assert.equal((await state(ctx)).teams.find((x) => x.id === a.teamId).remainingBudget, 850000);
  ({ player } = await startLot(ctx));
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/withdraw`, {})).status, 400); // reason required
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/withdraw`, { reason: 'Player injured' })).status, 200);
  const sold = ctx.players[0].id;
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/reverse-sale`, { playerId: sold, reason: 'Wrong paddle' })).status, 200);
  const st = await state(ctx);
  assert.equal(st.teams.find((x) => x.id === a.teamId).remainingBudget, 1000000);
  assert.equal(st.progress.unsold, 1);
  const actions = (await ctx.org.get(`/tournaments/${ctx.tid}/audit`)).json.entries.map((e) => e.action);
  for (const x of ['auction_started', 'lot_started', 'player_sold', 'lot_withdrawn', 'sale_reversed']) assert.ok(actions.includes(x), x);
  const sale = (await ctx.org.get(`/tournaments/${ctx.tid}/audit`)).json.entries.find((e) => e.action === 'player_sold');
  assert.deepEqual([sale.details.manual, sale.details.reason, sale.details.price], [true, 'Hammer down early', 150000]);
});

test('ending the auction withdraws an open lot (not sold) and stops all bidding', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const { player } = await startLot(ctx);
  await bid(ctx.owners[0], ctx.tid, player.id, 100000);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/end`)).status, 200);
  const st = await state(ctx);
  assert.deepEqual([st.tournament.status, st.auction.player, st.progress.sold], ['ended', null, 0]);
  assert.equal(s.auction.engine.timers.size, 0);
  assert.equal((await bid(ctx.owners[1], ctx.tid, player.id, 110000)).status, 409);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/resume`)).status, 409);
});

test('start requires players and at least two teams with owners', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const org = await s.client().register('organizer');
  const { json: { id } } = await org.post('/tournaments', { name: 'Empty Cup', teamCount: 2, initialBudget: 100000, defaultBasePrice: 1000, minIncrement: 100, minSquad: 0, maxSquad: 5, countdownSeconds: 10 });
  const r = await org.post(`/tournaments/${id}/auction/start`);
  assert.equal(r.status, 409);
  assert.match(r.json.error, /Import players/);
});

test('history and audit: complete bid history per team, results, and owner sees own bids', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [a, b] = ctx.owners;
  const { player } = await startLot(ctx);
  await bid(a, ctx.tid, player.id, 100000);
  await bid(b, ctx.tid, player.id, 110000);
  await bid(a, ctx.tid, player.id, 120000);
  s.clock.advance(10000);
  const h = (await a.get(`/tournaments/${ctx.tid}/history`)).json;
  assert.deepEqual(h.bids.map((x) => [x.team, x.amount]).reverse(), [['Team 1', 100000], ['Team 2', 110000], ['Team 1', 120000]]);
  assert.equal(h.myTeamId, a.teamId);
  assert.equal(h.bids.filter((x) => x.teamId === h.myTeamId).length, 2);
  assert.equal(h.results[0].action, 'player_sold');
  const exp = await ctx.org.get(`/tournaments/${ctx.tid}/export/players.csv`);
  assert.match(exp.headers.get('content-type'), /text\/csv/);
  assert.match(exp.text, /P1,Test Player P1,Batsman,India,A,100000,sold,Team 1,120000/);
  assert.match((await ctx.org.get(`/tournaments/${ctx.tid}/export/teams.csv`)).text, /Team 1,1000000,120000,880000,1/);
});

test('persistence: audit log, budgets and a running lot survive a restart; an expired lot is settled on start-up', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auction-db-'));
  const dbFile = path.join(dir, 'auction.db');
  const clock = fakeClock();
  const s1 = await startServer({ dbFile, clock });
  const ctx = await setupTournament(s1);
  const { player } = await startLot(ctx);
  await bid(ctx.owners[0], ctx.tid, player.id, 130000);
  const cookie = ctx.org.cookie();
  await s1.close();
  clock.advance(30000); // the server was down when the countdown ran out
  const s2 = await startServer({ dbFile, clock });
  t.after(async () => { await s2.close(); fs.rmSync(dir, { recursive: true, force: true }); }); // close the database before deleting it
  const st = await fetch(`${s2.base}/api/auction/tournaments/${ctx.tid}/state`, { headers: { Cookie: cookie } }).then((r) => r.json());
  assert.equal(st.auction.player, null);
  assert.equal(st.teams.find((x) => x.id === ctx.owners[0].teamId).remainingBudget, 870000);
  const audit = await fetch(`${s2.base}/api/auction/tournaments/${ctx.tid}/audit`, { headers: { Cookie: cookie } }).then((r) => r.json());
  assert.ok(audit.entries.some((e) => e.action === 'player_sold' && e.details.price === 130000));
  assert.ok(audit.entries.some((e) => e.action === 'tournament_created'));
});

test('a database error when a countdown ends does not crash the server: nothing is half-saved and the sale is retried', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const errors = t.mock.method(console, 'error', () => {});
  const ctx = await setupTournament(s);
  const [a] = ctx.owners;
  const lot = await startLot(ctx);
  assert.equal((await bid(a, ctx.tid, lot.player.id, 100000)).status, 200);
  const { db } = s.auction.store;
  db.exec('ALTER TABLE purchases RENAME TO purchases_broken'); // the sale's INSERT now fails mid-transaction
  s.clock.advance(10000); // countdown ends: the timer must not throw
  assert.equal(errors.mock.callCount(), 1);
  let st = await state(ctx);
  assert.equal(st.auction.player.id, lot.player.id); // rolled back: still on the block, budget untouched
  assert.equal(st.teams.find((x) => x.id === a.teamId).remainingBudget, 1000000);
  db.exec('ALTER TABLE purchases_broken RENAME TO purchases');
  s.clock.advance(2000); // retried
  st = await state(ctx);
  assert.equal(st.auction.player, null);
  assert.equal(st.teams.find((x) => x.id === a.teamId).remainingBudget, 900000);
  assert.equal(st.progress.sold, 1);
});
