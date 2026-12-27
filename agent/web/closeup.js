'use strict';
// The close-up waterfall's time scale (0.41): a row a second, 5 px to a row, so
// two bursts on one channel a few seconds apart stand clear of each other, and
// the list beside it reaches about as far back as the waterfall.
// Before, a row was two seconds and 2.5 px, and their dots lay on top of one
// another. web/app.js draws it.
//
// Loaded by web/index.html as the global CloseUp, and with require() by its test.
//
//   CloseUp.rows(height, max) → how many rows fit a waterfall that tall (a
//     taller one shows more time, not fatter rows)
//   CloseUp.marks(R, rows) → [{ row, hz, b }], newest first: the bursts on it.
//     R.ztimes: when the second each row covers ended, newest first; R.marks:
//     [{ hz, b }]. row counts from the top, in parts of a row: the middle of the
//     burst, so two bursts in one second are two dots.
//   CloseUp.time(seconds) → "3 min 20 s", to the nearest ten

(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(); else root.CloseUp = make();
}(typeof self !== 'undefined' ? self : this, function () {
  const PX_S = 5;

  const rows = (height, max) => Math.max(60, Math.min(max, Math.round(height / PX_S)));

  function marks(R, n) {
    const T = R.ztimes || [], out = [];
    if (!T.length) return out;
    let i = 0;
    for (const m of (R.marks || []).slice().sort((p, q) => q.b.t - p.b.t)) {
      const t = m.b.t - (m.b.ms || 0) / 2;
      // Newer than the newest row: at the top until its row comes.
      if (t > T[0]) { if (t - T[0] < 1500) out.push({ row: 0, hz: m.hz, b: m.b }); continue; }
      while (i + 1 < T.length && T[i + 1] >= t) i++;
      const row = i + Math.min(1, (T[i] - t) / 1000);
      if (row >= n || (i + 1 >= T.length && T[i] - t > 1500)) break;
      out.push({ row, hz: m.hz, b: m.b });
    }
    return out;
  }

  function time(sec) {
    const s = Math.round(sec / 10) * 10, m = Math.floor(s / 60);
    return m ? m + ' min' + (s % 60 ? ' ' + s % 60 + ' s' : '') : s + ' s';
  }

  return { rows, marks, time };
}));
