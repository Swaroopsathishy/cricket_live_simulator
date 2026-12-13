// Tournament isolation: two tournaments with different organizers, teams, budgets and players, run
// at the same time. Nothing from one may be seen, changed or affected through the other.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, setupTournament, startLot, bid, playerRows, ask, connected, nextEvent } = require('./helpers');

async function twoTournaments(s) {
  const A = await setupTournament(s, { name: 'Cup A', teams: 3, players: playerRows(8, { prefix: 'A' }), settings: { initialBudget: '50 lakh', countdownSeconds: 10 } });
  const B = await setupTournament(s, { name: 'Cup B', teams: 4, players: playerRows(12, { prefix: 'B', base: 200000 }), settings: { initialBudget: '1 crore', countdownSeconds: 20 } });
  return { A, B };
}
const view = async (ctx, who = ctx.org) => (await who.get(`/tournaments/${ctx.tid}/state`)).json;

test('two tournaments run simultaneously with independent players, budgets, bids and countdowns', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { A, B } = await twoTournaments(s);
  const lotA = await startLot(A);
  const lotB = await startLot(B);
  assert.equal(s.auction.engine.timers.size, 2); // one countdown per tournament
  assert.equal((await bid(A.owners[0], A.tid, lotA.player.id, 100000)).status, 200);
  assert.equal((await bid(B.owners[2], B.tid, lotB.player.id, 200000)).status, 200);
  assert.equal((await bid(B.owners[3], B.tid, lotB.player.id, 210000)).status, 200);
  s.clock.advance(10000); // A's countdown (10 s) ends, B's (20 s) does not
  let a = await view(A);
  let b = await view(B);
  assert.equal(a.auction.player, null);
  assert.equal(b.auction.player.id, lotB.player.id);
  assert.equal(b.auction.currentBid, 210000);
  s.clock.advance(10000);
  a = await view(A);
  b = await view(B);
  assert.deepEqual(a.teams.map((x) => x.remainingBudget), [4900000, 5000000, 5000000]);
  assert.deepEqual(b.teams.map((x) => x.remainingBudget), [10000000, 10000000, 10000000, 9790000]);
  assert.deepEqual([a.progress.total, a.progress.sold, b.progress.total, b.progress.sold], [8, 1, 12, 1]);
  const hA = (await A.org.get(`/tournaments/${A.tid}/history`)).json;
  const hB = (await B.org.get(`/tournaments/${B.tid}/history`)).json;
  assert.ok(hA.bids.every((x) => x.player.startsWith('Test Player A')) && hA.bids.length === 1);
  assert.ok(hB.bids.every((x) => x.player.startsWith('Test Player B')) && hB.bids.length === 2);
  const auditA = (await A.org.get(`/tournaments/${A.tid}/audit`)).json.entries;
  assert.ok(!JSON.stringify(auditA).includes('Cup B') && !JSON.stringify(auditA).includes('Test Player B'));
  // Pausing A leaves B running.
  await A.org.post(`/tournaments/${A.tid}/auction/pause`);
  const lotB2 = await startLot(B);
  assert.equal((await bid(B.owners[0], B.tid, lotB2.player.id, 200000)).status, 200);
  assert.equal((await view(B)).tournament.status, 'live');
});

test('users of one tournament cannot read or act on another', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { A, B } = await twoTournaments(s);
  const lotB = await startLot(B);
  // Owner and viewer of A, organizer of A: no access to B.
  for (const who of [A.owners[0], A.viewer]) {
    for (const p of ['state', 'players', 'history']) assert.equal((await who.get(`/tournaments/${B.tid}/${p}`)).status, 403, p);
  }
  assert.equal((await bid(A.owners[0], B.tid, lotB.player.id, 500000)).status, 403);
  for (const p of ['state', 'players', 'history', 'audit', 'registrations', 'export/players.csv']) assert.equal((await A.org.get(`/tournaments/${B.tid}/${p}`)).status, 403, p);
  for (const action of ['pause', 'end', 'next', 'sell-now']) assert.equal((await A.org.post(`/tournaments/${B.tid}/auction/${action}`, { reason: 'try it' })).status, 403, action);
  assert.equal((await A.org.patch(`/tournaments/${B.tid}`, { name: 'Taken over' })).status, 403);
  assert.equal((await A.org.patch(`/tournaments/${B.tid}/teams/${B.teamIds[0]}`, { name: 'Mine now' })).status, 403);
  assert.equal((await A.org.patch(`/tournaments/${B.tid}/players/${B.players[5].id}`, { name: 'X' })).status, 403);
  assert.equal((await A.org.post(`/tournaments/${B.tid}/players/import`, { players: [] })).status, 403);
  assert.equal((await A.org.post(`/tournaments/${B.tid}/images`, { kind: 'tournament', image: 'iVBORw0KGgo=' })).status, 403);
  const regsB = s.auction.store.q('SELECT id FROM memberships WHERE tournament_id = ?').all(B.tid);
  assert.equal((await A.org.post(`/tournaments/${B.tid}/registrations/${regsB[0].id}/reject`)).status, 403);
  assert.equal((await view(B)).tournament.name, 'Cup B');
  assert.equal((await view(B)).auction.currentBid, null);
});

