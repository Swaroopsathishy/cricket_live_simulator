// Test harness: the real app (Live Cricket + auction) on a random port, an in-memory database, and a
// fake clock whose timers only fire when a test advances it, so countdowns are tested exactly.
const os = require('os');
const path = require('path');
const fs = require('fs');
const { io: connect } = require('socket.io-client');
const { createApp, rateLimit } = require('../../src/app');
const { createAuction } = require('../../src/auction');

function fakeClock(start = Date.now()) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => t,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: (id) => timers.delete(id),
    // Move time forward, firing due timers in order.
    advance(ms) {
      const target = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = target;
    },
    pending: () => timers.size,
  };
  return clock;
}

// opts.dbFile: a database file (to test restarts); opts.clock: share one fake clock across restarts.
async function startServer(opts = {}) {
  const clock = opts.clock || fakeClock();
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auction-uploads-'));
  const auction = createAuction({
    dbFile: opts.dbFile || ':memory:', uploadsDir, rateLimit, limits: { auth: 10_000, api: 100_000 },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, demoFile: path.join(__dirname, '..', '..', 'src', 'auction', 'demo-players.json'),
  });
  const app = createApp({ fetchJson: null, log: { error() {}, warn() {} }, mount: (a) => a.use('/api/auction', auction.router) });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  auction.attach(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];

  // An HTTP client that keeps its session cookie, like one browser.
  function client() {
    let cookie = '';
    const call = async (method, p, body, headers = {}) => {
      const res = await fetch(base + (p.startsWith('/api') ? p : `/api/auction${p}`), {
        method,
        headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.getSetCookie();
      for (const c of set) if (c.startsWith('lc_session=')) cookie = c.split(';')[0];
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, json, text, headers: res.headers, setCookie: set };
    };
    const c = {
      get: (p, h) => call('GET', p, undefined, h),
      post: (p, b = {}, h) => call('POST', p, b, h),
      patch: (p, b = {}) => call('PATCH', p, b),
      del: (p, b = {}) => call('DELETE', p, b),
      cookie: () => cookie,
      async register(role, name = `${role}-${Math.random().toString(36).slice(2, 8)}`) {
        const r = await call('POST', '/register', { name, email: `${name}@example.com`, password: 'correct horse 1', role });
        if (r.status !== 201) throw new Error(`register failed: ${r.text}`);
        c.user = r.json.user;
        return c;
      },
      // A Socket.IO connection carrying this client's cookie.
      socket(extraHeaders = {}) {
        const s = connect(base, { transports: ['websocket'], extraHeaders: { ...(cookie && { cookie }), ...extraHeaders }, reconnection: false, forceNew: true });
        sockets.push(s);
        return s;
      },
    };
    return c;
  }

  return { uploadsDir,
    base, clock, auction, client,
    async close() {
      sockets.forEach((s) => s.close());
      auction.close();
      await new Promise((r) => server.close(r));
      fs.rmSync(uploadsDir, { recursive: true, force: true });
    },
  };
}

// Emit and wait for the acknowledgement.
const ask = (socket, event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));
const connected = (socket) => new Promise((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('connect_error', reject);
});
const nextEvent = (socket, event, ms = 2000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`no ${event} within ${ms} ms`)), ms);
  socket.once(event, (x) => { clearTimeout(t); resolve(x); });
});

const csv = (rows) => rows.map((r) => r.join(',')).join('\n');
const HEAD = ['Player ID', 'Player Name', 'Photo URL', 'Country', 'Age', 'Playing Role', 'Batting Style', 'Bowling Style', 'Base Price', 'Player Category'];
// Test players with obviously made-up names: they stand for an organizer's own dataset.
const playerRows = (n, { prefix = 'P', base = 100000, country = 'India' } = {}) => Array.from({ length: n }, (_, i) => [
  `${prefix}${i + 1}`, `Test Player ${prefix}${i + 1}`, '', country, String(20 + (i % 15)),
  ['Batsman', 'Bowler', 'All-rounder', 'Wicketkeeper'][i % 4], 'Right-hand bat', 'Right-arm medium', String(base), 'A',
]);

// A ready tournament: organizer, N teams with approved owners, one approved viewer, players imported.
async function setupTournament(s, opts = {}) {
  const {
    teams = 2, players = playerRows(6), settings = {}, viewer = true,
  } = opts;
  const org = await s.client().register('organizer');
  const created = await org.post('/tournaments', {
    name: opts.name || 'Test Cup', teamCount: teams, initialBudget: 1000000, defaultBasePrice: 100000,
    minIncrement: 10000, minSquad: 0, maxSquad: 10, countdownSeconds: 10, ...settings,
  });
  if (created.status !== 201) throw new Error(`create failed: ${created.text}`);
  const tid = created.json.id;
  const preview = await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content: csv([HEAD, ...players]) });
  const imported = await org.post(`/tournaments/${tid}/players/import`, { players: preview.json.rows.map((r) => r.player) });
  if (imported.status !== 200) throw new Error(`import failed: ${imported.text}`);
  const state = await org.get(`/tournaments/${tid}/state`);
  const code = state.json.tournament.joinCode;
  const teamIds = state.json.teams.map((t) => t.id);
  const regs = async () => (await org.get(`/tournaments/${tid}/registrations`)).json.registrations;
  const owners = [];
  for (let i = 0; i < teams; i++) {
    const o = await s.client().register('owner');
    await o.post('/join', { code, teamName: `Owner Team ${i + 1}` });
    const reg = (await regs()).find((r) => r.email === o.user.email);
    const ok = await org.post(`/tournaments/${tid}/registrations/${reg.id}/approve`, { teamId: teamIds[i] });
    if (ok.status !== 200) throw new Error(`approve failed: ${ok.text}`);
    o.teamId = teamIds[i];
    owners.push(o);
  }
  let v = null;
  if (viewer) {
    v = await s.client().register('viewer');
    await v.post('/join', { code });
    const reg = (await regs()).find((r) => r.email === v.user.email);
    await org.post(`/tournaments/${tid}/registrations/${reg.id}/approve`, {});
  }
  const playerList = (await org.get(`/tournaments/${tid}/players`)).json.players;
  return { org, owners, viewer: v, tid, code, teamIds, players: playerList };
}

// Start the auction and put the first (or a given) player on the block.
async function startLot(ctx, playerId) {
  const { org, tid } = ctx;
  const st = (await org.get(`/tournaments/${tid}/state`)).json.tournament.status;
  if (st === 'setup') {
    const r = await org.post(`/tournaments/${tid}/auction/start`);
    if (r.status !== 200) throw new Error(r.text);
  }
  const n = await org.post(`/tournaments/${tid}/auction/next`, playerId ? { playerId } : {});
  if (n.status !== 200) throw new Error(n.text);
  return (await org.get(`/tournaments/${tid}/state`)).json.auction;
}

const bid = (owner, tid, playerId, amount) => owner.post(`/tournaments/${tid}/bid`, { playerId, amount });

module.exports = { startServer, setupTournament, startLot, bid, ask, connected, nextEvent, csv, HEAD, playerRows, fakeClock };
