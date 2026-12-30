'use strict';
// The agent's settings: /etc/rpi-alert/config.json, written only by the agent
// (the web page, the CLI and the boot-partition import all go through here).
//
// The file holds the ingest token, so it is 0600 and owned by the agent's own
// user. Nothing that reads settings for display gets the token back: redact()
// replaces it with its first and last few characters.

const crypto = require('node:crypto');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { readNoFollow, writeAtomic } = require('./safe-fs');
const { MAX_CHANNELS, MAX_SPAN_HZ, RATES } = require('../web/sdr-plan');
const { mhz } = require('../web/channels');

const DECODERS = ['full', 'lean', 'light', 'compare', 'compare-light'];
const WATCHES = ['always', 'bursts', 'check'];
const CONFIG_PATH = process.env.RPI_ALERT_CONFIG || '/etc/rpi-alert/config.json';

// MegaNet's public project (docs/ingest-http.md in cdomotor-g/MegaNet). The
// publishable key is not a secret: it names the project and can do nothing on
// its own. The ingest token is the secret. floodwarning.net's /api/db route is
// tried first because some networks (the Bureau's among them) block the
// Supabase hostname; the direct URL is the fallback.
const MEGANET_ENDPOINTS = [
  'https://floodwarning.net/api/db/rest/v1',
  'https://jjprlritvhdqpvphfrnu.supabase.co/rest/v1',
];
const MEGANET_APIKEY = 'sb_publishable_PV9VjCM8NQeGAJMuwa5TKA_yX9GWacY';

// The ALERT channels MegaNet's stations use — every repeater's rx_mhz/tx_mhz
// in its stations.json is one of these four (151.500 by far the most) — so a
// fresh base station listens on all of them: 151.5 as the stick's own
// channel, the other three as more channels on the same stick. They span
// 900 kHz, well inside what one stick hears (web/sdr-plan.js: a 1.44 MHz
// window around 151.85 MHz). A base station given a list of channels (the card, the set-up
// page, rpi-alert setup, the web page) hears that list instead.
const ALERT_CHANNELS_HZ = [151500000, 151525000, 151950000, 152400000];
// They are 25 kHz apart at the closest: one nearer than that to a stick's own
// frequency is taken to be that channel, not another beside it.
const ALERT_SPACING_HZ = 25000;

const SDR_FORMATS = ['BINARY', 'ENHANCED_IFLOWS', 'ASCII'];
const FORMAT_NAMES = { BINARY: 'ALERT Binary', ENHANCED_IFLOWS: 'Enhanced iFLOWS', ASCII: 'ALERT ASCII' };
// What one stick can set for itself (receivers.sdrDevices[]), besides its name.
const STICK_FIELDS = ['enabled', 'freqHz', 'format', 'moreChannels', 'sampleRate', 'sampleRateMin', 'sampleRateMax', 'gainDb', 'ppm', 'biasTee', 'squelchDb'];
const PORT_TYPES = ['auto', 'quansheng', 'ert-a2', 'gps', 'ignore'];
const AUDIO_MODES = ['auto', 'live', 'synth', 'beep', 'off'];
const KIOSK_MODES = ['auto', 'on', 'off'];
const LOC_SOURCES = ['none', 'manual', 'station', 'gps'];
const REMOTE_MODES = ['manage', 'report', 'off'];
const HOTSPOT_MODES = ['auto', 'on', 'off'];
const RECOVER_MODES = ['full', 'network', 'off'];
const LOGIN_MODES = ['settings', 'all'];
const TERMINAL_MODES = ['off', 'private'];
// A name the dashboard may be asked for by (web.hosts): a DNS name, as a
// browser sends it in Host.
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const MAX_WEB_HOSTS = 16;
const HOTSPOT_SSID = /^[A-Za-z0-9._ -]{1,32}$/, HOTSPOT_PASSWORD = /^[\x21-\x7e]{8,63}$/;

