'use strict';
// 0.34 — looking at the dashboard from the local network needs no password;
// changing anything still does, enforced here on the Pi, not only in the page.
// A browser on the same network as the Pi (a private address, nothing saying
// it asks for someone else) reads every tab: the Overview, the Bursts tab's
// recordings, the Log. Anyone else reads the Overview as before; the settings,
// the password, updates, restarts and the terminal need the login from
// everywhere but the Pi itself. Where everything needs a login
// (web.requireLogin "all"), the local network is no exception.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-lan-'));
process.env.RPI_ALERT_DATA = path.join(TMP, 'data');
process.env.RPI_ALERT_WEBPW_FILE = path.join(TMP, 'data', 'web-password.txt');
fs.mkdirSync(process.env.RPI_ALERT_DATA, { recursive: true });

const { Config, hashPassword } = require('../lib/config');
const { WebServer, onLan } = require('../lib/web/server');

function station(web) {
  const dir = fs.mkdtempSync(path.join(TMP, 'bs-'));
  const config = new Config(path.join(dir, 'config.json')).load();
  const r = config.update({ web: Object.assign({ passwordHash: hashPassword('correct horse battery') }, web || {}) });
  assert.ok(r.ok, r.errors.join('; '));
  const rec = path.join(dir, 'b.json'); fs.writeFileSync(rec, '{}');
  const agent = new EventEmitter();
  Object.assign(agent, {
    config, board: {}, recent: [], bursts: [],
    history: { get: () => ({ points: [] }) },
    stations: { search: () => [], status: () => ({}), frequencies: () => [] },
    recorder: { status: () => ({ files: 1, mb: 0, maxMb: 64, freqHz: [] }), list: () => [{ name: 'b' }], file: (n) => n === 'b.json' ? { path: rec, type: 'application/json' } : null },
    status: async () => ({ version: 'test', location: { lat: -27.47, lon: 153.02 }, system: { hostname: 'bs', addresses: [] }, devices: { ports: [], sdrs: [] } }),
  });
  const ws = new WebServer(agent);
  ws.log = { debug() {}, info() {}, warn() {}, error() {} };
  return ws;
}

// One request as the server sees it, answered: { status, json }.
function ask(ws, from, p, o) {
  o = o || {};
  const headers = Object.assign({ host: '192.168.1.185' }, o.body !== undefined ? { 'content-type': 'application/json' } : {}, o.headers || {});
  const req = new EventEmitter();
  Object.assign(req, { url: p, method: o.method || 'GET', headers, rawHeaders: Object.entries(headers).flat(), httpVersion: '1.1', socket: { remoteAddress: from } });
  return new Promise((resolve) => {
    let status = 0, body = '';
    const res = {
      writeHead(c) { status = c; return res; }, setHeader() {}, write(d) { body += d; return true; },
      end(d) { if (d) body += d; let json = null; try { json = JSON.parse(body); } catch (_) {} resolve({ status, json }); },
      on() { return res; }, once() { return res; }, emit() { return true; }, removeListener() { return res; },
    };
    Promise.resolve(ws.handle(req, res)).catch((e) => resolve({ status: 500, error: e.message }));
    if (o.body !== undefined) { process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(o.body))); req.emit('end'); }); }
  });
}

const LAN = ['192.168.1.50', '10.0.0.7', '172.20.1.2', '::ffff:192.168.1.50', '169.254.3.4', 'fd12:3456::7', 'fe80::1'];
const OUT = ['203.0.113.7', '100.64.1.2', '8.8.8.8', '2001:db8::1'];

test('the local network: a private address, straight from the network, and no proxy', () => {
  const req = (a, h) => ({ socket: { remoteAddress: a }, headers: h || {}, rawHeaders: Object.entries(h || {}).flat() });
  for (const a of LAN) assert.ok(onLan(req(a), {}), a + ' is the local network');
  for (const a of OUT) assert.ok(!onLan(req(a), {}), a + ' is not');
  assert.ok(!onLan(req('192.168.1.50', { 'X-Forwarded-For': '203.0.113.7' }), {}), 'asking for somebody else');
  assert.ok(!onLan(req('192.168.1.50'), { behindProxy: true }), 'behind a proxy nobody counts');
});

test('from the local network every tab reads without the password; nothing changes without it', async () => {
  const ws = station();
  for (const p of ['/api/status', '/api/readings', '/api/history', '/api/heard', '/api/log', '/api/recordings', '/api/recordings/b.json']) {
    assert.equal((await ask(ws, '192.168.1.50', p)).status, 200, p + ' reads');
  }
  const st = (await ask(ws, '192.168.1.50', '/api/status')).json;
  assert.equal(st.auth.authed, false); assert.equal(st.auth.lan, true);
  assert.equal(st.location.lat, undefined, 'where the receiver is stays hidden until logged in');
  assert.equal(st.auth.initialPassword, undefined, 'no password goes to the network');
  // Settings, the password, updates, power, recordings deleted, the token: all need the login.
  for (const [p, m, body] of [['/api/config', 'GET'], ['/api/config', 'PUT', { name: 'x' }], ['/api/password', 'POST', { password: 'abcdefghij' }],
    ['/api/system/update', 'GET'], ['/api/system/update/install', 'POST', {}], ['/api/system/power', 'POST', { action: 'reboot' }],
    ['/api/recordings/delete', 'POST', { all: true }], ['/api/token/test', 'POST', {}], ['/api/terminal/settings', 'POST', { web: 'private' }],
    ['/api/devices/rescan', 'POST', {}], ['/api/sdr/frequencies', 'GET'], ['/api/access', 'GET']]) {
    const r = await ask(ws, '192.168.1.50', p, { method: m, body });
    assert.equal(r.status, 401, m + ' ' + p + ' needs the login');
    assert.equal(r.json.login, true);
  }
});

test('from outside the local network the Overview reads, the Log and the recordings do not', async () => {
  const ws = station();
  assert.equal((await ask(ws, '203.0.113.7', '/api/status')).status, 200);
  for (const p of ['/api/log', '/api/recordings', '/api/recordings/b.json', '/api/config']) assert.equal((await ask(ws, '203.0.113.7', p)).status, 401, p);
  // A machine on the network that says it asks for somebody else is not let in for them.
  assert.equal((await ask(ws, '192.168.1.50', '/api/log', { headers: { 'x-forwarded-for': '203.0.113.7' } })).status, 401);
});

test('requireLogin "all": the local network is no exception', async () => {
  const ws = station({ requireLogin: 'all' });
  for (const p of ['/api/status', '/api/log', '/api/recordings']) assert.equal((await ask(ws, '192.168.1.50', p)).status, 401, p);
});

test('Flood-Net is told which login the dashboard asks for, never the password', () => {
  const remote = require('../lib/remote');
  const src = fs.readFileSync(require.resolve('../lib/remote'), 'utf8');
  assert.match(src, /requireLogin: c\.web\.requireLogin/);
  assert.ok(remote);
});

test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });
