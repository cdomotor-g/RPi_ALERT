'use strict';
// MegaNet's station register, reduced to what a receiver needs: which station
// an ALERT address belongs to, what that address reports, and where it is.
//
// Read from MegaNet's own database, by the public key every station already
// has, and kept on disk so a base station with no internet still names what it
// hears. About once an hour it asks only when the register last changed
// (stations_doc_cache.built_at, a few bytes: the database rebuilds that row with
// every edit to a station); the register itself (rpc/stations_doc, some 5 MB
// before compression) comes down when that has moved, and once a day anyway.
// The times are spread at random, so stations do not all call together, and a
// failed try is made again sooner.
//
// The website's stations.json (meganet.stationsUrls) is a copy put there by
// hand, days or weeks behind: it stands in only while the database cannot be
// reached and no register from it is held, never in place of a newer one.
//
// Purely for display and for "where is this receiver": MegaNet resolves
// addresses itself when readings arrive, so nothing here changes what is stored.
//
// ALERT addresses are unique only within a region — hundreds are carried by
// more than one station — so a lookup returns every candidate, nearest first
// when the receiver's location is known.
//
// And the frequencies the stations use — each repeater's own RX/TX pair, and
// every other pair a station lists (its `frequencies`, MegaNet 0033) — for the
// settings page to offer a stick's channels from: which stations transmit on
// each and which listen on it (a field station transmits on its repeater's
// RX), what it is for, and how near.
//
// And the ALERT2 transmitters by name. An ALERT2 packet carries the ID of the
// transmitter that sent it (and of each that relayed it), which is not an ALERT
// address and never says whose the readings inside are: a transmitter relays
// other stations' too. Named from the station that has the ID in the register
// (`alert2_station_id`), or else from Flood-Net's ALERT2 time slot sheet
// (tdma_slot, which anyone may read), which names transmitters no station card
// has yet.

const fs = require('node:fs');
const path = require('node:path');
const owners = require('./owners');

const MIN = 60 * 1000;
const REFRESH_MS = 24 * 60 * MIN;       // the whole register, changed or not
const CHECK_MS = 60 * MIN;              // "has it changed?"
const RETRY_MS = 5 * MIN;               // after a failure, doubling up to CHECK_MS
const COPY_OVER_MS = 30 * 24 * 60 * MIN; // the database unreachable this long: the website's copy may be the newer
const NEAR_KM = 150;         // "near" a receiver, for the frequencies it is offered: a long VHF path

function kindOf(type) {
  const t = String(type || '').toLowerCase();
  if (/batt|volt/.test(t)) return 'BATT';
  if (/rain/.test(t)) return 'RAIN';
  if (/level|stage|height|river/.test(t)) return 'LVL';
  if (/repeat/.test(t)) return 'REP';
  return 'SNSR';
}

