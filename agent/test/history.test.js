'use strict';
// The dashboard's graphs (lib/history.js): a minute at a time, per receiver,
// a day kept, and back after a restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { History, MINUTE, KEEP_MS } = require('../lib/history');

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return quiet; } };

function fakeAgent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-history-'));
  return Object.assign(new EventEmitter(), {
    dataDir: dir, log: quiet, board: { cores: 4 },
    devices: { status: () => ({
      sdrs: [
        { key: 'stick-a', name: 'RTL-SDR 1', level: { nfDb: -52.3 }, channels: [{ key: 'stick-a', name: 'RTL-SDR 1', level: { nfDb: -52.3 } }] },
        { key: 'stick-b', name: 'RTL-SDR 2', channels: [
          { key: 'stick-b', name: 'RTL-SDR 2 151.5', level: { nfDb: -60 } },
          { key: 'stick-b@151.95', name: 'RTL-SDR 2 151.95', level: { nfDb: -58 } }] },
      ],
      ports: [{ key: 'tty-1', kind: 'quansheng', name: 'Quansheng', state: 'running', detail: { nf_dbm: -121 } }],
    }) },
  });
}

test('bursts, readings and the noise floor, a minute at a time for each receiver', () => {
  const a = fakeAgent();
  let now = 100 * MINUTE + 5000;
  const h = new History(a, { now: () => now }).load();
  a.on('burst', h.onBurst); a.on('reading', h.onReading);
  a.emit('burst', { key: 'stick-b@151.95', receiver: 'RTL-SDR 2 151.95' });
  a.emit('burst', { key: 'stick-b@151.95', receiver: 'RTL-SDR 2 151.95' });
  a.emit('reading', { receiverKey: 'stick-b@151.95', receiver: 'RTL-SDR 2 151.95' });
  h.levels();
  now += 10000;
  a.devices.status = ((st) => () => { const s = st(); s.sdrs[0].level.nfDb = s.sdrs[0].channels[0].level.nfDb = -50.3; return s; })(a.devices.status);
  h.levels();
  now += MINUTE;
  a.emit('burst', { key: 'tty-1', receiver: 'Quansheng' });

  const g = h.get(0);
  const by = Object.fromEntries(g.rx.map(r => [r.key, r]));
  assert.deepEqual(by['stick-b@151.95'].rows, [[100 * MINUTE, 2, 1, -58, 0, 1, 0]]);
  assert.equal(by['stick-a'].rows[0][3], -51.3, 'the minute\'s floor is the average of its samples');
  assert.equal(by['stick-a'].unit, 'dBFS');
  assert.equal(by['tty-1'].unit, 'dBm');
  assert.deepEqual(by['tty-1'].rows.map(r => r.slice(0, 3)), [[100 * MINUTE, 0, 0], [101 * MINUTE, 1, 0]]);
  assert.equal(g.cores, 4);

  const later = h.get(101 * MINUTE);
  assert.deepEqual(later.rx.map(r => r.key), ['tty-1'], 'asked from a minute on: only what has rows since');
  a.removeAllListeners();
});

test('decoded messages: every reading counted, known or not to Flood-Net; failed bursts counted from their outcome', () => {
  const a = fakeAgent();
  const now = 100 * MINUTE;
  const h = new History(a, { now: () => now }).load();
  a.on('burst', h.onBurst); a.on('reading', h.onReading); a.on('burst-outcome', h.onOutcome);
  for (let i = 0; i < 4; i++) a.emit('burst', { key: 'stick-a', receiver: 'RTL-SDR 1' });
  // One burst a repeater filled with two messages, both from a listed station:
  // two messages, as Flood-Net counts them, not one.
  a.emit('reading', { receiverKey: 'stick-a', receiver: 'RTL-SDR 1', burstT: 1, burstFirst: true, station: { id: 7, name: 'Vincentia' } });
  a.emit('reading', { receiverKey: 'stick-a', receiver: 'RTL-SDR 1', burstT: 1, burstFirst: false, station: { id: 7, name: 'Vincentia' } });
  a.emit('burst-outcome', { key: 'stick-a', receiver: 'RTL-SDR 1', read: { readings: 2, copies: 0, shadows: 0, alert2: 0, decoded: true } });
  // One from an address the list does not have (or has only the decoder's name for).
  a.emit('reading', { receiverKey: 'stick-a', receiver: 'RTL-SDR 1', burstT: 2, burstFirst: true, station: { id: null, name: 'x' } });
  // One that decoded nothing, and one that was only a shadow of a stronger burst.
  a.emit('burst-outcome', { key: 'stick-a', receiver: 'RTL-SDR 1', read: { readings: 0, copies: 0, shadows: 0, alert2: 0, decoded: false } });
  a.emit('burst-outcome', { key: 'stick-a', receiver: 'RTL-SDR 1', read: { readings: 0, copies: 0, shadows: 1, alert2: 0, decoded: false } });
  // A repeat of a reading already heard is decoded, not failed.
  a.emit('burst-outcome', { key: 'stick-a', receiver: 'RTL-SDR 1', read: { readings: 0, copies: 1, shadows: 0, alert2: 0, decoded: true } });
  // A Quansheng radio tells no bursts: every reading is a message.
  a.emit('reading', { receiverKey: 'tty-1', receiver: 'Quansheng', station: { id: 3, name: 'Ipswich' } });
  const by = Object.fromEntries(h.get(0).rx.map(r => [r.key, r.rows[0]]));
  assert.deepEqual(by['stick-a'], [100 * MINUTE, 4, 3, null, 2, 1, 1], 'four bursts, three messages (two known), one burst decoded nothing');
  assert.deepEqual(by['tty-1'].slice(4), [1, 0, 0]);
  // A row saved before 0.31 is shorter: counting into it makes room.
  h.rx.get('stick-a').rows[0].length = 4;
  a.emit('reading', { receiverKey: 'stick-a', receiver: 'RTL-SDR 1', burstT: 3, burstFirst: true, station: { id: 9 } });
  assert.deepEqual(h.get(0).rx.find(r => r.key === 'stick-a').rows[0].slice(4), [1, 0, 0]);
  a.removeAllListeners();
});

test('a day is kept, and it is back after a restart', () => {
  const a = fakeAgent();
  let now = 2 * KEEP_MS;
  const h = new History(a, { now: () => now }).load();
  h.count('stick-a', 'RTL-SDR 1', 1, 0);
  now += KEEP_MS / 2;
  h.count('stick-a', 'RTL-SDR 1', 3, 2);
  h.sys.push([now - MINUTE, 51.2, 0.4, 30]);
  h.save();

  const again = new History(a, { now: () => now }).load();
  assert.equal(again.get(0).rx[0].rows.length, 2);
  assert.equal(again.get(0).sys.length, 1);
  now += KEEP_MS / 2 + MINUTE;
  const old = new History(a, { now: () => now }).load();
  assert.deepEqual(old.get(0).rx[0].rows.map(r => r[1]), [3], 'older than a day: gone');
});
