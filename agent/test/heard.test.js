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
  assert.deepEqual(h.pathFor(reading(101, 151.5, { path: [10019, 10020] })), { how: 'alert2', ids: ['10019', '10020'], via: ['ID 10019', 'ID 10020'] });
  // The transmitter goes by its name, where one is on record; with no path in it, the one that sent it.
  h.agent.stations.slots = { 10019: ['Test Hill', null] };
  assert.deepEqual(h.pathFor(reading(101, 151.5, { path: [10019, 10020] })).via, ['Test Hill', 'ID 10020']);
  assert.deepEqual(h.pathFor(reading(101, 151.5, { a2: 10019 })), { how: 'alert2', ids: ['10019'], via: ['Test Hill'] });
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

test('through the agent: a burst knows how far its readings have got, until Flood-Net has them', () => {
  const { Agent } = require('../lib/agent');
  const { Config } = require('../lib/config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-journey-'));
  const cfg = new Config(path.join(dir, 'config.json')).load();
  cfg.update({ meganet: { token: 'mgn_test_token', endpoints: ['http://127.0.0.1:9/rest/v1'], stationsUrls: [] }, audio: { enabled: false } });
  const agent = new Agent({ dataDir: dir, config: cfg, assumeClock: true, rtcDir: path.join(dir, 'no-rtc') });
  const session = { name: () => 'RTL-SDR 1', kind: 'sdr', key: 'sdr|1', point: () => 'rpi-test-sdr1' }, sent = [], out = [], queued = [];
  agent.uplink.addReading = (r) => queued.push(r);
  agent.on('burst-sent', (o) => sent.push(o)); agent.on('burst-outcome', (o) => out.push(o));
  const read = (aid) => agent.deviceReading(session, { alert_id: aid, value_raw: 5, protocol: 'alert', fmt: 'ABF', freq_mhz: 151.5 });
  agent.deviceEvent(session, 'burst', { ms: 120, peakDb: -20, nfDb: -45 });
  read(6129); read(6130);
  agent.burstOutcome(session, { readings: 2, copies: 0, shadows: 0, alert2: 0, decoded: true });
  const b = agent.bursts[0];
  assert.deepEqual(out[0].send, { q: 2, st: 0, rf: 0 }, 'two readings waiting');
  assert.deepEqual(queued.map(r => r.burst), [[b.t, b.key], [b.t, b.key]]);
  agent.uplink.onSettled([{ burst: [b.t, b.key], ok: true }, { burst: [1, 'long gone'], ok: true }]);
  agent.uplink.onSettled([{ burst: [b.t, b.key], ok: false }]);
  assert.deepEqual(sent.map(s => s.bursts.length), [1, 1]);
  assert.deepEqual(b.send, { q: 2, st: 1, rf: 1 });
  // A burst nothing came out of, and a reading a radio handed over with no burst.
  agent.deviceEvent(session, 'burst', { ms: 90 });
  agent.burstOutcome(session, { readings: 0, copies: 0, shadows: 0, alert2: 0, decoded: false });
  read(6131);
  const j = agent.journey();
  assert.deepEqual([j.bursts, j.loose, j.undecoded, j.readings], [2, 1, 1, 3]);
  // An ALERT2 packet too broken to read is a burst that did not decode.
  agent.deviceEvent(session, 'burst', { ms: 200 });
  agent.burstOutcome(session, { readings: 0, copies: 0, shadows: 0, alert2: 1, broken: 1, decoded: false });
  assert.equal(agent.journey().undecoded, 2);
});

