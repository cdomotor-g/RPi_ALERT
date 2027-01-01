'use strict';
// MegaNet's station register on the Pi (lib/stations.js): the frequencies its
// stations use, for a stick's channels to be offered from.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Stations, buildIndex, slotNames, NEAR_KM } = require('../lib/stations');

const DOC = { stations: [
  { id: 'a_rptr', name: 'A Repeater', lat: -27.33, lon: 152.76, repeater: { rx_mhz: 151.5, tx_mhz: 151.5 },
    frequencies: [{ rx_mhz: 151.5375, tx_mhz: 151.5375, label: 'Link to Ipswich' }, { rx_mhz: 152.25, tx_mhz: 152.25, label: 'Seqwater data' }] },
  { id: 'b_rptr', name: 'B Repeater', lat: -27.9, lon: 152.3, repeater: { rx_mhz: 151.5, tx_mhz: 151.95 } },
  { id: 'far_rptr', name: 'Far Repeater', lat: -19.25, lon: 146.8, repeater: { rx_mhz: 152.4, tx_mhz: 152.4 } },
  { id: 'far_two', name: 'Far Two', lat: -19.3, lon: 146.7, repeater: { rx_mhz: 152.4, tx_mhz: 152.4 } },
  { id: 'base', name: 'A Base', lat: -27.47, lon: 153.02, frequencies: [{ rx_mhz: 151.5, label: 'Heard on, per a map' }] },
  { id: 'odd', name: 'Odd', repeater: { rx_mhz: 'x', tx_mhz: 4000 } },
] };

test('the frequencies the stations use: who sends and who listens, what for, the nearest first', () => {
  const idx = buildIndex(DOC);
  assert.equal(idx.v, 5);
  assert.deepEqual(idx.freqs.map(f => f[0]), [151500000, 151537500, 151950000, 152250000, 152400000], 'every pair, and nothing that is not a frequency');
  const s = new Stations({ dataDir: os.tmpdir(), log: console, getUrls: () => [] });
  s.index = idx;
  let f = s.frequencies();
  assert.deepEqual(f.map(x => [x.freqHz, x.tx, x.rx, x.near]), [[151500000, 1, 3, null], [152400000, 2, 2, null], [151537500, 1, 1, null], [152250000, 1, 1, null], [151950000, 1, 0, null]],
    'with no location, the most used first');
  assert.deepEqual(f[0].labels, [], 'a pair only listened to says nothing of what it is for');
  assert.deepEqual(f.find(x => x.freqHz === 151537500).labels, ['Link to Ipswich']);
  // Near Brisbane: what is used within NEAR_KM first, then the nearest.
  f = s.frequencies({ lat: -27.47, lon: 153.02 });
  assert.equal(NEAR_KM, 150);
  assert.deepEqual(f.map(x => [x.freqHz, x.near]), [[151500000, 3], [151537500, 1], [152250000, 1], [151950000, 1], [152400000, 0]]);
  assert.deepEqual(f[0].stations.map(w => [w.name, w.km, w.tx, w.rx]), [['A Base', 0, false, true], ['A Repeater', 30, true, true], ['B Repeater', 86, false, true]]);
  assert.ok(f[4].km > 1000, 'Townsville\'s channel is a long way off');
});

test('an index from before it held the frequencies is used, and fetched again at once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-st-'));
  const old = buildIndex(DOC);
  delete old.v; delete old.freqs;
  fs.writeFileSync(path.join(dir, 'stations-index.json'), JSON.stringify(old));
  const s = new Stations({ dataDir: dir, log: console, getUrls: () => [] }).load();
  assert.equal(s.index.count, DOC.stations.length);
  assert.equal(s.fetchedAt, 0, 'due now');
  assert.deepEqual(s.frequencies(), []);
  fs.writeFileSync(path.join(dir, 'stations-index.json'), JSON.stringify(buildIndex(DOC)));
  assert.ok(new Stations({ dataDir: dir, log: console, getUrls: () => [] }).load().fetchedAt > 0);
});

