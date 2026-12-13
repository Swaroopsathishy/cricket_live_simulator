// Player datasets: CSV, Excel and JSON import, validation, duplicates, demo data, freezing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, setupTournament, startLot, csv, HEAD, playerRows } = require('./helpers');
const { parseCsv, parseAmount, validateDataset, normalizeRole } = require('../../src/auction/players');

async function freshTournament(s) {
  const org = await s.client().register('organizer');
  const r = await org.post('/tournaments', { name: 'Import Cup', teamCount: 2, initialBudget: 1000000, defaultBasePrice: 50000, minIncrement: 5000, minSquad: 0, maxSquad: 10, countdownSeconds: 10 });
  return { org, tid: r.json.id };
}

test('CSV import: preview, then confirm; quoted fields, lakh amounts and role spellings are understood', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { org, tid } = await freshTournament(s);
  const content = `${HEAD.join(',')}\r\nC1,"Last, First",,India,22,batter,Right-hand bat,None,2 lakh,A\r\nC2,Second Player,https://example.com/c2.png,Sri Lanka,31,Wicket-keeper,Left-hand bat,None,"1,50,000",B\r\n`;
  const preview = await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.validCount, 2);
  assert.deepEqual(preview.json.rows.map((r) => [r.player.name, r.player.role, r.player.base_price]), [['Last, First', 'Batsman', 200000], ['Second Player', 'Wicketkeeper', 150000]]);
  assert.equal((await org.get(`/tournaments/${tid}/players`)).json.players.length, 0); // preview saves nothing
  const imp = await org.post(`/tournaments/${tid}/players/import`, { players: preview.json.rows.map((r) => r.player) });
  assert.deepEqual(imp.json, { imported: 2 });
  const list = (await org.get(`/tournaments/${tid}/players`)).json.players;
  assert.equal(list[1].photo, 'https://example.com/c2.png');
  assert.equal((await org.get(`/tournaments/${tid}/state`)).json.tournament.datasetSource, 'custom');
});

test('Excel (.xlsx) import from a file written by a real spreadsheet library', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { org, tid } = await freshTournament(s);
  const content = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'players.xlsx')).toString('base64');
  const preview = await org.post(`/tournaments/${tid}/players/preview`, { format: 'xlsx', content });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.invalidCount, 0, JSON.stringify(preview.json.rows.map((r) => r.errors)));
  assert.deepEqual(preview.json.rows.map((r) => [r.player.player_id, r.player.name, r.player.role, r.player.age, r.player.base_price]), [
    ['X1', 'Excel Player One', 'Batsman', 21, 150000],
    ['X2', 'Excel Player Two & Co <b>', 'Wicketkeeper', 30, 200000],
    ['X3', 'Excel Player Three', 'All-rounder', 19, 150000],
  ]);
  const imp = await org.post(`/tournaments/${tid}/players/import`, { players: preview.json.rows.map((r) => r.player) });
  assert.equal(imp.json.imported, 3);
  const bad = await org.post(`/tournaments/${tid}/players/preview`, { format: 'xlsx', content: Buffer.from('not a zip file at all, just text').toString('base64') });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /not a valid \.xlsx/);
});

test('JSON import: an array or { players: [...] }, with flexible keys', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { org, tid } = await freshTournament(s);
  const data = { players: [{ 'Player ID': 'J1', 'Player Name': 'Json One', Country: 'India', Age: 25, 'Playing Role': 'Bowler', 'Batting Style': 'Right-hand bat', 'Bowling Style': 'Right-arm fast', 'Base Price': 120000, 'Player Category': 'B' }] };
  const preview = await org.post(`/tournaments/${tid}/players/preview`, { format: 'json', content: JSON.stringify(data) });
  assert.equal(preview.json.validCount, 1);
  assert.equal((await org.post(`/tournaments/${tid}/players/import`, { players: preview.json.rows.map((r) => r.player) })).json.imported, 1);
  assert.equal((await org.post(`/tournaments/${tid}/players/preview`, { format: 'json', content: '{oops' })).status, 400);
});

