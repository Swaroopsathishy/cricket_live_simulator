// Player datasets: parse CSV, JSON or Excel (.xlsx) into rows, map their columns, validate every field.
// No spreadsheet library: an .xlsx file is a zip of XML files, which Node's zlib can read. This avoids
// the npm "xlsx" package, whose published versions carry unfixed security advisories.
const zlib = require('zlib');

const MAX_PLAYERS = 2000;
const ROLES = ['Batsman', 'Bowler', 'All-rounder', 'Wicketkeeper'];
const FIELDS = ['player_id', 'name', 'photo', 'country', 'age', 'role', 'batting_style', 'bowling_style', 'base_price', 'category'];
const TEMPLATE_HEADERS = ['Player ID', 'Player Name', 'Photo URL', 'Country', 'Age', 'Playing Role', 'Batting Style', 'Bowling Style', 'Base Price', 'Player Category'];

// Header spellings we accept, after lower-casing and dropping everything but letters and digits.
const HEADER = {
  playerid: 'player_id', id: 'player_id', playercode: 'player_id',
  playername: 'name', name: 'name', player: 'name',
  photourl: 'photo', photo: 'photo', photograph: 'photo', photographurl: 'photo', image: 'photo', imageurl: 'photo',
  country: 'country', nationality: 'country',
  age: 'age',
  playingrole: 'role', role: 'role',
  battingstyle: 'batting_style', batting: 'batting_style',
  bowlingstyle: 'bowling_style', bowling: 'bowling_style',
  baseprice: 'base_price', base: 'base_price', price: 'base_price',
  playercategory: 'category', category: 'category',
};

// ---------- CSV ----------
function parseCsv(text) {
  const s = String(text).replace(/^﻿/, '');
  const firstLine = s.slice(0, s.search(/\r?\n|$/));
  const sep = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => String(v).trim() !== ''));
}

// ---------- XLSX (zip + XML) ----------
const MAX_UNZIPPED = 30 * 1024 * 1024; // zip-bomb guard

function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This is not a valid .xlsx file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('This .xlsx file is damaged.');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(name)) continue;
    total += size;
    if (total > MAX_UNZIPPED) throw new Error('This .xlsx file is too large once unpacked.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 0) files.set(name, data.toString('utf8'));
    else if (method === 8) files.set(name, zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED }).toString('utf8'));
    else throw new Error('This .xlsx file uses an unsupported compression.');
  }
  return files;
}

const xmlText = (s) => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
  const map = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  if (map[e.toLowerCase()]) return map[e.toLowerCase()];
  const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});
const allText = (xml) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1])).join('');
const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1];

// Rows of the first worksheet, as arrays of strings.
function parseXlsx(buf) {
  const files = readZip(buf);
  const workbook = files.get('xl/workbook.xml');
  const rels = files.get('xl/_rels/workbook.xml.rels') || '';
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const firstSheet = workbook && workbook.match(/<sheet\b[^>]*>/);
  if (firstSheet) {
    const rid = attr(firstSheet[0], 'r:id');
    const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, 'Id') === rid);
    const target = rel && attr(rel, 'Target');
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  }
  const sheet = files.get(sheetPath);
  if (!sheet) throw new Error('No worksheet was found in this .xlsx file.');
  const shared = [...(files.get('xl/sharedStrings.xml') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => allText(m[1]));
  const rows = [];
  for (const rowMatch of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(c[1], 'r') || '';
      const letters = (ref.match(/^[A-Z]+/) || [''])[0];
      const col = letters ? [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
      const type = attr(c[1], 't');
      const body = c[2] || '';
      const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = allText(body);
      else if (v !== undefined) value = xmlText(v);
      row[col] = value;
    }
    rows.push(Array.from(row, (x) => x ?? ''));
  }
  return rows.filter((r) => r.some((v) => String(v).trim() !== ''));
}

// ---------- shared ----------
// Rows (first one = headers) -> objects keyed by our field names. Unknown columns are ignored.
function rowsToRecords(rows) {
  if (!rows.length) throw new Error('The file has no rows.');
  const keys = rows[0].map((h) => HEADER[String(h).toLowerCase().replace(/[^a-z0-9]/g, '')] || null);
  const missing = FIELDS.filter((f) => f !== 'photo' && !keys.includes(f));
  if (missing.length) throw new Error(`Missing column(s): ${missing.join(', ')}. Download the template to see the expected columns.`);
  return rows.slice(1).map((r) => {
    const rec = {};
    keys.forEach((k, i) => { if (k) rec[k] = r[i] ?? ''; });
    return rec;
  });
}

function parseDataset(format, content) {
  let records;
  if (format === 'csv') records = rowsToRecords(parseCsv(content));
  else if (format === 'xlsx') records = rowsToRecords(parseXlsx(Buffer.from(String(content), 'base64')));
  else if (format === 'json') {
    let data;
    try { data = JSON.parse(content); } catch { throw new Error('The JSON file is not valid JSON.'); }
    const list = Array.isArray(data) ? data : data && Array.isArray(data.players) ? data.players : null;
    if (!list) throw new Error('The JSON file must be an array of players, or { "players": [...] }.');
    records = list.map((o) => {
      const rec = {};
      for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) {
        const f = HEADER[k.toLowerCase().replace(/[^a-z0-9]/g, '')];
        if (f) rec[f] = v;
      }
      return rec;
    });
  } else throw new Error('Format must be csv, xlsx or json.');
  if (records.length > MAX_PLAYERS) throw new Error(`At most ${MAX_PLAYERS} players per import.`);
  return records;
}

