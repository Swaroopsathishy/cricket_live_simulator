// HTTP API of the auction system, mounted at /api/auction. Every route works out the user from the
// session cookie and the user's role in the tournament from the database: role, tournament, team
// and budget values sent by the browser are never trusted.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { hashPassword, verifyPassword, DUMMY_HASH } = require('./auth');
const { AuctionError } = require('./engine');
const { parseDataset, validateDataset, toCsv, TEMPLATE_CSV } = require('./players');

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_DATASET_BYTES = 5 * 1024 * 1024;
// Images are recognised by their first bytes, never by the name or type the browser claims.
function imageType(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}
const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

// limits: requests a minute per IP for sign-up/log-in (brute-force guard) and for the rest of the API.
function createRoutes({ store, auth, service, engine, uploadsDir, rateLimit, limits = {}, now = Date.now, onLogout = () => {} }) {
  const { q, audit } = store;
  const r = express.Router();
  const authLimit = rateLimit({ max: limits.auth || 10, onLimit: () => {} });
  const apiLimit = rateLimit({ max: limits.api || 600, onLimit: () => {} });

  r.use(apiLimit);
  r.use(express.json({ limit: '8mb' }));

  // Writes must be same-origin JSON: a cross-site form cannot send application/json, and a browser
  // sends an Origin header we can check. Together with SameSite=Strict cookies this blocks CSRF.
  r.use((req, res, next) => {
    if (['GET', 'HEAD'].includes(req.method)) return next();
    if (!req.is('application/json')) return res.status(415).json({ error: 'Send JSON.' });
    const origin = req.get('origin');
    if (origin && origin !== `${req.protocol}://${req.get('host')}`) return res.status(403).json({ error: 'Cross-site request refused.' });
    next();
  });

  r.use((req, res, next) => {
    req.user = auth.userFromCookie(req.headers.cookie);
    next();
  });
  const login = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please log in.' }));

  const wrap = (fn) => (req, res) => {
    try {
      const out = fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (err) {
      if (err instanceof AuctionError) return res.status(err.status).json({ error: err.message, ...(err.details && { details: err.details }) });
      console.error('[auction]', err);
      res.status(500).json({ error: 'Unexpected server error.' });
    }
  };

  // ---------- accounts ----------
  r.post('/register', authLimit, wrap((req, res) => {
    const { name, email, password, role } = req.body || {};
    if (!['organizer', 'owner', 'viewer'].includes(role)) throw new AuctionError('Choose organizer, owner or viewer.', 400);
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (cleanName.length < 2 || cleanName.length > 60) throw new AuctionError('Name must be 2–60 characters.', 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 120) throw new AuctionError('Enter a valid email address.', 400);
    if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw new AuctionError('Password must be 8–200 characters.', 400);
    if (q('SELECT 1 FROM users WHERE email = ?').get(cleanEmail)) throw new AuctionError('An account with this email already exists.', 409);
    const { lastInsertRowid: id } = q('INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(cleanEmail, cleanName, hashPassword(password), role, now());
    audit(null, Number(id), 'user_registered', { role }, now());
    auth.setCookie(req, res, auth.createSession(Number(id)));
    res.status(201);
    return { user: { id: Number(id), name: cleanName, email: cleanEmail, role } };
  }));

  r.post('/login', authLimit, wrap((req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const u = q('SELECT * FROM users WHERE email = ?').get(email);
    const ok = verifyPassword(password, u ? u.password_hash : DUMMY_HASH) && Boolean(u);
    if (!ok) throw new AuctionError('Wrong email or password.', 401);
    auth.setCookie(req, res, auth.createSession(u.id));
    return { user: { id: u.id, name: u.name, email: u.email, role: u.role } };
  }));

  r.post('/logout', wrap((req, res) => {
    auth.endSession(req.headers.cookie);
    auth.clearCookie(req, res);
    if (req.user) onLogout(req.user.id);
    return { ok: true };
  }));

  r.get('/me', login, wrap((req) => ({ user: req.user, tournaments: service.myTournaments(req.user) })));

  // ---------- tournaments ----------
  r.post('/tournaments', login, wrap((req, res) => {
    res.status(201);
    return { id: service.createTournament(req.user, req.body || {}) };
  }));
  r.patch('/tournaments/:id', login, wrap((req) => { service.updateTournament(req.params.id, req.user, req.body || {}); return { ok: true }; }));
  r.patch('/tournaments/:id/teams/:teamId', login, wrap((req) => { service.updateTeam(req.params.id, req.user, req.params.teamId, req.body || {}); return { ok: true }; }));
  r.get('/tournaments/:id/state', login, wrap((req) => service.view(req.params.id, req.user)));
  r.get('/tournaments/:id/players', login, wrap((req) => ({ players: service.listPlayers(req.params.id, req.user) })));
  r.get('/tournaments/:id/history', login, wrap((req) => service.history(req.params.id, req.user)));
  r.get('/tournaments/:id/audit', login, wrap((req) => ({ entries: service.auditLog(req.params.id, req.user) })));
  r.get('/tournaments/:id/registrations', login, wrap((req) => ({ registrations: service.listRegistrations(req.params.id, req.user) })));
  r.post('/tournaments/:id/registrations/:mid/approve', login, wrap((req) => { service.decide(req.params.id, req.user, req.params.mid, true, req.body?.teamId); return { ok: true }; }));
  r.post('/tournaments/:id/registrations/:mid/reject', login, wrap((req) => { service.decide(req.params.id, req.user, req.params.mid, false); return { ok: true }; }));
  r.post('/join', login, wrap((req) => service.join(req.user, req.body || {})));

  r.get('/tournaments/:id/export/:kind.csv', login, wrap((req, res) => {
    const data = service.exportResults(req.params.id, req.user);
    if (!['players', 'teams'].includes(req.params.kind)) throw new AuctionError('Not found.', 404);
    const file = `${data.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'auction'}-${req.params.kind}.csv`;
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' });
    res.send(`﻿${toCsv(data[req.params.kind])}`);
  }));

  // ---------- players ----------
  r.get('/template.csv', (req, res) => {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="players-template.csv"' });
    res.send(TEMPLATE_CSV);
  });

  // Parse and validate a file without saving anything: the organizer reviews and edits the rows first.
  r.post('/tournaments/:id/players/preview', login, wrap((req) => {
    service.requireAccess(req.params.id, req.user, 'organizer');
    const { format, content, mode } = req.body || {};
    if (typeof content !== 'string' || !content) throw new AuctionError('Choose a file to upload.', 400);
    const bytes = format === 'xlsx' ? Math.floor(content.length * 0.75) : Buffer.byteLength(content);
    if (bytes > MAX_DATASET_BYTES) throw new AuctionError('The file is larger than 5 MB.', 413);
    let records;
    try {
      records = parseDataset(format, content);
    } catch (err) {
      throw new AuctionError(err.message, 400);
    }
    // Adding to the current list: IDs already in the tournament are duplicates too (as the import will say).
    const existing = mode === 'append' ? q('SELECT player_code FROM players WHERE tournament_id = ?').all(req.params.id).map((x) => x.player_code) : [];
    return validateDataset(records, existing);
  }));

  r.post('/tournaments/:id/players/import', login, wrap((req) => {
    const players = req.body?.players;
    if (!Array.isArray(players)) throw new AuctionError('Send the reviewed players as a list.', 400);
    if (players.length > 2000) throw new AuctionError('At most 2000 players per import.', 400);
    return { imported: service.importPlayers(req.params.id, req.user, players, { source: 'custom', mode: req.body.mode || 'replace' }) };
  }));
  r.post('/tournaments/:id/players/demo', login, wrap((req) => ({ imported: service.loadDemo(req.params.id, req.user) })));
  r.patch('/tournaments/:id/players/:pid', login, wrap((req) => { service.updatePlayer(req.params.id, req.user, req.params.pid, req.body || {}); return { ok: true }; }));
  r.delete('/tournaments/:id/players/:pid', login, wrap((req) => { service.removePlayer(req.params.id, req.user, req.params.pid, req.body?.reason); return { ok: true }; }));

  // ---------- images ----------
  function saveImage(base64) {
    const buf = Buffer.from(String(base64 || '').replace(/^data:[^,]*,/, ''), 'base64');
    if (!buf.length) throw new AuctionError('Choose an image.', 400);
    if (buf.length > MAX_IMAGE_BYTES) throw new AuctionError('Images can be at most 2 MB.', 413);
    const ext = imageType(buf);
    if (!ext) throw new AuctionError('Only PNG, JPEG and WebP images are accepted.', 415);
    const name = `${crypto.randomUUID()}.${ext}`;
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, name), buf);
    return `/api/auction/files/${name}`;
  }
  r.post('/tournaments/:id/images', login, wrap((req) => {
    service.requireAccess(req.params.id, req.user, 'organizer');
    const { kind, targetId, image, reason } = req.body || {};
    if (!['tournament', 'team', 'player'].includes(kind)) throw new AuctionError('Unknown image target.', 400);
    const url = saveImage(image);
    try {
      service.setImage(req.params.id, req.user, { kind, id: targetId, reason }, url);
    } catch (err) {
      fs.rmSync(path.join(uploadsDir, path.basename(url)), { force: true }); // rejected target: don't leave the file behind
      throw err;
    }
    return { url };
  }));

  // Uploaded images, for signed-in users only. Names are random UUIDs; nothing else in the folder is served.
  r.get('/files/:name', login, (req, res) => {
    const m = /^([a-f0-9-]{36})\.(png|jpg|webp)$/.exec(req.params.name);
    if (!m) return res.status(404).json({ error: 'Not found.' });
    const file = path.join(uploadsDir, req.params.name);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'Not found.' });
    res.set({ 'Content-Type': MIME[m[2]], 'Cache-Control': 'private, max-age=86400', 'Content-Disposition': 'inline' });
    res.sendFile(file);
  });

  // ---------- auction control (organizer) ----------
  const control = {
    start: (req) => engine.start(req.params.id, req.user),
    pause: (req) => engine.pause(req.params.id, req.user),
    resume: (req) => engine.resume(req.params.id, req.user),
    end: (req) => engine.end(req.params.id, req.user),
    next: (req) => engine.next(req.params.id, req.user, req.body?.playerId),
    'sell-now': (req) => engine.sellNow(req.params.id, req.user, req.body?.reason),
    'unsold-now': (req) => engine.unsoldNow(req.params.id, req.user, req.body?.reason),
    withdraw: (req) => engine.withdraw(req.params.id, req.user, req.body?.reason),
    'reverse-sale': (req) => engine.reverseSale(req.params.id, req.user, req.body?.playerId, req.body?.reason),
    'reauction-unsold': (req) => ({ requeued: engine.reauctionUnsold(req.params.id, req.user) }),
  };
  r.post('/tournaments/:id/auction/:action', login, wrap((req) => {
    const fn = control[req.params.action];
    if (!fn) throw new AuctionError('Unknown auction action.', 404);
    service.requireAccess(req.params.id, req.user, 'organizer');
    return { ok: true, result: fn(req) ?? null };
  }));

  // Bids normally arrive over Socket.IO; this route runs the same engine check, for clients without sockets.
  r.post('/tournaments/:id/bid', login, wrap((req) => {
    service.requireAccess(req.params.id, req.user, 'owner');
    return { ok: true, bid: engine.placeBid(req.params.id, req.user, { playerId: req.body?.playerId, amount: req.body?.amount }) };
  }));

  r.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  return r;
}

module.exports = { createRoutes };