test('invalid player data: missing values, bad role, age and price, bad photo link, missing columns', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { org, tid } = await freshTournament(s);
  const rows = [
    HEAD,
    ['B1', '', '', 'India', '22', 'Batsman', 'Right-hand bat', 'None', '100000', 'A'],
    ['B2', 'No Role', '', 'India', '22', 'Captain', 'Right-hand bat', 'None', '100000', 'A'],
    ['B3', 'Bad Age', '', 'India', 'twenty', 'Bowler', 'Right-hand bat', 'None', '100000', 'A'],
    ['B4', 'Bad Price', '', 'India', '22', 'Bowler', 'Right-hand bat', 'None', '-5', 'A'],
    ['B5', 'Bad Photo', 'javascript:alert(1)', 'India', '22', 'Bowler', 'Right-hand bat', 'None', '100000', 'A'],
    ['B 6', 'Bad Id', '', '', '22', 'Bowler', 'Right-hand bat', 'None', '100000', 'A'],
    ['B7', 'Fine Player', '', 'India', '22', 'Bowler', 'Right-hand bat', 'None', '100000', 'A'],
  ];
  const p = (await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content: csv(rows) })).json;
  assert.deepEqual([p.validCount, p.invalidCount], [1, 6]);
  const fields = p.rows.map((r) => r.errors.map((e) => e.field).sort().join('+'));
  assert.deepEqual(fields, ['name', 'role', 'age', 'base_price', 'photo', 'country+player_id', '']);
  // The server re-validates on import: invalid rows are refused, nothing is saved.
  const imp = await org.post(`/tournaments/${tid}/players/import`, { players: p.rows.map((r) => r.player) });
  assert.equal(imp.status, 400);
  assert.equal(imp.json.details.length, 6);
  assert.equal((await org.get(`/tournaments/${tid}/players`)).json.players.length, 0);
  // Removing the invalid rows (as the preview screen does) makes the import succeed.
  assert.equal((await org.post(`/tournaments/${tid}/players/import`, { players: p.rows.filter((r) => !r.errors.length).map((r) => r.player) })).json.imported, 1);
  const noCols = await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content: 'Name,Age\nA,20' });
  assert.equal(noCols.status, 400);
  assert.match(noCols.json.error, /Missing column/);
});

test('duplicate Player IDs are detected within a file and against an existing list', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { org, tid } = await freshTournament(s);
  const rows = playerRows(3);
  rows[2][0] = 'p1'; // same as P1, different case
  const p = (await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content: csv([HEAD, ...rows]) })).json;
  assert.equal(p.invalidCount, 2);
  assert.ok(p.rows[0].errors[0].message.includes('Duplicate'));
  await org.post(`/tournaments/${tid}/players/import`, { players: validateDataset(playerRows(2).map((r) => Object.fromEntries(['player_id', 'name', 'photo', 'country', 'age', 'role', 'batting_style', 'bowling_style', 'base_price', 'category'].map((k, i) => [k, r[i]])))).rows.map((r) => r.player) });
  const again = await org.post(`/tournaments/${tid}/players/import`, { mode: 'append', players: [{ player_id: 'P2', name: 'X', country: 'India', age: 20, role: 'Bowler', batting_style: 'R', bowling_style: 'R', base_price: 1000, category: 'A' }] });
  assert.equal(again.status, 400);
  assert.match(JSON.stringify(again.json.details), /already exists/);
  // The preview says the same before the organizer confirms, but only when adding to the list.
  const two = csv([HEAD, ...playerRows(2)]);
  const appendPreview = (await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content: two, mode: 'append' })).json;
  assert.equal(appendPreview.invalidCount, 2);
  assert.match(appendPreview.rows[1].errors[0].message, /already exists/);
  assert.equal((await org.post(`/tournaments/${tid}/players/preview`, { format: 'csv', content: two, mode: 'replace' })).json.invalidCount, 0);
});

test('demo dataset is optional, chosen explicitly, and never mixed with custom players', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { org, tid } = await freshTournament(s);
  const demo = await org.post(`/tournaments/${tid}/players/demo`);
  assert.equal(demo.status, 200, demo.text);
  const list = (await org.get(`/tournaments/${tid}/players`)).json.players;
  assert.ok(list.length >= 10);
  assert.ok(list.every((p) => p.basePrice === 50000 && p.category === 'International')); // tournament choices, not player facts
  assert.equal((await org.get(`/tournaments/${tid}/state`)).json.tournament.datasetSource, 'demo');
  const mix = await org.post(`/tournaments/${tid}/players/import`, { mode: 'append', players: [{ player_id: 'L1', name: 'Local', country: 'India', age: 20, role: 'Bowler', batting_style: 'R', bowling_style: 'R', base_price: 1000, category: 'A' }] });
  assert.equal(mix.status, 409);
  const replace = await org.post(`/tournaments/${tid}/players/import`, { mode: 'replace', players: [{ player_id: 'L1', name: 'Local', country: 'India', age: 20, role: 'Bowler', batting_style: 'R', bowling_style: 'R', base_price: 1000, category: 'A' }] });
  assert.equal(replace.json.imported, 1);
  assert.equal((await org.get(`/tournaments/${tid}/players`)).json.players.length, 1);
  assert.equal((await org.get(`/tournaments/${tid}/state`)).json.tournament.datasetSource, 'custom');
});

