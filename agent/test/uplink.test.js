'use strict';
// The queue to MegaNet against a stand-in that holds the database's contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const stub = require('./helpers/meganet-stub');
const { Config, merge } = require('../lib/config');
const { Uplink } = require('../lib/uplink');

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return quiet; } };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < (ms || 5000)) { if (fn()) return true; await wait(25); } return false; }

function rig(m, over) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-up-'));
  const cfg = new Config(path.join(dir, 'config.json')).load();
  // Deep merge: a test's overrides must never drop the stub's endpoint and reach the real MegaNet.
  cfg.update(merge({ meganet: { token: 'mgn_test_token', endpoints: [m.url + '/rest/v1'] } }, over || {}));
  const clock = Object.assign(new EventEmitter(), { ok: true, trusted() { return this.ok; }, now: () => Date.now(), mono: () => Number(process.hrtime.bigint() / 1000000n), bootId: () => 'boot-a',
    wallOf(mono) { return Date.now() - (this.mono() - mono); } });
  const up = new Uplink({ config: cfg, clock, log: quiet, dataDir: dir });
  return { dir, cfg, clock, up };
}

test('readings go as one batch per receiver and protocol, in MegaNet\'s shape', async () => {
  const m = await stub.start();
  const { up } = rig(m);
  up.load().start();
  const t = Date.now();
  up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 6129, value_raw: 1599, ts: t, line: 'DEC,…',
    freq_mhz: 151.5, rssi_dbm: -97.5, level_dbfs: null, snr_db: 21.456 });
  up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 6130, value_raw: 134, ts: t });
  up.addReading({ point: 'rpi-abc-ert1', protocol: 'alert2', alert_id: 4909, value_raw: 138, ts: t });
  up.sendNow();
  assert.ok(await until(() => up.status().accepted === 3));
  const ing = m.calls.filter(c => c.fn === 'ingest_http');
  assert.equal(ing.length, 2);
  const p = ing[0].body.payload;
  assert.deepEqual([p.source, p.protocol, p.path], ['serial', 'alert', 'serial-monitor/rpi-abc-qs1']);
  // Each reading with how it was heard, when the receiver said (MegaNet 0050);
  // nothing for what it did not say — no nulls on the wire.
  assert.deepEqual(p.readings, [{ alert_id: 6129, reading_ts: t, value_raw: 1599, freq_mhz: 151.5, rssi_dbm: -97.5, snr_db: 21.46 },
    { alert_id: 6130, reading_ts: t, value_raw: 134 }]);
  assert.equal(p.frame, 'DEC,…');
  assert.equal(ing[0].headers['content-profile'], 'meganet');
  assert.ok(ing[0].headers.apikey.startsWith('sb_publishable_'));
  assert.equal(ing[1].body.payload.protocol, 'alert2');
  up.stop(); await m.close();
});

test('how a reading was heard goes as numbers only, and survives being held for the clock', async () => {
  const m = await stub.start();
  const { up, clock } = rig(m);
  clock.ok = false;
  up.load().start();
  up.addReading({ point: 'rpi-abc-sdr1-152.400', protocol: 'alert', alert_id: 6880, value_raw: 51, ts: null,
    freq_mhz: 152.4, level_dbfs: -57.6, snr_db: 11 });
  up.addReading({ point: 'rpi-abc-sdr1-152.400', protocol: 'alert', alert_id: 6881, value_raw: 141, ts: null,
    freq_mhz: 'n/a', rssi_dbm: NaN, level_dbfs: '', snr_db: Infinity });
  clock.ok = true; clock.emit('trusted');
  assert.ok(await until(() => up.status().accepted === 2));
  const rd = m.calls.find(c => c.fn === 'ingest_http').body.payload.readings;
  assert.deepEqual(rd.map(r => [r.alert_id, r.freq_mhz, r.level_dbfs, r.snr_db]), [[6880, 152.4, -57.6, 11], [6881, undefined, undefined, undefined]]);
  assert.ok(!('rssi_dbm' in rd[1]) && !('freq_mhz' in rd[1]), 'junk is left out, not sent as null: ' + JSON.stringify(rd[1]));
  up.stop(); await m.close();
});

