'use strict';
// A burst's journey (0.46): what its lights and words say, and where its tracks run.

const test = require('node:test');
const assert = require('node:assert/strict');
const J = require('../web/journey.js');

test('the four lights: heard, decoded, waiting, stored', () => {
  const send = (q, st, rf) => ({ send: { q, st, rf } });
  assert.deepEqual(J.lights({}, 'wait'), ['on', 'off', 'off', 'off']);
  assert.deepEqual(J.lights({}, 'bad'), ['on', 'bad', 'none', 'none']);
  assert.deepEqual(J.lights({}, 'rep'), ['on', 'on', 'none', 'none'], 'a repeat goes no further');
  assert.deepEqual(J.lights({}, 'ok'), ['on', 'on', 'none', 'none'], 'sending is off for it');
  assert.deepEqual(J.lights(send(2, 1, 0), 'ok'), ['on', 'on', 'on', 'off'], 'one of two stored');
  assert.deepEqual(J.lights(send(2, 2, 0), 'ok'), ['on', 'on', 'on', 'on']);
  assert.deepEqual(J.lights(send(2, 1, 1), 'ok'), ['on', 'on', 'on', 'bad']);
  // Set aside as noise: sent and answered, but not stored.
  const held = (q, st, hd) => ({ send: { q, st, rf: 0, hd } });
  assert.deepEqual(J.lights(held(2, 0, 2), 'ok'), ['on', 'on', 'on', 'none']);
  assert.deepEqual(J.lights(held(2, 1, 1), 'ok'), ['on', 'on', 'on', 'on']);
  assert.deepEqual(J.lights(held(2, 0, 1), 'ok'), ['on', 'on', 'on', 'off']);
});

test('the same in words', () => {
  assert.match(J.words({ send: { q: 2, st: 0, rf: 0 } }, 'ok'), /2 readings waiting to be sent/);
  assert.match(J.words({ send: { q: 2, st: 1, rf: 0 } }, 'ok'), /1 of 2 readings stored/);
  assert.match(J.words({ send: { q: 1, st: 1, rf: 0 } }, 'ok'), /stored in Flood-Net$/);
  assert.match(J.words({ send: { q: 1, st: 0, rf: 1 } }, 'ok'), /refused it/);
  assert.match(J.words({ send: { q: 2, st: 1, rf: 0, hd: 1 } }, 'ok'), /set 1 of 2 readings aside as noise/);
  assert.match(J.words({}, 'ok'), /sending to Flood-Net is off/);
  assert.match(J.words({}, 'bad'), /did not decode/);
});

test('the tracks up to the card run straight, each on its own lane', () => {
  for (let j = 0; j < J.LANES; j++) {
    const x = 860 + j * 4.4, w = J.up(x, 500, { foot: 227 });
    assert.deepEqual(w, [[x, 500], [x, 228]]);
    assert.match(J.pathOf(w, 5), /^M\S+ 500 L\S+ 228$/, 'one straight line');
  }
});

// The page's own sums: where the lanes stand, and the grid's third column.
test('the Heard card is over all ten lanes at every width that has tracks', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../web/style.css'), 'utf8');
  const m = css.match(/repeat\(2, clamp\(([\d.]+)% - (\d+)px, \(100% - 6px\) \/ 7, ([\d.]+)% - (\d+)px\)\)/).slice(1).map(Number);
  for (let page = 1600; page <= 5120; page += 1) {
    const strip = page - 32, inner = strip - 2, two = page >= 2000;      // 16 px at each side, then the border
    const w = Math.max(inner * m[0] / 100 - m[1], Math.min((inner - 6) / 7, inner * m[2] / 100 - m[3]));
    const left = 1 + 2 * (w + 1), right = left + (inner - 6 - 2 * w) / 5;
    // The Radio card is 1.3 of 2.3 of the page, less its gap; the burst list and its padding are at its right side.
    const lane = (strip - 12) * 1.3 / 2.3 - 19 - (two ? 500 : 520) + 9, last = lane + 9 * (two ? 4.4 : 3.5);
    assert.ok(lane - left > 8 && right - last > 8, page + ' px: lanes ' + lane.toFixed() + ' to ' + last.toFixed() + ', card ' + left.toFixed() + ' to ' + right.toFixed());
  }
});

test('a path is rounded at its corners and drops points that repeat', () => {
  assert.equal(J.pathOf([[0, 0], [0, 20], [0, 20], [30, 20]], 5), 'M0 0 L0 15 Q0 20 5 20 L30 20');
});
