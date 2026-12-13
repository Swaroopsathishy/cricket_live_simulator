// Safe backup of the auction data while the app runs: a consistent copy of the SQLite database
// (Node's built-in online backup) plus the uploaded images, into backups/auction-<time>/.
// Usage: npm run backup   (restore steps: README, "Cricket auction" > Running it)
try { process.loadEnvFile(); } catch { /* no .env: use real environment variables */ } // only for AUCTION_DB_PATH
const fs = require('fs');
const path = require('path');
const { DatabaseSync, backup } = require('node:sqlite');

(async () => {
  const dbFile = process.env.AUCTION_DB_PATH || path.join(__dirname, '..', 'data', 'auction.db');
  if (!fs.existsSync(dbFile)) throw new Error(`No auction database at ${dbFile}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(__dirname, '..', 'backups', `auction-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });

  const src = new DatabaseSync(dbFile, { readOnly: true });
  await backup(src, path.join(dir, 'auction.db'));
  src.close();
  const uploads = path.join(path.dirname(dbFile), 'uploads');
  if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(dir, 'uploads'), { recursive: true });

  // Check the copy before calling it a backup.
  const copy = new DatabaseSync(path.join(dir, 'auction.db'), { readOnly: true });
  const ok = copy.prepare('PRAGMA integrity_check').get().integrity_check;
  const n = (t) => copy.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const summary = `${n('tournaments')} tournaments, ${n('users')} users, ${n('players')} players, ${n('bids')} bids`;
  copy.close();
  if (ok !== 'ok') throw new Error(`Backup failed its integrity check: ${ok}`);
  const images = fs.existsSync(path.join(dir, 'uploads')) ? fs.readdirSync(path.join(dir, 'uploads')).length : 0;
  console.log(`Backup written to ${dir}\n${summary}, ${images} images. Integrity check: ok.`);
})().catch((err) => { console.error(`Backup failed: ${err.message}`); process.exit(1); });
