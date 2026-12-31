'use strict';
// The last day, a minute at a time, for the dashboard's graphs: the Pi's
// temperature, load and memory, and for each receiver the bursts and readings
// it heard and its noise floor, how many of the readings (messages) it decoded
// came from a station in Flood-Net's list and how many did not, and how many
// bursts decoded nothing at all. Kept in memory and written to the data
// directory every ten minutes (and on the way down), so a restart or an update
// does not blank the graphs; a power cut loses at most those ten minutes.
//
// A row is [t, bursts, readings, nf, known, unknown, failed, rain, level,
// static]. `rain` and `level` are the readings of each kind (the rest are of
// some other kind, or one the station list does not say); `static` is how many
// of `failed` came in on several channels at once (below), null where there
// are too few channels to tell. Rows from before 0.51 are seven long and say
// none of those three. Rows from before 0.31 have no `failed`; from 0.28 to 0.30 (six long) their known and unknown
// counted a burst once however many readings it carried, so they are not
// comparable with the readings count and the page shows them as older.
//
// Receivers are keyed as the page keys them: a serial device, a stick with one
// channel, or each channel of a stick with several (session.key).

const fs = require('node:fs');
const path = require('node:path');
const system = require('./system');
const { typeOf } = require('./heard');

const MINUTE = 60 * 1000;
const KEEP_MS = 25 * 60 * MINUTE;      // a day, and the hour it began in (lib/heard.js kinds)
const LEVEL_EVERY_MS = 10 * 1000;   // the noise floor, averaged over the minute
const SAVE_EVERY_MS = 10 * MINUTE;
// Static: a transmitter is on one channel, a lightning crash is on all of them.
// Bursts that decoded nothing, ended within half a second of each other on this
// many channels, are taken for static. (One station, Dec 31 2026: 580 of 721 in a
// storm's two hours, none of 239 in the seven hours before it.)
const STATIC_CHANNELS = 3;
const STATIC_MS = 500;
const STATIC_KEEP_MS = 30 * 1000;   // a decode can come seconds after its burst

const minuteOf = (t) => Math.floor(t / MINUTE) * MINUTE;
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

class History {
  constructor(agent, opts) {
    opts = opts || {};
    this.agent = agent;
    this.log = agent.log.child ? agent.log.child('history') : agent.log;
    this.file = path.join(agent.dataDir, 'history.json');
    this.now = opts.now || (() => Date.now());
    this.sys = [];            // [t, tempC, load1, memUsedPct]
    this.rx = new Map();      // key → { name, unit, rows: [[t, bursts, …]] }, rows as above
    this.acc = new Map();     // key → { t, sum, n }: this minute's noise floor so far
    this.freqs = new Map();   // key → Hz, the SDR channels listening now
    this.fails = [];          // the last bursts that decoded nothing: { at, ch, row, isStatic }
    this.countedSince = null; // when rain, level and static began to be counted here
    this.timers = [];
    this.onBurst = (b) => this.count(b.key, b.receiver, 1, 0);
    // Every reading is a message decoded, and counted, however many came in
    // one burst: the same count Flood-Net's totals keep. Known when Flood-Net's
    // station list has its address.
    this.onReading = (r) => {
      this.count(r.receiverKey, r.receiver, 0, 1);
      this.bump(r.receiverKey, r.receiver, !!(r.station && r.station.id != null) ? 4 : 5);
      const type = typeOf(r.kind);
      if (type === 'RN') this.bump(r.receiverKey, r.receiver, 7);
      else if (type === 'WL') this.bump(r.receiverKey, r.receiver, 8);
    };
    // A burst that decoded nothing: no reading, no repeat of one already heard,
    // no whole ALERT2 packet and no shadow of a stronger burst (Flood-Net's
    // "undecoded" reception). Counted when the burst is told its outcome.
    this.onOutcome = (o) => {
      const read = o && o.read;
      if (read && !read.decoded && !read.shadows) this.failed(o);
    };
  }

