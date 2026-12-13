// Builds src/auction/demo-players.json, the optional international demonstration dataset, from the
// Cricbuzz API (RapidAPI), so every fact in it comes from the data provider, not from memory.
// Usage: node scripts/build-demo-players.js   (uses RAPIDAPI_KEY from .env; about 2 API calls per player)
// Kept per player: Cricbuzz id, name, international team, date of birth (age is worked out at import
// time), playing role, batting and bowling style. Base price and category are not player facts:
// they come from each tournament's settings when an organizer loads the demo.
process.loadEnvFile();
const fs = require('fs');
const path = require('path');
const { createClient } = require('../src/cricbuzz');

const NAMES = [
  'Virat Kohli', 'Rohit Sharma', 'Jasprit Bumrah', 'Ravindra Jadeja', 'Rishabh Pant', 'Hardik Pandya', 'Shubman Gill',
  'Pat Cummins', 'Steven Smith', 'Travis Head', 'Mitchell Starc', 'Glenn Maxwell',
  'Joe Root', 'Ben Stokes', 'Jos Buttler', 'Jofra Archer',
  'Kane Williamson', 'Trent Boult', 'Babar Azam', 'Shaheen Afridi',
  'Rashid Khan', 'Kagiso Rabada', 'Quinton de Kock', 'Wanindu Hasaranga',
];

const ROLE = { batsman: 'Batsman', bowler: 'Bowler', 'batting allrounder': 'All-rounder', 'bowling allrounder': 'All-rounder', 'wk-batsman': 'Wicketkeeper' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const fetchJson = createClient({ key: process.env.RAPIDAPI_KEY.trim(), maxPerMinute: 25, log: { log() {}, warn: console.warn } });
  const file = path.join(__dirname, '..', 'src', 'auction', 'demo-players.json');
  const write = (players) => fs.writeFileSync(file, `${JSON.stringify({
    source: 'Cricbuzz Cricket API (RapidAPI): stats/v1/player/search and stats/v1/player/{id}',
    fetchedAt: new Date().toISOString().slice(0, 10),
    note: 'Demonstration data only. Ages are calculated from date of birth when loaded. Photos are not included: the provider\'s image host is not publicly reachable.',
    players,
  }, null, 2)}\n`);
  // Resume: players already in the file are kept and not fetched again.
  let players = [];
  try { players = JSON.parse(fs.readFileSync(file, 'utf8')).players || []; } catch { /* first run */ }
  const skipped = [];
  for (const name of NAMES) {
    if (players.some((p) => p.name.toLowerCase() === name.toLowerCase())) continue;
    const found = (await fetchJson(`stats/v1/player/search?plrN=${encodeURIComponent(name)}`)).player || [];
    const hit = found.find((p) => p.name.toLowerCase() === name.toLowerCase()) || found[0];
    if (!hit) { skipped.push(`${name}: not found`); continue; }
    const info = await fetchJson(`stats/v1/player/${hit.id}`);
    const role = ROLE[String(info.role || '').toLowerCase()];
    if (!role || !info.intlTeam || !hit.dob) { skipped.push(`${name}: incomplete data (${info.role}, ${info.intlTeam}, ${hit.dob})`); continue; }
    players.push({
      id: `CB-${hit.id}`, name: info.name, country: info.intlTeam, dob: hit.dob, role,
      battingStyle: info.bat || 'None', bowlingStyle: info.bowl || 'None', cricbuzzRole: info.role,
    });
    write(players);
    console.log(`ok  ${info.name} (${info.intlTeam}, ${info.role})`);
    await sleep(5500); // 2 calls per player: stay under the 25-a-minute cap
  }
  write(players);
  console.log(`\nwrote ${players.length} players; skipped ${skipped.length}${skipped.length ? `:\n  ${skipped.join('\n  ')}` : ''}`);
})().catch((e) => { console.error('failed:', e.message); process.exit(1); });
