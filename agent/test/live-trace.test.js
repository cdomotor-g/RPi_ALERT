'use strict';
// The close-up's trace, live (0.42): the worker sends the strongest of its
// looks several times a second while asked, and stops by itself; the stick cuts
// and packs it; the web server asks only while a page shows it, and tells only
// that page; and the page's own keeping of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { SdrSession } = require('../lib/devices/sdr');
const { WebServer } = require('../lib/web/server');
const LiveTrace = require('../web/livetrace');

const RATE = 240000, WORKER = path.join(__dirname, '..', 'lib', 'devices', 'sdr-worker.js');

function noise(seconds, tone) {
  const n = Math.round(seconds * RATE), u8 = new Uint8Array(2 * n);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < n; i++) {
    let a = (rnd() - 0.5) * 6, b = (rnd() - 0.5) * 6;
    if (tone && i >= tone.at * RATE && i < (tone.at + tone.s) * RATE) { const ph = 2 * Math.PI * tone.hz * i / RATE; a += 40 * Math.cos(ph); b += 40 * Math.sin(ph); }
    u8[2 * i] = Math.round(127.5 + a); u8[2 * i + 1] = Math.round(127.5 + b);
  }
  return u8;
}

// A worker fed u8, asked for the live trace at hz (0: not asked).
function run(u8, hz) {
  const cfg = { deviceRate: RATE, channelOffsetHz: 0, format: 'BINARY', gate: true, squelchDb: 8, alert2: false };
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: { cfg, audio: false } }), out = { live: [], spectrum: [] };
    let fed = 0;
    w.on('error', reject);
    w.on('message', (m) => {
      if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); return; }
      if (out[m.type]) out[m.type].push(m);
      if (m.type === 'ready' && hz) w.postMessage({ type: 'live', hz });
      if (m.type === 'ready' || m.type === 'fed') {
        if (fed >= u8.length) { w.terminate(); resolve(out); return; }
        const c = u8.slice(fed, fed + 16384); fed += 16384;
        w.postMessage({ type: 'iq', buf: c.buffer }, [c.buffer]);
      }
    });
  });
}

test('the worker: nothing live unless asked, four a second when it is, and the row a second loses nothing by it', async () => {
  const hz = 20000, u8 = noise(4, { at: 1.6, s: 0.03, hz }), k = 1024 + Math.round(hz / (RATE / 2048));
  const off = await run(u8, 0), on = await run(u8, 4), slow = await run(u8, 2);
  assert.equal(off.live.length, 0);
  assert.ok(on.live.length >= 14 && on.live.length <= 16, on.live.length + ' in 4 s');
  assert.ok(slow.live.length >= 7 && slow.live.length <= 8, slow.live.length + ' in 4 s');
  // The 30 ms tone is in one live trace (two if it straddles them).
  const strong = on.live.filter(m => m.db[k] > -30).length;
  assert.ok(strong === 1 || strong === 2, strong + ' with the tone');
  // The once-a-second looks are the same whether or not anyone is watching.
  assert.equal(on.spectrum.length, off.spectrum.length);
  on.spectrum.forEach((m, i) => assert.deepEqual(m.peak, off.spectrum[i].peak));
});

function stick() {
  const s = Object.create(SdrSession.prototype), sent = [], got = [];
  const ch = { spec: { inBand: true, freqHz: 151.5e6 }, backlog: 0, worker: {}, post: m => sent.push(m) };
  Object.assign(s, { key: 'sdr-1', state: 'running', bytesPerSec: 480000, channels: [ch], agent: { emit: (type, m) => got.push([type, m]) }, cfg: () => ({ centerHz: 151.55e6, sampleRate: 1024000 }) });
  return { s, ch, sent, got };
}

test('the stick: asks for four a second, two while a decoder is behind, none when it is not running', () => {
  const { s, ch, sent } = stick();
  assert.equal(s.askLive(), 4);
  ch.backlog = 600000;                      // over a second of samples
  assert.equal(s.askLive(), 2);
  ch.backlog = 0;
  assert.equal(s.askLive(), 2, 'and for a minute after');
  s.liveSlowUntil = Date.now() - 1;
  assert.equal(s.askLive(), 4);
  assert.deepEqual(sent.map(m => m.hz), [4, 2, 2, 4]);
  s.state = 'unplugged';
  assert.equal(s.askLive(), 0);
});

