'use strict';
// The dashboard's close-up (0.32): the worker's own fine looks, 50 a second,
// held at their strongest and sent with each spectrum; and the stick's status
// cutting them to its channels for the page.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { SdrSession } = require('../lib/devices/sdr');

const CloseUp = require('../web/closeup');

const WORKER = path.join(__dirname, '..', 'lib', 'devices', 'sdr-worker.js');
const RATE = 240000;

// Seconds of noise as u8 IQ, with a short tone: { at s, ms, hz offset, amp }.
function band(seconds, tone) {
  const n = Math.round(seconds * RATE), u8 = new Uint8Array(2 * n);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const t0 = Math.round(tone.at * RATE), t1 = t0 + Math.round(tone.ms / 1000 * RATE);
  for (let i = 0; i < n; i++) {
    let a = (rnd() - 0.5) * 6, b = (rnd() - 0.5) * 6;
    if (i >= t0 && i < t1) { const ph = 2 * Math.PI * tone.hz * i / RATE; a += tone.amp * Math.cos(ph); b += tone.amp * Math.sin(ph); }
    u8[2 * i] = Math.max(0, Math.min(255, Math.round(127.5 + a)));
    u8[2 * i + 1] = Math.max(0, Math.min(255, Math.round(127.5 + b)));
  }
  return u8;
}

function spectra(u8) {
  const cfg = { deviceRate: RATE, channelOffsetHz: 0, format: 'BINARY', gate: true, squelchDb: 8, alert2: false };
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: { cfg, audio: false } });
    const out = [], STEP = 32768;
    let fed = 0;
    w.on('error', reject);
    w.on('message', (m) => {
      if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); return; }
      if (m.type === 'spectrum') out.push(m);
      if (m.type === 'ready' || m.type === 'fed') {
        if (fed >= u8.length) { if (m.type === 'fed') { w.terminate(); resolve(out); } return; }
        const chunk = u8.slice(fed, Math.min(u8.length, fed + STEP));
        fed += STEP;
        w.postMessage({ type: 'iq', buf: chunk.buffer }, [chunk.buffer]);
      }
    });
  });
}

const median = a => Array.from(a).sort((x, y) => x - y)[a.length >> 1];

test('a 30 ms tone between the spectrum\'s own looks stands out in the fine looks, at its own frequency', async () => {
  const hz = 20000, sp = await spectra(band(3.2, { at: 1.53, ms: 30, hz, amp: 40 }));
  assert.ok(sp.length >= 3);
  const withPeak = sp.filter(m => m.peak);
  assert.equal(withPeak.length, sp.length, 'every spectrum carries the fine looks');
  for (const m of withPeak) assert.equal(m.peak.length, 2048);
  // The bin the tone is in, negative frequencies first.
  const k = 1024 + Math.round(hz / (RATE / 2048));
  const lift = withPeak.map(m => m.peak[k] - median(m.peak));
  const best = Math.max(...lift);
  assert.ok(best > 20, 'the tone, ' + best.toFixed(1) + ' dB over the fine floor');
  // Its neighbours a few kHz away stay near the floor: the tone's own shape, not a bar.
  const at = lift.indexOf(best), m = withPeak[at], far = m.peak[k + 30] - median(m.peak);
  assert.ok(far < 10, 'four kHz off it, ' + far.toFixed(1) + ' dB');
  // The pipeline's own averaged spectrum shows it far weaker, if at all.
  const kc = 128 + Math.round(hz / (RATE / 256)), avg = Math.max(...sp.map(s => s.db[kc] - median(s.db)));
  assert.ok(best > avg + 10, 'fine ' + best.toFixed(1) + ' dB, averaged ' + avg.toFixed(1) + ' dB');
});

