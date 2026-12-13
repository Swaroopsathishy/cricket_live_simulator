// Accounts, sessions, registrations and role permissions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, setupTournament, startLot, bid } = require('./helpers');

test('organizer, owner and viewer can register and log in; passwords are hashed; cookie is HttpOnly + SameSite=Strict', async (t) => {
  const s = await startServer();
  t.after(s.close);
  for (const role of ['organizer', 'owner', 'viewer']) {
    const c = await s.client().register(role, `login-${role}`);
    assert.equal(c.user.role, role);
    const cookie = (await s.client().post('/login', { email: `login-${role}@example.com`, password: 'correct horse 1' }));
    assert.equal(cookie.status, 200);
    assert.equal(cookie.json.user.role, role);
    assert.match(cookie.setCookie[0], /HttpOnly/i);
    assert.match(cookie.setCookie[0], /SameSite=Strict/i);
    const me = await c.get('/me');
    assert.equal(me.json.user.role, role);
    assert.equal(me.json.user.password_hash, undefined);
  }
  const stored = s.auction.store.q('SELECT password_hash FROM users').all();
  assert.ok(stored.every((r) => r.password_hash.startsWith('scrypt$') && !r.password_hash.includes('correct horse')));
});

test('login rejects wrong passwords and unknown emails the same way; logout ends the session', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const c = await s.client().register('owner', 'logout-user');
  const wrong = await s.client().post('/login', { email: 'logout-user@example.com', password: 'nope nope nope' });
  const unknown = await s.client().post('/login', { email: 'nobody@example.com', password: 'nope nope nope' });
  assert.deepEqual([wrong.status, unknown.status], [401, 401]);
  assert.equal(wrong.json.error, unknown.json.error);
  assert.equal((await c.post('/logout')).status, 200);
  assert.equal((await c.get('/me')).status, 401);
});

test('registration validation: role must be one of three, email unique, password length', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const c = s.client();
  assert.equal((await c.post('/register', { name: 'Admin', email: 'a@example.com', password: 'correct horse 1', role: 'admin' })).status, 400);
  assert.equal((await c.post('/register', { name: 'Short', email: 'b@example.com', password: 'short', role: 'owner' })).status, 400);
  assert.equal((await c.post('/register', { name: 'Ok', email: 'c@example.com', password: 'correct horse 1', role: 'owner' })).status, 201);
  assert.equal((await s.client().post('/register', { name: 'Dup', email: 'C@example.com', password: 'correct horse 1', role: 'viewer' })).status, 409);
});

test('writes must be same-origin JSON (CSRF protection)', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const form = await fetch(`${s.base}/api/auction/register`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'role=organizer' });
  assert.equal(form.status, 415);
  const cross = await s.client().post('/register', { name: 'X', email: 'x@example.com', password: 'correct horse 1', role: 'owner' }, { Origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
});

test('owner registration: pending until approved, no access meanwhile; approval assigns a team; rejection blocks', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { teams: 2, viewer: false });
  const late = await s.client().register('owner');
  const joined = await late.post('/join', { code: ctx.code, teamName: 'Late Lions', details: 'phone 000' });
  assert.equal(joined.json.status, 'pending');
  const denied = await late.get(`/tournaments/${ctx.tid}/state`);
  assert.equal(denied.status, 403);
  assert.match(denied.json.error, /waiting for the organizer/);
  // Another owner cannot approve anyone.
  const regs = (await ctx.org.get(`/tournaments/${ctx.tid}/registrations`)).json.registrations;
  const mine = regs.find((r) => r.email === late.user.email);
  assert.equal(mine.teamName, 'Late Lions');
  assert.equal((await ctx.owners[0].post(`/tournaments/${ctx.tid}/registrations/${mine.id}/approve`, { teamId: ctx.teamIds[0] })).status, 403);
  // Both teams already have owners: approval needs a free team.
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/registrations/${mine.id}/approve`, { teamId: ctx.teamIds[0] })).status, 409);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/registrations/${mine.id}/reject`)).status, 200);
  assert.equal((await late.get(`/tournaments/${ctx.tid}/state`)).status, 403);
  assert.equal((await late.post('/join', { code: ctx.code, teamName: 'Again' })).status, 409);
});

test('owner approval assigns exactly the chosen team; owner sees own team, budget and nothing to control', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { teams: 3 });
  const [o1] = ctx.owners;
  const view = (await o1.get(`/tournaments/${ctx.tid}/state`)).json;
  assert.equal(view.role, 'owner');
  assert.equal(view.myTeamId, ctx.teamIds[0]);
  const mine = view.teams.find((x) => x.mine);
  assert.equal(mine.remainingBudget, 1000000);
  assert.equal(view.tournament.joinCode, undefined); // organizer-only
  for (const action of ['start', 'pause', 'resume', 'end', 'next', 'reauction-unsold']) {
    assert.equal((await o1.post(`/tournaments/${ctx.tid}/auction/${action}`)).status, 403, action);
  }
  assert.equal((await o1.patch(`/tournaments/${ctx.tid}`, { countdownSeconds: 60 })).status, 403);
  assert.equal((await o1.patch(`/tournaments/${ctx.tid}/teams/${ctx.teamIds[0]}`, { budget: 99999999 })).status, 403);
  assert.equal((await o1.patch(`/tournaments/${ctx.tid}/players/${ctx.players[0].id}`, { name: 'Changed' })).status, 403);
  assert.equal((await o1.get(`/tournaments/${ctx.tid}/registrations`)).status, 403);
  assert.equal((await o1.get(`/tournaments/${ctx.tid}/audit`)).status, 403);
});

