'use strict';
// The agent: every receiver on the Pi, decoding, and posting to MegaNet.
//
//   devices/manager   finds and keeps open the serial receivers and SDR sticks
//   clock             says when the Pi's time can be trusted (NTP, else GPS)
//   uplink            the queue to MegaNet: readings, receptions, receiver reports
//   stations          MegaNet's register, for naming what is heard
//   audio             the chirps
//   remote            MegaNet's Base Stations tab: health out, a few requests in
//   survey            a site survey: what this Pi hears at a candidate site, tallied
//   hotspot           its own Wi-Fi network when it has no other, for a phone
//   keeper            gets the link to MegaNet back by itself when it is lost
//   web/server        the dashboard and settings, on port 80
//
// A reading's life: a driver decodes it → deviceReading() times it (arrival,
// or the frame's own time; held on the monotonic clock if the wall clock is
// not yet trusted), names it, shows it, plays it, and queues it for MegaNet.

const os = require('node:os');
const { EventEmitter } = require('node:events');
const logm = require('./log');
const { Config } = require('./config');
const { State, KINDS, DATA_DIR } = require('./state');
const { Clock } = require('./clock');
const { Uplink } = require('./uplink');
const { TokenRequest } = require('./token-request');
const { Remote } = require('./remote');
const { Terminals } = require('./terminal');
const { Survey } = require('./survey');
const { Hotspot } = require('./hotspot');
const { Keeper } = require('./keeper');
const { History } = require('./history');
const { Heard } = require('./heard');
const { BetaCheck } = require('./betacheck');
const { ReleaseDate } = require('./release');
const { Recorder } = require('./recorder');
const { Stations } = require('./stations');
const { Audio } = require('./audio');
const { DeviceManager } = require('./devices/manager');
const { board } = require('./serial/scan');
const sdrBench = require('./devices/sdr-bench');
const { width } = require('../web/sdr-plan');
const system = require('./system');
const webpw = require('./web-password');
const pkg = require('../package.json');

const AGAIN_MS = 20 * 1000;     // the same reading on another channel within this is the one transmission relayed
const RECENT = 500;
// Enough for the dashboard's half hour on a busy stick with four channels.
const BURSTS = 2000;
const KIOSK_MIN_MB = 900;
// A main loop that answers nothing for this long is taken to have hung
// (watchdog() below).
const WATCHDOG_MS = 3 * 60 * 1000;
// Measuring what a channel costs (sdr-bench.js) waits this long after the
// start, for the decoders and the page to settle.
const BENCH_AFTER_MS = 90 * 1000;

