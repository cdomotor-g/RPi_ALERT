'use strict';
// The stations heard (lib/heard.js): the Overview's station board, the way
// each reading came, the quiet ones, and the stations expected but not heard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Heard, pathOf, pathLabel, parseLabel, typeOf, share } = require('../lib/heard');
const { Stations, buildIndex } = require('../lib/stations');

// Made-up places and names: a repeater that sends on 151.95 and listens on
// 151.5, a field station that sends on 151.5, a same-frequency repeater on
// 152.4, and a repeater near enough to expect that is never heard.
const DOC = { stations: [
  { id: 'carrow', name: 'Test Peak Repeater', lat: -27.40, lon: 152.80, repeater: { rx_mhz: 151.5, tx_mhz: 151.95 }, sensors: [{ alert_id: 900, type: 'battery' }] },
  { id: 'flat', name: 'Test Flat', lat: -27.50, lon: 152.90, sensors: [{ alert_id: 101, type: 'rain' }] },
  { id: 'samefreq', name: 'Same Freq Repeater', lat: -27.45, lon: 152.85, repeater: { rx_mhz: 152.4, tx_mhz: 152.4 } },
  { id: 'quiet', name: 'Never Heard Repeater', lat: -27.10, lon: 152.60, repeater: { rx_mhz: 152.0, tx_mhz: 151.95 } },
] };
const HERE = { lat: -27.47, lon: 152.85 };

function agentWith(now, dir) {
  const a = new EventEmitter();
  a.dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'heard-'));
  a.log = { warn() {}, child() { return this; } };
  a.stations = new Stations({ dataDir: a.dataDir, log: a.log, getUrls: () => [] });
  a.stations.index = buildIndex(DOC);
  a.location = () => ({ source: 'manual', lat: HERE.lat, lon: HERE.lon });
  a.devices = { status: () => ({ sdrs: [{ channels: [{ freqHz: 151950000 }, { freqHz: 151500000 }] }], ports: [] }) };
  const h = new Heard(a, { now: () => now.t });
  return { a, h };
}

const reading = (aid, freq, extra) => {
  const st = { 101: { id: 'flat', name: 'Test Flat' }, 900: { id: 'carrow', name: 'Test Peak Repeater' } }[aid] || null;
  return Object.assign({ alert_id: aid, station: st, eng: '1.0 mm', kind: 'RAIN', snr_db: 20, freq_mhz: freq, receiver: 'Stick 1', protocol: 'alert', shared: 0 }, extra);
};

test('the way a reading came: straight, through a repeater, or either on a same-frequency repeater', () => {
  const ix = buildIndex(DOC);
  const at = (id) => ix.stations.findIndex(s => s.id === id);
  assert.deepEqual(pathOf(ix, at('flat'), 151.5, HERE), { how: 'direct', via: [] }, 'heard on its repeater\'s input: straight from it');
  const via = pathOf(ix, at('flat'), 151.95, HERE);
  assert.equal(via.how, 'via');
  assert.equal(via.via[0], 'Test Peak Repeater', 'the nearer of the two repeaters sending there first');
  assert.equal(via.guess, true, 'two repeaters send on 151.95, so it is a guess');
  assert.deepEqual(pathOf(ix, at('carrow'), 151.95, HERE), { how: 'direct', via: [] }, 'a repeater heard on its own output is straight');
  assert.equal(pathOf(ix, -1, 152.4, HERE).how, 'maybe', 'on a same-frequency repeater: either');
  assert.equal(pathOf(ix, at('flat'), 160.0, HERE).how, 'unknown', 'a frequency nobody in the register uses');
  assert.equal(pathOf(null, 0, 151.5, HERE).how, 'unknown');
  for (const p of [{ how: 'direct', via: [] }, { how: 'via', via: ['A B'], guess: true }, { how: 'maybe', via: ['C'] }, { how: 'alert2', via: ['3', '7'] }]) {
    const q = parseLabel(pathLabel(p));
    assert.deepEqual([q.how, q.via, !!q.guess], [p.how, p.via, !!p.guess], 'a label reads back as the path it was made from');
  }
});