test('viewer is strictly read-only: can watch, cannot bid, control, edit or approve', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const lot = await startLot(ctx);
  const v = ctx.viewer;
  const view = await v.get(`/tournaments/${ctx.tid}/state`);
  assert.equal(view.status, 200);
  assert.equal(view.json.role, 'viewer');
  assert.equal(view.json.auction.player.id, lot.player.id);
  assert.equal((await v.get(`/tournaments/${ctx.tid}/players`)).status, 200);
  assert.equal((await v.get(`/tournaments/${ctx.tid}/history`)).status, 200);
  assert.equal((await bid(v, ctx.tid, lot.player.id, 100000)).status, 403);
  for (const action of ['pause', 'end', 'next', 'sell-now', 'unsold-now']) assert.equal((await v.post(`/tournaments/${ctx.tid}/auction/${action}`)).status, 403);
  assert.equal((await v.patch(`/tournaments/${ctx.tid}`, { name: 'Hacked' })).status, 403);
  assert.equal((await v.get(`/tournaments/${ctx.tid}/registrations`)).status, 403);
  assert.equal((await v.post(`/tournaments/${ctx.tid}/players/import`, { players: [] })).status, 403);
  assert.equal((await v.post('/tournaments', { name: 'Mine', teamCount: 2 })).status, 403);
  assert.equal((await v.get(`/tournaments/${ctx.tid}/export/players.csv`)).status, 403);
});

test('viewer access: "approval" waits for the organizer, "open" lets viewers in at once', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { viewer: false });
  const v1 = await s.client().register('viewer');
  assert.equal((await v1.post('/join', { code: ctx.code })).json.status, 'pending');
  assert.equal((await v1.get(`/tournaments/${ctx.tid}/state`)).status, 403);
  await ctx.org.patch(`/tournaments/${ctx.tid}`, { viewerAccess: 'open' });
  const v2 = await s.client().register('viewer');
  assert.equal((await v2.post('/join', { code: ctx.code })).json.status, 'approved');
  assert.equal((await v2.get(`/tournaments/${ctx.tid}/state`)).status, 200);
});

test('visibility settings: owners and viewers see other teams\' budgets and squads only when allowed', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s, { settings: { ownersSeeTeams: false, viewersSeeTeams: false } });
  const ownerView = (await ctx.owners[0].get(`/tournaments/${ctx.tid}/state`)).json;
  assert.equal(ownerView.teams.find((x) => x.mine).remainingBudget, 1000000);
  assert.equal(ownerView.teams.find((x) => !x.mine).remainingBudget, undefined);
  const viewerView = (await ctx.viewer.get(`/tournaments/${ctx.tid}/state`)).json;
  assert.ok(viewerView.teams.every((x) => x.remainingBudget === undefined && x.name));
  const orgView = (await ctx.org.get(`/tournaments/${ctx.tid}/state`)).json;
  assert.ok(orgView.teams.every((x) => x.remainingBudget === 1000000 && x.owner));
});

test('tournament creation validates settings and creates the teams with their budgets', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const org = await s.client().register('organizer');
  const bad = await org.post('/tournaments', { name: 'X', teamCount: 1, initialBudget: 100 });
  assert.equal(bad.status, 400);
  const r = await org.post('/tournaments', {
    name: 'Village Premier League', description: 'Local T20', teamCount: 4, teamNames: ['Red', 'Blue', 'Green', 'Gold'],
    initialBudget: '50 lakh', defaultBasePrice: '20000', minIncrement: '5000', maxIncrement: '1 lakh', minSquad: 11, maxSquad: 15,
    maxOverseas: 2, homeCountry: 'India', categoryLimits: { A: 3 }, countdownSeconds: 20,
  });
  assert.equal(r.status, 201);
  const st = (await org.get(`/tournaments/${r.json.id}/state`)).json;
  assert.deepEqual(st.teams.map((x) => [x.name, x.initialBudget, x.remainingBudget]), [['Red', 5000000, 5000000], ['Blue', 5000000, 5000000], ['Green', 5000000, 5000000], ['Gold', 5000000, 5000000]]);
  assert.equal(st.tournament.settings.maxIncrement, 100000);
  assert.match(st.tournament.joinCode, /^[A-Z2-9]{8}$/);
  // Per-team budget adjustment before the auction.
  assert.equal((await org.patch(`/tournaments/${r.json.id}/teams/${st.teams[0].id}`, { budget: '60 lakh' })).status, 200);
  assert.equal((await org.get(`/tournaments/${r.json.id}/state`)).json.teams[0].remainingBudget, 6000000);
});