class Agent extends EventEmitter {
  constructor(opts) {
    super();
    this.setMaxListeners(200);
    opts = opts || {};
    this.log = logm.logger('agent');
    this.dataDir = opts.dataDir || DATA_DIR;
    this.config = (opts.config || new Config(opts.configFile)).load();
    if (this.config.loadError) this.log.warn(this.config.loadError);
    this.state = new State(this.dataDir).load();
    this.board = board();
    const privOk = (r) => { if (r.code) throw new Error(r.stderr.trim() || 'failed'); };
    this.clock = new Clock({ log: this.log.child('clock'), assumeSynced: opts.assumeClock, dataDir: this.dataDir, rtcDir: opts.rtcDir,
      setSystemTime: (ms) => system.priv('set-time', String(Math.floor(ms / 1000))).then(privOk),
      syncRtc: () => system.priv('rtc-sync').then(privOk) });
    this.uplink = new Uplink({ config: this.config, clock: this.clock, log: this.log.child('meganet'), dataDir: this.dataDir }).load();
    this.uplink.onSettled = (list) => this.burstsSettled(list);
    this.uplink.onSent = (n) => this.emit('sent', n);
    // Asking MegaNet for a token instead of having one typed in (0048).
    this.tokenRequest = new TokenRequest({ config: this.config, api: this.uplink.api, dataDir: this.dataDir, log: this.log.child('token'),
      describe: () => this.tokenRequestPayload() }).load();
    this.stations = new Stations({ dataDir: this.dataDir, log: this.log.child('stations'), getUrls: () => this.config.get().meganet.stationsUrls,
      getMeganet: () => this.config.get().meganet }).load();
    this.audio = new Audio({ log: this.log.child('audio'), getCfg: () => this.config.get().audio });
    // Bursts on chosen channels kept as IQ (receivers.record).
    this.recorder = new Recorder(this).load();
    this.devices = new DeviceManager(this);
    // Checks in with MegaNet's Base Stations tab (remote.mode), through the
    // uplink's own door and token.
    this.remote = new Remote(this, opts.remote);
    // A terminal on the Pi: its own screen, the web page, Flood-Net (lib/terminal.js).
    this.terminals = new Terminals(this, opts.terminals);
    this.survey = new Survey(this).load();
    this.hotspot = new Hotspot(this, opts.hotspot);
    // Notices the link to MegaNet gone and works to get it back (recover.mode).
    this.keeper = new Keeper(this, opts.keeper).load();
    this.history = new History(this).load();
    // Each station heard: the Overview's station board (lib/heard.js).
    this.heard = new Heard(this).load();
    this.recent = [];
    this.bursts = [];
    // bursts: heard on air; loose: readings a radio handed over with no burst of
    // its own; undecoded: bursts nothing came out of.
    this.lately = new Map();       // protocol:address:value → { t, key } of the readings of the last 20 s
    this.counts = { readings: 0, alert: 0, alert2: 0, receptions: 0, bursts: 0, loose: 0, undecoded: 0 };
    this.startedAt = Date.now();
    // For the checks a beta station runs on itself (lib/betacheck.js): when it
    // last decoded anything, and the dashboard's port and last page start.
    this.heardAt = null;
    this.dashboard = { port: null, page: null };
    this.betaCheck = new BetaCheck(this);
    // When the release this Pi runs came out (the dashboard's Updates card).
    this.release = new ReleaseDate({ version: pkg.version, state: this.state, log: this.log });
    this.kiosk = { running: null, display: false, lastAction: 0, error: '' };
    this.timers = [];
    this.sdrCost = null;        // what a channel's decoder costs this Pi at each window (lib/devices/sdr-bench.js)
  }

  start() {
    this.log.info('RPi ALERT ' + pkg.version + ' on ' + (this.board.model || os.hostname()) + ' (' + this.board.cores + ' cores, ' + this.board.memMb + ' MB), node ' + process.version);
    // Secure by default: never leave the dashboard open on the network. If no
    // web password is set, make one and say so — it shows on the Pi's screen
    // and in `rpi-alert status`; the network never sees the value (H-4).
    try {
      const pw = webpw.ensure(this.config);
      // The value goes to the screen and `rpi-alert status` only: this log is what MegaNet's `log` command returns.
      if (pw) this.log.warn('No web password was set — a new one was generated '
        + '(shown on this Pi\'s screen and by `rpi-alert status`; change it in Settings, or with `rpi-alert password`)');
    } catch (e) { this.log.warn('could not set an initial web password: ' + e.message); }
    this.clock.start();
    this.uplink.start();
    this.survey.start();
    this.history.start();
    this.heard.start();
    this.release.start();
    this.survey.on('change', () => this.emit('survey'));
    this.hotspot.start();
    this.hotspot.on('change', () => this.emit('devices'));
    this.tokenRequest.start();
    this.tokenRequest.on('change', () => this.emit('token-request', this.tokenRequest.status()));
    this.stations.start();
    this.devices.start();
    this.devices.on('change', () => this.emit('devices'));
    this.remote.start();
    this.remote.on('change', () => this.emit('remote'));
    this.keeper.start();
    this.keeper.on('change', () => { this.remote.wantFull = true; this.emit('devices'); });
    this.config.on('change', (changed) => {
      this.log.info('settings changed: ' + changed.join(', '));
      this.emit('config', changed);
      if (changed.some(p => p.startsWith('kiosk.'))) this.kioskCheck(true);
      if (changed.includes('system.timezone')) this.applyTimezone();
    });
    this.timers.push(setInterval(() => this.kioskCheck(false), 5000));
    this.timers.push(setInterval(() => this.emit('tick'), 2000));
    this.measureSdr(BENCH_AFTER_MS);
    this.watchdog();
    setTimeout(() => this.kioskCheck(false), 3000);
    return this;
  }