test('one reading\'s path, for the close-up\'s repeater names: through a repeater, either, or its ALERT2 path', () => {
  const { h } = agentWith({ t: Date.UTC(2026, 11, 22) });
  assert.deepEqual(h.pathFor(reading(101, 151.95)), { how: 'via', via: ['Test Peak Repeater', 'Never Heard Repeater'], guess: true }, 'two send on 151.95: the nearer first');
  assert.equal(h.pathFor(reading(555, 152.4, { station: null })).how, 'maybe');
  assert.deepEqual(h.pathFor(reading(101, 151.5, { path: [10019, 10020] })), { how: 'alert2', via: ['10019', '10020'] });
});

test('the board: counts, signal by the hour, paths, copies; the newest first', () => {
  const now = { t: Date.UTC(2026, 11, 15, 2, 30) };
  const { a, h } = agentWith(now);
  h.start();
  a.emit('reading', reading(101, 151.5));
  now.t += 60e3;
  a.emit('reading', reading(101, 151.95, { snr_db: 10 }));
  a.emit('copy', { alert_id: 101 });
  now.t += 60e3;
  a.emit('reading', reading(555, 151.5, { station: null }));
  const b = h.list();
  assert.deepEqual(b.stations.map(s => s.key), ['aid:555', 'st:flat'], 'the most recently heard first; an unknown address by its address');
  const flat = b.stations[1];
  assert.equal(flat.day, 2);
  assert.equal(flat.copies, 1, 'the repeater\'s copy counted on its station');
  assert.equal(flat.spark.length, 24, 'a sparkline of the last 24 hours');
  assert.deepEqual(flat.spark[23].slice(1), [2, 15], 'this hour: two readings, their mean signal');
  assert.deepEqual(flat.paths.map(p => p.how).sort(), ['direct', 'via']);
  assert.equal(flat.quiet, false);
  const one = h.station('st:flat');
  assert.deepEqual(one.hours[0].slice(1), [2, 15, 10, 20], 'one station\'s hours: count, mean, lowest, highest');
  assert.equal(h.station('st:nobody'), null);
  h.stop();
});

test('quiet: three of its usual gaps and two hours at least; expected but not heard', () => {
  const now = { t: Date.UTC(2026, 11, 15, 0, 0) };
  const { a, h } = agentWith(now);
  h.start();
  for (let i = 0; i < 6; i++) { a.emit('reading', reading(101, 151.5)); now.t += 15 * 60e3; }
  now.t += 60 * 60e3;
  assert.equal(h.list().stations[0].quiet, false, 'an hour and a quarter is under two hours');
  now.t += 2 * 60 * 60e3;
  assert.equal(h.list().stations[0].quiet, true, 'over two hours, and more than three times its 15-minute gap');
  now.t += 24 * 60 * 60e3;
  const ex = h.list().expected;
  assert.equal(ex[0].why, 'silent', 'heard this week and silent for a day: first');
  assert.equal(ex[0].key, 'st:flat');
  const never = ex.filter(e => e.why === 'never').map(e => e.name);
  assert.ok(never.includes('Never Heard Repeater'), 'a near repeater sending on a frequency this Pi listens to');
  assert.ok(never.includes('Test Peak Repeater'));
  assert.ok(!never.includes('Same Freq Repeater'), 'not one on a frequency this Pi does not listen to');
  h.stop();
});

