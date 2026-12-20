'use strict';
// A terminal on the Pi, for the times SSH is not there: on the Pi's own screen,
// on its web page from the home or office network, and from Flood-Net's Base
// Stations tab (docs/terminal.md).
//
// Every one of them is the same thing: root's helper starts /bin/login on a new
// pseudo-terminal (rpi-alert-priv terminal → rpi-alert-pty), and the agent
// carries the keys in and the screen out. login asks for an account and that
// account's own password, as at the Pi's keyboard, so neither the web page's
// password nor Flood-Net's admin sign-in is a way to a shell: each only gets as
// far as the login prompt. The agent never sees a password echo (login turns
// echo off) and keeps no keystrokes.
//
// The guards:
//   - off by default from anywhere but the Pi's own screen (web.terminal,
//     remote.terminal), and set on the Pi alone — Flood-Net cannot turn either on;
//   - from the web page: after its login, and only for a caller on a private
//     network; from Flood-Net: an administrator, through floodwarning.net;
//   - at most MAX_SESSIONS at once, OPENS_PER_ADDRESS openings per address per
//     ten minutes, closed after IDLE_MS without a key and MAX_MS in all;
//   - every session written down: who opened it, from where, when it ended and
//     why, in the agent's log and in /var/lib/rpi-alert/terminal/log.jsonl, with
//     what the screen showed (not what was typed), the last KEEP of them kept.

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const logm = require('./log');
const system = require('./system');

const MAX_SESSIONS = 2;
const IDLE_MS = 15 * 60 * 1000;
const MAX_MS = 4 * 60 * 60 * 1000;
const OPENS_PER_ADDRESS = 6;
const OPENS_WINDOW_MS = 10 * 60 * 1000;
const REPLAY_BYTES = 64 * 1024;          // what a page that joins late is shown
const TRANSCRIPT_BYTES = 512 * 1024;     // what is kept of each session's screen
const KEEP = 30;                          // sessions whose screen is kept
const LOG_LINES = 500;                    // sessions in log.jsonl
const MAX_INPUT = 16 * 1024;              // keys in one message

