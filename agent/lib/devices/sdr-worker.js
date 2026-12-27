'use strict';
// One RTL-SDR's receive chain, in a worker thread: u8 IQ chunks from rtl_sdr
// in, MegaNet's AlertDsp.Pipeline (the website's own decoder) in the middle,
// decodes, burst stats, a coarse spectrum and gated audio out.
//
// A burst decode tries 45 carrier/timing combinations and takes a second or
// two on a Pi; here it cannot hold up the serial ports or the web page.
//
// Recording (lib/recorder.js): with `record` on, every burst the squelch
// opens on goes out as well, as the pipeline holds it once its decode is done
// — the channel's own 240 ksps IQ, centred on it, over the window the decoder
// read (the burst and 0.4 s either side), from the pipeline's float ring and
// scaled to fill a byte (its own u8 capture is too quiet for a weak channel).
//
// ALERT2 (alert2-air.js): a burst the legacy decoder read nothing in — no
// reading, not even a repeat or a shadow — and long enough to hold a frame is
// tried as ALERT2 off the same window, before its decode goes out, so that
// the decode says what it was. Off with receivers.sdr.alert2 false.
//
// Between bursts (receivers.sdr.watch, MegaNet #259 part 2): 'always' feeds the
// pipeline every sample, as before 0.18. 'bursts' puts MegaNet's BurstWatch in
// front of it: the stick's bytes kept, the channel looked at 25 times a second,
// the pipeline fed only from a second before something shows — the same
// readings, a fraction of the work. 'check' feeds this pipeline every sample,
// its readings posted as ever, and a second, watched pipeline the same samples:
// the readings each got are matched up 20 s of signal later, and how they
// compare — and what each cost — goes to the card every 10 s ('watchCheck').

const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { AlertDsp } = require('../meganet-codecs');
const { CarrierMeter } = require('./carrier');
const { toU8 } = require('../recorder');
const Air = require('./alert2-air');

const PREROLL_S = 0.15, HANG_S = 0.25, MAX_CLIP_S = 4;
const ALERT2_MIN_MS = 100;  // a sync and a first block are 153 ms
const SPEC_BINS = 256;
const PEAK_HZ = 50;         // the close-up's own looks: about every 20 ms (0.32)
const LIVE_LEASE_MS = 5000; // how long one ask for the live trace lasts (0.42)

let audioOn = !!(workerData && workerData.audio);
let recordOn = !!(workerData && workerData.cfg && workerData.cfg.record);
let alert2On = !(workerData && workerData.cfg && workerData.cfg.alert2 === false);
let levels = 0;
let clip = null;            // gated audio being collected: { parts: [], n }
let preroll = [];           // the last PREROLL_S of audio, for the start of a burst
let prerollN = 0;
let closedAt = 0;
let processed = 0;
let watch = null;           // 'bursts': the BurstWatch in front of the pipeline
let shadow = null;          // 'check': { pipe, watch, seen, ... } — the watched one beside it

const pipe = new AlertDsp.Pipeline((m) => {
  switch (m.type) {
    case 'decode': {
      if (shadow) for (const r of m.readings) seenBy('a', r);
      // The window just decoded ends where the samples do (within a chunk):
      // the ring's last `seconds` are that burst, as the decoder read it.
      const n = Math.min(pipe.ringR.length, pipe.total, Math.round((m.seconds + 0.05) * AlertDsp.FS_IN));
      const alert2 = alert2On && m.burst && !m.all && !(m.shadows || []).length && m.burst.ms >= ALERT2_MIN_MS ? tryAlert2(n, m) : null;
      parentPort.postMessage({ type: 'decode', readings: m.readings, shadows: m.shadows, burst: m.burst, all: m.all,
        ms: m.ms, combos: m.combos, seconds: m.seconds, format: m.format, carrier: m.trace ? m.trace.carrierHz : null,
        cfo: meter.take(m.burst && m.burst.t), copies: m.copies || [], alert2, compare: m.compare || null });
      if (recordOn && m.burst) {
        const rec = toU8(pipe.ringR, pipe.ringI, pipe.total, n);
        parentPort.postMessage({ type: 'recording', buf: rec.buf, scale: rec.scale, rate: AlertDsp.FS_IN, seconds: n / AlertDsp.FS_IN, burst: m.burst,
          format: m.format, readings: m.readings.map(r => ({ id: r.sensorId, value: r.value })), all: m.all, shadows: (m.shadows || []).length,
          alert2: alert2 ? alert2.frames.map(f => ({ ok: f.ok, len: f.len, pdus: f.pdus.length })) : null }, [rec.buf]);
      }
      break;
    }
    case 'burst':
      parentPort.postMessage({ type: 'burst', ms: m.ms, peakDb: m.peakDb, nfDb: m.nfDb });
      break;
    case 'level':
      // ~10 a second from the pipeline; two a second is plenty for a dashboard.
      if (++levels % 5 === 0) parentPort.postMessage({ type: 'level', level: m });
      break;
    case 'spectrum': {
      // 2048 bins → 256, max-hold within each, for the dashboard's little plot.
      const k = m.db.length / SPEC_BINS, out = new Array(SPEC_BINS);
      for (let i = 0; i < SPEC_BINS; i++) {
        let mx = -200;
        for (let j = 0; j < k; j++) mx = Math.max(mx, m.db[i * k + j]);
        out[i] = Math.round(mx * 10) / 10;
      }
      // With it, the strongest of the close-up's own looks since the last one:
      // every bin, at the FFT's full detail (about 500 Hz a bin).
      const pk = peak.take();
      parentPort.postMessage({ type: 'spectrum', db: out, floorDb: m.floorDb, peakDb: m.peakDb, rate: m.rate, peak: pk }, pk ? [pk.buffer] : []);
      break;
    }
    case 'audio':
      gateAudio(m.pcm, m.rate);
      break;
    default:
      break;
  }
});

