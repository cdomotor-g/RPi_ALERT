'use strict';
// The checks a beta station runs on itself (lib/betacheck.js): decoding,
// posting, its updater and its dashboard, each pass, fail or not yet. Nothing
// here touches the network or the system helper.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { BetaCheck, decoding, posting, updater, dashboard, fetchFront, WAIT_MS } = require('../lib/betacheck');

const MIN = 60 * 1000, HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;

test('decoding: pass, wait, fail', () => {
  assert.equal(decoding({ now: T0 + HOUR, startedAt: T0, heardAt: T0 + HOUR - 5 * MIN, receivers: 1 })[0], true);
  assert.equal(decoding({ now: T0 + 10 * MIN, startedAt: T0, heardAt: null, receivers: 1 })[0], null);
  assert.equal(decoding({ now: T0 + HOUR, startedAt: T0, heardAt: null, receivers: 1 })[0], false);
  // heard only before this version started: does not count
  assert.equal(decoding({ now: T0 + HOUR, startedAt: T0, heardAt: T0 - MIN, receivers: 1 })[0], false);
  // heard, but not for seven hours
  assert.equal(decoding({ now: T0 + 8 * HOUR, startedAt: T0, heardAt: T0 + HOUR, receivers: 2 })[0], false);
  assert.equal(decoding({ now: T0 + HOUR, startedAt: T0, heardAt: null, receivers: 0 })[0], null);
});

test('posting: pass, wait, fail', () => {
  const base = { now: T0 + HOUR, startedAt: T0, enabled: true, tokenRefused: false, lastOkAt: null, queued: 0, lastError: '' };
  assert.equal(posting(Object.assign({}, base, { lastOkAt: T0 + 50 * MIN }))[0], true);
  assert.equal(posting(Object.assign({}, base, { enabled: false }))[0], null);
  assert.equal(posting(Object.assign({}, base, { tokenRefused: true }))[0], false);
  assert.equal(posting(base)[0], null, 'nothing queued: nothing to send yet');
  assert.equal(posting(Object.assign({}, base, { now: T0 + 5 * MIN, queued: 3 }))[0], null);
  const f = posting(Object.assign({}, base, { queued: 12, lastError: 'ECONNRESET' }));
  assert.equal(f[0], false);
  assert.match(f[1], /12 readings waiting: ECONNRESET/);
});

test('updater: the 0.24.0 failure is a fail', () => {
  assert.equal(updater({ code: 1, out: 'No published release found' })[0], false);
  assert.equal(updater({ code: 0, out: 'This Pi runs RPi ALERT 0.29.0; the latest is 0.29.0.' })[0], true);
  assert.equal(updater({ code: 2, out: 'curl: (6) Could not resolve host\n' })[0], false);
});

test('dashboard: served and started', () => {
  assert.equal(dashboard({ startedAt: T0, served: { ok: false, why: 'ECONNREFUSED' }, page: null })[0], false);
  assert.equal(dashboard({ startedAt: T0, served: { ok: true }, page: null })[0], null);
  assert.equal(dashboard({ startedAt: T0, served: { ok: true }, page: { at: T0 - MIN, errors: 0 } })[0], null, 'a start before this version does not count');
  assert.equal(dashboard({ startedAt: T0, served: { ok: true }, page: { at: T0 + MIN, errors: 0 } })[0], true);
  const f = dashboard({ startedAt: T0, served: { ok: true }, page: { at: T0 + MIN, errors: 2, what: 'x is not defined' } });
  assert.equal(f[0], false);
  assert.match(f[1], /2 errors: x is not defined/);
});

test('fetchFront: the page with its scripts, a login, or nothing', async () => {
  const serve = (code, body) => new Promise((res) => {
    const s = http.createServer((q, r) => { r.writeHead(code, { 'Content-Type': 'text/html' }); r.end(body); });
    s.listen(0, '127.0.0.1', () => res(s));
  });
  const ok = await serve(200, '<html><script src="app.js?v=1"></script></html>');
  assert.equal((await fetchFront(ok.address().port)).ok, true);
  ok.close();
  const bare = await serve(200, '<html>nothing</html>');
  assert.equal((await fetchFront(bare.address().port)).ok, false);
  bare.close();
  const login = await serve(401, 'log in');
  assert.equal((await fetchFront(login.address().port)).ok, true);
  login.close();
  assert.equal((await fetchFront(null)).ok, false);
});

test('BetaCheck: sums the four, and never waits on the updater', async () => {
  let now = T0 + HOUR;
  let asked = 0, finish;
  const agent = {
    startedAt: T0, heardAt: T0 + HOUR - MIN,
    devices: { all: () => [{ enabled: true }] },
    uplink: { status: () => ({ enabled: true, tokenSet: true, tokenRefused: false, lastOkAt: T0 + HOUR - 2 * MIN, queued: 0, lastError: '' }) },
    dashboard: { port: 1, page: { at: T0 + 30 * MIN, errors: 0 } },
  };
  const bc = new BetaCheck(agent, {
    now: () => now, version: '9.9.9', fetchFront: async () => ({ ok: true }),
    priv: () => { asked++; return new Promise((r) => { finish = r; }); },
  });
  const first = await bc.run();
  assert.equal(first.version, '9.9.9');
  assert.equal(first.result, 'waiting', 'the updater has not answered yet');
  assert.deepEqual(first.items.map(i => i.key), ['decoding', 'posting', 'updater', 'dashboard']);
  finish({ code: 0, stdout: 'This Pi runs RPi ALERT 9.9.9; the latest is 9.9.9.\n', stderr: '' });
  await new Promise((r) => setImmediate(r));
  now += 15 * MIN;
  const second = await bc.run();
  assert.equal(second.result, 'pass');
  assert.equal(asked, 1, 'asked GitHub once, not every check-in');
  agent.heardAt = null;
  now = T0 + WAIT_MS * 4;
  const third = await bc.run();
  assert.equal(third.result, 'fail');
  assert.equal(third.items.find(i => i.key === 'decoding').ok, false);
});