function defaults() {
  return {
    // 2 (0.15): a window set by hand (receivers.sdr.sampleRate) is exactly
    // that window; in 1 it was raised for channels that needed more. load()
    // carries a version-1 file over.
    version: 3,
    // What this base station is called in MegaNet. Each receiver on it reports
    // as "<name> — <receiver>". Empty: "RPi ALERT <hostname>".
    name: '',
    meganet: {
      enabled: true,
      token: '',
      endpoints: MEGANET_ENDPOINTS.slice(),
      apikey: MEGANET_APIKEY,
      schema: 'meganet',
      // Also post every frame heard (good or bad) to report_receptions (0047),
      // the raw material of MegaNet's Reception Map.
      receptions: true,
      // How much of the SD card what is waiting to go may take (MB). It is
      // kept on disk, not in memory, so days with no network — a site survey,
      // a long outage — are fine on any Pi; past this (or with under 256 MB
      // of the card free) the oldest is dropped, and counted.
      queueMb: 1024,
      // With no token, ask MegaNet for one by itself (0048) and keep a request
      // open until an administrator approves it — for a Pi nobody will stand
      // at (request_token = yes on the SD card). Turns itself off once a token
      // is approved, or when an administrator turns a request down.
      autoRequest: false,
      // Station names for the dashboard and the "heard" location come from
      // MegaNet's database (the endpoints above), asked hourly whether they
      // changed. These are the website's copies, for while it cannot be reached;
      // the owners' file is beside them. None here: no names are fetched at all.
      stationsUrls: ['https://floodwarning.net/stations.json', 'https://cdomotor-g.github.io/MegaNet/stations.json'],
    },
    // Where the receivers are. A GPS fix, when there is one and useGps is on,
    // wins and is the only location MegaNet records as exact.
    location: { source: 'none', lat: null, lon: null, accuracy_m: null, station: '', stationName: '', useGps: true },
    receivers: {
      autoDetect: true,
      // Per-port overrides, matched against a port's /dev/serial/by-id path,
      // its /dev name, or "vvvv:pppp" USB ids:
      //   { match, type: auto|quansheng|ert-a2|gps|ignore, baud: 0 (auto) | n, name }
      ports: [],
      // Ports that are not USB, to scan as well (e.g. "/dev/serial0", the GPIO UART).
      extraPorts: [],
      sdr: {
        enabled: true,
        freqHz: ALERT_CHANNELS_HZ[0],
        // More channels for the same stick to hear at once, each a receiver of
        // its own (rpi-<host>-sdr<n>-<MHz>): [{ freqHz, format }] (format: the
        // one below when left out). One stick hears channels up to 1.89 MHz
        // apart (web/sdr-plan.js). By default the rest of MegaNet's channels.
        moreChannels: standardMore(ALERT_CHANNELS_HZ[0]),
        // The window a stick takes, in samples a second: 0, the narrowest that
        // holds its channels (each channel's decoder takes in the whole window,
        // so a wider one costs more and hears no channel better); or exactly
        // one of web/sdr-plan.js's RATES — channels outside it are not decoded.
        sampleRate: 0,
        // With sampleRate 0, the narrowest and the widest window it may take
        // (0: no limit): automatic is kept between them — the widest, to keep
        // a stick's work down (channels it cannot hold are not decoded, and
        // say so); the narrowest, to see more of the band. Limits that cross:
        // the widest wins (0.20).
        sampleRateMin: 0,
        sampleRateMax: 0,
        offsetHz: 0,           // 0: tune off-centre by a quarter of the rate, away from the DC spike (one channel)
        gainDb: 29.7,          // null: tuner AGC
        ppm: 0,
        format: 'BINARY',      // one at a time, on purpose — see alert-dsp.js
        biasTee: false,
        gate: true,
        squelchDb: 8,
        minVotes: 4,
        minVotesCrc: 4,
        // A burst none of the legacy formats reads is tried as ALERT2
        // (AirLink, 4800 bps): its readings go to MegaNet as protocol "alert2".
        alert2: true,
        // How a burst is decoded (MegaNet's alert-dsp.js, #259): 'lean', filtered
        // once per carrier guess, in a third of the time (the default since
        // 0.17, as on floodwarning.net: 14 of 11,628 live bursts read differently
        // from the full decoder at the first base station to compare them);
        // 'full', the 45-guess decoder; 'light' (0.19), the burst filtered to
        // 48 kHz first, about half of lean's time again; 'compare' — full,
        // posted as always, and each burst decoded lean too, its agreement
        // counted on the card; or 'compare-light' — lean posted, light checked.
        decoder: 'lean',
        // What each channel's decoder does between bursts (MegaNet's BurstWatch,
        // #259 part 2): 'always', filter the stick's whole window into the
        // channel all the time, as before 0.18; 'bursts', watch the channel 25
        // times a second and filter only from a second before something shows —
        // the same readings in a fraction of the work; or 'check' — always,
        // posted as ever, and around bursts beside it, readings only one of the
        // two got counted on the card.
        watch: 'always',
      },
      // Each stick's own settings, by the key the Receivers page shows for it:
      //   { key, name, enabled, freqHz, format, moreChannels, sampleRate, sampleRateMin, sampleRateMax, gainDb, ppm, biasTee, squelchDb }
      // Anything left out is the shared setting above. (0.4 matched them by
      // { serial } alone, which every stick with that serial shares; still read.)
      sdrDevices: [],
      // Every burst heard on a channel of these frequencies, on any stick, kept
      // as IQ in <data>/recordings (lib/recorder.js) — the newest, up to maxMb.
      record: { freqHz: [], maxMb: 256 },
    },
    audio: {
      enabled: true,
      // auto: an SDR's own demodulated audio while its squelch is open, and a
      // re-synthesised burst for each reading from a serial receiver.
      mode: 'auto',
      device: 'default',
      volume: 80,
    },
    // The dashboard. The four after the password are for a base station on a
    // managed network (0.24); each is as before 0.24 until it is set, and each
    // is set on the base station itself — never from another computer's
    // browser, and never from MegaNet:
    //   bind          the address it listens on. '': every interface. An address:
    //                 that one, and this machine's own 127.0.0.1 beside it, which
    //                 the rpi-alert command and the screen use — so 127.0.0.1
    //                 alone keeps it off the network.
    //   hosts         more names it answers to (its name in an organisation's
    //                 DNS), beside its addresses, its host name and *.local.
    //   behindProxy   a reverse proxy on this machine publishes it (HTTPS): a
    //                 request the proxy forwarded is never the machine's own,
    //                 and its caller's address is the one the proxy saw.
    //   requireLogin  settings: looking needs no password, the settings do.
    //                 all: nothing is read without one.
    //   terminal      off: no terminal on this page from another machine; private:
    //                 one, after the page's login, for a caller on the home or
    //                 office network only (10.x, 172.16–31.x, 192.168.x, fe80::,
    //                 fd…). The Pi's own screen always has one. Either way the
    //                 terminal asks for a Linux account and its own password.
    web: { port: 80, passwordHash: '', bind: '', hosts: [], behindProxy: false, requireLogin: 'settings', terminal: 'off' },
    kiosk: { mode: 'auto' },
    system: { timezone: '' },
    // MegaNet's Base Stations tab (lib/remote.js). The base station checks in
    // with MegaNet — MegaNet never connects to it — saying how it is, and
    // collects anything an administrator asked of it:
    //   manage  health, and the fixed list of things MegaNet may ask (settings
    //           but never the token, the endpoints, the web password or this;
    //           restarts; updates; the log)
    //   report  health only; anything asked is refused
    //   off     nothing
    // Only this base station can change it: MegaNet cannot widen its own reach.
    // terminal: Flood-Net's administrators may open a terminal on this Pi
    // (through floodwarning.net; it still asks for a Linux login). Off unless
    // turned on here, on the Pi.
    remote: { mode: 'manage', idleS: 60, terminal: false },
    // The Pi's own Wi-Fi network, for a phone to open the dashboard where there
    // is no other (lib/hotspot.js): auto — after three minutes with no network,
    // giving way to one the moment it appears; on; off. The name is
    // RPi-ALERT-<first four of the host id> when left empty; the password is made
    // on the Pi the first time and shown on its dashboard. Set on the Pi only.
    hotspot: { mode: 'auto', ssid: '', password: '' },
    // Getting back in touch with MegaNet by itself when the link is lost
    // (lib/keeper.js): full — join the Wi-Fi again, renew the connection,
    // restart the Pi's networking, and as the last resort reboot the Pi;
    // network — all of that but the reboot; off — only keep what is heard, as
    // before 0.23.
    recover: { mode: 'full' },
  };
}

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, over) {
  if (!isObj(over)) return base;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(over)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isObj(base[k]) && isObj(over[k]) ? merge(base[k], over[k]) : over[k];
  }
  return out;
}

