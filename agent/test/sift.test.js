'use strict';
// This Pi's filter buttons (0.52): the rule (web/sift.js), the day's counts
// behind it (lib/sift.js), and the two charts counted through it (lib/heard.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Sift = require('../web/sift');
const { SiftStore } = require('../lib/sift');
const { Heard } = require('../lib/heard');
const { buildIndex, isPlant } = require('../lib/stations');

const MIN = 60 * 1000, HOUR = 60 * MIN;
const st = (id, name, number, sensors, extra) => Object.assign({ id, name, station_number: number, lat: -27.5, lon: 152.9, sensors: sensors.map(([alert_id, type]) => ({ alert_id, type })) }, extra);
const DOC = { stations: [
  st('creek', 'Test Creek', '540001', [[101, 'Rainfall'], [102, 'Water Level']], { owner: 'Brisbane City Council' }),
  st('weir', 'Test Weir', '540002', [[201, 'Water Level']], { owner: 'Seqwater' }),
  st('joint', 'Test Joint', '540003', [[301, 'Battery']], { owner: 'Brisbane City Council / NSW Nobody' }),
  st('small', 'Test Small', '540004', [[401, 'Rainfall']], { owner: 'North Burnett Regional Council' }),
  st('nobody', 'Test Nobody', '540005', [[501, 'Water Level']]),
  st('pump', 'Pump Station 9', '', [[1769, 'Water Level'], [1767, 'Pumped Volume']]),
] };
const KIND = { 101: 'RAIN', 102: 'LEVEL', 201: 'LEVEL', 301: 'BATTERY', 401: 'RAIN', 501: 'LEVEL', 1769: 'LEVEL', 1767: null, 9999: null };
const AT = { 101: 'creek', 102: 'creek', 201: 'weir', 301: 'joint', 401: 'small', 501: 'nobody', 1769: 'pump', 1767: 'pump' };

function rig(now, dir) {
  const a = new EventEmitter();
  a.dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'sift-'));
  a.log = { warn() {}, child() { return this; } };
  const index = buildIndex(DOC);
  a.stations = { index, byId: (id) => index.stations.find(s => s.id === id) || null, nameOf: () => null };
  a.location = () => null;
  a.devices = { status: () => ({ sdrs: [{ channels: [{ freqHz: 151500000 }, { freqHz: 151950000 }] }], ports: [] }) };
  return new Heard(a, { now: () => now.t });
}
const read = (aid, extra) => Object.assign({ alert_id: aid, station: AT[aid] ? { id: AT[aid], name: AT[aid] } : null, eng: '1', kind: KIND[aid], snr_db: 20, freq_mhz: 151.5, receiver: 'Stick 1', protocol: 'alert', shared: 0 }, extra);
const minute = (t) => Math.floor(t / MIN) * MIN;
const total = (l) => l.reduce((a, x) => a + x.n, 0);
const same = (d, said) => { for (const g of ['owners', 'protocols', 'types', 'freqs', 'paths']) assert.equal(total(d[g]), d.readings, said + ': ' + g + ' add up'); };

test('the rule: owners one by one or all at once, types, protocols and the three "only"s', () => {
  const c = { key: 'brisbane', type: 'WL', proto: 'alert', listed: true, plant: false, again: false }, but = (x) => Object.assign({}, c, x);
  assert.equal(Sift.tidy({ own: {}, rest: 1, off: [], flood: 0 }), null, 'nothing left out is no filter');
  assert.equal(Sift.pass(null, c), true);
  const none = Sift.tidy({ own: { brisbane: 1, seqwater: 0 }, rest: 0 });
  assert.deepEqual(none, { own: { brisbane: 1 }, rest: 0 }, 'an owner set as everyone else is, is not kept');
  assert.equal(Sift.pass(none, c), true);
  assert.equal(Sift.pass(none, but({ key: '' })), false);
  assert.equal(Sift.pass({ own: { brisbane: 0 } }, c), false);
  assert.equal(Sift.pass({ own: { brisbane: 0 } }, but({ key: 'toString' })), true, 'an owner is never taken for a word of the language');
  assert.equal(Sift.pass({ off: ['WL'] }, c), false);
  assert.equal(Sift.pass({ off: ['alert2'] }, c), true);
  assert.deepEqual([c, but({ plant: true }), but({ listed: false }), but({ type: '?' })].map(x => Sift.pass({ flood: 1 }, x)), [true, false, false, false]);
  assert.deepEqual([c, but({ plant: true }), but({ listed: false })].map(x => Sift.pass({ listed: 1 }, x)), [true, true, false]);
  assert.deepEqual([c, but({ again: true })].map(x => Sift.pass({ once: 1 }, x)), [true, false]);
});