  async stop() {
    this.timers.forEach(clearInterval);
    this.keeper.stop();
    this.remote.stop();
    this.terminals.stop();
    this.survey.stop();
    this.history.stop();
    this.heard.stop();
    this.release.stop();
    this.hotspot.stop();
    await this.devices.stop();
    this.tokenRequest.stop();
    this.uplink.stop();
    this.stations.stop();
    this.clock.stop();
    this.state.saveNow();
  }

  baseName() { return this.config.get().name || 'RPi ALERT ' + os.hostname(); }

  // What a channel's decoder costs this Pi at each window, measured once a
  // stick is plugged in and the agent has settled — for the settings page to
  // say what a stick's channels will take before they are saved.
  measureSdr(ms) {
    const t = setTimeout(() => {
      if (![...this.devices.sdrs.values()].some(s => s.state !== 'unplugged')) return this.measureSdr(60000);
      sdrBench.measure().then((r) => {
        this.sdrCost = r;
        const per = Object.entries(r.perChannel).map(([rate, v]) => width(Number(rate)) + ' ' + Math.round(v * 100) + ' %').join(', ');
        const wat = r.watched ? Object.entries(r.watched).map(([rate, v]) => width(Number(rate)) + ' ' + Math.round(v * 100) + ' %').join(', ') : null;
        this.log.info('a channel\'s decoder costs this Pi, at each window: ' + per + ' of a core (between bursts)'
          + (wat ? '; filtering only around bursts: ' + wat : ''));
      }).catch((e) => this.log.warn('could not measure what a channel costs this Pi: ' + e.message));
    }, ms);
    t.unref?.();
    this.timers.push(t);
  }

  // ── from the devices ──────────────────────────────────────────────────────