function num(v, lo, hi) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi ? n : undefined;
}
function isNum(v, lo, hi) { return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi; }

// The channels a stick hears besides its own: [{ freqHz, format? }], at most
// MAX_CHANNELS in all.
function moreOk(list) {
  return Array.isArray(list) && list.length <= MAX_CHANNELS - 1
    && list.every(m => isObj(m) && isNum(m.freqHz, 24e6, 1766e6) && (m.format === undefined || SDR_FORMATS.includes(m.format)));
}
// The more channels a stick whose own channel is `own` hears by default: the
// rest of MegaNet's channels, those that fit one stick beside it (nearest
// first). [] for a stick far from all of them.
function standardMore(own) {
  const fit = [own];
  const others = ALERT_CHANNELS_HZ.filter(f => Math.abs(f - own) >= ALERT_SPACING_HZ).sort((a, b) => Math.abs(a - own) - Math.abs(b - own));
  for (const f of others) if (Math.max(...fit, f) - Math.min(...fit, f) <= MAX_SPAN_HZ) fit.push(f);
  return ALERT_CHANNELS_HZ.filter(f => fit.includes(f) && f !== own).map(freqHz => ({ freqHz }));
}
function onStandard(own, more) {
  return Array.isArray(more) && more.every(m => isObj(m) && m.format === undefined)
    && more.map(m => m.freqHz).sort((a, b) => a - b).join() === standardMore(own).map(m => m.freqHz).join();
}

// MegaNet's channels are kept when only a stick's own frequency changes, as
// MegaNet's Base Stations tab and `rpi-alert config set` change it: a stick
// on the default channels (standardMore()) hears the rest of them that fit
// beside its new one — the channel it moved to is no longer a more channel,
// the one it left becomes one, those too far away are dropped. More channels
// anyone chose are theirs, and are left as they are. On next, from merge():
// only the parts the patch changed are new objects, and only those change.
function followChannels(prev, next) {
  const pr = prev.receivers || {}, nr = next.receivers || {};
  if (!isObj(pr.sdr) || !isObj(nr.sdr) || pr === nr) return;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // A stick's own channel and more channels, before and after → its more
  // channels now, or undefined to leave them as they are.
  const moved = (wasOwn, wasMore, nowOwn, nowMore) =>
    (isNum(nowOwn, 24e6, 1766e6) && nowOwn !== wasOwn && same(nowMore, wasMore) && onStandard(wasOwn, wasMore) ? standardMore(nowOwn) : undefined);
  const shared = pr.sdr !== nr.sdr && moved(pr.sdr.freqHz, pr.sdr.moreChannels, nr.sdr.freqHz, nr.sdr.moreChannels);
  if (shared) nr.sdr.moreChannels = shared;
  if (!Array.isArray(nr.sdrDevices)) return;
  const before = Array.isArray(pr.sdrDevices) ? pr.sdrDevices : [];
  const pick = (own, sdr, f) => (own[f] !== undefined ? own[f] : sdr[f]);
  nr.sdrDevices = nr.sdrDevices.map(e => {
    if (!isObj(e)) return e;
    const b = before.find(x => isObj(x) && (e.key ? x.key === e.key : !x.key && x.serial === e.serial)) || {};
    const more = moved(pick(b, pr.sdr, 'freqHz'), pick(b, pr.sdr, 'moreChannels'), pick(e, nr.sdr, 'freqHz'), pick(e, nr.sdr, 'moreChannels'));
    return more ? Object.assign({}, e, { moreChannels: more }) : e;
  });
}

