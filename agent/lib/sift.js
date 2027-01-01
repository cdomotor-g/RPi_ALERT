'use strict';
// Who sent each reading of the last day, a minute at a time, for the filter
// buttons on This Pi (web/filters.js): the Readings chart and Heard, by kind
// counted again with some of them left out.
//
// Each reading is one of a few thousand kinds: the same owner, type, protocol,
// channel and way in, from a listed station or not, a pump or not, heard a
// second time or not. A kind is written down once and a minute holds only how
// many of each came, so a day is small. Fed by lib/heard.js with each reading,
// kept in a file of its own every ten minutes and on the way down.

const fs = require('node:fs');
const path = require('node:path');
const Sift = require('../web/sift');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const KEEP_MS = 25 * HOUR;
const LISTED = 1, PLANT = 2, AGAIN = 4;
const minuteOf = (t) => Math.floor(t / MINUTE) * MINUTE;
const hourOf = (t) => Math.floor(t / HOUR) * HOUR;

// A kind's row: [owner, logo, type, protocol, flags, channel, way in].
const asked = (k) => ({ key: Sift.keyOf(k[1], k[0]), type: k[2], proto: k[3], listed: !!(k[4] & LISTED), plant: !!(k[4] & PLANT), again: !!(k[4] & AGAIN) });

class SiftStore {
  constructor(opts) {
    this.file = path.join(opts.dataDir, 'sift.json');
    this.now = opts.now || (() => Date.now());
    this.log = opts.log;
    this.since = this.now();
    this.clear();
  }

  clear() {
    this.kinds = [];            // id → row
    this.ids = new Map();       // the row as text → id
    this.mins = [];             // [t, Map(id → n)]
    this.hours = new Map();     // hour → Map(id → n), the same counts added up
  }

  idOf(row) {
    const text = row.join('\u0001');
    let id = this.ids.get(text);
    if (id == null) { id = this.kinds.length; this.kinds.push(row); this.ids.set(text, id); }
    return id;
  }

  put(t, id, n) {
    const m0 = minuteOf(t), h0 = hourOf(t);
    let last = this.mins[this.mins.length - 1];
    if (!last || last[0] !== m0) { last = [m0, new Map()]; this.mins.push(last); this.trim(m0); }
    last[1].set(id, (last[1].get(id) || 0) + n);
    let h = this.hours.get(h0);
    if (!h) this.hours.set(h0, h = new Map());
    h.set(id, (h.get(id) || 0) + n);
  }

  trim(now) {
    let i = 0;
    while (i < this.mins.length && this.mins[i][0] < now - KEEP_MS) i++;
    if (i) this.mins.splice(0, i);
    for (const h of this.hours.keys()) if (h + HOUR <= now - KEEP_MS) this.hours.delete(h);
  }

  add(t, r) {
    this.put(t, this.idOf([r.owner || '', r.logo || '', r.type, r.proto, (r.listed ? LISTED : 0) | (r.plant ? PLANT : 0) | (r.again ? AGAIN : 0), r.chan || '', r.way || '']), 1);
  }

  // Which kinds a filter lets through, by id.
  through(f) { return this.kinds.map(k => Sift.pass(f, asked(k))); }

  // Whether it holds all of a stretch that starts at t0 (a minute's grace: the one it began in).
  covers(t0) { return this.since <= t0 + MINUTE; }

  // The readings a filter lets through from t0 up to t1, as [[row, n]]; `whole` for whole hours.
  count(f, t0, t1, whole) {
    const ok = this.through(f), sum = new Map();
    const each = whole ? [...this.hours].filter(([h]) => h + HOUR > t0 && h <= t1) : this.mins.filter(([m]) => m + MINUTE > t0 && m <= t1);
    for (const [, by] of each) for (const [id, n] of by) if (ok[id]) sum.set(id, (sum.get(id) || 0) + n);
    return [...sum].map(([id, n]) => [this.kinds[id], n]);
  }

  // For the Readings chart: a row for each minute from `since` on in which any
  // came through, [t, in Flood-Net's list, not in it, rain, level].
  minutes(f, since) {
    const ok = this.through(f), rows = [], from = Math.max(Number(since) || 0, this.now() - KEEP_MS);
    for (const [t, by] of this.mins) {
      if (t < from) continue;
      const row = [t, 0, 0, 0, 0];
      for (const [id, n] of by) {
        if (!ok[id]) continue;
        const k = this.kinds[id];
        row[k[4] & LISTED ? 1 : 2] += n;
        if (k[2] === 'RN') row[3] += n; else if (k[2] === 'WL') row[4] += n;
      }
      if (row[1] || row[2]) rows.push(row);
    }
    return { now: this.now(), since: this.since, rows };
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (j.v !== 1 || !Array.isArray(j.kinds) || !Array.isArray(j.mins) || !Number.isFinite(j.since)) return this;
      const ids = j.kinds.map(k => (Array.isArray(k) && k.length === 7 ? this.idOf(k) : null));
      const from = this.now() - KEEP_MS;
      for (const [t, list] of j.mins) {
        if (!(t >= from) || !Array.isArray(list)) continue;
        for (let i = 0; i + 1 < list.length; i += 2) if (ids[list[i]] != null && list[i + 1] > 0) this.put(t, ids[list[i]], list[i + 1]);
      }
      this.since = Math.min(j.since, this.now());
    } catch (e) { if (e.code !== 'ENOENT') { this.clear(); this.since = this.now(); } }
    return this;
  }

  // Only the kinds still in use are written, so one not heard for a day goes with a restart.
  save() {
    this.trim(this.now());
    const at = new Map(), kinds = [];
    const mins = this.mins.map(([t, by]) => {
      const list = [];
      for (const [id, n] of by) {
        if (!at.has(id)) { at.set(id, kinds.length); kinds.push(this.kinds[id]); }
        list.push(at.get(id), n);
      }
      return [t, list];
    });
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ v: 1, since: this.since, kinds, mins }));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (e) { if (this.log) this.log.warn('could not save what the filters count by: ' + e.message); }
  }
}

module.exports = { SiftStore, KEEP_MS };
