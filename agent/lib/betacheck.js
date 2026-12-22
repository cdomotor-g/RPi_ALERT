'use strict';
// The checks a base station on the beta channel runs on itself (0.29), so the
// owner can see a beta is fit to go to everyone before promoting it:
//
//   decoding   something was decoded since this version started
//   posting    Flood-Net took what it was sent since this version started
//   updater    this version's own updater finds the releases on GitHub
//              (0.24.0's could not, and every station on it was stuck)
//   dashboard  the dashboard is served, and a browser finished starting the
//              page without an error (0.26.0's sat on "connecting…")
//
// Each answers pass, fail, or not yet (null) with a plain reason. Nothing
// here changes the station: it reads what the agent already knows, asks the
// dashboard for its own front page on the loopback, and runs
// `rpi-alert-update --check` (through rpi-alert-priv), which only asks GitHub.
// The answer goes out with the station's status as update.checks, so Flood-Net
// can show it beside Promote.

const http = require('http');

const MIN = 60 * 1000, HOUR = 60 * MIN;
const WAIT_MS = 30 * MIN;          // how long "nothing yet" is a wait, not a failure
const DECODE_MS = 6 * HOUR;        // a decode this recent counts
const POST_MS = 2 * HOUR;          // a post this recent counts
const UPDATER_EVERY_MS = 6 * HOUR; // the updater asks GitHub; not more often than this

function ago(ms) {
  const m = Math.round(ms / MIN);
  return m < 1 ? 'just now' : m < 90 ? m + ' min ago' : Math.round(m / 60) + ' h ago';
}

// What a decode, a post and a page start look like by now; pure, for the tests.
function decoding({ now, startedAt, heardAt, receivers }) {
  if (!receivers) return [null, 'no receiver is turned on'];
  if (heardAt && heardAt >= startedAt && now - heardAt <= DECODE_MS) return [true, 'last decoded ' + ago(now - heardAt)];
  if (now - startedAt < WAIT_MS) return [null, 'waiting for the first decode since this version started'];
  if (heardAt && heardAt >= startedAt) return [false, 'nothing decoded for ' + ago(now - heardAt).replace(' ago', '')];
  return [false, 'nothing decoded since this version started ' + ago(now - startedAt)];
}

function posting({ now, startedAt, enabled, tokenRefused, lastOkAt, queued, lastError }) {
  if (!enabled) return [null, 'sending to Flood-Net is turned off'];
  if (tokenRefused) return [false, 'Flood-Net refused the station\'s token'];
  if (lastOkAt && lastOkAt >= startedAt && now - lastOkAt <= POST_MS) return [true, 'Flood-Net took readings ' + ago(now - lastOkAt)];
  if (!queued) return [null, 'nothing heard yet to send'];
  if (now - startedAt < WAIT_MS) return [null, 'waiting for the first send since this version started'];
  return [false, queued + ' reading' + (queued === 1 ? '' : 's') + ' waiting' + (lastError ? ': ' + String(lastError).slice(0, 160) : '')];
}

function updater({ code, out }) {
  const s = String(out || '');
  if (/No published release found/.test(s)) return [false, 'it could not find the releases on GitHub, so it could not update itself again'];
  if (code === 0 && /This Pi runs RPi ALERT /.test(s)) return [true, 'it finds the releases on GitHub'];
  const line = s.split('\n').map(l => l.trim()).filter(Boolean).pop() || 'no answer';
  return [false, 'its check stopped: ' + line.slice(0, 160)];
}

function dashboard({ startedAt, served, page }) {
  if (!served.ok) return [false, 'the dashboard did not answer: ' + served.why];
  if (page && page.at >= startedAt) {
    return page.errors ? [false, 'a browser started the page with ' + page.errors + ' error' + (page.errors === 1 ? '' : 's') + (page.what ? ': ' + page.what : '')]
      : [true, 'a browser started the page cleanly' + (page.local ? ' (this station\'s screen)' : '')];
  }
  return [null, 'served; open the dashboard in a browser once to finish this check'];
}

// GET / on the loopback: 200 with the page's scripts in it. A login asked
// for (401) still means the server answers; it is not what this checks.
function fetchFront(port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!port) return resolve({ ok: false, why: 'it is not listening' });
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 200000) body += d; });
      res.on('end', () => {
        if (res.statusCode === 200 && /<script[^>]+app\.js/.test(body)) return resolve({ ok: true });
        if (res.statusCode === 401) return resolve({ ok: true });
        resolve({ ok: false, why: 'it answered ' + res.statusCode + (res.statusCode === 200 ? ' without the page\'s scripts' : '') });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, why: 'no answer in ' + Math.round(timeoutMs / 1000) + ' s' }); });
    req.on('error', (e) => resolve({ ok: false, why: e.code || e.message }));
  });
}

class BetaCheck {
  // agent: the running Agent; opts.priv: (verb) → { code, stdout, stderr };
  // opts.now for tests.
  constructor(agent, opts = {}) {
    this.agent = agent;
    this.priv = opts.priv || ((v) => require('./system').priv(v));
    this.now = opts.now || (() => Date.now());
    this.fetchFront = opts.fetchFront || fetchFront;
    this.version = opts.version || require('../package.json').version;
    this.last = null;
    this.updaterAt = 0;
    this.updaterSaid = null;
    this.updaterBusy = null;
    this.running = null;
  }

  async run() {
    if (this.running) return this.running;
    this.running = this.runOnce().finally(() => { this.running = null; });
    return this.running;
  }

  async runOnce() {
    const a = this.agent, now = this.now(), startedAt = a.startedAt || now;
    const devs = a.devices && a.devices.all ? a.devices.all() : [];
    const on = devs.filter(d => d.enabled !== false).length;
    const m = a.uplink && a.uplink.status ? a.uplink.status() : {};
    const items = [];
    const add = (key, [ok, say]) => items.push({ key, ok, say });
    add('decoding', decoding({ now, startedAt, heardAt: a.heardAt || null, receivers: on }));
    add('posting', posting({ now, startedAt, enabled: m.enabled !== false && !!m.tokenSet, tokenRefused: !!m.tokenRefused,
      lastOkAt: m.lastOkAt || null, queued: m.queued || 0, lastError: m.lastError || '' }));
    // The updater asks GitHub, which can be slow: it runs on its own, and a
    // check-in never waits for it (its answer is in the next one).
    if (!this.updaterBusy && (!this.updaterSaid || now - this.updaterAt >= UPDATER_EVERY_MS)) {
      this.updaterAt = now;
      this.updaterBusy = Promise.resolve().then(() => this.priv('update-check'))
        .catch((e) => ({ code: 1, stdout: '', stderr: String(e && e.message || e) }))
        .then((r) => { this.updaterSaid = updater({ code: r.code, out: (r.stdout || '') + '\n' + (r.stderr || '') }); })
        .finally(() => { this.updaterBusy = null; });
    }
    add('updater', this.updaterSaid || [null, 'asking GitHub for the releases']);
    const d = a.dashboard || {};
    add('dashboard', dashboard({ startedAt, served: await this.fetchFront(d.port), page: d.page || null }));
    const failed = items.filter(i => i.ok === false).length, waiting = items.filter(i => i.ok == null).length;
    this.last = { version: this.version, at: Math.round(now / 1000), since: Math.round(startedAt / 1000),
      result: failed ? 'fail' : waiting ? 'waiting' : 'pass', items };
    return this.last;
  }
}

module.exports = { BetaCheck, decoding, posting, updater, dashboard, fetchFront, WAIT_MS };
