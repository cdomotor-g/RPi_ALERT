'use strict';
// The close-up waterfall's rows and its time scale: 5 px to a second (0.41), so
// two bursts on one channel a few seconds apart stand clear of each other. The
// list beside it is one row under another (0.45), so it reaches further back
// than the waterfall when the radio is quiet.
//
// Its rows (0.44) are { t, s, db }, newest first: when each ended by the Pi's
// clock, how many seconds it covers, and dB over the floor, a column a bin.
// While the live trace runs, a row is one of those, four a second: a pixel or
// so high. One a second, drawn 5 px high, was a blur. The status's one a second
// fill whatever the live ones left out: before the page asked for them, while
// it was hidden, a stick that has none. web/app.js draws it.
//
// Loaded by web/index.html as the global CloseUp, and with require() by its test.
//
//   CloseUp.rows(height, max) → how many seconds fit a waterfall that tall (a
//     taller one shows more time, not fatter rows)
//   CloseUp.cols(span, binHz) → how many columns: one a bin, or 480 with none
//   CloseUp.cut(db, lo, binHz, floor, span, n) → n columns of dB over the
//     floor, the strongest bin in each; NaN where there is none
//   CloseUp.live(rows, key, t, s, db) → a live trace in at the top, or into the
//     newest row where that is another stick's of the same moment
//   CloseUp.second(rows, t, db) → the second that ended at t, where there is
//     nothing better
//   CloseUp.trim(rows, max) → no more than max seconds kept
//   CloseUp.at(rows, sec) → the row that far down, or null
//   CloseUp.marks(R, seconds) → [{ row, hz, b }], newest first: the bursts on
//     it. R.zrows; R.marks: [{ hz, b }]. row: seconds down from the top, the
//     middle of the burst, so two bursts in one second are two dots.
//   CloseUp.list(bursts, hzOf, n) → [{ hz, b }]: the newest n of the page's
//     bursts by when they ended, those hzOf(b) gives a frequency for
//   CloseUp.key(b) → one burst's own name, the same from the Pi's list and live
//   CloseUp.time(seconds) → "3 min 20 s", to the nearest ten

(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(); else root.CloseUp = make();
}(typeof self !== 'undefined' ? self : this, function () {
  const PX_S = 5;

  const rows = (height, max) => Math.max(60, Math.min(max, Math.round(height / PX_S)));
  const cols = (span, binHz) => binHz ? Math.max(120, Math.min(2000, Math.round((span[1] - span[0]) / binHz))) : 480;

  function cut(db, lo, binHz, floor, span, n) {
    const out = new Float32Array(n), w = (span[1] - span[0]) / n;
    for (let j = 0; j < n; j++) {
      // lo is a bin's centre: the bins whose centres are in the column, or the nearest.
      const i0 = Math.round((span[0] + j * w - lo) / binHz), i1 = Math.max(i0, Math.round((span[0] + (j + 1) * w - lo) / binHz) - 1);
      let mx = NaN;
      for (let i = Math.max(0, i0); i <= Math.min(db.length - 1, i1); i++) if (!(db[i] <= mx)) mx = db[i];
      out[j] = mx - floor;
    }
    return out;
  }

  // What one row does not have, from the other; where both do, the stronger.
  const join = (a, b) => { for (let j = 0; j < a.length; j++) if (!(b[j] <= a[j]) && b[j] === b[j]) a[j] = b[j]; };
  const fill = (a, b) => { for (let j = 0; j < a.length; j++) if (a[j] !== a[j]) a[j] = b[j]; };

  function live(R, key, t, s, db) {
    const top = R[0];
    if (top && top.keys && !top.keys.includes(key) && t - top.t < s * 1000) { join(top.db, db); top.keys.push(key); return; }
    // Later than the newest row, whatever the clock does.
    R.unshift({ t: top ? Math.max(t, top.t + 1) : t, s, db, keys: [key] });
  }

  function second(R, t, db) {
    let got = 0, from = Infinity, to = -Infinity, i = 0;
    for (const r of R) {
      const a = Math.max(t - 1000, r.t - r.s * 1000), b = Math.min(t, r.t);
      if (r.t < t - 5000) break;
      if (b <= a) continue;
      got += (b - a) / 1000; from = Math.min(from, a); to = Math.max(to, b);
      if (r.keys) fill(r.db, db);
    }
    if (got > 0.6) return;
    // Only its start or its end is missing: the row goes on that side of what is there.
    const end = got && from - (t - 1000) > t - to ? from : t;
    while (i < R.length && R[i].t > end) i++;
    R.splice(i, 0, { t: end, s: 1 - got, db });
  }

  function trim(R, max) {
    let sec = 0;
    for (let i = 0; i < R.length; i++) if ((sec += R[i].s) > max) { R.length = i + 1; return; }
  }

  function at(R, sec) {
    for (const r of R || []) { if (sec < r.s) return r; sec -= r.s; }
    return null;
  }

  // When a burst ended on the air; from an older Pi, when its decoder said so.
  const end = (b) => b.endT || b.t;

  function marks(R, n) {
    const T = R.zrows || [], out = [];
    if (!T.length) return out;
    let i = 0, y = 0;
    for (const m of (R.marks || []).slice().sort((p, q) => end(q.b) - end(p.b))) {
      const t = end(m.b) - (m.b.ms || 0) / 2;
      // Newer than the newest row: at the top until its row comes.
      if (t > T[0].t) { if (t - T[0].t < 1500) out.push({ row: 0, hz: m.hz, b: m.b }); continue; }
      while (i + 1 < T.length && T[i + 1].t >= t) y += T[i++].s;
      const row = y + Math.min(T[i].s, (T[i].t - t) / 1000);
      if (row >= n || (i + 1 >= T.length && T[i].t - t > 1500)) break;
      out.push({ row, hz: m.hz, b: m.b });
    }
    return out;
  }

  const key = (b) => b.t + '|' + (b.receiver || '');

  // bursts come newest first by when each was read, which can swap two that
  // ended within a second or so: a few past n are looked at before the cut.
  function list(bursts, hzOf, n) {
    const out = [];
    for (const b of bursts || []) {
      if (out.length >= n + 8) break;
      const hz = hzOf(b);
      if (hz != null) out.push({ hz, b });
    }
    return out.sort((p, q) => end(q.b) - end(p.b)).slice(0, n);
  }

  function time(sec) {
    const s = Math.round(sec / 10) * 10, m = Math.floor(s / 60);
    return m ? m + ' min' + (s % 60 ? ' ' + s % 60 + ' s' : '') : s + ' s';
  }

  return { rows, cols, cut, live, second, trim, at, marks, list, key, time };
}));
