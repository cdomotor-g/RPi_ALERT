'use strict';
// The date the running release came out (lib/release.js): GitHub's, not the
// install's; asked once, kept, and asked again when there was no internet.

const test = require('node:test');
const assert = require('node:assert/strict');
const { ReleaseDate, dateOf } = require('../lib/release');

const log = { info() {}, warn() {} };
const LIST = 'v0.39.0\t2026-12-26T07:00:00Z\tpre\tsigned\nv0.38.0\t2026-12-26T05:40:00Z\tpre\tsigned\nv0.26.1\t2026-12-17T00:00:00Z\t\tsigned\n';
const state = (release) => ({ data: release ? { release } : {}, saved: 0, saveSoon() { this.saved++; } });
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < 300 && !fn(); i++) await wait(5); return fn(); }

test('the date is the one GitHub gives for exactly this version', () => {
  assert.equal(dateOf(LIST, '0.38.0'), '2026-12-26T05:40:00.000Z');
  assert.equal(dateOf(LIST, '0.26.1'), '2026-12-17T00:00:00.000Z');
  assert.equal(dateOf(LIST, '0.3.0'), null, 'no near match');
  assert.equal(dateOf('v0.38.0\t\tpre\t\n', '0.38.0'), null, 'a release without a date');
  assert.equal(dateOf('v0.38.0\tsoon\tpre\t\n', '0.38.0'), null);
  assert.equal(dateOf('', '0.38.0'), null);
});

test('asked for again when there was no internet, then kept and not asked again', async (t) => {
  const s = state(), asked = [];
  const r = new ReleaseDate({ version: '0.39.0', state: s, log, firstMs: 1, retryMs: 5,
    priv: async (verb) => { asked.push(verb); return asked.length < 3 ? { code: 1, stdout: '', stderr: 'no internet' } : { code: 0, stdout: LIST, stderr: '' }; } });
  t.after(() => r.stop());
  assert.deepEqual(r.status(), { version: '0.39.0', at: null }, 'not known yet, and says so');
  r.start();
  assert.ok(await until(() => r.status().at));
  assert.deepEqual(asked, ['update-releases', 'update-releases', 'update-releases']);
  assert.deepEqual(s.data.release, { version: '0.39.0', at: '2026-12-26T07:00:00.000Z' });
  assert.equal(s.saved, 1);
  await wait(60);
  assert.equal(asked.length, 3, 'found: nothing more is asked');
  const again = new ReleaseDate({ version: '0.39.0', state: s, log, firstMs: 1, priv: async () => { asked.push('again'); return { code: 0, stdout: LIST }; } }).start();
  await wait(20); again.stop();
  assert.equal(asked.length, 3, 'nor after a restart');
});

test('after an update the old version\'s date is not shown for the new one', async (t) => {
  const s = state({ version: '0.38.0', at: '2026-12-26T05:40:00.000Z' });
  const r = new ReleaseDate({ version: '0.39.0', state: s, log, firstMs: 1, priv: async () => ({ code: 0, stdout: LIST }) });
  t.after(() => r.stop());
  assert.equal(r.status().at, null);
  r.start();
  assert.ok(await until(() => r.status().at));
  assert.equal(r.status().at, '2026-12-26T07:00:00.000Z');
});

test('a machine without the system helper asks once and leaves it', async () => {
  let n = 0;
  const r = new ReleaseDate({ version: '0.39.0', state: state(), log, firstMs: 1, retryMs: 1, priv: async () => { n++; return { code: -1, stdout: '', stderr: '', missing: true }; } }).start();
  await wait(40); r.stop();
  assert.equal(n, 1);
});