  // A burst that decoded nothing, and whether it was static: with others like
  // it on enough channels at the same instant, it and they all were. Each is
  // counted in the row its burst was, so `static` is never more than `failed`.
  failed(o) {
    const row = this.bump(o.key, o.receiver, 6);
    if (!row || row.length < 10) return;
    const at = o.endT || o.t || this.now(), f = { at, ch: this.freqs.get(o.key) || o.key, row, isStatic: false };
    this.fails = this.fails.filter(x => Math.abs(at - x.at) < STATIC_KEEP_MS);
    this.fails.push(f);
    for (const first of this.fails) {
      if (first.at > at || at - first.at > STATIC_MS) continue;
      const same = this.fails.filter(x => x.at >= first.at && x.at - first.at <= STATIC_MS);
      if (new Set(same.map(x => x.ch)).size < STATIC_CHANNELS) continue;
      for (const x of same) if (!x.isStatic) { x.isStatic = true; x.row[9] = (x.row[9] || 0) + 1; }
    }
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const since = this.now() - KEEP_MS;
      if (Array.isArray(j.sys)) this.sys = j.sys.filter(p => Array.isArray(p) && p[0] >= since);
      for (const [k, v] of Object.entries(j.rx || {})) {
        const rows = (v.rows || []).filter(p => Array.isArray(p) && p[0] >= since);
        if (rows.length) this.rx.set(k, { name: String(v.name || k), unit: v.unit || null, rows });
      }
      if (Number.isFinite(j.countedSince)) this.countedSince = j.countedSince;
    } catch (_) {}
    // From the next whole minute, where the file is from before 0.51.
    if (this.countedSince == null) this.countedSince = minuteOf(this.now()) + MINUTE;
    return this;
  }

  start() {
    this.agent.on('burst', this.onBurst);
    this.agent.on('reading', this.onReading);
    this.agent.on('burst-outcome', this.onOutcome);
    this.timers.push(setInterval(() => this.levels(), LEVEL_EVERY_MS));
    this.timers.push(setInterval(() => { this.sample().catch(() => {}); }, MINUTE));
    this.timers.push(setInterval(() => this.save(), SAVE_EVERY_MS));
    setTimeout(() => { this.levels(); this.sample().catch(() => {}); }, 3000).unref?.();
    return this;
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.agent.off('burst', this.onBurst);
    this.agent.off('reading', this.onReading);
    this.agent.off('burst-outcome', this.onOutcome);
    this.save();
  }

  // This minute's row for a receiver, made if need be.
  row(key, name, unit) {
    let r = this.rx.get(key);
    if (!r) { r = { name: name || key, unit: unit || null, rows: [] }; this.rx.set(key, r); }
    if (name) r.name = name;
    if (unit) r.unit = unit;
    const t = minuteOf(this.now());
    let last = r.rows[r.rows.length - 1];
    if (!last || last[0] !== t) { last = [t, 0, 0, null, 0, 0, 0, 0, 0, this.tellsStatic() ? 0 : null]; r.rows.push(last); this.trim(r.rows); }
    return last;
  }

  count(key, name, bursts, readings) {
    if (!key) return;
    const row = this.row(key, name);
    row[1] += bursts;
    row[2] += readings;
  }

  // One more of what column i counts. A minute that an older version began
  // stays as it was for the columns that version did not have.
  bump(key, name, i) {
    if (!key) return null;
    const row = this.row(key, name);
    while (row.length < 7) row.push(0);   // a row from before 0.31
    if (i < row.length) row[i]++;
    return row;
  }

  tellsStatic() { return new Set(this.freqs.values()).size >= STATIC_CHANNELS; }

  // Each receiver's noise floor now: an SDR channel's in dBFS, a Quansheng
  // radio's in dBm. An ERT-A2 does not say.
  levels() {
    let st;
    try { st = this.agent.devices.status(); } catch (_) { return; }
    const seen = [];
    this.freqs.clear();
    for (const d of st.sdrs || []) {
      if (!d.state || d.state === 'running') for (const ch of d.channels || []) if (ch.freqHz && ch.inBand !== false) this.freqs.set(ch.key, ch.freqHz);
      const multi = d.channels && d.channels.length > 1;
      for (const ch of multi ? d.channels : [Object.assign({}, d, { key: (d.channels && d.channels[0] && d.channels[0].key) || d.key })]) {
        if (ch.level && ch.level.nfDb != null) seen.push([ch.key, ch.name, 'dBFS', ch.level.nfDb]);
      }
    }
    for (const p of st.ports || []) {
      if (p.kind === 'quansheng' && p.detail && p.detail.nf_dbm != null && p.state === 'running') seen.push([p.key, p.name, 'dBm', p.detail.nf_dbm]);
    }
    const t = minuteOf(this.now());
    for (const [key, name, unit, nf] of seen) {
      let a = this.acc.get(key);
      if (!a || a.t !== t) { a = { t, sum: 0, n: 0 }; this.acc.set(key, a); }
      a.sum += nf; a.n++;
      const row = this.row(key, name, unit);
      row[3] = r1(a.sum / a.n);
      if (row.length > 9 && row[9] == null && this.tellsStatic()) row[9] = 0;   // the sticks have come up since it began
    }
  }

  async sample() {
    const s = await system.info();
    const mem = s.memMb && s.memMb.total ? (1 - s.memMb.free / s.memMb.total) * 100 : null;
    const t = minuteOf(this.now());
    const p = [t, s.tempC, s.load ? s.load[0] : null, r1(mem)];
    if (this.sys.length && this.sys[this.sys.length - 1][0] === t) this.sys[this.sys.length - 1] = p;
    else this.sys.push(p);
    this.trim(this.sys);
  }

  trim(rows) {
    const since = this.now() - KEEP_MS;
    let i = 0;
    while (i < rows.length && rows[i][0] < since) i++;
    if (i) rows.splice(0, i);
  }

  // For the page: everything from `since` on (0: the whole day). The minute
  // still being filled is always included, so a page asking again from the
  // last minute it has gets that minute's final counts.
  get(since) {
    since = Math.max(Number(since) || 0, this.now() - KEEP_MS);
    const rx = [];
    for (const [key, r] of this.rx) {
      const rows = r.rows.filter(p => p[0] >= since);
      if (rows.length || !since) rx.push({ key, name: r.name, unit: r.unit, rows });
    }
    return { now: this.now(), minuteMs: MINUTE, keepMs: KEEP_MS, cores: (this.agent.board && this.agent.board.cores) || null, countedSince: this.countedSince,
      sys: this.sys.filter(p => p[0] >= since), rx };
  }

  save() {
    try {
      const rx = {};
      for (const [k, v] of this.rx) if (v.rows.length) rx[k] = v;
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ countedSince: this.countedSince, sys: this.sys, rx }));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (e) { this.log.debug && this.log.debug('history not saved: ' + e.message); }
  }
}

module.exports = { History, MINUTE, KEEP_MS, STATIC_CHANNELS, STATIC_MS };
