// Tournament setup, registrations, datasets, and what each user may see. Every query is scoped to
// one tournament id, and every id that comes from the browser (team, player, registration) is
// looked up together with that tournament id, so ids from another tournament never match.
const crypto = require('crypto');
const { AuctionError, requireReason } = require('./engine');
const { parseAmount, validateDataset } = require('./players');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newJoinCode = () => Array.from(crypto.randomBytes(8), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

const bool = (v) => (v ? 1 : 0);
const str = (v, max, label, { required = true, min = 1 } = {}) => {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (!s && !required) return '';
  if (s.length < min || s.length > max) throw new AuctionError(`${label} must be ${min}–${max} characters.`, 400);
  return s;
};
const int = (v, lo, hi, label, { optional = false } = {}) => {
  if (optional && (v === undefined || v === null || v === '')) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new AuctionError(`${label} must be a whole number from ${lo} to ${hi}.`, 400);
  return n;
};
const money = (v, label, { optional = false, max = 1e11 } = {}) => {
  if (optional && (v === undefined || v === null || v === '')) return null;
  const n = parseAmount(v);
  if (!n || n > max) throw new AuctionError(`${label} must be a positive amount (e.g. 5000000, 50 lakh or 1 crore).`, 400);
  return n;
};

// Settings shared by create and update. `cur` holds current values for a partial update.
function readSettings(body, cur = {}) {
  const has = (k) => body[k] !== undefined;
  const pick = (k, fn) => (has(k) ? fn(body[k]) : cur[k]);
  const s = {
    name: pick('name', (v) => str(v, 80, 'Tournament name', { min: 3 })),
    description: pick('description', (v) => str(v, 500, 'Description', { required: false })),
    initialBudget: pick('initialBudget', (v) => money(v, 'Team budget')),
    defaultBasePrice: pick('defaultBasePrice', (v) => money(v, 'Default base price')),
    minIncrement: pick('minIncrement', (v) => money(v, 'Minimum bid increment')),
    maxIncrement: pick('maxIncrement', (v) => money(v, 'Maximum bid increment', { optional: true })),
    minSquad: pick('minSquad', (v) => int(v, 0, 50, 'Minimum squad size')),
    maxSquad: pick('maxSquad', (v) => int(v, 1, 50, 'Maximum squad size')),
    maxOverseas: pick('maxOverseas', (v) => int(v, 0, 50, 'Maximum overseas players', { optional: true })),
    homeCountry: pick('homeCountry', (v) => str(v, 60, 'Home country', { required: false }) || null),
    categoryLimits: pick('categoryLimits', (v) => {
      const o = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
      if (!o || Object.keys(o).length > 20) throw new AuctionError('Category limits must be an object like { "A": 2 } (at most 20 categories).', 400);
      const out = {};
      for (const [k, n] of Object.entries(o)) out[str(k, 40, 'Category name')] = int(n, 0, 50, `Limit for category ${k}`);
      return out;
    }),
    countdownSeconds: pick('countdownSeconds', (v) => int(v, 5, 120, 'Bid countdown (seconds)')),
    ownerRegistrationOpen: pick('ownerRegistrationOpen', (v) => Boolean(v)),
    viewerAccess: pick('viewerAccess', (v) => {
      if (!['open', 'approval'].includes(v)) throw new AuctionError('Viewer access must be "open" or "approval".', 400);
      return v;
    }),
    ownersSeeTeams: pick('ownersSeeTeams', (v) => Boolean(v)),
    viewersSeeTeams: pick('viewersSeeTeams', (v) => Boolean(v)),
  };
  if (s.maxSquad < Math.max(1, s.minSquad)) throw new AuctionError('Maximum squad size must be at least the minimum squad size.', 400);
  if (s.maxIncrement !== null && s.maxIncrement < s.minIncrement) throw new AuctionError('Maximum bid increment must be at least the minimum increment.', 400);
  if (s.defaultBasePrice > s.initialBudget) throw new AuctionError('The default base price cannot exceed the team budget.', 400);
  if (s.maxOverseas !== null && !s.homeCountry) throw new AuctionError('Set the home country to use an overseas-player limit.', 400);
  return s;
}

const SETTING_COLUMNS = {
  name: 'name', description: 'description', initialBudget: 'initial_budget', defaultBasePrice: 'default_base_price',
  minIncrement: 'min_increment', maxIncrement: 'max_increment', minSquad: 'min_squad', maxSquad: 'max_squad',
  maxOverseas: 'max_overseas', homeCountry: 'home_country', categoryLimits: 'category_limits', countdownSeconds: 'countdown_seconds',
  ownerRegistrationOpen: 'owner_registration_open', viewerAccess: 'viewer_access', ownersSeeTeams: 'owners_see_teams', viewersSeeTeams: 'viewers_see_teams',
};
// Settings that may change after the auction has started (they don't affect money or eligibility).
const ANYTIME = new Set(['name', 'description', 'ownerRegistrationOpen', 'viewerAccess', 'ownersSeeTeams', 'viewersSeeTeams']);
const fromRow = (t) => ({
  name: t.name, description: t.description, initialBudget: t.initial_budget, defaultBasePrice: t.default_base_price,
  minIncrement: t.min_increment, maxIncrement: t.max_increment, minSquad: t.min_squad, maxSquad: t.max_squad,
  maxOverseas: t.max_overseas, homeCountry: t.home_country, categoryLimits: JSON.parse(t.category_limits), countdownSeconds: t.countdown_seconds,
  ownerRegistrationOpen: Boolean(t.owner_registration_open), viewerAccess: t.viewer_access, ownersSeeTeams: Boolean(t.owners_see_teams), viewersSeeTeams: Boolean(t.viewers_see_teams),
});
const toDb = (k, v) => (k === 'categoryLimits' ? JSON.stringify(v) : typeof v === 'boolean' ? bool(v) : v);

function createService({ store, engine, now = Date.now, demoPlayers = [] }) {
  const { q, tx, audit } = store;
  const getT = (tid) => q('SELECT * FROM tournaments WHERE id = ?').get(String(tid || ''));

  // Who is this user in this tournament? 'organizer' | 'owner' | 'viewer' | null (no access).
  function access(tid, user) {
    const t = getT(tid);
    if (!t || !user) return { t, role: null, membership: null };
    if (user.role === 'organizer') return { t, role: t.organizer_id === user.id ? 'organizer' : null, membership: null };
    const m = q('SELECT * FROM memberships WHERE tournament_id = ? AND user_id = ?').get(t.id, user.id);
    const role = m && m.status === 'approved' && m.role === user.role ? m.role : null;
    return { t, role, membership: m || null };
  }

  function requireAccess(tid, user, ...roles) {
    const a = access(tid, user);
    if (!a.t) throw new AuctionError('Tournament not found.', 404);
    if (!a.role) throw new AuctionError(a.membership && a.membership.status === 'pending' ? 'Your request to join this tournament is waiting for the organizer\'s approval.' : 'You do not have access to this tournament.', 403);
    if (roles.length && !roles.includes(a.role)) throw new AuctionError('Your role in this tournament does not allow that.', 403);
    return a;
  }

  // ---------- tournaments ----------
  function createTournament(user, body) {
    if (user.role !== 'organizer') throw new AuctionError('Only organizer accounts can create tournaments.', 403);
    const s = readSettings(body, {
      description: '', maxIncrement: null, maxOverseas: null, homeCountry: null, categoryLimits: {},
      ownerRegistrationOpen: true, viewerAccess: 'approval', ownersSeeTeams: true, viewersSeeTeams: true, countdownSeconds: 15,
    });
    const teamCount = int(body.teamCount, 2, 20, 'Number of teams');
    const names = Array.isArray(body.teamNames) ? body.teamNames : [];
    const teamNames = Array.from({ length: teamCount }, (_, i) => str(names[i] || `Team ${i + 1}`, 60, `Team ${i + 1} name`));
    if (new Set(teamNames.map((n) => n.toLowerCase())).size !== teamNames.length) throw new AuctionError('Team names must be different.', 400);
    const id = crypto.randomUUID();
    tx(() => {
      const cols = Object.values(SETTING_COLUMNS);
      q(`INSERT INTO tournaments (id, organizer_id, join_code, created_at, ${cols.join(', ')}) VALUES (?, ?, ?, ?, ${cols.map(() => '?').join(', ')})`)
        .run(id, user.id, newJoinCode(), now(), ...Object.keys(SETTING_COLUMNS).map((k) => toDb(k, s[k])));
      for (const n of teamNames) q('INSERT INTO teams (tournament_id, name, initial_budget, remaining_budget) VALUES (?, ?, ?, ?)').run(id, n, s.initialBudget, s.initialBudget);
      audit(id, user.id, 'tournament_created', { name: s.name, teams: teamCount }, now());
    });
    return id;
  }

  function updateTournament(tid, user, body) {
    const { t } = requireAccess(tid, user, 'organizer');
    const keys = Object.keys(body).filter((k) => SETTING_COLUMNS[k]);
    if (t.status !== 'setup') {
      const locked = keys.filter((k) => !ANYTIME.has(k));
      if (locked.length) throw new AuctionError(`These settings cannot change once the auction has started: ${locked.join(', ')}.`, 409);
    }
    const s = readSettings(body, fromRow(t));
    tx(() => {
      for (const k of keys) q(`UPDATE tournaments SET ${SETTING_COLUMNS[k]} = ? WHERE id = ?`).run(toDb(k, s[k]), t.id);
      // In setup, a new budget applies to every team (per-team budgets can then be adjusted).
      if (keys.includes('initialBudget') && t.status === 'setup') q('UPDATE teams SET initial_budget = ?, remaining_budget = ? WHERE tournament_id = ?').run(s.initialBudget, s.initialBudget, t.id);
      audit(t.id, user.id, 'settings_changed', { changed: keys }, now());
    });
    engine.emit(t.id, { type: 'settings' });
  }

  function setImage(tid, user, target, url) {
    const { t } = requireAccess(tid, user, 'organizer');
    if (target.kind === 'tournament') q('UPDATE tournaments SET logo = ? WHERE id = ?').run(url, t.id);
    else if (target.kind === 'team') {
      if (!q('UPDATE teams SET logo = ? WHERE id = ? AND tournament_id = ?').run(url, Number(target.id), t.id).changes) throw new AuctionError('Team not found.', 404);
    } else if (target.kind === 'player') {
      assertDatasetEditable(t, target.reason, user);
      if (!q("UPDATE players SET photo = ? WHERE id = ? AND tournament_id = ? AND status IN ('pending', 'unsold')").run(url, Number(target.id), t.id).changes) throw new AuctionError('Player not found, or not editable now.', 404);
    }
    audit(t.id, user.id, 'image_changed', { target: target.kind, id: target.id || null }, now());
    engine.emit(t.id, { type: 'settings' });
  }

  function updateTeam(tid, user, teamId, body) {
    const { t } = requireAccess(tid, user, 'organizer');
    const team = q('SELECT * FROM teams WHERE id = ? AND tournament_id = ?').get(Number(teamId), t.id);
    if (!team) throw new AuctionError('Team not found.', 404);
    tx(() => {
      if (body.name !== undefined) {
        const name = str(body.name, 60, 'Team name');
        if (q('SELECT 1 FROM teams WHERE tournament_id = ? AND lower(name) = lower(?) AND id != ?').get(t.id, name, team.id)) throw new AuctionError('Another team already has that name.', 409);
        q('UPDATE teams SET name = ? WHERE id = ?').run(name, team.id);
      }
      if (body.budget !== undefined) {
        if (t.status !== 'setup') throw new AuctionError('Budgets cannot change once the auction has started.', 409);
        const b = money(body.budget, 'Team budget');
        q('UPDATE teams SET initial_budget = ?, remaining_budget = ? WHERE id = ?').run(b, b, team.id);
      }
      audit(t.id, user.id, 'team_changed', { teamId: team.id, fields: Object.keys(body) }, now());
    });
    engine.emit(t.id, { type: 'settings' });
  }

  // ---------- registrations ----------
  function join(user, body) {
    if (!['owner', 'viewer'].includes(user.role)) throw new AuctionError('Organizer accounts manage tournaments; use an owner or viewer account to join one.', 403);
    const t = q('SELECT * FROM tournaments WHERE join_code = ?').get(String(body.code || '').trim().toUpperCase());
    if (!t) throw new AuctionError('No tournament has that code.', 404);
    if (q('SELECT 1 FROM memberships WHERE tournament_id = ? AND user_id = ?').get(t.id, user.id)) throw new AuctionError('You have already asked to join this tournament.', 409);
    let teamName = null;
    let status = 'pending';
    if (user.role === 'owner') {
      if (!t.owner_registration_open) throw new AuctionError('Owner registration for this tournament is closed.', 409);
      teamName = str(body.teamName, 60, 'Team name', { min: 2 });
    } else if (t.viewer_access === 'open') status = 'approved';
    const details = str(body.details, 300, 'Details', { required: false });
    q('INSERT INTO memberships (tournament_id, user_id, role, status, team_name, details, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(t.id, user.id, user.role, status, teamName, details, now(), status === 'approved' ? now() : null);
    audit(t.id, user.id, 'registration_requested', { role: user.role, teamName, autoApproved: status === 'approved' }, now());
    engine.emit(t.id, { type: 'registrations' });
    return { tournamentId: t.id, status };
  }

  function listRegistrations(tid, user) {
    const { t } = requireAccess(tid, user, 'organizer');
    return q(`SELECT m.id, m.role, m.status, m.team_name AS teamName, m.details, m.team_id AS teamId, m.created_at AS createdAt,
                     u.name, u.email FROM memberships m JOIN users u ON u.id = m.user_id
              WHERE m.tournament_id = ? ORDER BY m.status = 'pending' DESC, m.id`).all(t.id);
  }

  function decide(tid, user, membershipId, approve, teamId) {
    const out = tx(() => {
      const { t } = requireAccess(tid, user, 'organizer');
      const m = q('SELECT * FROM memberships WHERE id = ? AND tournament_id = ?').get(Number(membershipId), t.id);
      if (!m) throw new AuctionError('Registration not found.', 404);
      if (m.status !== 'pending') throw new AuctionError(`This registration was already ${m.status}.`, 409);
      if (!approve) {
        q("UPDATE memberships SET status = 'rejected', decided_at = ? WHERE id = ?").run(now(), m.id);
        audit(t.id, user.id, 'registration_rejected', { membershipId: m.id, userId: m.user_id, role: m.role }, now());
        return { userId: m.user_id };
      }
      let team = null;
      if (m.role === 'owner') {
        if (t.status !== 'setup') throw new AuctionError('Owners can only be approved before the auction starts.', 409);
        team = q('SELECT * FROM teams WHERE id = ? AND tournament_id = ?').get(Number(teamId), t.id);
        if (!team) throw new AuctionError('Choose one of this tournament\'s teams for the owner.', 400);
        if (team.owner_user_id) throw new AuctionError(`${team.name} already has an owner.`, 409);
        q('UPDATE teams SET owner_user_id = ? WHERE id = ?').run(m.user_id, team.id);
      }
      q("UPDATE memberships SET status = 'approved', team_id = ?, decided_at = ? WHERE id = ?").run(team ? team.id : null, now(), m.id);
      audit(t.id, user.id, 'registration_approved', { membershipId: m.id, userId: m.user_id, role: m.role, teamId: team ? team.id : null }, now());
      return { userId: m.user_id };
    });
    engine.emit(tid, { type: 'registrations', userId: out.userId });
  }

  // ---------- players ----------
  function assertDatasetEditable(t, reason, user) {
    if (t.status === 'setup') return null;
    if (t.status === 'paused') return requireReason(reason); // controlled change: logged with its reason
    throw new AuctionError(t.status === 'live' ? 'The player list is frozen while the auction runs. Pause the auction to make a change.' : 'The auction has ended.', 409);
  }

  function importPlayers(tid, user, records, { source = 'custom', mode = 'replace' } = {}) {
    const { t } = requireAccess(tid, user, 'organizer');
    if (t.status !== 'setup') throw new AuctionError('Players can only be imported before the auction starts.', 409);
    if (!['replace', 'append'].includes(mode)) throw new AuctionError('Mode must be replace or append.', 400);
    const hasPlayers = q('SELECT COUNT(*) AS n FROM players WHERE tournament_id = ?').get(t.id).n > 0;
    if (mode === 'append' && hasPlayers && t.dataset_source !== source) {
      throw new AuctionError('Demonstration players and your own players are not mixed: replace the current list instead.', 409);
    }
    const existing = mode === 'append' ? q('SELECT player_code FROM players WHERE tournament_id = ?').all(t.id).map((r) => r.player_code) : [];
    const result = validateDataset(records, existing);
    if (!result.rows.length) throw new AuctionError('There are no players to import.', 400);
    if (result.invalidCount) {
      const err = new AuctionError(`${result.invalidCount} player row(s) have errors. Fix or remove them, then import again.`, 400);
      err.details = result.rows.filter((r) => r.errors.length).slice(0, 100);
      throw err;
    }
    tx(() => {
      if (mode === 'replace') q('DELETE FROM players WHERE tournament_id = ?').run(t.id);
      let order = q('SELECT COALESCE(MAX(order_no), 0) AS n FROM players WHERE tournament_id = ?').get(t.id).n;
      const ins = q(`INSERT INTO players (tournament_id, player_code, name, photo, country, age, role, batting_style, bowling_style, base_price, category, order_no)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const { player: p } of result.rows) ins.run(t.id, p.player_id, p.name, p.photo, p.country, p.age, p.role, p.batting_style, p.bowling_style, p.base_price, p.category, ++order);
      q('UPDATE tournaments SET dataset_source = ? WHERE id = ?').run(source, t.id);
      audit(t.id, user.id, 'players_imported', { count: result.rows.length, mode, source }, now());
    });
    engine.emit(t.id, { type: 'players' });
    return result.rows.length;
  }

  // The international demonstration list, only when the organizer picks it. Base price and category
  // are tournament choices, not player facts: they come from this tournament's settings.
  function loadDemo(tid, user) {
    const { t } = requireAccess(tid, user, 'organizer');
    if (!demoPlayers.length) throw new AuctionError('The demonstration dataset is not available on this server.', 404);
    const ageOn = (dob) => {
      const d = new Date(dob);
      const n = new Date(now());
      return n.getFullYear() - d.getFullYear() - (n < new Date(n.getFullYear(), d.getMonth(), d.getDate()) ? 1 : 0);
    };
    const records = demoPlayers.map((p) => ({
      player_id: p.id, name: p.name, photo: '', country: p.country, age: ageOn(p.dob), role: p.role,
      batting_style: p.battingStyle, bowling_style: p.bowlingStyle, base_price: t.default_base_price, category: 'International',
    }));
    return importPlayers(tid, user, records, { source: 'demo', mode: 'replace' });
  }

  function updatePlayer(tid, user, playerId, body) {
    const { t } = requireAccess(tid, user, 'organizer');
    const reason = assertDatasetEditable(t, body.reason, user);
    const p = q("SELECT * FROM players WHERE id = ? AND tournament_id = ?").get(Number(playerId), t.id);
    if (!p) throw new AuctionError('Player not found.', 404);
    if (!['pending', 'unsold'].includes(p.status)) throw new AuctionError('Sold players and the player on the block cannot be edited.', 409);
    const merged = {
      player_id: p.player_code, name: p.name, photo: p.photo || '', country: p.country, age: p.age, role: p.role,
      batting_style: p.batting_style, bowling_style: p.bowling_style, base_price: p.base_price, category: p.category,
    };
    for (const k of Object.keys(merged)) if (body[k] !== undefined) merged[k] = body[k];
    const others = q('SELECT player_code FROM players WHERE tournament_id = ? AND id != ?').all(t.id, p.id).map((r) => r.player_code);
    const { rows: [row] } = validateDataset([merged], others);
    if (row.errors.length) {
      const err = new AuctionError(row.errors.map((e) => e.message).join(' '), 400);
      err.details = [row];
      throw err;
    }
    const v = row.player;
    q(`UPDATE players SET player_code = ?, name = ?, photo = ?, country = ?, age = ?, role = ?, batting_style = ?, bowling_style = ?, base_price = ?, category = ? WHERE id = ?`)
      .run(v.player_id, v.name, v.photo, v.country, v.age, v.role, v.batting_style, v.bowling_style, v.base_price, v.category, p.id);
    audit(t.id, user.id, 'player_edited', { playerId: p.id, player: v.name, reason }, now());
    engine.emit(t.id, { type: 'players' });
  }

  function removePlayer(tid, user, playerId, reason) {
    const { t } = requireAccess(tid, user, 'organizer');
    const why = assertDatasetEditable(t, reason, user);
    const p = q('SELECT * FROM players WHERE id = ? AND tournament_id = ?').get(Number(playerId), t.id);
    if (!p) throw new AuctionError('Player not found.', 404);
    if (!['pending', 'unsold'].includes(p.status)) throw new AuctionError('Sold players and the player on the block cannot be removed.', 409);
    if (q('SELECT 1 FROM bids WHERE player_id = ?').get(p.id)) throw new AuctionError('This player has bids in the history and cannot be removed; leave them unsold instead.', 409);
    q('DELETE FROM players WHERE id = ?').run(p.id);
    audit(t.id, user.id, 'player_removed', { playerId: p.id, player: p.name, reason: why }, now());
    engine.emit(t.id, { type: 'players' });
  }

  const playerOut = (p) => ({
    id: p.id, playerId: p.player_code, name: p.name, photo: p.photo, country: p.country, age: p.age, role: p.role,
    battingStyle: p.batting_style, bowlingStyle: p.bowling_style, basePrice: p.base_price, category: p.category,
    status: p.status, soldTeamId: p.sold_team_id, soldPrice: p.sold_price,
  });

  function listPlayers(tid, user) {
    const { t } = requireAccess(tid, user);
    return q('SELECT * FROM players WHERE tournament_id = ? ORDER BY order_no, id').all(t.id).map(playerOut);
  }

  // ---------- views ----------
  // The live picture of one tournament, filtered for the user's role and the visibility settings.
  function view(tid, user) {
    const { t, role, membership } = requireAccess(tid, user);
    const a = q('SELECT * FROM auctions WHERE tournament_id = ?').get(t.id) || {};
    const teams = q('SELECT * FROM teams WHERE tournament_id = ? ORDER BY id').all(t.id);
    const sold = q("SELECT * FROM players WHERE tournament_id = ? AND status = 'sold' ORDER BY id").all(t.id);
    const counts = Object.fromEntries(q('SELECT status, COUNT(*) AS n FROM players WHERE tournament_id = ? GROUP BY status').all(t.id).map((r) => [r.status, r.n]));
    const owners = role === 'organizer' ? new Map(q('SELECT tm.id, u.name, u.email FROM teams tm JOIN users u ON u.id = tm.owner_user_id WHERE tm.tournament_id = ?').all(t.id).map((r) => [r.id, r])) : null;
    const myTeamId = role === 'owner' ? membership.team_id : null;
    const seeAll = role === 'organizer' || (role === 'owner' && t.owners_see_teams) || (role === 'viewer' && t.viewers_see_teams);
    const teamOut = (tm) => {
      const squad = sold.filter((p) => p.sold_team_id === tm.id);
      const base = { id: tm.id, name: tm.name, logo: tm.logo, mine: tm.id === myTeamId };
      if (!seeAll && tm.id !== myTeamId) return base;
      const roles = {};
      squad.forEach((p) => { roles[p.role] = (roles[p.role] || 0) + 1; });
      return {
        ...base,
        initialBudget: tm.initial_budget,
        remainingBudget: tm.remaining_budget,
        spent: tm.initial_budget - tm.remaining_budget,
        count: squad.length,
        roles,
        overseas: t.home_country ? squad.filter((p) => p.country.toLowerCase() !== t.home_country.toLowerCase()).length : null,
        squad: squad.map((p) => ({ id: p.id, name: p.name, role: p.role, country: p.country, category: p.category, price: p.sold_price, photo: p.photo })),
        ...(owners && { owner: owners.get(tm.id) ? { name: owners.get(tm.id).name, email: owners.get(tm.id).email } : null }),
      };
    };
    const lotPlayer = a.player_id ? q('SELECT * FROM players WHERE id = ?').get(a.player_id) : null;
    const leader = a.current_team_id ? teams.find((x) => x.id === a.current_team_id) : null;
    const recentBids = q(`SELECT b.id, b.amount, b.created_at AS at, b.lot_no AS lotNo, b.team_id AS teamId, tm.name AS team, p.name AS player
                          FROM bids b JOIN teams tm ON tm.id = b.team_id JOIN players p ON p.id = b.player_id
                          WHERE b.tournament_id = ? ORDER BY b.id DESC LIMIT 15`).all(t.id);
    return {
      serverNow: now(),
      role,
      tournament: {
        id: t.id, name: t.name, description: t.description, logo: t.logo, status: t.status, datasetSource: t.dataset_source,
        ...(role === 'organizer' && { joinCode: t.join_code }),
        settings: fromRow(t),
      },
      auction: {
        lotNo: a.lot_no || 0,
        player: lotPlayer ? playerOut(lotPlayer) : null,
        currentBid: a.current_bid ?? null,
        leader: leader ? { id: leader.id, name: leader.name, logo: leader.logo } : null,
        endsAt: a.ends_at ?? null,
        pausedRemainingMs: a.paused_remaining_ms ?? null,
        nextMinBid: lotPlayer ? (a.current_bid === null || a.current_bid === undefined ? lotPlayer.base_price : a.current_bid + t.min_increment) : null,
      },
      progress: { total: Object.values(counts).reduce((x, y) => x + y, 0), sold: counts.sold || 0, unsold: counts.unsold || 0, pending: counts.pending || 0, onBlock: counts.on_block || 0 },
      teams: teams.map(teamOut),
      myTeamId,
      recentBids,
      pendingRegistrations: role === 'organizer' ? q("SELECT COUNT(*) AS n FROM memberships WHERE tournament_id = ? AND status = 'pending'").get(t.id).n : undefined,
    };
  }

  function history(tid, user) {
    const { t, role, membership } = requireAccess(tid, user);
    const bids = q(`SELECT b.id, b.lot_no AS lotNo, b.amount, b.created_at AS at, b.team_id AS teamId, tm.name AS team, p.id AS playerId, p.name AS player
                    FROM bids b JOIN teams tm ON tm.id = b.team_id JOIN players p ON p.id = b.player_id
                    WHERE b.tournament_id = ? ORDER BY b.id DESC LIMIT 2000`).all(t.id);
    const results = q(`SELECT id, action, details, created_at AS at FROM audit_logs WHERE tournament_id = ?
                       AND action IN ('player_sold', 'player_unsold', 'sale_reversed', 'lot_withdrawn') ORDER BY id DESC LIMIT 2000`).all(t.id)
      .map((r) => ({ ...r, details: JSON.parse(r.details) }));
    return { bids, results, myTeamId: role === 'owner' ? membership.team_id : null };
  }

  function auditLog(tid, user) {
    const { t } = requireAccess(tid, user, 'organizer');
    return q(`SELECT l.id, l.action, l.details, l.created_at AS at, u.name AS user FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id
              WHERE l.tournament_id = ? ORDER BY l.id DESC LIMIT 5000`).all(t.id).map((r) => ({ ...r, details: JSON.parse(r.details) }));
  }

  function myTournaments(user) {
    if (user.role === 'organizer') {
      return q("SELECT id, name, status, join_code AS joinCode, logo, 'organizer' AS role, 'approved' AS membership FROM tournaments WHERE organizer_id = ? ORDER BY created_at DESC").all(user.id);
    }
    return q(`SELECT t.id, t.name, t.status, t.logo, m.role, m.status AS membership, m.team_name AS teamName
              FROM memberships m JOIN tournaments t ON t.id = m.tournament_id WHERE m.user_id = ? ORDER BY m.id DESC`).all(user.id);
  }

  function exportResults(tid, user) {
    const { t } = requireAccess(tid, user, 'organizer');
    const teams = new Map(q('SELECT id, name FROM teams WHERE tournament_id = ?').all(t.id).map((r) => [r.id, r.name]));
    const players = q('SELECT * FROM players WHERE tournament_id = ? ORDER BY sold_team_id IS NULL, sold_team_id, order_no').all(t.id);
    const teamRows = q('SELECT * FROM teams WHERE tournament_id = ? ORDER BY id').all(t.id);
    return {
      players: [['Player ID', 'Player Name', 'Role', 'Country', 'Category', 'Base Price', 'Status', 'Team', 'Sold Price'],
        ...players.map((p) => [p.player_code, p.name, p.role, p.country, p.category, p.base_price, p.status, teams.get(p.sold_team_id) || '', p.sold_price ?? ''])],
      teams: [['Team', 'Initial Budget', 'Spent', 'Remaining Budget', 'Players'],
        ...teamRows.map((tm) => [tm.name, tm.initial_budget, tm.initial_budget - tm.remaining_budget, tm.remaining_budget, players.filter((p) => p.sold_team_id === tm.id && p.status === 'sold').length])],
      name: t.name,
    };
  }

  // Users whose view the socket layer computes: one approved viewer stands for all viewers (their views are
  // identical: nothing user-specific is in a viewer's view), and each approved owner gets their own.
  const firstViewer = (tid) => q("SELECT u.id, u.name, u.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tournament_id = ? AND m.role = 'viewer' AND m.status = 'approved' LIMIT 1").get(tid);
  const owners = (tid) => q("SELECT u.id, u.name, u.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tournament_id = ? AND m.role = 'owner' AND m.status = 'approved'").all(tid);

  return {
    firstViewer, owners, access, requireAccess, createTournament, updateTournament, setImage, updateTeam, join, listRegistrations, decide,
    importPlayers, loadDemo, updatePlayer, removePlayer, listPlayers, view, history, auditLog, myTournaments, exportResults,
  };
}

module.exports = { createService };
