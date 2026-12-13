// Socket.IO: authentication, origin check, room access, unauthorized events, real-time updates.
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { startServer, setupTournament, startLot, ask, connected, nextEvent } = require('./helpers');

test('connections need a valid session and this site\'s origin', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const anon = connect(s.base, { transports: ['websocket'], reconnection: false, forceNew: true });
  t.after(() => anon.close());
  await assert.rejects(connected(anon), /Please log in/);
  const forged = connect(s.base, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { cookie: 'lc_session=forged-token' } });
  t.after(() => forged.close());
  await assert.rejects(connected(forged));
  const ctx = await setupTournament(s);
  const cross = ctx.owners[0].socket({ origin: 'https://evil.example' });
  await assert.rejects(connected(cross));
  const ok = ctx.owners[0].socket({ origin: s.base.replace('127.0.0.1', '127.0.0.1') });
  await connected(ok);
});

test('unauthorized socket events are refused: viewer and organizer bids, bids before joining, bids for another tournament', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const lot = await startLot(ctx);
  const v = ctx.viewer.socket();
  const o = ctx.org.socket();
  const owner = ctx.owners[0].socket();
  await Promise.all([connected(v), connected(o), connected(owner)]);
  const payload = { tournamentId: ctx.tid, playerId: lot.player.id, amount: 100000 };
  assert.match((await ask(owner, 'bid', payload)).error, /joined this tournament/); // not joined yet
  for (const sock of [v, o, owner]) assert.equal((await ask(sock, 'join', { tournamentId: ctx.tid })).ok, true);
  assert.match((await ask(v, 'bid', payload)).error, /Only an approved owner/);
  assert.match((await ask(o, 'bid', payload)).error, /Only an approved owner/);
  assert.match((await ask(owner, 'bid', { ...payload, tournamentId: 'another-tournament' })).error, /Only an approved owner/);
  assert.match((await ask(owner, 'join', { tournamentId: 'does-not-exist' })).error, /not found/);
  // Events without a handler (e.g. trying to control the auction) do nothing.
  owner.emit('start', { tournamentId: ctx.tid });
  owner.emit('pause', { tournamentId: ctx.tid });
  v.emit('end', { tournamentId: ctx.tid });
  await new Promise((r) => setTimeout(r, 100));
  const st = (await ctx.org.get(`/tournaments/${ctx.tid}/state`)).json;
  assert.deepEqual([st.tournament.status, st.auction.currentBid], ['live', null]);
  // The owner's real bid works.
  const okBid = await ask(owner, 'bid', payload);
  assert.equal(okBid.ok, true, JSON.stringify(okBid));
  assert.equal(okBid.bid.amount, 100000);
});

test('a bid is pushed instantly to the organizer, owners and viewers, each with their own view', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { settings: { viewersSeeTeams: false } });
  const lot = await startLot(ctx);
  const [a, b] = ctx.owners.map((o) => o.socket());
  const v = ctx.viewer.socket();
  const o = ctx.org.socket();
  await Promise.all([a, b, v, o].map(connected));
  for (const sock of [a, b, v, o]) await ask(sock, 'join', { tournamentId: ctx.tid });
  const got = [a, b, v, o].map((sock) => nextEvent(sock, 'update'));
  assert.equal((await ask(a, 'bid', { tournamentId: ctx.tid, playerId: lot.player.id, amount: 120000 })).ok, true);
  const [ua, ub, uv, uo] = await Promise.all(got);
  for (const u of [ua, ub, uv, uo]) {
    assert.equal(u.event.type, 'bid');
    assert.equal(u.view.auction.currentBid, 120000);
    assert.equal(u.view.auction.leader.id, ctx.owners[0].teamId);
  }
  assert.equal(ua.view.myTeamId, ctx.owners[0].teamId);
  assert.equal(ub.view.myTeamId, ctx.owners[1].teamId);
  assert.equal(uv.view.role, 'viewer');
  assert.equal(uv.view.teams[0].remainingBudget, undefined); // viewers may not see budgets in this tournament
  assert.equal(uo.view.teams[0].remainingBudget, 1000000);
  assert.ok(uo.view.tournament.joinCode && !uv.view.tournament.joinCode);
  // Sold: everyone hears about it when the countdown expires.
  const sold = nextEvent(v, 'update');
  s.clock.advance(10000);
  const u = await sold;
  assert.deepEqual([u.event.type, u.event.price, u.event.team.id], ['sold', 120000, ctx.owners[0].teamId]);
});

test('bid flooding over a socket is throttled, and logging out disconnects the user\'s sockets', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const lot = await startLot(ctx);
  const sock = ctx.owners[0].socket();
  await connected(sock);
  await ask(sock, 'join', { tournamentId: ctx.tid });
  const answers = await Promise.all(Array.from({ length: 8 }, () => ask(sock, 'bid', { tournamentId: ctx.tid, playerId: lot.player.id, amount: 1 })));
  assert.ok(answers.some((x) => /Too many bids/.test(x.error)));
  const gone = nextEvent(sock, 'disconnect');
  await ctx.owners[0].post('/logout');
  await gone;
});
