'use strict';
// The stations this Pi hears, for the Overview's station board: each one's
// last reading, how many a day, its signal hour by hour across the last week,
// the way it reached this Pi (straight, or through a repeater), and the
// stations near enough to expect that have gone quiet.
//
// Kept in memory and written to the data directory every ten minutes (and on
// the way down), as lib/history.js keeps the graphs: a restart does not
// forget who has been heard.
//
// The way a reading came is read off the frequency it was heard on and
// Flood-Net's register of repeaters (lib/stations.js): the register lists
// what each repeater and base sends and listens on, never a field station's
// own frequency. So "straight" or "through Mt Carrow" is worked out, and
// where two repeaters send on the same frequency it is marked as a guess.

const fs = require('node:fs');
const path = require('node:path');
const { km, NEAR_KM } = require('./stations');
const { SiftStore } = require('./sift');
const Sift = require('../web/sift');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KEEP_MS = 7 * DAY;
const SAVE_EVERY_MS = 10 * 60 * 1000;
const QUIET_MIN_MS = 2 * HOUR;       // never "quiet" sooner than this
const QUIET_TIMES = 3;               // …nor before three of its usual gaps
const FREQ_TOL_HZ = 3000;
const MINUTE = 60 * 1000;
// What else is counted a minute at a time, for a day: readings that came with
// no burst (a serial receiver's), and those heard on a second channel as well
// (ALERT, ALERT2); bursts that only repeated what was heard before, and how
// many readings those copies held; bursts whose ALERT2 packet was broken; and
// what Flood-Net did with what it was sent.
const TALLY = ['loose', 'twice', 'twice2', 'rep', 'rep2', 'rpn', 'rpn2', 'broken', 'stored', 'had', 'held', 'refused'];
const TALLY_KEEP_MS = 25 * HOUR;
const RECENT_MS = 31 * MINUTE;        // the minute counts behind the 30 min view of the kinds card

const hourOf = (t) => Math.floor(t / HOUR) * HOUR;
const minuteOf = (t) => Math.floor(t / MINUTE) * MINUTE;
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

// How a reading reached this Pi, from the frequency it was heard on.
// index: lib/stations.js's built index; si: the station's place in it (or -1).
// → { how: 'direct' | 'via' | 'maybe' | 'unknown', via: [names], guess }
function pathOf(index, si, freqMhz, near) {
  if (!index || !Array.isArray(index.freqs) || !Number.isFinite(freqMhz)) return { how: 'unknown', via: [] };
  const hz = Math.round(freqMhz * 1e6);
  let best = null;
  for (const f of index.freqs) if (Math.abs(f[0] - hz) <= FREQ_TOL_HZ && (!best || Math.abs(f[0] - hz) < Math.abs(best[0] - hz))) best = f;
  if (!best) return { how: 'unknown', via: [] };
  const [, tx, rx] = best;
  if (si >= 0 && tx.includes(si)) return { how: 'direct', via: [] };
  const st = index.stations || [];
  const dist = (i) => {
    const s = st[i];
    return near && s && s.lat != null && s.lon != null ? km(near.lat, near.lon, s.lat, s.lon) : 1e9;
  };
  const others = tx.filter(i => i !== si).sort((a, b) => dist(a) - dist(b));
  if (!others.length) return { how: 'direct', via: [] };
  const names = others.slice(0, 3).map(i => (st[i] && st[i].name) || String(i));
  // A repeater that listens and sends on the one frequency: the station could
  // be heard straight, or through it — no way to tell from the frequency alone.
  if (others.every(i => rx.includes(i))) return { how: 'maybe', via: names, guess: others.length > 1 };
  return { how: 'via', via: names, guess: others.length > 1 };
}

// A path as a few words: the key it is counted under.
function pathLabel(p) {
  if (p.how === 'direct') return 'direct';
  if (p.how === 'unknown') return 'unknown';
  if (p.how === 'alert2') return 'alert2:' + (p.ids || p.via).join('>');
  return p.how + ':' + p.via[0] + (p.guess ? '?' : '');
}

