'use strict';
// The terminal (lib/terminal.js, docs/terminal.md): who may open one, how many,
// what is written down, and how it travels through Flood-Net. The login itself
// is stood in for: a pretend child takes the frames rpi-alert-pty would read.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { Config, merge } = require('../lib/config');
const boot = require('../lib/bootconf');
const term = require('../lib/terminal');
const { VERBS } = require('../lib/remote');
const { parseReleases, releaseOffered } = require('../lib/web/server');

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return quiet; } };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < (ms || 3000)) { if (fn()) return true; await wait(10); } return false; }

// A child that records the frames it is sent and can be made to print and to exit.
function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new PassThrough(); c.stderr = new PassThrough();
  c.frames = Buffer.alloc(0);
  c.stdin = new PassThrough();
  c.stdin.on('data', (d) => { c.frames = Buffer.concat([c.frames, d]); });
  c.stdin.on('finish', () => setImmediate(() => c.emit('close', 0)));
  c.kill = () => c.emit('close', null);
  return c;
}
function readFrames(b) {
  const out = [];
  for (let i = 0; i + 5 <= b.length;) {
    const n = b.readUInt32BE(i + 1);
    out.push([b.toString('latin1', i, i + 1), b.toString('utf8', i + 5, i + 5 + n)]);
    i += 5 + n;
  }
  return out;
}

function rig(t, over) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-term-'));
  const cfg = new Config(path.join(dir, 'config.json')).load();
  if (over) cfg.update(merge({}, over));
  const children = [];
  const agent = { config: cfg, log: quiet };
  const terms = new term.Terminals(agent, { dir: path.join(dir, 'terminal'), available: () => true,
    spawn: () => { const c = fakeChild(); children.push(c); return c; } });
  t.after(() => terms.stop());
  return { cfg, terms, children, dir: path.join(dir, 'terminal') };
}

test('private addresses: home and office networks only', () => {
  for (const a of ['10.1.2.3', '192.168.0.9', '172.16.0.1', '172.31.255.1', '127.0.0.1', '169.254.1.1', '::1', 'fd12::1', 'fe80::1', '::ffff:192.168.1.4'])
    assert.equal(term.isPrivateAddress(a), true, a);
  for (const a of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '2001:db8::1', '::ffff:1.1.1.1', '', 'nonsense', undefined])
    assert.equal(term.isPrivateAddress(a), false, String(a));
});

test('off by default: only the Pi\'s own screen has a terminal', (t) => {
  const { terms, cfg } = rig(t);
  assert.equal(cfg.get().web.terminal, 'off');
  assert.equal(cfg.get().remote.terminal, false);
  assert.equal(terms.refusal('screen'), null);
  assert.match(terms.refusal('web', { authed: true, passwordSet: true, address: '192.168.1.5' }), /off for the web page/);
  assert.match(terms.refusal('meganet', { by: 'x' }), /does not let Flood-Net/);
  assert.throws(() => terms.open('web', { authed: true, passwordSet: true, address: '192.168.1.5' }), (e) => e.status === 403);
});

test('the web page: needs its password, a login and a private network', (t) => {
  const { terms } = rig(t, { web: { terminal: 'private' } });
  const ok = { authed: true, passwordSet: true, address: '192.168.1.5' };
  assert.equal(terms.refusal('web', ok), null);
  assert.match(terms.refusal('web', { ...ok, passwordSet: false }), /no password/);
  assert.match(terms.refusal('web', { ...ok, authed: false }), /log in/);
  assert.match(terms.refusal('web', { ...ok, address: '203.0.113.9' }), /private network/);
  assert.match(terms.refusal('nowhere', ok), /no such way/);
});

test('Flood-Net: only when the owner allowed it and the Pi is managed', (t) => {
  const { terms, cfg } = rig(t, { remote: { terminal: true } });
  assert.equal(terms.refusal('meganet', { by: 'admin' }), null);
  cfg.update(merge(cfg.get(), { remote: { mode: 'report' } }));
  assert.match(terms.refusal('meganet', { by: 'admin' }), /only reports/);
});

