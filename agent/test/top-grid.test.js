'use strict';
// The grid of numbers at the top of the dashboard (web/grid.js) and the order
// of the stations by the hour (web/hours.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const TopGrid = require('../web/grid');
const StationHours = require('../web/hours');

const NOW = Date.UTC(2026, 0, 5, 2, 30);
function status(over) {
  return Object.assign({ version: '9.8.7', release: { at: NOW - 86400000 }, counts: { readings: 1200, alert: 900, alert2: 300 },
    meganet: { tokenSet: true, enabled: true, label: 'Test base', lastOkAt: NOW - 6000, lastError: '', queued: 0, waitingForClock: 0, accepted: 640 },
    tokenRequest: {}, clock: { trusted: true, source: 'ntp' }, location: { source: 'manual' },
    system: { tempC: 45.2, uptimeS: 90000, disk: { freeMb: 7900 }, power: {} } }, over);
}
const ext = (over) => Object.assign({ now: NOW, ago: (ms) => Math.round(ms / 1000) + ' s ago', day: () => '4 Jan 2026', receivers: [{ state: 'running' }, { state: 'running' }],
  states: { ok: 'Updated', failed: 'Update failed' } }, over);
const cell = (s, x, k) => TopGrid.cells(s, ext(x)).find(c => c.k === k);

test('fourteen cells, in the same places whatever the state', () => {
  // The first four are a burst's journey, one stage after the other.
  const names = ['Heard', 'Decoded', 'Waiting to send', 'Stored in Flood-Net', 'Station list', 'ALERT', 'ALERT2',
    'Version', 'This Pi', 'Temperature', 'Power', 'Clock', 'Location', 'Also'];
  assert.deepEqual(TopGrid.cells(status(), ext()).map(c => c.k), names);
  // An agent that has barely started: no counts, no temperature, no location.
  const bare = TopGrid.cells({}, {});
  assert.deepEqual(bare.map(c => c.k), names);
  for (const c of bare.concat(TopGrid.cells(status(), ext()))) { assert.ok(c.icon, c.k + ' has an icon'); assert.ok(c.tip, c.k); assert.ok(c.v != null && c.v !== '', c.k); }
  // The two that a burst lights in its own colour, without a stage of the journey.
  assert.deepEqual(TopGrid.cells(status(), ext()).filter(c => c.own).map(c => c.k), ['ALERT', 'ALERT2']);
  // Every cell has something that moves its icon or makes it glow.
  for (const c of TopGrid.cells(status(), ext())) assert.ok(c.n != null || c.pulse != null || c.turn != null, c.k + ' is animated');
});

test('Stored in Flood-Net: the count, and at its foot how the sending goes and the last post', () => {
  const win = { text: 'in the last 30 min', sentText: 'in the last 30 min', stored: 30, had: 7, held: 0, refused: 0 };
  const m = (o, r) => cell(status(Object.assign({ meganet: Object.assign(status().meganet, o) }, r)), { win }, 'Stored in Flood-Net'), c = m({});
  assert.deepEqual([c.v, c.side, c.now, c.sub, c.st], ['30', 'new to it in the last 30 min', 'Sending', 'last post 6 s ago · 7 already there', 'ok']);
  assert.match(c.tip, /posts as “Test base”/);
  assert.equal(m({ lastOkAt: NOW - 45 * 60000 }).st, 'warn');
  assert.deepEqual([m({ tokenRefused: true }).now, m({ tokenRefused: true }).st, m({ tokenRefused: true }).v], ['Not sending', 'bad', '30']);
  assert.match(m({ tokenRefused: true }).sub, /^the token was refused/);
  assert.match(m({ enabled: false }).sub, /^switched off/);
  assert.equal(m({ tokenSet: false }).now, 'No token');
  const r = m({ lastError: 'could not reach it' });
  assert.equal(r.now, 'Retrying');
  assert.match(r.tip, /could not reach it/);
  assert.match(m({}, { tokenRequest: { state: 'pending', code: 'AB12' } }).sub, /^code AB12/);
});