test('a filter out of a request: only what is understood, never an error', () => {
  for (const t of [null, '', 'x', '[]', '1', '"a"', '{"own":3}', '{"off":"WL"}', '{"rest":1}', 'x'.repeat(9000)]) assert.equal(Sift.parse(t), null, String(t).slice(0, 20));
  assert.deepEqual(Sift.parse('{"off":["WL","nope"],"flood":true,"evil":1}'), { off: ['WL'], flood: 1 });
  const many = {}; for (let i = 0; i < 500; i++) many['o' + i] = 0;
  assert.equal(Object.keys(Sift.tidy({ own: many }).own).length, 200);
});

test('pumping plant is told from a gauge: a pumped volume or its name, and no Bureau number', () => {
  const p = (name, number, type) => isPlant({ name, station_number: number, sensors: [{ alert_id: 1, type: type || 'Water Level' }] });
  assert.deepEqual([p('Pump Station 9', ''), p('Pit 4', null), p('Somewhere', '', 'Pumped Volume'), p('Unknown, idle (1)', '')], [true, true, true, true]);
  assert.deepEqual([p('Pump Station Rd Gauge', '540123'), p('Pittsworth', ''), p('Test Creek', ''), p('Treatment Works', '540124', 'Pumped Volume')], [false, false, false, false]);
  const rows = buildIndex(DOC).stations;
  assert.deepEqual(rows.filter(r => r.plant).map(r => r.id), ['pump']);
});

test('the card through a filter: every group adds up, the parts make the whole, and the whole stays beside it', () => {
  const now = { t: Date.UTC(2027, 0, 1, 3, 30) }, h = rig(now);
  const sent = [101, 102, 102, 201, 301, 401, 501, 1769, 1769, 1769, 1767, 9999];
  for (const a of sent) { h.add(read(a)); now.t += 1000; }
  h.add(read(201, { again: true, freq_mhz: 151.95 })); h.add(read(201, { protocol: 'alert2', path: [10019] }));
  for (const t0 of [now.t - 30 * MIN, now.t - 6 * HOUR]) {
    h.sift.since = now.t - 25 * HOUR;                              // counted all along
    const all = h.kinds(t0, now.t), k = (f) => h.kinds(t0, now.t, Sift.tidy(f));
    assert.equal(all.readings, sent.length + 2);
    assert.equal(all.filtered, undefined);
    const flood = k({ flood: 1 });
    assert.equal(flood.readings, 9, 'without the pump, its volume and the address nobody has listed');
    assert.equal(flood.est, false); assert.equal(flood.all.readings, all.readings);
    same(flood, 'flood');
    const owners = h.owners();
    assert.deepEqual(owners.map(o => [o.key, o.n]).sort(), [['', 6], ['North Burnett Regional Council', 1], ['brisbane', 4], ['seqwater', 3]]);
    assert.deepEqual(owners.find(o => o.key === 'brisbane').names, ['Brisbane City Council', 'Brisbane City Council / NSW Nobody'], 'two owners under the one logo are one button');
    let sum = 0;
    for (const o of owners) { const d = k({ own: { [o.key]: 1 }, rest: 0 }); assert.equal(d.readings, o.n, o.key); same(d, o.key); sum += d.readings; }
    assert.equal(sum, all.readings, 'the owners one at a time are everything');
    assert.equal(k({ own: { brisbane: 0 } }).readings, all.readings - 4);
    assert.equal(k({ rest: 0 }).readings, 0);
    assert.equal(k({ once: 1 }).readings, all.readings - 1);
    assert.equal(k({ off: ['alert'] }).readings, 1);
    assert.equal(k({ off: ['alert2'] }).readings + k({ off: ['alert'] }).readings, all.readings);
    assert.equal(['WL', 'RN', 'BT', '?'].reduce((a, t) => a + k({ off: ['WL', 'RN', 'BT', '?'].filter(x => x !== t) }).readings, 0), all.readings);
    const a2 = k({ own: { seqwater: 1 }, rest: 0 });
    assert.deepEqual(a2.types.map(t => [t.label, t.n, t.n2]), [['WL', 3, 1]], 'and its ALERT2 part is kept');
  }
});

