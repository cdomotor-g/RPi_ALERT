'use strict';
// What the filter buttons on This Pi let through (0.52): which owners, what an
// address measures, ALERT or ALERT2, and the three "only"s. One file for the
// page and the agent (lib/sift.js), so a count made there and a burst's track
// drawn here go by the same rule. No page in it.
//
// A filter is { own: { key: 0 | 1 }, rest: 0 | 1, off: [type or protocol],
// flood, listed, once }, each part only where it does something; null lets
// everything through. An owner is known by their logo's file, so every station
// that carries a logo goes with its button, or by name where there is none; ''
// is a station with no owner on record. `own` is the owners set one by one and
// `rest` everyone else.

const Sift = (function () {
  const TYPES = ['WL', 'RN', 'BT', '?'], PROTOS = ['alert', 'alert2'];
  const MOST = 200;          // owners set one by one: the register has under a hundred

  const keyOf = (logo, owner) => logo || owner || '';

  // A filter from anywhere (the address of a request, this browser's store),
  // with nothing in it but what is understood; null when it lets everything through.
  function tidy(f) {
    if (!f || typeof f !== 'object') return null;
    const out = {}, rest = f.rest === 0 || f.rest === false ? 0 : 1, own = {};
    let n = 0;
    for (const [k, v] of Object.entries(f.own && typeof f.own === 'object' ? f.own : {})) {
      if (k.length > 120 || n >= MOST) continue;
      if ((v ? 1 : 0) !== rest) { own[k] = v ? 1 : 0; n++; }
    }
    if (n) out.own = own;
    if (!rest) out.rest = 0;
    const off = [...TYPES, ...PROTOS].filter(x => Array.isArray(f.off) && f.off.includes(x));
    if (off.length) out.off = off;
    for (const k of ['flood', 'listed', 'once']) if (f[k]) out[k] = 1;
    return Object.keys(out).length ? out : null;
  }

  function parse(text) {
    if (!text || String(text).length > 8000) return null;
    try { return tidy(JSON.parse(text)); } catch (_) { return null; }
  }

  const ownerOn = (f, key) => !f || !!(f.own && Object.prototype.hasOwnProperty.call(f.own, key) ? f.own[key] : f.rest !== 0);
  const on = (f, x) => !f || !f.off || !f.off.includes(x);

  // c: { key, type, proto, listed, plant, again }. A flood sensor is a station in
  // Flood-Net's list that is not pumping plant, and measures rain, a level or a battery.
  function pass(f, c) {
    if (!f) return true;
    return ownerOn(f, c.key) && on(f, c.type) && on(f, c.proto)
      && !(f.flood && (!c.listed || c.plant || c.type === '?')) && !(f.listed && !c.listed) && !(f.once && c.again);
  }

  return { TYPES, PROTOS, keyOf, tidy, parse, ownerOn, on, pass };
})();
if (typeof module === 'object' && module.exports) module.exports = Sift;