// The ring's last n samples, tried as ALERT2: a frame starting in the burst
// the gate saw — the middle of the window decoded (m.seconds, the burst's
// margin either side of it the same), from just before the gate opened.
// → alert2-air.js plain(), or an error.
function tryAlert2(n, m) {
  const CAP = pipe.ringR.length, start = pipe.total - n;
  const re = new Float32Array(n), im = new Float32Array(n);
  for (let k = 0; k < n; k++) { const p = (start + k) % CAP; re[k] = pipe.ringR[p]; im[k] = pipe.ringI[p]; }
  const ms = m.burst.ms / 1000, from = n / AlertDsp.FS_IN - m.seconds + Math.max(0, (m.seconds - ms) / 2);
  try { return Air.plain(Air.receive(re, im, { syncFrom: from - 0.15, syncTo: from + ms - 0.1 })); } catch (e) { return { frames: [], ms: 0, error: String((e && e.stack) || e) }; }
}

function gateAudio(pcm, rate) {
  if (!audioOn) return;
  const now = processed / pipe.cfg.deviceRate;      // seconds of signal, not wall time
  if (pipe.open) {
    if (!clip) { clip = { parts: preroll.slice(), n: prerollN, rate }; }
    closedAt = now;
  }
  if (clip) {
    clip.parts.push(pcm); clip.n += pcm.length;
    if ((!pipe.open && now - closedAt > HANG_S) || clip.n > MAX_CLIP_S * rate) {
      const out = new Float32Array(clip.n);
      let o = 0;
      for (const p of clip.parts) { out.set(p, o); o += p.length; }
      parentPort.postMessage({ type: 'audio', pcm: out, rate }, [out.buffer]);
      clip = null; preroll = []; prerollN = 0;
    }
    return;
  }
  preroll.push(pcm); prerollN += pcm.length;
  while (preroll.length > 1 && prerollN - preroll[0].length > PREROLL_S * rate) prerollN -= preroll.shift().length;
}