const RATE_RULE = '0 (the narrowest window that holds the channels), or ' + RATES.join(', ').replace(/, (\d+)$/, ' or $1');
const LIMIT_RULE = '0 (no limit), or ' + RATES.join(', ').replace(/, (\d+)$/, ' or $1');
const rateLimit = (v) => v === 0 || RATES.includes(v);
// A narrowest and a widest window, either left out: they must not cross.
const limitsOk = (lo, hi) => !(lo > 0 && hi > 0 && lo > hi);
const MORE_RULE = 'a list of up to ' + (MAX_CHANNELS - 1) + ' more channels, each { freqHz: 24–1766 MHz, format: '
  + SDR_FORMATS.join(' | ') + ' (or left out: the stick\'s own) }';

// One stick's own settings: which stick (its key; or a serial, as 0.4 wrote
// them), then any setting that differs from the shared ones.
function stickErrors(d) {
  if (!isObj(d)) return ['each stick\'s settings are an object'];
  const errs = [];
  const need = (ok, msg) => { if (!ok) errs.push(msg); };
  const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
  need(d.key !== undefined ? text(d.key, 120) : text(d.serial, 64), 'key: which stick (as the Receivers page shows it)');
  need(d.name === undefined || (typeof d.name === 'string' && d.name.length <= 60), 'name: at most 60 characters');
  need(d.enabled === undefined || typeof d.enabled === 'boolean', 'enabled: true or false');
  need(d.freqHz === undefined || isNum(d.freqHz, 24e6, 1766e6), 'freqHz: 24–1766 MHz');
  need(d.format === undefined || SDR_FORMATS.includes(d.format), 'format: one of ' + SDR_FORMATS.join(', '));
  need(d.moreChannels === undefined || moreOk(d.moreChannels), 'moreChannels: ' + MORE_RULE);
  need(d.sampleRate === undefined || d.sampleRate === 0 || RATES.includes(d.sampleRate), 'sampleRate: ' + RATE_RULE);
  need(d.sampleRateMin === undefined || rateLimit(d.sampleRateMin), 'sampleRateMin: ' + LIMIT_RULE);
  need(d.sampleRateMax === undefined || rateLimit(d.sampleRateMax), 'sampleRateMax: ' + LIMIT_RULE);
  need(limitsOk(d.sampleRateMin, d.sampleRateMax), 'sampleRateMin is wider than sampleRateMax: the narrowest window cannot be wider than the widest');
  need(d.gainDb === undefined || d.gainDb === null || isNum(d.gainDb, 0, 60), 'gainDb: 0–60 dB, or null for AGC');
  need(d.ppm === undefined || isNum(d.ppm, -200, 200), 'ppm: -200…200');
  need(d.biasTee === undefined || typeof d.biasTee === 'boolean', 'biasTee: true or false');
  need(d.squelchDb === undefined || isNum(d.squelchDb, 2, 40), 'squelchDb: 2–40 dB');
  return errs;
}

