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

test('which protocol a burst was, and none guessed', () => {
  assert.deepEqual(J.protos([{ protocol: 'alert' }], { decoded: 1 }), ['ALERT']);
  assert.deepEqual(J.protos([{ protocol: 'alert2' }], { decoded: 1, alert2: 1 }), ['ALERT2']);
  assert.deepEqual(J.protos([{ protocol: 'alert' }, { protocol: 'alert2' }], null), ['ALERT', 'ALERT2'], 'both in one burst');
  assert.deepEqual(J.protos([], { decoded: 1, copies: 2 }), ['ALERT'], 'a repeat');
  assert.deepEqual(J.protos([], { decoded: 1, a2repeats: 1 }), ['ALERT2']);
  assert.deepEqual(J.protos([], { decoded: 1, alert2: 1 }), ['ALERT2'], 'a frame with no reading in it');
  assert.deepEqual(J.protos([], null), [], 'still decoding');
  assert.deepEqual(J.protos([], { decoded: 0 }), [], 'did not decode');
  assert.deepEqual(J.protos([], { decoded: 0, shadows: 1 }), []);
  assert.deepEqual(J.protos([{ protocol: null }], { decoded: 1 }), [], 'a reading that does not say');
});

test('a burst brings a card the +1 of its own readings, and a repeat none', () => {
  const a = { protocol: 'alert' }, a2 = { protocol: 'alert2' };
  assert.equal(J.share(1, [a], 'ALERT'), 1);
  assert.equal(J.share(3, [a2, a2], 'ALERT2'), 2, 'the third is another burst\'s');
  assert.equal(J.share(1, [a, a2], 'ALERT2'), 1, 'both in one burst');
  assert.equal(J.share(0, [a], 'ALERT'), 0, 'heard before: the count did not move');
  assert.equal(J.share(undefined, [a], 'ALERT'), 0);
  assert.equal(J.share(2, [], 'ALERT'), 2, 'a burst that does not say');
});

test('ALERT and ALERT2 have no colour of their own to flash in', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../web/style.css'), 'utf8');
  assert.doesNotMatch(css, /\.i-alert2? \.(sglow|splus)[^}]*var\(--alert2?\)/);
});

test('the branch turns off under Heard and ends in its own place on the card', () => {
  const g = { foot: 227, pitch: 3 }, card = { cx: 145 }, X = (j) => 570 + j * 3.5, all = [];
  for (let j = 0; j < J.LANES; j++) {
    const w = J.side(j, X(j), 500, card, g), up = J.up(X(j), 500, g);
    assert.deepEqual(w[0], up[0], 'from the same place as the way up');
    assert.equal(w[1][0], up[1][0], 'along it');
    assert.ok(w[1][1] > up[1][1], 'and off it before the card');
    assert.equal(w[3][1], up[1][1], 'to a card in the same row');
    all.push(w);
  }
  for (let j = 1; j < J.LANES; j++) {
    assert.equal(all[j][1][1] - all[j - 1][1][1], 3, 'a level each');
    assert.equal(all[j - 1][3][0] - all[j][3][0], 8, 'a place each, the lower the further, so none crosses another on its way up');
  }
  const last = all[J.LANES - 1];
  assert.ok(last[3][0] > card.cx - 60 && all[0][3][0] < card.cx + 60, 'inside the narrowest card');
  // The strip over the Radio card has room for every level: main's own 12 px and .tracks .duo's.
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../web/style.css'), 'utf8');
  assert.ok(12 + Number(css.match(/\.tracks \.duo \{ margin-top: (\d+)px/)[1]) > last[1][1] - g.foot);
});