parentPort.on('message', (m) => {
  try {
    if (m.type === 'iq') {
      const u8 = new Uint8Array(m.buf);
      if (pipe.cfg.specHz) { peak.feed(u8); liveTick(u8.length >> 1); }
      if (watch) watch.feed(u8);
      else {
        const t0 = shadow ? performance.now() : 0;
        pipe.feed(u8);
        meter.after((u8.length >> 1) * AlertDsp.FS_BB / pipe.cfg.deviceRate);
        if (shadow) {
          const t1 = performance.now();
          shadow.watch.feed(u8);
          shadow.msA += t1 - t0; shadow.msB += performance.now() - t1;
        }
      }
      processed += u8.length >> 1;
      if (shadow) checkTick();
      parentPort.postMessage({ type: 'fed', bytes: u8.length });
    } else if (m.type === 'config') {
      if ('audio' in m.cfg) audioOn = !!m.cfg.audio;
      if ('record' in m.cfg) recordOn = !!m.cfg.record;
      if ('alert2' in m.cfg) alert2On = m.cfg.alert2 !== false;
      pipe.configure(Object.assign({}, m.cfg, { audio: audioOn }));
      if (shadow) shadow.pipe.configure(shadowCfg(m.cfg));
      if ('watch' in m.cfg) setWatch(m.cfg.watch);
    } else if (m.type === 'live') {
      live.hz = Math.max(1, Math.min(10, Number(m.hz) || 0)); live.until = Date.now() + LIVE_LEASE_MS;
    } else if (m.type === 'reset') {
      pipe.reset(); clip = null; preroll = []; prerollN = 0; processed = 0;
      if (watch) watch.reset();
      if (shadow) { shadow.pipe.reset(); shadow.watch.reset(); }
      meter.cur = null; meter.ring = pipe.audio; meter.lastPos = pipe.audio ? pipe.audioPos : 0;
    }
  } catch (e) {
    parentPort.postMessage({ type: 'error', message: String((e && e.stack) || e) });
  }
});

// The dashboard's close-up (0.32): the pipeline's own spectrum is a few looks
// a second, averaged, so a burst between them is missed and one caught is
// smeared. Here, PEAK_HZ looks a second at the stick's own samples, on the
// pipeline's FFT size, window and scale, and the strongest each bin reached
// is held until the next spectrum goes out. The first channel on a stick only
// (specHz), and on every sample whether or not the pipeline is being fed.
class PeakLooks {
  constructor() { this.N = 0; this.ring = null; this.pos = 0; this.fill = 0; this.since = 0; this.hold = null; this.quick = null; this.split = false; }
  setup() {
    const N = pipe.cfg.fftSize;
    if (N === this.N && this.win === pipe.win) return;
    this.N = N; this.win = pipe.win; this.ring = new Uint8Array(2 * N); this.pos = 0; this.fill = 0; this.since = 0;
    this.re = new Float32Array(N); this.im = new Float32Array(N); this.hold = null; this.quick = null;
  }
  feed(u8) {
    this.setup();
    const N = this.N, n = u8.length >> 1, step = Math.max(N, Math.round(pipe.cfg.deviceRate / PEAK_HZ));
    for (let at = step - this.since; at <= n; at += step) {
      if (at >= N) this.look(u8, at - N, 0);
      else if (this.fill + at >= N) this.look(u8, 0, N - at);
    }
    this.since = (this.since + n) % step;
    // The last N samples, for a look that starts in this chunk and ends in the next.
    const from = Math.max(0, n - N);
    for (let i = from; i < n; i++) { this.ring[2 * this.pos] = u8[2 * i]; this.ring[2 * this.pos + 1] = u8[2 * i + 1]; this.pos = (this.pos + 1) % N; }
    this.fill = Math.min(N, this.fill + n);
  }
  // N samples: the ring's last `old`, then the chunk's from `start`.
  look(u8, start, old) {
    const N = this.N, re = this.re, im = this.im, w = this.win;
    for (let k = 0; k < N; k++) {
      let a, b;
      if (k < old) { const p = 2 * ((this.pos - old + k + N) % N); a = this.ring[p]; b = this.ring[p + 1]; }
      else { const p = 2 * (start + k - old); a = u8[p]; b = u8[p + 1]; }
      re[k] = (a - 127.5) * w[k]; im[k] = (b - 127.5) * w[k];
    }
    AlertDsp.fft(re, im);
    // While someone watches the trace live, into its own hold (takeQuick).
    const h = this.split ? this.quick || (this.quick = new Float32Array(N)) : this.hold || (this.hold = new Float32Array(N));
    for (let k = 0; k < N; k++) { const pw = re[k] * re[k] + im[k] * im[k]; if (pw > h[k]) h[k] = pw; }
  }
  // dB, negative frequencies first (as the pipeline's spectrum), and start again.
  take() {
    this.merge();
    const h = this.hold; if (!h) return null;
    this.hold = null;
    return this.db(h);
  }
  // The same for the looks since the last takeQuick: the live trace's, several
  // a second. They count towards the next take() as well.
  takeQuick() {
    const q = this.quick; if (!q) return null;
    this.merge();
    return this.db(q);
  }
  merge() {
    const q = this.quick, h = this.hold; if (!q) return;
    this.quick = null;
    if (!h) { this.hold = q.slice(); return; }
    for (let k = 0; k < q.length; k++) if (q[k] > h[k]) h[k] = q[k];
  }
  db(h) {
    const N = this.N, half = N >> 1, out = new Float32Array(N), s = pipe.specNorm;
    for (let k = 0; k < N; k++) out[k] = 10 * Math.log10(h[(k + half) % N] * s + 1e-20);
    return out;
  }
}
const peak = new PeakLooks();

