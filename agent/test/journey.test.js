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
});

test('the same in words', () => {
  assert.match(J.words({ send: { q: 2, st: 0, rf: 0 } }, 'ok'), /2 readings waiting to be sent/);
  assert.match(J.words({ send: { q: 2, st: 1, rf: 0 } }, 'ok'), /1 of 2 readings stored/);
  assert.match(J.words({ send: { q: 1, st: 1, rf: 0 } }, 'ok'), /stored in Flood-Net$/);
  assert.match(J.words({ send: { q: 1, st: 0, rf: 1 } }, 'ok'), /refused it/);
  assert.match(J.words({}, 'ok'), /sending to Flood-Net is off/);
  assert.match(J.words({}, 'bad'), /did not decode/);
});

test('the tracks up to the card never cross, and land in the lanes\' own order', () => {
  const g = { left: 16, right: 355, foot: 227, pitch: 3 };
  const ways = Array.from({ length: J.LANES }, (_, j) => J.up(j, 860 + j * 4.4, 500, g));
  for (let j = 1; j < ways.length; j++) {
    assert.ok(ways[j][3][0] > ways[j - 1][3][0], 'lands right of the lane before it');
    assert.ok(ways[j][1][1] < ways[j - 1][1][1], 'runs across above the lane before it');
  }
  for (const w of ways) assert.ok(w[3][0] > g.left && w[3][0] < g.right && w[1][1] - g.foot < 42, 'inside the card and the strip');
});

test('a path is rounded at its corners and drops points that repeat', () => {
  assert.equal(J.pathOf([[0, 0], [0, 20], [0, 20], [30, 20]], 5), 'M0 0 L0 15 Q0 20 5 20 L30 20');
});