  deviceReading(session, r) {
    this.heardAt = Date.now();
    const now = this.clock.now();
    const trusted = this.clock.trusted();
    const ts = r.ts != null ? r.ts : (trusted ? now : null);
    const point = session.point ? (typeof session.point === 'function' ? session.point() : session.point) : null;
    const loc = this.location();
    const cands = this.stations.lookup(r.alert_id, loc.lat != null ? loc : null);
    const st = cands[0] || null;
    const kind = r.kindLabel || (st && st.kind) || '';
    const item = {
      t: trusted ? (ts || now) : Date.now(), ts, timed: ts != null, receiver: session.name(), receiverKind: session.kind,
      receiverKey: session.key, pointId: point ? point.pointId : null, protocol: r.protocol, fmt: r.fmt || null,
      alert_id: r.alert_id, value_raw: r.value_raw, kind, eng: engValue(kind, r.value_raw, r),
      station: st ? Object.assign({ id: st.id, name: st.name, km: st.km ?? null }, st.plant ? { plant: 1 } : {}, st.logo ? { owner: st.owner, logo: st.logo } : st.owner ? { owner: st.owner } : {}) : (r.name ? { id: null, name: r.name } : null),
      shared: cands.length > 1 ? cands.length : 0,
      rssi_dbm: r.rssi_dbm ?? null, level_dbfs: r.level_dbfs ?? null, votes: r.votes ?? null,
      nf_dbm: r.nf_dbm ?? null, nf_dbfs: r.nf_dbfs ?? null, snr_db: snrOf(r), freq_mhz: num(r.freq_mhz),
      path: Array.isArray(r.path) && r.path.length ? r.path.slice(0, 8) : null,
    };
    // The ALERT2 transmitter it came from (never its station: a transmitter
    // relays other stations' readings too).
    if (r.source != null) { item.a2 = Number(r.source); item.a2Name = this.stations.alert2Name(r.source); }
    // The same reading on another of this Pi's channels a moment ago (a
    // repeater sends it on, on its own frequency): Flood-Net keeps it once.
    if (this.heardTwice(session.key, r)) item.again = true;
    // The burst it came in, so the waterfall can name the station on it: the
    // newest from this receiver not yet told its outcome (a decode follows
    // its burst by a fraction of a second).
    const nowMs = Date.now();
    const b = this.bursts.find(x => x.key === session.key && !x.read && nowMs - x.t < 10000);
    if (b) {
      item.burstT = b.t;
      if (!b.heard) b.heard = [];
      item.burstFirst = b.heard.length === 0;
      if (b.heard.length < 8) b.heard.push({ aid: String(r.alert_id), name: item.station ? item.station.name : null, shared: item.shared, value: item.eng,
        logo: item.station && item.station.logo || null, owner: item.station && item.station.owner || null, kind: item.kind || null,
        protocol: item.protocol || null, a2Name: item.a2Name || null,
        listed: !!(item.station && item.station.id != null), plant: !!(item.station && item.station.plant), again: !!item.again });
    } else this.counts.loose++;
    // How it reached this Pi, so the close-up can name each channel's repeater.
    if (this.heard && this.heard.pathFor) {
      const p = this.heard.pathFor(item);
      if (p.how !== 'unknown') item.via = { how: p.how, via: p.via.slice(-3), guess: !!p.guess };
    }
    this.counts.readings++;
    this.counts[r.protocol] = (this.counts[r.protocol] || 0) + 1;
    this.recent.unshift(item);
    if (this.recent.length > RECENT) this.recent.length = RECENT;
    this.emit('reading', item);
    this.audio.reading({ protocol: r.protocol, alert_id: r.alert_id, value_raw: r.value_raw, burstKey: r.burstKey, receiverKey: session.key }, session.kind === 'sdr');
    // A site survey's readings stay here unless it says otherwise (lib/survey.js).
    if (point && this.config.get().meganet.enabled && this.survey.sendReadings()) {
      // How far the burst's readings have got: q waiting or sent, st stored, rf refused.
      if (b) { b.send = b.send || { q: 0, st: 0, rf: 0 }; b.send.q++; }
      // With how it was heard — the frequency and the signal (MegaNet 0050), which
      // the Message Log shows beside the reading.
      this.uplink.addReading({ point: point.pointId, protocol: r.protocol, alert_id: r.alert_id, value_raw: r.value_raw, ts, line: r.line,
        freq_mhz: item.freq_mhz, rssi_dbm: num(item.rssi_dbm), level_dbfs: num(item.level_dbfs), snr_db: item.snr_db, src: item.a2, burst: b ? [b.t, b.key] : undefined });
    }
  }

  // Was this reading (same protocol, address and value) heard on another
  // channel within the last 20 s? Remembers it either way.
  heardTwice(key, r) {
    const now = Date.now(), k = r.protocol + ':' + r.alert_id + ':' + r.value_raw, was = this.lately.get(k);
    this.lately.delete(k);
    this.lately.set(k, { t: now, key: was && now - was.t < AGAIN_MS ? was.key : key });
    for (const [k0, v] of this.lately) { if (now - v.t < AGAIN_MS) break; this.lately.delete(k0); }
    return !!(was && now - was.t < AGAIN_MS && was.key !== key);
  }