test('a refused token stops sending and keeps everything; a new token sends it', async () => {
  const m = await stub.start();
  const { up, cfg } = rig(m, { meganet: { token: 'mgn_wrong' } });
  up.load().start();
  up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 1, value_raw: 2, ts: Date.now() });
  up.sendNow();
  assert.ok(await until(() => up.status().tokenRefused));
  assert.equal(up.status().queued, 1);
  cfg.update({ meganet: { token: 'mgn_test_token' } });
  assert.ok(await until(() => up.status().accepted === 1));
  assert.equal(up.status().tokenRefused, false);
  up.stop(); await m.close();
});

test('a token refused in passing does not stop a base station for good: it is tried again, by itself', async () => {
  const m = await stub.start();
  const { up } = rig(m);
  up.load().start();
  // The gateway's mistake: the same token, refused for a while.
  m.tokens.delete('mgn_test_token');
  for (let i = 0; i < 30; i++) up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 100 + i, value_raw: i, ts: Date.now() });
  up.sendNow();
  assert.ok(await until(() => up.status().tokenRefused));
  assert.equal(up.status().queued, 30);
  m.tokens.add('mgn_test_token');
  const before = m.calls.length;
  up.schedule(0); await wait(200);
  assert.equal(m.calls.length, before, 'held: not asked again every few seconds');
  assert.equal(up.status().tokenRefused, true);
  // A quarter of an hour on.
  up.refusedAt -= 16 * 60 * 1000;
  up.schedule(0);
  assert.ok(await until(() => up.status().accepted === 30));
  assert.equal(up.status().tokenRefused, false);
  const sizes = m.calls.filter(c => c.fn === 'ingest_http').slice(-2).map(c => c.body.payload.readings.length);
  assert.deepEqual(sizes, [10, 20], 'the try is a few readings, the rest follow once it is taken');
  up.stop(); await m.close();
});

test('a send that stops half-way leaves the queue able to try again', async () => {
  const m = await stub.start();
  const { up } = rig(m);
  up.load().start();
  const ack = up.readings.ack.bind(up.readings);
  let n = 0;
  up.readings.ack = (picked) => { if (n++ === 0) throw new Error('the card would not write'); return ack(picked); };
  up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 7, value_raw: 8, ts: Date.now() });
  up.sendNow();
  assert.ok(await until(() => /stopped unexpectedly/.test(up.status().lastError)));
  assert.equal(up.inflight, false);
  assert.equal(up.status().queued, 1, 'kept');
  up.sendNow();
  assert.ok(await until(() => up.status().queued === 0));
  assert.equal(up.status().lastError, '');
  up.stop(); await m.close();
});

test('whether MegaNet can be reached: any answer counts, a refusal too; none starts the clock', async () => {
  const m = await stub.start();
  const { up, cfg } = rig(m, { meganet: { token: 'mgn_wrong' } });
  const api = up.api;
  assert.equal(api.unreachableSince, null);
  assert.equal(api.lastAnswerAt, null);
  assert.equal((await api.rpc('ingest_http', { readings: [] })).status, 401);
  assert.ok(api.lastAnswerAt, 'a refusal says the path is there');
  assert.equal(await api.reach(), true);
  await m.close();
  await assert.rejects(api.rpc('ingest_http', { readings: [] }));
  const since = api.unreachableSince;
  assert.ok(since && api.lastFailure);
  await wait(15);
  assert.equal(await api.reach(), false);
  assert.equal(api.unreachableSince, since, 'counted from the first failure');
  const m2 = await stub.start();
  cfg.update({ meganet: { endpoints: [m2.url + '/rest/v1'] } });
  assert.equal(await api.reach(), true);
  assert.equal(api.unreachableSince, null);
  await m2.close();
});

test('a request that neither answers nor fails is given up on', async () => {
  const { deadline } = require('../lib/meganet');
  await assert.rejects(deadline(new Promise(() => {}), 40), (e) => e.name === 'TimeoutError');
  assert.equal(await deadline(Promise.resolve(5), 40), 5);
});