// Hold every field to its shape. A bad value is refused with a reason rather
// than stored, because a typo in a frequency or a token is far easier to fix
// at the moment it is typed than once the receiver has gone quiet.
function validate(c) {
  const errs = [];
  const need = (ok, msg) => { if (!ok) errs.push(msg); };
  need(typeof c.name === 'string' && c.name.length <= 80, 'name: at most 80 characters');
  const m = c.meganet || {};
  need(typeof m.token === 'string' && m.token.length <= 200 && !/\s/.test(m.token), 'meganet.token: no spaces, at most 200 characters');
  need(Array.isArray(m.endpoints) && m.endpoints.length > 0 && m.endpoints.every(u => /^https?:\/\/[^\s]+$/.test(u)), 'meganet.endpoints: one or more http(s) URLs');
  need(typeof m.autoRequest === 'boolean', 'meganet.autoRequest: true or false');
  need(num(m.queueMb, 16, 65536) !== undefined, 'meganet.queueMb: 16–65536 MB');
  const h = c.hotspot || {};
  need(HOTSPOT_MODES.includes(h.mode), 'hotspot.mode: one of ' + HOTSPOT_MODES.join(', '));
  need(h.ssid === '' || (typeof h.ssid === 'string' && HOTSPOT_SSID.test(h.ssid)), 'hotspot.ssid: 1–32 letters, digits, spaces, dots, dashes or underscores (or empty for RPi-ALERT-…)');
  need(h.password === '' || (typeof h.password === 'string' && HOTSPOT_PASSWORD.test(h.password)), 'hotspot.password: 8–63 characters, no spaces');
  const l = c.location || {};
  need(LOC_SOURCES.includes(l.source), 'location.source: one of ' + LOC_SOURCES.join(', '));
  if (l.source === 'manual' || l.source === 'station') {
    need(num(l.lat, -90, 90) !== undefined && num(l.lon, -180, 180) !== undefined, 'location: latitude -90…90 and longitude -180…180');
  }
  const r = c.receivers || {};
  need(Array.isArray(r.ports) && r.ports.every(p => isObj(p) && typeof p.match === 'string' && p.match && PORT_TYPES.includes(p.type || 'auto')),
    'receivers.ports: each needs a match and a type (' + PORT_TYPES.join(', ') + ')');
  need(Array.isArray(r.extraPorts) && r.extraPorts.every(p => typeof p === 'string' && /^\/dev\/[\w./-]+$/.test(p) && !p.includes('..')), 'receivers.extraPorts: /dev paths (no ".." segments)');
  const s = r.sdr || {};
  need(num(s.freqHz, 24e6, 1766e6) !== undefined, 'receivers.sdr.freqHz: 24–1766 MHz');
  need(moreOk(s.moreChannels), 'receivers.sdr.moreChannels: ' + MORE_RULE);
  need(s.sampleRate === 0 || RATES.includes(s.sampleRate), 'receivers.sdr.sampleRate: ' + RATE_RULE);
  need(rateLimit(s.sampleRateMin), 'receivers.sdr.sampleRateMin: ' + LIMIT_RULE);
  need(rateLimit(s.sampleRateMax), 'receivers.sdr.sampleRateMax: ' + LIMIT_RULE);
  need(limitsOk(s.sampleRateMin, s.sampleRateMax), 'receivers.sdr.sampleRateMin is wider than sampleRateMax: the narrowest window cannot be wider than the widest');
  need(num(s.offsetHz, -1e6, 1e6) !== undefined, 'receivers.sdr.offsetHz: within ±1 MHz');
  need(s.gainDb === null || num(s.gainDb, 0, 60) !== undefined, 'receivers.sdr.gainDb: 0–60 dB, or null for AGC');
  need(num(s.ppm, -200, 200) !== undefined, 'receivers.sdr.ppm: -200…200');
  need(SDR_FORMATS.includes(s.format), 'receivers.sdr.format: one of ' + SDR_FORMATS.join(', '));
  need(num(s.squelchDb, 2, 40) !== undefined, 'receivers.sdr.squelchDb: 2–40 dB');
  need(num(s.minVotes, 1, 45) !== undefined && num(s.minVotesCrc, 1, 45) !== undefined, 'receivers.sdr.minVotes: 1–45');
  need(typeof s.alert2 === 'boolean', 'receivers.sdr.alert2: true or false');
  need(s.decoder === undefined || DECODERS.includes(s.decoder), 'receivers.sdr.decoder: one of ' + DECODERS.join(', '));
  need(s.watch === undefined || WATCHES.includes(s.watch), 'receivers.sdr.watch: one of ' + WATCHES.join(', '));
  const rec = r.record || {};
  need(Array.isArray(rec.freqHz) && rec.freqHz.length <= 16 && rec.freqHz.every(f => isNum(f, 24e6, 1766e6)), 'receivers.record.freqHz: up to 16 frequencies, 24–1766 MHz');
  need(Number.isInteger(rec.maxMb) && rec.maxMb >= 16 && rec.maxMb <= 8192, 'receivers.record.maxMb: 16–8192 MB');
  need(Array.isArray(r.sdrDevices), 'receivers.sdrDevices: a list');
  if (Array.isArray(r.sdrDevices)) {
    r.sdrDevices.forEach((d, i) => { const e = stickErrors(d); if (e.length) errs.push('receivers.sdrDevices[' + i + '] ' + e.join('; ')); });
    const keys = r.sdrDevices.filter(d => isObj(d) && d.key).map(d => d.key);
    need(new Set(keys).size === keys.length, 'receivers.sdrDevices: one entry per stick');
  }
  const a = c.audio || {};
  need(AUDIO_MODES.includes(a.mode), 'audio.mode: one of ' + AUDIO_MODES.join(', '));
  need(typeof a.device === 'string' && /^[\w:,=.-]+$/.test(a.device), 'audio.device: an ALSA device name such as default or plughw:CARD=Headphones');
  need(num(a.volume, 0, 100) !== undefined, 'audio.volume: 0–100');
  const w = c.web || {};
  need(num(w.port, 1, 65535) !== undefined, 'web.port: 1–65535');
  need(w.bind === '' || bindOk(w.bind), 'web.bind: one of this machine\'s addresses, such as 127.0.0.1 (the dashboard off the network), or empty for every interface');
  need(hostsOk(w.hosts), 'web.hosts: a list of up to ' + MAX_WEB_HOSTS + ' host names, such as ["bs01.council.example"]');
  need(typeof w.behindProxy === 'boolean', 'web.behindProxy: true or false');
  need(LOGIN_MODES.includes(w.requireLogin), 'web.requireLogin: one of ' + LOGIN_MODES.join(', '));
  need(TERMINAL_MODES.includes(w.terminal), 'web.terminal: one of ' + TERMINAL_MODES.join(', '));
  need(KIOSK_MODES.includes((c.kiosk || {}).mode), 'kiosk.mode: one of ' + KIOSK_MODES.join(', '));
  const tz = (c.system || {}).timezone;
  need(tz === '' || /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz), 'system.timezone: e.g. Australia/Brisbane');
  const rm = c.remote || {};
  need(REMOTE_MODES.includes(rm.mode), 'remote.mode: one of ' + REMOTE_MODES.join(', '));
  need(Number.isInteger(rm.idleS) && rm.idleS >= 30 && rm.idleS <= 900, 'remote.idleS: 30–900 seconds');
  need(typeof rm.terminal === 'boolean', 'remote.terminal: true or false');
  need(RECOVER_MODES.includes((c.recover || {}).mode), 'recover.mode: one of ' + RECOVER_MODES.join(', '));
  return errs;
}

