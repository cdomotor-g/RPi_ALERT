'use strict';
// This Pi's Readings chart (0.51): the parts of its bars, and the rain and
// level lines over them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PKT, packetRows, reportLines } = require('../web/packets.js');
const MIN = 60 * 1000;

test('every part the bars had is still there, and static with the rest of what did not decode makes the old figure', () => {
  assert.deepEqual(PKT.map(p => p[0]), ['known', 'unknown', 'unchecked', 'failed', 'static']);
  assert.equal(new Set(PKT.map(p => p[2] + p[3])).size, 5, 'each its own colour');
  const rows = packetRows([[
    [1 * MIN, 9, 4],                                     // before 0.28
    [2 * MIN, 9, 6, null, 3, 1],                         // 0.28 to 0.30
    [3 * MIN, 9, 6, -50, 5, 1, 3],                       // 0.31 to 0.50
    [4 * MIN, 20, 6, -50, 5, 1, 12, 3, 2, 9],            // 0.51
    [5 * MIN, 20, 6, -50, 5, 1, 12, 3, 2, null],         // 0.51, too few channels to tell
  ]]);
  //            t        known unknown older failed static bursts rain level
  assert.deepEqual(rows, [
    [1 * MIN, 0, 0, 4, 5, null, 9, null, null],
    [2 * MIN, 0, 0, 6, 5, null, 9, null, null],
    [3 * MIN, 5, 1, 0, 3, null, 9, null, null],
    [4 * MIN, 5, 1, 0, 3, 9, 20, 3, 2],
    [5 * MIN, 5, 1, 0, 12, null, 20, 3, 2]]);
});

test('the lines: reports in the 20 minutes up to each minute, over every receiver, and a gap where there was no counting', () => {
  const rec = (from, to, rain, level) => { const o = []; for (let m = from; m < to; m++) o.push([m * MIN, 0, 0, 0, 0, 0, 0, rain, level]); return o; };
  const old = [[10 * MIN, 3, 0, 0, 0, null, 3, null, null]];
  const rows = old.concat(rec(100, 160, 1, 2), rec(100, 160, 1, 0), rec(200, 230, 0, 1));
  const at = new Map(reportLines(rows, [], null, 230 * MIN + 5000).map(p => [p[0] / MIN, p.slice(1)]));
  assert.deepEqual(at.get(110), [null, null], 'ten minutes counted: not yet a figure for twenty');
  assert.deepEqual(at.get(120), [40, 40]);
  assert.deepEqual(at.get(160), [40, 40]);
  assert.deepEqual(at.get(162), [36, 36], 'a restart of a minute or two does not break the line');
  assert.deepEqual(at.get(180), [null, null], 'a gap, not nought');
  assert.deepEqual(at.get(210), [null, null]);
  assert.deepEqual(at.get(230), [0, 20], 'no rain heard while counting is nought');
  assert.equal(at.has(231), false, 'the minute still filling is not drawn');
});

test('a Pi whose receivers tell only what they decode: minutes with nothing count as nought, from when counting began', () => {
  const sys = []; for (let m = 0; m < 100; m++) sys.push([m * MIN, 50]);
  const at = new Map(reportLines([[70 * MIN, 1, 0, 0, 0, null, 0, 1, 0]], sys, 50 * MIN, 100 * MIN).map(p => [p[0] / MIN, p.slice(1)]));
  assert.deepEqual(at.get(60), [null, null]);
  assert.deepEqual(at.get(70), [0, 0]);
  assert.deepEqual(at.get(71), [1, 0]);
  assert.deepEqual(at.get(90), [1, 0]);
  assert.deepEqual(at.get(91), [0, 0]);
  assert.deepEqual(reportLines([], [], null, 100 * MIN), []);
});