test('the second endpoint is used when the first cannot be reached, and remembered', async () => {
  const m = await stub.start();
  const { up } = rig(m, { meganet: { endpoints: ['http://127.0.0.1:9/rest/v1', m.url + '/rest/v1'] } });
  up.load().start();
  up.addReading({ point: 'rpi-abc-sdr1', protocol: 'alert', alert_id: 3, value_raw: 4, ts: Date.now() });
  up.sendNow();
  assert.ok(await until(() => up.status().accepted === 1));
  assert.equal(up.api.good, 1);
  up.stop(); await m.close();
});

test('readings heard before the clock is trusted are held, then timed from the monotonic clock', async () => {
  const m = await stub.start();
  const { up, clock } = rig(m);
  clock.ok = false;
  up.load().start();
  up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 9, value_raw: 9, ts: null });
  assert.equal(up.status().waitingForClock, 1);
  await wait(300);
  clock.ok = true;
  clock.emit('trusted');
  assert.ok(await until(() => up.status().accepted === 1));
  const ts = m.calls.find(c => c.fn === 'ingest_http').body.payload.readings[0].reading_ts;
  assert.ok(Math.abs(Date.now() - 300 - ts) < 1000, 'timed to when it was heard, not when it was sent');
  up.stop(); await m.close();
});

test('held readings from an earlier boot cannot be timed and are dropped', async () => {
  const m = await stub.start();
  const { up, clock, dir } = rig(m);
  fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify({ readings: [], receptions: [], pending: [{ kind: 'reading', item: { point: 'p', protocol: 'alert', alert_id: 1, value_raw: 1 }, mono: 5, boot: 'boot-old' }] }));
  up.load().start();
  clock.emit('trusted');
  assert.equal(up.status().untimedDropped, 1);
  assert.equal(up.status().queued, 0);
  up.stop(); await m.close();
});

test('the queue survives a restart', async () => {
  const m = await stub.start({ down: true });
  const a = rig(m);
  a.up.load().start();
  a.up.addReading({ point: 'rpi-abc-qs1', protocol: 'alert', alert_id: 5, value_raw: 6, ts: Date.now() });
  a.up.stop();
  const cfg = new Config(path.join(a.dir, 'config.json')).load();
  const b = new Uplink({ config: cfg, clock: a.clock, log: quiet, dataDir: a.dir }).load();
  assert.equal(b.status().queued, 1);
  await m.close();
});

test('receptions go to report_receptions; a database without it keeps them', async () => {
  const m = await stub.start({ noReceptions: true });
  const { up } = rig(m);
  up.load().start();
  up.addReception('rpi-abc-qs1', 'quansheng', { heard_at: Date.now(), protocol: 'alert', alert_id: 1, value_raw: 2, ok: true, location_source: 'none', detail: {} });
  up.scheduleRx(0);
  assert.ok(await until(() => up.status().rxMissing));
  assert.equal(up.status().receptionsQueued, 1);
  up.stop(); await m.close();
});

test('a steady stream — a reading and a reception every second — is still sent, not put off for ever', { timeout: 30000 }, async () => {
  const m = await stub.start();
  const { up } = rig(m);
  up.load().start();
  const t0 = Date.now();
  let n = 0;
  const tick = setInterval(() => {
    n++;
    up.addReading({ point: 'rpi-abc-sdr1', protocol: 'alert', alert_id: 100 + n, value_raw: n, ts: Date.now() });
    up.addReception('rpi-abc-sdr1', 'rtl-sdr', { heard_at: Date.now(), protocol: 'alert', alert_id: 100 + n, value_raw: n, ok: true, location_source: 'none', detail: {} });
  }, 1000);
  try {
    // Readings within 5 s of the first (and the start's 2 s), receptions within 10 s.
    assert.ok(await until(() => m.calls.some(c => c.fn === 'ingest_http'), 9000), 'readings sent while more keep coming');
    assert.ok(await until(() => m.calls.some(c => c.fn === 'report_receptions'), 14000), 'receptions too');
    assert.ok(Date.now() - t0 < 15000);
  } finally { clearInterval(tick); up.stop(); await m.close(); }
});