  // Flood-Net has taken (or refused) readings: mark the bursts they came in, and
  // say so once for the lot. A burst from before a restart is no longer here.
  burstsSettled(list) {
    const id = (t, key) => t + '|' + key, by = new Map(this.bursts.map(b => [id(b.t, b.key), b])), hit = new Set();
    for (const { burst, ok, held } of list) {
      const b = by.get(id(burst[0], burst[1]));
      if (!b || !b.send) continue;
      if (held) b.send.hd = (b.send.hd || 0) + 1; else if (ok) b.send.st++; else b.send.rf++;
      hit.add(b);
    }
    if (hit.size) this.emit('burst-sent', { bursts: [...hit].map(b => ({ t: b.t, key: b.key, send: b.send })) });
  }

  // The four counts of a burst's journey, as they stand (sent with each step, so
  // the page's cards move with it and not at the next status).
  journey() {
    const u = this.uplink, c = this.counts;
    return { bursts: c.bursts, loose: c.loose, undecoded: c.undecoded, readings: c.readings, alert: c.alert, alert2: c.alert2,
      queued: u.readings.length, waitingForClock: u.pending.length, accepted: u.st.accepted, duplicates: u.st.duplicates,
      held: u.st.held, rejected: u.st.rejected, lastOkAt: u.st.lastOkAt };
  }

  deviceReception(session, rx) {
    const point = session.point ? (typeof session.point === 'function' ? session.point() : session.point) : null;
    if (!point) return;
    this.counts.receptions++;
    const trusted = this.clock.trusted();
    const loc = this.location();
    const out = {
      heard_at: rx.ts != null ? rx.ts : (trusted ? this.clock.now() : null),
      protocol: rx.protocol || null, alert_id: rx.alert_id ?? null, value_raw: rx.value_raw ?? null, payload_hex: rx.payload_hex || null,
      ok: !!rx.ok, fault: rx.fault || null, rssi_dbm: num(rx.rssi_dbm), level_dbfs: num(rx.level_dbfs), nf_dbm: num(rx.nf_dbm),
      votes: rx.votes ?? null, location_source: loc.source,
      detail: Object.assign({ app: 'RPi ALERT' }, rx.detail || {}, this.survey.tag() || {}),
    };
    if (loc.source !== 'none') {
      out.lat = loc.lat; out.lon = loc.lon; out.accuracy_m = num(loc.accuracy_m);
      if (loc.source === 'gps') { out.speed_mps = num(loc.speed_mps); out.heading_deg = num(loc.heading_deg); }
    }
    // A survey's receptions go whatever meganet.receptions says: they are its evidence.
    const surveying = this.survey.running();
    if (surveying) this.survey.heard(point.pointId, (rx.detail && rx.detail.freq_mhz) || null, out);
    this.uplink.addReception(point.pointId, KINDS[session.kind === 'sdr' ? 'sdr' : session.type].receiver, out, surveying);
  }

  deviceEvent(session, type, data) {
    if (type === 'gps-time') { this.clock.gpsTime(data); return; }
    if (type === 'gps') { this.emit('gps', data); return; }
    if (type === 'burst') {
      const b = Object.assign({ t: Date.now(), receiver: session.name(), key: session.key, kind: session.kind }, data);
      this.bursts.unshift(b);
      if (this.bursts.length > BURSTS) this.bursts.length = BURSTS;
      this.counts.bursts++;
      this.emit('burst', b);
      return;
    }
    this.emit('device-event', { key: session.key, type, data });
  }