// The live trace (0.42): while a page shows the close-up, the strongest of the
// looks since the last, hz times a second, counted in samples. The looks are
// taken anyway, so what it adds is one conversion to dB and one message each.
// It is asked for every couple of seconds and stops by itself when that stops.
const live = { hz: 0, until: 0, n: 0 };
function liveTick(samples) {
  const on = live.hz > 0 && Date.now() < live.until;
  if (on !== peak.split) { peak.split = on; live.n = 0; }
  if (!on) return;
  const every = pipe.cfg.deviceRate / live.hz;
  live.n += samples;
  if (live.n < every) return;
  live.n = live.n >= 2 * every ? 0 : live.n - every;
  const db = peak.takeQuick();
  if (db) parentPort.postMessage({ type: 'live', db }, [db.buffer]);
}

// Each burst's carrier offset, from the pipeline's discriminator (lib/devices/carrier.js).
const meter = new CarrierMeter(pipe, AlertDsp.FS_BB);

// ── between bursts ──────────────────────────────────────────────────────────

function setWatch(mode) {
  const want = mode === 'bursts' || mode === 'check' ? mode : 'always';
  if (want === 'bursts') { if (!watch) watch = new AlertDsp.BurstWatch(pipe, { afterFeed: n => meter.after(n * AlertDsp.FS_BB / pipe.cfg.deviceRate) }); }
  else watch = null;
  if (want === 'check') { if (!shadow) shadow = makeShadow(); }
  else shadow = null;
}

// The watched pipeline's settings: the channel's, with nothing it would post
// for anybody — no spectrum, no audio, no lean-against-full of its own.
function shadowCfg(c) {
  const o = Object.assign({}, c, { specHz: 0, scopeHz: 1, audio: false, compare: false });
  delete o.watch; delete o.record; delete o.alert2; delete o.compareLean;
  return o;
}

function makeShadow() {
  const sh = { seen: new Map(), both: 0, onlyA: 0, onlyB: 0, msA: 0, msB: 0, lastPost: processed, awake0: 0, samples0: 0, diffs: [] };
  sh.pipe = new AlertDsp.Pipeline((m) => { if (m.type === 'decode') for (const r of m.readings) seenBy('b', r); });
  sh.pipe.configure(shadowCfg(pipe.cfg));
  sh.watch = new AlertDsp.BurstWatch(sh.pipe);
  return sh;
}

// A reading one of the two posted: matched with the other's 20 s of signal on.
function seenBy(who, r) {
  const k = r.sensorId + '=' + r.value, sh = shadow;
  let e = sh.seen.get(k);
  if (!e) { e = { a: 0, b: 0, at: processed }; sh.seen.set(k, e); }
  e[who]++;
}

function checkTick() {
  const sh = shadow, rate = pipe.cfg.deviceRate;
  for (const [k, e] of sh.seen) {
    if (processed - e.at < 20 * rate) break;          // in the order first read
    const both = Math.min(e.a, e.b);
    sh.both += both; sh.onlyA += e.a - both; sh.onlyB += e.b - both;
    if (e.a !== e.b && sh.diffs.length < 5) sh.diffs.push({ reading: k, always: e.a, watched: e.b });
    sh.seen.delete(k);
  }
  if (processed - sh.lastPost < 10 * rate) return;
  const st = sh.watch.stats;
  parentPort.postMessage({ type: 'watchCheck', both: sh.both, onlyAlways: sh.onlyA, onlyWatch: sh.onlyB, msAlways: sh.msA, msWatch: sh.msB,
    awake: st.awake - sh.awake0, samples: st.samples - sh.samples0, diffs: sh.diffs });
  Object.assign(sh, { both: 0, onlyA: 0, onlyB: 0, msA: 0, msB: 0, lastPost: processed, awake0: st.awake, samples0: st.samples, diffs: [] });
}

pipe.configure(Object.assign({ specHz: 1, scopeHz: 1, fftSize: 2048 }, (workerData && workerData.cfg) || {}, { audio: audioOn }));
setWatch(workerData && workerData.cfg && workerData.cfg.watch);
parentPort.postMessage({ type: 'ready' });
