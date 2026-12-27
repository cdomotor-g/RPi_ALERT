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
  const T0 = 1e12, ztimes = Array.from({ length: 30 }, (_, i) => T0 - i * 1000);
  const b = (t, ms) => ({ hz: 151.5e6, b: { t: T0 - t, ms } });
  const at = (marks, rows) => CloseUp.marks({ ztimes, marks }, rows || 200).map(m => m.row);
  // Two bursts in one second, and two either side of a row's edge.
  assert.deepEqual(at([b(400, 200), b(700, 200), b(2900, 0), b(3100, 0)]), [0.5, 0.8, 2.9, 3.1]);
  // Whatever order they came in, newest first.
  assert.deepEqual(at([b(5000, 0), b(1500, 0)]), [1.5, 5]);
  // Just decoded, its row not here yet: at the top. Past the foot, or older than the rows kept: not drawn.
  assert.deepEqual(at([b(-600, 0)]), [0]);
  assert.deepEqual(at([b(-5000, 0)]), []);
  assert.deepEqual(at([b(12500, 0)], 10), []);
  assert.deepEqual(at([b(60000, 0)]), []);
  assert.deepEqual(CloseUp.marks({ marks: [b(0, 0)] }, 10), []);
});