// An address the dashboard can be told to listen on: one address. "Every
// interface" is the empty setting, never an address — not 0.0.0.0 or ::, under
// any spelling: beside an address the agent also listens on 127.0.0.1, which
// "every address" cannot be had beside.
function bindOk(v) {
  if (typeof v !== 'string' || !net.isIP(v)) return false;
  if (net.isIPv4(v)) return v !== '0.0.0.0';
  // An IPv6 address as a URL spells it: :: for every way of writing none, and
  // ::ffff:0:0 for IPv4's 0.0.0.0 inside it. A %zone (fe80::1%eth0) names the
  // interface an address is on and is left off for the test: "::%eth0" is
  // still every address.
  try { return !['[::]', '[::ffff:0:0]'].includes(new URL('http://[' + v.split('%')[0] + ']/').hostname); } catch (_) { return false; }
}
// More names for the dashboard: names only — an address needs no listing.
function hostsOk(list) {
  return Array.isArray(list) && list.length <= MAX_WEB_HOSTS && list.every(h => typeof h === 'string' && HOST_NAME.test(h) && !net.isIP(h));
}

// A stick's channels, its own first: [{ freqHz, format }], each more channel
// in the stick's format unless it names one. own: the stick's entry in
// receivers.sdrDevices, or null for what every stick shares.
function channelsOf(sdr, own) {
  const pick = (f) => (own && own[f] !== undefined ? own[f] : sdr[f]);
  const format = pick('format');
  return [{ freqHz: pick('freqHz'), format }].concat((pick('moreChannels') || []).map(m => ({ freqHz: m.freqHz, format: m.format || format })));
}

// Every stick's channels — the shared ones, and each stick's own — must fit
// in what one stick hears, and no frequency may be listed twice, even in two
// formats: Enhanced iFLOWS read off a strong Binary burst makes CRC-valid
// ghosts (MegaNet's alert-dsp.js: there is no "both"). Not part of
// validate(): repair() tries one setting at a time against the defaults, and
// this is about settings together. A save is refused for it; a settings file
// that breaks it is loaded, and the stick decodes the channels that fit.
function channelErrors(c) {
  const r = (c && c.receivers) || {};
  const errs = [];
  const check = (where, list) => {
    const seen = new Set();
    for (const ch of list) {
      if (seen.has(ch.freqHz)) {
        errs.push(where + ': ' + mhz(ch.freqHz) + ' MHz is listed twice — each channel is decoded in one format: Enhanced iFLOWS read off a strong '
          + 'ALERT Binary burst makes ghosts with a valid CRC');
      }
      seen.add(ch.freqHz);
    }
    const freqs = list.map(ch => ch.freqHz), lo = Math.min(...freqs), hi = Math.max(...freqs);
    if (hi - lo > MAX_SPAN_HZ) {
      errs.push(where + ': ' + mhz(lo) + ' and ' + mhz(hi) + ' MHz are ' + ((hi - lo) / 1e6).toFixed(2) + ' MHz apart, and one stick hears channels up to '
        + (MAX_SPAN_HZ / 1e6).toFixed(2) + ' MHz apart — give the far ones a stick of their own');
    }
  };
  if (!isObj(r.sdr)) return errs;
  check('receivers.sdr', channelsOf(r.sdr, null));
  (r.sdrDevices || []).forEach((d, i) => { if (isObj(d)) check('receivers.sdrDevices[' + i + ']' + (d.key ? ' (' + d.key + ')' : ''), channelsOf(r.sdr, d)); });
  return errs;
}

// A version-1 settings file, as version 2 reads it. Its window set by hand
// was raised for channels that needed more; now it is kept exactly. The only
// one ever set by hand, 240 ksps, was set to mean "as light as the channels
// allow" — automatic, now that automatic is the narrowest window that holds
// them — so it becomes automatic, and every stick keeps the window it had.
// Any other is kept, and is exact from now on. → true: the file is written
// back as version 2.
//
// Version 3 (0.17): lean decoding is the default. 0.16 wrote the decoder's
// default, 'full', into every settings file it saved, so a 'full' from a
// version-2 file is that default and becomes 'lean'; 'compare' was chosen by
// someone, and is kept.
function carryOver(c, parsed) {
  const was = parsed && parsed.version;
  const s = c.receivers && c.receivers.sdr;
  if (!(was >= 2) && isObj(s) && s.sampleRate === 240000) s.sampleRate = 0;
  if (isObj(s) && s.decoder === 'full') s.decoder = 'lean';
  c.version = 3;
  return true;
}

function maskToken(t) {
  if (!t) return '';
  return t.length <= 12 ? '…' + t.slice(-2) : t.slice(0, 6) + '…' + t.slice(-4);
}