  // What a burst came to, once decoded: { readings, copies, shadows, alert2,
  // decoded }, on the newest burst from that receiver not yet told (within
  // 10 s — a decode follows its burst by a fraction of a second).
  burstOutcome(session, read) {
    const receiver = session.name(), now = Date.now();
    const b = this.bursts.find(x => x.key === session.key && x.receiver === receiver && !x.read && now - x.t < 10000);
    if (!b) return;
    // A repeat's value as the station's own reading would say it.
    // An ALERT2 frame's copies (the same reading again, by another path) are
    // the same: what they repeat, named, with the kind of sensor it is.
    const loc = this.location();
    const said = (c) => {
      const st = this.stations.lookup(c.aid, loc.lat != null ? loc : null)[0] || null;
      return { aid: c.aid, value: engValue((st && st.kind) || '', c.raw, null), kind: (st && st.kind) || null, name: st ? st.name : null };
    };
    if (read.copied) read.copied = read.copied.map(said);
    if (read.a2copied) read.a2copied = read.a2copied.map(said);
    // Which ALERT2 transmitters it came from, by name (a station reporting its
    // own sensors sends no readings, so its frame has only this to say who).
    if (read.a2from) read.a2from = read.a2from.map(x => Object.assign({ name: this.stations.alert2Name(x.id) }, x));
    b.read = read;
    if (!read.decoded && !read.shadows) this.counts.undecoded++;     // as lib/history.js counts them
    this.emit('burst-outcome', { t: b.t, endT: b.endT || null, key: b.key, receiver, read, heard: b.heard || null, send: b.send || null });
  }

  // A repeater's copy of a reading already heard (not a reading again): the
  // station board counts it on its station.
  deviceCopy(session, c) {
    this.emit('copy', { alert_id: c.alert_id, receiverKey: session.key, freq_mhz: num(c.freq_mhz) });
  }

  deviceAttached(session) {
    const kind = session.kind === 'sdr' ? 'sdr' : session.type;
    if (!KINDS[kind] || !KINDS[kind].receiver) return;
    const point = typeof session.point === 'function' ? session.point() : session.point;
    if (!point) return;
    this.uplink.registerPoint(point.pointId, () => this.describe(session, kind, point));
    this.emit('devices');
  }

  deviceDetached(session) {
    const point = typeof session.point === 'function' ? session.point() : session.point;
    if (point) this.uplink.deactivatePoint(point.pointId);
    this.emit('devices');
  }

  // What report_ingest_point (0045) is told about one receiver.
  describe(session, kind, point) {
    const loc = this.location();
    const p = {
      point_id: point.pointId,
      name: (this.baseName() + ' — ' + session.name()).slice(0, 120),
      receiver: KINDS[kind].receiver,
      detail: Object.assign({ app: 'RPi ALERT', version: pkg.version, host: os.hostname(), board: this.board.model || undefined }, session.detail()),
      location_source: loc.source,
      location_note: locNote(loc),
    };
    if (loc.source !== 'none') {
      p.lat = loc.lat; p.lon = loc.lon;
      if (Number.isFinite(loc.accuracy_m)) p.accuracy_m = loc.accuracy_m;
      if (loc.station) p.host_station_id = loc.station;
    }
    if (JSON.stringify(p.detail).length > 3500) p.detail = { app: 'RPi ALERT', version: pkg.version };
    return p;
  }

  // What a token request tells MegaNet about this Pi (0048): the name it will
  // post under, and enough for an administrator to recognise it — the board,
  // the host name, what is plugged in. The station it sits at, when the
  // operator said one, as a suggestion for the token's host station.
  tokenRequestPayload() {
    const loc = this.location();
    // An RTL-SDR stick is a receiver for each channel it hears.
    const rx = this.devices.all().filter(s => s.state !== 'unplugged' && (s.kind === 'sdr' || (s.type && s.type !== 'gps')))
      .flatMap(s => (s.kind === 'sdr' ? s.channels.filter(ch => ch.spec.inBand).map(ch => ({ kind: 'rtl-sdr', name: ch.name() })) : [{ kind: s.type, name: s.name() }]))
      .slice(0, 8);
    const p = {
      label: this.baseName(),
      detail: { app: 'RPi ALERT', version: pkg.version, host: os.hostname(), board: this.board.model || undefined, receivers: rx },
    };
    if (loc.station) p.host_station_id = loc.station;
    return p;
  }