test('an ALERT2 transmitter by its ID: the station that has it, else the slot sheet, else its number', () => {
  const names = slotNames([
    { alert2_id: 700, site: 'Sheet Hill', station_id: null }, { alert2_id: 700, site: 'Sheet Hill again', station_id: null },
    { alert2_id: 701, site: 'As the sheet calls it', station_id: 'b_rptr' }, { alert2_id: 702, site: '  ', station_id: null }, { alert2_id: 'x', site: 'No number' }, null,
  ]);
  assert.deepEqual(names, { 700: ['Sheet Hill', null], 701: ['As the sheet calls it', 'b_rptr'] });
  const s = new Stations({ dataDir: os.tmpdir(), log: console, getUrls: () => [] });
  s.index = buildIndex({ stations: DOC.stations.concat({ id: 'two', name: 'Two AL', alert2_station_id: 800 }) });
  s.slots = names;
  assert.deepEqual(s.alert2(800), { id: 800, name: 'Two AL', station: 'two' });
  assert.deepEqual(s.alert2(701), { id: 701, name: 'B Repeater', station: 'b_rptr' }, 'a slot of a station in the register goes by the register\'s name');
  assert.deepEqual([700, 702].map(id => s.alert2Name(id)), ['Sheet Hill', 'ID 702']);
  assert.equal(s.alert2(702), null);
});

// The database (what PostgREST answers) and the website beside it.
async function sources(t) {
  const db = { built: '2026-12-30T01:00:00+00:00', doc: DOC, down: false, cut: false }, web = { doc: { stations: DOC.stations.slice(0, 2) }, down: false }, asked = [];
  const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0], send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    asked.push(u.split('/').pop());
    if (u.startsWith('/rest/')) {
      if (db.down) return send(503, {});
      if (req.headers.apikey !== 'public' || req.headers['accept-profile'] !== 'meganet') return send(401, {});
      if (u.endsWith('/stations_doc_cache')) return send(200, [{ built_at: db.built }]);
      if (u.endsWith('/rpc/stations_doc')) return db.cut ? send(500, {}) : send(200, db.doc);
      if (u.endsWith('/tdma_slot')) return send(200, [{ alert2_id: 700, site: 'Sheet Hill', station_id: null }]);
    }
    if (u === '/stations.json' && !web.down) return send(200, web.doc);
    send(404, {});
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-live-')), warned = [];
  const make = (o) => {
    const s = new Stations(Object.assign({ dataDir: dir, log: { info() {}, warn: (m) => warned.push(m) }, random: () => 0.5, getUrls: () => [url + '/stations.json'],
      getMeganet: () => ({ endpoints: [url + '/rest/v1'], apikey: 'public', schema: 'meganet' }) }, o)).load();
    t.after(() => s.stop());
    return s;
  };
  return { db, web, asked, make, warned, took: () => asked.splice(0).filter(x => x !== 'tdma_slot' && x !== 'sls-locations.json') };
}

test('the register comes from the database, and again only when it has changed there, or once a day', async (t) => {
  const { db, make, took } = await sources(t), s = make();
  await s.refresh();
  assert.deepEqual(took(), ['stations_doc_cache', 'stations_doc'], 'the website is not asked');
  assert.deepEqual([s.status().count, s.status().live, s.status().error], [DOC.stations.length, db.built, null]);
  assert.equal(s.alert2Name(700), 'Sheet Hill', 'and the ALERT2 names with it');
  await s.refresh();
  assert.deepEqual(took(), ['stations_doc_cache'], 'nothing changed: only the question');
  db.built = '2026-12-30T02:00:00+00:00'; db.doc = { stations: DOC.stations.concat({ id: 'new', name: 'New AL', alert2_station_id: 900 }) };
  await s.refresh();
  assert.deepEqual(took(), ['stations_doc_cache', 'stations_doc']);
  assert.equal(s.alert2Name(900), 'New AL');
  s.fetchedAt = Date.now() - 25 * 3600e3;
  await s.refresh();
  assert.deepEqual(took(), ['stations_doc_cache', 'stations_doc'], 'once a day whatever it says');
  await s.refresh(true);
  assert.deepEqual(took(), ['stations_doc_cache', 'stations_doc'], 'and when somebody asks for it');
  // After a restart the list on disk is the one it asks about.
  const again = make();
  await again.refresh();
  assert.deepEqual(took(), ['stations_doc_cache']);
});