class Heard {
  constructor(agent, opts) {
    opts = opts || {};
    this.agent = agent;
    this.log = agent.log && agent.log.child ? agent.log.child('heard') : agent.log;
    this.file = path.join(agent.dataDir, 'heard.json');
    this.now = opts.now || (() => Date.now());
    this.map = new Map();     // key → station record (below)
    // For the kinds card: the last half hour a minute at a time, each minute's
    // readings counted by what they were ([t, Map(group|label → n)], and the
    // ALERT2 ones of each again under '2' + the same key). And what else the
    // last day held, a minute at a time (mins, [t, { key: n }]; TALLY below).
    this.recent = [];
    this.recentSince = this.now();
    this.mins = [];
    this.minsSince = this.now();
    this.kindsCache = null;
    this.sift = new SiftStore({ dataDir: agent.dataDir, now: this.now, log: this.log });   // for the filter buttons
    this.timers = [];
    this.onReading = (r) => this.add(r);
    this.onCopy = (c) => this.copy(c);
    this.onOutcome = (o) => this.outcome(o);
    this.onSent = (n) => this.sent(n);
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const since = this.now() - KEEP_MS;
      for (const rec of Array.isArray(j.stations) ? j.stations : []) {
        if (!rec || typeof rec.key !== 'string' || !(rec.last >= since)) continue;
        rec.hours = (rec.hours || []).filter(h => Array.isArray(h) && h[0] >= hourOf(since));
        this.map.set(rec.key, rec);
      }
      // So a restart does not empty the 30 min view while the bursts beside it stay.
      if (Array.isArray(j.recent) && Number.isFinite(j.recentSince)) {
        this.recent = j.recent.filter(r => Array.isArray(r) && r[0] >= this.now() - RECENT_MS && r[1]).map(([t, o]) => [t, new Map(Object.entries(o))]);
        this.recentSince = j.recentSince;
      }
      if (Array.isArray(j.mins) && Number.isFinite(j.minsSince)) {
        this.mins = j.mins.filter(m => Array.isArray(m) && m[0] >= this.now() - TALLY_KEEP_MS && m[1]);
        this.minsSince = j.minsSince;
      }
    } catch (_) {}
    this.sift.load();
    return this;
  }

  start() {
    this.agent.on('reading', this.onReading);
    this.agent.on('copy', this.onCopy);
    this.agent.on('burst-outcome', this.onOutcome);
    this.agent.on('sent', this.onSent);
    this.timers.push(setInterval(() => this.save(), SAVE_EVERY_MS));
    return this;
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.agent.off('reading', this.onReading);
    this.agent.off('copy', this.onCopy);
    this.agent.off('burst-outcome', this.onOutcome);
    this.agent.off('sent', this.onSent);
    this.save();
  }

  save() {
    this.trim();
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, savedAt: this.now(), stations: [...this.map.values()],
        recentSince: this.recentSince, recent: this.recent.map(([t, m]) => [t, Object.fromEntries(m)]), minsSince: this.minsSince, mins: this.mins }));
      fs.renameSync(tmp, this.file);
    } catch (e) { if (this.log) this.log.warn('could not save the stations heard: ' + e.message); }
    this.sift.save();
  }

  trim() {
    const since = this.now() - KEEP_MS;
    for (const [k, rec] of this.map) {
      if (!(rec.last >= since)) { this.map.delete(k); continue; }
      while (rec.hours.length && rec.hours[0][0] < hourOf(since)) rec.hours.shift();
    }
  }

  index() { return this.agent.stations && this.agent.stations.index ? this.agent.stations.index : null; }
  near() {
    const loc = this.agent.location ? this.agent.location() : null;
    return loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon) ? loc : null;
  }
  // A station's place in the index, by its id.
  placeOf(id) {
    const ix = this.index();
    if (!ix || id == null) return -1;
    if (!this.places || this.places.ix !== ix) {
      this.places = { ix, by: new Map() };
      (ix.stations || []).forEach((s, i) => this.places.by.set(s.id, i));
    }
    const i = this.places.by.get(id);
    return i == null ? -1 : i;
  }

  // How one reading reached this Pi: for ALERT2, the transmitters it came
  // through (the path it carries, or with none the one that sent it), by name
  // where one is on record; otherwise worked out from the frequency (pathOf).
  pathFor(r) {
    const ids = Array.isArray(r.path) && r.path.length ? r.path : r.a2 != null ? [r.a2] : null;
    if (ids) return this.named({ how: 'alert2', via: ids.map(String) });
    return pathOf(this.index(), this.placeOf(r.station ? r.station.id : null), Number(r.freq_mhz), this.near());
  }

  // An ALERT2 path of transmitter IDs → the same with their names, and the IDs beside.
  named(p) {
    const s = this.agent.stations;
    if (p.how !== 'alert2') return p;
    return Object.assign({}, p, { ids: p.via, via: p.via.map(id => (s && s.alert2Name ? s.alert2Name(id) : id)) });
  }

  static keyOf(r) { return r.station && r.station.id != null ? 'st:' + r.station.id : 'aid:' + r.alert_id; }

  // One reading, from the agent's 'reading' event.
  add(r) {
    if (!r || r.alert_id == null) return;
    const t = this.now(), key = Heard.keyOf(r);
    let rec = this.map.get(key);
    if (!rec) {
      rec = { key, id: r.station ? r.station.id : null, name: r.station ? r.station.name : null, km: null, aids: [], kinds: [],
        first: t, last: t, count: 0, copies: 0, lastEng: null, lastKind: null, lastSnr: null, shared: 0,
        receivers: {}, freqs: {}, paths: {}, hours: [] };
      this.map.set(key, rec);
    }
    if (r.station) { rec.name = r.station.name || rec.name; if (r.station.km != null) rec.km = r.station.km; }
    if (!rec.aids.includes(String(r.alert_id))) rec.aids.push(String(r.alert_id));
    if (r.kind && !rec.kinds.includes(r.kind)) rec.kinds.push(r.kind);
    // How many of each kind and protocol (0.37): a station carries a rain gauge, a battery and a level on different addresses.
    if (!rec.kindN) rec.kindN = {};
    if (!rec.protoN) rec.protoN = {};
    const ty = typeOf(r.kind);
    rec.kindN[ty] = (rec.kindN[ty] || 0) + 1;
    const pr = r.protocol === 'alert2' ? 'alert2' : 'alert';
    rec.protoN[pr] = (rec.protoN[pr] || 0) + 1;
    rec.last = t; rec.count++;
    rec.lastEng = r.eng != null ? String(r.eng) : null; rec.lastKind = r.kind || null;
    rec.lastSnr = r1(r.snr_db);
    rec.shared = r.shared || 0;
    rec.protocol = r.protocol || rec.protocol || null;
    if (r.receiver) rec.receivers[r.receiver] = (rec.receivers[r.receiver] || 0) + 1;
    const f = Number(r.freq_mhz);
    if (Number.isFinite(f)) rec.freqs[f.toFixed(4)] = (rec.freqs[f.toFixed(4)] || 0) + 1;
    const p = this.pathFor(r);
    const label = pathLabel(p);
    rec.paths[label] = (rec.paths[label] || 0) + 1;
    // The ALERT2 ones of each of those (0.45), so a bar of the kinds card can be split by protocol.
    if (pr === 'alert2') {
      const a2 = rec.a2N || (rec.a2N = { kinds: {}, freqs: {}, paths: {} });
      a2.kinds[ty] = (a2.kinds[ty] || 0) + 1;
      if (Number.isFinite(f)) a2.freqs[f.toFixed(4)] = (a2.freqs[f.toFixed(4)] || 0) + 1;
      a2.paths[label] = (a2.paths[label] || 0) + 1;
    }
    if (r.burstT == null) this.count('loose');
    if (r.again) this.count(pr === 'alert2' ? 'twice2' : 'twice');
    const own = this.ownerOf(rec.id), chan = this.channelOf(Number.isFinite(f) ? f : null);
    this.tally(t, own, pr, chan, label, ty);
    this.sift.add(t, { owner: own.owner, logo: own.logo, type: ty, proto: pr, listed: rec.id != null, plant: own.plant, again: r.again, chan, way: label });
    // This hour's count and signal, and how many of them were ALERT2 (0.45; an
    // hour begun by an older release has no such count, and is shared out).
    const h0 = hourOf(t);
    let h = rec.hours[rec.hours.length - 1];
    if (!h || h[0] !== h0) { h = [h0, 0, 0, 0, null, null, 0]; rec.hours.push(h); }
    h[1]++;
    if (h.length > 6 && pr === 'alert2') h[6]++;
    const snr = Number(r.snr_db);
    if (r.snr_db != null && Number.isFinite(snr)) {
      h[2] = r1(h[2] + snr); h[3]++;
      h[4] = h[4] == null ? snr : Math.min(h[4], snr);
      h[5] = h[5] == null ? snr : Math.max(h[5], snr);
    }
  }

  // A repeater's copy of a reading already heard: counted on its station.
  copy(c) {
    this.kindsVer = (this.kindsVer || 0) + 1;
    if (!c || c.alert_id == null) return;
    const cands = this.agent.stations ? this.agent.stations.lookup(c.alert_id, this.near()) : [];
    const key = cands[0] ? 'st:' + cands[0].id : 'aid:' + c.alert_id;
    const rec = this.map.get(key);
    if (rec) rec.copies++;
  }

  // Into this minute's tallies (TALLY).
  count(key, n) {
    if (!(n == null || n > 0)) return;
    this.kindsVer = (this.kindsVer || 0) + 1;
    const m0 = minuteOf(this.now());
    let last = this.mins[this.mins.length - 1];
    if (!last || last[0] !== m0) { last = [m0, {}]; this.mins.push(last); }
    while (this.mins.length && this.mins[0][0] < m0 - TALLY_KEEP_MS) this.mins.shift();
    last[1][key] = (last[1][key] || 0) + (n == null ? 1 : n);
  }

  // What a burst came to: whether all it brought was heard before, and
  // whether an ALERT2 packet in it was too broken to read.
  outcome(o) {
    const r = o && o.read;
    if (!r) return;
    const again = (r.copies || 0) + (r.a2repeats || 0);
    this.count('rpn', r.copies || 0); this.count('rpn2', r.a2repeats || 0);
    if (again && !r.readings) this.count(r.copies ? 'rep' : 'rep2');
    if (r.broken && !r.decoded) this.count('broken');
  }

  // What became of a batch sent to Flood-Net.
  sent(n) { for (const k of ['stored', 'had', 'held', 'refused']) this.count(k, (n && n[k]) || 0); }

  // The tallies from t0 up to t1 → { key: n } for every TALLY key, and since
  // when they were kept where that is later than t0 (an older release kept none).
  tallies(t0, t1) {
    const out = Object.fromEntries(TALLY.map(k => [k, 0]));
    for (const [m0, o] of this.mins) if (m0 + MINUTE > t0 && m0 <= t1) for (const k of TALLY) out[k] += o[k] || 0;
    out.since = this.minsSince > t0 + MINUTE ? this.minsSince : null;
    return out;
  }

  // The owner, and the file of their logo, for a station in the register; and
  // whether it is pumping plant (lib/stations.js isPlant).
  ownerOf(id) {
    const i = this.placeOf(id), st = i < 0 ? null : this.index().stations[i], o = {};
    if (st && st.owner) { o.owner = st.owner; if (st.logo) o.logo = st.logo; }
    if (st && st.plant) o.plant = 1;
    return o;
  }

  // One reading into this minute's counts by kind (the kinds card's 30 min view).
  tally(t, o, pr, chan, pathLbl, ty) {
    this.kindsVer = (this.kindsVer || 0) + 1;
    const m0 = minuteOf(t);
    let last = this.recent[this.recent.length - 1];
    if (!last || last[0] !== m0) { last = [m0, new Map()]; this.recent.push(last); }
    while (this.recent.length && this.recent[0][0] < m0 - RECENT_MS) this.recent.shift();
    const a2 = pr === 'alert2', count = (k) => last[1].set(k, (last[1].get(k) || 0) + 1);
    for (const k of ['o|' + (o.owner || '') + '|' + (o.logo || ''), 'p|' + pr, 't|' + ty, 'f|' + chan, 'w|' + pathLbl]) { count(k); if (a2) count('2' + k); }
  }

  // A frequency as the channel this Pi listens on that it falls on, in MHz to four places.
  channelOf(mhz) {
    if (mhz == null || !Number.isFinite(Number(mhz))) return '';
    const hz = Math.round(Number(mhz) * 1e6);
    let best = null;
    for (const l of this.listeningCached()) if (Math.abs(l - hz) <= FREQ_TOL_HZ && (best == null || Math.abs(l - hz) < Math.abs(best - hz))) best = l;
    return ((best != null ? best : hz) / 1e6).toFixed(4);
  }
  listeningCached() {
    const t = this.now();
    if (!this.lc || t - this.lc.t > 60 * 1000) this.lc = { t, hz: this.listening() };
    return this.lc.hz;
  }

  // Heard between t0 and t1, the readings counted by owner, protocol, type,
  // frequency and the way they came, for the kinds card; and the bursts that
  // were repeats or decoded nothing. From the minute counts when the stretch is
  // within the last half hour, otherwise from each station's hours (a whole
  // hour at a time, and its frequencies and paths shared out as its week's
  // were). Everything in the answer covers the one stretch, start to end: whole
  // hours for the second, and never from before the counting began. Every group adds up to the same number of readings, and each count
  // carries how many of them were ALERT2 (n2), which add up the same way.
  // With a filter (web/sift.js): kindsSifted below.
  kinds(t0, t1, f) {
    const now = this.now();
    t1 = Number.isFinite(Number(t1)) && Number(t1) > 0 ? Math.min(Number(t1), now) : now;
    t0 = Number.isFinite(Number(t0)) && Number(t0) > 0 ? Math.max(Number(t0), now - DAY) : now - 30 * MINUTE;
    // Kept for 15 s, or until a reading or a copy is counted (0.38: the page
    // asks again after each reading to light the bars that went up).
    const cacheKey = Math.round(t0 / 15000) + ':' + Math.round(t1 / 15000) + ':' + (this.kindsVer || 0);
    if (this.kindsCache && this.kindsCache.key === cacheKey && now - this.kindsCache.at < 15000) return f ? this.kindsSifted(this.kindsCache.out, f) : this.kindsCache.out;
    const by = new Map(), add = (k, n) => { if (n > 0) by.set(k, (by.get(k) || 0) + n); };
    const minutes = t0 >= now - RECENT_MS;
    // The whole hour nearest the stretch's start, so bursts and readings start together.
    if (!minutes) t0 = t1 >= now - MINUTE ? Math.round(t0 / HOUR) * HOUR : hourOf(t0);
    const start = minutes && this.recentSince > t0 + MINUTE ? minuteOf(this.recentSince) : t0;
    const end = minutes ? t1 : Math.min(now, hourOf(t1) + HOUR - 1);
    let readings = 0, guessed = 0;
    if (minutes) {
      for (const [m0, mp] of this.recent) {
        if (m0 + MINUTE <= t0 || m0 > t1) continue;
        for (const [k, n] of mp) add(k, n);
      }
      for (const [k, n] of by) if (k.startsWith('p|')) readings += n;
    } else {
      ({ readings, guessed } = this.fromHours(by, t0, t1, null));
    }
    // Repeats from the copies counted a minute at a time; bursts that decoded
    // nothing, and every burst, from the receivers' history (lib/history.js).
    let failed = 0, bursts = 0;
    const more = this.tallies(start, end);
    const hist = this.agent.history && this.agent.history.rx;
    if (hist) for (const r of hist.values()) for (const row of r.rows) if (row[0] + MINUTE > start && row[0] <= end) { bursts += row[1] || 0; failed += row[6] || 0; }
    const out = { now, t0, t1, start, end, from: minutes ? 'minutes' : 'hours', since: start > t0 ? start : null,
      readings, bursts, ...this.grouped(by),
      copies: more.rep + more.rep2, copies2: more.rep2, failed, more, guessed };   // guessed: readings whose split by protocol is from hours that did not count it
    this.kindsCache = { key: cacheKey, at: now, out };
    return f ? this.kindsSifted(out, f) : out;
  }

  // The same stretch with only the readings a filter lets through (web/sift.js),
  // and the whole of it beside them as `all`. Counted from the day's minutes
  // (lib/sift.js) where they go back that far. Where they do not, a longer
  // stretch is counted from the stations' hours instead: right for an owner, a
  // pump or a station not listed, and the types of one station shared out as
  // its week's were (`est`); which readings came twice, an hour does not say.
  kindsSifted(all, f) {
    const by = new Map(), minutes = all.from === 'minutes', est = !minutes && !this.sift.covers(all.t0);
    let readings = 0, guessed = 0;
    if (est) ({ readings, guessed } = this.fromHours(by, all.t0, all.t1, f));
    else readings = this.fromSift(by, f, all.t0, all.t1, !minutes);
    const since = minutes && this.sift.since > all.start + MINUTE ? this.sift.since : null;
    return Object.assign({}, all, { readings, guessed, ...this.grouped(by), copies: 0, copies2: 0, failed: 0, filtered: f, est, siftSince: since, all });
  }

  // The day's minutes (or whole hours) through a filter, counted into `by`; how many readings.
  fromSift(by, f, t0, t1, whole) {
    let readings = 0;
    const add = (k, n, a2) => { by.set(k, (by.get(k) || 0) + n); if (a2) by.set('2' + k, (by.get('2' + k) || 0) + n); };
    for (const [[owner, logo, type, proto, , chan, way], n] of this.sift.count(f, t0, t1, whole)) {
      const a2 = proto === 'alert2';
      readings += n;
      for (const k of ['o|' + owner + '|' + logo, 't|' + type, 'f|' + chan, 'w|' + way]) add(k, n, a2);
      add('p|' + proto, n);
    }
    return readings;
  }

  // What was counted under 'group|label' (and '2group|label' for the ALERT2 of it), as the card's groups.
  grouped(by) {
    const group = (g) => [...by].filter(([k]) => k.startsWith(g + '|')).map(([k, n]) => [k.slice(2), n, by.get('2' + k) || 0]).sort((a, b) => b[1] - a[1]);
    return {
      owners: group('o').map(([k, n, n2]) => { const [owner, logo] = k.split('|'); return { label: owner || null, logo: logo || null, n, n2 }; }),
      protocols: group('p').map(([k, n]) => ({ label: k, n })), types: group('t').map(([k, n, n2]) => ({ label: k, n, n2 })),
      freqs: group('f').map(([k, n, n2]) => ({ label: k || null, n, n2 })).sort((a, b) => String(a.label).localeCompare(String(b.label))),
      paths: group('w').map(([k, n, n2]) => Object.assign(this.named(parseLabel(k)), { n, n2 })),
    };
  }

  // The readings in every station's whole hours from t0 to t1, counted into `by`,
  // with a filter or none.
  fromHours(by, t0, t1, f) {
    const add = (k, n) => { if (n > 0) by.set(k, (by.get(k) || 0) + n); };
    let readings = 0, guessed = 0;
    for (const rec of this.map.values()) {
      const o = this.ownerOf(rec.id), sent = { key: Sift.keyOf(o.logo, o.owner), listed: rec.id != null, plant: !!o.plant, again: false };
      if (f && !Sift.pass(f, Object.assign({ type: 'WL', proto: 'alert' }, sent)) && !Sift.pass(f, Object.assign({ type: 'RN', proto: 'alert2' }, sent))
        && !Sift.TYPES.some(type => Sift.PROTOS.some(proto => Sift.pass(f, Object.assign({ type, proto }, sent))))) continue;
      // n1 legacy and n2 ALERT2: as each hour counted them, and for an hour
      // from before they were, shared out as the station's week's were.
      let n = 0, n2 = 0, old = 0;
      for (const h of rec.hours) if (h[0] + HOUR > t0 && h[0] <= t1) { n += h[1]; if (h.length > 6) n2 += h[6]; else old += h[1]; }
      if (!n) continue;
      const pw = rec.protoN ? Object.entries(rec.protoN) : [[rec.protocol === 'alert2' ? 'alert2' : 'alert', 1]];
      if (old) {
        for (const [k, v] of share(old, pw)) if (k === 'alert2') n2 += v;
        if (pw.length > 1) guessed += old;
      }
      const a2N = rec.a2N || {}, kindN = rec.kindN || { [typeOf(rec.lastKind)]: 1 };
      // The types first: with a filter, those it lets through say how many are left to share out.
      const types = (c, a2) => share(c, weights(kindN, a2N.kinds, a2)).filter(([type]) => !f || Sift.pass(f, Object.assign({ type, proto: a2 ? 'alert2' : 'alert' }, sent)));
      const t1s = types(n - n2, false), t2s = types(n2, true), sum = (l) => l.reduce((a, x) => a + x[1], 0);
      const n1 = sum(t1s); n2 = sum(t2s);
      readings += n1 + n2;
      const put = (k, v, a2) => { add(k, v); if (a2) add('2' + k, v); };
      put('o|' + (o.owner || '') + '|' + (o.logo || ''), n1); put('o|' + (o.owner || '') + '|' + (o.logo || ''), n2, true);
      add('p|alert', n1); add('p|alert2', n2);
      for (const [k, v] of t1s) put('t|' + k, v);
      for (const [k, v] of t2s) put('t|' + k, v, true);
      const parts = (g, all, a2, name) => {
        for (const [k, v] of share(n1, weights(all, a2, false))) put(g + '|' + name(k), v);
        for (const [k, v] of share(n2, weights(all, a2, true))) put(g + '|' + name(k), v, true);
      };
      parts('f', rec.freqs, a2N.freqs, k => this.channelOf(Number(k)));
      parts('w', rec.paths, a2N.paths, k => k);
    }
    return { readings, guessed };
  }

  // The owners heard in the last day, the most readings first, for the filter
  // buttons: one for each logo, and one for each owner there is no logo for.
  // → [{ key, logo, names: [owner], n }], key '' for no owner on record
  owners() {
    const by = new Map(), from = hourOf(this.now() - DAY);
    for (const rec of this.map.values()) {
      const n = rec.hours.reduce((a, h) => a + (h[0] >= from ? h[1] : 0), 0);
      if (!n) continue;
      const o = this.ownerOf(rec.id), key = Sift.keyOf(o.logo, o.owner);
      let b = by.get(key);
      if (!b) by.set(key, b = { key, logo: o.logo || null, names: new Map(), n: 0 });
      b.n += n;
      if (o.owner) b.names.set(o.owner, (b.names.get(o.owner) || 0) + n);
    }
    return [...by.values()].sort((a, b) => b.n - a.n).map(b => Object.assign(b, { names: [...b.names].sort((x, y) => y[1] - x[1]).map(x => x[0]) }));
  }

  // Whether a station has gone quiet: silent for three of its usual gaps, and two hours at least.
  static quiet(rec, now) {
    const span = rec.last - rec.first, gap = rec.count > 1 ? span / (rec.count - 1) : null;
    const quietMs = Math.max(QUIET_MIN_MS, gap != null ? gap * QUIET_TIMES : DAY);
    return now - rec.last > quietMs ? { quiet: true, gapMs: gap } : { quiet: false, gapMs: gap };
  }

  // The board: every station heard in the last week, the most recent first.
  // → { now, stations: [{ key, name, aids, kind, km, last, day (count in 24 h), week,
  //      lastEng, lastSnr, spark: [[hourT, n, meanSnr]] (24), quiet, gapMs, paths, copies, shared }],
  //    expected: [{ name, km, last|null, why }], note }
  list() {
    this.trim();
    const now = this.now(), dayAgo = now - DAY, h24 = hourOf(now) - 23 * HOUR;
    const out = [];
    for (const rec of this.map.values()) {
      const byH = new Map(rec.hours.map(h => [h[0], h]));
      const spark = [];
      for (let t = h24; t <= hourOf(now); t += HOUR) {
        const h = byH.get(t);
        spark.push([t, h ? h[1] : 0, h && h[3] ? r1(h[2] / h[3]) : null]);
      }
      const day = rec.hours.filter(h => h[0] >= hourOf(dayAgo)).reduce((a, h) => a + h[1], 0);
      const week = rec.hours.reduce((a, h) => a + h[1], 0);
      const q = Heard.quiet(rec, now);
      const paths = Object.entries(rec.paths).sort((a, b) => b[1] - a[1]).map(([label, n]) => Object.assign(this.named(parseLabel(label)), { n }));
      out.push({ key: rec.key, id: rec.id, name: rec.name, aids: rec.aids.slice(0, 6), kind: rec.lastKind || rec.kinds[0] || null, km: rec.km,
        protocol: rec.protocol || null, first: rec.first, last: rec.last, day, week, lastEng: rec.lastEng, lastSnr: rec.lastSnr, spark,
        quiet: q.quiet, gapMs: q.gapMs != null ? Math.round(q.gapMs) : null, paths: paths.slice(0, 4), copies: rec.copies, shared: rec.shared,
        receivers: Object.keys(rec.receivers), ...this.ownerOf(rec.id) });
    }
    out.sort((a, b) => b.last - a.last);
    return { now, stations: out, expected: this.expected(now), near: !!this.near() };
  }

  // Stations to expect that are not being heard: those heard this week and
  // silent for a day, then the repeaters within NEAR_KM sending on a frequency
  // this Pi listens to that it has never heard.
  expected(now) {
    now = now || this.now();
    const out = [];
    for (const rec of this.map.values()) {
      if (now - rec.last >= DAY) out.push({ key: rec.key, name: rec.name || ('address ' + rec.aids[0]), km: rec.km, last: rec.last, why: 'silent' });
    }
    const ix = this.index(), here = this.near(), listening = this.listening();
    if (ix && here && listening.length) {
      const heardIds = new Set([...this.map.values()].map(r => r.id).filter(x => x != null));
      const seen = new Set();
      for (const [hz, tx] of ix.freqs || []) {
        if (!listening.some(l => Math.abs(l - hz) <= FREQ_TOL_HZ)) continue;
        for (const i of tx) {
          const s = ix.stations[i];
          if (!s || seen.has(i) || heardIds.has(s.id) || s.lat == null || s.lon == null) continue;
          const d = km(here.lat, here.lon, s.lat, s.lon);
          if (d > NEAR_KM) continue;
          seen.add(i);
          out.push({ key: 'st:' + s.id, name: s.name || String(s.id), km: Math.round(d * 10) / 10, last: null, why: 'never', mhz: hz / 1e6 });
        }
      }
    }
    return out.sort((a, b) => (a.why === b.why ? 0 : a.why === 'silent' ? -1 : 1) || (a.km ?? 1e9) - (b.km ?? 1e9)).slice(0, 40);
  }

  // The frequencies this Pi's receivers listen on, in Hz.
  listening() {
    const out = [];
    const d = this.agent.devices;
    if (!d || typeof d.status !== 'function') return out;
    let st = null;
    try { st = d.status(); } catch (_) { return out; }
    for (const s of (st && st.sdrs) || []) for (const ch of s.channels || []) if (Number.isFinite(ch.freqHz)) out.push(ch.freqHz);
    for (const p of (st && st.ports) || []) if (Number.isFinite(Number(p.freq_mhz))) out.push(Math.round(Number(p.freq_mhz) * 1e6));
    return out;
  }

  // One station's week, an hour at a time: [[hourT, n, meanSnr, minSnr, maxSnr]].
  station(key) {
    const rec = this.map.get(String(key || ''));
    if (!rec) return null;
    return { key: rec.key, name: rec.name, aids: rec.aids, km: rec.km, hours: rec.hours.map(h => [h[0], h[1], h[3] ? r1(h[2] / h[3]) : null, h[4], h[5]]) };
  }
}