test('through the agent: the same reading on a second channel is heard twice; noise is set aside, not stored; ALERT2 by name', () => {
  const { Agent } = require('../lib/agent');
  const { Config } = require('../lib/config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-twice-'));
  const cfg = new Config(path.join(dir, 'config.json')).load();
  cfg.update({ meganet: { token: 'mgn_test_token', endpoints: ['http://127.0.0.1:9/rest/v1'], stationsUrls: [] }, audio: { enabled: false } });
  const agent = new Agent({ dataDir: dir, config: cfg, assumeClock: true, rtcDir: path.join(dir, 'no-rtc') });
  agent.stations.slots = { 700: ['Sheet Hill', null] };
  const ch = (n) => ({ name: () => 'RTL-SDR 1 #' + n, kind: 'sdr', key: 'sdr|1#' + n, point: () => 'rpi-test-sdr' + n }), one = ch(1), two = ch(2);
  const readings = [], queued = [];
  agent.uplink.addReading = (r) => queued.push(r);
  agent.on('reading', (r) => readings.push(r));
  const read = (s, aid, raw, extra) => agent.deviceReading(s, Object.assign({ alert_id: aid, value_raw: raw, protocol: 'alert', fmt: 'ABF', freq_mhz: 151.5 }, extra));
  read(one, 6129, 5); read(two, 6129, 5); read(two, 6129, 6); read(one, 6129, 5);
  assert.deepEqual(readings.map(r => !!r.again), [false, true, false, false], 'only the second channel\'s copy');
  agent.deviceEvent(one, 'burst', { ms: 120 });
  read(one, 7001, 9, { protocol: 'alert2', source: 700 }); read(one, 7002, 9, { protocol: 'alert2', source: 701 });
  assert.deepEqual(readings.slice(-2).map(r => [r.a2, r.a2Name, r.station]), [[700, 'Sheet Hill', null], [701, 'ID 701', null]], 'the transmitter, never as the reading\'s station');
  assert.deepEqual(queued.slice(-2).map(r => r.src), [700, 701]);
  const b = agent.bursts[0];
  agent.uplink.onSettled([{ burst: [b.t, b.key], ok: true, held: true }, { burst: [b.t, b.key], ok: true }]);
  assert.deepEqual(b.send, { q: 2, st: 1, rf: 0, hd: 1 });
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
  a.emit('burst-outcome', { read: { readings: 0, copies: 1, alert2: 0, decoded: true } });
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

test('repeats, broken bursts, readings heard twice and what Flood-Net did, from the start of the same stretch', () => {
  const now = { t: Date.UTC(2026, 11, 26, 4, 40, 0) }, HR = 3600e3;
  const { a, h } = agentWith(now), dir = a.dataDir;
  h.start();
  const old = now.t;
  a.emit('reading', reading(101, 151.5, { burstT: 1 }));
  now.t += 80 * 60e3;                                                      // 6:00
  a.emit('reading', reading(101, 151.95, { burstT: 2, again: true }));
  a.emit('reading', reading(900, 151.95, { again: true, protocol: 'alert2', a2: 7 }));   // with no burst of its own
  const out = (read) => a.emit('burst-outcome', { read });
  out({ readings: 0, copies: 2, decoded: true });                          // legacy, nothing new
  out({ readings: 0, copies: 0, a2repeats: 3, alert2: 1, decoded: true }); // ALERT2, nothing new
  out({ readings: 1, copies: 0, a2repeats: 1, alert2: 1, decoded: true }); // one new beside a repeat: not a repeat burst
  out({ readings: 0, copies: 0, alert2: 1, broken: 1, decoded: false });
  a.emit('sent', { stored: 5, had: 2, held: 4, refused: 1 });
  now.t += 60e3;
  const k = h.kinds(now.t - 30 * 60e3), m = k.more;
  assert.deepEqual([k.copies, k.copies2, m.rpn, m.rpn2, m.broken], [2, 1, 2, 4, 1]);
  assert.deepEqual([m.twice, m.twice2, m.loose], [1, 1, 1]);
  assert.deepEqual([m.stored, m.had, m.held, m.refused], [5, 2, 4, 1]);
  assert.deepEqual([k.readings, k.since, m.since], [2, null, null]);
  // Kept across a restart, the last half hour too.
  h.stop();
  const two = agentWith(now, dir);
  two.h.load();
  const k2 = two.h.kinds(now.t - 30 * 60e3);
  assert.deepEqual([k2.readings, k2.copies, k2.more.held], [2, 2, 4]);
  // Longer stretches start on the hour, bursts and tallies with them, and say when counting began.
  const six = two.h.kinds(now.t - 6 * HR);
  assert.deepEqual([six.start, six.readings, six.more.since], [Date.UTC(2026, 11, 26, 0, 0, 0), 3, old]);
});

test('each count says how many of its readings were ALERT2, and they add up in every group', () => {
  const now = { t: Date.UTC(2026, 11, 26, 4, 0, 0) }, HR = 3600e3;
  const { a, h } = agentWith(now);
  h.start();
  // One station heard both ways: rain on legacy, its level on ALERT2; and one unknown address on legacy.
  for (let i = 0; i < 6; i++) a.emit('reading', reading(101, 151.95));
  for (let i = 0; i < 3; i++) a.emit('reading', reading(101, 151.5, { kind: 'LEVEL', protocol: 'alert2', path: [10019] }));
  a.emit('reading', reading(555, 151.5, { station: null, kind: null }));
  const GROUPS = ['owners', 'types', 'freqs', 'paths'];
  const check = (k, n, n2) => {
    assert.equal(k.readings, n);
    assert.equal((k.protocols.find(p => p.label === 'alert2') || { n: 0 }).n, n2);
    for (const g of GROUPS) {
      assert.equal(k[g].reduce((s, x) => s + x.n, 0), n, g);
      assert.equal(k[g].reduce((s, x) => s + x.n2, 0), n2, 'the ALERT2 ones of ' + g);
      assert.ok(k[g].every(x => x.n2 >= 0 && x.n2 <= x.n), 'never more than the bar: ' + g);
    }
    const at = (g, l) => k[g].find(x => x.label === l);
    assert.deepEqual([at('types', 'RN').n2, at('types', 'WL').n2, at('types', '?').n2], [0, 3, 0], 'the level is the ALERT2 one');
    assert.equal(at('freqs', '151.9500').n2, 0);
    assert.equal(k.paths.find(p => p.how === 'alert2').n2, 3);
  };
  now.t += 60e3;
  const half = h.kinds(now.t - 30 * 60e3), day = h.kinds(now.t - 24 * HR);
  assert.deepEqual([half.from, day.from, day.guessed], ['minutes', 'hours', 0]);
  check(half, 10, 3);
  check(day, 10, 3);
  h.stop();
});

test('a record from before ALERT2 was counted apart: read as it is, its hours shared out, and said so', () => {
  const now = { t: Date.UTC(2026, 11, 26, 4, 30, 0) }, HR = 3600e3, h0 = now.t - 30 * 60e3;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heard-'));
  const st = (key, extra) => Object.assign({ key, id: null, name: null, aids: ['1'], kinds: [], first: h0 - 5 * HR, last: now.t - 60e3, copies: 0, receivers: {} }, extra);
  fs.writeFileSync(path.join(dir, 'heard.json'), JSON.stringify({ v: 1, stations: [
    st('aid:1', { count: 8, kindN: { RN: 5, WL: 3 }, protoN: { alert: 6, alert2: 2 }, freqs: { '151.5000': 8 }, paths: { unknown: 6, 'alert2:10019': 2 }, hours: [[h0 - 2 * HR, 4, 0, 0, null, null], [h0, 4, 0, 0, null, null]] }),
    st('aid:2', { count: 5, kindN: { RN: 5 }, protoN: { alert2: 5 }, freqs: { '151.5000': 5 }, paths: { 'alert2:7': 5 }, hours: [[h0 - 2 * HR, 5, 0, 0, null, null]] }),
    st('aid:3', { count: 2, protocol: 'alert', lastKind: 'RAIN', freqs: { '151.9500': 2 }, paths: { direct: 2 }, hours: [[h0 - 2 * HR, 2, 0, 0, null, null]] }),
  ] }));
  const { a, h } = agentWith(now, dir);
  h.load(); h.start();
  let k = h.kinds(now.t - 24 * HR);
  assert.equal(k.readings, 15);
  assert.equal(k.protocols.find(p => p.label === 'alert2').n, 7, 'two of the mixed eight, and all five of the ALERT2 one');
  assert.equal(k.guessed, 8, 'only the station heard both ways is an estimate');
  for (const g of ['owners', 'types', 'freqs', 'paths']) assert.deepEqual([k[g].reduce((s, x) => s + x.n, 0), k[g].reduce((s, x) => s + x.n2, 0)], [15, 7], g);
  assert.equal(k.paths.filter(p => p.how !== 'alert2').reduce((s, p) => s + p.n2, 0), 0, 'an ALERT2 path holds the ALERT2 ones');
  // A new hour counts them apart; the hour the update fell in stays shared out.
  now.t += HR;
  a.emit('reading', reading(1, 151.5, { station: null, protocol: 'alert2', path: [10019] }));
  a.emit('reading', reading(1, 151.5, { station: null }));
  now.t += 40 * 60e3;
  k = h.kinds(now.t - 41 * 60e3);
  assert.deepEqual([k.from, k.readings, k.protocols.find(p => p.label === 'alert2').n, k.guessed], ['hours', 2, 1, 0]);
  h.stop();
});

test('a type from the register\'s kind, and a count shared out without losing any', () => {
  assert.equal(typeOf('RAIN'), 'RN');
  assert.equal(typeOf('BATTERY'), 'BT');
  assert.equal(typeOf(null), '?');
  const parts = share(7, [['a', 2], ['b', 1]]);
  assert.equal(parts.reduce((s, x) => s + x[1], 0), 7);
});