function km(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// The index's shape: an older one is fetched again at once.
const INDEX_V = 5;

// Where Flood-Net keeps the SLS extract beside a stations.json URL.
function slsUrlFor(url) {
  return /stations\.json(\?.*)?$/.test(url) ? url.replace(/stations\.json(\?.*)?$/, 'data/sls-locations.json') : null;
}

// Pumping plant, not a flood gauge: a wet well or a pump set that reports over
// the same radios, its level going up and down each time it pumps out. Known by
// a pumped volume, or by its name, and only where the Bureau has given it no
// number: a gauge at a pump station or a treatment works has one.
function isPlant(st) {
  if (String(st.station_number || '').trim()) return false;
  return /^(pump|pumped|pit|unknown)\b/i.test(String(st.name || '').trim()) || (st.sensors || []).some(s => /pumped/i.test(String(s.type || '')));
}

// stations.json → { v, byAid: { aid: [[stationIndex, kind], …] }, stations: [{ id, name, number, lat, lon, owner?, logo?, plant? }],
//   freqs: [[hz, [tx stationIndex…], [rx stationIndex…], [label…]]], a2: { alert2Id: stationIndex } }
// `sls` is { bureauKey: owner } from the SLS (owners.slsOwners): who owns a
// station, as Flood-Net's station card says it, and the file of that owner's
// logo when Flood-Net has one.
function buildIndex(doc, sls) {
  const list = Array.isArray(doc && doc.stations) ? doc.stations : [];
  const stations = [];
  const byAid = {};
  const a2 = {};
  const freqs = new Map();
  const use = (mhz, side, idx, label) => {
    const hz = Math.round(Number(mhz) * 1e6);
    if (!(hz >= 24e6 && hz <= 1766e6)) return;
    const f = freqs.get(hz) || freqs.set(hz, { tx: new Set(), rx: new Set(), labels: new Set() }).get(hz);
    f[side].add(idx);
    if (label) f.labels.add(String(label).slice(0, 60));
  };
  list.forEach(st => {
    const kinds = new Map();
    for (const s of st.sensors || []) if (Number.isInteger(s.alert_id) && s.alert_id > 0) {
      const k = kindOf(s.type);
      if (!kinds.has(s.alert_id) || kinds.get(s.alert_id) === 'SNSR') kinds.set(s.alert_id, k);
    }
    const ids = st.alert_ids || {};
    for (const [key, k] of [['rainfall', 'RAIN'], ['water_level', 'LVL'], ['battery', 'BATT']]) {
      if (Number.isInteger(ids[key]) && !kinds.has(ids[key])) kinds.set(ids[key], k);
    }
    const idx = stations.length;
    const row = { id: st.id, name: st.name || st.id, number: st.station_number || '', lat: st.lat ?? null, lon: st.lon ?? null };
    const own = owners.ownerOf(st, sls || null);
    if (own) { row.owner = own.owner; if (own.logo) row.logo = own.logo; }
    if (isPlant(st)) row.plant = 1;
    stations.push(row);
    if (Number.isInteger(st.alert2_station_id) && st.alert2_station_id > 0 && a2[st.alert2_station_id] == null) a2[st.alert2_station_id] = idx;
    for (const [aid, k] of kinds) (byAid[aid] = byAid[aid] || []).push([idx, k]);
    const pairs = (st.repeater ? [st.repeater] : []).concat(Array.isArray(st.frequencies) ? st.frequencies : []);
    for (const p of pairs) {
      if (!p || typeof p !== 'object') continue;
      // A pair's label says what it is for when something is sent on it; on a
      // pair only listened to it is a note about the listening.
      if (p.tx_mhz != null) use(p.tx_mhz, 'tx', idx, p.label);
      if (p.rx_mhz != null) use(p.rx_mhz, 'rx', idx, p.tx_mhz != null ? p.label : null);
    }
  });
  const fl = [...freqs].sort((a, b) => a[0] - b[0]).map(([hz, f]) => [hz, [...f.tx], [...f.rx], [...f.labels]]);
  return { v: INDEX_V, byAid, stations, freqs: fl, a2, builtAt: new Date().toISOString(), count: stations.length };
}

// The slot sheet's rows → { alert2Id: [name, stationId | null] }: a transmitter
// has a row for each of its slots, and is named by the first that has a name.
function slotNames(rows) {
  const out = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const id = r && Number(r.alert2_id), name = r && typeof r.site === 'string' ? r.site.trim().slice(0, 60) : '';
    if (!Number.isInteger(id) || id <= 0 || !name || (out[id] && (out[id][1] || !r.station_id))) continue;
    out[id] = [name, r.station_id != null ? String(r.station_id) : null];
  }
  return out;
}