test('Station list: how the last try at it went, and when', () => {
  const at = (min) => new Date(NOW + min * 60000).toISOString(), t = (min) => 'T' + min;
  const c = (o) => cell(status({ stations: Object.assign({ count: 4954, live: 'x', builtAt: at(-90), checkedAt: at(-90), error: null, busy: false, nextAt: at(5), last: { at: at(-90), what: 'download', ok: true } }, o) }),
    { at: (v) => t(Math.round((v - NOW) / 60000)) }, 'Station list');
  assert.deepEqual([c().v, c().side, c().sub, c().st], ['Downloaded', 'T-90', '4,954 stations · checked every hour', 'ok']);
  // An hourly check that found nothing new: neither a fault nor a new download.
  const same = c({ last: { at: at(-12), what: 'check', ok: true } });
  assert.deepEqual([same.v, same.side, same.sub, same.st], ['Downloaded', 'T-90', '4,954 stations · checked 720 s ago, no change', 'ok']);
  assert.match(same.tip, /Last try: T-12, nothing new, so nothing to download\./);
  assert.match(c({ last: null }).sub, /not checked since the restart/);
  // Failed: when, the next try, and that the last good list is still in use.
  const bad = c({ last: { at: at(-3), what: 'check', ok: false, error: 'HTTP 503' } });
  assert.deepEqual([bad.v, bad.side, bad.sub, bad.st], ['Failed', 'T-3 · next try T5', 'could not reach Flood-Net · using the list from T-90', 'warn']);
  assert.match(bad.tip, /HTTP 503/);
  assert.match(c({ last: { at: at(-3), what: 'download', ok: false } }).sub, /^the download broke off/);
  assert.equal(c({ builtAt: at(-3 * 1440), last: { at: at(-3), what: 'check', ok: false } }).st, 'bad', 'the list is getting old');
  const none = c({ count: 0, live: null, builtAt: null, last: { at: at(-3), what: 'check', ok: false } });
  assert.deepEqual([none.st, /no list yet/.test(none.sub)], ['bad', true]);
  assert.equal(c({ busy: true }).v, 'Downloading');
  assert.deepEqual([c({ live: null, last: { at: at(-90), what: 'copy', ok: true } }).v, c({ count: 0, last: null }).v], ['Older copy', 'Not yet']);
});

test('a burst\'s journey: heard, decoded, waiting and stored, each with its count', () => {
  // The counts are the chart's own, over its own stretch: not the status's, which run from the restart.
  const s = status(), win = { text: 'in the last 30 min', sentText: 'in the last 30 min', heard: 1042, readings: 51, undecoded: 3, broken: 1, alert: 30, alert2: 21,
    twice: 4, twice2: 0, stored: 30, had: 7, held: 12, refused: 0 };
  assert.deepEqual(TopGrid.cells(s, ext({ win })).filter(c => c.j).map(c => [c.k, c.j]), [['Heard', 1], ['Decoded', 2], ['Waiting to send', 3], ['Stored in Flood-Net', 4]]);
  const c = (k, w) => cell(s, { win: Object.assign({}, win, w) }, k), h = c('Heard'), d = c('Decoded'), a = c('ALERT'), a2 = c('ALERT2'), f = c('Stored in Flood-Net');
  assert.deepEqual([h.v, h.side, h.sub, h.st], ['1,042', 'bursts in the last 30 min', '2 of 2 receivers receiving', 'ok']);
  assert.equal(cell(s, { receivers: [] }, 'Heard').st, 'warn');
  assert.deepEqual([d.v, d.sub], ['51', '3 bursts did not decode']);
  assert.match(d.tip, /1 of the bursts that did not decode, an ALERT2 packet/);
  assert.deepEqual([c('Decoded', { undecoded: 1 }).sub, c('Decoded', { undecoded: 0 }).sub], ['1 burst did not decode', 'every burst decoded']);
  assert.deepEqual([a.v, a.side, a.sub], ['30', 'in the last 30 min', '59% of readings · 4 heard twice']);
  assert.deepEqual([a2.v, a2.sub], ['21', '41% of readings · 12 set aside as noise']);
  assert.deepEqual([f.v, f.sub], ['30', 'last post 6 s ago · 7 already there · 12 set aside']);
  assert.equal(c('Stored in Flood-Net', { had: 0, held: 0, refused: 2 }).sub, 'last post 6 s ago · 2 refused');
  // Before the first answer: being counted, and nothing glows.
  const none = cell(s, {}, 'Heard');
  assert.deepEqual([none.v, none.n], ['…', null]);
});

test('Waiting to send: amber from 50, red from 500, and what waits for the clock', () => {
  const w = (q, hold) => cell(status({ meganet: { queued: q, waitingForClock: hold || 0 } }), {}, 'Waiting to send');
  assert.deepEqual([w(0).v, w(0).st, w(0).sub], ['0', 'ok', 'nothing waiting']);
  assert.deepEqual([w(29).st, w(29).sub], ['ok', 'kept here until Flood-Net takes them']);
  assert.equal(w(50).st, 'warn');
  assert.equal(w(480, 20).st, 'bad');
  assert.match(w(480, 20).side, /20 wait for the clock/);
});