test('the website\'s copy stands in while there is no list from the database, and never replaces one', async (t) => {
  const { db, make, took, warned } = await sources(t), s = make();
  db.down = true;
  await s.refresh();
  assert.deepEqual([s.status().count, s.status().live], [2, null], 'better than nothing');
  took();
  await s.refresh();
  assert.deepEqual(took(), ['stations_doc_cache'], 'a copy a moment old is not fetched again');
  db.down = false;
  await s.refresh();
  assert.deepEqual([s.status().count, s.status().live], [DOC.stations.length, db.built], 'the database\'s, the moment it answers');
  db.down = true; took(); warned.length = 0;
  s.fetchedAt = Date.now() - 3 * 24 * 3600e3;
  await s.refresh();
  assert.deepEqual(took(), ['stations_doc_cache']);
  assert.equal(s.status().count, DOC.stations.length, 'three days old, and still newer than the copy');
  assert.match(s.status().error, /HTTP 503/);
  await s.refresh();
  assert.equal(warned.filter(w => /could not refresh/.test(w)).length, 1, 'said once, not at every try');
  s.fetchedAt = Date.now() - 31 * 24 * 3600e3;
  await s.refresh();
  assert.equal(s.status().live, null, 'after a month the copy may be the newer');
});

test('it looks about every hour, spread out, sooner after a failure; and with no addresses, never', async (t) => {
  const { db, make, asked } = await sources(t);
  const MIN = 60e3, s = make();
  s.index = buildIndex(DOC);
  assert.deepEqual([0, 0.5, 1].map(r => { s.random = () => r; return Math.round(s.nextMs(true) / MIN); }), [50, 60, 70]);
  s.random = () => 0.5;
  assert.deepEqual([1, 2, 3, 4, 5, 50].map(n => { s.fails = n; return s.nextMs(false) / MIN; }), [5, 10, 20, 40, 60, 60]);
  s.index = null;
  assert.equal(s.nextMs(false) / MIN, 10, 'with no names at all it keeps trying every ten minutes');
  db.down = true;
  const off = make({ getUrls: () => [] });
  await off.refresh();
  assert.deepEqual(asked, []);
});

test('how the last look went: a download, a check with nothing new, a failure, the website\'s copy', async (t) => {
  const { db, make } = await sources(t), s = make(), last = () => { const l = s.status().last; return [l.what, l.ok]; };
  assert.equal(s.status().last, null);
  await s.refresh();
  assert.deepEqual(last(), ['download', true]);
  const got = s.status().builtAt;
  await s.refresh();
  assert.deepEqual([last(), s.status().builtAt], [['check', true], got], 'the download keeps its own time');
  db.down = true;
  await s.refresh();
  assert.deepEqual([last(), s.status().builtAt, s.status().count], [['check', false], got, DOC.stations.length], 'the last good list stays');
  assert.match(s.status().last.error, /HTTP 503/);
  assert.ok(Date.parse(s.status().nextAt) > Date.now());
  db.down = false; db.cut = true;
  await s.refresh(true);
  assert.deepEqual([last(), s.status().busy, s.status().count], [['download', false], false, DOC.stations.length]);
  db.down = true;
  const none = make({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-copy-')) });
  await none.refresh();
  assert.deepEqual([none.status().last.what, none.status().last.ok], ['copy', true]);
});