// ── web password ─────────────────────────────────────────────────────────────

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return 'scrypt$' + salt.toString('hex') + '$' + key.toString('hex');
}
function checkPassword(pw, stored) {
  const m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]+)$/.exec(stored || '');
  if (!m) return false;
  const key = crypto.scryptSync(String(pw), Buffer.from(m[1], 'hex'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(m[2], 'hex');
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}

// ── the store ────────────────────────────────────────────────────────────────

class Config extends EventEmitter {
  constructor(file) {
    super();
    this.file = file || CONFIG_PATH;
    this.data = defaults();
    this.loadError = null;
  }

  // Root reads and writes this file too (the SD card's settings at boot, sudo
  // rpi-alert …) in a directory the agent owns: never through a link the agent
  // could have put there (lib/safe-fs.js).
  load() {
    let raw = null;
    try { raw = readNoFollow(this.file, 4 * 1024 * 1024); } catch (e) {
      if (e.code !== 'ENOENT') {
        // There, and not to be read at all: what it set for the dashboard
        // cannot be known, so it is taken to have closed it.
        this.data = defaults();
        for (const k of Object.keys(CAUTIOUS)) setPath(this.data, k, CAUTIOUS[k]);
        this.loadError = e.message + '; starting from defaults — but for the dashboard, the cautious values, since what the file set cannot be known: '
          + CAUTIOUS_WORDS;
      }
    }
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (!isObj(parsed)) throw new Error('it is not a set of settings in { }');
        const merged = merge(defaults(), parsed);
        const slip = slips(parsed, merged);
        const older = !(parsed && parsed.version >= 3) && carryOver(merged, parsed);
        // Lists replace rather than merge, and a missing endpoint list means the default.
        if (!Array.isArray(merged.meganet.endpoints) || !merged.meganet.endpoints.length) merged.meganet.endpoints = MEGANET_ENDPOINTS.slice();
        const errs = slip.errs.concat(validate(merged));
        if (errs.length) {
          this.loadError = 'settings file has problems (defaults used for them' + (slip.cautious || errs.some(e => /^web\.(bind|behindProxy|requireLogin)\b/.test(e))
            ? '; for the dashboard\'s own, the cautious value: ' + CAUTIOUS_WORDS : '') + '): ' + errs.concat(slip.notes).join('; ');
        } else if (slip.notes.length) this.loadError = 'settings file: ' + slip.notes.join('; ');
        this.data = errs.length ? repair(merged) : merged;
        const ch = channelErrors(this.data);
        if (ch.length) this.loadError = (this.loadError ? this.loadError + '; ' : '') + 'channels one stick cannot hear together (only those that fit are decoded): ' + ch.join('; ');
        if (older) { try { this.save(); } catch (_) {} }
      } catch (e) {
        // Not to be read as a whole: a comma too many, a comment, half a file.
        // Everything starts from its default, as before — except what the
        // file's own text shows it set for the dashboard (closedInText).
        const closed = closedInText(raw);
        this.data = defaults();
        for (const k of closed) setPath(this.data, k, CAUTIOUS[k]);
        this.loadError = 'settings file is not valid JSON (' + e.message + '); starting from defaults'
          + (closed.length ? ' — but for ' + closed.join(', ') + ', which the file set: the cautious value (' + CAUTIOUS_WORDS + ')' : '') + ', the file is kept as .bad';
        try { writeAtomic(this.file + '.bad', raw, { mode: 0o600, owner: 'dir' }); } catch (_) {}
      }
    }
    return this;
  }

  // As root, the file goes to the directory's owner (the agent's user).
  save() {
    writeAtomic(this.file, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600, owner: 'dir' });
  }

  get() { return this.data; }

  // Apply a partial update. Returns { ok, errors, changed: [top-level keys] }.
  update(patch) {
    const next = merge(this.data, patch);
    // Arrays given in a patch replace the stored ones whole (merge() already does that).
    followChannels(this.data, next);
    let errors = validate(next);
    if (!errors.length) errors = channelErrors(next);
    if (errors.length) return { ok: false, errors, changed: [] };
    const changed = changedPaths(this.data, next);
    if (!changed.length) return { ok: true, errors: [], changed };
    this.data = next;
    this.save();
    this.emit('change', changed, this.data);
    return { ok: true, errors: [], changed };
  }

  redacted() {
    const c = JSON.parse(JSON.stringify(this.data));
    c.meganet.tokenSet = !!c.meganet.token;
    c.meganet.token = maskToken(c.meganet.token);
    c.web.passwordSet = !!c.web.passwordHash;
    delete c.web.passwordHash;
    return c;
  }
}

// A dashboard setting that is there but cannot be read — a slip of the hand
// in config.json — must not open what it was written to close: it becomes the
// cautious value, not the default. (One that is absent is the default.)
const CAUTIOUS = { 'web.bind': '127.0.0.1', 'web.behindProxy': true, 'web.requireLogin': 'all' };
const CAUTIOUS_WORDS = 'this machine only, a proxy in front, a login for everything';

