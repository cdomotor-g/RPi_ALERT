'use strict';
// The close-up's trace, live (0.42): the stick takes its own looks at the
// samples while asked, apart from the decoders, and stops by itself; it cuts
// and packs each; the web server asks only while a page shows it, and tells only
// that page; and the page's own keeping of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { SdrSession } = require('../lib/devices/sdr');
const { lookWindow } = require('../lib/devices/peak-looks');
const { AlertDsp } = require('../lib/meganet-codecs');
const { WebServer } = require('../lib/web/server');
const LiveTrace = require('../web/livetrace');

const RATE = 960000, LIMIT = 20 * 2 * RATE;

function noise(seconds, tone) {
  const n = Math.round(seconds * RATE), u8 = Buffer.alloc(2 * n);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < n; i++) {
    let a = (rnd() - 0.5) * 6, b = (rnd() - 0.5) * 6;
    if (tone && i >= tone.at * RATE && i < (tone.at + tone.s) * RATE) { const ph = 2 * Math.PI * tone.hz * i / RATE; a += 40 * Math.cos(ph); b += 40 * Math.sin(ph); }
    u8[2 * i] = Math.round(127.5 + a); u8[2 * i + 1] = Math.round(127.5 + b);
  }
  return u8;
}

function stick() {
  const s = Object.create(SdrSession.prototype), sent = [], got = [];
  const ch = { spec: { inBand: true, freqHz: 151.5e6 }, backlog: 0, worker: {}, feed: b => sent.push(b.length) };
  Object.assign(s, { key: 'sdr-1', state: 'running', bytesPerSec: 2 * RATE, bytesIn: 0, channels: [ch],
    agent: { board: { memMb: 4096 }, emit: (type, m) => got.push([type, m]) }, cfg: () => ({ centerHz: 151.55e6, sampleRate: RATE }) });
  return { s, ch, sent, got };
}
const pour = (s, u8) => { for (let i = 0; i < u8.length; i += 65536) s.onIq(u8.subarray(i, i + 65536)); };

test('the looks\' window and scale are the pipeline\'s own', () => {
  const p = new AlertDsp.Pipeline({}); p.configure({ deviceRate: 240000, channelOffsetHz: 0, fftSize: 2048 });
  const { win, norm } = lookWindow(2048);
  assert.deepEqual(Array.from(win), Array.from(p.win));
  assert.ok(Math.abs(norm / p.specNorm - 1) < 1e-9);
});

test('the stick: nothing live unless asked, four a second when it is, whatever its decoders are busy with', () => {
  const u8 = noise(4, { at: 1.6, s: 0.1, hz: -50000 }), off = stick(), on = stick();
  pour(off.s, u8);
  assert.equal(off.got.length, 0);
  on.ch.backlog = 9 * 2 * RATE;             // a decoder held up nine seconds by a burst
  assert.equal(on.s.askLive(), 4);
  pour(on.s, u8);
  assert.ok(on.got.length >= 15 && on.got.length <= 16, on.got.length + ' in 4 s');
  assert.equal(on.sent.length, off.sent.length, 'the decoders get what they always did');
  // The 100 ms burst on 151.5 MHz is in one trace (two if it straddles them).
  const strong = on.got.filter(([, m]) => { const t = LiveTrace.next(null, m, 0); return t.db[Math.round((151.5e6 - t.lo) / t.binHz)] > -30; }).length;
  assert.ok(strong === 1 || strong === 2, strong + ' with the burst');
  // No page has asked for a while: it stops by itself.
  on.s.live.until = Date.now() - 1;
  const was = on.got.length;
  pour(on.s, u8);
  assert.equal(on.got.length, was);
  assert.equal(on.s.live, null);
});

test('the stick: two a second while a decoder is close to losing samples, none when it is not running', () => {
  const { s, ch } = stick();
  assert.equal(s.askLive(), 4);
  ch.backlog = LIMIT / 2 + 1;
  assert.equal(s.askLive(), 2);
  ch.backlog = 0;
  assert.equal(s.askLive(), 2, 'and for a minute after');
  s.liveSlowUntil = Date.now() - 1;
  assert.equal(s.askLive(), 4);
  s.state = 'unplugged';
  assert.equal(s.askLive(), 0);
});

test('the stick\'s live trace, packed, comes back to within a quarter of a dB on the page', () => {
  const { s, got } = stick(), db = new Float32Array(2048).fill(-61.3);
  db[1024 - Math.round(50000 / (RATE / 2048))] = -12.4;   // 151.5 MHz: 50 kHz below the centre
  s.onLive(db, 250);
  assert.equal(got[0][0], 'live-trace');
  assert.ok(got[0][1].ms === 250 && Math.abs(got[0][1].t - Date.now()) < 1000, 'when, for its row of waterfall');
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