test('a session: keys go in framed, the screen comes out, and it is written down', async (t) => {
  const { terms, children, dir } = rig(t);
  const s = terms.open('screen', { address: '127.0.0.1', owner: 'local', rows: 30, cols: 100 });
  assert.match(s.id, /^[0-9a-f]{32}$/);
  const c = children[0];
  const seen = [];
  s.subscribe((ev) => seen.push(ev));
  c.stdout.write('raspberrypi login: ');
  s.input('pi\r');
  s.resize(40, 120);
  s.resize(1, 1);   // nonsense, not sent
  await until(() => readFrames(c.frames).length === 3);
  assert.deepEqual(readFrames(c.frames), [['r', '30 100'], ['d', 'pi\r'], ['r', '40 120']]);
  assert.equal(Buffer.concat(seen.filter(e => e.data).map(e => e.data)).toString(), 'raspberrypi login: ');
  assert.throws(() => s.input(Buffer.alloc(17 * 1024)), (e) => e.status === 413);

  // A page that joins late is shown the screen so far.
  const late = [];
  s.subscribe((ev) => late.push(ev));
  assert.equal(late[0].data.toString(), 'raspberrypi login: ');

  // Only its opener may use it.
  assert.equal(terms.get(s.id, 'local'), s);
  assert.equal(terms.get(s.id, 'someone-else'), null);

  s.close('closed on the page');
  await until(() => s.ended);
  assert.equal(s.why, 'closed on the page');
  assert.ok(seen.some(e => e.end === 'closed on the page'));

  const txt = fs.readdirSync(dir).filter(f => f.endsWith('.txt'));
  assert.equal(txt.length, 1);
  const body = fs.readFileSync(path.join(dir, txt[0]), 'utf8');
  assert.match(body, /raspberrypi login: /);
  assert.doesNotMatch(body, /pi\r/, 'nothing typed is kept');
  assert.equal(fs.statSync(path.join(dir, txt[0])).mode & 0o777, 0o600);
  const log = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(e => e.event), ['open', 'close']);
  assert.equal(terms.history()[0].why, 'closed on the page');
});

test('at most two at once, and a few openings per address', (t) => {
  const { terms, children } = rig(t, { web: { terminal: 'private' } });
  const ctx = { authed: true, passwordSet: true, address: '192.168.1.5' };
  terms.open('web', ctx); terms.open('web', ctx);
  assert.throws(() => terms.open('web', ctx), (e) => e.status === 429 && /close one/.test(e.message));
  // Ended sessions free their place, but the openings still count.
  for (const s of terms.sessions.values()) s.end('done');
  for (let i = 2; i < term.OPENS_PER_ADDRESS; i++) { const s = terms.open('web', ctx); s.end('done'); }
  assert.throws(() => terms.open('web', ctx), (e) => e.status === 429 && /wait a few minutes/.test(e.message));
  assert.ok(terms.open('web', { ...ctx, address: '192.168.1.6' }));
  assert.equal(children.length, term.OPENS_PER_ADDRESS + 1);
});

test('an idle session is closed', async (t) => {
  const { terms } = rig(t);
  const s = terms.open('screen', {});
  s.lastInputAt = Date.now() - term.IDLE_MS - 1000;
  terms.sweep();
  await until(() => s.ended);
  assert.match(s.why, /no key pressed/);
});

test('the relay goes only to floodwarning.net, never Supabase or plain http', () => {
  assert.equal(term.relayOrigin(['https://floodwarning.net/api/db/rest/v1', 'https://x.supabase.co/rest/v1']), 'https://floodwarning.net');
  assert.equal(term.relayOrigin(['https://abc.supabase.co/rest/v1']), null);
  assert.equal(term.relayOrigin(['http://floodwarning.net/api/db/rest/v1']), null);
  assert.equal(term.relayOrigin([]), null);
});

test('through Flood-Net: keys in, screen out, and the end reported', async (t) => {
  const { terms, children } = rig(t, { remote: { terminal: true } });
  const s = terms.open('meganet', { by: 'admin@example.com', owner: 'meganet:x' });
  const posts = [];
  let gets = 0;
  const fakeFetch = async (url, o) => {
    if (o && o.method === 'POST') { posts.push({ url, body: Buffer.from(o.body).toString(), key: o.headers['X-Term-Key'] }); return { ok: true, status: 200 }; }
    gets++;
    if (gets === 1) return { ok: true, status: 200, json: async () => ({ events: [{ t: 'r', rows: 24, cols: 80 }, { t: 'd', d: Buffer.from('ls\r').toString('base64') }] }) };
    if (gets === 2) return { ok: true, status: 200, json: async () => ({ events: [{ t: 'close' }] }) };
    await wait(50);
    return { ok: false, status: 404 };
  };
  term.relay(s, { origin: 'https://floodwarning.net', sid: 'a'.repeat(32), key: 'k'.repeat(40), log: quiet, fetch: fakeFetch });
  children[0].stdout.write('login: ');
  await until(() => s.ended);
  await until(() => posts.some(p => /end=1/.test(p.url)));
  assert.deepEqual(readFrames(children[0].frames).slice(0, 2), [['r', '24 80'], ['d', 'ls\r']]);
  assert.equal(posts.map(p => p.body).join(''), 'login: ');
  assert.ok(posts.every(p => p.url.startsWith('https://floodwarning.net/api/term/pi/out?sid=' + 'a'.repeat(32))));
  assert.ok(posts.every(p => p.key === 'k'.repeat(40)));
  assert.match(posts.find(p => /end=1/.test(p.url)).url, /why=closed%20on%20Flood-Net/);
});

