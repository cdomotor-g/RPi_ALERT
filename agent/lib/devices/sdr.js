'use strict';
// An RTL-SDR stick (RTL-SDR Blog V2, V3, V4, or any RTL2832U) tuned to the
// ALERT channels it is given and decoding all of them off the air at once.
//
// rtl_sdr (librtlsdr; Raspberry Pi OS Trixie's 2.0.2 knows the Blog V4) streams
// u8 IQ to this process — a slice of the band as wide as the sample rate. Each
// channel in that slice is a receiver of its own (SdrChannel): its own worker
// thread running MegaNet's AlertDsp pipeline on the stick's stream at that
// channel's offset, its own counts and its own MegaNet receiver id. One
// rtl_sdr, one stream, a decoder per channel. web/sdr-plan.js picks where to
// tune, and the narrowest window that holds every channel, so that the DC spike
// every RTL2832U has (worst on a zero-IF tuner like the V2's FC0013) — and a
// zero-IF tuner's mirror images — stay off all of them. One channel is tuned
// as it always was: a quarter of the sample rate above the tuner's centre.
//
// Unplugged, crashed, or simply stalled, rtl_sdr is restarted while the stick
// is present: a stall (no samples for ten seconds) is killed; an exit is
// restarted after a pause that grows from 2 s to 30 s.
//
// The bias tee is switched by rtl_biast, before rtl_sdr opens the stick:
// rtl_sdr has no bias-tee option — neither Debian's (Trixie's 2.0.2) nor
// rtl-sdr-blog's; given -T it prints its usage and exits — and librtlsdr leaves
// GPIO 0 as rtl_biast set it. On, it is switched on at every launch (a stick
// plugged back in has lost it); off, only if this agent turned it on. Never on
// a guessed device number, which may be another stick's: once rtl_sdr is seen
// to have opened this one (checkStick), it is opened again with the bias tee
// on. If rtl_biast cannot do it, the stick receives without it, and says why.
//
// The SDR hears legacy ALERT (300-baud AFSK): ALERT Binary, Enhanced iFLOWS or
// ALERT ASCII, one format per channel (alert-dsp.js explains why there is no
// "both", and why a frequency is never listed twice, even in two formats).
// Readings go to MegaNet as protocol "alert".
//
// And ALERT2 (alert2-air.js), on any channel: a burst none of those formats
// reads is tried as an AirLink frame in the decoder's worker, and what it
// carries goes to MegaNet as protocol "alert2" (alert2-readings.js), as an
// ERT-A2's frames do — the channel's format stays the legacy one it decodes.
// receivers.sdr.alert2 false turns it off (a Pi short of CPU).
//
// Each stick is a session of its own — its own rtl_sdr — and may have its own
// settings (receivers.sdrDevices, by its key): other channels, format, gain,
// ppm, bias tee. rtl-index.js sees that each rtl_sdr opens the stick it is
// meant to. A stick that is unplugged stays known (and shown) until it comes
// back or is removed.
//
// Its own channel (freqHz) is the stick as a receiver always was — its name,
// its key and its MegaNet receiver id (rpi-<host>-sdr<n>). Each of its more
// channels is a receiver named for its frequency, "<name> · 151.525", with
// the receiver id "rpi-<host>-sdr<n>-151.525" (and -2, -3 after that for a
// frequency listed again, in another format): so a channel keeps its id, and
// MegaNet its history, whatever other channels come and go, and a channel
// moved to another frequency is another receiver. With more than one channel,
// the stick's own is named by its frequency too.