// RFC 1918, link-local, unique-local and loopback: the home or office network.
function isPrivateAddress(a) {
  a = String(a || '');
  if (a.startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  if (net.isIPv6(a)) {
    const l = a.toLowerCase();
    return l === '::1' || /^f[cd][0-9a-f]{2}:/.test(l) || /^fe[89ab][0-9a-f]:/.test(l);
  }
  return false;
}

// One frame to rpi-alert-pty: kind, length (4 bytes, big-endian), payload.
function frame(kind, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const h = Buffer.alloc(5);
  h.write(kind, 0, 1, 'latin1');
  h.writeUInt32BE(p.length, 1);
  return Buffer.concat([h, p]);
}

const SOURCES = { screen: 'the Pi\'s own screen', web: 'the web page', meganet: 'Flood-Net' };

class Session {
  constructor(mgr, id, info, child) {
    this.mgr = mgr; this.id = id; this.child = child;
    Object.assign(this, info);   // source, address, by, owner
    this.startedAt = Date.now();
    this.lastInputAt = Date.now();
    this.bytesOut = 0; this.bytesIn = 0;
    this.buf = [];  this.bufBytes = 0;
    this.subs = new Set();
    this.ended = false; this.why = null;
    this.transcript = null;
    try {
      fs.mkdirSync(mgr.dir, { recursive: true, mode: 0o700 });
      this.file = path.join(mgr.dir, new Date(this.startedAt).toISOString().replace(/[:.]/g, '-') + '-' + id.slice(0, 8) + '.txt');
      this.transcript = fs.openSync(this.file, 'a', 0o600);
      fs.writeSync(this.transcript, '# RPi ALERT terminal, from ' + SOURCES[this.source] + (this.address ? ' (' + this.address + ')' : '')
        + (this.by ? ' — ' + this.by : '') + ', ' + new Date(this.startedAt).toISOString() + '\n# what the screen showed; nothing typed is kept\n');
    } catch (_) { this.transcript = null; }
    child.stdout.on('data', (d) => this.output(d));
    child.stderr.on('data', (d) => this.output(d));
    child.on('error', (e) => this.end('could not start: ' + e.message));
    child.on('close', () => this.end(this.why || 'logged out'));
    child.stdin.on('error', () => {});
  }

  output(d) {
    this.bytesOut += d.length;
    this.buf.push(d); this.bufBytes += d.length;
    while (this.bufBytes > REPLAY_BYTES && this.buf.length > 1) this.bufBytes -= this.buf.shift().length;
    const before = this.bytesOut - d.length;
    if (this.transcript !== null && before < TRANSCRIPT_BYTES) {
      try { fs.writeSync(this.transcript, this.bytesOut > TRANSCRIPT_BYTES ? d.subarray(0, TRANSCRIPT_BYTES - before) : d); } catch (_) {}
    }
    for (const fn of this.subs) { try { fn({ data: d }); } catch (_) {} }
  }

  input(keys) {
    if (this.ended) return false;
    const b = Buffer.isBuffer(keys) ? keys : Buffer.from(String(keys), 'utf8');
    if (!b.length) return true;
    if (b.length > MAX_INPUT) throw Object.assign(new Error('too many keys at once'), { status: 413 });
    this.bytesIn += b.length;
    this.lastInputAt = Date.now();
    this.child.stdin.write(frame('d', b));
    return true;
  }

  resize(rows, cols) {
    rows = Math.round(Number(rows)); cols = Math.round(Number(cols));
    if (this.ended || !(rows >= 2 && rows <= 500 && cols >= 10 && cols <= 1000)) return;
    this.child.stdin.write(frame('r', rows + ' ' + cols));
  }

  // fn({data}) for each piece of screen, fn({end: why}) once. The screen so far comes first.
  subscribe(fn) {
    if (this.buf.length) fn({ data: Buffer.concat(this.buf) });
    if (this.ended) { fn({ end: this.why }); return () => {}; }
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  close(why) {
    if (this.ended) return;
    this.why = why;
    try { this.child.stdin.end(); } catch (_) {}
    const kill = setTimeout(() => { try { this.child.kill('SIGTERM'); } catch (_) {} }, 2000);
    if (kill.unref) kill.unref();
  }

  end(why) {
    if (this.ended) return;
    this.ended = true;
    this.why = why;
    if (this.transcript !== null) {
      try { fs.writeSync(this.transcript, '\n# ended ' + new Date().toISOString() + ': ' + why + '\n'); fs.closeSync(this.transcript); } catch (_) {}
      this.transcript = null;
    }
    for (const fn of this.subs) { try { fn({ end: why }); } catch (_) {} }
    this.subs.clear();
    this.mgr.ended(this);
  }

  brief() {
    return { id: this.id, source: this.source, address: this.address || null, by: this.by || null, startedAt: this.startedAt,
      endedAt: this.ended ? this.endedAt || Date.now() : null, why: this.ended ? this.why : null, bytesOut: this.bytesOut, bytesIn: this.bytesIn };
  }
}

class Terminals {
  constructor(agent, opts) {
    opts = opts || {};
    this.agent = agent;
    this.log = agent.log && agent.log.child ? agent.log.child('terminal') : logm.logger('terminal');
    this.dir = opts.dir || path.join(process.env.RPI_ALERT_DATA || '/var/lib/rpi-alert', 'terminal');
    this.spawn = opts.spawn || (() => spawn('sudo', ['-n', system.PRIV, 'terminal'], { stdio: ['pipe', 'pipe', 'pipe'] }));
    this.available = opts.available || (() => system.privAvailable());
    this.sessions = new Map();
    this.opens = new Map();   // address → [times]
    this.timer = setInterval(() => this.sweep(), 30000);
    if (this.timer.unref) this.timer.unref();
  }

  settings() {
    const c = this.agent.config.get();
    return { web: (c.web && c.web.terminal) || 'off', remote: !!(c.remote && c.remote.terminal) };
  }

  // Why a caller may not have a terminal, or null when they may.
  //   source 'screen': the Pi's own screen (or the rpi-alert command on it)
  //   source 'web': another machine, through the web page — ctx { authed, passwordSet, address }
  //   source 'meganet': an administrator on Flood-Net
  refusal(source, ctx) {
    ctx = ctx || {};
    const s = this.settings();
    if (source === 'screen') return null;
    if (source === 'web') {
      if (s.web !== 'private') return 'the terminal is off for the web page — turn it on at the Pi itself (Settings → Terminal), or use its own screen';
      if (!ctx.passwordSet) return 'the web page has no password yet, so it has no terminal — set one first (Settings → Web page)';
      if (!ctx.authed) return 'log in first';
      if (!isPrivateAddress(ctx.address)) return 'the terminal answers only callers on a private network (home or office), and ' + (ctx.address || 'this caller') + ' is not one';
      return null;
    }
    if (source === 'meganet') {
      if (!s.remote) return 'this base station does not let Flood-Net open a terminal — its owner can turn that on at the Pi (Settings → Terminal)';
      const mode = this.agent.config.get().remote.mode;
      if (mode !== 'manage') return 'this base station only reports to Flood-Net';
      return null;
    }
    return 'no such way in';
  }

  open(source, ctx) {
    ctx = Object.assign({}, ctx);
    // `by` is text a person chose (an administrator's display name): one line, no control characters,
    // so it cannot forge a line in the log, the history or a transcript's header.
    if (ctx.by) ctx.by = String(ctx.by).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, 200);
    const why = this.refusal(source, ctx);
    if (why) throw Object.assign(new Error(why), { status: 403 });
    if (!this.available()) throw Object.assign(new Error('the system helper is not installed (a development machine?)'), { status: 501 });
    this.sweep();
    const live = [...this.sessions.values()].filter(s => !s.ended);
    if (live.length >= MAX_SESSIONS) throw Object.assign(new Error(MAX_SESSIONS + ' terminals are open already — close one first'), { status: 429 });
    const key = source + ':' + (ctx.address || ctx.by || '');
    if (source !== 'screen') {
      const now = Date.now();
      const t = (this.opens.get(key) || []).filter(x => now - x < OPENS_WINDOW_MS);
      if (t.length >= OPENS_PER_ADDRESS) throw Object.assign(new Error('too many terminals opened from here — wait a few minutes'), { status: 429 });
      t.push(now); this.opens.set(key, t);
    }
    const id = crypto.randomBytes(16).toString('hex');
    const s = new Session(this, id, { source, address: ctx.address || '', by: ctx.by ? String(ctx.by).slice(0, 200) : '', owner: ctx.owner || null }, this.spawn());
    if (ctx.rows && ctx.cols) s.resize(ctx.rows, ctx.cols);
    this.sessions.set(id, s);
    this.log.warn('terminal opened from ' + SOURCES[source] + (ctx.address ? ' (' + ctx.address + ')' : '') + (ctx.by ? ' by ' + ctx.by : '') + ' [' + id.slice(0, 8) + ']');
    this.record({ event: 'open', id, source, address: ctx.address || null, by: ctx.by || null, at: s.startedAt });
    if (this.agent.emit) this.agent.emit('terminal');
    return s;
  }

  // A session, if the caller is the one who opened it.
  get(id, owner) {
    const s = this.sessions.get(String(id || ''));
    if (!s) return null;
    if (s.owner !== null && s.owner !== (owner || null)) return null;
    return s;
  }

  ended(s) {
    s.endedAt = Date.now();
    const mins = Math.round((s.endedAt - s.startedAt) / 60000);
    this.log.warn('terminal closed [' + s.id.slice(0, 8) + '] after ' + mins + ' min: ' + s.why);
    this.record({ event: 'close', id: s.id, source: s.source, address: s.address || null, by: s.by || null, at: s.endedAt,
      startedAt: s.startedAt, why: s.why, bytesOut: s.bytesOut, bytesIn: s.bytesIn });
    // An ended session stays a minute, so a page that was away sees how it ended.
    const t = setTimeout(() => { if (this.sessions.get(s.id) === s) this.sessions.delete(s.id); }, 60000);
    if (t.unref) t.unref();
    this.prune();
    if (this.agent.emit) this.agent.emit('terminal');
  }

  sweep() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.ended) continue;
      if (now - s.startedAt > MAX_MS) s.close('open for ' + MAX_MS / 3600000 + ' hours — closed');
      else if (now - s.lastInputAt > IDLE_MS) s.close('no key pressed for ' + IDLE_MS / 60000 + ' minutes — closed');
    }
    for (const [k, t] of this.opens) if (!t.some(x => now - x < OPENS_WINDOW_MS)) this.opens.delete(k);
  }

  record(entry) {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const f = path.join(this.dir, 'log.jsonl');
      fs.appendFileSync(f, JSON.stringify(entry) + '\n', { mode: 0o600 });
      const st = fs.statSync(f);
      if (st.size > 400 * 1024) {
        const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
        fs.writeFileSync(f, lines.slice(-LOG_LINES).join('\n') + '\n', { mode: 0o600 });
      }
    } catch (_) {}
  }

  // The newest sessions first, from log.jsonl.
  history(n) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(this.dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean); } catch (_) {}
    const out = [];
    for (const l of lines.reverse()) {
      try { const e = JSON.parse(l); if (e.event === 'close') out.push(e); } catch (_) {}
      if (out.length >= (n || 20)) break;
    }
    return out;
  }

  // Keep the screens of the last KEEP sessions.
  prune() {
    try {
      const files = fs.readdirSync(this.dir).filter(f => f.endsWith('.txt')).sort();
      for (const f of files.slice(0, Math.max(0, files.length - KEEP))) fs.unlinkSync(path.join(this.dir, f));
    } catch (_) {}
  }

  status() {
    const s = this.settings();
    return { web: s.web, remote: s.remote, max: MAX_SESSIONS, idleMin: IDLE_MS / 60000, maxHours: MAX_MS / 3600000,
      sessions: [...this.sessions.values()].map(x => x.brief()), history: this.history(20) };
  }

  stop() {
    clearInterval(this.timer);
    for (const s of this.sessions.values()) s.close('the agent stopped');
  }
}