test('the terminal.open request: checked, and refused unless the owner allowed it', async (t) => {
  const { terms, cfg } = rig(t);
  const r = { agent: { config: cfg, terminals: terms }, log: quiet };
  const verb = VERBS['terminal.open'];
  assert.equal(verb.label, 'open a terminal');
  await assert.rejects(verb.run(r, { sid: 'nothex', key: 'k'.repeat(40) }), /32 hex/);
  await assert.rejects(verb.run(r, { sid: 'a'.repeat(32), key: 'short' }), /32 hex/);
  await assert.rejects(verb.run(r, { sid: 'a'.repeat(32), key: 'k'.repeat(40) }), /does not let Flood-Net/);
});

test('settings: web.terminal and remote.terminal are checked, and the SD card can set them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-term-cfg-'));
  const cfg = new Config(path.join(dir, 'config.json')).load();
  assert.match(cfg.update({ web: { terminal: 'everyone' } }).errors.join(), /web\.terminal/);
  assert.match(cfg.update({ remote: { terminal: 'yes' } }).errors.join(), /remote\.terminal/);
  assert.equal(cfg.update({ web: { terminal: 'private' }, remote: { terminal: true } }).ok, true);
  const p = boot.toPatch({ web_terminal: 'yes', remote_terminal: 'yes' });
  const patch = p.patch || p;
  assert.equal(patch.web.terminal, 'private');
  assert.equal(patch.remote.terminal, true);
  const q = boot.toPatch({ terminal: 'off', floodnet_terminal: 'no' });
  assert.equal((q.patch || q).web.terminal, 'off');
  assert.equal((q.patch || q).remote.terminal, false);
});

test('releases: only signed ones from 0.24.1 on can be installed from the page', () => {
  assert.equal(releaseOffered('v0.24.1'), true);
  assert.equal(releaseOffered('v0.26.0'), true);
  assert.equal(releaseOffered('v1.0.0'), true);
  assert.equal(releaseOffered('v0.24.0'), false);
  assert.equal(releaseOffered('v0.9.9'), false);
  assert.equal(releaseOffered('main'), false);
  assert.equal(releaseOffered('v0.25.0;rm'), false);
  const r = parseReleases('v0.26.0\t2026-12-16T00:00:00Z\t\tsigned\nv0.25.1\t2026-12-10T00:00:00Z\tpre\t\nv0.24.0\t2026-12-01T00:00:00Z\t\tsigned\n');
  assert.deepEqual(r.map(x => [x.tag, x.offered, x.pre]), [['v0.26.0', true, false], ['v0.25.1', false, true], ['v0.24.0', false, false]]);
  assert.match(r[1].why, /not signed/);
  assert.match(r[2].why, /0\.24\.1/);
});

test('the root helper knows the new verbs and refuses an old release', () => {
  const priv = path.join(__dirname, '..', '..', 'os', 'libexec', 'rpi-alert-priv');
  assert.equal(spawnSync('bash', ['-n', priv]).status, 0);
  const text = fs.readFileSync(priv, 'utf8');
  for (const v of ['update-install-ref)', 'update-releases)', 'terminal)', 'console)']) assert.ok(text.includes(v), v);
  const pty = path.join(__dirname, '..', '..', 'os', 'libexec', 'rpi-alert-pty');
  assert.equal(spawnSync('python3', ['-m', 'py_compile', pty]).status, 0);
  assert.ok(fs.statSync(pty).mode & 0o100, 'rpi-alert-pty is executable');
});

// 0.26.0 shipped with app.js's start-up calling wireTerminal() before
// terminal.js had loaded: the page stopped there and sat on "connecting…".
// Every function the dashboard's start-up calls must be declared in app.js
// or in a script the page loads before it.
test('the dashboard starts up with every function it calls already loaded', () => {
  const fs = require('fs');
  const path = require('path');
  const web = path.join(__dirname, '..', 'web');
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
  const at = scripts.indexOf('app.js');
  assert.ok(at >= 0, 'index.html loads app.js');
  const declared = new Map();
  for (const [i, s] of scripts.entries()) {
    const file = path.join(web, s);
    if (!fs.existsSync(file)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)) declared.set(m[1], i);
  }
  const app = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
  const init = app.slice(app.lastIndexOf('(async function init()'));
  assert.ok(init.length > 20, 'app.js has its start-up');
  for (const m of init.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!declared.has(m[1])) continue;
    assert.ok(declared.get(m[1]) <= at, m[1] + ' is called at start-up but declared in ' + scripts[declared.get(m[1])] + ', which loads after app.js');
  }
  // And the same for code that runs as app.js loads, outside any function.
  assert.ok(scripts.indexOf('terminal.js') < at, 'terminal.js loads before app.js');
});

test('the name of who opened a terminal is one clean line', (t) => {
  const { terms } = rig(t, { remote: { terminal: true } });
  const s = terms.open('meganet', { by: 'a\nWARN [x] forged\r\u0007line', owner: 'meganet:y' });
  assert.equal(s.by, 'a WARN [x] forged line');
});