// "20,00,000", "2000000", "20 lakh", "20L", "1.5 Cr", "50k" -> rupees as an integer.
function parseAmount(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : null;
  const m = String(v ?? '').trim().toLowerCase().replace(/[₹,\s]/g, '').match(/^(\d+(?:\.\d+)?)(k|l|lakh|lakhs|lac|lacs|cr|crore|crores)?$/);
  if (!m) return null;
  const mult = { k: 1e3, l: 1e5, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, cr: 1e7, crore: 1e7, crores: 1e7 }[m[2]] || 1;
  const n = Math.round(Number(m[1]) * mult);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizeRole(v) {
  const s = String(v ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (['batsman', 'batter', 'batsmen', 'bat'].includes(s)) return 'Batsman';
  if (['bowler', 'bowl'].includes(s)) return 'Bowler';
  if (['allrounder', 'battingallrounder', 'bowlingallrounder', 'ar'].includes(s)) return 'All-rounder';
  if (['wicketkeeper', 'wk', 'keeper', 'wkbatsman', 'wicketkeeperbatsman', 'wicketkeeperbatter'].includes(s)) return 'Wicketkeeper';
  return null;
}

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());

// Validates one record. Returns { player, errors: [{ field, message }] }.
function validatePlayer(rec) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const need = (field, label, max) => {
    const v = text(rec[field]);
    if (!v) err(field, `${label} is missing.`);
    else if (v.length > max) err(field, `${label} is longer than ${max} characters.`);
    return v;
  };
  const player = {
    player_id: need('player_id', 'Player ID', 40),
    name: need('name', 'Player name', 80),
    photo: text(rec.photo) || null,
    country: need('country', 'Country', 60),
    age: null,
    role: null,
    batting_style: need('batting_style', 'Batting style', 40),
    bowling_style: need('bowling_style', 'Bowling style', 40),
    base_price: null,
    category: need('category', 'Category', 40),
  };
  if (player.player_id && !/^[A-Za-z0-9._-]+$/.test(player.player_id)) err('player_id', 'Player ID may only use letters, digits, ".", "_" and "-".');
  const age = text(rec.age);
  if (!age) err('age', 'Age is missing.');
  else if (!/^\d{1,2}$/.test(age) || Number(age) < 8 || Number(age) > 70) err('age', 'Age must be a whole number from 8 to 70.');
  else player.age = Number(age);
  const roleText = text(rec.role);
  player.role = normalizeRole(roleText);
  if (!roleText) err('role', 'Playing role is missing.');
  else if (!player.role) err('role', `Playing role must be one of: ${ROLES.join(', ')}.`);
  const priceText = text(rec.base_price);
  player.base_price = parseAmount(rec.base_price);
  if (!priceText) err('base_price', 'Base price is missing.');
  else if (!player.base_price) err('base_price', 'Base price must be a positive amount, e.g. 200000, 2,00,000 or 2 lakh.');
  if (player.photo && (!/^https:\/\/[^\s"'<>]+$/i.test(player.photo) || player.photo.length > 500)) {
    if (!/^\/api\/auction\/files\/[a-f0-9-]+\.(png|jpg|webp)$/.test(player.photo)) err('photo', 'Photo must be an https:// link (or upload a photo after importing).');
  }
  return { player, errors };
}

// Validates a whole dataset: per-row errors plus duplicate Player IDs (within the file and, when
// given, against IDs already in the tournament).
function validateDataset(records, existingIds = []) {
  const counts = new Map();
  for (const r of records) {
    const id = text(r.player_id).toLowerCase();
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const existing = new Set(existingIds.map((x) => String(x).toLowerCase()));
  const rows = records.map((rec, i) => {
    const { player, errors } = validatePlayer(rec);
    const id = player.player_id.toLowerCase();
    if (id && counts.get(id) > 1) errors.push({ field: 'player_id', message: `Duplicate Player ID "${player.player_id}" in this file.` });
    if (id && existing.has(id)) errors.push({ field: 'player_id', message: `Player ID "${player.player_id}" already exists in this tournament.` });
    return { row: i + 1, player, errors };
  });
  return { rows, validCount: rows.filter((r) => !r.errors.length).length, invalidCount: rows.filter((r) => r.errors.length).length };
}

const csvCell = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows) => `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

const TEMPLATE_CSV = toCsv([
  TEMPLATE_HEADERS,
  ['EXAMPLE-1', 'Example row - replace or delete', '', 'India', '24', 'Batsman', 'Right-hand bat', 'Right-arm off-break', '2 lakh', 'A'],
]);

module.exports = { parseCsv, parseXlsx, parseDataset, parseAmount, validatePlayer, validateDataset, normalizeRole, toCsv, ROLES, MAX_PLAYERS, TEMPLATE_CSV };