test('the status cuts the fine looks to the channels and 30 kHz either side, the stronger of the last two', () => {
  const N = 2048, a = new Float32Array(N).fill(-60), b = new Float32Array(N).fill(-60);
  a[1100] = -10; b[1180] = -20;
  const s = Object.create(SdrSession.prototype);
  s.peaks = [a, b];
  s.spectrum = { rate: 1024000 };
  s.channels = [{ spec: { inBand: true, freqHz: 151.5e6 } }, { spec: { inBand: true, freqHz: 151.6e6 } }, { spec: { inBand: false, freqHz: 152.5e6 } }];
  const z = s.zoomSpectrum({ centerHz: 151.55e6 });
  assert.equal(z.binHz, 500);
  assert.ok(z.lo <= 151.47e6 && z.lo > 151.469e6);
  const hiHz = z.lo + (z.db.length - 1) * z.binHz;
  assert.ok(hiHz >= 151.63e6 && hiHz < 151.631e6);
  const i0 = Math.round((z.lo - (151.55e6 - 512000)) / 500);
  assert.equal(z.db[1100 - i0], -10);
  assert.equal(z.db[1180 - i0], -20);
  assert.equal(z.db[1150 - i0], -60);
  assert.ok(z.db.length < 400, z.db.length + ' bins');
  assert.deepEqual(z.looks, [], 'no times, no seconds apart');
  // The two seconds apart, oldest first, for the page's row a second.
  s.peakTs = [1000, 2000];
  const l = s.zoomSpectrum({ centerHz: 151.55e6 }).looks;
  assert.deepEqual(l.map(x => x.t), [1000, 2000]);
  assert.deepEqual([l[0].db[1100 - i0], l[0].db[1180 - i0], l[1].db[1100 - i0], l[1].db[1180 - i0]], [-10, -60, -60, -20]);
  assert.equal(l[0].db.length, z.db.length);
  s.peaks = null;
  assert.equal(s.zoomSpectrum({ centerHz: 151.55e6 }), null);
});

test('the close-up: 5 px a second, and each burst where its middle fell', () => {
  assert.equal(CloseUp.rows(600, 360), 120);
  assert.equal(CloseUp.rows(100, 360), 60);
  assert.equal(CloseUp.rows(2000, 360), 360);
  assert.deepEqual([200, 180, 64, 45].map(CloseUp.time), ['3 min 20 s', '3 min', '1 min', '50 s']);
  const T0 = 1e12, b = (t, ms) => ({ hz: 151.5e6, b: { t: T0 - t, ms } });
  // The same whether its rows are a second each, four a second, or some of each.
  const every = (s, n) => Array.from({ length: n / s }, (_, i) => ({ t: T0 - i * s * 1000, s }));
  const mixed = every(0.25, 4).concat(every(1, 30).filter(r => r.t <= T0 - 4000));
  for (const zrows of [every(1, 30), every(0.25, 30), mixed]) {
    const at = (marks, sec) => CloseUp.marks({ zrows, marks }, sec || 200).map(m => +m.row.toFixed(6));
    // Two bursts in one second, and two either side of a second's edge.
    assert.deepEqual(at([b(400, 200), b(700, 200), b(2900, 0), b(3100, 0)]), [0.5, 0.8, 2.9, 3.1]);
    // Whatever order they came in, newest first.
    assert.deepEqual(at([b(5000, 0), b(1500, 0)]), [1.5, 5]);
    // Just decoded, its row not here yet: at the top. Past the foot, or older than the rows kept: not drawn.
    assert.deepEqual(at([b(-600, 0)]), [0]);
    assert.deepEqual(at([b(-5000, 0)]), []);
    assert.deepEqual(at([b(12500, 0)], 10), []);
    assert.deepEqual(at([b(60000, 0)]), []);
    // A decoder 3 s behind said it late: where it was on the air.
    assert.deepEqual(at([{ hz: 1, b: { t: T0 - 1000, endT: T0 - 4000, ms: 0 } }]), [4]);
  }
  assert.deepEqual(CloseUp.marks({ marks: [b(0, 0)] }, 10), []);
});

test('the close-up: a column a bin, none of them wider than it is', () => {
  const span = [1000000, 1004000], n = CloseUp.cols([0, 500000], 500);
  assert.equal(n, 1000);
  assert.equal(CloseUp.cols([0, 500000]), 480);
  const db = [-60, -60, -20, -60, -50, -60, -60, -60];
  assert.deepEqual(Array.from(CloseUp.cut(db, 1000000, 500, -60, span, 8)), [0, 0, 40, 0, 10, 0, 0, 0]);
  assert.deepEqual(Array.from(CloseUp.cut(db, 1000000, 500, -60, span, 4)), [0, 40, 10, 0], 'fewer columns: the strongest in each');
  // A stick that reaches only part of it.
  assert.deepEqual(Array.from(CloseUp.cut([-50, -60], 1003000, 500, -60, span, 8)), [NaN, NaN, NaN, NaN, NaN, NaN, 10, 0]);
});