function parseLabel(label) {
  if (label === 'direct' || label === 'unknown') return { how: label, via: [] };
  const i = label.indexOf(':'), how = label.slice(0, i), rest = label.slice(i + 1);
  if (how === 'alert2') return { how, via: rest.split('>') };
  const guess = rest.endsWith('?');
  return { how, via: [guess ? rest.slice(0, -1) : rest], guess };
}

// What an address measures, short: WL, RN, BT, or ? when the register does not say.
function typeOf(kind) {
  const k = String(kind || '').toLowerCase();
  if (/batt|volt/.test(k)) return 'BT';
  if (/rain/.test(k)) return 'RN';
  if (/lvl|level|stage|height|river/.test(k)) return 'WL';
  return '?';
}

// What one protocol's readings of a station are shared out by: its own counts
// since they were kept (a2, for ALERT2; the rest of all, for legacy). A path
// that names itself ALERT2 is only ever ALERT2's. With nothing of its own, all.
function weights(all, a2, wantA2) {
  const es = Object.entries(all || {}), own = a2 && Object.keys(a2).length > 0;
  const named = (k) => k.startsWith('alert2:');
  let w = wantA2 ? (own ? Object.entries(a2) : es.filter(([k]) => named(k)))
    : es.filter(([k]) => !named(k)).map(([k, c]) => [k, c - ((own && a2[k]) || 0)]);
  w = w.filter(([, c]) => c > 0);
  return w.length ? w : es;
}

// n shared out across [key, weight] in proportion, in whole numbers that add up to n.
function share(n, parts) {
  const tot = parts.reduce((a, p) => a + p[1], 0);
  if (!tot) return [];
  const out = parts.map(([k, w]) => [k, Math.floor(n * w / tot), (n * w / tot) % 1]);
  let left = n - out.reduce((a, p) => a + p[1], 0);
  out.slice().sort((a, b) => b[2] - a[2]).forEach(p => { if (left > 0) { p[1]++; left--; } });
  return out.filter(p => p[1] > 0).map(p => [p[0], p[1]]);
}

module.exports = { Heard, pathOf, pathLabel, parseLabel, typeOf, share, KEEP_MS };