test('Version: the release, its date, the newest, how updates arrive and the last one, in one cell', () => {
  const upd = { available: true, auto: true, last: { state: 'ok', at: (NOW - 7200000) / 1000, message: 'done' } };
  const c = cell(status(), { upd, newest: { version: '9.8.7', newer: false }, authed: true }, 'Version');
  assert.deepEqual([c.v, c.side, c.sub, c.st], ['9.8.7', 'released 4 Jan 2026', 'the newest · installs nightly · updated 7200 s ago', 'ok']);
  const n = cell(status(), { upd: { available: true, auto: false }, newest: { version: '9.9.0', newer: true }, authed: true }, 'Version');
  assert.equal(n.st, 'warn');
  assert.equal(n.sub, '9.9.0 is out · installed by hand');
  const f = cell(status(), { upd: Object.assign({}, upd, { last: { state: 'rolled-back', at: NOW / 1000 - 60, message: 'did not answer' } }), authed: true }, 'Version');
  assert.equal(f.st, 'bad');
  assert.match(f.sub, /last one failed/);
  assert.match(f.tip, /did not answer/);
  // Nobody logged in: it says so, and does not claim to be the newest.
  assert.equal(cell(status({ release: null }), {}, 'Version').sub, 'log in to check for a newer one');
  assert.equal(cell(status({ release: null }), {}, 'Version').side, 'release date not known yet');
});

test('the Pi: temperature, power, disk, clock, location and anything else', () => {
  const sys = (o) => status({ system: Object.assign(status().system, o) });
  assert.equal(cell(sys({ tempC: 66 }), {}, 'Temperature').st, 'warn');
  assert.equal(cell(sys({ tempC: 76 }), {}, 'Temperature').st, 'bad');
  assert.equal(cell(sys({ power: { underVoltageNow: true } }), {}, 'Power').st, 'bad');
  assert.equal(cell(sys({ power: { throttledSinceBoot: true } }), {}, 'Power').st, 'warn');
  assert.equal(cell(sys({ disk: { freeMb: 400 } }), {}, 'This Pi').st, 'warn');
  assert.match(cell(status(), {}, 'This Pi').sub, /7\.7 GB free/);
  assert.equal(cell(status({ clock: { trusted: false } }), {}, 'Clock').v, 'Not set yet');
  assert.match(cell(status(), {}, 'Clock').sub, /ntp/);
  assert.equal(cell(status({ location: { source: 'none' } }), {}, 'Location').st, 'warn');
  assert.equal(cell(status(), {}, 'Also').v, 'Nothing else');
  const a = cell(status({ hotspot: { active: true, ssid: 'Test', clients: 2 }, clock: { trusted: true, source: 'ntp', gpsNote: 'too far out' } }), {}, 'Also');
  assert.equal(a.st, 'warn');
  assert.equal(a.v, 'GPS time not used');
  assert.match(a.sub, /Hotspot Test · 2 on it/);
  assert.equal(cell(status(), { receivers: [{ state: 'running' }, { state: 'unplugged' }] }, 'Heard').sub, '1 of 2 receivers receiving');
});

test('stations by the hour: regular ones gone quiet first, in half the rows at most, then the busiest', () => {
  const st = (name, hours, quiet) => ({ name, quiet: !!quiet, spark: Array.from({ length: 24 }, (_, i) => [i, hours[i] || 0, null]) });
  const every = (n, upTo) => Array.from({ length: upTo == null ? 24 : upTo }, () => n);
  const list = [st('busy', every(9)), st('steady', every(1)), st('gone', every(2, 18), true), st('gone sooner', every(2, 8), true),
    st('rare', [1], true), st('last week', [], true)];
  const o = StationHours.order(list, 20);
  assert.deepEqual(o.rows.map(s => s.name), ['gone', 'gone sooner', 'busy', 'steady', 'rare']);
  assert.deepEqual([o.quiet, o.quietAll], [2, 2]);
  // Room for two rows: one quiet station at the top; the other is still further down.
  const t = StationHours.order(list, 2);
  assert.deepEqual(t.rows.map(s => s.name), ['gone', 'busy', 'steady', 'gone sooner', 'rare']);
  assert.deepEqual([t.quiet, t.quietAll], [1, 2]);
  assert.deepEqual(StationHours.order(null, 20).rows, []);
});

test('stations by the hour: stronger for more', () => {
  assert.deepEqual([0, 1, 2, 4, 5, 9, 10, 24, 25, 900].map(StationHours.level), [0, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
});