test('a stretch from before the filters began is counted from the stations\' hours, and says so', () => {
  const now = { t: Date.UTC(2027, 0, 1, 3, 30) }, h = rig(now);
  for (const a of [101, 102, 102, 102, 201, 1769, 1769, 9999]) h.add(read(a));
  h.sift.clear(); h.sift.since = now.t;                            // as after the update that brings them
  const k = (f) => h.kinds(now.t - 6 * HOUR, now.t, Sift.tidy(f));
  const flood = k({ flood: 1 });
  assert.equal(flood.est, true); assert.equal(flood.readings, 5); same(flood, 'flood');
  assert.equal(k({ own: { brisbane: 1 }, rest: 0 }).readings, 4);
  const rain = k({ own: { brisbane: 1 }, rest: 0, off: ['WL', 'BT', '?'] });
  assert.equal(rain.readings, 1, 'one station\'s readings shared out by what it sends'); same(rain, 'rain');
  assert.equal(k({ off: ['alert'] }).readings, 0);
  const m = h.kinds(now.t - 10 * MIN, now.t, { flood: 1 });
  assert.equal(m.readings, 0); assert.equal(m.est, false);
});

test('the Readings chart\'s minutes, from any minute on, and kept through a restart', () => {
  const now = { t: Date.UTC(2027, 0, 1, 3, 30, 5) }, h = rig(now), t0 = now.t - 5000;
  h.add(read(101)); h.add(read(1769)); h.add(read(9999));
  now.t += MIN; h.add(read(102)); h.add(read(1769)); now.t += MIN; h.add(read(1769));
  assert.deepEqual(h.sift.minutes(null, 0).rows, [[t0, 2, 1, 1, 1], [t0 + MIN, 2, 0, 0, 2], [t0 + 2 * MIN, 1, 0, 0, 1]]);
  assert.deepEqual(h.sift.minutes({ flood: 1 }, 0).rows, [[t0, 1, 0, 1, 0], [t0 + MIN, 1, 0, 0, 1]]);
  assert.deepEqual(h.sift.minutes({ flood: 1 }, t0 + MIN).rows, [[t0 + MIN, 1, 0, 0, 1]]);
  h.save();
  now.t += 10 * MIN;
  const again = rig(now, h.agent.dataDir).load();
  assert.deepEqual(again.sift.minutes({ flood: 1 }, 0), Object.assign(h.sift.minutes({ flood: 1 }, 0)));
  assert.equal(again.sift.since, h.sift.since);
  assert.equal(again.kinds(now.t - 6 * HOUR, now.t, { flood: 1 }).readings, 2);
  // The half hour just after the restart: all of it, filtered or not, over the one stretch.
  const d = again.kinds(now.t - 30 * MIN, now.t), fl = again.kinds(now.t - 30 * MIN, now.t, { flood: 1 });
  assert.equal(d.readings, 6); same(d, 'after a restart'); assert.equal(d.start, minute(h.sift.since));
  assert.equal(fl.readings, 2); assert.equal(fl.start, d.start); assert.equal(fl.all.readings, 6);
});

test('a day is kept and no more, a kind not heard for a day goes, and a broken file starts again', () => {
  const now = { t: Date.UTC(2027, 0, 1) }, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-'));
  const s = new SiftStore({ dataDir: dir, now: () => now.t });
  const one = (owner) => s.add(now.t, { owner, type: 'RN', proto: 'alert', listed: true, chan: '151.5000', way: 'direct' });
  one('Old');
  for (let i = 0; i < 30; i++) { now.t += HOUR; one('New'); }
  assert.equal(s.mins.length, 26); assert.ok(s.hours.size <= 26);
  s.save();
  const b = new SiftStore({ dataDir: dir, now: () => now.t }).load();
  assert.deepEqual(b.kinds.map(k => k[0]), ['New']);
  assert.deepEqual(b.minutes(null, 0).rows, s.minutes(null, 0).rows);
  for (const text of ['{', '{"v":9}', '{"v":1,"since":1,"kinds":[3],"mins":[[1,"x"],null]}']) {
    fs.writeFileSync(path.join(dir, 'sift.json'), text);
    const c = new SiftStore({ dataDir: dir, now: () => now.t }).load();
    assert.deepEqual(c.minutes(null, 0).rows, []);
  }
});