test('a receiver reports itself with its point id, kind and approximate location', async () => {
  const m = await stub.start();
  const { up } = rig(m);
  up.load().start();
  up.registerPoint('rpi-abc-qs1', () => ({ point_id: 'rpi-abc-qs1', name: 'Bench — Quansheng radio', receiver: 'quansheng', detail: { app: 'RPi ALERT' },
    location_source: 'manual', lat: -27.4, lon: 153.0, location_note: 'Approximate' }));
  assert.ok(await until(() => up.status().label === 'Stub base'));
  const r = m.calls.find(c => c.fn === 'report_ingest_point').body.payload;
  assert.equal(r.receiver, 'quansheng');
  up.stop(); await m.close();
});

test('each batch done with says which bursts it held, and MegaNet is not sent them', async () => {
  const m = await stub.start();
  const { up } = rig(m), done = [];
  up.onSettled = (list) => done.push(...list);
  up.load().start();
  const t = Date.now();
  up.addReading({ point: 'rpi-abc-sdr1', protocol: 'alert', alert_id: 6129, value_raw: 1, ts: t, burst: [t, 'stick@151.5'] });
  up.addReading({ point: 'rpi-abc-sdr1', protocol: 'alert', alert_id: 6130, value_raw: 2, ts: t });
  up.sendNow();
  assert.ok(await until(() => up.status().accepted === 2));
  assert.deepEqual(done, [{ burst: [t, 'stick@151.5'], ok: true }]);
  assert.ok(!JSON.stringify(m.calls.filter(c => c.fn === 'ingest_http')).includes('stick@151.5'));
  // Refused outright: said as not stored.
  up.settled([{ burst: [t, 'a'] }, { burst: [t, 'b'] }], new Set([1]));
  up.settled([{ burst: [t, 'c'] }], null);
  assert.deepEqual(done.slice(1).map(x => x.ok), [true, false, false]);
  up.stop(); await m.close();
});

test('what Flood-Net set aside as noise is not called stored, and its refusals are found among the rest', async () => {
  const m = await stub.start();
  const { up } = rig(m);
  const settled = [], sent = [], answers = [];
  up.onSettled = (l) => settled.push(...l); up.onSent = (n) => sent.push(n);
  up.api.rpc = async () => ({ status: 200, body: Object.assign({ accepted: 0, duplicates: 0, rejected: [] }, answers.shift()) });
  up.load();
  const add = (aid, src, raw) => up.addReading({ point: 'p', protocol: 'alert2', alert_id: aid, value_raw: raw || 5, ts: Date.now(), src, burst: [aid, 'k'] });
  // Three through 900 and two through 901: three were set aside, so 900 is the noisy one, and the refused one is 901's second.
  add(1, 900); add(2, 901); add(3, 900); add(4, 901); add(5, 900);
  answers.push({ accepted: 1, held: 3, rejected: [{ i: 1, why: 'no' }] });
  await up.flush();
  assert.deepEqual(settled.map(x => [x.burst[0], x.held ? 'held' : x.ok ? 'stored' : 'refused']), [[1, 'held'], [2, 'stored'], [3, 'held'], [4, 'refused'], [5, 'held']]);
  assert.deepEqual(sent, [{ stored: 1, had: 0, held: 3, refused: 1 }]);
  assert.equal(up.status().held ?? up.st.held, 3);
  // One reading by both relays is not held for the noisy one's sake.
  const r = (alert_id, src) => ({ protocol: 'alert2', alert_id, value_raw: 5, src });
  assert.deepEqual([...up.heldOnes([r(1, 900), r(1, 901), r(2, 900)], 1)], [2]);
  // Two relays that would each fit: which is not known, so none is marked.
  up.noisy = new Set();
  assert.equal(up.heldOnes([r(1, 910), r(2, 911)], 1), null);
  assert.deepEqual([...up.noisy], []);
  assert.equal(up.heldOnes([{ protocol: 'alert', alert_id: 1, value_raw: 5 }], 0).size, 0);
  up.stop?.(); m.server?.close?.(); m.close?.();
});