test('ids from another tournament never match: teams, players and registrations are scoped', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { A, B } = await twoTournaments(s);
  // A's organizer uses B's ids inside A's own URLs.
  assert.equal((await A.org.patch(`/tournaments/${A.tid}/teams/${B.teamIds[0]}`, { name: 'Stolen' })).status, 404);
  assert.equal((await A.org.patch(`/tournaments/${A.tid}/players/${B.players[0].id}`, { name: 'Stolen' })).status, 404);
  assert.equal((await A.org.del(`/tournaments/${A.tid}/players/${B.players[0].id}`)).status, 404);
  const newOwner = await s.client().register('owner');
  await newOwner.post('/join', { code: A.code, teamName: 'Newcomers' });
  const reg = (await A.org.get(`/tournaments/${A.tid}/registrations`)).json.registrations.find((r) => r.email === newOwner.user.email);
  assert.equal((await A.org.post(`/tournaments/${A.tid}/registrations/${reg.id}/approve`, { teamId: B.teamIds[0] })).status, 400);
  const regB = s.auction.store.q('SELECT id FROM memberships WHERE tournament_id = ? LIMIT 1').get(B.tid);
  assert.equal((await A.org.post(`/tournaments/${A.tid}/registrations/${regB.id}/reject`)).status, 404);
  await startLot(A);
  await A.org.post(`/tournaments/${A.tid}/auction/unsold-now`, { reason: 'move on' });
  assert.equal((await A.org.post(`/tournaments/${A.tid}/auction/next`, { playerId: B.players[0].id })).status, 409);
  assert.equal((await A.org.post(`/tournaments/${A.tid}/auction/reverse-sale`, { playerId: B.players[0].id, reason: 'nope' })).status, 404);
  // An owner of A bidding on B's player through A is refused, and B is untouched.
  const lotA = await startLot(A);
  assert.equal((await bid(A.owners[0], A.tid, B.players[1].id, 100000)).status, 409);
  assert.equal((await bid(A.owners[0], A.tid, lotA.player.id, 100000)).status, 200);
  assert.deepEqual((await view(B)).teams.map((x) => x.remainingBudget), [10000000, 10000000, 10000000, 10000000]);
  // One account can be an owner in A and a viewer in neither: roles come from the database per tournament.
  assert.equal((await A.owners[0].post('/join', { code: B.code, teamName: 'Also B' })).status, 200);
  assert.equal((await A.owners[0].get(`/tournaments/${B.tid}/state`)).status, 403); // pending in B
});

test('Socket.IO rooms are per tournament: members of one never receive the other\'s updates', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { A, B } = await twoTournaments(s);
  const sockA = A.viewer.socket();
  const sockB = B.viewer.socket();
  const sockBOwner = B.owners[0].socket();
  await Promise.all([connected(sockA), connected(sockB), connected(sockBOwner)]);
  assert.equal((await ask(sockA, 'join', { tournamentId: A.tid })).ok, true);
  assert.equal((await ask(sockB, 'join', { tournamentId: B.tid })).ok, true);
  assert.equal((await ask(sockBOwner, 'join', { tournamentId: B.tid })).ok, true);
  // Joining someone else's tournament is refused.
  assert.match((await ask(sockA, 'join', { tournamentId: B.tid })).error, /do not have access/);
  const gotB = [];
  sockB.on('update', (u) => gotB.push(u));
  sockBOwner.on('update', (u) => gotB.push(u));
  const updateA = nextEvent(sockA, 'update');
  const lotA = await startLot(A);
  await bid(A.owners[1], A.tid, lotA.player.id, 100000);
  const u = await updateA;
  assert.equal(u.view.tournament.id, A.tid);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(gotB.length, 0, 'B members got nothing from A');
});