const path = require('node:path');
const { spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { EventEmitter } = require('node:events');
const { STICK_FIELDS, channelsOf } = require('../config');
const { openedUsb } = require('./rtl-index');
const { plan, reach, width } = require('../../web/sdr-plan');
const { TuneHelp } = require('./tune-help');
const { Alert2Reader } = require('./alert2-readings');
const { PeakLooks, lookWindow } = require('./peak-looks');
const { mhz } = require('../../web/channels');

const STALL_MS = 10000;
const BIAST_MS = 5000;      // rtl_biast opens the stick, sets a pin and closes it: well under a second
const FORMAT_SHORT = { BINARY: 'ABF', ENHANCED_IFLOWS: 'EIF', ASCII: 'ASCII' };
const MAX_RETARGETS = 4;
// The close-up's trace, live (0.42), while a page shows it: LIVE_LOOKS_HZ looks
// a second at the samples as they come from the stick, the strongest of them
// sent LIVE_HZ times a second. Taken here and not by a decoder (0.43): a burst
// decode holds a decoder up for seconds on a Pi, just when there is something
// to see. A look is one 2048-point FFT. At the slower rate for a minute once a
// decoder's queue is half way to where samples would be dropped.
const LIVE_HZ = 4, LIVE_SLOW_HZ = 2, LIVE_LOOKS_HZ = 25, LIVE_FFT = 2048;
const CLOSE_MS = 100;       // a burst is over once it has been quiet this long (alert-dsp.js)
const LIVE_LEASE_MS = 5000, LIVE_SLOW_MS = 60000;
const ZOOM_PAD_HZ = 30e3;   // the dashboard's close-up: this much either side of the outermost channels
// Seconds of samples a decoder may fall behind before its input is dropped:
// twenty, each channel — a burst decode on a busy Pi holds its decoder up for
// seconds at a time (a long ALERT2 frame gets the legacy decoder's 45 tries
// first), and the queue rides that out — but within 2 % of the Pi's memory
// each, and never under five. What a decoder reads that late is timed as it
// was heard, not as it was read (SdrChannel.heardAt).
const BACKLOG_S = 20, BACKLOG_MIN_S = 5, BACKLOG_MEM = 0.02;

function backlogLimit(bytesPerSec, memMb) {
  const mem = (memMb || 1024) * 1048576 * BACKLOG_MEM;
  return Math.max(BACKLOG_MIN_S * bytesPerSec, Math.min(BACKLOG_S * bytesPerSec, mem));
}

// One channel the stick listens on: a receiver of its own. id: '' for the
// stick's own channel, else its frequency in MHz ('151.525', '151.525-2').
class SdrChannel {
  constructor(stick, id) {
    this.stick = stick;
    this.agent = stick.agent;
    this.id = id;
    this.k = 1;                 // its place in the stick's list, from 1
    this.kind = 'sdr';
    this.protocol = 'alert';
    this.key = id ? stick.key + '@' + id : stick.key;
    this.point = id ? { pointId: stick.point.pointId + '-' + id, kind: 'sdr', n: stick.point.n, channel: id } : stick.point;
    this.log = id ? stick.agent.log.child('sdr' + stick.point.n + '@' + id) : stick.log;
    this.spec = null;           // { freqHz, format, offsetHz, inBand }: its place in the stick's plan
    this.worker = null;
    this.backlog = 0;
    this.attached = false;      // its MegaNet receiver is registered
    this.busy = null;           // how busy its decoder is: 0–1 of its thread's time (sampleBusy)
    this.elu = null;
    this.moved = false;         // its offset changed since its decoder was last told
    this.watchLogged = 0;
    this.blank();
  }

  // What it has heard so far — from scratch when it is moved to another frequency.
  blank() {
    this.level = null;
    this.counts = { bursts: 0, decodes: 0, shadows: 0, undecoded: 0, dropped: 0, alert2: 0, alert2Bad: 0, copies: 0, compared: 0, differ: 0, msFull: 0, msLean: 0,
      watchBoth: 0, watchOnlyAlways: 0, watchOnlyWatch: 0, watchMsAlways: 0, watchMsWatch: 0, watchAwake: 0, watchSamples: 0 };
    this.lastDecode = null;
    this.lastBurst = null;
    this.alert2 = new Alert2Reader();
  }

  name() {
    const chans = this.stick.channels;
    const base = this.stick.name();
    if (chans.length <= 1 || !this.spec) return base;
    const s = this.spec;
    const twin = chans.some(o => o !== this && o.spec && o.spec.freqHz === s.freqHz);
    return base + ' · ' + mhz(s.freqHz) + (twin ? ' ' + FORMAT_SHORT[s.format] : '');
  }

  state() { return this.spec && !this.spec.inBand ? 'out-of-band' : this.stick.state; }

  spawn(dsp, audio) {
    const w = new Worker(path.join(__dirname, 'sdr-worker.js'), { workerData: { cfg: dsp, audio } });
    this.worker = w;
    this.backlog = 0;
    w.on('message', (m) => this.stick.onWorker(this, m));
    w.on('error', (e) => { this.log.error('decoder worker failed: ' + (e && e.stack || e)); });
    w.on('exit', (code) => {
      if (this.worker !== w) return;          // closed on purpose
      this.worker = null;
      if (this.stick.stopped) return;
      this.log.warn('decoder worker exited (' + code + '), restarting it');
      setTimeout(() => this.stick.spawnWorkers(), 1000);
    });
  }

  close() {
    if (!this.worker) return;
    const w = this.worker;
    this.worker = null;
    this.busy = null; this.elu = null;
    w.terminate();
  }

  // How busy its decoder is: the share of its thread's time spent working,
  // over the last half minute or so — what this channel costs the Pi, in
  // cores, bursts and all. Near 1 it cannot keep up, and drops samples.
  sampleBusy() {
    const w = this.worker;
    if (!w || !w.performance) { this.busy = null; this.elu = null; return; }
    const now = w.performance.eventLoopUtilization();
    if (this.elu && this.elu.of === w) {
      const u = w.performance.eventLoopUtilization(now, this.elu.at).utilization;
      if (Number.isFinite(u)) this.busy = this.busy == null ? u : this.busy + 0.15 * (u - this.busy);
    }
    this.elu = { of: w, at: now };
  }

  post(m, transfer) { if (this.worker) this.worker.postMessage(m, transfer); }

  // A chunk of the stick's samples. If the decoder cannot keep up (a slow Pi,
  // too many channels at a high sample rate), input is dropped rather than
  // let pile up in memory — and it says so.
  feed(buf, limit) {
    if (this.backlog > limit) {
      this.counts.dropped += buf.length;
      if (this.counts.dropped === buf.length) {
        const rate = this.stick.cfg().sampleRate, n = this.stick.channels.filter(ch => ch.worker).length;
        // A channel's work goes with the window: channels within 162 kHz of
        // each other fit the lightest, a third of a 960 kHz window's work each.
        this.log.warn('the decoder is falling behind; dropping samples — this Pi cannot keep up with ' + (n > 1 ? n + ' channels' : 'a channel')
          + ' in a ' + width(rate) + ' window' + (rate > 240000 ? ': a narrower window (channels within ' + Math.round(2 * reach(240000) / 1000)
            + ' kHz of each other fit 240 kHz), or fewer channels — give the far ones another stick' : n > 1 ? ': fewer channels' : ''));
      }
      return;
    }
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
    this.backlog += buf.length;
    this.worker.postMessage({ type: 'iq', buf: ab }, [ab]);
  }

  // When what its decoder has just read was heard: now, less the samples it
  // has been sent and not yet read. null while the clock is not trusted (the
  // agent times it then, lib/agent.js).
  heardAt() {
    const clock = this.agent.clock, bps = this.stick.bytesPerSec;
    if (!clock.trusted()) return null;
    return clock.now() - (bps ? Math.round(this.backlog / bps * 1000) : 0);
  }

  onDecode(m) {
    const fmt = FORMAT_SHORT[m.format] || m.format;
    if (m.compare) this.onCompare(m.compare, fmt);
    const ts = this.heardAt();
    const freq = +(this.spec.freqHz / 1e6).toFixed(4);
    const level = m.burst ? Math.round(m.burst.peakDb * 10) / 10 : null;
    const nf = m.burst ? Math.round(m.burst.nfDb * 10) / 10 : null;
    // Burst peak over the closed-squelch floor it opened on, both in the 12 kHz channel.
    const snr = level != null && nf != null ? Math.round((level - nf) * 10) / 10 : null;
    // How far off the channel this burst's carrier was (lib/devices/carrier.js):
    // the stick's ppm error, and the transmitter's — sent with the reception as
    // cfo_hz, for MegaNet's transmitter drift (#217). A burst that was two
    // carriers (a repeater keying up as the station let go) has no offset; its
    // halves go as cfo_split, so the reason is on record.
    const c = m.cfo || null;
    const cfoHz = c && c.steady ? c.hz : null;
    const cfo = cfoHz != null ? { cfo_hz: cfoHz } : c && !c.steady ? { cfo_split: [c.head, c.tail] } : {};
    const mine = m.readings.find(r => r.own !== false);
    if (cfoHz != null && mine) this.stick.tuneHelp.carrier(mine.sensorId, cfoHz, this.spec.freqHz, this.stick.cfg().ppm);
    for (const r of m.readings) {
      this.counts.decodes++;
      this.lastDecode = { t: Date.now(), id: r.sensorId, value: r.value, votes: r.votes, fmt };
      this.agent.deviceReading(this, { alert_id: r.sensorId, value_raw: r.value, protocol: 'alert', fmt, votes: r.votes, ts,
        freq_mhz: freq, level_dbfs: level, nf_dbfs: nf, snr_db: snr, line: 'SDR,' + fmt + ',' + r.sensorId + ',' + r.value + ',votes=' + r.votes + ',hex=' + r.hex.replace(/ /g, '') + ',mhz=' + freq,
        burstKey: 's' + (m.burst ? m.burst.t : Date.now()) });
      this.agent.deviceReception(this, { protocol: 'alert', alert_id: r.sensorId, value_raw: r.value, payload_hex: r.hex.replace(/ /g, ''), ts,
        ok: true, level_dbfs: level, nf_dbm: null, votes: r.votes,
        // The burst's carrier only for a reading the burst carried: one read in
        // its window from a neighbouring burst (another station keying up a
        // moment later) was on that one's carrier.
        detail: Object.assign({ fmt, polarity: r.polarity, carrier_hz: r.carrierHz, crc: r.crcOk, nf_dbfs: nf, snr_db: snr, freq_mhz: freq },
          r.own === false ? {} : cfo) });
    }
    // Another transmission of a reading already heard, within ten seconds — a
    // repeater's copy, on its own carrier. Not a reading again (MegaNet has it),
    // but a reception: who sent it is what the carrier, the level and the copy
    // number tell MegaNet. Not counted for the stick's ppm: the station's id
    // would be on the repeater's carrier.
    for (const r of m.copies || []) {
      this.counts.copies++;
      if (this.agent.deviceCopy) this.agent.deviceCopy(this, { alert_id: r.sensorId, freq_mhz: freq });
      this.agent.deviceReception(this, { protocol: 'alert', alert_id: r.sensorId, value_raw: r.value, payload_hex: r.hex.replace(/ /g, ''), ts,
        ok: true, level_dbfs: level, nf_dbm: null, votes: r.votes,
        detail: Object.assign({ fmt, polarity: r.polarity, carrier_hz: r.carrierHz, crc: r.crcOk, nf_dbfs: nf, snr_db: snr, freq_mhz: freq,
          duplicate: true, copy: r.copy }, cfo) });
    }
    for (const s of m.shadows || []) {
      this.counts.shadows++;
      this.agent.deviceReception(this, { protocol: 'alert', alert_id: s.sensorId, value_raw: s.value, ok: false, fault: 'shadow', votes: s.votes, ts,
        level_dbfs: level, detail: { fmt, shadow_of: s.of, freq_mhz: freq } });
    }
    const a2 = m.alert2 ? this.onAlert2(m, { level, nf, snr, freq, ts }) : 0;
    // `all` counts readings before the pipeline drops repeats from overlapping
    // windows: a burst whose readings were all repeats was still decoded.
    if (m.burst && !m.all && !(m.shadows || []).length && !a2) {
      this.counts.undecoded++;
      this.agent.deviceReception(this, { protocol: 'alert', alert_id: null, ok: false, fault: 'undecoded', level_dbfs: level, ts,
        detail: { fmt, burst_ms: m.burst.ms, nf_dbfs: nf, freq_mhz: freq } });
    }
    const a2Good = a2 ? m.alert2.frames.filter(f => f.ok).length : 0;
    // What the burst came to, on the burst itself (the web page's burst
    // tables): a repeat of a reading already heard is decoded, not "nothing".
    // With where its carrier was (Hz off the channel: the close-up puts its dot
    // there), from the legacy decoder's meter or, for ALERT2, its own carrier
    // search; and a repeat's address and value, which are not readings.
    const a2Hz = m.alert2 && Number.isFinite(m.alert2.cfoHz) && a2 ? m.alert2.cfoHz : null;
    const offHz = cfoHz != null ? cfoHz : a2Hz;
    if (m.burst) this.agent.burstOutcome(this, Object.assign({ readings: m.readings.length, copies: (m.copies || []).length, shadows: (m.shadows || []).length,
      alert2: a2 || 0, decoded: !!(m.all || m.readings.length || (m.copies || []).length || a2Good) },
      // Frames heard but broken (no reading could be got from them), and how
      // many readings came again by another path.
      a2 > a2Good ? { broken: a2 - a2Good } : {}, m.a2Repeats ? { a2repeats: m.a2Repeats } : {},
      (m.a2From || []).length ? { a2from: m.a2From } : {},
      offHz != null ? { cfoHz: Math.round(offHz) } : c && !c.steady ? { cfoSplit: [c.head, c.tail] } : {},
      (m.copies || []).length ? { copied: m.copies.slice(0, 4).map(r => ({ aid: String(r.sensorId), raw: r.value })) } : {},
      (m.alert2Copies || []).length ? { a2copied: m.alert2Copies } : {}));
  }

  // receivers.sdr.decoder 'compare': the pipeline decoded this burst both ways
  // (MegaNet #259). Counted for the card; a difference is logged, the first
  // few in full, so it can be looked at. Ingest has the full decoder's readings.
  onCompare(c, fmt) {
    // Which two (MegaNet's compare.pair: 0 full, 1 lean, 2 light); before 0.19 always full and lean.
    const pair = c.pair && c.pair[0] === 1 && c.pair[1] === 2 ? 'lean-light' : 'full-lean';
    if (pair !== this.counts.comparePair) { this.counts.comparePair = pair; this.counts.compared = 0; this.counts.differ = 0; this.counts.msFull = 0; this.counts.msLean = 0; }
    this.counts.compared++;
    this.counts.msFull += c.msFull || 0;
    this.counts.msLean += c.msLean || 0;
    if (c.same) return;
    this.counts.differ++;
    const [hv, lt] = pair === 'lean-light' ? ['lean', 'light'] : ['full', 'lean'];
    if (this.counts.differ <= 20) this.log.warn(lt + ' decoder differs (' + fmt + ', ' + (this.spec.freqHz / 1e6).toFixed(4) + ' MHz): ' + hv + ' read '
      + (c.full.join(' ') || 'nothing') + ', ' + lt + ' read ' + (c.lean.join(' ') || 'nothing') + (this.counts.differ === 20 ? ' — no more of these logged' : ''));
  }

  // receivers.sdr.watch 'check': every 10 s of signal, how the watched decoder
  // (filtering only around bursts, MegaNet #259 part 2) did beside this one —
  // readings both got, readings only one did — and what each cost. Counted for
  // the card; a reading only one got is logged, the first few. Ingest has this
  // one's readings.
  onWatchCheck(m) {
    const n = this.counts;
    n.watchBoth += m.both; n.watchOnlyAlways += m.onlyAlways; n.watchOnlyWatch += m.onlyWatch;
    n.watchMsAlways += m.msAlways; n.watchMsWatch += m.msWatch; n.watchAwake += m.awake; n.watchSamples += m.samples;
    for (const d of m.diffs || []) {
      if (++this.watchLogged > 20) break;
      this.log.warn('filtering around bursts differs (' + (this.spec.freqHz / 1e6).toFixed(4) + ' MHz): ' + d.reading + ' read ' + d.always
        + '× filtering always, ' + d.watched + '× around bursts' + (this.watchLogged === 20 ? ' — no more of these logged' : ''));
    }
  }

  // A burst's ALERT2 frames (the worker's alert2-air.js plain()) → readings
  // and receptions. → how many frames had a sync (an undecoded burst's are
  // ALERT2 frames that failed, not an undecoded burst).
  onAlert2(m, at) {
    const res = m.alert2;
    if (res.error && !this.alert2Error) { this.alert2Error = true; this.log.error('ALERT2 decoder: ' + res.error); }
    if (!res.frames.length) return 0;
    const out = this.alert2.take(res, at.ts != null ? at.ts : this.agent.clock.now(), this.agent.clock.trusted());
    for (const n of out.notes) this.log.warn(n);
    this.counts.alert2 = this.alert2.counts.frames;
    this.counts.alert2Bad = this.alert2.counts.bad;
    const burstKey = 's' + (m.burst ? m.burst.t : Date.now());
    for (const r of out.readings) {
      this.counts.decodes++;
      this.lastDecode = { t: Date.now(), id: r.alert_id, value: r.value_raw, votes: null, fmt: 'ALERT2' };
      this.agent.deviceReading(this, { alert_id: r.alert_id, value_raw: r.value_raw, protocol: 'alert2', fmt: 'ALERT2', ts: r.ts,
        freq_mhz: at.freq, level_dbfs: at.level, nf_dbfs: at.nf, snr_db: at.snr, burstKey, path: r.path, source: r.source,
        line: 'SDR,ALERT2,' + r.alert_id + ',' + r.value_raw + ',src=' + r.source + (r.path.length ? ',path=' + r.path.join('-') : '')
          + (r.stamp != null ? ',stamp=' + r.stamp : '') + ',before=' + r.before + ',mhz=' + at.freq });
    }
    // A reading again, by another path (each PDU is relayed along several):
    // not a reading, but the burst's list names what it repeats.
    const again = out.receptions.filter(rx => rx.alert_id != null && rx.detail && rx.detail.duplicate && !rx.detail.test);
    m.a2Repeats = again.length;
    // The transmitters the frames came from; self: reporting its own sensors.
    const from = new Map();
    for (const rx of out.receptions) if (rx.detail && rx.detail.source != null) {
      from.set(rx.detail.source, from.get(rx.detail.source) || rx.detail.kind === 'self-report');
    }
    m.a2From = [...from].slice(0, 4).map(([id, self]) => (self ? { id, self: true } : { id }));
    m.alert2Copies = again.slice(0, 4).map(rx => ({ aid: String(rx.alert_id), raw: rx.value_raw }));
    for (const rx of out.receptions) {
      this.agent.deviceReception(this, Object.assign({ protocol: 'alert2', level_dbfs: at.level, ts: at.ts }, rx,
        { detail: Object.assign({ fmt: 'ALERT2', nf_dbfs: at.nf, snr_db: at.snr, freq_mhz: at.freq }, rx.detail) }));
    }
    return res.frames.length;
  }

  // What report_ingest_point is told about this receiver (agent.describe()).
  detail() {
    const st = this.stick, c = st.cfg(), s = this.spec || { freqHz: c.freqHz, format: c.format };
    const d = { via: 'USB', freq_mhz: +(s.freqHz / 1e6).toFixed(4), format: s.format, sample_rate: c.sampleRate };
    if (st.channels.length > 1) { d.channel = this.k; d.channels = st.channels.length; d.center_mhz = +(c.centerHz / 1e6).toFixed(4); }
    if (st.tuner) d.tuner = st.tuner;
    if (st.model) d.model = st.model;
    if (st.stick.serial) d.serial = st.stick.serial;
    if (st.stick.busPath) d.usb_port = st.stick.busPath;
    return d;
  }

  status(plugged) {
    const lv = this.level, s = this.spec;
    return {
      k: this.k, id: this.id, key: this.key, name: this.name(), pointId: this.point.pointId, state: this.state(),
      freqHz: s.freqHz, format: s.format, offsetHz: s.offsetHz, inBand: s.inBand, why: s.why || null, recording: s.inBand && this.stick.recording(s),
      level: lv && plugged && s.inBand ? { chDb: round(lv.chDb), nfDb: round(lv.nfDb), open: lv.open } : null,
      busy: this.busy != null && plugged ? round(this.busy, 3) : null,
      counts: this.counts, lastDecode: this.lastDecode, lastBurst: this.lastBurst,
      alert2: this.counts.alert2 || this.counts.alert2Bad ? this.alert2.status() : null,
    };
  }
}

class SdrSession extends EventEmitter {
  // stick: from scan.js, with its key; absent: a stick remembered, not plugged in.
  constructor(agent, stick, opts) {
    super();
    this.agent = agent;
    this.stick = stick;
    this.key = stick.key;
    this.kind = 'sdr';
    this.protocol = 'alert';
    this.point = agent.state.pointFor(this.key, 'sdr');
    this.log = agent.log.child('sdr' + this.point.n);
    this.tuneHelp = new TuneHelp();   // the ppm and gain to suggest
    this.state = opts && opts.absent ? 'unplugged' : 'starting';
    this.proc = null;
    this.channels = [];         // SdrChannel, one per channel: the receivers
    this.attachedAll = false;   // plugged in: its channels' MegaNet receivers are registered
    this.pointsSeen = new Set();
    this.restarts = 0;
    this.backoff = 2000;
    this.lastData = 0;
    this.bytesIn = 0;
    this.bytesPerSec = 0;
    this.stderr = [];
    this.tuner = null;
    this.model = null;
    this.spectrum = null; this.peaks = null;
    this.counts = { restarts: 0 };
    this.stopped = !!(opts && opts.absent);
    this.timer = null;
    this.watch = null;
    this.startedAt = 0;
    this.sel = null;            // how rtl_sdr was pointed at the stick: { arg, index, how }
    this.checked = null;        // true: seen to have opened this stick; false: could not tell
    this.usingIndex = null;     // the device number rtl_sdr said it used
    this.listing = null;        // rtl_sdr's device list, as it prints it
    this.avoid = new Set();     // device numbers just found busy (another stick's)
    this.openFailed = false;
    this.reopen = null;         // why rtl_sdr is being closed to be opened again at once
    this.retargets = 0;
    this.tuned = '';            // the tuner settings rtl_sdr runs with
    this.at = null;             // where it is tuned: { sampleRate, centerHz }, kept while it holds the channels
    this.bias = null;           // the bias tee as rtl_biast last left it: true, false; null: never switched
    this.biasing = null;        // the rtl_biast running
    this.biasLater = false;     // to switch once this stick's device number is known
    this.biasError = null;      // why it could not be switched
    this.syncChannels(this.cfg());
  }

  // This stick's own settings: its entry in receivers.sdrDevices, by key — or,
  // as 0.4 wrote them, by serial alone (shared by every stick with it).
  own() {
    const list = this.agent.config.get().receivers.sdrDevices || [];
    return list.find(d => d.key === this.key) || list.find(d => !d.key && d.serial && d.serial === this.stick.serial) || null;
  }

  // The settings for this stick: the shared SDR block, then its own; and the
  // plan for its channels (web/sdr-plan.js): the window — the narrowest that
  // holds them within the narrowest and widest allowed, or the one set —
  // where to tune, and each channel's offset from there.
  cfg() {
    const all = this.agent.config.get().receivers;
    const own = this.own() || {};
    const c = Object.assign({}, all.sdr);
    for (const f of STICK_FIELDS) if (own[f] !== undefined) c[f] = own[f];
    c.tune = plan(channelsOf(c, null), { sampleRate: c.sampleRate, minRate: c.sampleRateMin, maxRate: c.sampleRateMax, offsetHz: c.offsetHz, prefer: this.at });
    c.sampleRate = c.tune.sampleRate;
    c.centerHz = c.tune.centerHz;
    if (!c.offsetHz) c.offsetHz = c.sampleRate / 4;
    return c;
  }

  // On, unless the stick is turned off, or RTL-SDR sticks are.
  on() { return this.cfg().enabled !== false && this.agent.config.get().receivers.sdr.enabled !== false; }

  name() {
    const own = this.own();
    return (own && own.name) || 'RTL-SDR' + (this.point.n > 1 ? ' ' + this.point.n : '');
  }

  // ── channels ─────────────────────────────────────────────────────────────

  // The channels as the settings now have them: new ones made, gone ones
  // closed and their MegaNet receivers stood down, each given its place in the
  // plan. The stick's own channel moved to another frequency starts its
  // counts again. No decoders are started here: spawnWorkers() does that for
  // a stick that is running. → whether anything changed.
  syncChannels(c) {
    const want = c.tune.channels;
    const times = new Map();
    const ids = want.map((spec, i) => {
      if (i === 0) return '';
      const f = mhz(spec.freqHz), n = (times.get(f) || 0) + 1;
      times.set(f, n);
      return n > 1 ? f + '-' + n : f;
    });
    const had = new Map(this.channels.map(ch => [ch.id, ch]));
    const next = ids.map(id => had.get(id) || new SdrChannel(this, id));
    let changed = next.length !== this.channels.length || next.some((ch, i) => ch !== this.channels[i]);
    for (const ch of this.channels) {
      if (next.includes(ch)) continue;
      ch.close();
      this.standDown(ch);
      ch.log.info('channel ' + mhz(ch.spec.freqHz) + ' MHz removed');
    }
    this.channels = next;
    next.forEach((ch, i) => {
      const spec = want[i], was = ch.spec;
      ch.k = i + 1;
      if (was && was.freqHz !== spec.freqHz) ch.blank();
      if (was && (was.freqHz !== spec.freqHz || was.offsetHz !== spec.offsetHz || was.inBand !== spec.inBand || was.format !== spec.format)) changed = true;
      if (!was || was.offsetHz !== spec.offsetHz) ch.moved = true;
      ch.spec = spec;
      if (!spec.inBand) { ch.close(); this.standDown(ch); }
      else if (this.attachedAll && !ch.attached) this.attachOne(ch);
    });
    if (changed) {
      for (const ch of next) {
        if (!ch.spec.inBand) ch.log.warn(mhz(ch.spec.freqHz) + ' MHz is not decoded: ' + whyNot(ch.spec, c.tune));
      }
    }
    return changed;
  }

  // Decoders for the channels that have none, on a stick that is running.
  spawnWorkers() {
    if (this.stopped || this.state === 'disabled' || this.state === 'unplugged') return;
    const c = this.cfg();
    const audio = this.audioOn();
    for (const ch of this.channels) {
      if (!ch.spec.inBand || ch.worker) continue;
      ch.spawn(this.dspCfg(c, ch.spec, ch), audio);
      ch.moved = false;
    }
  }

  audioOn() { return !!(this.agent.audio && ['auto', 'live'].includes(this.agent.audio.mode())); }

  // ch: the channel it is for. Only the stick's spectrum source works out a
  // spectrum (specHz 0 for the rest: the same slice, a sixth of a channel's
  // work between bursts); spectrumSource() moves it if that channel goes.
  dspCfg(c, spec, ch) {
    return { deviceRate: c.sampleRate, channelOffsetHz: spec.offsetHz, format: spec.format, gate: c.gate !== false,
      squelchDb: c.squelchDb, minVotes: c.minVotes, minVotesCrc: c.minVotesCrc, record: this.recording(spec), alert2: c.alert2 !== false,
      // The decoder (lean 2 is light) and what compare checks it against.
      lean: c.decoder === 'full' || c.decoder === 'compare' ? false : c.decoder === 'light' ? 2 : true,
      compare: c.decoder === 'compare' || c.decoder === 'compare-light', compareLean: c.decoder === 'compare-light' ? 2 : true,
      watch: c.watch || 'always',
      // 5 s of decode ring (a 3 s burst and its margins need 3.8) and no bytes
      // for the website's "capture IQ", which nothing here asks for: 10 MB less a channel.
      ringS: 5, capture: false,
      specHz: !ch || ch === this.spectrumSource() ? 1 : 0 };
  }

  // The channel whose spectrum is the stick's: the first in band.
  spectrumSource() { return this.channels.find(x => x.spec && x.spec.inBand) || null; }

  // Its bursts kept as IQ (lib/recorder.js, receivers.record)?
  recording(spec) { return !!(this.agent.recorder && this.agent.recorder.wants(spec.freqHz)); }

  // Plugged in: each channel's MegaNet receiver registered (the manager calls
  // these as the stick comes and goes).
  attach() {
    this.attachedAll = true;
    for (const ch of this.channels) if (ch.spec.inBand && !ch.attached) this.attachOne(ch);
  }
  detach() {
    this.attachedAll = false;
    for (const ch of this.channels) this.standDown(ch);
  }
  attachOne(ch) {
    ch.attached = true;
    this.pointsSeen.add(ch.point.pointId);
    this.agent.deviceAttached(ch);
  }
  standDown(ch) {
    if (!ch.attached) return;
    ch.attached = false;
    this.agent.deviceDetached(ch);
  }

  // Every MegaNet receiver id this stick has had — to forget them all with it.
  pointIds() { return [...new Set([...this.pointsSeen, ...this.channels.map(ch => ch.point.pointId)])]; }

  // The stick as one receiver, where one is wanted (checking a token): its first channel.
  detail() { return this.channels[0].detail(); }

  // ── rtl_sdr ──────────────────────────────────────────────────────────────

  start() {
    this.stopped = false;
    if (!this.on()) { this.state = 'disabled'; return; }
    const c = this.cfg();
    this.syncChannels(c);
    if (this.state === 'disabled' || this.state === 'unplugged' || this.state === 'stopped') this.state = 'starting';
    this.spawnWorkers();
    // Stopped a moment ago and its rtl_sdr still closing: open again once it has.
    if (this.proc) this.reopen = 'restart';
    this.launch();
    clearInterval(this.watch);
    this.watch = setInterval(() => { this.checkStall(); for (const ch of this.channels) ch.sampleBusy(); }, 2000);
  }

  args(c, dev) {
    const a = ['-d', dev, '-f', String(c.centerHz), '-s', String(c.sampleRate)];
    if (c.gainDb != null) a.push('-g', String(c.gainDb));
    if (c.ppm) a.push('-p', String(Math.round(c.ppm)));
    a.push('-b', String(c.sampleRate >= 900000 ? 65536 : 16384), '-');
    return a;
  }

  // What rtl_sdr is told, but which stick, and the bias tee (rtl_biast's,
  // switched while nothing holds the stick): when it changes, rtl_sdr restarts.
  tunerKey(c) { return this.args(c, '').join(' ') + (c.biasTee ? ' +bias' : ''); }

  launch() {
    if (this.stopped || this.proc || this.biasing) return;
    const c = this.cfg();
    const rtl = this.agent.devices && this.agent.devices.rtl;
    this.sel = rtl ? rtl.choose(this.stick, this.avoid) : { arg: '0', index: 0, how: 'only' };
    this.state = 'starting';
    const want = !!c.biasTee;
    const switching = want || this.bias === true;
    this.biasLater = switching && this.sel.how === 'guess';
    if (!switching) this.biasError = null;
    if (!switching || this.biasLater) { this.open(c); return; }
    this.switchBias(want, () => {
      if (this.stopped || this.proc) return;
      const now = this.cfg();
      // Turned on or off while rtl_biast ran: once more, the other way.
      if (!!now.biasTee !== want) { this.launch(); return; }
      this.open(now);
    });
  }

  // rtl_biast -d <the stick> -b 1|0, then `then` — whatever it answers.
  switchBias(on, then) {
    const say = (why) => {
      const msg = 'the bias tee could not be switched ' + (on ? 'on' : 'off') + ' — ' + why;
      if (msg !== this.biasError) this.log.error(msg + (on ? '; receiving without it' : ''));
      this.biasError = msg;
    };
    let p, tail = '', timer = null;
    const done = (code, why) => {
      if (this.biasing !== p) return;
      this.biasing = null;
      clearTimeout(timer);
      if (code === 0) {
        if (this.bias !== on || this.biasError) this.log.info('bias tee ' + (on ? 'on' : 'off'));
        this.bias = on; this.biasError = null;
      } else say(why || 'rtl_biast exit ' + code + (tail.trim() ? ': ' + tail.trim().split(/\r?\n/).pop() : ''));
      then();
    };
    try { p = spawn('rtl_biast', ['-d', this.sel.arg, '-b', on ? '1' : '0'], { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { say(e.message); then(); return; }
    this.biasing = p;
    p.stderr.on('data', (d) => { tail = (tail + d).slice(-500); });
    p.on('error', (e) => done(-1, e.code === 'ENOENT' ? 'rtl_biast is not installed (apt install rtl-sdr)' : e.message));
    p.on('close', (code, sig) => done(code, sig ? 'rtl_biast stopped (' + sig + ')' : null));
    timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} }, BIAST_MS);
  }

  // rtl_sdr, on the stick launch() chose.
  open(c) {
    const args = this.args(c, this.sel.arg);
    this.tuned = this.tunerKey(c);
    this.at = { sampleRate: c.sampleRate, centerHz: c.centerHz };
    this.bytesPerSec = c.sampleRate * 2;
    this.stderr = [];
    this.listing = null; this.usingIndex = null; this.openFailed = false; this.checked = null;
    this.startedAt = Date.now();
    this.lastData = Date.now();
    this.bytesIn = 0;
    const audio = this.audioOn();
    for (const ch of this.channels) {
      if (!ch.worker) continue;
      ch.post({ type: 'reset' });
      ch.post({ type: 'config', cfg: Object.assign(this.dspCfg(c, ch.spec, ch), { audio }) });
      ch.moved = false;
    }
    let p;
    try { p = spawn('rtl_sdr', args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { this.exited(null, e.message); return; }
    this.proc = p;
    const heard = c.tune.channels.filter(ch => ch.inBand);
    this.log.info('rtl_sdr ' + args.join(' ') + '  (' + (heard.length > 1
      ? heard.length + ' channels: ' + heard.map(ch => mhz(ch.freqHz) + ' ' + FORMAT_SHORT[ch.format]).join(', ') + ' MHz'
      : 'channel ' + (c.freqHz / 1e6).toFixed(4) + ' MHz, ' + c.format)
      + (c.tune.capped ? '; ' + width(c.sampleRate) + ', the widest window allowed — ' + (c.tune.channels.length - heard.length) + ' not in it'
        : c.tune.auto ? '; ' + width(c.sampleRate) + (c.tune.needs && c.sampleRate > c.tune.needs ? ', the narrowest window allowed' : ', the narrowest window that holds ' + (heard.length > 1 ? 'them' : 'it'))
        : '; a ' + width(c.sampleRate) + ' window, as set' + (heard.length < c.tune.channels.length ? ' — ' + (c.tune.channels.length - heard.length) + ' not in it' : ''))
      + (c.biasTee ? '; bias tee ' + (this.bias ? 'on' : this.biasLater ? 'on once this stick is known' : 'NOT on') : '')
      + (this.sel.how === 'only' ? '' : '; the stick in USB port ' + this.stick.busPath) + ')');
    p.stdout.on('data', (buf) => this.onIq(buf));
    p.stderr.on('data', (d) => this.onStderr(String(d)));
    p.on('error', (e) => { this.stderr.push(e.code === 'ENOENT' ? 'rtl_sdr is not installed (apt install rtl-sdr)' : e.message); });
    p.on('close', (code, sig) => { if (this.proc === p) this.proc = null; this.exited(code, sig); });
  }

  // The stick's samples, to every channel's decoder.
  onIq(buf) {
    if (this.stopped || this.reopen) return;
    this.bytesIn += buf.length;
    this.lastData = Date.now();
    if (this.state !== 'running') {
      this.checkStick();
      if (this.reopen) return;
      this.state = 'running'; this.backoff = 2000; this.avoid.clear();
      this.log.info('receiving' + (this.tuner ? ' (' + this.tuner + ')' : ''));
      this.emit('change');
    }
    const live = this.channels.filter(ch => ch.worker);
    const limit = backlogLimit(this.bytesPerSec, this.agent.board && this.agent.board.memMb);
    for (const ch of live) ch.feed(buf, limit);
    if (this.live) this.feedLive(buf);
  }

  // rtl_sdr is streaming: is it this stick? (rtl-index.js)
  checkStick() {
    const mgr = this.agent.devices;
    if (!mgr || !mgr.rtl || !this.proc || !this.sel || this.sel.how === 'only') return;
    const index = this.usingIndex != null ? this.usingIndex : this.sel.index;
    const at = openedUsb(this.proc.pid);
    const st = at && mgr.sticks.find(s => s.busnum === at.busnum && s.devnum === at.devnum);
    // Not sure which stick it is: no volts on what may be another's antenna.
    const unsure = () => {
      if (!this.biasLater) return;
      this.biasLater = false;
      const msg = 'the bias tee could not be switched ' + (this.cfg().biasTee ? 'on' : 'off') + ' — which stick rtl_sdr device ' + index + ' is cannot be told. Give each stick its own serial: rtl_eeprom -d <n> -s <name>';
      if (msg !== this.biasError) this.log.error(msg);
      this.biasError = msg;
    };
    if (!st) { this.checked = false; unsure(); return; }       // cannot tell: trust the choice
    if (index != null) mgr.rtl.learn(index, st.busPath);
    if (st.busPath === this.stick.busPath) {
      this.checked = true; this.retargets = 0;
      // Its bias tee waited for this: rtl_sdr closed, rtl_biast run on the number now known, rtl_sdr opened again.
      if (this.biasLater) { this.biasLater = false; this.reopen = 'bias'; try { this.proc.kill('SIGTERM'); } catch (_) {} }
      return;
    }
    if (++this.retargets > MAX_RETARGETS) {
      this.checked = false;
      this.log.error('rtl_sdr keeps opening the stick in USB port ' + st.busPath + ' instead of this one (' + this.stick.busPath + '); using it. Give each stick its own serial: rtl_eeprom -d <n> -s <name>');
      unsure();
      return;
    }
    this.log.warn('rtl_sdr device ' + index + ' is the stick in USB port ' + st.busPath + ', not this one (' + this.stick.busPath + ') — reopening');
    this.reopen = 'retarget';
    try { this.proc.kill('SIGTERM'); } catch (_) {}
  }

  onStderr(s) {
    for (const line of s.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      this.stderr.push(t);
      if (this.stderr.length > 30) this.stderr.shift();
      let m;
      if (/^Found \d+ device\(s\)/.test(t)) { this.listing = []; continue; }
      if (this.listing && (m = /^(\d+):\s+(.*)$/.exec(t))) { this.listing.push({ index: Number(m[1]), text: m[2].trim() }); continue; }
      if ((m = /^Found (.+) tuner/.exec(t))) this.tuner = m[1];
      if (/Blog V4/i.test(t)) this.model = 'RTL-SDR Blog V4';
      if ((m = /^Using device (\d+): (.+)$/.exec(t))) {
        this.usingIndex = Number(m[1]);
        this.model = this.model || m[2];
        const rtl = this.agent.devices && this.agent.devices.rtl;
        if (rtl && this.listing) rtl.listing(this.listing);
        this.listing = null;
      }
      if (/usb_claim_interface error|Failed to open rtlsdr device/i.test(t)) this.openFailed = true;
      // A guessed device number is often another stick of ours, held by its own rtl_sdr.
      const guessing = this.sel && this.sel.how === 'guess';
      if (/Kernel driver is active/i.test(t) || (!guessing && /usb_claim_interface error/i.test(t))) this.log.warn('the stick is held by another driver or program — is the DVB-T module blacklisted, or rtl_tcp/SDR++ running?');
    }
  }

  exited(code, sig) {
    clearTimeout(this.timer);
    if (this.stopped) { if (['running', 'starting', 'restarting'].includes(this.state)) this.state = 'stopped'; this.reopen = null; return; }
    // Closed on purpose, to open again at once: the wrong stick, new tuner settings, Restart.
    if (this.reopen) {
      this.reopen = null;
      this.state = 'starting';
      this.timer = setTimeout(() => this.launch(), 300);
      this.emit('change');
      return;
    }
    // A guessed device number that was busy is most likely another of our
    // sticks: try the next number at once, before backing off.
    const sticks = this.agent.devices ? this.agent.devices.sticks.length : 1;
    if (this.openFailed && this.sel && this.sel.how === 'guess') {
      this.avoid.add(this.sel.index);
      if (this.avoid.size < sticks) {
        this.state = 'starting';
        this.log.info('rtl_sdr device ' + this.sel.index + ' is in use (another stick, most likely) — trying another');
        this.timer = setTimeout(() => this.launch(), 1000);
        return;
      }
      this.avoid.clear();
    }
    const tail = this.stderr.slice(-3).join(' | ');
    this.state = 'restarting';
    this.counts.restarts++;
    this.log.warn('rtl_sdr stopped (' + (sig || 'exit ' + code) + ')' + (tail ? ': ' + tail : '') + ' — restarting in ' + Math.round(this.backoff / 1000) + ' s');
    this.emit('change');
    this.timer = setTimeout(() => this.launch(), this.backoff);
    this.backoff = Math.min(30000, this.backoff * 2);
  }

  checkStall() {
    if (this.proc && Date.now() - this.lastData > STALL_MS) {
      this.log.warn('no samples for ' + Math.round(STALL_MS / 1000) + ' s — restarting rtl_sdr');
      this.lastData = Date.now();
      try { this.proc.kill('SIGKILL'); } catch (_) {}
    }
  }

  // How far behind the air a channel's decoder is, ms: what it has been sent
  // and not yet read. A burst decode holds it up for seconds on a Pi, and what
  // it says next is that old; the live trace is not (0.44).
  behind(ch) { return this.bytesPerSec ? Math.round(ch.backlog / this.bytesPerSec * 1000) : 0; }

  // From one channel's decoder.
  onWorker(ch, m) {
    if (m.type === 'fed') { ch.backlog = Math.max(0, ch.backlog - m.bytes); return; }
    if (m.type === 'level') { ch.level = m.level; return; }
    // The whole slice is the same for every channel: drawn from the first.
    if (m.type === 'spectrum') {
      if (ch === this.spectrumSource()) {
        // The close-up's fine looks (0.32): the last two kept, so the page,
        // which asks every 2 s, misses none of them.
        if (m.peak) {
          this.peaks = [this.peaks && this.peaks.length ? this.peaks[this.peaks.length - 1] : null, m.peak].filter(Boolean);
          this.peakTs = [this.peakTs && this.peakTs.length ? this.peakTs[this.peakTs.length - 1] : null, Date.now() - this.behind(ch)].slice(-this.peaks.length);
        }
        this.spectrum = m; this.holdSpectrum(m);
      }
      return;
    }
    if (m.type === 'audio') { this.agent.audio && this.agent.audio.live(m.pcm, m.rate); return; }
    if (m.type === 'error') { ch.log.error('decoder: ' + m.message); return; }
    if (m.type === 'recording') { if (this.agent.recorder) this.agent.recorder.save(ch, m); return; }
    if (m.type === 'burst') {
      ch.counts.bursts++;
      const peak = round(m.peakDb), nf = round(m.nfDb);
      ch.lastBurst = { t: Date.now(), ms: m.ms, peakDb: peak, nfDb: nf, snrDb: peak != null && nf != null ? round(peak - nf) : null };
      this.tuneHelp.burst(peak, this.cfg().gainDb);
      // endT: when it ended on the air, for its place on the close-up waterfall.
      this.agent.deviceEvent(ch, 'burst', { ms: m.ms, peakDb: m.peakDb, nfDb: m.nfDb, endT: Date.now() - this.behind(ch) - CLOSE_MS });
      return;
    }
    if (m.type === 'watchCheck') { ch.onWatchCheck(m); return; }
    if (m.type === 'decode') ch.onDecode(m);
  }

  // The dashboard's close-up (0.32): the fine looks over the stick's in-band
  // channels and ZOOM_PAD_HZ either side, the strongest of the last two, a
  // bin about 500 Hz. { lo, binHz, db, looks } — lo the first bin's centre;
  // looks, the two apart, oldest first: [{ t, db }], t when the second it
  // covers ended, so the page can draw a row a second (0.41).
  zoomSpectrum(c) {
    const ps = this.peaks;
    if (!ps || !ps.length) return null;
    const N = ps[ps.length - 1].length, cut = this.zoomCut(c, N, this.spectrum.rate);
    if (!cut) return null;
    const { i0, i1, lo, binHz } = cut;
    const db = new Array(i1 - i0 + 1);
    for (let i = i0; i <= i1; i++) {
      let mx = -200;
      for (const p of ps) if (p.length === N && p[i] > mx) mx = p[i];
      db[i - i0] = Math.round(mx * 10) / 10;
    }
    const looks = [];
    ps.forEach((p, k) => {
      const t = (this.peakTs || [])[k];
      if (t && p.length === N) looks.push({ t, db: Array.from(p.slice(i0, i1 + 1), v => Math.round(Math.max(-200, v) * 2) / 2) });
    });
    return { lo, binHz, db, looks };
  }

  // Which of N fine bins across the stick's window the close-up shows: { i0, i1, lo, binHz } or null.
  zoomCut(c, N, rate) {
    const chs = this.channels.filter(ch => ch.spec.inBand).map(ch => ch.spec.freqHz);
    if (!chs.length) return null;
    const binHz = rate / N, start = c.centerHz - rate / 2;
    const i0 = Math.max(0, Math.floor((Math.min(...chs) - ZOOM_PAD_HZ - start) / binHz));
    const i1 = Math.min(N - 1, Math.ceil((Math.max(...chs) + ZOOM_PAD_HZ - start) / binHz));
    return i1 > i0 ? { i0, i1, lo: start + i0 * binHz, binHz } : null;
  }

  // A page is showing the close-up: its trace, live, for the next few seconds
  // (lib/web/server.js asks again at each tick). → how many times a second.
  askLive() {
    if (this.state !== 'running' || !this.spectrumSource()) return 0;
    const now = Date.now(), half = backlogLimit(this.bytesPerSec, this.agent.board && this.agent.board.memMb) / 2;
    if (this.channels.some(ch => ch.backlog > half)) this.liveSlowUntil = now + LIVE_SLOW_MS;
    const hz = now < (this.liveSlowUntil || 0) ? LIVE_SLOW_HZ : LIVE_HZ;
    if (!this.live) this.live = { looks: new PeakLooks(LIVE_LOOKS_HZ), n: 0 };
    this.live.hz = hz; this.live.until = now + LIVE_LEASE_MS;
    return hz;
  }

  // The stick's samples, to the live trace: counted in samples, so its pace is
  // the air's. It stops by itself once no page has asked for a while.
  feedLive(buf) {
    const l = this.live, rate = this.bytesPerSec / 2;
    if (Date.now() > l.until || !rate) { this.live = null; return; }
    const { win, norm } = lookWindow(LIVE_FFT), every = rate / l.hz;
    l.looks.feed(buf, rate, LIVE_FFT, win);
    l.n += buf.length >> 1;
    if (l.n < every) return;
    l.n = l.n >= 2 * every ? 0 : l.n - every;
    const db = l.looks.take(norm);
    if (db) this.onLive(db, 1000 / l.hz);
  }

  // One live trace, cut to the close-up, a byte a bin in half dB over `base`:
  // the strongest over the `ms` up to `t`, the page's row of waterfall (0.44).
  onLive(db, ms) {
    const c = this.cfg(), cut = this.zoomCut(c, db.length, c.sampleRate);
    if (!cut) return;
    let base = Infinity;
    for (let i = cut.i0; i <= cut.i1; i++) if (db[i] < base) base = db[i];
    base = Math.max(-200, Math.floor(base));
    const bins = Buffer.alloc(cut.i1 - cut.i0 + 1);
    for (let i = 0; i < bins.length; i++) bins[i] = Math.max(0, Math.min(255, Math.round((db[cut.i0 + i] - base) * 2)));
    this.agent.emit('live-trace', { key: this.key, t: Date.now(), ms, lo: cut.lo, binHz: cut.binHz, base, bins: bins.toString('base64') });
  }

  // The slice's spectrum, the strongest each bin has been since MegaNet last
  // took it (lib/remote.js, at each check-in) — so MegaNet can draw a waterfall
  // of what the stick hears without the Pi sending more than a row a check-in.
  holdSpectrum(m) {
    const c = this.cfg(), sig = c.centerHz + ':' + m.rate + ':' + m.db.length;
    if (!this.hold || this.hold.sig !== sig) { this.hold = { sig, db: Float32Array.from(m.db), from: Date.now(), centerHz: c.centerHz, rate: m.rate }; return; }
    const h = this.hold.db;
    for (let i = 0; i < h.length; i++) if (m.db[i] > h[i]) h[i] = m.db[i];
  }

  // That row, and a fresh start: { key, center_hz, rate, span_s, floor_db,
  // bins } — bins base64, a byte a bin, half-dB steps over the row's floor (its
  // quietest fifth), 0 to 127.5 dB. null with nothing held.
  takeSpectrum() {
    const h = this.hold;
    if (!h || this.state !== 'running') { this.hold = null; return null; }
    this.hold = null;
    const sorted = Array.from(h.db).sort((a, b) => a - b), floor = sorted[Math.floor(sorted.length / 5)];
    const bins = Buffer.alloc(h.db.length);
    for (let i = 0; i < h.db.length; i++) bins[i] = Math.max(0, Math.min(255, Math.round((h.db[i] - floor) * 2)));
    return { key: String(this.key).slice(-80), center_hz: h.centerHz, rate: h.rate, span_s: Math.max(1, Math.round((Date.now() - h.from) / 1000)),
      floor_db: Math.round(floor * 10) / 10, bins: bins.toString('base64') };
  }

  // Settings changed. Format and squelch go to the decoders as they are, and
  // a channel added or removed starts or stops its decoder; where to tune,
  // the rate, gain, ppm and bias tee are the tuner's, and restart rtl_sdr —
  // this stick's only, and only when they changed for it.
  reconfigure() {
    if (this.state === 'unplugged') { this.syncChannels(this.cfg()); return; }
    if (!this.on()) {
      if (this.state !== 'disabled') { this.stop(); this.state = 'disabled'; this.log.info('turned off'); this.emit('change'); }
      return;
    }
    if (this.stopped || this.state === 'disabled') { this.log.info('turned on'); this.start(); this.emit('change'); return; }
    const c = this.cfg();
    const changed = this.syncChannels(c);
    this.spawnWorkers();
    const retune = this.tunerKey(c) !== this.tuned;
    if (changed) this.emit('change');
    if (retune) {
      // The decoders finish what they hold as they were; launch() starts each
      // afresh at its new offset once rtl_sdr is tuned to match.
      if (this.proc) { this.log.info('new tuner settings — restarting rtl_sdr'); this.reopen = 'settings'; try { this.proc.kill('SIGTERM'); } catch (_) {} }
      return;
    }
    const audio = this.audioOn();
    for (const ch of this.channels) {
      if (!ch.worker) continue;
      // A channel moved under a running rtl_sdr: what its decoder holds is another frequency's.
      if (ch.moved) ch.post({ type: 'reset' });
      ch.moved = false;
      ch.post({ type: 'config', cfg: Object.assign(this.dspCfg(c, ch.spec, ch), { audio }) });
    }
  }

  loadNow(plugged) {
    const b = this.channels.map(ch => ch.busy).filter(v => v != null);
    return plugged && b.length ? { cores: round(b.reduce((a, v) => a + v, 0), 3), most: round(Math.max(...b), 3), decoders: b.length } : null;
  }

  // The Restart button: rtl_sdr closed and opened again now.
  restart() {
    if (this.state === 'unplugged') return;
    clearTimeout(this.timer);
    this.backoff = 2000; this.avoid.clear(); this.retargets = 0;
    if (this.stopped || this.state === 'disabled') { this.start(); return; }
    if (this.proc) { this.log.info('restarting rtl_sdr'); this.reopen = 'restart'; try { this.proc.kill('SIGTERM'); } catch (_) {} return; }
    this.launch();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer); clearInterval(this.watch);
    if (this.proc) { try { this.proc.kill('SIGTERM'); } catch (_) {} }
    for (const ch of this.channels) ch.close();
    this.state = 'stopped';
  }

  status() {
    const c = this.cfg();
    const st = this.stick;
    const own = this.own() || {};
    const info = this.agent.state.sdrInfo(this.key);
    const plugged = this.state !== 'unplugged';
    const first = this.channels[0];
    const lv = first && first.level;
    // The stick's counts are its channels' together.
    // Every key added up below starts at 0: one missing comes out NaN, which a
    // check-in sends as null (0.18–0.19.0: the between-bursts check never showed).
    const counts = { bursts: 0, decodes: 0, shadows: 0, undecoded: 0, restarts: this.counts.restarts, dropped: 0, alert2: 0, alert2Bad: 0, copies: 0, compared: 0, differ: 0, msFull: 0, msLean: 0,
      watchBoth: 0, watchOnlyAlways: 0, watchOnlyWatch: 0, watchMsAlways: 0, watchMsWatch: 0, watchAwake: 0, watchSamples: 0 };
    for (const ch of this.channels) for (const k of ['bursts', 'decodes', 'shadows', 'undecoded', 'dropped', 'alert2', 'alert2Bad', 'copies', 'compared', 'differ', 'msFull', 'msLean',
      'watchBoth', 'watchOnlyAlways', 'watchOnlyWatch', 'watchMsAlways', 'watchMsWatch', 'watchAwake', 'watchSamples']) counts[k] += ch.counts[k] || 0;
    counts.comparePair = (this.channels.find(ch => ch.counts.comparePair) || { counts: {} }).counts.comparePair || null;
    const latest = (f) => this.channels.map(ch => ch[f]).filter(Boolean).sort((a, b) => b.t - a.t)[0] || null;
    return {
      key: this.key, kind: 'sdr', name: this.name(), n: this.point.n, pointId: this.point.pointId, state: this.state, protocol: 'alert',
      present: plugged, lastSeen: info && info.lastSeen ? Date.parse(info.lastSeen) : null, enabled: this.on(),
      device: { serial: st.serial, product: st.product, manufacturer: st.manufacturer, usb: st.vid + ':' + st.pid, port: st.busPath, index: st.index != null ? st.index : null },
      opened: this.sel && plugged ? { arg: this.sel.arg, index: this.usingIndex != null ? this.usingIndex : this.sel.index, how: this.sel.how, checked: this.checked } : null,
      own: STICK_FIELDS.filter(f => own[f] !== undefined).concat(own.name ? ['name'] : []),
      tuner: this.tuner, model: this.model,
      freqHz: c.freqHz, sampleRate: c.sampleRate, centerHz: c.centerHz, gainDb: c.gainDb, squelchDb: c.squelchDb, format: c.format, ppm: c.ppm, biasTee: !!c.biasTee,
      biasOn: plugged && this.bias === true, error: plugged ? this.biasError : null,
      tune: { auto: c.tune.auto, needs: c.tune.needs, minRate: c.tune.minRate, maxRate: c.tune.maxRate, capped: c.tune.capped,
        lowHz: c.tune.lowHz, highHz: c.tune.highHz, dcHz: c.tune.dcHz, mirrorHz: c.tune.mirrorHz },
      channels: this.channels.map(ch => ch.status(plugged)),
      level: lv && plugged ? { dbfs: round(lv.dbfs), clipPct: round(lv.clipPct, 2), chDb: round(lv.chDb), nfDb: round(lv.nfDb), open: lv.open } : null,
      spectrum: this.spectrum && plugged ? { db: this.spectrum.db, rate: this.spectrum.rate, centerHz: c.centerHz, channelHz: c.freqHz,
        channelsHz: this.channels.filter(ch => ch.spec.inBand).map(ch => ch.spec.freqHz), zoom: this.zoomSpectrum(c) } : null,
      counts, lastDecode: latest('lastDecode'), lastBurst: latest('lastBurst'), stderr: this.stderr.slice(-5),
      tuneHelp: plugged ? this.tuneHelp.status(c, lv) : null,
      // Its decoders together, in cores of this Pi; and the busiest of them.
      load: this.loadNow(plugged),
      rateKsps: this.startedAt && this.state === 'running' ? Math.round(this.bytesIn / 2 / Math.max(1, (Date.now() - this.startedAt) / 1000) / 1000) : 0,
      startedAt: this.startedAt || null,
    };
  }
}

// Why a channel is not decoded, for the log: its plan's reason (web/sdr-plan.js).
function whyNot(spec, tune) {
  const what = { outside: 'it is outside this stick\'s ' + width(tune.sampleRate) + ' window (' + mhz(tune.lowHz) + '–' + mhz(tune.highHz) + ' MHz' + (tune.capped ? ', the widest allowed' : '') + ')',
    spike: 'beside this stick\'s other channels it would sit on the DC spike', mirror: 'beside this stick\'s other channels another\'s mirror image would land on it' }[spec.why]
    || 'it does not fit beside this stick\'s other channels';
  return what + (tune.needs && tune.needs > tune.sampleRate ? ' — a ' + width(tune.needs) + ' window holds them all' : tune.needs ? '' : ' — no window holds them all')
    + '; or give it a stick of its own';
}

function round(v, d) { if (v == null || !Number.isFinite(v)) return null; const k = Math.pow(10, d == null ? 1 : d); return Math.round(v * k) / k; }

module.exports = { SdrSession, SdrChannel, backlogLimit };