// Slips in a settings file that reads as JSON, beyond a value that makes no
// sense (validate): set right in c, the settings as read. → { errs: what was
// wrong, notes: what is only said, cautious: one of the dashboard's own went
// to its cautious value }.
//   * A group of settings that is not one — "web": "off", "meganet": "off":
//     the group goes back to as it comes, the dashboard's own to cautious.
//   * One of the dashboard's own under another spelling — require_login, as
//     rpi-alert.conf has it, or behindproxy — with the setting itself absent:
//     somebody meant to set it, so it is the cautious value until it is spelt
//     right.
//   * Any other key under web that the agent does not know: said, and left.
const plainKey = (k) => String(k).toLowerCase().replace(/[^a-z]/g, '').replace(/^web/, '');
function slips(parsed, c) {
  const errs = [], notes = [];
  let cautious = false;
  const walk = (d, o, pre) => {
    for (const k of Object.keys(d)) {
      if (!isObj(d[k])) continue;
      const p = pre ? pre + '.' + k : k;
      if (isObj(o[k])) { walk(d[k], o[k], p); continue; }
      errs.push(p + ': a group of settings, in { }');
      o[k] = JSON.parse(JSON.stringify(d[k]));
      for (const q of Object.keys(CAUTIOUS)) if (q.startsWith(p + '.')) { setPath(c, q, CAUTIOUS[q]); cautious = true; }
    }
  };
  walk(defaults(), c, '');
  const web = isObj(parsed.web) ? parsed.web : {};
  const known = Object.keys(defaults().web), odd = [];
  for (const k of Object.keys(web)) {
    if (known.includes(k)) continue;
    const meant = Object.keys(CAUTIOUS).find(q => plainKey(q) === plainKey(k));
    if (meant && !Object.prototype.hasOwnProperty.call(web, meant.slice(4))) {
      errs.push('web.' + k + ' is not a setting — ' + meant + ' is how it is spelt');
      setPath(c, meant, CAUTIOUS[meant]);
      cautious = true;
    } else odd.push('web.' + k);
  }
  if (odd.length) notes.push('not settings the agent knows, and ignored: ' + odd.join(', '));
  return { errs, notes, cautious };
}

// A settings file that cannot be read as a whole: which of the dashboard's
// own its text shows it set to something other than "as it comes" — the key,
// under any spelling, wherever it stands, followed by anything but the
// default. → their paths.
const AS_IT_COMES = { 'web.bind': /^""/, 'web.behindProxy': /^false\b/, 'web.requireLogin': /^"settings"/ };
const IN_TEXT = { 'web.bind': 'bind', 'web.behindProxy': 'behind[_-]?proxy', 'web.requireLogin': 'require[_-]?login' };
function closedInText(raw) {
  const text = String(raw);
  return Object.keys(IN_TEXT).filter(k => {
    const re = new RegExp('\\b(?:web[_.-]?)?' + IN_TEXT[k] + '["\']?\\s*[:=]\\s*', 'gi');
    for (let m = re.exec(text); m; m = re.exec(text)) if (!AS_IT_COMES[k].test(text.slice(re.lastIndex, re.lastIndex + 16))) return true;
    return false;
  });
}

// Fields that fail validation go back to their defaults, one by one.
function repair(c) {
  const d = defaults();
  const out = JSON.parse(JSON.stringify(c));
  // One stick's bad settings cost that stick its own settings, not every stick theirs.
  if (out.receivers && Array.isArray(out.receivers.sdrDevices)) {
    const seen = new Set();
    out.receivers.sdrDevices = out.receivers.sdrDevices.filter(e => {
      if (stickErrors(e).length || (e.key && seen.has(e.key))) return false;
      if (e.key) seen.add(e.key);
      return true;
    });
  }
  const probe = (p) => {
    const trial = JSON.parse(JSON.stringify(d));
    setPath(trial, p, getPath(out, p));
    return validate(trial).length === 0;
  };
  for (const p of leafPaths(d)) if (!probe(p)) setPath(out, p, p in CAUTIOUS ? CAUTIOUS[p] : getPath(d, p));
  return validate(out).length ? d : out;
}
function leafPaths(o, pre) {
  const out = [];
  for (const k of Object.keys(o)) {
    const p = pre ? pre + '.' + k : k;
    if (isObj(o[k])) out.push(...leafPaths(o[k], p)); else out.push(p);
  }
  return out;
}
function getPath(o, p) { return p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o); }
function setPath(o, p, v) {
  const ks = p.split('.');
  let cur = o;
  for (let i = 0; i < ks.length - 1; i++) { if (!isObj(cur[ks[i]])) cur[ks[i]] = {}; cur = cur[ks[i]]; }
  cur[ks[ks.length - 1]] = v;
}
function changedPaths(a, b) {
  return leafPaths(merge(defaults(), b)).filter(p => JSON.stringify(getPath(a, p)) !== JSON.stringify(getPath(b, p)));
}

module.exports = {
  Config, defaults, validate, stickErrors, channelsOf, channelErrors, merge, maskToken, hashPassword, checkPassword, getPath, setPath,
  CONFIG_PATH, DECODERS, WATCHES, MEGANET_ENDPOINTS, MEGANET_APIKEY, ALERT_CHANNELS_HZ, SDR_FORMATS, FORMAT_NAMES, STICK_FIELDS, PORT_TYPES, AUDIO_MODES, KIOSK_MODES, LOC_SOURCES, REMOTE_MODES,
  LOGIN_MODES, bindOk, hostsOk,
};