  // Where this base station is: a GPS fix when there is one (and GPS is
  // allowed), else the fixed location from the settings, else nowhere.
  location() {
    const c = this.config.get().location;
    if (c.useGps !== false || c.source === 'gps') {
      const f = this.devices.gpsFix();
      if (f) return { source: 'gps', lat: f.lat, lon: f.lon, accuracy_m: f.accuracy_m, speed_mps: f.speed_mps, heading_deg: f.heading_deg };
    }
    if ((c.source === 'manual' || c.source === 'station') && Number.isFinite(c.lat) && Number.isFinite(c.lon)) {
      return { source: c.source, lat: c.lat, lon: c.lon, accuracy_m: Number.isFinite(c.accuracy_m) ? c.accuracy_m : null,
        station: c.source === 'station' ? c.station || null : null, stationName: c.stationName || '' };
    }
    return { source: 'none', gpsLost: c.source === 'gps' };
  }

  // ── the display ───────────────────────────────────────────────────────────

  // The kiosk (a full-screen browser on the dashboard) runs only while a
  // monitor is plugged in, so a headless base station spends no memory on it.
  async kioskCheck(force) {
    if (this.kioskBusy) return;
    this.kioskBusy = true;
    try { await this.kioskCheckNow(force); } finally { this.kioskBusy = false; }
  }

  async kioskCheckNow(force) {
    const mode = this.config.get().kiosk.mode;
    const display = system.displayConnected();
    const lowMem = this.board.memMb && this.board.memMb < KIOSK_MIN_MB;
    const want = mode === 'on' ? display : mode === 'auto' ? display && !lowMem : false;
    this.kiosk.display = display;
    this.kiosk.lowMem = !!lowMem;
    if (!system.privAvailable()) return;
    // First look: is it already running (the agent restarted under it)? No root needed to ask.
    if (this.kiosk.running === null) {
      const r = await system.run('systemctl', ['is-active', '--quiet', 'rpi-alert-kiosk.service'], { timeout: 5000 });
      this.kiosk.running = r.code === 0;
    }
    if (!force && want === this.kiosk.running) return;
    if (!force && Date.now() - this.kiosk.lastAction < 15000) return;
    this.kiosk.lastAction = Date.now();
    const r = await system.priv('kiosk', want ? 'start' : 'stop');
    if (r.code === 0) {
      if (this.kiosk.running !== want) this.log.info(want ? 'a display is connected — starting the kiosk' : 'stopping the kiosk' + (display ? '' : ' (no display)'));
      this.kiosk.running = want; this.kiosk.error = ''; this.kiosk.failures = 0;
    } else {
      const err = (r.stderr || r.stdout).trim().slice(0, 200) || 'exit ' + r.code;
      if (err !== this.kiosk.error) this.log.warn('could not ' + (want ? 'start' : 'stop') + ' the kiosk: ' + err);
      this.kiosk.error = err;
      // Back off: a Pi installed without the kiosk packages should not retry every 15 s.
      this.kiosk.failures = (this.kiosk.failures || 0) + 1;
      this.kiosk.lastAction = Date.now() + Math.min(300000, 30000 * this.kiosk.failures);
      this.kiosk.running = want ? false : this.kiosk.running;
    }
  }

  async applyTimezone() {
    const tz = this.config.get().system.timezone;
    if (!tz) return;
    const r = await system.priv('timezone', tz);
    if (r.code) this.log.warn('could not set the time zone: ' + (r.stderr || r.stdout).trim());
    else { process.env.TZ = tz; this.log.info('time zone ' + tz); }
  }

