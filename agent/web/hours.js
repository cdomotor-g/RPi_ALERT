'use strict';
// Stations, by the hour (0.40): one row per station, one square per hour over
// the last day, stronger for more readings and empty for none, so a station
// that has gone quiet shows as a row that stops. This is what decides the
// order of the rows and the strength of a square; web/board.js draws it, from
// the same list of stations as the station board (lib/heard.js list()).
//
// Loaded by web/index.html as the global StationHours, and with require() by
// its test.
//
//   StationHours.order(stations, fit) → { rows: [station], quiet: how many of the first are
//     "gone quiet", quietAll: how many have gone quiet in all }
//   StationHours.level(n) → 0 (nothing) … 5 (25 or more)

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StationHours = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  // Readings in an hour, in widening steps: most stations send one or two an hour, a few send dozens.
  const STEPS = [1, 2, 5, 10, 25];
  // Heard in this many of the day's hours, a station is a regular one: its silence means something.
  const REGULAR_HOURS = 6;

  function level(n) { let l = 0; while (l < STEPS.length && n >= STEPS[l]) l++; return l; }
  const hoursHeard = (s) => (s.spark || []).reduce((a, h) => a + (h[1] > 0 ? 1 : 0), 0);
  const total = (s) => (s.spark || []).reduce((a, h) => a + h[1], 0);

  // The regular stations that have gone quiet come first (the most regular
  // first), in at most half of the rows there is room for; then every other
  // station, the busiest first. One heard at no time in the day is left out:
  // its row would be empty.
  function order(stations, fit) {
    const all = (stations || []).map(s => ({ s, n: total(s), h: hoursHeard(s) })).filter(o => o.n > 0);
    const quiet = all.filter(o => o.s.quiet && o.h >= REGULAR_HOURS).sort((a, b) => b.h - a.h || b.n - a.n);
    const top = quiet.slice(0, Math.max(1, Math.floor((fit || 20) / 2))), first = new Set(top);
    const rest = all.filter(o => !first.has(o)).sort((a, b) => b.n - a.n || b.h - a.h);
    return { rows: top.concat(rest).map(o => o.s), quiet: top.length, quietAll: quiet.length };
  }

  return { order, level, total, STEPS, REGULAR_HOURS };
}));