// ── through Flood-Net ────────────────────────────────────────────────────────
//
// The Pi still never listens for Flood-Net. When an administrator opens a
// terminal, Flood-Net hands the Pi a request at its next check-in (verb
// terminal.open in lib/remote.js) carrying a session number and a key made for
// this one session; the Pi then calls out, to the same site its readings go to:
//
//   GET  <site>/api/term/pi/in?sid=…    keys and window sizes, waiting up to ~25 s for them
//   POST <site>/api/term/pi/out?sid=…   what the screen shows (end=1: it closed, and why)
//
// both with the header X-Term-Key. The site is the origin of the first
// meganet.endpoints entry that is not Supabase itself — floodwarning.net —
// which only the Pi can change; nothing in the request names it.

const RELAY_PATIENCE_MS = 3 * 60 * 1000;   // how long the relay may be out of reach before the terminal closes
const BATCH_MS = 40;

function relayOrigin(endpoints) {
  for (const e of endpoints || []) {
    let u; try { u = new URL(e); } catch (_) { continue; }
    if (u.protocol !== 'https:' || /(^|\.)supabase\.(co|in)$/i.test(u.hostname)) continue;
    return u.origin;
  }
  return null;
}

function relay(session, opts) {
  const { origin, sid, key, log } = opts;
  const doFetch = opts.fetch || fetch;
  const headers = { 'X-Term-Key': key };
  const url = (what, extra) => origin + '/api/term/pi/' + what + '?sid=' + sid + (extra || '');
  let pending = [], sending = false, endWhy = null, done = false, lastOk = Date.now();

  async function flush() {
    if (sending) return;
    sending = true;
    try {
      while (pending.length || endWhy !== null) {
        const body = Buffer.concat(pending); pending = [];
        const end = endWhy !== null && !pending.length;
        const res = await doFetch(url('out', end ? '&end=1&why=' + encodeURIComponent(String(endWhy).slice(0, 200)) : ''),
          { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/octet-stream' }, headers), body, signal: AbortSignal.timeout(20000) })
          .catch((e) => ({ ok: false, status: 0, e }));
        if (res.ok) lastOk = Date.now();
        else if (res.status === 404 || res.status === 403 || res.status === 410) { session.close('Flood-Net ended the session'); done = true; }
        if (end || done) { done = true; endWhy = null; break; }
        if (!res.ok && res.status === 0) {
          // Out of reach: keep what the screen showed and try again.
          if (Date.now() - lastOk <= RELAY_PATIENCE_MS) pending.unshift(body);
          await new Promise(r => setTimeout(r, 1000));
        }
        if (Date.now() - lastOk > RELAY_PATIENCE_MS) { session.close('Flood-Net could not be reached'); }
      }
    } finally { sending = false; }
  }

  let batch = null;
  const off = session.subscribe((ev) => {
    if (ev.data) {
      pending.push(ev.data);
      if (!batch) batch = setTimeout(() => { batch = null; flush(); }, BATCH_MS);
    }
    if (ev.end !== undefined) { endWhy = ev.end || 'closed'; clearTimeout(batch); batch = null; flush(); }
  });

  (async function keys() {
    let quiet = 0;
    while (!session.ended && !done) {
      let res;
      try {
        res = await doFetch(url('in'), { headers, signal: AbortSignal.timeout(35000) });
      } catch (e) { res = { ok: false, status: 0 }; }
      if (session.ended || done) break;
      if (res.status === 404 || res.status === 403 || res.status === 410) { session.close('Flood-Net ended the session'); break; }
      if (!res.ok) {
        if (Date.now() - lastOk > RELAY_PATIENCE_MS) { session.close('Flood-Net could not be reached'); break; }
        await new Promise(r => setTimeout(r, Math.min(5000, 500 * ++quiet)));
        continue;
      }
      quiet = 0; lastOk = Date.now();
      let b; try { b = await res.json(); } catch (_) { b = null; }
      for (const ev of (b && Array.isArray(b.events) ? b.events.slice(0, 200) : [])) {
        try {
          if (ev.t === 'd' && typeof ev.d === 'string') session.input(Buffer.from(ev.d, 'base64'));
          else if (ev.t === 'r') session.resize(ev.rows, ev.cols);
          else if (ev.t === 'close') session.close('closed on Flood-Net');
        } catch (e) { if (log) log.warn('terminal relay: ' + e.message); }
      }
      if (b && b.closed) { session.close('closed on Flood-Net'); break; }
    }
    off();
  })();
}

module.exports = { relay, relayOrigin, Terminals, Session, isPrivateAddress, frame, MAX_SESSIONS, IDLE_MS, MAX_MS, OPENS_PER_ADDRESS };