class Stations {
  constructor(opts) {
    this.file = path.join(opts.dataDir, 'stations-index.json');
    this.slsFile = path.join(opts.dataDir, 'sls-owners.json');
    this.log = opts.log;
    this.a2File = path.join(opts.dataDir, 'alert2-names.json');
    this.getUrls = opts.getUrls;
    this.getMeganet = opts.getMeganet || (() => null);   // where the slot sheet is asked for: { endpoints, apikey, schema }
    this.slots = {};
    this.index = null;
    this.fetchedAt = 0;
    this.error = '';
    this.timer = null;
    this.checkedAt = 0;    // when the database last answered, changed or not
    this.last = null;      // the last look: { at, what: 'check' | 'download' | 'copy', ok, error }
    this.busy = false;     // the register is coming down now
    this.nextAt = 0;
    this.fails = 0;
    this.warnedAt = 0;
    this.running = null;
    this.random = opts.random || Math.random;
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // An index from before it held the frequencies is used, and fetched again at once.
      if (j && j.byAid && Array.isArray(j.stations)) { this.index = j; this.fetchedAt = j.v === INDEX_V ? Date.parse(j.builtAt) || 0 : 0; }
    } catch (_) {}
    this.loadSlots();
    return this;
  }

  loadSlots() {
    try { this.slots = JSON.parse(fs.readFileSync(this.a2File, 'utf8')).names || {}; } catch (_) {}
  }

  start() {
    this.later(this.index && this.fetchedAt ? (20 + 100 * this.random()) * 1000 : 5000);
    return this;
  }
  stop() { this.stopped = true; clearTimeout(this.timer); }

  later(ms) {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.nextAt = Date.now() + ms;
    this.timer = setTimeout(() => this.refresh(), ms);
    this.timer.unref?.();
  }

  // One look: at the database, else at the website's copy where that is allowed.
  // `whole`: asked for by hand, so the register comes down whether or not it changed.
  refresh(whole) {
    if (!this.running) this.running = this.look(whole === true).finally(() => { this.running = null; });
    return this.running;
  }

  async look(whole) {
    const urls = this.getUrls() || [];
    if (!urls.length) return this.later(CHECK_MS);       // no addresses at all: the register is not fetched
    const live = await this.fromDatabase(urls, whole);
    if (live) this.fails = 0; else this.fails++;
    const old = Date.now() - this.fetchedAt;
    if (!live && (whole || old >= REFRESH_MS) && !(this.index && this.index.live && old < COPY_OVER_MS)) await this.fromCopy(urls);
    if (this.error && Date.now() - this.fetchedAt > REFRESH_MS && Date.now() - this.warnedAt > REFRESH_MS) {
      this.warnedAt = Date.now();
      this.log.warn('could not refresh the station register (' + this.error + ')');
    }
    this.later(this.nextMs(live));
  }

  // When to look next: about an hour, give or take a sixth, or sooner after a failure.
  nextMs(ok) {
    const most = this.index ? CHECK_MS : 2 * RETRY_MS;
    return Math.round((ok ? CHECK_MS : Math.min(most, RETRY_MS * 2 ** Math.min(6, this.fails - 1))) * (5 / 6 + this.random() / 3));
  }

  async getJson(url, headers, ms) {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: Object.assign({ Accept: 'application/json' }, headers) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  keep(idx, from) {
    if (!idx.count) throw new Error('no stations in it');
    this.index = idx; this.fetchedAt = Date.now(); this.error = '';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(idx));
    fs.renameSync(this.file + '.tmp', this.file);
    this.log.info('station register: ' + idx.count + ' stations from ' + from);
  }

  // The database's own register → true when it answered: the same as held, or taken.
  async fromDatabase(urls, whole) {
    const m = this.getMeganet();
    if (!m || !m.apikey) return false;
    const headers = { apikey: m.apikey, 'Accept-Profile': m.schema || 'meganet' };
    let what = 'check';
    for (const e of m.endpoints || []) {
      const ep = String(e).replace(/\/+$/, '');
      try {
        what = 'check';
        // Asked for first: an edit landing between the two reads is then fetched again, never missed.
        const row = (await this.getJson(ep + '/stations_doc_cache?select=built_at&limit=1', headers, 30000))[0];
        const live = row && typeof row.built_at === 'string' ? row.built_at : '';
        if (!live) throw new Error('it does not say when the register changed');
        await this.fetchSlots();
        if (whole || !(this.index && this.index.live === live && Date.now() - this.fetchedAt < REFRESH_MS)) {
          what = 'download'; this.busy = true;
          const idx = buildIndex(await this.getJson(ep + '/rpc/stations_doc', headers, 180000), await this.slsOwners(urls));
          idx.live = live;
          this.keep(idx, 'the database, changed ' + live);
        }
        this.checkedAt = Date.now(); this.error = '';
        this.last = { at: this.checkedAt, what, ok: true };
        return true;
      } catch (err) { this.error = ep + ': ' + err.message; } finally { this.busy = false; }
    }
    this.last = { at: Date.now(), what, ok: false, error: this.error };
    return false;
  }

  // The website's copy, for a station that has nothing newer.
  async fromCopy(urls) {
    for (const url of urls) {
      try {
        const idx = buildIndex(await this.getJson(url, null, 60000), await this.slsOwners(urls));
        await this.fetchSlots();
        this.keep(idx, url);
        this.last = { at: Date.now(), what: 'copy', ok: true };
        return;
      } catch (e) { this.error = url + ': ' + e.message; }
    }
  }

  // The ALERT2 time slot sheet, read at every look; a failed one keeps the last good one.
  async fetchSlots() {
    const m = this.getMeganet();
    if (!m || !m.apikey) return;
    for (const ep of m.endpoints || []) {
      try {
        const res = await fetch(String(ep).replace(/\/+$/, '') + '/tdma_slot?select=alert2_id,site,station_id&order=alert2_id,slot_s&limit=5000',
          { signal: AbortSignal.timeout(30000), headers: { apikey: m.apikey, 'Accept-Profile': m.schema || 'meganet', Accept: 'application/json' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const names = slotNames(await res.json());
        if (!Object.keys(names).length || JSON.stringify(names) === JSON.stringify(this.slots)) return;
        this.slots = names;
        fs.mkdirSync(path.dirname(this.a2File), { recursive: true });
        fs.writeFileSync(this.a2File + '.tmp', JSON.stringify({ fetchedAt: new Date().toISOString(), names }));
        fs.renameSync(this.a2File + '.tmp', this.a2File);
        return;
      } catch (e) { this.log.debug?.('could not fetch the ALERT2 slot sheet (' + ep + ': ' + e.message + ')'); }
    }
  }

  // An ALERT2 transmitter by its ID → { id, name, station (its id in the
  // register) | null }, or null when nothing on record names it.
  alert2(id) {
    const st = this.index && this.index.a2 && this.index.stations[this.index.a2[id]];
    if (st) return { id: Number(id), name: st.name, station: st.id };
    const s = this.slots[id];
    if (!s) return null;
    const own = s[1] != null ? this.byId(s[1]) : null;
    return { id: Number(id), name: own ? own.name : s[0], station: own ? own.id : null };
  }
  // …as a few words: its name, or its number when it has none on record.
  alert2Name(id) { const t = this.alert2(id); return t ? t.name : 'ID ' + id; }

  // Who owns which station, from the SLS beside the website's stations.json:
  // fetched once a day with the register, kept on disk so a failed fetch keeps
  // the last good answer, {} with neither.
  async slsOwners(urls) {
    let held = null;
    try { held = JSON.parse(fs.readFileSync(this.slsFile, 'utf8')); } catch (_) {}
    const from = urls.map(slsUrlFor).filter(Boolean);
    if (held && held.owners && from.includes(held.url) && Date.now() - Date.parse(held.fetchedAt) < REFRESH_MS / 2) return held.owners;
    let why = '';
    for (const u of from) {
      try {
        const map = owners.slsOwners(await this.getJson(u, null, 60000));
        if (!Object.keys(map).length) throw new Error('no owners in it');
        fs.mkdirSync(path.dirname(this.slsFile), { recursive: true });
        fs.writeFileSync(this.slsFile + '.tmp', JSON.stringify({ fetchedAt: new Date().toISOString(), url: u, owners: map }));
        fs.renameSync(this.slsFile + '.tmp', this.slsFile);
        return map;
      } catch (e) { why = u + ': ' + e.message; }
    }
    if (why) this.log.warn('could not fetch who owns the stations (' + why + '); using the last copy');
    return (held && held.owners) || {};
  }

  // Every station carrying this address, nearest first when `near` is given.
  lookup(aid, near) {
    if (!this.index) return [];
    const rows = (this.index.byAid[aid] || []).map(([i, kind]) => Object.assign({ kind }, this.index.stations[i]));
    if (near && Number.isFinite(near.lat) && Number.isFinite(near.lon)) {
      rows.forEach(r => { r.km = r.lat != null ? Math.round(km(near.lat, near.lon, r.lat, r.lon) * 10) / 10 : null; });
      rows.sort((a, b) => (a.km ?? 1e9) - (b.km ?? 1e9));
    }
    return rows;
  }

  // For the location picker: by id, number, or name.
  search(q, limit) {
    if (!this.index) return [];
    const s = String(q || '').trim().toLowerCase();
    if (!s) return [];
    const exact = this.index.stations.filter(x => String(x.id).toLowerCase() === s || String(x.number).toLowerCase() === s);
    if (exact.length) return exact.slice(0, limit || 10);
    return this.index.stations.filter(x => String(x.name).toLowerCase().includes(s)).slice(0, limit || 10);
  }

  byId(id) { return this.index ? this.index.stations.find(x => x.id === id || x.number === id) || null : null; }

  // The frequencies the stations use, the most used first — or, given where
  // this receiver is, the most used within NEAR_KM — each with how many
  // stations transmit and listen on it, what for, and the nearest that do.
  // → [{ freqHz, tx, rx, near (within NEAR_KM; null with no location), km
  //      (the nearest; null), labels, stations: [{ name, km, tx, rx }] }]
  frequencies(near) {
    const fl = this.index && Array.isArray(this.index.freqs) ? this.index.freqs : [];
    const here = near && Number.isFinite(near.lat) && Number.isFinite(near.lon) ? near : null;
    const st = this.index ? this.index.stations : [];
    const out = fl.map(([hz, tx, rx, labels]) => {
      const who = [...new Set(tx.concat(rx))].map(i => {
        const s = st[i] || {};
        const km1 = here && s.lat != null && s.lon != null ? Math.round(km(here.lat, here.lon, s.lat, s.lon)) : null;
        return { name: s.name || s.id, km: km1, tx: tx.includes(i), rx: rx.includes(i) };
      }).sort((a, b) => (a.km ?? 1e9) - (b.km ?? 1e9) || String(a.name).localeCompare(String(b.name)));
      return { freqHz: hz, tx: tx.length, rx: rx.length, near: here ? who.filter(w => w.km != null && w.km <= NEAR_KM).length : null,
        km: who.length && who[0].km != null ? who[0].km : null, labels: labels.slice(0, 4), stations: who.slice(0, 5) };
    });
    return out.sort((a, b) => (here ? (b.near - a.near) || ((a.km ?? 1e9) - (b.km ?? 1e9)) : 0) || (b.tx + b.rx) - (a.tx + a.rx) || a.freqHz - b.freqHz);
  }

  // `live` is when the database's register last changed (null: the website's
  // copy is in use), `checkedAt` when the database last said so. `last` is how the
  // last look went: a check that found nothing new, a download, or the website's copy.
  status() {
    const iso = t => t ? new Date(t).toISOString() : null;
    return { count: this.index ? this.index.count : 0, builtAt: this.index ? this.index.builtAt : null,
      live: this.index ? this.index.live || null : null, checkedAt: iso(this.checkedAt), error: this.error || null,
      last: this.last ? Object.assign({}, this.last, { at: iso(this.last.at) }) : null, busy: this.busy, nextAt: iso(this.nextAt) };
  }
}

module.exports = { slotNames, Stations, buildIndex, isPlant, kindOf, km, NEAR_KM, slsUrlFor };
