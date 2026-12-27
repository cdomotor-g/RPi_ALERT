'use strict';
// The close-up's trace, live (0.42): while the page shows it, the Pi sends the
// strongest of its looks (50 a second) since the last, four times a second, as
// `live-trace` events beside the 2 s status. This keeps one stick's: the trace
// now, and behind it a glow holding the strongest lately and sinking slowly,
// since a burst is often in one trace only. web/app.js draws both.
//
// Loaded by web/index.html as the global LiveTrace, and with require() by its test.
//
//   LiveTrace.next(was, ev, now) → { t, lo, binHz, db, floor, glow }: the
//     stick's state after one event ({ lo, binHz, base, bins }: base64, a byte
//     a bin, half dB over base). floor: its quietest fifth, steadied; glow: dB
//     over the floor, a bin each. was: the state before, or null.
//   LiveTrace.fresh(s, now) → whether it is still live (else the status's trace)
//   LiveTrace.top(was, peak, now) → { v, t }: the top of the dB scale, a round
//     ten: up at once, down only once nothing has needed it for a while.

(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(); else root.LiveTrace = make();
}(typeof self !== 'undefined' ? self : this, function () {
  const FALL_DB_S = 12, STALE_MS = 1500, HOLD_MS = 8000;

  const bytes = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

  function next(was, ev, now) {
    const b = bytes(ev.bins), n = b.length, db = new Float32Array(n);
    for (let i = 0; i < n; i++) db[i] = ev.base + b[i] / 2;
    const f = Float32Array.from(db).sort()[Math.floor(n * 0.2)];
    // Another slice, or a gap: nothing carried over.
    const same = was && was.lo === ev.lo && was.binHz === ev.binHz && was.db.length === n && fresh(was, now);
    const floor = same ? was.floor + 0.15 * (f - was.floor) : f, fall = same ? FALL_DB_S * (now - was.t) / 1000 : 0;
    const glow = new Float32Array(n);
    for (let i = 0; i < n; i++) glow[i] = Math.max(db[i] - floor, same ? was.glow[i] - fall : -Infinity);
    return { t: now, lo: ev.lo, binHz: ev.binHz, db, floor, glow };
  }

  const fresh = (s, now) => !!s && now - s.t < STALE_MS;

  function top(was, peak, now) {
    const v = Math.max(30, Math.ceil(peak / 10) * 10);
    return was && v < was.v && now - was.t < HOLD_MS ? was : { v, t: now };
  }

  return { next, fresh, top };
}));