test('the close-up: the live traces are its rows, and the row a second fills what they leave', () => {
  const T0 = 1e12, row = (...v) => Float32Array.from(v), R = [], show = () => R.map(r => [r.t - T0, +r.s.toFixed(3), ...r.db]);
  // Before the page is live: a row a second.
  CloseUp.second(R, T0, row(1, 1)); CloseUp.second(R, T0 + 1000, row(2, 2));
  // Live from half way through the next.
  CloseUp.live(R, 'a', T0 + 1750, 0.25, row(5, NaN));
  CloseUp.live(R, 'a', T0 + 2000, 0.25, row(6, NaN));
  CloseUp.second(R, T0 + 2000, row(3, 3));
  assert.deepEqual(show(), [[2000, 0.25, 6, 3], [1750, 0.25, 5, 3], [1500, 0.5, 3, 3], [1000, 1, 2, 2], [0, 1, 1, 1]]);
  // A second the live ones cover adds no row; another stick's of the same moment joins it.
  for (let i = 1; i <= 4; i++) { CloseUp.live(R, 'a', T0 + 2000 + i * 250, 0.25, row(7, 1)); CloseUp.live(R, 'b', T0 + 2060 + i * 250, 0.25, row(NaN, 8)); }
  CloseUp.second(R, T0 + 3000, row(9, 9));
  assert.equal(R.length, 9);
  assert.deepEqual(show().slice(0, 2), [[3000, 0.25, 7, 8], [2750, 0.25, 7, 8]]);
  // The page hidden for two seconds, then back: they go in where they belong.
  CloseUp.live(R, 'a', T0 + 5250, 0.25, row(7, 1));
  CloseUp.second(R, T0 + 4000, row(4, 4)); CloseUp.second(R, T0 + 5000, row(5, 5));
  assert.deepEqual(show().slice(0, 4).map(r => r.slice(0, 3)), [[5250, 0.25, 7], [5000, 1, 5], [4000, 1, 4], [3000, 0.25, 7]]);
  // By the second down from the top, and no more kept than asked.
  assert.equal(CloseUp.at(R, 0.1).t, T0 + 5250);
  assert.equal(CloseUp.at(R, 1.3).t, T0 + 4000);
  assert.equal(CloseUp.at(R, 60), null);
  CloseUp.trim(R, 2);
  assert.deepEqual(show().map(r => r[0]), [5250, 5000, 4000]);
});

test('the stick: what a decoder says late is timed when it was on the air', () => {
  const s = Object.create(SdrSession.prototype), got = [], ch = { backlog: 2048000, counts: { bursts: 0 } };
  s.bytesPerSec = 2048000;
  s.spectrumSource = () => ch; s.holdSpectrum = () => {}; s.cfg = () => ({}); s.tuneHelp = { burst() {} };
  s.agent = { deviceEvent: (_, type, d) => got.push(d) };
  const now = Date.now();
  s.onWorker(ch, { type: 'spectrum', peak: new Float32Array(4) });
  s.onWorker(ch, { type: 'burst', ms: 300, peakDb: -20, nfDb: -60 });
  assert.ok(Math.abs(now - 1000 - s.peakTs[0]) < 200);
  assert.ok(Math.abs(now - 1100 - got[0].endT) < 200);
});

test('the burst list: the newest by when they ended, back past the waterfall, on the channels in view', () => {
  const T = 1e12, b = (ago, key, late = 200) => ({ t: T - ago * 1000 + late, endT: T - ago * 1000, receiver: key, key });
  const hzOf = (x) => ({ a: 151.5e6, b: 151.525e6 }[x.key] || null);
  // As the page keeps them, newest read first: the 3 s one was read later than the 2 s one.
  const bursts = [b(1, 'a'), b(3, 'b', 1900), b(2, 'a'), b(5, 'other'), b(400, 'b'), b(9000, 'a')];
  assert.deepEqual(CloseUp.list(bursts, hzOf, 10).map(m => (T - m.b.endT) / 1000), [1, 2, 3, 400, 9000]);
  assert.deepEqual(CloseUp.list(bursts, hzOf, 2).map(m => (T - m.b.endT) / 1000), [1, 2]);
  assert.equal(CloseUp.list(bursts, hzOf, 1)[0].hz, 151.5e6);
  assert.deepEqual(CloseUp.list(undefined, hzOf, 5), []);
  assert.equal(CloseUp.key(JSON.parse(JSON.stringify(bursts[1]))), CloseUp.key(bursts[1]), 'the Pi\'s copy and the live one are one burst');
  assert.notEqual(CloseUp.key(bursts[0]), CloseUp.key({ ...bursts[0], receiver: 'b' }));
});