test('players can be edited and removed before the auction; frozen while live; changed only with a reason while paused', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const [p1, p2, p3] = ctx.players;
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}/players/${p3.id}`, { name: 'Renamed Player', base_price: '1.5 lakh' })).status, 200);
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}/players/${p3.id}`, { role: 'Umpire' })).status, 400);
  assert.equal((await ctx.org.del(`/tournaments/${ctx.tid}/players/${p2.id}`)).status, 200);
  await startLot(ctx, p1.id);
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}/players/${p3.id}`, { name: 'Live Edit' })).status, 409);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/players/import`, { players: [] })).status, 409);
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/auction/pause`)).status, 200);
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}/players/${p3.id}`, { name: 'Paused Edit' })).status, 400); // no reason
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}/players/${p3.id}`, { name: 'Paused Edit', reason: 'Spelling fixed' })).status, 200);
  assert.equal((await ctx.org.patch(`/tournaments/${ctx.tid}/players/${p1.id}`, { name: 'On Block', reason: 'try' })).status, 409); // on the block
  const audit = (await ctx.org.get(`/tournaments/${ctx.tid}/audit`)).json.entries;
  assert.ok(audit.some((e) => e.action === 'player_edited' && e.details.reason === 'Spelling fixed'));
  const p = (await ctx.org.get(`/tournaments/${ctx.tid}/players`)).json.players.find((x) => x.id === p3.id);
  assert.deepEqual([p.name, p.basePrice], ['Paused Edit', 150000]);
});

test('template CSV, amount parser and CSV parser edge cases', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const tpl = await fetch(`${s.base}/api/auction/template.csv`);
  const text = await tpl.text();
  assert.match(tpl.headers.get('content-disposition'), /players-template\.csv/);
  assert.equal(parseCsv(text)[0].join('|'), HEAD.join('|'));
  assert.deepEqual(['2000000', '20,00,000', '20 lakh', '20L', '0.2 Cr', '50k', '₹ 1,00,000', '0', '-1', 'abc'].map(parseAmount), [2000000, 2000000, 2000000, 2000000, 2000000, 50000, 100000, null, null, null]);
  assert.deepEqual(parseCsv('a;b\n1;"x;y"'), [['a', 'b'], ['1', 'x;y']]);
  assert.deepEqual(parseCsv('a,b\n"he said ""hi""",2\n\n'), [['a', 'b'], ['he said "hi"', '2']]);
  assert.deepEqual(['batter', 'BOWLER', 'All Rounder', 'wk', 'umpire'].map(normalizeRole), ['Batsman', 'Bowler', 'All-rounder', 'Wicketkeeper', null]);
});

test('uploaded photos: images only (checked by content), 2 MB cap, served only to signed-in users', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const ctx = await setupTournament(s);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
  const up = await ctx.org.post(`/tournaments/${ctx.tid}/images`, { kind: 'player', targetId: ctx.players[0].id, image: png });
  assert.equal(up.status, 200, up.text);
  assert.match(up.json.url, /^\/api\/auction\/files\/[a-f0-9-]{36}\.png$/);
  const html = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/images`, { kind: 'tournament', image: html })).status, 415);
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2.1 * 1024 * 1024)]).toString('base64');
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/images`, { kind: 'tournament', image: big })).status, 413);
  assert.equal((await ctx.owners[0].post(`/tournaments/${ctx.tid}/images`, { kind: 'tournament', image: png })).status, 403);
  const got = await ctx.viewer.get(up.json.url.replace('/api/auction', ''));
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(s.base + up.json.url)).status, 401);
  assert.equal((await ctx.org.get('/files/..%2F..%2Fserver.js')).status, 404);
  assert.equal((await ctx.org.get('/files/..%5C..%5C.env')).status, 404);
  // A valid image for a target that doesn't exist is refused, and its file is not left on disk.
  const before = fs.readdirSync(s.uploadsDir).length;
  assert.equal((await ctx.org.post(`/tournaments/${ctx.tid}/images`, { kind: 'player', targetId: 999999, image: png })).status, 404);
  assert.equal(fs.readdirSync(s.uploadsDir).length, before);
});