test('kept across a restart, and forgotten after a week', () => {
  const now = { t: Date.UTC(2026, 11, 15, 0, 0) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heard-'));
  const one = agentWith(now, dir);
  one.h.start();
  one.a.emit('reading', reading(101, 151.5));
  one.h.stop();
  const two = agentWith(now, dir);
  two.h.load();
  assert.equal(two.h.list().stations.length, 1, 'read back from heard.json');
  now.t += 8 * 24 * 60 * 60e3;
  const three = agentWith(now, dir);
  three.h.load();
  assert.equal(three.h.list().stations.length, 0, 'a station not heard for a week is gone');
});

test('through the agent: a reading names its burst, and the burst carries who it was for the waterfall', () => {
  const { Agent } = require('../lib/agent');
  const { Config } = require('../lib/config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-heard-agent-'));
  const cfg = new Config(path.join(dir, 'config.json')).load();
  cfg.update({ meganet: { enabled: false, stationsUrls: [] }, audio: { enabled: false } });
  const agent = new Agent({ dataDir: dir, config: cfg, assumeClock: true, rtcDir: path.join(dir, 'no-rtc') });
  agent.heard.start();
  const session = { name: () => 'RTL-SDR 1', kind: 'sdr', key: 'sdr|1' };
  const outcomes = [], readings = [];
  agent.on('burst-outcome', (o) => outcomes.push(o));
  agent.on('reading', (r) => readings.push(r));
  agent.deviceEvent(session, 'burst', { ms: 120, peakDb: -20, nfDb: -45 });
  agent.deviceReading(session, { alert_id: 6129, value_raw: 5, protocol: 'alert', fmt: 'ABF', freq_mhz: 151.5, snr_db: 25 });
  agent.deviceReading(session, { alert_id: 6130, value_raw: 7, protocol: 'alert2', fmt: 'ALERT2', freq_mhz: 151.5, snr_db: 25, path: [3, 7] });
  agent.burstOutcome(session, { readings: 2, copies: 0, shadows: 0, alert2: 1, decoded: true });
  const b = agent.bursts[0];
  assert.equal(readings[0].burstT, b.t, 'the reading names its burst');
  assert.deepEqual(readings[1].path, [3, 7], 'an ALERT2 reading keeps the repeaters it came through');
  assert.deepEqual(outcomes[0].heard.map(x => x.aid), ['6129', '6130'], 'the outcome says who the burst was');
  // A reading after the outcome belongs to no burst of its own.
  agent.deviceReading(session, { alert_id: 6131, value_raw: 1, protocol: 'alert', freq_mhz: 151.5 });
  assert.equal(readings[2].burstT, undefined);
  agent.deviceCopy(session, { alert_id: 6129, freq_mhz: 151.95 });
  const board = agent.heard.list();
  assert.equal(board.stations.length, 3);
  assert.equal(board.stations.find(s => s.key === 'aid:6129').copies, 1);
  assert.equal(board.stations.find(s => s.key === 'aid:6130').paths[0].how, 'alert2');
  agent.heard.stop();
});

test('the readings in a stretch, counted by kind: the minute counts for the last half hour, the hours for longer', () => {
  const now = { t: Date.UTC(2026, 11, 26, 4, 0, 0) };
  const { a, h } = agentWith(now);
  h.start();
  a.emit('reading', reading(101, 151.5));
  a.emit('reading', reading(101, 151.95, { kind: 'RAIN' }));
  a.emit('reading', reading(900, 151.95, { kind: 'BATTERY', protocol: 'alert2' }));
  a.emit('copy', { alert_id: 101, freq_mhz: 151.5 });
  now.t += 60e3;
  const k = h.kinds(now.t - 30 * 60e3);
  assert.equal(k.from, 'minutes');
  assert.equal(k.readings, 3);
  assert.equal(k.copies, 1, 'a repeat counts as a burst that was not new');
  const n = (arr, l) => (arr.find(x => x.label === l) || { n: 0 }).n;
  assert.equal(n(k.protocols, 'alert'), 2);
  assert.equal(n(k.protocols, 'alert2'), 1);
  assert.equal(n(k.types, 'RN'), 2);
  assert.equal(n(k.types, 'BT'), 1);
  for (const g of ['owners', 'protocols', 'types', 'freqs', 'paths']) assert.equal(k[g].reduce((s, x) => s + x.n, 0), 3, 'every group adds up to the readings: ' + g);
  const day = h.kinds(now.t - 24 * 3600e3);
  assert.equal(day.from, 'hours');
  assert.equal(day.readings, 3);
  h.stop();
});

test('a type from the register\'s kind, and a count shared out without losing any', () => {
  assert.equal(typeOf('RAIN'), 'RN');
  assert.equal(typeOf('BATTERY'), 'BT');
  assert.equal(typeOf(null), '?');
  const parts = share(7, [['a', 2], ['b', 1]]);
  assert.equal(parts.reduce((s, x) => s + x[1], 0), 7);
});