test('the stick\'s live trace, packed, comes back to within a quarter of a dB on the page', () => {
  const { s, ch, got } = stick(), db = new Float32Array(2048).fill(-61.3);
  db[1024 - 100] = -12.4;                   // 151.5 MHz: 50 kHz below the centre, 500 Hz a bin
  s.onLive(ch, db);
  assert.equal(got[0][0], 'live-trace');
  const st = LiveTrace.next(null, got[0][1], 1000), i = Math.round((151.5e6 - st.lo) / st.binHz);
  assert.ok(Math.abs(st.db[i] + 12.4) <= 0.26, String(st.db[i]));
  assert.ok(Math.abs(st.db[i + 5] + 61.3) <= 0.26);
  assert.ok(Math.abs(st.floor + 61.3) <= 0.26);
  assert.ok(st.db.length < 200, st.db.length + ' bins');
});

test('the page: a peak glows on and sinks, and the scale does not jump back at once', () => {
  const ev = (v) => ({ lo: 1, binHz: 500, base: -60, bins: Buffer.from([0, 0, 0, 0, v]).toString('base64') });
  const a = LiveTrace.next(null, ev(80), 0), b = LiveTrace.next(a, ev(0), 250), c = LiveTrace.next(b, ev(0), 500);
  assert.equal(a.glow[4], 40);
  assert.equal(b.db[4], -60);
  assert.ok(Math.abs(b.glow[4] - 37) < 0.01 && Math.abs(c.glow[4] - 34) < 0.01);
  assert.equal(LiveTrace.next(b, ev(0), 5000).glow[4], 0, 'after a gap, from scratch');
  assert.equal(LiveTrace.fresh(a, 1000), true);
  assert.equal(LiveTrace.fresh(a, 2000), false);
  assert.equal(LiveTrace.fresh(undefined, 0), false);
  const t = LiveTrace.top(null, 41, 0);
  assert.equal(t.v, 50);
  assert.equal(LiveTrace.top(t, 12, 3000).v, 50);
  assert.equal(LiveTrace.top(t, 12, 9000).v, 30);
  assert.equal(LiveTrace.top(t, 55, 100).v, 60);
});

test('the web server: the sticks are asked only while a page wants it, and only that page is told', () => {
  const agent = new EventEmitter(); let asked = 0;
  agent.config = { get: () => ({ web: {} }) };
  agent.devices = { sdrs: new Map([['a', { askLive: () => { asked++; return 4; } }]]) };
  const web = new WebServer(agent); web.wire(); clearInterval(web.keepAlive);
  const client = (id) => { const c = { _id: id, got: '', writableLength: 0, write(m) { this.got += m; } }; web.clients.add(c); return c; };
  const one = client('one'), two = client('two');
  agent.emit('tick');
  assert.equal(asked, 0);
  assert.deepEqual(web.live, { pages: 0, hz: 0 });
  web.wantLive('nobody');
  assert.equal(asked, 0);
  web.wantLive('two');
  assert.equal(asked, 1, 'at once');
  web.wantLive('two');
  assert.equal(asked, 1, 'then with the ticks');
  agent.emit('tick');
  assert.equal(asked, 2);
  assert.deepEqual(web.live, { pages: 1, hz: 4 });
  agent.emit('live-trace', { key: 'a' });
  assert.ok(!one.got.includes('live-trace') && two.got.includes('event: live-trace\ndata: {"key":"a"}'));
  // A page whose link has not taken the last one misses this one.
  const before = two.got; two.writableLength = 10;
  agent.emit('live-trace', { key: 'a' });
  assert.equal(two.got, before);
  two._liveUntil = Date.now() - 1;           // closed, or in a hidden tab
  agent.emit('tick');
  assert.equal(asked, 2);
  assert.equal(web.live.pages, 0);
});