  // systemd's watchdog: a main loop that stalls stops the pings, and systemd
  // kills and restarts the agent (the decoders are threads of their own, so a
  // stalled loop still hears — and sends nothing). The unit gives no
  // WatchdogSec: the agent asks for the watchdog itself, over the same
  // notify socket its pings then use (WATCHDOG_USEC=, systemd 236 and later).
  // Where a message cannot get through — an older systemd, a socket the
  // service cannot reach — nothing is ever armed, so a watchdog that cannot
  // be fed is a watchdog that is not there, never one that kills a healthy
  // agent every three minutes. (A WatchdogSec in the unit is honoured too.)
  watchdog() {
    if (!process.env.NOTIFY_SOCKET) return;
    const usec = Number(process.env.WATCHDOG_USEC) || WATCHDOG_MS * 1000;
    const { execFile } = require('node:child_process');
    const tell = (...what) => execFile('systemd-notify', what, { timeout: 20000 }, () => {});
    tell('WATCHDOG=1', 'WATCHDOG_USEC=' + usec);
    const t = setInterval(() => tell('WATCHDOG=1'), Math.max(1000, usec / 6000));
    t.unref?.();
    this.timers.push(t);
  }

  // ── for the web page and the CLI ──────────────────────────────────────────

  async status() {
    return {
      version: pkg.version, release: this.release.status(), name: this.baseName(), startedAt: this.startedAt, hostId: this.state.data.hostId,
      clock: this.clock.status(), meganet: this.uplink.status(), tokenRequest: this.tokenRequest.status(), stations: this.stations.status(),
      location: Object.assign(this.location(), { configured: this.config.get().location.source }),
      devices: this.devices.status(), audio: this.audio.status(), counts: this.counts,
      kiosk: Object.assign({ mode: this.config.get().kiosk.mode }, this.kiosk), system: await system.info(),
      board: this.board, passwordSet: !!this.config.get().web.passwordHash,
      remote: this.remote.statusForPage(),
      survey: this.surveyBrief(), hotspot: this.hotspot.status(false), recover: this.keeper.status(), recordings: this.recorder.status(),
      sdrCost: this.sdrCost,
    };
  }

  // The survey in a line, for the dashboard's header and MegaNet's Base Stations tab.
  surveyBrief() {
    const s = this.survey.s;
    if (!s || s.state === 'ended') return { state: 'none' };
    return { state: s.state, id: s.id, name: s.name, elapsedMs: s.elapsedMs || 0, hours: s.hours,
      ok: s.totals ? s.totals.ok : 0, addresses: s.ids ? Object.keys(s.ids).length : 0 };
  }
}

// Signal over noise floor: the SDR's channel peak over its floor (dBFS), or a
// radio's RSSI over its own noise reading (dBm). Null when either side is missing.
function snrOf(r) {
  if (r.snr_db != null) return num(r.snr_db);
  const sig = num(r.rssi_dbm), nf = num(r.nf_dbm);
  return sig != null && nf != null ? Math.round((sig - nf) * 10) / 10 : null;
}

function num(v) { return v == null || !Number.isFinite(Number(v)) ? null : Number(v); }

// The value as MegaNet shows it: battery addresses in volts (raw ÷ 10), rain
// as tips, 2047 as full scale (over-range, or a dead sensor), the rest raw.
function engValue(kind, raw, r) {
  if (raw === 2047) return 'FULL';
  if (r && r.eng && r.unit) return r.eng + ' ' + r.unit;
  if (kind === 'BATT') return (raw / 10).toFixed(1) + ' V';
  if (kind === 'RAIN') return raw + ' tips';
  return String(raw);
}

function fmtDist(m) { return m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' km'; }

function locNote(loc) {
  if (loc.gpsLost) return 'GPS chosen, but the GPS has no fix right now.';
  if (loc.source === 'gps') return 'GPS fix from the USB GPS on the RPi ALERT base station' + (Number.isFinite(loc.accuracy_m) ? ', ±' + fmtDist(loc.accuracy_m) : '') + '.';
  if (loc.source === 'manual') return 'Approximate: coordinates set in the RPi ALERT settings. No GPS.';
  if (loc.source === 'station') return 'Approximate: the operator says the receiver is at ' + (loc.stationName || loc.station) + '. No GPS.';
  return 'No location given. No GPS.';
}

module.exports = { Agent, engValue, locNote };
