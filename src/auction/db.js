// SQLite storage for the auction system, using Node's built-in node:sqlite (no native dependency).
// Every write that must be consistent (bids, sales, approvals) runs inside tx(): one BEGIN IMMEDIATE
// transaction, executed synchronously, so two requests can never interleave inside it.
// shortcut: one SQLite file, one server process; for several instances move to PostgreSQL (see README).
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('organizer', 'owner', 'viewer')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tournaments (
  id TEXT PRIMARY KEY,
  organizer_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  logo TEXT,
  join_code TEXT NOT NULL UNIQUE,
  initial_budget INTEGER NOT NULL,
  default_base_price INTEGER NOT NULL,
  min_increment INTEGER NOT NULL,
  max_increment INTEGER,
  min_squad INTEGER NOT NULL,
  max_squad INTEGER NOT NULL,
  max_overseas INTEGER,
  home_country TEXT,
  category_limits TEXT NOT NULL DEFAULT '{}',
  countdown_seconds INTEGER NOT NULL,
  owner_registration_open INTEGER NOT NULL DEFAULT 1,
  viewer_access TEXT NOT NULL DEFAULT 'approval' CHECK (viewer_access IN ('open', 'approval')),
  owners_see_teams INTEGER NOT NULL DEFAULT 1,
  viewers_see_teams INTEGER NOT NULL DEFAULT 1,
  dataset_source TEXT CHECK (dataset_source IN ('custom', 'demo')),
  status TEXT NOT NULL DEFAULT 'setup' CHECK (status IN ('setup', 'live', 'paused', 'ended')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  logo TEXT,
  owner_user_id INTEGER REFERENCES users(id),
  initial_budget INTEGER NOT NULL,
  remaining_budget INTEGER NOT NULL CHECK (remaining_budget >= 0),
  UNIQUE (tournament_id, owner_user_id)
);
CREATE TABLE IF NOT EXISTS players (
  id INTEGER PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  player_code TEXT NOT NULL,
  name TEXT NOT NULL,
  photo TEXT,
  country TEXT NOT NULL,
  age INTEGER NOT NULL,
  role TEXT NOT NULL,
  batting_style TEXT NOT NULL,
  bowling_style TEXT NOT NULL,
  base_price INTEGER NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'on_block', 'sold', 'unsold')),
  sold_team_id INTEGER REFERENCES teams(id),
  sold_price INTEGER,
  order_no INTEGER NOT NULL,
  UNIQUE (tournament_id, player_code)
);
-- Owner and viewer registrations; an approved one is the user's membership of that tournament.
CREATE TABLE IF NOT EXISTS memberships (
  id INTEGER PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'viewer')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  team_name TEXT,
  details TEXT NOT NULL DEFAULT '',
  team_id INTEGER REFERENCES teams(id),
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  UNIQUE (tournament_id, user_id)
);
-- The live auction state of each tournament: the player on the block, the highest bid, the countdown.
CREATE TABLE IF NOT EXISTS auctions (
  tournament_id TEXT PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
  lot_no INTEGER NOT NULL DEFAULT 0,
  player_id INTEGER REFERENCES players(id),
  current_bid INTEGER,
  current_team_id INTEGER REFERENCES teams(id),
  ends_at INTEGER,
  paused_remaining_ms INTEGER,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS bids (
  id INTEGER PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  lot_no INTEGER NOT NULL,
  player_id INTEGER NOT NULL REFERENCES players(id),
  team_id INTEGER NOT NULL REFERENCES teams(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  player_id INTEGER NOT NULL REFERENCES players(id),
  team_id INTEGER NOT NULL REFERENCES teams(id),
  price INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  reversed_at INTEGER
);
-- Auction events and audit records in one append-only log: who did what, when, in which tournament.
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY,
  tournament_id TEXT REFERENCES tournaments(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_players_t ON players (tournament_id, status, order_no);
CREATE INDEX IF NOT EXISTS idx_bids_t ON bids (tournament_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_t ON audit_logs (tournament_id, id);
CREATE INDEX IF NOT EXISTS idx_members_u ON memberships (user_id);
`;

function openDb(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const cache = new Map();
  const q = (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };
  let depth = 0;
  // Runs fn in one transaction; nested calls join the outer one.
  const tx = (fn) => {
    if (depth) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      depth--;
    }
  };
  const audit = (tournamentId, userId, action, details = {}, now = Date.now()) =>
    q('INSERT INTO audit_logs (tournament_id, user_id, action, details, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(tournamentId, userId, action, JSON.stringify(details), now);
  return { db, q, tx, audit, close: () => db.close() };
}

module.exports = { openDb };
