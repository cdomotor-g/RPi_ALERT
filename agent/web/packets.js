'use strict';
// The sums behind This Pi's Readings chart (renderPi in app.js): the parts of
// its bars, and the rain and level lines over them (0.51). No page in it, so
// its test can require() it.

const Packets = (function () {
  const MIN = 60 * 1000;
  const PKT = [
    ['known', 'messages from a station in Flood-Net\'s list', '--ok', 1],
    ['unknown', 'messages from a station not in the list', '--ok', 0.42],
    ['unchecked', 'messages from before this version, station not checked', '--dim', 0.55],
    ['failed', 'bursts that decoded nothing', '--bad', 0.8],
    ['static', 'bursts of static: decoded nothing, on 3 or more channels at once', '--static', 1],
  ];
  // Every receiver's rows as [t, known, unknown, unchecked, failed, static,
  // bursts, rain, level]; failed and static are apart, so together they are every
  // burst that decoded nothing. Rain, level and static are null where they were
  // not counted (a row from before 0.51), or, for static, where the Pi hears too
  // few channels to tell. A row seven long (0.31 on) counts the parts of the
  // bars itself. An older row has only its readings to count messages by, and
  // its failed bursts are worked out: in 0.28 to 0.30 known and unknown were one a burst, so bursts less those; before
  // that, bursts less readings (an undercount, a burst can carry several).
  function packetRows(receivers) {
    const out = [];
    for (const list of receivers) for (const p of list) {
      const bursts = p[1] || 0;
      if (p.length >= 7) {
        const st = p.length >= 10 ? p[9] : null, kinds = p.length >= 9;
        out.push([p[0], p[4] || 0, p[5] || 0, 0, Math.max(0, (p[6] || 0) - (st || 0)), st, bursts, kinds ? p[7] || 0 : null, kinds ? p[8] || 0 : null]);
        continue;
      }
      const per = p.length >= 6 ? (p[4] || 0) + (p[5] || 0) : p[2] || 0;
      out.push([p[0], 0, 0, p[2] || 0, bursts > 0 ? Math.max(0, bursts - per) : 0, null, bursts, null, null]);
    }
    return out;
  }
  // How many rain and how many level readings came in the 20 minutes up to each
  // whole minute: [[t, rain, level]], both null where the Pi was not counting (or
  // not running) for more than a few of those minutes, so a gap is not a nought.
  const ROLL = 20;
  function reportLines(rows, sys, since, now) {
    const by = new Map(), at = (t) => { let m = by.get(t); if (!m) by.set(t, m = [0, 0]); return m; };
    for (const r of rows) if (r[7] != null) { const m = at(r[0]); m[0] += r[7]; m[1] += r[8]; }
    if (since) for (const p of sys) if (p[0] >= since) at(p[0]);
    if (!by.size) return [];
    const out = [], first = Math.min(...by.keys()), end = Math.floor(now / MIN) * MIN;
    let rain = 0, level = 0, n = 0;
    for (let t = first; t < end; t += MIN) {
      const a = by.get(t), z = by.get(t - ROLL * MIN);
      if (a) { rain += a[0]; level += a[1]; n++; }
      if (z) { rain -= z[0]; level -= z[1]; n--; }
      out.push(n >= ROLL - 3 ? [t + MIN, rain, level] : [t + MIN, null, null]);
    }
    return out;
  }
  return { PKT, ROLL, packetRows, reportLines };
})();
if (typeof module === 'object' && module.exports) module.exports = Packets;
