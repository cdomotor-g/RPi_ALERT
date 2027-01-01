'use strict';
// RPi ALERT dashboard — no framework, no CDN: it has to work on the Pi's own
// screen with no internet at all.

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KIOSK = new URLSearchParams(location.search).has('kiosk');
if (KIOSK) document.documentElement.classList.add('kiosk');

// How often the page draws what arrives. A busy stick sends bursts and
// readings several a second (an ALERT2 link alone, about one a second), and
// each used to redraw every chart and the readings table there and then: on
// the Pi's own screen that drawing cost about two of a Pi 4's four cores
// (Test Bench, October 2026) — more than all its decoders together. Now what
// arrives is drawn at most once a DRAW_MS, together: a second in a browser,
// two on the kiosk, where nobody is pointing at anything. What someone does
// (a window chosen, a tab, a resize, the pointer) still draws at once.
const DRAW_MS = KIOSK ? 2000 : 1000;

// fn, at most once every ms — the last call's arguments, in the next frame
// after the wait; .now() draws at once, and what was waiting with it.
function paced(fn, ms) {
  let queued = null, at = 0;
  const run = () => { if (!queued) return; const a = queued; queued = null; at = Date.now(); fn(...a); };
  const p = (...a) => {
    const waiting = !!queued;
    queued = a;
    if (!waiting) setTimeout(() => requestAnimationFrame(run), Math.max(0, at + ms - Date.now()));
  };
  p.now = (...a) => { queued = null; at = Date.now(); fn(...a); };
  return p;
}

const S = { status: null, config: null, readings: [], bursts: [], logLines: [], tab: 'dash', sse: null };

// ── API ─────────────────────────────────────────────────────────────────────

async function api(path, opts) {
  opts = opts || {};
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  const res = await fetch(path, init);
  let body = null;
  try { body = await res.json(); } catch (_) {}
  if (res.status === 401 && body && body.login) { if (body.all) S.loginAll = true; askLogin(body.all); throw new Error('log in first'); }
  if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
  return body;
}

function flash(form, msg, ok) {
  const el = form.querySelector('.status');
  if (!el) return;
  el.textContent = msg; el.className = 'status small ' + (ok ? 'ok' : 'bad');
  if (ok) setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 4000);
}

// ── formatting ──────────────────────────────────────────────────────────────

function hhmmss(t) { return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
function ago(ms) {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 5) return 'just now';
  return s < 60 ? s + ' s ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago';
}
// receivers.sdr.decoder 'compare': how the lean decoder has done against the full one.
// 'compare-light' (0.19): how the light decoder has done against lean.
function compareText(c) {
  const pct = c.msFull ? Math.round(c.msLean / c.msFull * 100) : null;
  const [hv, lt] = c.comparePair === 'lean-light' ? ['lean', 'light'] : ['the full decoder', 'lean'];
  return c.compared + ' burst' + (c.compared === 1 ? '' : 's') + ' decoded both ways: '
    + (c.differ ? c.differ + ' read differently (the log has them)' : 'all read the same')
    + (pct != null ? ' · ' + lt + ' took ' + pct + '% of ' + hv + '\'s time' : '');
}
// receivers.sdr.watch 'check': how filtering only around bursts has done beside filtering always.
function watchText(c) {
  const awake = c.watchSamples ? Math.round(c.watchAwake / c.watchSamples * 100) : null;
  const pct = c.watchMsAlways ? Math.round(c.watchMsWatch / c.watchMsAlways * 100) : null;
  return c.watchBoth + ' reading' + (c.watchBoth === 1 ? '' : 's') + ' both ways'
    + (c.watchOnlyAlways || c.watchOnlyWatch ? ', ' + c.watchOnlyAlways + ' only filtering always, ' + c.watchOnlyWatch + ' only around bursts (the log has them)' : ', none only one way')
    + (awake != null ? ' · awake ' + awake + '% of the time' : '') + (pct != null ? ' · ' + pct + '% of the work' : '');
}
function protoTag(p) { return '<span class="proto ' + (p === 'alert2' ? 'alert2' : 'alert') + '">' + (p === 'alert2' ? 'ALERT2' : 'ALERT') + '</span>'; }
function stateLabel(s) {
  return { running: 'receiving', identifying: 'identifying…', opening: 'opening…', starting: 'starting…', disconnected: 'reconnecting…',
    unplugged: 'unplugged', restarting: 'restarting…', error: 'error', ignored: 'ignored', disabled: 'off', stopped: 'stopped', 'out-of-band': 'not decoded' }[s] || s;
}
const FORMAT_NAMES = { BINARY: 'ALERT Binary', ENHANCED_IFLOWS: 'Enhanced iFLOWS', ASCII: 'ALERT ASCII' };

// ── drawing without undoing ─────────────────────────────────────────────────
// The page redraws every two seconds. An element is only rewritten when what
// it shows has changed, and rows of inputs are kept, one per key, so a button
// is not replaced between press and release and typing is not undone.

const drawn = new WeakMap();
function setHtml(el, html) { if (el && drawn.get(el) !== html) { el.innerHTML = html; drawn.set(el, html); } }

// box: the container; items: what to show; o: { key(item), cls (the rows'
// class), make (a new row's HTML), fill(row, item) when made or with force,
// update(row, item) every time, empty (HTML while there are none) }.
function keyedRows(box, items, o) {
  if (!box) return;
  if (!items.length) { if (!box.querySelector(':scope > .none')) box.innerHTML = o.empty; return; }
  const none = box.querySelector(':scope > .none');
  if (none) none.remove();
  const rows = new Map($$(':scope > .' + o.cls.split(' ').pop(), box).map(r => [r.dataset.key, r]));
  items.forEach((it, i) => {
    const k = o.key(it);
    let row = rows.get(k);
    const made = !row;
    if (made) { row = document.createElement('div'); row.className = o.cls; row.dataset.key = k; row.innerHTML = o.make; }
    if ((made || o.force) && o.fill) o.fill(row, it);
    if (o.update) o.update(row, it);
    if (box.children[i] !== row) box.insertBefore(row, box.children[i] || null);
    rows.delete(k);
  });
  for (const r of rows.values()) r.remove();
}

// ── header ──────────────────────────────────────────────────────────────────

function renderHeader() {
  const s = S.status;
  if (!s) return;
  $('#name').textContent = s.name;
  const addr = (s.system.addresses || []).map(a => a.address).join(' · ');
  $('#host').textContent = s.system.hostname + '.local' + (addr ? ' · ' + addr : '') + ' · ' + (s.system.model || '');
  const m = s.meganet, tr = s.tokenRequest || {};

  const banners = [];
  const ask = '<button type="button" data-act="token-request"' + (tr.state === 'asking' ? ' disabled' : '') + '>Request a token</button>';
  // Waiting: the card on the Overview says it, larger; the other tabs get a
  // line pointing back to it.
  if (tr.state === 'pending') {
    if (S.tab !== 'dash') banners.push(['', 'Waiting for an administrator to approve this base station — code <b class="mono">'
      + esc(tr.code) + '</b>. <a href="#dash">Show the QR code</a>']);
  } else if (!m.tokenSet) banners.push(['', 'No Flood-Net ingest token yet — readings are decoded and kept here, and sent once one is set. ' + ask
    + ' <span class="dim">— an administrator approves it from their phone. Or paste one in <a href="#set-meganet">Flood-Net → Token and sending</a>.</span>']);
  if (m.tokenRefused && tr.state !== 'pending') banners.push(['bad', esc(m.lastError) + ' ' + ask.replace('Request a token', 'Request a new token') + ' <a href="#set-meganet">Flood-Net → Token and sending</a>']);
  if (s.system.power && (s.system.power.underVoltageNow || s.system.power.underVoltageSinceBoot)) banners.push(['bad', 'The Pi has seen under-voltage. A weak power supply makes USB receivers drop out — use the official supply (5 V 3 A, or 5 A for a Pi 5).']);
  // Secure by default (H-4): a password is always set. The auto-generated one
  // is shown only on this Pi's own screen (a local request), so whoever stands
  // at the kiosk can read it and hand it out or change it; the network never
  // gets it. The old "no password set" line is kept as a fallback.
  if (s.auth && s.auth.initialPassword) banners.push(['', 'This base station\'s web password is <b class="mono">' + esc(s.auth.initialPassword)
    + '</b> — other computers on the network need it to change settings. <a href="#set-security">Change it</a>.']);
  else if (s.auth && !s.auth.passwordSet && !s.auth.local) banners.push(['', 'No web page password is set, so anyone on this network can change these settings. <a href="#set-security">Set one</a>.']);
  const b = $('#banner');
  b.hidden = !banners.length;
  b.className = 'banner' + (banners.some(x => x[0] === 'bad') ? ' bad' : '');
  // Drawn again only when it says something new: it holds a button, and a
  // button replaced between press and release never sees the click.
  const html = banners.map(x => '<div>' + x[1] + '</div>').join('');
  if (b.dataset.html !== html) { b.innerHTML = html; b.dataset.html = html; }
  renderPair();
  $('#foot').textContent = 'RPi ALERT ' + s.version + ' · up ' + ago(s.system.uptimeS * 1000).replace(' ago', '') + ' · ' + s.system.os + ' · node ' + s.system.node;
}

// ── asking MegaNet for a token (0048) ───────────────────────────────────────
// The code and a QR code of MegaNet's link to the request, while an
// administrator is asked to approve it; what happened, after. The card is drawn
// again only when the request changes — the countdown is a text update — so its
// buttons can be pressed.

function untilText(sec) {
  if (sec == null) return '';
  return sec <= 60 ? 'under a minute' : Math.round(sec / 60) + ' min';
}

function pairCardHtml(tr, where) {
  let qr = '';
  try { qr = typeof QR !== 'undefined' ? QR.svg(tr.link, { ecl: 'M', label: 'QR code: open Flood-Net\'s Admin tab on this request' }) : ''; } catch (_) {}
  return '<div class="card pair" role="status">'
    + '<h2>Waiting for an administrator to approve this base station</h2>'
    + '<div class="pair-body">'
    + (qr ? '<div class="pair-qr">' + qr + '</div>' : '')
    + '<div class="pair-text">'
    + '<div class="dim small">The code</div><div class="pair-code" aria-label="' + esc(tr.code.split('').join(' ')) + '">' + esc(tr.code) + '</div>'
    + '<ol class="pair-steps">'
    + '<li>On a phone or computer signed in to Flood-Net as an administrator, ' + (qr ? 'scan this QR code, or ' : '') + 'open Flood-Net → <b>Admin</b> → <b>Ingest tokens</b>.</li>'
    + '<li>Check the request shows <b class="mono">' + esc(tr.code) + '</b>, then press <b>Approve</b>.</li>'
    + '<li>This Pi starts sending by itself within a few seconds — nothing to type here.</li></ol>'
    + '<div class="dim small">Asking as “' + esc(tr.label || '') + '” · expires in <span data-expires>' + esc(untilText(tr.expiresInS)) + '</span>'
    + (tr.auto ? ' · asked by itself (request_token = yes)' : '') + '</div>'
    + '<div class="row-actions"><button type="button" class="ghost" data-act="token-cancel">Stop asking</button>'
    + (where === 'dash' ? '' : '<a class="small" href="' + esc(tr.link) + '" target="_blank" rel="noopener">Open Flood-Net</a>') + '</div>'
    + '</div></div></div>';
}

function lastHtml(last) {
  if (!last) return '';
  const cls = last.status === 'approved' ? 'ok' : last.status === 'withdrawn' ? '' : 'bad';
  return '<p class="small status ' + cls + '">' + esc(last.message) + '</p>';
}

function renderPair() {
  const s = S.status;
  if (!s) return;
  const tr = s.tokenRequest || { state: 'idle' }, m = s.meganet;
  const recent = tr.last && Date.now() - tr.last.at < 10 * 60 * 1000 && tr.last.status !== 'withdrawn';
  const dash = tr.state === 'pending' ? pairCardHtml(tr, 'dash') : recent && tr.last.status !== 'busy' ? '<div class="card">' + lastHtml(tr.last) + '</div>' : '';
  let set;
  if (tr.state === 'pending') set = pairCardHtml(tr, 'settings');
  else {
    // With a token that works, asking for another is the exception (a token
    // lost or revoked), so the button steps back.
    const working = m.tokenSet && !m.tokenRefused;
    set = '<div class="pair-ask"><div class="row-actions"><button type="button"' + (working ? ' class="ghost"' : '') + ' data-act="token-request"'
      + (tr.state === 'asking' ? ' disabled' : '') + '>'
      + (tr.state === 'asking' ? 'Asking Flood-Net…' : m.tokenSet ? 'Request a new token' : 'Request a token') + '</button></div>'
      + (working
        ? '<p class="hint">This Pi has a token that works. Ask for a new one only if it has been revoked or lost — once approved, the new one replaces it here, '
          + 'and the administrator can revoke the old one as they approve.</p>'
        : '<p class="hint">Easiest: this Pi asks Flood-Net for its token and shows a code; an administrator signed in to Flood-Net on any device — '
          + 'their phone — checks the code and approves it on the <b>Admin</b> tab. Nothing to copy or type, and nobody signs in here.</p>')
      + lastHtml(tr.last) + '</div>';
  }
  for (const [id, html] of [['#pair-dash', dash], ['#pair-settings', set]]) {
    const el = $(id);
    if (el && el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }
  // The countdown moves on every refresh without redrawing the buttons.
  $$('[data-expires]').forEach(e => { e.textContent = untilText(tr.expiresInS); });
}

async function tokenAction(act) {
  try {
    if (act === 'token-request') S.status.tokenRequest = await api('/api/token/request', { method: 'POST', body: {} });
    else if (act === 'token-cancel') S.status.tokenRequest = await api('/api/token/request/cancel', { method: 'POST', body: {} });
  } catch (e) { alert(e.message); }
  // Drawn again even if the answer reads the same as before (MegaNet still
  // unreachable, say): the button pressed was disabled, and only a redraw
  // gives it back.
  for (const id of ['#banner', '#pair-dash', '#pair-settings']) { const el = $(id); if (el) el.dataset.html = ''; }
  refresh();
}

document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  e.preventDefault();
  b.disabled = true;
  tokenAction(b.dataset.act);
});

// ── dashboard ───────────────────────────────────────────────────────────────

function allDevices() { return S.status ? [...S.status.devices.sdrs, ...S.status.devices.ports] : []; }

// Every receiver: a serial device, a stick with one channel, or each channel
// of a stick with several (each a receiver of its own, `stick` its stick).
function receivers() {
  const out = [];
  for (const d of allDevices()) {
    if (d.kind === 'sdr' && d.channels && d.channels.length > 1) {
      for (const ch of d.channels) out.push(Object.assign({}, ch, { kind: 'sdr', protocol: 'alert', stick: d }));
    } else out.push(d);
  }
  return out;
}

// Why a stick's channel is not decoded (web/sdr-plan.js), in a few words.
function noFit(d) {
  return 'not decoded — ' + ({ outside: 'outside the stick\'s window', spike: 'it would sit on the DC spike', mirror: 'another channel\'s mirror image lands on it' }[d && d.why] || 'it does not fit beside the stick\'s other channels');
}

function deviceLine(d) {
  const bits = [];
  if (d.kind === 'sdr' && d.stick) {
    // One channel of several: its name says the frequency.
    const s = d.stick;
    bits.push(FORMAT_NAMES[d.format] || d.format);
    if (s.state === 'unplugged' || S.status.devices.sdrs.length > 1) bits.push('USB port ' + (s.device.port || '?'));
    if (!d.inBand) bits.push('⚠ ' + noFit(d));
    else if (s.state === 'unplugged') { if (s.lastSeen) bits.push('last seen ' + ago(Date.now() - s.lastSeen)); }
    else {
      if (d.level) bits.push('channel ' + d.level.chDb + ' dB (floor ' + d.level.nfDb + ')' + (d.level.open ? ' · OPEN' : ''));
      bits.push(d.counts.bursts + ' bursts, ' + d.counts.decodes + ' decodes');
    }
    return bits.join(' · ');
  }
  if (d.kind === 'sdr') {
    bits.push((d.freqHz / 1e6).toFixed(4) + ' MHz', FORMAT_NAMES[d.format] || d.format);
    // With several sticks, the port says which is which.
    if (d.state === 'unplugged' || S.status.devices.sdrs.length > 1) bits.push('USB port ' + (d.device.port || '?'));
    if (d.state === 'unplugged') {
      if (d.lastSeen) bits.push('last seen ' + ago(Date.now() - d.lastSeen));
    } else {
      if (d.model || d.tuner) bits.push(d.model || d.tuner);
      if (d.level) bits.push('channel ' + d.level.chDb + ' dB (floor ' + d.level.nfDb + ')' + (d.level.open ? ' · OPEN' : ''));
      bits.push(d.counts.bursts + ' bursts, ' + d.counts.decodes + ' decodes');
      if (tuneHint(d)) bits.push(tuneHint(d));
    }
  } else {
    bits.push(d.port.dev.split('/').pop() + (d.port.baud && !d.port.acm ? ' @ ' + d.port.baud : ''));
    const q = d.detail || {};
    if (d.kind === 'quansheng') {
      if (q.battery) bits.push('battery ' + q.battery.pct + '%');
      if (q.nf_dbm != null) bits.push('noise ' + q.nf_dbm + ' dBm');
      if (q.firmware) bits.push('fw ' + q.firmware); else if (q.legacy) bits.push('legacy firmware');
    } else if (d.kind === 'ert-a2') {
      if (q.format) bits.push(q.format === 'ascii' ? 'RS-232 ASCII' : 'USB binary');
      if (q.counts) bits.push(q.counts.frames + ' frames' + (q.counts.bad ? ', ' + q.counts.bad + ' bad' : ''));
    } else if (d.kind === 'gps') {
      bits.push(q.fix ? (q.fix.lat != null ? q.fix.lat.toFixed(5) + ', ' + q.fix.lon.toFixed(5) + ' ±' + q.fix.accuracy_m + ' m' : 'fix') + ' · ' + (q.sats || '?') + ' sats' : 'no fix yet');
    }
    if (d.lastRxAgoMs != null) bits.push('data ' + ago(d.lastRxAgoMs));
  }
  if (d.error) bits.push('⚠ ' + d.error);
  return bits.join(' · ');
}

// A channel peak this close to 0 dBFS is the ADC's ceiling, not the signal:
// the burst saturated the stick and its level and SNR are only lower bounds.
const SATURATED_DBFS = -3;

function snrText(snr) { return snr != null ? 'SNR ' + Math.round(snr) + ' dB' : ''; }

function signalCell(r) {
  if (r.rssi_dbm != null) {
    const bits = [r.rssi_dbm + ' dBm'];
    if (r.snr_db != null) bits.push(snrText(r.snr_db));
    return esc(bits.join(' · ')) + (r.nf_dbm != null ? '<br>' + esc('floor ' + r.nf_dbm + ' dBm') : '');
  }
  if (r.votes == null) return '';
  const sat = r.level_dbfs != null && r.level_dbfs >= SATURATED_DBFS;
  const top = [r.votes + ' votes'];
  if (r.snr_db != null) top.push((sat ? '≥ ' : '') + snrText(r.snr_db));
  const low = [];
  if (r.level_dbfs != null) low.push('peak ' + r.level_dbfs + ' dBFS');
  if (r.nf_dbfs != null) low.push('floor ' + r.nf_dbfs);
  return esc(top.join(' · ')) + (low.length ? '<br>' + esc(low.join(', ')) : '')
    + (sat ? ' <span style="color: var(--warn)" title="The burst reached the ADC full scale: the stick is saturated, so the true signal is stronger than shown. Lower the SDR gain.">⚠ saturated</span>' : '');
}

// The logo's file for a station, without .webp; null when its owner has none.
function logoFile(st) { return st && st.logo && /^[a-z0-9-]+$/.test(st.logo) ? st.logo : null; }

// A station owner's logo, before the station's name: Flood-Net's own logo
// files, kept on the Pi (/owners/<file>.webp), so it shows with no internet.
// `slot` keeps the space when there is none, so a column of names lines up.
// → '' when there is nothing to show and no slot is wanted.
function ownerLogo(st, slot) {
  const logo = logoFile(st);
  const who = st && st.owner ? st.owner : '';
  if (!logo) return slot ? '<span class="olg none"' + (who ? ' title="' + esc('Owner: ' + who + ' (Flood-Net has no logo for them)') + '"' : '') + '></span>' : '';
  return '<span class="olg" title="' + esc('Owner: ' + who) + '"><img src="/owners/' + logo + '.webp" alt="' + esc(who) + '" loading="lazy" decoding="async"></span>';
}

function readingRow(r, fresh) {
  const st = r.station ? ownerLogo(r.station) + esc(r.station.name) + (r.station.km != null ? ' <span class="dim small">' + r.station.km + ' km</span>' : '') + (r.shared ? ' <span class="dim small" title="This address is carried by ' + r.shared + ' stations; the nearest is shown">(' + r.shared + ')</span>' : '') : '<span class="dim">—</span>';
  const sig = signalCell(r);
  return '<tr' + (fresh ? ' class="fresh"' : '') + '><td>' + hhmmss(r.t) + (r.timed ? '' : ' <span class="dim small" title="Held until the Pi\'s clock is set by NTP or GPS">⏳</span>') + '</td><td>'
    + protoTag(r.protocol) + ' <span class="dim small">' + esc(r.fmt || '') + '</span></td><td class="num">' + esc(r.alert_id) + '</td><td class="wrap">' + st + (r.a2Name ? ' <span class="dim small" title="The ALERT2 transmitter it came through, ID ' + esc(r.a2) + '">via ' + esc(shortVia(r.a2Name)) + '</span>' : '')
    + '</td><td class="num"><b>' + esc(r.eng) + '</b>' + (String(r.eng) !== String(r.value_raw) ? ' <span class="dim small">' + esc(r.value_raw) + '</span>' : '') + '</td><td class="dim small">' + sig + '</td><td class="dim small">' + esc(r.receiver) + '</td></tr>';
}

function renderReadings(freshOne) {
  if (S.tab !== 'readings') return;
  const n = 150;
  const list = S.readings.slice(0, n);
  $('#readings').innerHTML = list.length ? list.map((r, i) => readingRow(r, freshOne && i === 0)).join('')
    : '<tr><td colspan="7" class="dim">Nothing heard yet. Readings appear here as each burst is decoded.</td></tr>';
  $('#read-count').textContent = S.readings.length ? '(' + S.readings.length + ' newest)' : '';
  renderTopHeard();
}
const readingsPaced = paced(renderReadings, DRAW_MS);

// ── charts: the time shown, and the last day a minute at a time ─────────────
// One choice of time for every chart (remembered in this browser): the last
// half hour burst by burst, or 6 or 24 hours a few minutes a bar, from the
// agent's history (lib/history.js) — which is kept through restarts.

const MIN = 60 * 1000;
const WINDOWS = { '30m': { ms: 30 * MIN, bucket: MIN, text: 'the last 30 min' }, '6h': { ms: 6 * 60 * MIN, bucket: 5 * MIN, text: 'the last 6 h' },
  '24h': { ms: 24 * 60 * MIN, bucket: 15 * MIN, text: 'the last 24 h' } };
try { const w = localStorage.getItem('rpi-alert.win'); if (WINDOWS[w]) S.win = w; } catch (_) {}
if (!S.win) S.win = '30m';
S.hist = { sys: [], rx: new Map(), cores: null, lastT: 0, countedSince: null };

// The stretch of time every chart shows: the window chosen, ending now, or the
// stretch dragged across the This Pi chart (S.zoom, until double-clicked away).
S.zoom = null;
function timeRange() {
  if (S.zoom) return { t0: S.zoom[0], t1: S.zoom[1], zoomed: true };
  const t1 = Date.now();
  return { t0: t1 - WINDOWS[S.win].ms, t1, zoomed: false };
}
function setZoom(z) { S.zoom = z; renderCharts(true); }

function setWin(w) {
  if (!WINDOWS[w]) return;
  S.win = w;
  S.zoom = null;
  try { localStorage.setItem('rpi-alert.win', w); } catch (_) {}
  $$('[data-win]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.win === w)));
  renderCharts(true);
}
document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-win]'); if (b) setWin(b.dataset.win); });

// Rows from `since` on replace what the page had from then (the minute still
// being filled comes again, with its final counts).
function mergeRows(have, rows) {
  if (!rows.length) return have;
  const from = rows[0][0];
  const keep = have.filter(p => p[0] < from && p[0] >= Date.now() - 25 * 60 * MIN);
  return keep.concat(rows);
}

async function loadHistory() {
  try {
    const h = await api('/api/history' + (S.hist.lastT ? '?since=' + S.hist.lastT : ''));
    S.hist.cores = h.cores;
    S.hist.countedSince = h.countedSince || null;
    S.hist.sys = mergeRows(S.hist.sys, h.sys);
    for (const r of h.rx) {
      const was = S.hist.rx.get(r.key);
      S.hist.rx.set(r.key, { name: r.name, unit: r.unit, rows: mergeRows(was ? was.rows : [], r.rows) });
    }
    let last = 0;
    for (const p of S.hist.sys) last = Math.max(last, p[0]);
    for (const r of S.hist.rx.values()) if (r.rows.length) last = Math.max(last, r.rows[r.rows.length - 1][0]);
    // The minute before comes again too: static at the turn of a minute is
    // told from the burst that comes just after it.
    S.hist.lastT = Math.max(0, last - MIN);
    if (S.filter) await loadSifted(); else renderCharts(true);
  } catch (_) {}
}

// The day's minutes again, with only the readings the filter buttons let
// through (web/filters.js, lib/sift.js): [t, in the list, not in it, rain, level].
S.sifted = null;
async function loadSifted() {
  const f = S.filter ? JSON.stringify(S.filter) : '', had = S.sifted && S.sifted.key === f ? S.sifted : null;
  if (!f) { S.sifted = null; renderCharts(true); return; }
  try {
    const h = await api('/api/heard/minutes?f=' + encodeURIComponent(f) + (had && had.rows.length ? '&since=' + had.rows[had.rows.length - 1][0] : ''));
    if (f !== (S.filter ? JSON.stringify(S.filter) : '')) return;      // another button was pressed meanwhile
    S.sifted = { key: f, since: h.since, rows: mergeRows(had ? had.rows : [], h.rows) };
  } catch (_) { if (!had) S.sifted = { key: f, since: null, rows: [], failed: true }; }
  renderCharts(true);
}

// A receiver's bursts and readings in buckets across the window: [{ t, b, d }].
function bucketed(keys, t0, bucket) {
  const out = new Map();
  for (const k of keys) {
    const r = S.hist.rx.get(k);
    if (!r) continue;
    for (const p of r.rows) {
      if (p[0] < t0 - bucket) continue;
      const t = Math.floor(p[0] / bucket) * bucket;
      const o = out.get(t) || { t, b: 0, d: 0 };
      o.b += p[1]; o.d += p[2];
      out.set(t, o);
    }
  }
  return [...out.values()];
}

function activityBars(buckets, bucket) {
  const bars = [];
  for (const o of buckets) {
    bars.push({ t: o.t, w: bucket, v: o.b, color: Charts.alpha('--accent', 0.35) });
    bars.push({ t: o.t + bucket * 0.2, w: bucket * 0.6, v: o.d, color: '--ok' });
  }
  return bars;
}

function bucketTip(buckets, bucket) {
  return (t) => {
    const o = buckets.find(x => t >= x.t && t < x.t + bucket);
    const from = Math.floor(t / bucket) * bucket;
    return Charts.hhmm(from) + '–' + Charts.hhmm(from + bucket) + ' · ' + (o ? o.b + ' burst' + (o.b === 1 ? '' : 's') + ', ' + o.d + ' reading' + (o.d === 1 ? '' : 's') : 'nothing heard');
  };
}

// How high a burst's stem stands: its peak, on its own kind of scale.
function burstF(b) {
  const pk = b.peakDb != null ? b.peakDb : b.peak;
  if (pk == null) return 0.4;
  return b.kind === 'sdr' ? (pk + 60) / 60 : (pk + 130) / 80;
}
const burstOf = (b, d) => (b.key ? b.key === d.key : b.receiver === d.name);
const readingOf = (r, d) => (r.receiverKey ? r.receiverKey === d.key : r.receiver === d.name);

// The live half hour: a stem for each burst (green once decoded), a dot for
// each reading. `d` is one receiver, or none for all of them.
function liveChart(c, d, t0, t1) {
  const bursts = S.bursts.filter(b => b.t >= t0 && (!d || burstOf(b, d)));
  const reads = S.readings.filter(r => r.t >= t0 && (!d || readingOf(r, d)));
  const decoded = (b) => (b.read ? b.read.decoded : b.frames > 0 || reads.some(r => Math.abs(r.t - b.t) < 4000 && (!b.key || !r.receiverKey || r.receiverKey === b.key)));
  const stems = bursts.map(b => ({ t: b.t, f: burstF(b), color: decoded(b) ? '--ok' : '--warn', b }));
  Charts.draw(c, {
    t0, t1, stems, noY: true, xAxis: !d, gutter: d ? 26 : 0,
    dots: reads.map(r => ({ t: r.t, f: 0.92, color: '--accent', r: d ? 2 : 2.5 })),
    tip: (t) => {
      const tol = (t1 - t0) / Math.max(1, c.clientWidth) * 5;
      const near = stems.filter(s => Math.abs(s.t - t) <= tol).map(s => s.b);
      const rd = reads.filter(r => Math.abs(r.t - t) <= tol);
      if (!near.length && !rd.length) return null;
      const lines = near.slice(0, 4).map(b => hhmmss(b.t) + (d ? '' : ' · ' + b.receiver) + ((b.peakDb ?? b.peak) != null ? ' · peak ' + (b.peakDb ?? b.peak) + (b.kind === 'sdr' ? ' dBFS' : ' dBm') : ''));
      for (const r of rd.slice(0, 4)) lines.push(hhmmss(r.t) + ' · ' + r.alert_id + (r.station ? ' ' + r.station.name : '') + ' = ' + r.eng);
      return lines.join('\n');
    },
  });
  // The page keeps the newest 500 readings: on a busy channel the half hour
  // holds more, and those before them are counted from the history's minutes.
  const last = S.readings[S.readings.length - 1], full = S.readings.length >= 500 && last.t > t0;
  let older = 0;
  if (full) for (const [key, h] of S.hist.rx) if (!d || key === d.key) for (const p of h.rows) if (p[0] + MIN > t0 && p[0] + MIN <= last.t) older += p[2] || 0;
  return { bursts: bursts.length, readings: reads.length + older };
}

const chartsPaced = paced(() => drawCharts(), DRAW_MS);
function renderCharts(now) {
  if (now) chartsPaced.now(); else chartsPaced();
}

function drawCharts() {
  if (S.tab === 'dash') fitWide();
  $$('[data-win]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.win === S.win)));
  if (S.tab === 'dash') { drawRadio(); renderRxList(); renderPi(); renderLastBursts(); if (typeof renderOverviewExtras === 'function') renderOverviewExtras(); if (typeof renderKinds === 'function') renderKinds(); if (typeof Filters !== 'undefined') Filters.load(); }
  if (S.tab === 'bursts') { renderBursts(); renderBurstRows(); }
}

function renderBursts() {
  const c = $('#burst-canvas');
  if (!c || S.tab !== 'bursts') return;
  const w = WINDOWS[S.win], { t0, t1 } = timeRange();
  if (S.win === '30m' && !S.zoom) {
    const n = liveChart(c, null, t0, t1);
    $('#burst-count').textContent = n.bursts ? '(' + n.bursts + ' in 30 min)' : '';
    $('#burst-note').textContent = 'Each burst is a line, as high as its signal: green once decoded, amber if not. Blue dots: readings. Point at one to see it.';
  } else {
    const bk = bucketed([...S.hist.rx.keys()], t0, w.bucket);
    Charts.draw(c, { t0, t1, bars: activityBars(bk, w.bucket), y: { floor: 0, minSpan: 4, fmt: v => String(v) }, tip: bucketTip(bk, w.bucket) });
    const n = bk.reduce((a, o) => a + o.b, 0);
    $('#burst-count').textContent = n ? '(' + n + ' in ' + S.win.replace('h', ' h') + ')' : '';
    $('#burst-note').textContent = 'Every receiver together, ' + Math.round(w.bucket / MIN) + ' minutes a bar: bursts (pale) and the readings decoded from them (green).';
  }
}

// On a wide screen the page down to the foot of Heard, by kind fits the window
// (0.41): the Radio card and This Pi take the height that is left, their
// waterfall, plot and stations by the hour with it, never less than FIT_MIN.
// The kiosk, too short for that, and cards standing one under another keep
// their own heights.
const FIT_MIN = 760, FIT_MAX = 1250;
function fitWide() {
  const duo = $('.duo'), kinds = $('#kinds-card');
  if (!duo || !kinds || typeof HRS === 'undefined') return;
  tracksRoom();             // the strips the bursts' tracks run in, over and under the cards (web/journey.js)
  let h = 0;
  if (window.matchMedia('(min-width: 1600px)').matches && !$('#radio').hidden) {
    h = Math.floor(window.innerHeight - (duo.getBoundingClientRect().top + window.scrollY) - kinds.offsetHeight - parseFloat(getComputedStyle(kinds).marginTop) - 6);
    h = KIOSK && h < FIT_MIN ? 0 : Math.max(FIT_MIN, Math.min(FIT_MAX, h));
  }
  if (Number(duo.dataset.h || 0) === h) return;
  duo.dataset.h = h;
  duo.classList.toggle('fit', h > 0);
  duo.style.height = h ? h + 'px' : '';
  // Whole rows of stations: about two fifths of the card, the plot the rest.
  const rowH = HRS.rowH, rows = h ? Math.max(10, Math.min(28, Math.floor((h - 330) / 1.7 / rowH))) : 0;
  $('#hrs-box').style.height = h ? HRS.head + rows * rowH + 'px' : '';
}

// An ALERT2 transmitter in words: its name where Flood-Net has one, else its ID.
function a2Said(x) { return shortVia(x.name || 'ID ' + x.id); }

// ── bursts as a table: the Overview's last ten, the Bursts tab's last 200 ──
// A burst's readings: what its receiver decoded within 4 s of it.
function burstReadings(b) {
  return S.readings.filter(r => Math.abs(r.t - b.t) < 4000 && (r.receiver && b.receiver ? r.receiver === b.receiver : readingOf(r, { key: b.key })));
}

function burstRow(b) {
  const rd = burstReadings(b);
  const sig = b.kind === 'sdr'
    ? (b.peakDb != null && b.nfDb != null ? '<span title="' + esc('peak ' + Math.round(b.peakDb) + ' dBFS over a floor of ' + Math.round(b.nfDb)) + '">' + Math.round(b.peakDb - b.nfDb) + ' dB</span>' : '')
    : (b.peak != null ? esc(b.peak + ' dBm') : '');
  // What it came to: its readings; or, told by the agent, a repeat, a shadow,
  // ALERT2 frames with nothing new; or nothing.
  const o = b.read;
  const dec = rd.length
    ? rd.slice(0, 3).map(r => protoTag(r.protocol) + ' ' + esc(r.alert_id) + ' = <b>' + esc(r.eng) + '</b>' + (r.station ? ' ' + ownerLogo(r.station) + '<span class="dim">' + esc(r.station.name) + '</span>' : r.a2Name ? ' <span class="dim">via ' + esc(shortVia(r.a2Name)) + '</span>' : '')).join('<br>')
      + (rd.length > 3 ? ' <span class="dim">and ' + (rd.length - 3) + ' more</span>' : '')
    : o && (o.copies || o.a2repeats) ? '<span class="dim" title="Another transmission of a reading heard in the last few seconds — a station\'s repeat, or a repeater\'s copy. Sent to Flood-Net as a reception, not as a reading again.">a repeat of a reading already heard</span>'
    : o && o.decoded ? '<span class="dim" title="Decoded, with no new reading in it">decoded — nothing new' + (o.a2from && o.a2from.length ? ', from ' + esc(o.a2from.map(a2Said).join(', ')) : '') + '</span>'
    : o && o.broken ? '<span class="warn-t" title="An ALERT2 packet arrived, too broken to read">a broken ALERT2 packet</span>'
    : o && o.shadows ? '<span class="warn-t" title="What it held was a weaker echo of a stronger station\'s reading, not a reading of its own">a shadow of another reading</span>'
    : o || b.kind !== 'sdr' ? '<span class="warn-t" title="No reading came from it: too weak, two at once, or a format this receiver is not set to">nothing read</span>'
    : '<span class="dim">…</span>';
  return '<tr><td>' + hhmmss(b.t) + '</td><td>' + esc(b.receiver || '') + '</td><td class="num">' + (b.ms != null ? esc(b.ms) + ' ms' : '')
    + '</td><td class="num">' + sig + '</td><td class="wrap">' + dec + '</td></tr>';
}

function renderLastBursts() {
  const list = S.bursts.slice(0, 10);
  setHtml($('#last-bursts'), list.length ? list.map(burstRow).join('')
    : '<tr class="none"><td colspan="5" class="dim">No bursts yet. Each one heard shows here, with what it decoded.</td></tr>');
}

function renderBurstRows() {
  const list = S.bursts.slice(0, 200);
  setHtml($('#burst-rows'), list.length ? list.map(burstRow).join('') : '<tr class="none"><td colspan="5" class="dim">No bursts yet.</td></tr>');
  const nRead = list.filter(b => burstReadings(b).length || (b.read && b.read.decoded)).length;
  $('#burst-table-count').textContent = list.length ? '(' + list.length + (S.bursts.length > list.length ? ' of ' + S.bursts.length : '') + ', ' + nRead + ' read)' : '';
}

// ── the Flood-Net card: sending and check-ins, in words ─────────────────────
function renderFlood() {
  const s = S.status;
  if (!s) return;
  const m = s.meganet, r = s.remote || {}, tr = s.tokenRequest || {};
  const sending = tr.state === 'pending' ? '<span class="warn-t">waiting for an administrator to approve this Pi (code ' + esc(tr.code) + ')</span>'
    : !m.tokenSet ? '<span class="warn-t">no token yet</span> — readings are kept here until one is set'
    : m.tokenRefused ? '<span class="bad-t">the token was refused</span>'
    : !m.enabled ? '<span class="warn-t">turned off</span> — readings are kept here'
    : m.lastError ? '<span class="warn-t">retrying</span> — ' + esc(m.lastError)
    : '<span class="ok-t">sending</span>' + (m.label ? ' as “' + esc(m.label) + '”' : '');
  const rows = [['Readings', sending]];
  if (m.lastOkAt) rows.push(['Last sent', esc(ago(Date.now() - m.lastOkAt))]);
  rows.push(['Stored there', esc(String(m.accepted || 0)) + (m.queued || m.waitingForClock ? ' · <span class="warn-t">' + esc(m.queued + m.waitingForClock) + ' waiting to send</span>' : ' · nothing waiting')]);
  rows.push(['Check-ins', esc((REMOTE_STATES[r.state] || r.state || '—') + (r.state === 'ok' && r.lastOkAt ? ', last ' + ago(Date.now() - r.lastOkAt) : ''))
    + (r.watch && r.state === 'ok' ? ' · an administrator has it open' : '')]);
  // The link itself, only when there is something to say: lost now, or how it last came back.
  const k = s.recover;
  if (k && k.state === 'down') rows.push(['The link', '<span class="bad-t">lost ' + esc(ago(Date.now() - k.since)) + '</span>' + (k.note ? ' — ' + esc(k.note) : '')]);
  else if (k && k.history && k.history.length) rows.push(['The link', esc('last lost ' + whenText(k.history[0].began) + ' for ' + spanText(k.history[0].ended - k.history[0].began) + '; back ' + howBack(k.history[0]))]);
  setHtml($('#flood-now'), rows.map(([k, v]) => '<div>' + esc(k) + '</div><div>' + v + '</div>').join(''));
}

// ── the settings, folded under the Overview's cards ─────────────────────────
// Each fold's one line says what it is set to, from the status (so it reads
// before anybody logs in) or, once loaded, the settings themselves. Opening one
// loads the settings — asking for the password where it is needed — and what
// that fold shows that the status does not.

const AUDIO_SUM = { auto: 'automatic', live: 'the SDR\'s real audio only', synth: 'a re-made burst a reading', beep: 'a beep a reading', off: 'off' };
const SCREEN_SUM = { auto: 'the dashboard when a monitor is in', on: 'the dashboard whenever a monitor is in', off: 'text console only' };
const REMOTE_SUM = { manage: 'may see its health and manage it', report: 'sees its health only', off: 'nothing — no check-ins' };
const RECOVER_SUM = { full: 'reconnects, and reboots as the last resort', network: 'reconnects — never reboots', off: 'off' };
// What a step of lib/keeper.js was, looking back on it; and each kind of trouble.
const RECOVER_STEP = { 'wifi-rejoin': 'joined its Wi-Fi network again', 'net-reconnect': 'renewed its network connection', 'net-restart': 'restarted its networking',
  'restart-agent': 'restarted the agent', reboot: 'rebooted itself', power: 'was switched off and on by somebody', restart: 'the agent was restarted' };
const RECOVER_TRIED = { 'wifi-rejoin': 'joining its Wi-Fi network', 'net-reconnect': 'renewing its network connection', 'net-restart': 'restarting its networking',
  'restart-agent': 'restarting the agent', reboot: 'rebooting' };
const RECOVER_KIND = { 'no-network': 'on no network', 'dead-link': 'on a network that passed nothing', names: 'could not look up Flood-Net\'s name',
  agent: 'the agent alone could not reach Flood-Net', 'far-end': 'Flood-Net was not answering' };
function spanText(ms) { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? 'under a minute' : m < 90 ? m + ' min' : m < 2880 ? (Math.round(m / 6) / 10) + ' h' : Math.round(m / 1440) + ' days'; }
function howBack(h) { return h.how ? 'after it ' + (RECOVER_STEP[h.how] || h.how) : 'by itself'; }
const LOC_SUM = { gps: 'a GPS fix', manual: 'coordinates typed in', station: 'at a station', none: 'not given' };

function foldOpen(name) { const f = $('.fold[data-fold="' + name + '"]'); return !!(f && f.open); }

function renderFoldSums() {
  const s = S.status, c = S.config;
  if (!s) return;
  const sticks = s.devices.sdrs.filter(d => d.state !== 'unplugged' && d.enabled !== false);
  const chans = sticks.reduce((a, d) => a + (d.channels && d.channels.length ? d.channels.filter(x => x.inBand).length : 1), 0);
  const widths = [...new Set(sticks.map(d => d.sampleRate).filter(Boolean))].map(SdrPlan.width);
  const rec = s.recordings || {};
  const sum = {
    sdr: s.devices.sdrs.length ? sticks.length + ' stick' + (sticks.length === 1 ? '' : 's') + ' on · ' + chans + ' channel' + (chans === 1 ? '' : 's') + (widths.length ? ' · ' + widths.join(', ') : '') : 'no stick plugged in yet',
    ports: s.devices.ports.length ? s.devices.ports.length + ' port' + (s.devices.ports.length === 1 ? '' : 's') : 'none plugged in',
    record: rec.freqHz && rec.freqHz.length ? rec.freqHz.map(f => Channels.mhz(f)).join(', ') + ' MHz · ' + (rec.files || 0) + ' kept' : 'off',
    meganet: !s.meganet.tokenSet ? 'no token yet' : (s.meganet.enabled ? 'sending' : 'sending off') + (s.meganet.label ? ' as “' + s.meganet.label + '”' : ''),
    remote: REMOTE_SUM[s.remote && s.remote.mode] || '',
    recover: s.recover ? (s.recover.state === 'down' ? 'the link is lost — working on it' : RECOVER_SUM[s.recover.mode] || '') : '',
    location: (LOC_SUM[s.location.source] || s.location.source) + (s.location.source === 'station' && s.location.stationName ? ': ' + s.location.stationName : ''),
    audio: c ? (c.audio.enabled === false ? 'off' : (AUDIO_SUM[c.audio.mode] || c.audio.mode) + ' · volume ' + c.audio.volume + ' %') : (AUDIO_SUM[s.audio && s.audio.mode] || ''),
    display: SCREEN_SUM[s.kiosk && s.kiosk.mode] || '',
    network: (s.system.addresses || []).map(a => a.iface + ' ' + a.address).join(' · ') || 'no address',
    hotspot: s.hotspot ? (s.hotspot.active ? 'on: ' + s.hotspot.ssid + (s.hotspot.clients ? ' · ' + s.hotspot.clients + ' on it' : '') : { auto: 'automatic — off now', on: 'always on', off: 'off' }[s.hotspot.mode] || '') : '',
    security: s.auth && s.auth.passwordSet ? 'set' : 'none set',
    access: 'SSH keys for the alert account',
    system: 'RPi ALERT ' + s.version + ' · time zone ' + (s.clock.timezone || '—'),
  };
  for (const [k, v] of Object.entries(sum)) { const el = $('[data-sum="' + k + '"]'); if (el && el.textContent !== v) el.textContent = v; }
}

// The settings, for a fold just opened; and what only that fold shows.
function foldOpened(f) {
  const name = f.dataset.fold;
  if (!S.config) loadConfig().catch(() => {});
  if (name === 'network') loadNetwork();
  if (name === 'access') loadAccess();
  if (name === 'system') loadUpdate().then(u => { if (u && u.running) followUpdate(); });
  if (S.config) {
    if (name === 'sdr') sdrRender();
    if (name === 'ports') renderPortOverrides();
    if (name === 'hotspot') renderHotspot();
  }
  if (name === 'remote') renderRemote();
  if (name === 'recover') renderRecover();
}
$$('.fold').forEach(f => f.addEventListener('toggle', () => { if (f.open) foldOpened(f); }));
// Until the settings are read (the password, where one is asked), a fold says
// so rather than showing empty fields.
document.documentElement.classList.add('no-config');
$$('.fold').forEach(f => {
  const p = document.createElement('p');
  p.className = 'fold-lock small';
  p.innerHTML = 'Log in to see and change these. <button type="button" class="small" data-login>Log in</button>';
  $('summary', f).after(p);
});
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('[data-login]')) { askLogin(); loadConfig().catch(() => {}); } });

// A fold by its name, or the one holding form f-<name>: open, and in view.
function openFold(name) {
  const byForm = document.getElementById('f-' + name);
  const f = $('.fold[data-fold="' + name + '"]') || (byForm && byForm.closest('.fold'));
  if (!f) return;
  document.documentElement.classList.add('show-folds');
  if (!f.open) f.open = true; else foldOpened(f);
  f.scrollIntoView({ block: 'start' });
}

// Each stick's colour, on the radio picture and beside its receivers.
const STICK_COLORS = ['--stick1', '--stick2', '--stick3', '--stick4'];
function stickColor(d) {
  const i = S.status ? S.status.devices.sdrs.findIndex(x => x.key === d.key) : 0;
  return STICK_COLORS[Math.max(0, i) % STICK_COLORS.length];
}

function stickLine(s) {
  const bits = [s.channels.length > 1 ? s.channels.length + ' channels' : (s.freqHz / 1e6).toFixed(4) + ' MHz'];
  if (s.state === 'unplugged' || S.status.devices.sdrs.length > 1) bits.push('USB port ' + (s.device.port || '?'));
  if (s.state === 'unplugged') { if (s.lastSeen) bits.push('last seen ' + ago(Date.now() - s.lastSeen)); }
  else {
    if (s.model || s.tuner) bits.push(s.tuner || s.model);
    bits.push(SdrPlan.width(s.sampleRate) + ' window around ' + (s.centerHz / 1e6).toFixed(3) + ' MHz, gain ' + (s.gainDb == null ? 'auto' : s.gainDb + ' dB'));
    if (s.load) bits.push('decoding ' + loadText(s.load));
    if (s.level) bits.push('ADC ' + s.level.dbfs + ' dBFS' + (s.level.clipPct ? ', clipping ' + s.level.clipPct + '%' : ''));
    if (s.counts.dropped) bits.push('⚠ ' + Math.round(s.counts.dropped / 1e6) + ' MB of samples dropped (CPU)');
    if (tuneHint(s)) bits.push(tuneHint(s));
  }
  if (s.error) bits.push('⚠ ' + s.error);
  return bits.join(' · ');
}

// A channel of a stick, as a receiver of its own.
function chanOf(s, ch) { return Object.assign({}, ch, { kind: 'sdr', protocol: 'alert', stick: s }); }

// One line under a device: what it heard, and its chart over the window.
function chanInfoHtml(d, n, w) {
  const top = [];
  if (d.kind === 'sdr') {
    const c = d.counts || {};
    top.push('<b>' + esc(Channels.mhz(d.freqHz)) + ' MHz</b>', '<span class="dim small">' + esc(FORMAT_NAMES[d.format] || d.format) + '</span>');
    if (c.alert2 || c.alert2Bad) top.push(protoTag('alert2'));
    if (d.recording) top.push('<span class="dim small" title="Every burst kept as IQ: Settings → Recordings">● recording</span>');
    const meta = [];
    if (!d.inBand) meta.push('⚠ ' + noFit(d));
    else if (d.level) meta.push('channel ' + d.level.chDb + ' dB, floor ' + d.level.nfDb + (d.level.open ? ' · OPEN' : ''));
    if (c.alert2 || c.alert2Bad) meta.push('ALERT2 ' + alert2Text(c));
    if (d.lastDecode) meta.push('last ' + decodeText(d.lastDecode));
    return '<div class="rx-top"><span class="dot ' + esc(d.state) + '"></span>' + top.join(' ') + '</div><div class="meta">' + esc(meta.join(' · ')) + '</div>'
      + (n ? '<div class="rx-count small"><b>' + n.bursts + '</b> burst' + (n.bursts === 1 ? '' : 's') + ' · <b>' + n.readings + '</b> reading' + (n.readings === 1 ? '' : 's')
        + ' <span class="dim">in ' + esc(w.text.replace('the ', '')) + '</span></div>' : '');
  }
  return '<div class="meta">' + esc(deviceLine(d)) + '</div>'
    + (n ? '<div class="rx-count small"><b>' + n.bursts + '</b> burst' + (n.bursts === 1 ? '' : 's') + ' · <b>' + n.readings + '</b> reading' + (n.readings === 1 ? '' : 's')
      + ' <span class="dim">in ' + esc(w.text.replace('the ', '')) + '</span></div>' : '');
}

function drawLineChart(c, d, t0, t1, w) {
  if (S.win === '30m' && !S.zoom) return liveChart(c, d, t0, t1);
  const bk = bucketed([d.key], t0, w.bucket);
  Charts.draw(c, { t0, t1, xAxis: false, gutter: 26, bars: activityBars(bk, w.bucket), y: { floor: 0, minSpan: 2, fmt: v => String(v) }, tip: bucketTip(bk, w.bucket) });
  return { bursts: bk.reduce((a, o) => a + o.b, 0), readings: bk.reduce((a, o) => a + o.d, 0) };
}

// Every device a block: a stick (in its colour) with a line a channel, or a
// serial receiver with its one line; and, folded away, all there is to know
// about it — its settings, its tuning help, each line's noise floor.
function renderRxList() {
  const box = $('#rx-list');
  if (!box || !S.status) return;
  const w = WINDOWS[S.win], { t0, t1 } = timeRange();
  $('#rx-note').textContent = '— charts: ' + w.text;
  keyedRows(box, allDevices(), {
    key: d => d.key, cls: 'rx-dev',
    make: '<div class="dev-head"></div><div class="dev-lines"></div><details class="rx-more"><summary>Details</summary><div class="more-kv"></div><div class="more-nf"></div></details>',
    empty: '<div class="dim none">No receivers found. Plug in an RTL-SDR stick, a Quansheng radio on the ALERT firmware (USB-C), an ERT-A2 (USB-serial cable) or a USB GPS — each is picked up within a few seconds.</div>',
    fill: (el) => { $('details', el).addEventListener('toggle', () => renderRxList()); },
    update: (el, d) => {
      const sdr = d.kind === 'sdr';
      el.style.setProperty('--c', sdr ? 'var(' + stickColor(d) + ')' : 'var(--line)');
      const a2 = sdr && d.channels.some(ch => ch.counts && (ch.counts.alert2 || ch.counts.alert2Bad));
      const act = d.state === 'unplugged'
        ? '<button type="button" class="ghost small danger" data-forget="' + esc(d.key) + '" data-name="' + esc(d.name) + '" title="Forget it: its name, its own settings and its Flood-Net receiver id">Remove</button>'
        : '<button type="button" class="ghost small" data-restart="' + esc(d.key) + '">Restart</button>';
      setHtml($('.dev-head', el), '<span class="dot ' + esc(d.state) + '"></span><b class="name">' + esc(d.name) + '</b>'
        + (d.protocol ? protoTag(d.protocol) : '') + (a2 ? protoTag('alert2') : '') + '<span class="dim small">' + esc(stateLabel(d.state)) + '</span>'
        + '<span class="acts">' + act + '</span>' + '<div class="meta">' + esc(sdr ? stickLine(d) : deviceLine(d)) + '</div>');
      const lines = sdr ? d.channels.map(ch => chanOf(d, ch)) : d.kind === 'gps' ? [] : [d];
      keyedRows($('.dev-lines', el), lines, {
        key: x => x.key, cls: 'rx-line', make: '<div class="rx-info"></div><canvas class="chart rx-chart"></canvas>', empty: '',
        update: (row, x) => {
          const n = drawLineChart($('canvas', row), x, t0, t1, w);
          setHtml($('.rx-info', row), chanInfoHtml(x, n, w));
        },
      });
      const more = $('details', el);
      if (more.open) { setHtml($('.more-kv', el), rxBodyHtml(d) + (sdr ? tuneHtml(d) : '')); renderNf($('.more-nf', el), d); }
    },
  });
}

// Each line's noise floor over the window (the agent's history).
function renderNf(box, d) {
  const w = WINDOWS[S.win], { t0, t1 } = timeRange();
  const list = (d.kind === 'sdr' ? d.channels.map(ch => chanOf(d, ch)) : [d]).map(x => ({ x, h: S.hist.rx.get(x.key) }))
    .filter(o => o.h && o.h.rows.some(p => p[0] >= t0 - MIN && p[3] != null));
  keyedRows(box, list, {
    key: o => o.x.key, cls: 'nf', make: '<div class="chart-label"></div><canvas class="chart hist-nf"></canvas>', empty: '',
    update: (el, o) => {
      const pts = o.h.rows.filter(p => p[0] >= t0 - MIN && p[3] != null).map(p => [p[0] + MIN / 2, p[3]]), vals = pts.map(p => p[1]), unit = o.h.unit || '';
      setHtml($('.chart-label', el), 'Noise floor' + (o.x.kind === 'sdr' ? ' · ' + esc(Channels.mhz(o.x.freqHz)) + ' MHz' : '')
        + ' <span class="dim small">' + esc(unit) + ' · now ' + esc(vals[vals.length - 1]) + ' · ' + esc(Math.min(...vals)) + ' to ' + esc(Math.max(...vals)) + '</span>');
      Charts.draw($('canvas', el), { t0, t1, gutter: 34, lines: [{ pts, color: '--accent' }], y: { minSpan: 6, fmt: v => String(Math.round(v)) },
        tip: (t) => { let b = null; for (const p of pts) if (!b || Math.abs(p[0] - t) < Math.abs(b[0] - t)) b = p; return b && Math.abs(b[0] - t) < 3 * MIN ? Charts.hhmm(b[0]) + ' · ' + b[1] + ' ' + unit : null; } });
    },
  });
}

// The Pi itself (0.27): one chart, two lanes on one time axis. Its health,
// temperature on the left in °C and load and memory on the right in %, with
// every core busy dashed at 100 %; under it the readings that came in, a bar a
// few minutes: every message (reading) decoded from a station in Flood-Net's
// list, every one from a station not in it (lighter), and bursts that decoded
// nothing (red), those on three or more channels at the same instant apart
// from the rest, as static (pink, 0.51). Over them two lines on an axis of
// their own, how many of those messages were rain and how many water level in
// the 20 minutes up to then: rain climbs first. Messages, not bursts, because a burst can carry two or three
// (a repeater's), and messages are what Flood-Net's totals count. The bursts
// heard on air are a figure beside the chart. A point a minute from the
// agent's history (lib/history.js), kept through restarts. The sums behind it
// are web/packets.js.
const { PKT, ROLL, packetRows, reportLines } = Packets;
const BINS = [1, 2, 5, 10, 15, 30, 60].map(m => m * MIN);

function renderPi() {
  const s = S.status, c = $('#pi-c');
  if (!s || !c) return;
  const { t0, t1, zoomed } = timeRange();
  const sys = S.hist.sys, sy = s.system, cores = S.hist.cores || sy.cores || 4;
  const inView = sys.filter(p => p[0] >= t0 - MIN && p[0] <= t1 + MIN);
  const hot = (t) => t == null ? '--dim' : t > 75 ? '--bad' : t > 65 ? '--warn' : '--ok';
  const temps = inView.map(p => p[1]).filter(v => v != null);
  const tLo = temps.length ? Math.floor((Math.min(...temps) - 3) / 10) * 10 : 30;
  const tHi = Math.max(tLo + 20, temps.length ? Math.ceil((Math.max(...temps) + 3) / 10) * 10 : 60, temps.some(v => v > 60) ? 90 : 0);
  const loadPct = (v) => v == null ? null : Math.round(v / cores * 1000) / 10;
  const pctMax = Math.max(100, Math.ceil(Math.max(0, ...inView.map(p => loadPct(p[2]) || 0)) / 25) * 25);
  const memPct = sy.memMb ? Math.round((1 - sy.memMb.free / sy.memMb.total) * 100) : null;
  const bin = BINS.find(b => (t1 - t0) / b <= 90) || 60 * MIN;
  // Through the filter buttons: only readings, as a burst that decoded nothing has no owner or type to go by.
  const sift = S.filter ? S.sifted || { rows: [], since: null } : null, since = sift ? sift.since : S.hist.countedSince;
  const rows = sift ? sift.rows.map(r => [r[0], r[1], r[2], 0, 0, null, 0, r[3], r[4]]) : packetRows([...S.hist.rx.values()].map(r => r.rows));
  const lines20 = reportLines(rows, sys, since, Date.now());
  const sums = [0, 0, 0, 0, 0];
  let toldStatic = false, counted = null, rain = 0, level = 0;
  for (const r of rows) if (r[0] >= t0 && r[0] <= t1) {
    for (let i = 0; i < 5; i++) sums[i] += r[i + 1] || 0;
    if (r[5] != null) toldStatic = true;
    if (r[7] != null) { rain += r[7]; level += r[8]; counted = counted == null ? r[0] : Math.min(counted, r[0]); }
  }
  const pin = sums[0] + sums[1] + sums[2];
  let onAir = 0;
  for (const r of rows) if (r[0] >= t0 && r[0] <= t1) onAir += r[6];
  const now = [];
  now.push([sy.tempC != null ? 'Temperature ' + sy.tempC + ' °C' : 'Temperature not reported', hot(sy.tempC)]);
  now.push(['Load ' + (sy.load ? loadPct(sy.load[0]) + ' % of ' + cores + ' cores' : '—'), '--accent']);
  now.push(['Memory ' + (memPct != null ? memPct + ' %' : '—'), '--alert2']);
  // Readings and bursts are two different counts, so each says which it is.
  const pnow = [['Readings ' + pin, '--text']];
  PKT.forEach(([k, , cc, a], i) => { if (i < 3 && (sums[i] || (k !== 'unchecked' && !(sift && i)))) pnow.push([['in the list', 'not in it', 'older'][i] + ' ' + sums[i], a < 1 ? Charts.alpha(cc, Math.max(a, 0.7)) : cc, 'bar']); });
  if (!sift) pnow.push(['· Bursts ' + onAir, '--dim'], ['did not decode ' + sums[3], '--bad', 'bar']);
  if (toldStatic) pnow.push(['static ' + sums[4], '--static', 'bar']);
  if (counted != null) {
    const w = c.clientWidth < 520 ? ' ' : ' reports ';
    pnow.push(['rain' + w + rain, '--accent', 'line'], ['level' + w + level, '--warn', 'line']);
  }
  let top20 = 1;
  for (const p of lines20) if (p[1] != null && p[0] >= t0 && p[0] <= t1 + MIN) top20 = Math.max(top20, p[1], p[2]);
  const step20 = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find(s => top20 / s <= 2.5) || 2000;
  TimePlot.draw(c, { t0, t1, lanes: [
    { weight: 1.25, title: 'Health', now, axes: [
      { side: 'left', min: tLo, max: tHi, step: tHi - tLo > 40 ? 20 : 10, fmt: v => v + '°', color: '--ok',
        lines: [{ pts: sys.map(p => [p[0], p[1]]), color: hot(sy.tempC), width: 1.8 }],
        refs: temps.some(v => v > 60) ? [{ v: 80, color: '--bad', label: 'slows down at 80 °C' }] : [] },
      { side: 'right', min: 0, max: pctMax, step: pctMax > 100 ? 50 : 25, fmt: v => v + '%', color: '--accent',
        lines: [{ pts: sys.map(p => [p[0], p[3]]), color: '--alert2', width: 1.4 }, { pts: sys.map(p => [p[0], loadPct(p[2])]), color: '--accent', fill: true }],
        refs: [{ v: 100, color: '--accent', label: 'every core busy' }] },
    ] },
    { weight: 1, title: sift ? 'Readings, filtered' : 'Readings', now: pnow,
      axes: !lines20.some(p => p[1] != null && p[0] >= t0 && p[0] <= t1 + MIN) ? [] : [{ side: 'right', min: 0, max: Math.ceil(top20 / step20) * step20, step: step20, fmt: v => String(v), color: '--dim',
        title: 'lines: reports in ' + ROLL + ' min',
        lines: [{ pts: lines20.map(p => [p[0], p[2]]), color: '--warn', width: 1.7, edge: true }, { pts: lines20.map(p => [p[0], p[1]]), color: '--accent', width: 1.7, edge: true }] }],
      stacks: { bin, rows: rows.map(r => r.slice(0, 6)), colors: PKT.map(([, , cc, a]) => a < 1 ? Charts.alpha(cc, a) : cc) } },
  ] });
  TimePlot.wire(c, {
    zoom: (a, b) => setZoom([a, b]),
    reset: () => setZoom(null),
    tip: (t) => {
      let best = null;
      for (const p of inView) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
      const lines = [];
      if (best && Math.abs(best[0] - t) < Math.max(3 * MIN, (t1 - t0) / 80)) {
        lines.push(Charts.hhmm(best[0]) + (best[1] != null ? ' · ' + best[1] + ' °C' : '') + (best[2] != null ? ' · load ' + loadPct(best[2]) + ' %' : '') + (best[3] != null ? ' · memory ' + best[3] + ' %' : ''));
      }
      const b0 = Math.floor(t / bin) * bin, a = [0, 0, 0, 0, 0, 0];
      for (const r of rows) if (r[0] >= b0 && r[0] < b0 + bin) for (let i = 0; i < 6; i++) a[i] += r[i + 1] || 0;
      const n = a[0] + a[1] + a[2];
      lines.push(Charts.hhmm(b0) + '–' + Charts.hhmm(b0 + bin) + ': ' + (n ? n + ' reading' + (n === 1 ? '' : 's') : 'no readings'));
      PKT.forEach(([, words], i) => { if (a[i]) lines.push('  ' + a[i] + ' ' + words); });
      if (a[5]) lines.push('  ' + a[5] + ' bursts heard on air');
      let l20 = null;
      for (const p of lines20) if (p[1] != null && (!l20 || Math.abs(p[0] - t) < Math.abs(l20[0] - t))) l20 = p;
      if (l20 && Math.abs(l20[0] - t) <= Math.max(MIN, (t1 - t0) / 200)) lines.push('In the ' + ROLL + ' min to ' + Charts.hhmm(l20[0]) + ': ' + l20[1] + ' rain and ' + l20[2] + ' level reports');
      return lines.join('\n');
    },
  });
  // The last day under it, the stretch shown marked.
  const day1 = Date.now(), day0 = day1 - 24 * 60 * MIN, dbin = 15 * MIN, dm = new Map();
  for (const r of rows) { if (r[0] < day0) continue; const k = Math.floor(r[0] / dbin) * dbin; dm.set(k, (dm.get(k) || 0) + r[1] + r[2] + r[3] + r[4] + (r[5] || 0)); }
  TimePlot.brush($('#pi-brush'), { t0: day0, t1: day1, bin: dbin, bars: [...dm.entries()], sel: [t0, t1], right: 44,
    pick: (a, b) => setZoom([a, b]), reset: () => setZoom(null) });
  const z = $('#pi-zoomed');
  z.hidden = !zoomed;
  if (zoomed) setHtml(z, esc(Charts.hhmm(t0) + ' to ' + Charts.hhmm(t1)) + ' <button type="button" class="ghost small" data-unzoom>Back to ' + esc(WINDOWS[S.win].text) + '</button>');
  $('#pi-now').textContent = sy.load ? '· ' + sy.load[0] + ' of ' + cores + ' cores busy' : '';
  const p = sy.power, notes = [];
  if (p && p.underVoltageNow) notes.push('⚠ Under-voltage now.');
  else if (p && p.underVoltageSinceBoot) notes.push('⚠ Under-voltage since boot.');
  if (p && p.throttledNow) notes.push('⚠ Slowed down (throttled) now.');
  else if (p && p.throttledSinceBoot) notes.push('Throttled at some point since boot.');
  notes.push(sys.length < 3 ? 'The chart fills in a point a minute.' : 'A point a minute, the last day kept through restarts. Readings: ' + Math.round(bin / MIN) + ' min a bar.');
  // What the lines and the pink start from, while the stretch shown goes back further.
  const from = Math.max(since || 0, 0);
  if (sift && sift.failed) notes.unshift('Could not count through the filters just now.');
  else if (sift) notes.unshift('Filtered, with bursts that did not decode left out' + (from > t0 + bin ? '. Counted since ' + (Date.now() - from > 20 * 3600 * 1000 ? 'yesterday ' : '') + Charts.hhmm(from) + ', when the filters began' : '') + '.');
  else if (from > t0 + bin) notes.push('Rain, level and static counted since ' + Charts.hhmm(from) + '.');
  if (!sift && counted != null && !toldStatic && sums[3]) notes.push('Static is told only where the Pi hears 3 or more channels.');
  notes.push('Drag across the chart to zoom in, double-click to go back.');
  $('#pi-note').textContent = notes.join(' ');
}
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('[data-unzoom]')) setZoom(null); });

// The stations heard most in this session's readings (the newest 500).
function renderTopHeard() {
  const box = $('#top-heard');
  if (!box) return;
  const by = new Map();
  for (const r of S.readings) {
    const k = r.protocol + ':' + r.alert_id;
    let o = by.get(k);
    if (!o) { o = { r, n: 0, best: null }; by.set(k, o); }
    o.n++;
    const sig = r.snr_db != null ? r.snr_db : null;
    if (sig != null && (o.best == null || sig > o.best)) o.best = sig;
  }
  const top = [...by.values()].sort((a, b) => b.n - a.n || b.r.t - a.r.t).slice(0, KIOSK ? 8 : 10);
  setHtml(box, top.length ? top.map(o => {
    const r = o.r;
    return '<tr><td class="wrap">' + (r.station ? ownerLogo(r.station) + esc(r.station.name) : '<span class="dim">—</span>') + '</td><td class="num">' + protoTag(r.protocol) + ' ' + esc(r.alert_id)
      + '</td><td class="num"><b>' + o.n + '</b></td><td><b>' + esc(r.eng) + '</b></td><td class="dim small">' + (o.best != null ? esc('SNR ' + Math.round(o.best) + ' dB') : r.rssi_dbm != null ? esc(r.rssi_dbm + ' dBm') : '—')
      + '</td><td class="dim small">' + esc(ago(Date.now() - r.t)) + '</td></tr>';
  }).join('') : '<tr><td colspan="6" class="dim">Nothing heard yet.</td></tr>');
}

// ── tuning help: the ppm and gain to set (lib/devices/tune-help.js) ─────────

const sgn = (v) => (v > 0 ? '+' : '') + v;
const dB = (g) => (g == null ? 'AGC' : g + ' dB');

// A few words for the dashboard's line: what to change, if anything.
function tuneHint(d) {
  const t = d.tuneHelp;
  if (!t) return '';
  const bits = [];
  if (t.ppm && t.ppm.state === 'change') bits.push('ppm ' + sgn(t.ppm.suggest));
  if (t.gain && t.gain.state === 'change') bits.push('gain ' + dB(t.gain.suggest));
  return bits.length ? '⚙ suggests ' + bits.join(', ') : '';
}

function tuneButton(d, what, value, label) {
  return '<button type="button" class="small" data-tune="' + what + '" data-key="' + esc(d.key) + '" data-name="' + esc(d.name) + '" data-value="' + esc(value) + '">' + esc(label) + '</button>';
}

function tuneHtml(d) {
  const t = d.tuneHelp;
  if (!t) return '';
  const p = t.ppm, g = t.gain;
  let ph;
  if (p.state === 'measuring') {
    ph = '<span class="dim">measuring — ' + p.bursts + ' of ' + p.need.bursts + ' decoded bursts, from ' + p.stations + ' of ' + p.need.stations + ' stations, so far</span>';
  } else {
    const meas = 'its bursts arrive as if it were ' + sgn(p.estimate) + ' ppm off, from ' + p.bursts + ' bursts by ' + p.stations + ' stations (' + (p.spread < 0.5 ? 'they agree closely' : 'they agree within ' + p.spread + ' ppm') + ')'
      + (p.spread > 2 ? ' — they disagree a lot: check against a signal you know' : '');
    ph = p.state === 'ok'
      ? '<span class="status ok">✓ ' + esc(sgn(p.set)) + ' ppm is right</span> <span class="dim">— ' + esc(meas) + '</span>'
      : '<b>' + esc(sgn(p.suggest)) + ' ppm</b> (now ' + esc(sgn(p.set)) + ') <span class="dim">— ' + esc(meas) + '</span>' + tuneButton(d, 'ppm', p.suggest, 'Set ' + sgn(p.suggest) + ' ppm');
  }
  let gh;
  const strongest = g.strongest != null ? 'the strongest bursts peak at ' + g.strongest + ' dBFS' : '';
  if (g.state === 'measuring') gh = '<span class="dim">measuring — ' + g.bursts + ' of ' + g.need.bursts + ' bursts heard at ' + esc(dB(g.set)) + ' so far</span>';
  else if (g.state === 'ok') gh = '<span class="status ok">✓ ' + esc(dB(g.set)) + ' is right</span> <span class="dim">— ' + esc(strongest) + ', with room below full scale</span>';
  else {
    const why = g.why === 'clipping' ? (g.set == null ? 'the tuner\'s AGC lets the ADC clip (' + (d.level ? d.level.clipPct : '?') + '% of samples) — a fixed gain stops it'
      : 'the ADC is clipping (' + (d.level ? d.level.clipPct : '?') + '% of samples) — something strong in the slice the stick hears, on a channel or not')
      : g.why === 'saturated' ? g.saturated + ' of ' + g.bursts + ' bursts reached the ADC\'s full scale, so the strongest stations are louder than it can show — and decode worse'
      : strongest + ': room for more gain before the strongest saturate';
    gh = '<b>' + esc(dB(g.suggest)) + '</b> (now ' + esc(dB(g.set)) + ') <span class="dim">— ' + esc(why) + '</span>' + tuneButton(d, 'gain', g.suggest, 'Set ' + dB(g.suggest));
  }
  return '<div class="tune"><div class="chart-label">Tuning help <span class="dim small">— from what this stick has heard since the agent started; the button sets it for this stick only</span></div>'
    + kv([['Frequency correction', ph], ['Gain', gh]]) + '</div>';
}

// Sets one stick's own ppm or gain: its entry in receivers.sdrDevices.
async function applyTune(b) {
  const what = b.dataset.tune, v = Number(b.dataset.value);
  const text = what === 'ppm' ? 'frequency correction to ' + sgn(v) + ' ppm' : 'gain to ' + v + ' dB';
  if (!confirm('Set ' + b.dataset.name + '\'s ' + text + '? Its rtl_sdr restarts, so a burst may be missed for a second or two.')) return;
  b.disabled = true;
  try {
    const cfg = (await api('/api/config')).config;
    const list = (cfg.receivers.sdrDevices || []).map(e => Object.assign({}, e));
    const d = S.status.devices.sdrs.find(x => x.key === b.dataset.key);
    let e = list.find(x => x.key === b.dataset.key) || (d && list.find(x => !x.key && x.serial && x.serial === d.device.serial));
    if (!e) { e = {}; list.push(e); }
    e.key = b.dataset.key; delete e.serial;
    e[what === 'ppm' ? 'ppm' : 'gainDb'] = v;
    const r = await api('/api/config', { method: 'PUT', body: { config: { receivers: { sdrDevices: list } } } });
    S.config = r.config;
    refresh();
  } catch (err) { alert(err.message); b.disabled = false; }
}
document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-tune]'); if (b && !b.disabled) applyTune(b); });

// ── receivers tab ───────────────────────────────────────────────────────────

function kv(rows) { return '<div class="kv">' + rows.filter(r => r[1] != null && r[1] !== '').map(([k, v]) => '<div>' + esc(k) + '</div><div>' + v + '</div>').join('') + '</div>'; }

const OWN_LABELS = { name: 'name', enabled: 'on/off', freqHz: 'frequency', format: 'format', moreChannels: 'more channels', sampleRate: 'window',
  sampleRateMin: 'narrowest window', sampleRateMax: 'widest window', gainDb: 'gain', ppm: 'ppm', biasTee: 'bias tee', squelchDb: 'squelch' };

// A stick's window: how wide, and whether it is the narrowest its channels
// allow (within the narrowest and widest set) or one set by hand.
function windowText(d) {
  const t = d.tune || {};
  if (!t.auto) return 'a ' + SdrPlan.width(d.sampleRate) + ' window (as set' + (t.needs && t.needs > d.sampleRate ? ' — its channels need ' + SdrPlan.width(t.needs) : t.needs && t.needs < d.sampleRate ? ', wider than its channels need' : '') + ')';
  const lim = [t.minRate ? 'no narrower than ' + SdrPlan.width(t.minRate) : '', t.maxRate ? 'no wider than ' + SdrPlan.width(t.maxRate) : ''].filter(Boolean).join(', ');
  return 'a ' + SdrPlan.width(d.sampleRate) + ' window (automatic' + (lim ? ', ' + lim : '')
    + (t.capped ? (t.needs ? ' — its channels need ' + SdrPlan.width(t.needs) : ' — no window holds them all') : t.needs && t.needs < d.sampleRate ? ', wider than its channels need' : '') + ')';
}

// What a stick's decoders take of this Pi.
function loadText(l) {
  return (l.cores < 0.995 ? Math.max(1, Math.round(l.cores * 100)) + ' % of a core' : (Math.round(l.cores * 10) / 10) + ' cores')
    + (l.decoders > 1 ? ' (' + l.decoders + ' decoders, the busiest ' + Math.round(l.most * 100) + ' %)' : '');
}

// How rtl_sdr was pointed at the stick, and whether it was seen to open it.
function openedText(o) {
  if (o.how === 'only') return 'the only stick';
  return 'rtl_sdr -d ' + o.arg + (o.how === 'serial' ? ' (its serial)' : '') + (o.checked ? ', seen to be this stick' : o.checked === false ? ', not checked' : '');
}

function rxBodyHtml(d) {
  const multi = d.kind === 'sdr' && d.channels && d.channels.length > 1;
  const rows = [['State', esc(stateLabel(d.state)) + (d.error ? ' — ' + esc(d.error) : '')]];
  // A stick with several channels has a receiver id for each: in its table.
  if (!multi) rows.push(['Flood-Net receiver id', d.pointId ? '<code>' + esc(d.pointId) + '</code>' : '']);
  if (d.kind === 'sdr') {
    rows.push(['Stick', esc([d.model, d.tuner, d.device.serial && 'SN ' + d.device.serial, 'USB ' + d.device.usb].filter(Boolean).join(' · '))]);
    rows.push(['USB port', esc(d.device.port || '?') + (d.opened ? ' <span class="dim">· ' + esc(openedText(d.opened)) + '</span>' : '')]);
    if (d.state === 'unplugged') rows.push(['Last seen', d.lastSeen ? esc(ago(Date.now() - d.lastSeen) + ' (' + new Date(d.lastSeen).toLocaleString() + ')') : '—']);
    const tuner = ', gain ' + (d.gainDb == null ? 'auto' : d.gainDb + ' dB') + (d.ppm ? ', ' + d.ppm + ' ppm' : '') + (d.biasTee ? (d.biasOn ? ', bias tee ON' : ', bias tee not on') : d.biasOn ? ', bias tee still ON' : '');
    if (multi) {
      const t = d.tune || {};
      rows.push(['Tuned', esc(windowText(d) + ' around ' + (d.centerHz / 1e6).toFixed(4) + ' MHz' + tuner)
        + (t.dcHz != null ? ' <span class="dim">· the nearest channel ' + Math.round(t.dcHz / 1000) + ' kHz from the DC spike, '
          + Math.round(t.mirrorHz / 1000) + ' kHz from another\'s mirror image</span>' : '')]);
    } else {
      rows.push(['Tuned', esc((d.freqHz / 1e6).toFixed(4) + ' MHz channel, ' + windowText(d) + tuner)]);
      rows.push(['Format', esc(FORMAT_NAMES[d.format] || d.format) + (d.channels && d.channels[0] && d.channels[0].recording ? ' <span class="dim">· every burst recorded (Settings → Recordings)</span>' : '')]);
    }
    rows.push(['Settings', esc(d.own.length ? 'its own ' + d.own.map(f => OWN_LABELS[f] || f).join(', ') + '; the rest shared' : 'the shared ones') + ' — <a href="#set-sdr">change</a>']);
    if (d.level) {
      rows.push(['Signal', esc('ADC ' + d.level.dbfs + ' dBFS' + (d.level.clipPct ? ', clipping ' + d.level.clipPct + '%' : '')
        + (multi ? '' : ' · channel ' + d.level.chDb + ' dB, floor ' + d.level.nfDb + ' dB' + (d.level.open ? ' · squelch OPEN' : '')))]);
    }
    rows.push(['Heard', esc((multi ? 'on all its channels: ' : '') + d.counts.bursts + ' bursts, ' + d.counts.decodes + ' readings, ' + d.counts.shadows + ' bit-flip shadows set aside, ' + d.counts.undecoded + ' undecoded'
      + (d.counts.alert2 || d.counts.alert2Bad ? ' · ALERT2: ' + alert2Text(d.counts) : ''))]);
    if (d.counts.compared) rows.push([d.counts.comparePair === 'lean-light' ? 'Light decoder' : 'Lean decoder', esc(compareText(d.counts))]);
    if (d.counts.watchSamples) rows.push(['Around bursts', esc(watchText(d.counts))]);
    if (!multi && d.level && d.level.nfDb != null) rows.push(['Noise floor', esc(d.level.nfDb + ' dBFS in the channel (squelch opens ' + (d.level.nfDb + (d.squelchDb ?? 8)).toFixed(1) + ' dBFS)')]);
    if (!multi && d.lastBurst) {
      const b = d.lastBurst, sat = b.peakDb != null && b.peakDb >= SATURATED_DBFS;
      rows.push(['Last burst', esc('peak ' + b.peakDb + ' dBFS over floor ' + b.nfDb + ' · ' + (sat ? '≥ ' : '') + snrText(b.snrDb) + ' · ' + b.ms + ' ms, ' + ago(Date.now() - b.t))
        + (sat ? ' <span style="color: var(--warn)">⚠ saturated — reached the ADC full scale; lower the gain until bursts peak below ' + SATURATED_DBFS + ' dBFS</span>' : '')]);
    }
    if (!multi && d.lastDecode) rows.push(['Last decode', esc(decodeText(d.lastDecode))]);
    if (d.load) rows.push(['Decoding', esc(loadText(d.load) + (d.load.most > 0.8 ? ' — near its limit: a narrower window, or fewer channels (Settings → RTL-SDR)' : ''))]);
    rows.push(['Samples', esc(d.rateKsps + ' ksps arriving' + (d.counts.restarts ? ', rtl_sdr restarted ' + d.counts.restarts + '×' : '') + (d.counts.dropped ? ', ' + Math.round(d.counts.dropped / 1e6) + ' MB dropped (CPU)' : ''))]);
    if (d.stderr && d.stderr.length) rows.push(['rtl_sdr says', '<span class="mono small">' + esc(d.stderr.join(' | ')) + '</span>']);
    if (multi) return kv(rows) + channelTable(d);
  } else {
    rows.push(['Port', '<code>' + esc(d.port.byId || d.port.dev) + '</code>' + (d.port.usb ? ' <span class="dim">USB ' + esc(d.port.usb.vid + ':' + d.port.usb.pid + ' ' + [d.port.usb.manufacturer, d.port.usb.product].filter(Boolean).join(' ')) + '</span>' : '')]);
    rows.push(['Line', esc((d.port.acm ? 'USB CDC' : (d.port.baud || '?') + ' baud 8N1') + (d.port.driver ? ' · ' + d.port.driver : ''))]);
    if (d.how) rows.push(['Recognised by', esc(d.how)]);
    rows.push(['Data', esc(d.rx + ' bytes' + (d.lastRxAgoMs != null ? ', last ' + ago(d.lastRxAgoMs) : '') + (d.reconnects ? ' · reconnected ' + d.reconnects + '×' : ''))]);
    const q = d.detail || {};
    if (d.kind === 'quansheng') {
      rows.push(['Radio', esc([q.firmware ? 'firmware ' + q.firmware : q.legacy ? 'legacy (DP32G030) firmware' : null, q.console ? 'USB console' : 'UART (records only)', q.freq ? q.freq + ' MHz' : null].filter(Boolean).join(' · '))]);
      if (q.battery) rows.push(['Battery', esc(q.battery.pct + '% (' + (q.battery.mv / 1000).toFixed(2) + ' V)')]);
      if (q.nf_dbm != null) rows.push(['Noise floor', esc(q.nf_dbm + ' dBm, RSSI ' + q.rssi_dbm + ' dBm' + (q.squelch ? ', squelch open' : ''))]);
      if (q.stationTable) rows.push(['Station table', esc(q.stationTable)]);
      if (q.log) rows.push(['Flash log', esc(q.log.state + ' ' + q.log.count + '/' + q.log.cap)]);
      rows.push(['Decoded', esc(q.counts.dec + ' readings, ' + q.counts.bst + ' bursts (' + q.counts.undecoded + ' undecoded)')]);
      if (q.bootloader) rows.push(['Note', 'The radio is in its bootloader (waiting to be flashed).']);
    } else if (d.kind === 'ert-a2') {
      rows.push(['Wire format', esc(q.format === 'ascii' ? 'RS-232 ALERT2 ASCII (receiver clock, no RSSI)' : q.format === 'bin' ? 'USB binary (RSSI, no receiver clock)' : 'not seen yet')]);
      if (q.counts) rows.push(['Frames', esc(q.counts.frames + ' (' + q.counts.bad + ' would not decode), ' + q.counts.readings + ' readings')]);
      if (q.decoder) rows.push(['Decoder address', esc(q.decoder)]);
      if (q.receiverClockSkewS != null) rows.push(['Receiver clock', esc((q.receiverClockSkewS >= 0 ? '+' : '') + Math.round(q.receiverClockSkewS) + ' s from the network\'s')]);
      if (q.note) rows.push(['Note', esc(q.note)]);
    } else if (d.kind === 'gps') {
      rows.push(['Fix', esc(q.fix ? (q.fix.lat != null ? q.fix.lat.toFixed(6) + ', ' + q.fix.lon.toFixed(6) + ' ±' + q.fix.accuracy_m + ' m' : 'yes') + (q.fix.alt != null ? ', ' + q.fix.alt + ' m' : '') : 'none')]);
      rows.push(['Satellites', esc((q.sats ?? '—') + (q.hdop != null ? ', HDOP ' + q.hdop : ''))]);
    }
  }
  return kv(rows);
}

// A channel's last reading: legacy ALERT's with its votes, ALERT2's with no need of any (each block has its parity).
function decodeText(ld) {
  return ld.id + ' = ' + ld.value + ' (' + (ld.fmt === 'ALERT2' ? 'ALERT2' : ld.votes + ' votes') + ') ' + ago(Date.now() - ld.t);
}

function alert2Text(c) {
  return (c.alert2 || 0) + ' frame' + (c.alert2 === 1 ? '' : 's') + (c.alert2Bad ? ' (' + c.alert2Bad + ' more would not decode)' : '');
}

// A stick's channels, a row each: each one a receiver of its own.
function channelTable(d) {
  const unplugged = d.state === 'unplugged';
  const rows = d.channels.map(ch => {
    const lv = ch.level, c = ch.counts, ld = ch.lastDecode;
    const signal = !ch.inBand ? '<span style="color: var(--warn)">⚠ ' + esc(noFit(ch)) + '</span>'
      : lv ? esc(lv.chDb + ' dB, floor ' + lv.nfDb + (lv.open ? ' · OPEN' : '')) : '<span class="dim">' + (unplugged ? '—' : 'starting…') + '</span>';
    return '<tr><td>' + esc(Channels.mhz(ch.freqHz)) + ' MHz' + (ch.recording ? ' <span class="dim small" title="Every burst kept as IQ: Settings → Recordings">● recording</span>' : '') + '</td><td>' + esc(FORMAT_NAMES[ch.format] || ch.format) + '</td><td><code class="small">' + esc(ch.pointId) + '</code></td>'
      + '<td>' + signal + '</td><td>' + esc(c.bursts + ' bursts, ' + c.decodes + ' readings' + (c.undecoded ? ', ' + c.undecoded + ' undecoded' : '')
        + (c.alert2 || c.alert2Bad ? ', ALERT2 ' + alert2Text(c) : '')) + '</td>'
      + '<td>' + (ld ? esc(decodeText(ld)) : '<span class="dim">—</span>') + '</td>'
      + '<td class="num"' + (ch.busy > 0.8 ? ' style="color: var(--warn)" title="Near its limit: it may fall behind and drop samples"' : '') + '>' + (ch.busy != null ? Math.round(ch.busy * 100) + ' %' : '<span class="dim">—</span>') + '</td></tr>';
  });
  return '<div class="table-wrap chans"><table><thead><tr><th>Channel</th><th>Format</th><th>Flood-Net receiver id</th><th>Signal</th><th>Heard</th><th>Last decode</th>'
    + '<th class="num" title="How busy its decoder is: the share of its thread\'s time spent working">Decoder busy</th></tr></thead><tbody>'
    + rows.join('') + '</tbody></table></div>';
}

// ── radio: every stick's slice on one spectrum and one waterfall ──────────
// Each stick's spectrum (256 bins, in each status) is put on one frequency
// axis, in dB over that stick's own noise floor so that sticks at other gains
// read alike. The waterfall keeps a row each time they change — the loudest
// stick at each frequency — newest at the top. A stick's spectrum is four
// short looks a second (alert-dsp.js), which a short burst can fall between,
// so every burst a channel heard is marked on its row too: its SNR across its
// channel.
//
// A stick's outer tenth either side is the edge of its window: the RTL2832U's
// filter rolls off there, and a signal just past one edge folds back in at
// the other (SdrPlan.USABLE keeps channels out of it). So where a stick hears
// a frequency in its middle, that is what is drawn; another stick's edge only
// where no middle reaches, and hatched — at Test Bench (October 2026), 151.575
// just past the top of a 240 kHz window showed as "packets" on 151.337.
//
// The close-up (0.32) has rows of its own (web/closeup.js), a column for each
// of the Pi's fine bins (about 500 Hz) across its span alone, with its own
// floor and colour scale: a burst there is its own shape, not a bar. Its rows
// are the live traces, four a second (0.44), and where there are none the
// status's fine looks (spectrum.zoom: the strongest of 50 looks, a row a
// second). From a Pi without either, the whole window's rows, cut down.

const WF_ROWS = 120, WF_COLS = 720;
// The rows kept, for each: the whole window shows WF_ROWS of them (one every
// 2 s); the close-up, by the second, as many as its height takes.
const ZMAX_ROWS = 360;
const zoomRows = (zc) => CloseUp.rows((zc && zc.clientHeight) || 300, ZMAX_ROWS);
S.live = {};   // stick → its live trace (web/livetrace.js)
S.radio = { sig: '', rows: [], times: [], span: null, hi: 30, last: '', burstT: Date.now() };

// The quietest fifth of a row of dB: its noise floor.
function fifth(db) { return Array.from(db).sort((a, b) => a - b)[Math.floor(db.length * 0.2)]; }

// The sticks with a spectrum now, each with its colour, slice and noise floor (its quietest fifth).
function radioSticks() {
  const out = [];
  for (const d of (S.status && S.status.devices.sdrs) || []) {
    const sp = d.spectrum;
    if (!sp || !sp.db || !sp.db.length || d.state === 'unplugged') continue;
    const sorted = Array.from(sp.db).sort((a, b) => a - b);
    const mid = SdrPlan.USABLE * sp.rate / 2;
    const z = sp.zoom && sp.zoom.db && sp.zoom.db.length ? sp.zoom : null;
    out.push({ d, sp, color: stickColor(d), floor: sorted[Math.floor(sorted.length * 0.2)], lo: sp.centerHz - sp.rate / 2, hi: sp.centerHz + sp.rate / 2,
      mlo: sp.centerHz - mid, mhi: sp.centerHz + mid, z, zfloor: z ? fifth(z.db) : null,
      live: LiveTrace.fresh(S.live[d.key], Date.now()) ? S.live[d.key] : null });
  }
  return out;
}

// Whether hz is in a stick's middle rather than at its window's edge.
function inMiddle(st, hz) { return hz >= st.mlo && hz <= st.mhi; }

// The stretches of lo–hi only a window's edge reaches, [loHz, hiHz] each, at
// the waterfall's columns.
function edgeSpans(sticks, lo, hi) {
  const out = [], w = (hi - lo) / WF_COLS;
  let from = null;
  for (let i = 0; i <= WF_COLS; i++) {
    const hz = lo + (i + 0.5) * w;
    const edge = i < WF_COLS && !sticks.some(s => inMiddle(s, hz)) && sticks.some(s => hz >= s.lo && hz <= s.hi);
    if (edge && from == null) from = lo + i * w;
    else if (!edge && from != null) { out.push([from, lo + i * w]); from = null; }
  }
  return out;
}

// Diagonal lines across x0–x1, y0–y1, on one grid however many stretches.
function hatch(g, x0, x1, y0, y1, style, step, width) {
  g.save();
  g.beginPath(); g.rect(x0, y0, x1 - x0, y1 - y0); g.clip();
  g.strokeStyle = style; g.lineWidth = width; g.beginPath();
  for (let x = Math.floor((x0 - (y1 - y0)) / step) * step; x < x1; x += step) { g.moveTo(x, y1); g.lineTo(x + (y1 - y0), y0); }
  g.stroke();
  g.restore();
}

// dB over a stick's floor at hz; null outside its slice.
function levelAt(st, hz) {
  const f = (hz - st.lo) / (st.hi - st.lo), db = st.sp.db;
  return f < 0 || f > 1 ? null : db[Math.min(db.length - 1, Math.round(f * (db.length - 1)))] - st.floor;
}

// The close-up's new rows in this status, oldest first: one for each second
// the Pi looked (its last two), each { t, of: a stick → its look }. One the
// page already has is left out. From sticks without fine looks, the whole
// window's row stands for both seconds.
function zoomLooks(sticks, last, now) {
  const fine = sticks.filter(st => st.z && st.z.looks && st.z.looks.length);
  if (!fine.length) return [{ t: now - 1000, of: null }, { t: now, of: null }];
  const out = [];
  for (let k = 2; k >= 1; k--) {
    const of = new Map();
    let t = 0;
    for (const st of fine) {
      const l = st.z.looks[st.z.looks.length - k];
      if (!l) continue;
      of.set(st, { db: l.db, floor: fifth(l.db) });
      if (l.t > t) t = l.t;
    }
    if (of.size && t > (last || 0) + 300) { out.push({ t, of }); last = t; }
  }
  return out;
}

function collectSpectra() {
  const sticks = radioSticks(), R = S.radio;
  if (!sticks.length) return;
  const lo = Math.min(...sticks.map(s => s.lo)), hi = Math.max(...sticks.map(s => s.hi)), zs = zoomSpan(sticks, { span: [lo, hi] });
  const sig = sticks.map(s => s.d.key + ':' + s.sp.centerHz + ':' + s.sp.rate).join('|') + '|' + (zs ? zs.join(':') : '');
  if (sig !== R.sig) Object.assign(R, { sig, rows: [], zrows: [], zlast: 0, times: [], marks: [], span: [lo, hi], zspan: zs, zcols: 0, zhi: 30, last: '', burstT: Date.now() - 2000 });
  const fp = sticks.map(s => s.sp.db.slice(0, 6).join(',') + s.sp.db[s.sp.db.length >> 1]).join('|');
  if (fp === R.last) return;
  R.last = fp;
  const row = new Float32Array(WF_COLS);
  let top = 20;
  for (let i = 0; i < WF_COLS; i++) {
    const hz = lo + (i + 0.5) / WF_COLS * (hi - lo);
    let v = NaN, edge = NaN;
    for (const s of sticks) {
      const x = levelAt(s, hz);
      if (x == null) continue;
      if (inMiddle(s, hz)) { if (!(x <= v)) v = x; } else if (!(x <= edge)) edge = x;
    }
    if (v !== v) v = edge;
    row[i] = v;
    if (v > top) top = v;
  }
  // The bursts since the last row, on their channels.
  const chanHz = new Map(), rowT = Date.now();
  for (const st of sticks) for (const ch of st.d.channels || []) chanHz.set(ch.key, ch.freqHz);
  if (!R.marks) R.marks = [];
  for (const b of S.bursts) {
    if (b.t <= R.burstT) break;
    const hz = chanHz.get(b.key), snr = b.peakDb != null && b.nfDb != null ? b.peakDb - b.nfDb : null;
    if (hz == null) continue;
    // Where it landed, for the station's name beside it (web/board.js).
    R.marks.unshift({ t: rowT, hz, b });
    if (snr == null) continue;
    const c0 = Math.floor((hz - 5000 - lo) / (hi - lo) * WF_COLS), c1 = Math.ceil((hz + 5000 - lo) / (hi - lo) * WF_COLS);
    for (let i = Math.max(0, c0); i <= Math.min(WF_COLS - 1, c1); i++) if (!(row[i] >= snr)) row[i] = snr;
    if (snr > top) top = snr;
  }
  if (S.bursts.length) R.burstT = Math.max(R.burstT, S.bursts[0].t);
  // The close-up's rows, one a second: the fine looks where there are any, else
  // this row cut down. They set its colours too, whatever its rows come from.
  // The Pi's own screen keeps to 480 columns: the Pi does the drawing.
  if (zs && !R.zcols) { const bins = sticks.filter(st => st.z).map(st => st.z.binHz); R.zcols = CloseUp.cols(zs, KIOSK || !bins.length ? 0 : Math.min(...bins)); }
  if (zs) for (const look of zoomLooks(sticks, R.zlast, rowT)) {
    const n = R.zcols, zrow = new Float32Array(n), cw = (zs[1] - zs[0]) / n, first = !R.zlast;
    if (look.of) {
      const cuts = [...look.of].map(([st, l]) => CloseUp.cut(l.db, st.z.lo, st.z.binHz, l.floor, zs, n));
      for (let j = 0; j < n; j++) { let v = NaN; for (const c of cuts) if (!(c[j] <= v)) v = c[j]; zrow[j] = v; }
    } else for (let j = 0; j < n; j++) zrow[j] = row[Math.min(WF_COLS - 1, Math.floor((zs[0] + (j + 0.5) * cw - lo) / (hi - lo) * WF_COLS))];
    let ztop = 20;
    for (const v of zrow) if (v > ztop) ztop = v;
    CloseUp.second(R.zrows, look.t, zrow);
    R.zlast = look.t;
    R.zhi = first ? Math.min(60, ztop) : R.zhi * 0.92 + Math.min(60, ztop) * 0.08;
  }
  CloseUp.trim(R.zrows, ZMAX_ROWS);
  R.rows.unshift(row); R.times.unshift(rowT);
  if (R.rows.length > ZMAX_ROWS) { R.rows.length = ZMAX_ROWS; R.times.length = ZMAX_ROWS; }
  const oldest = R.times[R.times.length - 1];
  while (R.marks.length && R.marks[R.marks.length - 1].t < oldest) R.marks.pop();
  R.hi = R.rows.length > 1 ? R.hi * 0.85 + Math.min(60, top) * 0.15 : Math.min(60, top);
}

// Every channel of every stick in the picture: { hz, st, ch }.
function radioChannels(sticks) {
  const out = [];
  for (const st of sticks) for (const ch of st.d.channels || []) if (ch.inBand !== false) out.push({ hz: ch.freqHz, st, ch });
  return out.sort((a, b) => a.hz - b.hz);
}

function nearestChannel(sticks, hz) {
  let best = null;
  for (const c of radioChannels(sticks)) {
    const tol = Math.max(6250, c.st.sp.rate / c.st.sp.db.length);
    if (Math.abs(c.hz - hz) <= tol && (!best || Math.abs(c.hz - hz) < Math.abs(best.hz - hz))) best = c;
  }
  return best;
}

function drawRadio() {
  const card = $('#radio');
  if (!card || !S.status) return;
  const sticks = radioSticks(), R = S.radio;
  card.hidden = !sticks.length || !R.span;
  if ($('#whole-card')) $('#whole-card').hidden = card.hidden;
  if (card.hidden) return;
  if ($('#whole-legend')) setHtml($('#whole-legend'), sticks.map(st => '<span class="lg" style="--c: var(' + st.color + ')"><i></i>' + esc(st.d.name)
    + ' <span class="dim">' + (st.lo / 1e6).toFixed(2) + '–' + (st.hi / 1e6).toFixed(2) + ' MHz</span></span>').join(''));
  setHtml($('#radio-legend'), sticks.map(st => '<span class="lg" style="--c: var(' + st.color + ')"><i></i>' + esc(st.d.name)
    + ' <span class="dim">' + (st.lo / 1e6).toFixed(2) + '–' + (st.hi / 1e6).toFixed(2) + ' MHz</span></span>').join(''));
  $('#radio-note').textContent = '— every stick\'s slice; dB over each stick\'s own noise floor';
  const span = Math.round((R.times[0] - R.times[Math.min(R.times.length, WF_ROWS) - 1]) / 1000), edges = edgeSpans(sticks, R.span[0], R.span[1]);
  const mins = span >= 60 ? 'the last ' + Math.round(span / 60) + ' min' : 'filling in';
  if ($('#whole-foot')) $('#whole-foot').textContent = 'Every stick\'s whole window: the trace a look every 2 s, the waterfall ' + mins + '. The dashed box is the close-up above.'
    + (edges.length ? ' Hatched: the edge of a stick\'s window, where a signal just beyond it folds back in — not a station of its own.' : '');
  drawSpec($('#spec-c'), sticks, R, edges);
  const wc = $('#wf-c'), hv = S.hover && S.hover.key === 'radio' ? S.hover : null;
  wc.dataset.rows = WF_ROWS;
  if (R.rows.length) {
    Charts.waterfall(wc, R.rows.slice(0, WF_ROWS), 0, Math.max(20, R.hi), hv ? { x: (hv.hz - R.span[0]) / (R.span[1] - R.span[0]), row: hv.row } : null);
    // Each channel a tick along the top, in its stick's colour.
    const g = wc.getContext('2d'), k = wc.width / (R.span[1] - R.span[0]), dpr = window.devicePixelRatio || 1;
    for (const [a, b] of edges) {
      const x0 = Math.round((a - R.span[0]) * k), x1 = Math.round((b - R.span[0]) * k);
      g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(x0, 0, x1 - x0, wc.height);
      hatch(g, x0, x1, 0, wc.height, 'rgba(255,255,255,0.16)', 7 * dpr, dpr);
    }
    for (const c of radioChannels(sticks)) {
      g.fillStyle = Charts.alpha(c.st.color, 0.95);
      g.fillRect(Math.round((c.hz - R.span[0]) * k) - dpr, 0, 2 * dpr, 7 * dpr);
    }
    const z = zoomSpan(sticks, R);
    if (z) {
      // Where the close-up below is, dashed on the whole window.
      const x0 = Math.round((z[0] - R.span[0]) * k), x1 = Math.round((z[1] - R.span[0]) * k);
      g.strokeStyle = Charts.alpha('--accent', 0.8); g.lineWidth = dpr; g.setLineDash([4 * dpr, 3 * dpr]);
      g.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, wc.height - 1); g.setLineDash([]);
    } else if (typeof drawWfLabels === 'function') drawWfLabels(wc);
    drawZoom(sticks, R, z);
  }
  wireRadioHover();
}

// The close-up (0.27): the monitored channels and 25 kHz either side, when
// that is a good deal narrower than the whole window. → [lo, hi] or null.
const ZOOM_PAD_HZ = 25e3;
function zoomSpan(sticks, R) {
  const ch = radioChannels(sticks);
  if (!ch.length || !R.span) return null;
  const lo = Math.max(R.span[0], ch[0].hz - ZOOM_PAD_HZ), hi = Math.min(R.span[1], ch[ch.length - 1].hz + ZOOM_PAD_HZ);
  return hi > lo && hi - lo < 0.7 * (R.span[1] - R.span[0]) ? [lo, hi] : null;
}

// Each close-up channel's repeater: the one most readings on it came through
// over the waterfall's time (the newest row to the oldest). Steady, where the
// last one heard would flicker. → [{ name, n, of, maybe, others }|null] per channel.
function channelRepeaters(chans, R) {
  const zr = R.zrows || [], t0 = zr.length ? (CloseUp.at(zr, (R.zshow || WF_ROWS) - 0.5) || zr[zr.length - 1]).t : 0;
  const tally = chans.map(() => ({ by: {}, of: 0, maybe: {} }));
  for (const r of S.readings) {
    const t = r.burstT || r.t;
    if (t < t0) break;
    const f = Number(r.freq_mhz) * 1e6;
    if (!Number.isFinite(f) || !r.via) continue;
    let k = -1;
    chans.forEach((c, i) => { if (Math.abs(c.hz - f) <= 3000 && (k < 0 || Math.abs(c.hz - f) < Math.abs(chans[k].hz - f))) k = i; });
    if (k < 0) continue;
    const T = tally[k];
    T.of++;
    const v = r.via, name = v.how === 'alert2' ? v.via[v.via.length - 1] : (v.how === 'via' || v.how === 'maybe') ? v.via[0] : null;
    if (!name) continue;
    const key = shortVia(name);
    T.by[key] = (T.by[key] || 0) + 1;
    if (v.how === 'maybe') T.maybe[key] = true;
  }
  return tally.map(T => {
    const top = Object.entries(T.by).sort((a, b) => b[1] - a[1]);
    if (!top.length) return null;
    return { name: top[0][0], n: top[0][1], of: T.of, maybe: !!T.maybe[top[0][0]], others: top.slice(1, 3).map(([name, n]) => ({ name, n })) };
  });
}

// Where a burst's carrier was, Hz off its channel, as the Pi measured it
// (lib/devices/carrier.js, to a few tens of Hz); null while it decodes, or for
// a burst that was two carriers (a repeater keying up as the station let go).
function burstOffHz(b) { return b && b.read && Number.isFinite(b.read.cfoHz) ? b.read.cfoHz : null; }
function offText(hz) { return Math.abs(hz) >= 1000 ? (hz > 0 ? '+' : '−') + (Math.abs(hz) / 1000).toFixed(1) + ' kHz' : (hz > 0 ? '+' : hz < 0 ? '−' : '') + Math.abs(hz) + ' Hz'; }
// What a burst carried: each reading's address and value, or a repeat's. → [{ aid, value }]
function burstValues(b) {
  // In the order the burst carried them (the Pi's own list), else as read since.
  const who = b.heard && b.heard.some(w => w.value != null) ? b.heard : typeof burstWho === 'function' ? burstWho(b) : [];
  const out = who.filter(w => w.value != null).map(w => ({ aid: w.aid, value: String(w.value) }));
  if (!out.length && b.read && b.read.copied) for (const c of b.read.copied) if (c.value != null) out.push({ aid: c.aid, value: String(c.value) });
  return out;
}
let labelMeterCtx = null;
function labelMeter() { return labelMeterCtx || (labelMeterCtx = document.createElement('canvas').getContext('2d')); }

// The close-up's trace, by itself: with the rest of the card, and at each live
// one from the Pi, about four a second — nothing else is drawn for those.
function drawTrace(sticks) {
  const R = S.radio, c = $('#specz-c');
  if (R.zoom && c) drawSpec(c, sticks || radioSticks(), Object.assign({}, R, { span: R.zoom }), [], true);
}

// Whether the live trace is wanted: its canvas on the screen, in a tab
// somebody can see. Not on the Pi's own screen, where the Pi does the drawing.
function wantsLive() {
  const c = $('#specz-c');
  if (KIOSK || document.hidden || S.tab !== 'dash' || !S.liveId || !c || !c.clientWidth) return false;
  const r = c.getBoundingClientRect();
  return r.bottom > 0 && r.top < innerHeight;
}
let liveFrame = 0;
function onLiveTrace(ev) {
  const st = S.live[ev.key] = LiveTrace.next(S.live[ev.key], ev, Date.now()), R = S.radio;
  // A row of the close-up waterfall too, drawn with the rest at the next status.
  if (ev.t && R.zspan && R.zcols && !KIOSK) CloseUp.live(R.zrows, ev.key, ev.t, ev.ms / 1000, CloseUp.cut(st.db, st.lo, st.binHz, st.floor, R.zspan, R.zcols));
  if (!liveFrame && wantsLive()) liveFrame = requestAnimationFrame(() => { liveFrame = 0; if (S.status) drawTrace(); });
}

// The close-up waterfall, the channels named above it, each burst a dot on its
// channel, and beside it the bursts in a list at the height they came in.
function drawZoom(sticks, R, z) {
  const box = $('#wfz');
  if (!box) return;
  box.hidden = !z;
  if (!z) return;
  const zs = R.zspan && R.zrows && R.zrows.length ? R.zspan : z, zlo = zs[0], zhi = zs[1];
  R.zoom = [zlo, zhi];
  // The spectrum over the close-up, its channels labelled in the strip above.
  drawTrace(sticks);
  const zc = $('#wfz-c'), hv = S.hover && S.hover.key === 'zoom' ? S.hover : null;
  // As many seconds as its height takes: a taller close-up shows more time.
  const zr = R.zrows || [], ZR = zoomRows(zc), foot = CloseUp.at(zr, ZR - 1);
  R.zshow = ZR;
  $('#wfz-span').textContent = (zlo / 1e6).toFixed(3) + '–' + (zhi / 1e6).toFixed(3) + ' MHz · the monitored channels and ' + ZOOM_PAD_HZ / 1000 + ' kHz either side · '
    + (foot ? 'the last ' + CloseUp.time((zr[0].t - foot.t) / 1000) : 'filling in') + ', newest at the top';
  // What the key and the head line leave out, for anyone who points at them.
  const fineNow = sticks.some(st => st.z), how = 'The close-up: the trace is ' + (sticks.some(st => st.live) ? 'live, about four times a second, a point every 0.5 kHz, with a glow behind it that holds each peak and sinks'
    : fineNow ? 'the strongest of 50 looks a second over the last 2 s, a point every 0.5 kHz' : 'a look every 2 s')
    + '; the waterfall under it is ' + (sticks.some(st => st.live) ? 'every one of those traces, a line each' : 'a row of those every second') + ', newest at the top, kept while this page is open (' + CloseUp.time(ZR) + ' fit). Point at a dot, a row or the trace for its frequency, level and time.';
  $('.wfz-head').title = how;
  if ($('#wfz-key')) $('#wfz-key').title = how;
  zc.dataset.rows = ZR;
  const ztop = Math.max(20, R.zhi);
  if (KIOSK && zr.length) Charts.waterfall(zc, zr.slice(0, ZR).map(r => r.db), 0, ztop, hv ? { x: (hv.hz - zlo) / (zhi - zlo), row: Math.floor(hv.row) } : null);
  else Charts.waterfallFine(zc, zr, ZR, 0, ztop, hv ? { x: (hv.hz - zlo) / (zhi - zlo), sec: hv.row } : null);
  const g = zc.getContext('2d'), dpr = window.devicePixelRatio || 1, W = zc.width, H = zc.height, rowH = H / ZR;
  const X = (hz) => (hz - zlo) / (zhi - zlo) * W;
  g.setTransform(1, 0, 0, 1, 0, 0);
  const chans = radioChannels(sticks);
  for (const c of chans) {
    const x = Math.round(X(c.hz));
    g.strokeStyle = Charts.alpha(c.st.color, 0.35); g.lineWidth = dpr; g.setLineDash([2 * dpr, 4 * dpr]);
    g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); g.stroke(); g.setLineDash([]);
    g.fillStyle = Charts.alpha(c.st.color, 0.95); g.fillRect(x - dpr, 0, 2 * dpr, 7 * dpr);
  }
  const marks = CloseUp.marks(R, ZR);
  const fateOf = (b) => {
    const who = typeof burstWho === 'function' ? burstWho(b) : [];
    if (who.length) return 'ok';
    if (b.read && (b.read.copies || b.read.a2repeats)) return 'rep';
    // ALERT2 frames that decoded but carried no reading this Pi keeps (a
    // status frame, say) are not a failed burst.
    if (b.read && b.read.alert2 && b.read.decoded) return 'a2';
    return b.read ? 'bad' : 'wait';
  };
  // Each dot where its carrier was measured (burstOffHz: Hz off the channel),
  // with a line back to the channel's own when it stands off it; a burst not
  // measured (still decoding, or two carriers in one) is a ring on its channel.
  for (const m of marks) {
    if (m.hz < zlo || m.hz > zhi) continue;
    const f = fateOf(m.b), off = burstOffHz(m.b), x0 = X(m.hz), x = X(m.hz + (off || 0)), y = m.row * rowH;
    const col = f === 'ok' || f === 'a2' ? '#ffffff' : f === 'rep' ? 'rgba(255,255,255,0.6)' : f === 'bad' ? Charts.alpha('--bad', 1) : 'rgba(255,255,255,0.35)';
    if (off == null) {
      g.strokeStyle = col; g.lineWidth = 1.4 * dpr;
      g.beginPath(); g.arc(x0, y, 2.8 * dpr, 0, 7); g.stroke();
      m._px = [x0 / dpr, y / dpr];
      continue;
    }
    if (Math.abs(x - x0) >= 1.5 * dpr) {
      g.strokeStyle = 'rgba(255,255,255,0.75)'; g.lineWidth = dpr;
      g.beginPath(); g.moveTo(x0, y); g.lineTo(x, y); g.stroke();
    }
    const a2m = !!(m.b.read && m.b.read.alert2) || m.b.protocol === 'alert2';
    if (a2m && (f === 'ok' || f === 'a2')) {
      g.fillStyle = Charts.alpha('--alert2', 1);
      g.beginPath(); g.arc(x, y, 3.6 * dpr, 0, 7); g.fill();
      g.strokeStyle = '#ffffff'; g.lineWidth = 1.1 * dpr; g.stroke();
    } else if (a2m) {
      g.fillStyle = col; g.beginPath(); g.arc(x, y, 3.2 * dpr, 0, 7); g.fill();
      g.strokeStyle = Charts.alpha('--alert2', 1); g.lineWidth = 1.6 * dpr; g.beginPath(); g.arc(x, y, 5 * dpr, 0, 7); g.stroke();
    } else {
      g.fillStyle = col;
      g.beginPath(); g.arc(x, y, 3.2 * dpr, 0, 7); g.fill();
    }
    m._px = [x / dpr, y / dpr];
  }
  // The channels' names, each with the repeater heard most on it over the
  // waterfall's time above it: each in the first row where it touches no
  // other, as many rows as that takes, measured in the strip's own font. A
  // line drops from each to its channel.
  const lab = $('#wfz-lab'), cw = zc.clientWidth || 1;
  const shown = chans.filter(c => c.hz >= zlo && c.hz <= zhi), rpt = channelRepeaters(shown, R);
  const xs = shown.map(c => X(c.hz) / dpr), fs = parseFloat(getComputedStyle(lab).fontSize) || 15;
  const mg = labelMeter(), font = getComputedStyle(document.documentElement).getPropertyValue('--font').trim() || 'sans-serif';
  const widthOf = (text, wt, k) => { mg.font = wt + ' ' + (fs * k).toFixed(2) + 'px ' + font; return mg.measureText(text).width; };
  // A long repeater name is set on two lines, broken at the space that keeps
  // the wider half narrowest, so its label takes less of the strip.
  const TIER = Math.round(fs * 1.95), LINE = Math.round(fs * 0.645 * 1.15), MAX_TIERS = 4, rights = [], tall = [];
  const fit = (t, max) => { while (t.length > 3 && widthOf(t, 500, 0.645) > max) t = t.slice(0, -2).trimEnd() + '…'; return t; };
  const items = shown.map((c, k) => {
    const a2 = c.ch.counts && (c.ch.counts.alert2 || c.ch.counts.alert2Bad), x = xs[k], text = Channels.mhz(c.hz), r = rpt[k];
    const full = r ? r.name + (r.maybe ? '?' : '') : '—';
    const fw = widthOf(text, 600, 0.75) + (a2 ? widthOf(' A2', 700, 0.75) : 0);
    // The repeater's name may run a little wider than its frequency, never past 150 px.
    const nameMax = Math.max(fw + 24, Math.min(150, cw / 3));
    let lines = [full];
    if (widthOf(full, 500, 0.645) > fw + 8) {
      const words = full.split(' ');
      let best = null;
      for (let i = 1; i < words.length; i++) {
        const a = words.slice(0, i).join(' '), b = words.slice(i).join(' '), m = Math.max(widthOf(a, 500, 0.645), widthOf(b, 500, 0.645));
        if (!best || m < best.m) best = { m, l: [a, b] };
      }
      if (best && best.m < widthOf(full, 500, 0.645)) lines = best.l;
    }
    lines = lines.map(t => fit(t, nameMax));
    const name = lines.join(' ');
    const w = Math.max(fw, ...lines.map(t => widthOf(t, 500, 0.645))) + 6, h = TIER + (lines.length - 1) * LINE;
    // Kept inside the strip: a label at an edge leans in.
    const left = Math.max(1, Math.min(cw - w - 1, x - w / 2));
    let row = rights.findIndex(rr => left >= rr + 6);
    if (row < 0) row = rights.length < MAX_TIERS ? rights.length : rights.indexOf(Math.min(...rights));
    rights[row] = left + w;
    tall[row] = Math.max(tall[row] || 0, h);
    return { c, r, a2, x, text, name, lines, full, w, h, left, row };
  });
  const tiers = Math.max(1, rights.length), tops = [2];
  for (let i = 0; i < tiers; i++) tops[i + 1] = tops[i] + (tall[i] || TIER);
  const LH = tops[tiers] + 8;
  lab.style.height = LH + 'px';
  // Each lower row stands in front of the rows above it, on a patch of the
  // strip's own colour, so a line from a label higher up breaks at the name.
  const labs = items.map(o => {
    const r = o.r, top = tops[o.row], drop = LH - top - o.h + 4;
    const tip = (r ? 'Most heard here over the waterfall\'s time: ' + r.name + (r.maybe ? ' (or straight: it sends on the frequency it listens on)' : '') + ' · ' + r.n + ' of ' + r.of + ' readings'
      + (r.others.length ? '\nAlso: ' + r.others.map(oo => oo.name + ' ' + oo.n).join(', ') : '')
      : 'No reading through a repeater on this channel over the waterfall\'s time') + '\n' + o.text + ' MHz';
    return '<span class="cl" title="' + esc(tip) + '" style="left:' + (o.left / cw * 100).toFixed(2) + '%;top:' + top + 'px;width:' + Math.ceil(o.w) + 'px;z-index:' + (o.row + 1) + ';--c:var(' + o.c.st.color + ');'
      + '--at:' + (o.x - o.left).toFixed(1) + 'px;--drop:' + Math.max(0, drop) + 'px">'
      + o.lines.map(t => '<i class="rp' + (r ? '' : ' none') + '">' + esc(t) + '</i>').join('') + esc(o.text) + (o.a2 ? ' <b>A2</b>' : '') + '</span>';
  });
  setHtml(lab, labs.join(''));
  // The bursts beside it, newest first, one row under another with no gap for
  // a quiet spell (0.45): as many as fit, so the oldest may have left the
  // waterfall, or have come before the page was opened; those have no dot and
  // so no line. On a narrow screen the list sits under the close-up, not
  // beside it: the newest eight, as tall as they are.
  const list = $('#wfz-list'), under = window.matchMedia('(max-width: 760px)').matches;
  // Beside it, the list fills its column (style.css), as tall as the waterfall.
  const ROW = 17, lh = zc.clientHeight || 300, out = [];
  list.style.height = '';
  list.classList.toggle('flow', under);
  // Its head (the key, then the list's own head) reaching down to the waterfall's
  // top, so the two start level.
  const bh = document.querySelector('.wfz-side .blhead');
  if (bh) { bh.style.height = ''; if (!under) bh.style.height = Math.max(0, Math.round(zc.getBoundingClientRect().top - bh.getBoundingClientRect().top)) + 'px'; }
  const leadMarks = [], dotOf = new Map(marks.map(m => [CloseUp.key(m.b), m])), hzOf = new Map(chans.map(c => [c.ch.key, c.hz]));
  const top = under ? 6 : 2, fits = under ? 8 : Math.max(1, Math.floor((lh - top) / ROW));
  const inView = (b) => { const hz = hzOf.get(b.key); return hz >= zlo && hz <= zhi ? hz : null; };
  for (const m of CloseUp.list(S.bursts, inView, fits)) {
    const y = top + out.length * ROW, dot = dotOf.get(CloseUp.key(m.b));
    const f = fateOf(m.b), b = m.b, sv = b.peakDb != null && b.nfDb != null ? Math.round(b.peakDb - b.nfDb) : null, snr = sv == null ? '' : String(sv);
    // Flood-Net's fade-margin bands: Good 15 dB or more, Ok 6 to 15, Poor under 6.
    const band = sv == null ? '' : sv >= 15 ? ' good' : sv >= 6 ? ' ok' : ' poor';
    // The one address the row speaks for: its name, its value and its type are
    // all that address's (wfLabel names the first, and "+N" counts the rest).
    const vals = burstValues(b), off = burstOffHz(b);
    const who = f === 'ok' ? burstWho(b) : [], a2c = b.read && b.read.a2copied && b.read.a2copied.length ? b.read.a2copied : null;
    const from = b.read && b.read.a2from && b.read.a2from.length ? b.read.a2from : null;
    const lead = who[0] || (f === 'rep' && b.read.copied && b.read.copied.length ? b.read.copied[0] : (f === 'a2' || f === 'rep') && a2c ? a2c[0] : null);
    const shown = lead ? (vals.find(v => v.aid === lead.aid) || (lead.value != null ? { aid: lead.aid, value: String(lead.value) } : vals[0])) : vals[0];
    const isA2 = f === 'a2' || !!(lead && lead.protocol === 'alert2') || (f === 'rep' && !b.read.copies);
    const a2more = a2c && a2c.length > 1 ? ' +' + (a2c.length - 1) : '';
    const name = f === 'ok' ? wfLabel(b, S.wfLabels === 'off' ? 'names' : S.wfLabels)
      : f === 'rep' && b.read.copies ? '↻ a repeat'
      : (f === 'a2' || f === 'rep') && a2c ? '↻ ' + (S.wfLabels === 'aids' ? a2c[0].aid : nameOrVia(Object.assign({ a2Name: from && from[0].name }, a2c[0]))) + a2more
      : f === 'rep' ? '↻ a repeat' : f === 'a2' ? (from ? a2Said(from[0]) + ', no reading' : 'ALERT2, no reading')
      : f === 'bad' ? 'did not decode' : 'decoding…';
    const ty = shown ? kindShort(lead && lead.kind) : null;
    const tip = hhmmss(b.t) + ' · ' + Channels.mhz(m.hz) + ' MHz' + (off != null ? ' · carrier ' + offText(off) + ' off the channel' : b.read && b.read.cfoSplit ? ' · two carriers in one burst' : '')
      + (vals.length ? '\n' + vals.map(v => v.aid + ' = ' + v.value).join(', ') : '')
      + (from ? '\nALERT2 transmitter: ' + from.map(x => (x.name && x.name !== 'ID ' + x.id ? x.name + ' (ID ' + x.id + ')' : 'ID ' + x.id + ', no name on record')).join(', ') : '');
    if (dot) { dot._li = String(out.length); dot._f = f; leadMarks.push(dot); }
    const way = Journey.words(b, f), lamps = Journey.lights(b, f).map(c => '<b class="' + c + '"></b>').join('');
    out.push('<div class="bl' + (isA2 ? ' a2' : '') + '" data-li="' + out.length + '" style="top:' + Math.round(y) + 'px" title="' + esc(tip + '\n' + way) + '"><i class="' + f + '"></i><span class="bl-n">' + (f === 'ok' ? ownerLogo(burstOwner(b), true) : '<span class="olg none"></span>') + esc(name || '') + '</span>'
      + '<span class="bl-t' + (ty ? ' ' + ty.c : ' none') + '"' + (ty ? ' title="' + esc(ty.t) + '"' : '') + '>' + esc(ty ? ty.s : '') + '</span>'
      + '<span class="bl-v' + (shown ? '' : ' none') + '">' + esc(shown ? listValue(shown.value) : '—') + '</span>'
      + '<span class="bl-c">' + chanShort(Channels.mhz(m.hz)) + '</span><span class="bl-d' + band + '">' + esc(snr) + '</span><span class="bl-a">' + esc(ago(Date.now() - b.t).replace(' ago', '').replace('just now', 'now')) + '</span><span class="bl-s" role="img" aria-label="' + esc(way) + '">' + lamps + '</span></div>');
  }
  if (under && out.length) list.style.height = (top + out.length * ROW + 7) + 'px';
  setHtml(list, out.length ? out.join('') : '<div class="dim small bl-none">No burst on these channels yet.</div>');
  wireZoomHover();
  drawLeaders(zc, list, leadMarks, under);
}

// Each of the newest bursts in a colour of its own: a line from its dot on the
// close-up to its row in the list, strong at both ends and faint along the
// middle, and a half-ring in the same colour clasping each end. The one pointed
// at (its row, or its dot) has its whole line lit. With the tracks on (a wide
// screen, 0.46) the line runs along the burst's own lane beside the waterfall,
// where its track goes on up to the cards and down to the bars
// (web/journey.js); elsewhere it goes straight across. Only the newest LEAD_N:
// older ones pile up and the lines would knot. On a narrow screen the list sits
// under the close-up: there the clasps alone tell which is which.
const LEAD_N = Journey.LANES;
// The colours, --lead0 to --lead9 (style.css), in an order that sets unlike
// ones side by side; no purple, which is ALERT2's. A burst takes the next one
// not in use and keeps it as it ages.
function leadColours(bursts) {
  const had = S.leadCols || new Map(), now = new Map(), keyOf = CloseUp.key;
  const keys = bursts.map(keyOf), used = new Set();
  for (const k of keys) if (had.has(k) && !used.has(had.get(k))) { now.set(k, had.get(k)); used.add(had.get(k)); }
  let next = S.leadNext || 0;
  for (const k of keys.slice().reverse()) {       // oldest first, so neighbours in the list are neighbours in the order
    if (now.has(k)) continue;
    while (used.has(next % LEAD_N)) next++;
    now.set(k, next % LEAD_N); used.add(next % LEAD_N); next++;
  }
  S.leadCols = now; S.leadNext = next % LEAD_N;
  return keys.map(k => now.get(k));
}
function drawLeaders(zc, list, ms, under) {
  const box = $('#wfz');
  if (!box) return;
  let sv = $('#wfz-lead');
  if (!sv) { sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); sv.id = 'wfz-lead'; sv.setAttribute('aria-hidden', 'true'); box.appendChild(sv); }
  const B = box.getBoundingClientRect(), Z = zc.getBoundingClientRect(), rows = list.querySelectorAll('.bl');
  sv.setAttribute('width', B.width); sv.setAttribute('height', B.height);
  const byLi = {}; rows.forEach(r => { byLi[r.dataset.li] = r; r.style.removeProperty('--lc'); });
  const newest = ms.filter(m => byLi[m._li] && m._px).sort((p, q) => q.b.t - p.b.t).slice(0, LEAD_N);
  const cols = leadColours(newest.map(m => m.b)), CR = 7;       // CR: a clasp's radius
  const lanes = !under && tracksOn(), tracks = [], sy = window.scrollY;
  S.leadDots = [];
  const defs = [], lines = [], ends = [], f = (v) => v.toFixed(1);
  newest.forEach((m, n) => {
    const r = byLi[m._li], dot = r.querySelector('i'), D = (dot || r).getBoundingClientRect(), c = 'var(--lead' + cols[n] + ')';
    r.style.setProperty('--lc', c);
    const x1 = Z.left - B.left + m._px[0], y1 = Z.top - B.top + m._px[1];
    const x2 = D.left - B.left + D.width / 2, y2 = D.top - B.top + D.height / 2;
    const at = ' data-li="' + m._li + '" style="--c:' + c + '"';
    if (!under) {
      const xe = Z.right - B.left + 1, xs = Math.min(x1 + CR, xe - 1), xt = x2 - CR, len = Math.max(1, xt - xs);
      // Strong for the first few px from each clasp, faint between (offsets along the line).
      const k = (px) => Math.min(0.45, px / len).toFixed(3), kr = (px) => (1 - Math.min(0.45, px / len)).toFixed(3);
      defs.push('<linearGradient id="lg' + n + '" gradientUnits="userSpaceOnUse" x1="' + f(xs) + '" y1="0" x2="' + f(xt) + '" y2="0" style="--c:' + c + '">'
        + '<stop offset="0" stop-opacity="1"/><stop offset="' + k(10) + '" stop-opacity=".9"/><stop offset="' + k(46) + '" class="mid"/>'
        + '<stop offset="' + kr(30) + '" class="mid"/><stop offset="' + kr(8) + '" stop-opacity=".95"/><stop offset="1" stop-opacity="1"/></linearGradient>');
      const lx = lanes ? laneX(Z.right - B.left, cols[n]) : 0;
      lines.push('<path class="ln"' + at + ' stroke="url(#lg' + n + ')" d="' + (lanes ? Journey.pathOf([[xs, y1], [lx, y1], [lx, y2], [xt, y2]], 5)
        : 'M' + f(xs) + ' ' + f(y1) + ' H' + f(xe) + ' C' + f(xe + 13) + ' ' + f(y1) + ' ' + f(xt - 11) + ' ' + f(y2) + ' ' + f(xt) + ' ' + f(y2)) + '"/>');
      if (lanes) tracks.push({ b: m.b, li: m._li, lane: cols[n], fate: m._f, hz: m.hz, y: y2 + B.top + sy });
    }
    // ")" round the dot, "(" round the row's own: each open towards what it holds.
    const c1 = 'M' + f(x1) + ' ' + f(y1 - CR) + ' A' + CR + ' ' + CR + ' 0 0 1 ' + f(x1) + ' ' + f(y1 + CR);
    const c2 = 'M' + f(x2) + ' ' + f(y2 - CR) + ' A' + CR + ' ' + CR + ' 0 0 0 ' + f(x2) + ' ' + f(y2 + CR);
    ends.push('<path class="edge" d="' + c1 + '"/><path class="cl1"' + at + ' d="' + c1 + '"/><path class="cl2"' + at + ' d="' + c2 + '"/>');
    S.leadDots.push([m._px[0], m._px[1], m._li]);
  });
  sv.innerHTML = '<defs>' + defs.join('') + '</defs>' + lines.join('') + ends.join('');
  if (lanes) drawTracks(tracks, Z.right);
  lightLead(S.leadOn);
}

// Light one burst's line and row (li: its place in the list), or none.
function lightLead(li) {
  S.leadOn = li == null ? null : String(li);
  const sv = $('#wfz-lead'), has = S.leadOn != null && !!document.querySelector('#wfz-lead path[data-li="' + S.leadOn + '"]');
  if (sv) sv.classList.toggle('lit', has);
  $$('#wfz-lead [data-li]').forEach(e => e.classList.toggle('on', e.dataset.li === S.leadOn));
  $$('#wfz-list .bl').forEach(e => e.classList.toggle('lead-on', has && e.dataset.li === S.leadOn));
  lightTracks(has ? S.leadOn : null);
}
document.addEventListener('pointerover', (e) => {
  const t = e.target;
  if (!t || !t.closest) return;
  const r = t.closest('#wfz-list .bl');
  if (r) lightLead(r.dataset.li);
  else if (S.leadOn != null && !t.closest('#wfz-c')) lightLead(null);
});

// Pointing at the close-up: the frequency, the level, when, and the bursts there.
function wireZoomHover() {
  const zc = $('#wfz-c');
  if (!zc || zc.dataset.hoverWired) return;
  zc.dataset.hoverWired = '1';
  const leave = () => { lightLead(null); Charts.hideTip(); if (S.hover && S.hover.key === 'zoom') { S.hover = null; drawRadio(); } };
  const move = (ev) => {
    const R = S.radio;
    if (!R.zoom) return;
    const r = zc.getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), fy = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
    const hz = R.zoom[0] + fx * (R.zoom[1] - R.zoom[0]), row = fy * (R.zshow || WF_ROWS), at = CloseUp.at(R.zrows, row);
    if (!at) { leave(); return; }
    const v = at.db[Math.min(at.db.length - 1, Math.floor(fx * at.db.length))];
    const lines = [(hz / 1e6).toFixed(4) + ' MHz · ' + (v === v ? v.toFixed(1) + ' dB over the floor' : 'no stick hears it'), ago(Date.now() - at.t) + ' (' + new Date(at.t).toLocaleTimeString() + ')'];
    if (typeof wfHoverLines === 'function') lines.push(...wfHoverLines(row, hz, CloseUp.marks(R, R.zshow || WF_ROWS)));
    const ch = nearestChannel(radioSticks(), hz);
    if (ch) lines.push(Channels.mhz(ch.hz) + ' MHz channel · ' + (FORMAT_NAMES[ch.ch.format] || ch.ch.format));
    const px = ev.clientX - r.left, py = ev.clientY - r.top;
    const near = (S.leadDots || []).find(d => Math.hypot(d[0] - px, d[1] - py) <= 9);
    lightLead(near ? near[2] : null);
    S.hover = { key: 'zoom', hz, row };
    Charts.showTip(ev.clientX, ev.clientY, lines.join('\n'));
    drawRadio();
  };
  zc.addEventListener('pointermove', move);
  zc.addEventListener('pointerdown', move);
  zc.addEventListener('pointerleave', leave);
}

// The spectrum: each stick's slice faintly, its trace in its colour (faint at
// its window's edges), its channels labelled along the top (in rows, where
// they would collide); edges: what only a window's edge reaches, hatched.
function drawSpec(c, sticks, R, edges, bare) {
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (!w || !h) return;
  c.width = w * dpr; c.height = h * dpr;
  const g = c.getContext('2d'); g.scale(dpr, dpr);
  const col = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const [lo, hi] = R.span, X = (hz) => (hz - lo) / (hi - lo) * w;
  const font = (h > 200 ? 11.5 : 10.5) + 'px ' + col('--font');
  g.font = font;
  // Channel labels: the first row that has room.
  const chans = radioChannels(sticks), rowsEnd = [], placed = [];
  for (const ch of chans) {
    const a2 = ch.ch.counts && (ch.ch.counts.alert2 || ch.ch.counts.alert2Bad);
    const text = Channels.mhz(ch.hz) + (a2 ? ' A2' : ''), tw = g.measureText(text).width, x = Math.min(w - tw / 2 - 2, Math.max(tw / 2 + 2, X(ch.hz)));
    let r = rowsEnd.findIndex(e => x - tw / 2 > e + 6);
    if (r < 0) { r = rowsEnd.length; rowsEnd.push(-Infinity); }
    rowsEnd[r] = x + tw / 2;
    placed.push({ ch, text, x, r });
  }
  const lh = h > 200 ? 15 : 13, top = bare ? 6 : Math.max(1, rowsEnd.length) * lh + 4, bottom = 16, ph = h - top - bottom;
  // The close-up draws each stick's fine looks where it has them.
  const fine = (st) => bare ? st.live || st.z : null, fineFloor = (st) => st.live ? st.live.floor : st.zfloor;
  let peak = 30;
  for (const st of sticks) { const f = fine(st); if (f) { for (const v of f.glow || f.db) peak = Math.max(peak, f.glow ? v : v - st.zfloor); } else for (const v of st.sp.db) peak = Math.max(peak, v - st.floor); }
  // The close-up's scale holds a while, or it would jump with every burst.
  if (bare) S.radio.ztop = LiveTrace.top(S.radio.ztop, peak, Date.now());
  const ymax = bare ? S.radio.ztop.v : Math.ceil(peak / 10) * 10, ymin = -5, Y = (v) => top + ph - (v - ymin) / (ymax - ymin) * ph;
  // Slices.
  for (const st of sticks) { g.fillStyle = Charts.alpha(st.color, 0.07); g.fillRect(X(st.lo), top, X(st.hi) - X(st.lo), ph); }
  for (const [a, b] of edges) hatch(g, X(a), X(b), top, top + ph, Charts.alpha('--dim', 0.3), 6, 1);
  // dB lines, and the frequency along the bottom at round steps.
  g.strokeStyle = col('--line'); g.fillStyle = col('--dim'); g.lineWidth = 1;
  g.textAlign = 'left';
  for (let v = 0; v <= ymax; v += ymax > 40 ? 20 : 10) {
    const y = Math.round(Y(v)) + 0.5;
    g.globalAlpha = 0.5; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); g.globalAlpha = 1;
    if (y - 3 >= 10) g.fillText(v ? '+' + v + ' dB' : 'floor', 4, y - 3);
  }
  const span = hi - lo, stepHz = [10e3, 25e3, 50e3, 100e3, 200e3, 250e3, 500e3, 1e6].find(s => span / s <= Math.max(2, w / 90)) || 1e6;
  g.textAlign = 'center';
  for (let f = Math.ceil(lo / stepHz) * stepHz; f <= hi; f += stepHz) {
    const x = Math.round(X(f)) + 0.5, s = (f / 1e6).toFixed(stepHz < 100e3 ? 3 : stepHz < 1e6 ? 2 : 1), tw = g.measureText(s).width;
    g.globalAlpha = 0.35; g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + ph); g.stroke(); g.globalAlpha = 1;
    g.fillText(s, Math.min(w - tw / 2, Math.max(tw / 2, x)), h - 3);
  }
  // Channels: a line down, and their labels above.
  for (const p of placed) {
    const cc = col(p.ch.st.color), x = Math.round(X(p.ch.hz)) + 0.5;
    g.strokeStyle = cc; g.globalAlpha = 0.55; g.setLineDash([2, 3]);
    g.beginPath(); g.moveTo(x, top - 2); g.lineTo(x, top + ph); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
    if (!bare) { g.fillStyle = cc; g.fillText(p.text, p.x, (p.r + 1) * lh); }
  }
  // The traces.
  for (const st of sticks) {
    const f = fine(st), db = f ? f.db : st.sp.db, n = db.length, path = new Path2D(), fl = f ? fineFloor(st) : st.floor;
    // Behind a live trace, its glow: the strongest lately, sinking.
    if (f && f.glow) {
      const gp = new Path2D();
      gp.moveTo(X(f.lo), Y(ymin));
      for (let i = 0; i < n; i++) gp.lineTo(X(f.lo + i * f.binHz), Y(Math.max(ymin, f.glow[i])));
      gp.lineTo(X(f.lo + (n - 1) * f.binHz), Y(ymin)); gp.closePath();
      g.fillStyle = Charts.alpha(st.color, 0.28); g.fill(gp);
    }
    for (let i = 0; i < n; i++) {
      const x = X(f ? f.lo + i * f.binHz : st.lo + i / (n - 1) * (st.hi - st.lo)), y = Y(Math.max(ymin, db[i] - fl));
      i ? path.lineTo(x, y) : path.moveTo(x, y);
    }
    g.strokeStyle = col(st.color); g.lineWidth = 1.4; g.lineJoin = 'round';
    g.globalAlpha = 0.35; g.stroke(path); g.globalAlpha = 1;
    g.save(); g.beginPath(); g.rect(X(st.mlo), 0, X(st.mhi) - X(st.mlo), h); g.clip(); g.stroke(path); g.restore();
  }
  // Where the pointer is, here or on the waterfall.
  const hv = S.hover && S.hover.key === 'radio' ? S.hover : null;
  if (hv) {
    const x = Math.round(X(hv.hz)) + 0.5;
    g.strokeStyle = col('--text'); g.globalAlpha = 0.6; g.setLineDash([3, 3]);
    g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + ph); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
    for (const st of sticks) {
      const v = levelAt(st, hv.hz);
      if (v == null) continue;
      g.fillStyle = col(st.color); g.beginPath(); g.arc(x, Y(Math.max(ymin, v)), 3.5, 0, 7); g.fill();
    }
  }
}

// Pointing at the spectrum or the waterfall: the frequency, each stick's level
// there (on the waterfall, the loudest and when), and the channel it is on.
function wireRadioHover() {
  const sc = $('#spec-c'), wc = $('#wf-c');
  if (!sc || sc.dataset.hoverWired) return;
  sc.dataset.hoverWired = '1';
  const leave = () => { Charts.hideTip(); if (S.hover && S.hover.key === 'radio') { S.hover = null; drawRadio(); } };
  const move = (ev) => {
    const R = S.radio;
    if (!R.span) return;
    const c = ev.currentTarget, r = c.getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), fy = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
    const hz = R.span[0] + fx * (R.span[1] - R.span[0]), sticks = radioSticks();
    const lines = [(hz / 1e6).toFixed(3) + ' MHz'];
    let row = null;
    if (c === wc) {
      row = Math.floor(fy * WF_ROWS);
      if (row >= R.rows.length) { leave(); return; }
      const v = R.rows[row][Math.min(WF_COLS - 1, Math.floor(fx * WF_COLS))];
      lines[0] += v === v ? ' · ' + v.toFixed(1) + ' dB over the floor' : ' · no stick hears it';
      lines.push(ago(Date.now() - R.times[row]) + ' (' + new Date(R.times[row]).toLocaleTimeString() + ')');
      if (typeof wfHoverLines === 'function') lines.push(...wfHoverLines(row, hz));
    } else {
      for (const st of sticks) { const v = levelAt(st, hz); if (v != null) lines.push(st.d.name + ': ' + v.toFixed(1) + ' dB over its floor' + (inMiddle(st, hz) ? '' : ' (its window\'s edge)')); }
      if (lines.length === 1) lines.push('no stick hears it');
    }
    const edgeOf = sticks.filter(st => hz >= st.lo && hz <= st.hi && !inMiddle(st, hz));
    if (edgeOf.length && !sticks.some(st => inMiddle(st, hz))) lines.push('The edge of ' + edgeOf.map(st => st.d.name).join(' and ') + '\'s window: what shows here can be a signal just beyond it, folded back in');
    const ch = nearestChannel(sticks, hz);
    if (ch) {
      const off = (hz - ch.hz) / 1000, n = ch.ch.counts || {};
      lines.push(Channels.mhz(ch.hz) + ' MHz channel · ' + (FORMAT_NAMES[ch.ch.format] || ch.ch.format) + (n.alert2 || n.alert2Bad ? ' · ALERT2 heard' : '')
        + (Math.abs(off) >= 0.5 ? ' · ' + Math.abs(off).toFixed(1) + ' kHz ' + (off > 0 ? 'above' : 'below') : ''));
      lines.push(ch.st.d.name + (n.bursts != null ? ' · ' + n.bursts + ' bursts, ' + n.decodes + ' readings' : ''));
    }
    S.hover = { key: 'radio', hz, row };
    Charts.showTip(ev.clientX, ev.clientY, lines.join('\n'));
    drawRadio();
  };
  for (const c of [sc, wc]) {
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerdown', move);
    c.addEventListener('pointerleave', leave);
  }
}

// ── settings ────────────────────────────────────────────────────────────────

async function loadConfig() {
  const r = await api('/api/config');
  S.config = r.config;
  document.documentElement.classList.toggle('no-config', false);
  fillForms();
  renderFoldSums();
  for (const f of $$('.fold')) if (f.open) foldOpened(f);
}

// The bursts kept as IQ (Settings → Recordings), newest first, each a download.
async function loadRecordings() {
  const el = $('#rec-list');
  let r;
  try { r = await api('/api/recordings'); } catch (e) { el.textContent = 'Could not list them: ' + e.message; return; }
  const s = r.recordings, files = r.files;
  const head = '<p class="dim">' + (files.length ? s.files + ' kept, ' + s.mb + ' MB of ' + s.maxMb + (s.files > files.length ? ' — the newest ' + files.length + ' below' : '') : 'None kept yet.')
    + (s.freqHz.length ? ' Recording every burst on ' + esc(s.freqHz.map(f => Channels.mhz(f)).join(', ')) + ' MHz.' : ' Not recording.')
    + (s.skipped ? ' ' + s.skipped + ' not kept (the SD card nearly full).' : '') + '</p>';
  const row = (f) => '<tr><td>' + esc(f.t ? new Date(f.t).toLocaleString() : '') + '</td><td>' + esc(f.freqHz ? Channels.mhz(f.freqHz) : '') + '</td><td>' + esc(f.receiver || '')
    + '</td><td>' + esc(f.ms != null ? f.ms + ' ms' : '') + '</td><td>' + esc(f.peakDb != null ? f.peakDb + ' dBFS' : '') + '</td><td>' + (f.decoded || f.alert2 ? esc([f.decoded ? f.decoded + ' decoded' : '', f.alert2 ? f.alert2 + ' ALERT2 frame' + (f.alert2 === 1 ? '' : 's') : ''].filter(Boolean).join(', ')) : '<span class="dim">none decoded</span>')
    + '</td><td><a href="/api/recordings/' + encodeURIComponent(f.name) + '.iq8" download>IQ</a> · <a href="/api/recordings/' + encodeURIComponent(f.name) + '.json" download>info</a></td></tr>';
  el.innerHTML = head + (files.length ? '<div class="table-wrap"><table class="readings"><thead><tr><th>Heard</th><th>MHz</th><th>Receiver</th><th>Burst</th><th>Peak</th><th>Decoded</th><th></th></tr></thead><tbody>'
    + files.map(row).join('') + '</tbody></table></div>' : '');
}

function fillForms() {
  const c = S.config;
  if (!c) return;
  const fm = $('#f-meganet');
  fm.token.placeholder = c.meganet.tokenSet ? 'set (' + c.meganet.token + ') — type a new one to replace it' : 'mgn_…';
  fm.token.value = '';
  fm.name.value = c.name || '';
  fm.enabled.checked = c.meganet.enabled;
  fm.receptions.checked = c.meganet.receptions;

  const fl = $('#f-location');
  const src = c.location.source;
  $$('input[name=source]', fl).forEach(r => { r.checked = r.value === src; });
  fl.dataset.src = src;
  fl.latlon.value = c.location.lat != null && src === 'manual' ? c.location.lat + ', ' + c.location.lon : '';
  fl.stationq.value = src === 'station' ? (c.location.stationName || c.location.station) : '';
  $('#station-picked').textContent = src === 'station' && c.location.lat != null ? 'At ' + (c.location.stationName || c.location.station) + ' — ' + c.location.lat + ', ' + c.location.lon : '';
  fl.useGps.checked = c.location.useGps !== false;

  sdrFillCard();

  $('#f-ports').autoDetect.checked = c.receivers.autoDetect;
  renderPortOverrides(true);

  const fa = $('#f-audio');
  fa.mode.value = c.audio.enabled ? c.audio.mode : 'off';
  fa.volume.value = c.audio.volume;
  if (!fa.device.options.length) fa.device.innerHTML = '<option value="' + esc(c.audio.device) + '">' + esc(c.audio.device === 'default' ? 'System default' : c.audio.device) + '</option>';
  loadAudioDevices();

  if (c.hotspot) {
    const fh = $('#f-hotspot');
    $$('input[name=mode]', fh).forEach(r => { r.checked = r.value === c.hotspot.mode; });
    fh.ssid.value = c.hotspot.ssid || '';
    fh.password.value = c.hotspot.password || '';
  }
  const fr = $('#f-record'), rec = c.receivers.record || { freqHz: [], maxMb: 256 };
  fr.freqs.value = Channels.text(rec.freqHz.map(freqHz => ({ freqHz })), null);
  fr.maxMb.value = rec.maxMb;

  $('#f-display').kiosk.value = c.kiosk.mode;
  if (c.remote) $('#f-remote').mode.value = c.remote.mode;
  if (c.recover) $('#f-recover').mode.value = c.recover.mode;
  $('#f-system').timezone.value = c.system.timezone || (S.status ? S.status.clock.timezone : '');
  $('#pw-state').textContent = c.web.passwordSet
    ? 'A password is set. Other computers must log in to change settings; this Pi\'s own screen does not.'
    : 'No password yet: anyone on this network can change these settings. Set one now.';
  if (S.status) $('#hostname').value = S.status.system.hostname;
}

// One row per port: drawn once, filled from the settings when they load or
// are saved (force), its "who" kept current — so what is being typed stays.
function renderPortOverrides(force) {
  const c = S.config;
  if (!c || !S.status) return;
  const overrides = c.receivers.ports || [];
  const ports = S.status.devices.ports;
  const keys = [...new Set(ports.map(p => p.port.byId || p.port.dev).concat(overrides.map(o => o.match)))];
  keyedRows($('#port-overrides'), keys, {
    key: k => k, cls: 'port-row', force,
    make: '<div class="who"></div>'
      + '<label>Type<select name="ptype">' + ['auto', 'quansheng', 'ert-a2', 'gps', 'ignore'].map(t => '<option>' + t + '</option>').join('') + '</select></label>'
      + '<label>Baud<select name="pbaud">' + [0, 4800, 9600, 19200, 38400, 57600, 115200].map(b => '<option value="' + b + '">' + (b || 'auto') + '</option>').join('') + '</select></label>'
      + '<label>Name<input name="pname" placeholder="automatic"></label>',
    empty: '<div class="dim small none">No serial ports seen yet.</div>',
    fill: (row, k) => {
      const o = overrides.find(x => x.match === k) || { type: 'auto', baud: 0, name: '' };
      $('[name=ptype]', row).value = o.type || 'auto';
      $('[name=pbaud]', row).value = String(o.baud || 0);
      $('[name=pname]', row).value = o.name || '';
    },
    update: (row, k) => {
      const live = ports.find(p => (p.port.byId || p.port.dev) === k);
      setHtml($('.who', row), '<b>' + esc(live ? live.name : '(not plugged in)') + '</b><br><code class="small">' + esc(k) + '</code>');
    },
  });
}

// ── each stick's own settings (Settings → RTL-SDR: web/sdr-settings.js) ────

// A stick's own entry in receivers.sdrDevices — by key, or 0.4's by serial.
function ownEntry(d) {
  const list = (S.config && S.config.receivers.sdrDevices) || [];
  return list.find(e => e.key === d.key) || list.find(e => !e.key && e.serial && e.serial === d.device.serial) || null;
}

function stickWhoHtml(d) {
  const bits = [stateLabel(d.state)];
  if (d.model || d.device.product) bits.push(d.model || d.device.product);
  bits.push('USB port ' + (d.device.port || '?'));
  if (d.device.serial) bits.push('SN ' + d.device.serial);
  if (d.state === 'unplugged' && d.lastSeen) bits.push('last seen ' + ago(Date.now() - d.lastSeen));
  return '<span class="dot ' + esc(d.state) + '"></span><b>' + esc(d.name) + '</b><span class="dim small">' + esc(bits.join(' · ')) + '</span>';
}

async function loadAudioDevices() {
  try {
    const r = await api('/api/audio/devices');
    const sel = $('#f-audio').device, cur = S.config.audio.device;
    const list = r.devices.some(d => d.id === cur) ? r.devices : r.devices.concat([{ id: cur, label: cur }]);
    sel.innerHTML = list.map(d => '<option value="' + esc(d.id) + '"' + (d.id === cur ? ' selected' : '') + '>' + esc(d.label) + '</option>').join('');
  } catch (_) {}
}

async function save(form, patch, extra) {
  try {
    const r = await api('/api/config', { method: 'PUT', body: Object.assign({ config: patch }, extra || {}) });
    S.config = r.config;
    flash(form, r.changed.length ? 'Saved.' : 'No change.', true);
    fillForms();
    refresh();
  } catch (e) { flash(form, e.message, false); }
}

// Getting back online by itself: what it is doing now, and the last few times the link was lost.
function renderRecover() {
  const k = S.status && S.status.recover, el = $('#recover-state');
  if (!k || !el) return;
  el.textContent = k.state === 'down' ? 'Now: no answer from Flood-Net since ' + whenText(k.since) + '. ' + (k.note || '')
    : k.state === 'off' ? 'Now: off.'
    : 'Now: in touch' + (k.lastReachedAt ? ' — Flood-Net last answered ' + ago(Date.now() - k.lastReachedAt) : '') + '.' + (k.note ? ' ' + k.note : '');
  el.className = 'small ' + (k.state === 'down' ? 'status bad' : '');
  const steps = (h) => (h.steps || []).map(st => esc((st.ok ? (RECOVER_STEP[st.what] || st.what) : (RECOVER_TRIED[st.what] || st.what) + ' did not work' + (st.note ? ' (' + st.note + ')' : ''))
    + (st.n > 1 ? ', ' + st.n + ' times' : ''))).join('; ');
  const rows = (k.history || []).map(h => '<tr><td>' + esc(whenText(h.began)) + '</td><td>' + esc(spanText(h.ended - h.began)) + '</td><td>' + esc(RECOVER_KIND[h.kind] || '—')
    + '</td><td>' + esc(howBack(h)) + (h.steps && h.steps.length ? '<div class="dim small" style="white-space:normal;max-width:36em">' + steps(h) + '</div>' : '') + '</td></tr>');
  setHtml($('#recover-history'), rows.length
    ? '<div class="table-wrap"><table><thead><tr><th>Lost</th><th>For</th><th title="What kind of trouble it found when it looked">Why</th><th title="What brought the link back, and everything it tried">Back</th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>'
    : '<p class="dim small">It has not lost touch with Flood-Net since this was installed.</p>');
}

function renderHotspot() {
  const h = S.status && S.status.hotspot, el = $('#hs-state');
  if (!h || !el) return;
  const ph = $('#f-hotspot').ssid;
  ph.placeholder = h.ssid;
  el.textContent = (h.available === false ? 'Not available — ' + (h.error || 'no Wi-Fi') : h.active ? 'Up: “' + h.ssid + '”' + (h.clients ? ', ' + h.clients + ' connected' : '') + '. ' + (h.note || '') : 'Down. ' + (h.note || ''))
    + (h.available !== false && h.error ? ' — ' + h.error : '') + (h.country === '00' ? ' The Wi-Fi country is not set (wifi_country on the SD card): some channels may be refused.' : '');
}

function wireSettings() {
  $('#f-hotspot').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const mode = ($$('input[name=mode]', f).find(r => r.checked) || {}).value || 'auto';
    save(f, { hotspot: { mode, ssid: f.ssid.value.trim(), password: f.password.value.trim() } });
  });
  $('#f-meganet').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const patch = { name: f.name.value.trim(), meganet: { enabled: f.enabled.checked, receptions: f.receptions.checked } };
    if (f.token.value.trim()) patch.meganet.token = f.token.value.trim();
    save(f, patch);
  });
  $('#token-test').addEventListener('click', async () => {
    const f = $('#f-meganet'), out = $('#token-result');
    out.textContent = 'Checking…'; out.className = 'small';
    try {
      const r = await api('/api/token/test', { method: 'POST', body: { token: f.token.value.trim() } });
      out.textContent = r.ok ? '✓ Flood-Net accepts it' + (r.label ? ' — ingest point "' + r.label + '"' : '') + (r.note ? '. ' + r.note : '') : '✗ ' + r.error;
      out.className = 'small status ' + (r.ok ? 'ok' : 'bad');
    } catch (e) { out.textContent = e.message; out.className = 'small status bad'; }
  });
  $('#send-now').addEventListener('click', () => api('/api/send-now', { method: 'POST', body: {} }).then(() => flash($('#f-meganet'), 'Sending now.', true)).catch(e => flash($('#f-meganet'), e.message, false)));

  const fl = $('#f-location');
  $$('input[name=source]', fl).forEach(r => r.addEventListener('change', () => { fl.dataset.src = r.value; }));
  let stationHits = [];
  fl.stationq.addEventListener('input', debounce(async () => {
    const q = fl.stationq.value.trim();
    if (q.length < 2) return;
    try {
      const r = await api('/api/stations/search?q=' + encodeURIComponent(q));
      stationHits = r.stations;
      $('#station-list').innerHTML = r.stations.map(s => '<option value="' + esc(s.name) + '">' + esc(s.number + ' · ' + s.id) + '</option>').join('');
      if (!r.register.count) $('#station-picked').textContent = 'The station register has not downloaded yet (it needs the internet once).';
    } catch (_) {}
  }, 250));
  $('#geo').addEventListener('click', () => {
    if (!navigator.geolocation) { flash(fl, 'This browser cannot give a location.', false); return; }
    flash(fl, 'Asking the browser…', true);
    navigator.geolocation.getCurrentPosition(p => { fl.latlon.value = p.coords.latitude.toFixed(5) + ', ' + p.coords.longitude.toFixed(5); flash(fl, 'Got it — ±' + Math.round(p.coords.accuracy) + ' m. Save to keep it.', true); },
      e => flash(fl, 'No location from this browser (' + (e.message || 'blocked') + '). Browsers only give it to https pages or this Pi\'s own screen.', false), { timeout: 15000 });
  });
  fl.addEventListener('submit', (e) => {
    e.preventDefault();
    const src = ($('input[name=source]:checked', fl) || {}).value || 'none';
    const loc = { source: src, useGps: fl.useGps.checked };
    if (src === 'manual') {
      const m = /(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)/.exec(fl.latlon.value);
      if (!m) { flash(fl, 'Type the location as "latitude, longitude", e.g. -27.4698, 153.0251', false); return; }
      let lat = Number(m[1]), lon = Number(m[2]);
      if (Math.abs(lat) > 90 && Math.abs(lon) <= 90) [lat, lon] = [lon, lat];
      Object.assign(loc, { lat, lon, station: '', stationName: '' });
    } else if (src === 'station') {
      const q = fl.stationq.value.trim().toLowerCase();
      const hit = stationHits.find(s => s.name.toLowerCase() === q) || (stationHits.length === 1 ? stationHits[0] : null);
      if (!hit && !(S.config.location.source === 'station' && q === String(S.config.location.stationName || '').toLowerCase())) { flash(fl, 'Pick one station from the list.', false); return; }
      if (hit) {
        if (hit.lat == null) { flash(fl, hit.name + ' has no coordinates on file.', false); return; }
        Object.assign(loc, { station: hit.id, stationName: hit.name, lat: hit.lat, lon: hit.lon });
      }
    }
    save(fl, { location: loc });
  });

  sdrWire();

  $('#f-ports').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const ports = $$('.port-row', f).map(row => ({ match: row.dataset.key, type: $('[name=ptype]', row).value, baud: Number($('[name=pbaud]', row).value) || 0, name: $('[name=pname]', row).value.trim() }))
      .filter(p => p.type !== 'auto' || p.baud || p.name);
    save(f, { receivers: { autoDetect: f.autoDetect.checked, ports } });
  });

  $('#f-audio').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    save(f, { audio: { enabled: f.mode.value !== 'off', mode: f.mode.value === 'off' ? S.config.audio.mode : f.mode.value, device: f.device.value, volume: Number(f.volume.value) } });
  });
  $$('#f-audio [data-test]').forEach(b => b.addEventListener('click', () => api('/api/audio/test', { method: 'POST', body: { kind: b.dataset.test } }).catch(e => flash($('#f-audio'), e.message, false))));

  $('#f-record').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const p = Channels.parse(f.freqs.value);
    if (p.error) { flash(f, 'Record on: ' + p.error, false); return; }
    await save(f, { receivers: { record: { freqHz: [...new Set(p.channels.map(ch => ch.freqHz))], maxMb: Number(f.maxMb.value) || 256 } } });
    loadRecordings();
  });
  $('#rec-refresh').addEventListener('click', () => loadRecordings());
  $('#rec-clear').addEventListener('click', async () => {
    if (!confirm('Delete every recording on this Pi?')) return;
    try { const r = await api('/api/recordings/delete', { method: 'POST', body: { all: true } }); flash($('#f-record'), r.removed + ' deleted.', true); } catch (err) { flash($('#f-record'), err.message, false); }
    loadRecordings();
  });

  $('#f-display').addEventListener('submit', (e) => { e.preventDefault(); save(e.target, { kiosk: { mode: e.target.kiosk.value } }); });
  $('#f-system').addEventListener('submit', (e) => { e.preventDefault(); save(e.target, { system: { timezone: e.target.timezone.value.trim() } }); });
  $$('#f-system [data-power]').forEach(b => b.addEventListener('click', async () => {
    const what = { reboot: 'Reboot the Pi', poweroff: 'Shut the Pi down (it will need its power cycled to come back)', 'restart-agent': 'Restart the agent' }[b.dataset.power];
    if (!confirm(what + '?')) return;
    try { await api('/api/system/power', { method: 'POST', body: { action: b.dataset.power } }); flash($('#f-system'), 'Done — this page reconnects by itself.', true); } catch (e) { flash($('#f-system'), e.message, false); }
  }));
  bindUpdates();
  bindRemote();

  $('#wifi-scan').addEventListener('click', async () => {
    const box = $('#wifi-list'); box.innerHTML = '<div class="dim small">Scanning…</div>';
    try {
      const r = await api('/api/network/wifi');
      if (!r.ok) { box.innerHTML = '<div class="status bad small">' + esc(r.error || 'scan failed') + '</div>'; return; }
      box.innerHTML = r.networks.map(n => '<div class="wifi"><span>' + (n.inUse ? '✓ ' : '') + '<b>' + esc(n.ssid) + '</b> <span class="dim small">' + n.signal + '% ' + esc(n.security) + '</span></span>'
        + '<button class="ghost" data-ssid="' + esc(n.ssid) + '" data-open="' + (n.security ? '' : '1') + '">Join</button></div>').join('') || '<div class="dim small">No networks found.</div>';
      $$('#wifi-list [data-ssid]').forEach(b => b.addEventListener('click', async () => {
        const pw = b.dataset.open ? '' : prompt('Password for ' + b.dataset.ssid);
        if (pw === null) return;
        b.disabled = true; b.textContent = 'Joining…';
        try { const r2 = await api('/api/network/wifi', { method: 'POST', body: { ssid: b.dataset.ssid, password: pw } }); b.textContent = r2.ok ? 'Joined' : 'Failed'; if (!r2.ok) alert(r2.message); }
        catch (e) { b.textContent = 'Failed'; alert(e.message); }
        loadNetwork();
      }));
    } catch (e) { box.innerHTML = '<div class="status bad small">' + esc(e.message) + '</div>'; }
  });
  $('#hostname-save').addEventListener('click', async () => {
    const st = $('#hostname-status');
    try { const r = await api('/api/system/hostname', { method: 'POST', body: { hostname: $('#hostname').value.trim() } }); st.textContent = r.ok ? 'Set — the Pi answers to the new name after a reboot.' : r.message; st.className = 'status small ' + (r.ok ? 'ok' : 'bad'); }
    catch (e) { st.textContent = e.message; st.className = 'status small bad'; }
  });
  $('#pw-save').addEventListener('click', async () => {
    const st = $('#pw-status');
    try { await api('/api/password', { method: 'POST', body: { password: $('#pw1').value } }); $('#pw1').value = ''; st.textContent = 'Password set.'; st.className = 'status small ok'; loadConfig(); }
    catch (e) { st.textContent = e.message; st.className = 'status small bad'; }
  });
  $('#rescan').addEventListener('click', () => api('/api/devices/rescan', { method: 'POST', body: {} }).then(refresh));
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-restart]');
    if (b) api('/api/devices/restart', { method: 'POST', body: { key: b.dataset.restart } }).then(refresh).catch(err => alert(err.message));
  });
  // Remove an unplugged receiver (Receivers, Settings → RTL-SDR): forgotten.
  document.addEventListener('click', async (e) => {
    const b = e.target.closest && e.target.closest('[data-forget]');
    if (!b || b.disabled) return;
    e.preventDefault();
    if (!confirm('Remove ' + b.dataset.name + '?\n\nThe Pi forgets it: its name, its own settings and its Flood-Net receiver id. If it is plugged in again, it is found as a new receiver.')) return;
    b.disabled = true;
    try {
      await api('/api/devices/forget', { method: 'POST', body: { key: b.dataset.forget } });
      if (S.config) S.config.receivers.sdrDevices = (S.config.receivers.sdrDevices || []).filter(x => x.key !== b.dataset.forget);
    } catch (err) { alert(err.message); b.disabled = false; }
    refresh();
  });
}

async function loadNetwork() {
  try {
    const r = await api('/api/network');
    $('#net-status').textContent = r.ok ? r.text.trim() : (r.addresses.map(a => a.iface + ': ' + a.address).join('\n') || 'no address') + (r.error ? '\n(' + r.error + ')' : '');
  } catch (e) { $('#net-status').textContent = e.message; }
}

const logPaced = paced(() => renderLog(), 500);
document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-loglevel]'); if (b) { S.logLevel = b.dataset.loglevel; renderLog(); } });

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// ── log ─────────────────────────────────────────────────────────────────────

function renderLog() {
  const el = $('#log');
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  const lines = S.logLevel === 'warn' ? S.logLines.filter(l => l.level === 'warn' || l.level === 'error') : S.logLines;
  $$('[data-loglevel]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.loglevel === (S.logLevel || 'all'))));
  el.innerHTML = (lines.length ? '' : '<span class="dim">' + (S.logLevel === 'warn' ? 'No warnings or errors in the lines kept.' : 'Nothing logged yet.') + '</span>') + lines.slice(-400).map(l => '<span class="' + l.level + '">' + esc(new Date(l.t).toLocaleTimeString() + ' ' + l.level.toUpperCase().padEnd(5) + ' [' + l.tag + '] ' + l.msg) + '</span>').join('\n');
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// ── login ───────────────────────────────────────────────────────────────────

// all: this base station shows nothing without a login (web.requireLogin).
function askLogin(all) {
  const d = $('#login');
  if (all === true) $('#login-hint').textContent = 'This base station asks for its web page password before it shows anything.';
  if (!d.open) d.showModal();
}
$('#login-cancel').addEventListener('click', () => $('#login').close());
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/login', { method: 'POST', body: { password: $('#login-pw').value } });
    $('#login').close(); $('#login-pw').value = ''; $('#login-status').textContent = '';
    // The readings and the graphs too: where everything needs a login, none came before it.
    await refresh(); loadConfig(); loadReadings(); loadHistory(); connectEvents();
  } catch (err) { $('#login-status').textContent = err.message; $('#login-status').className = 'status small bad'; }
});

// ── site survey ─────────────────────────────────────────────────────────────
// What this Pi heard at a candidate site, tallied here so it can be read on
// site with no network; and whether it is ready to be left there.

function durText(ms) {
  if (ms == null) return '—';
  const h = ms / 3600e3;
  return h < 1 ? Math.round(ms / 60000) + ' min' : h < 48 ? h.toFixed(h < 10 ? 1 : 0) + ' h' : (h / 24).toFixed(1) + ' days';
}
function whenText(t) { return t ? new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'time not known yet'; }

let svLoading = false, svAt = 0;
async function loadSurvey(force) {
  if (svLoading || (!force && Date.now() - svAt < 5000)) return;
  svLoading = true;
  try { S.survey = await api('/api/survey'); svAt = Date.now(); renderSurvey(); } catch (_) {} finally { svLoading = false; }
}

function renderSurvey() {
  const v = S.survey;
  if (!v) return;
  const run = v.state === 'running', armed = v.state === 'armed';
  let st;
  if (run) {
    st = '<div class="sv-big"><span class="name">' + esc(v.name) + '</span><span class="chip ok">surveying</span>'
      + '<span class="dim">listening ' + durText(v.elapsedMs) + (v.endsInMs != null ? ' · ends in ' + durText(v.endsInMs) : ' · until ended') + '</span></div>'
      + '<div class="small">Started ' + esc(whenText(v.startedAt)) + (v.where ? ' at ' + v.where.lat.toFixed(5) + ', ' + v.where.lon.toFixed(5) + ' (' + esc(v.where.source) + ')' : ' — <b>no location</b>')
      + ' · ' + v.totals.ok + ' good frames, ' + v.totals.bad + ' bad, ' + v.totals.undecoded + ' undecoded bursts'
      + (v.readings ? ' · readings go to Flood-Net too' : ' · readings stay here (receptions go)') + '</div>'
      + (v.totals.untimed ? '<div class="small">' + v.totals.untimed + ' heard before the time was known — kept, and timed once it is.</div>' : '')
      + '<div class="row-actions"><button type="button" class="ghost danger" id="sv-end">End the survey</button><span class="dim small">Survey <span class="mono">' + esc(v.id) + '</span></span></div>';
  } else if (armed) {
    st = '<div class="sv-big"><span class="name">' + esc(v.name) + '</span><span class="chip warn">starts at the next power-up</span></div>'
      + '<div class="small">Shut the Pi down, take it to the site, and switch it on: it starts listening then, for ' + (v.hours ? v.hours + ' h' : 'as long as it runs') + '.</div>'
      + '<div class="row-actions"><button type="button" class="ghost" id="sv-end">Do not start it</button></div>';
  } else if (v.state === 'ended') {
    st = '<div class="sv-big"><span class="name">' + esc(v.name) + '</span><span class="chip">ended</span><span class="dim">' + esc(v.endedWhy || '') + '</span></div>'
      + '<div class="small">Listened ' + durText(v.elapsedMs) + ' · ' + v.totals.ok + ' good frames from ' + (v.stations || []).length + ' addresses. '
      + 'What it heard goes to Flood-Net as receptions once this Pi is on a network with a token (' + esc(waitingText()) + ').</div>';
  } else st = '<p class="dim">No survey yet.</p>';
  setHtml($('#sv-state'), st);
  $('#sv-form-h').textContent = run ? 'Start a different survey (ends this one)' : armed ? 'Arm a different survey' : 'Start a survey';
  const end = $('#sv-end');
  if (end && !end.dataset.wired) {
    end.dataset.wired = '1';
    end.addEventListener('click', () => {
      if (run && !confirm('End the survey "' + v.name + '"? What it heard is kept and still goes to Flood-Net.')) return;
      api('/api/survey', { method: 'POST', body: { action: 'end' } }).then(r => { S.survey = r; renderSurvey(); }).catch(e => alert(e.message));
    });
  }

  setHtml($('#sv-ready'), (v.readiness || []).map(c => '<div class="sv-check"><span class="dot ' + c.level + '" title="' + c.level + '"></span><b>' + esc(c.label)
    + '</b><span class="d">' + esc(c.detail || '') + '</span></div>').join(''));

  const rows = v.stations || [];
  $('#sv-count').textContent = rows.length ? rows.length + ' addresses' : '';
  const freqOf = (pid) => { const p = v.points && v.points[pid]; return p && p.freq_mhz ? p.freq_mhz + ' MHz' : pid.replace(/^rpi-[0-9a-f]+-/, ''); };
  const lvl = (x, u) => x == null ? '—' : x + ' ' + (u || '');
  setHtml($('#sv-rows'), rows.length ? rows.map(r => '<tr><td class="st">' + (r.station ? ownerLogo(r.station) + esc(r.station.name) + (r.station.km != null ? ' <span class="dim small">' + r.station.km.toFixed(r.station.km < 10 ? 1 : 0) + ' km</span>' : '')
      + (r.shared ? ' <span class="dim small">(+' + (r.shared - 1) + ' share it)</span>' : '') : '<span class="dim">not in Flood-Net\'s list</span>') + '</td>'
    + '<td class="num">' + r.alert_id + '</td><td class="num">' + r.ok + '</td><td class="num">' + (r.bad || '') + '</td>'
    + '<td>' + esc(r.last ? ago(v.now - r.last) : '—') + '</td><td class="num">' + esc(lvl(r.level.p50, r.unit)) + '</td>'
    + '<td class="num dim">' + (r.level.p10 == null ? '' : r.level.p10 + ' … ' + r.level.p90) + '</td><td class="num">' + (r.snr == null ? '—' : r.snr + ' dB') + '</td>'
    + '<td class="small">' + esc(r.points.map(freqOf).join(', ')) + '</td></tr>').join('')
    : '<tr class="none"><td colspan="9" class="dim">' + (run ? 'Nothing heard yet — frames appear here as they are decoded.' : 'No survey has heard anything yet.') + '</td></tr>');

  const past = v.history || [];
  $('#sv-past-card').hidden = !past.length;
  setHtml($('#sv-past'), past.map(h => '<tr><td>' + esc(h.name) + ' <span class="dim small mono">' + esc(h.id) + '</span></td><td>' + esc(whenText(h.startedAt)) + '</td><td>'
    + durText(h.elapsedMs) + '</td><td class="num">' + (h.totals ? h.totals.ok : 0) + '</td><td class="num">' + (h.addresses || 0) + '</td><td class="small">' + esc(h.endedWhy || '') + '</td></tr>').join(''));
}

function waitingText() {
  const m = S.status && S.status.meganet;
  if (!m) return '';
  const n = m.queued + m.receptionsQueued + m.waitingForClock;
  return n ? n.toLocaleString() + ' waiting on the card, ' + m.queueMb + ' MB' : 'nothing waiting';
}

function wireSurvey() {
  const f = $('#f-survey');
  $$('button[data-when]', f).forEach(b => b.addEventListener('click', async () => {
    const name = f.name.value.trim();
    if (!name) { flash(f, 'Give the site a name first.', false); f.name.focus(); return; }
    try {
      S.survey = await api('/api/survey', { method: 'POST', body: { action: 'start', name, hours: Number(f.hours.value), readings: f.readings.checked, when: b.dataset.when } });
      flash(f, b.dataset.when === 'boot' ? 'Armed: it starts when the Pi is next switched on.' : 'Survey started.', true);
      renderSurvey(); refresh();
    } catch (e) { flash(f, e.message, false); }
  }));
}

// ── live ────────────────────────────────────────────────────────────────────

async function refresh() {
  try {
    S.status = await api('/api/status' + (wantsLive() ? '?live=' + encodeURIComponent(S.liveId) : ''));
    S.loginAll = !!(S.status.auth && S.status.auth.all);
    S.okAt = Date.now();
    // A new version, installed from Flood-Net or overnight, is every open
    // page's too once the agent is back (0.34; the Pi's own screen alone
    // before): a computer left on the dashboard for months keeps up.
    if (S.version && S.status.version && S.status.version !== S.version && newVersion(S.status.version)) return;
    S.version = S.version || S.status.version;
    collectSpectra();
    renderHeader(); renderFlood(); renderFoldSums(); renderRemote();
    if (typeof renderGrid === 'function') renderGrid();
    renderCharts();
    if (S.tab === 'survey') loadSurvey();
    if (S.config) { if (foldOpen('ports')) renderPortOverrides(); if (foldOpen('sdr')) sdrRender(); if (foldOpen('hotspot')) renderHotspot(); }
    if (foldOpen('recover')) renderRecover();
  } catch (e) {
    if (e.message === 'log in first') $('#host').innerHTML = 'Log in to see this base station. <button type="button" class="small" data-login>Log in</button>';
    else $('#host').textContent = 'not connected — ' + e.message;
  }
}

async function loadReadings() {
  try { const r = await api('/api/readings?limit=500'); S.readings = r.readings; S.bursts = r.bursts; renderReadings(); renderCharts(true); } catch (_) {}
}

// Each step of a burst's journey carries the counts as they stand, so the cards
// move with it and not at the next status.
function journeyNow(o) {
  const n = o.now, s = S.status;
  delete o.now;
  if (!n || !s) return;
  s.counts = Object.assign({}, s.counts); s.meganet = Object.assign({}, s.meganet);
  for (const k of ['bursts', 'loose', 'undecoded', 'readings', 'alert', 'alert2']) s.counts[k] = n[k];
  for (const k of ['queued', 'waitingForClock', 'accepted', 'duplicates', 'held', 'rejected', 'lastOkAt']) s.meganet[k] = n[k];
  if (typeof renderGrid === 'function') renderGrid();
}

function connectEvents() {
  if (S.sse) S.sse.close();
  const es = new EventSource('/api/events');
  S.sse = es;
  es.addEventListener('reading', (e) => { S.readings.unshift(JSON.parse(e.data)); if (S.readings.length > 500) S.readings.length = 500; readingsPaced(true); renderCharts();
    if (typeof kindsPoke === 'function') kindsPoke(); });
  es.addEventListener('burst', (e) => {
    const b = JSON.parse(e.data);
    journeyNow(b);
    S.bursts.unshift(b); if (S.bursts.length > 2000) S.bursts.length = 2000;
    renderCharts(); journeyStep('heard', b);
  });
  es.addEventListener('burst-outcome', (e) => {
    const o = JSON.parse(e.data), b = S.bursts.find(x => x.t === o.t && x.receiver === o.receiver);
    journeyNow(o);
    if (b) { b.read = o.read; if (o.heard) b.heard = o.heard; if (o.send) b.send = o.send; renderCharts(); journeyStep('decoded', b); }
  });
  // Flood-Net has the readings of these bursts, or would not take them (0.46).
  es.addEventListener('burst-sent', (e) => {
    const o = JSON.parse(e.data);
    journeyNow(o);
    for (const x of o.bursts) { const b = S.bursts.find(y => y.t === x.t && y.key === x.key); if (b) { b.send = x.send; journeyStep('sent', b); } }
    renderCharts();
  });
  // This stream's number: the live trace is asked for by it (wantsLive).
  es.addEventListener('hello', (e) => { S.liveId = JSON.parse(e.data).id; if (S.status) refresh(); });
  es.addEventListener('live-trace', (e) => onLiveTrace(JSON.parse(e.data)));
  es.addEventListener('tick', () => refresh());
  es.addEventListener('devices', () => refresh());
  // Approved: the settings page shows the token as set, without a reload.
  es.addEventListener('token-request', (e) => {
    let t = null; try { t = JSON.parse(e.data); } catch (_) {}
    refresh();
    if (t && t.last && t.last.status === 'approved' && S.config) loadConfig().catch(() => {});
  });
  es.addEventListener('remote', () => refresh());
  es.addEventListener('survey', () => { refresh(); if (S.tab === 'survey') loadSurvey(true); });
  es.addEventListener('log', (e) => { S.logLines.push(JSON.parse(e.data)); if (S.logLines.length > 600) S.logLines.splice(0, 100); if (S.tab === 'log') logPaced(); });
  es.onerror = () => {
    $('#host').textContent = 'reconnecting…';
    // Refused, not dropped, where nothing is shown without a login
    // (web.requireLogin): the login has ended, or never was — ask for it.
    if (es.readyState === 2 && S.loginAll) refresh();
  };
}

// ── a new version, and the agent restarting ─────────────────────────────────
// The page reloads itself when the agent comes back as a new version, unless
// somebody is in the middle of something: a box open, a field being typed in,
// a settings form changed and not saved, a terminal open. Then it says so,
// and reloads the moment they are done (or when they press Reload now).

function reloadBusy() {
  if (document.querySelector('dialog[open]')) return true;
  const a = document.activeElement;
  if (a && a.closest && a.closest('form') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
  if (S.edited && document.contains(S.edited)) return true;
  if (typeof TERM !== 'undefined' && TERM && TERM.es) return true;
  return false;
}
let reloadWait = null;
// → true when the page is reloading now.
function newVersion(v) {
  if (!reloadBusy()) { location.reload(); return true; }
  $('#reload-v').textContent = v;
  $('#reload-note').hidden = false;
  if (!reloadWait) reloadWait = setInterval(() => { if (!reloadBusy()) location.reload(); }, 3000);
  return false;
}
$('#reload-now').addEventListener('click', () => location.reload());
// A settings form changed and not yet saved (the login box is not one).
document.addEventListener('input', (e) => {
  const f = e.target.closest && e.target.closest('form');
  if (f && f.id !== 'login-form') S.edited = f;
}, true);
document.addEventListener('submit', (e) => { if (S.edited === e.target) S.edited = null; }, true);
// While the agent restarts (an update, a restart from Flood-Net) the live
// stream drops and the status cannot be read. The browser tries the stream
// again by itself, but gives up on one that was refused; this looks every
// 15 seconds, so the page always finds the agent again — and with it, the
// new version.
setInterval(() => {
  if (!S.okAt || Date.now() - S.okAt > 20000) refresh();
  if (S.sse && S.sse.readyState === 2 && !(S.loginAll && !(S.status && S.status.auth && S.status.auth.authed))) connectEvents();
}, 15000);

// ── software updates ────────────────────────────────────────────────────────

const UPDATE_STATES = { ok: 'Updated', current: 'Up to date', failed: 'Update failed', 'rolled-back': 'Update rolled back', running: 'Updating' };

async function loadUpdate() {
  let u;
  try { u = await api('/api/system/update'); } catch (_) { return null; }
  const el = $('#update-state'), auto = $('#update-auto');
  auto.disabled = !u.available; auto.checked = !!u.auto;
  const beta = $('#update-beta');
  if (beta) { beta.disabled = !u.available; beta.checked = u.channel === 'beta'; $('#update-beta-hint').hidden = u.channel !== 'beta'; }
  if (!u.available) { el.textContent = 'Updates are managed by the Pi\'s system helper, which is not installed here' + (u.error ? ' (' + u.error + ')' : '') + '.'; return u; }
  const l = u.last;
  const last = l ? (UPDATE_STATES[l.state] || l.state) + ' ' + ago(Date.now() - l.at * 1000) + ': ' + l.message : '';
  el.textContent = u.running ? 'Installing an update now — the dashboard drops out for a moment while the agent restarts.' + (l && l.state === 'running' ? ' ' + l.message : '') : last;
  el.className = 'small ' + (u.running ? '' : l && (l.state === 'failed' || l.state === 'rolled-back') ? 'status bad' : '');
  $('#update-install').disabled = u.running;
  return u;
}

// While an install runs: poll, ride out the agent restarting, and reload the
// page once it is done so the new version's page is the one on screen.
let updatePoll = null;
function followUpdate() {
  if (updatePoll) return;
  const from = S.status && S.status.version;
  let seenRunning = false;
  updatePoll = setInterval(async () => {
    const u = await loadUpdate();
    if (!u) { $('#update-state').textContent = 'The agent is restarting with the new version…'; return; }
    if (u.running) { seenRunning = true; return; }
    if (!seenRunning && !(u.last && u.last.state !== 'running')) return;
    clearInterval(updatePoll); updatePoll = null;
    const v = await api('/api/status').then(s => s.version).catch(() => null);
    if (v && from && v !== from) location.reload();
  }, 3000);
}

function bindUpdates() {
  $('#update').addEventListener('click', async () => {
    const out = $('#update-out'); out.hidden = false; out.textContent = 'Checking…';
    try {
      const r = await api('/api/system/update', { method: 'POST', body: {} });
      out.textContent = r.message || (r.ok ? 'Done.' : 'Failed.');
      $('#update-install').hidden = !/is available/.test(r.message || '');
    } catch (e) { out.textContent = e.message; }
  });
  $('#update-install').addEventListener('click', async () => {
    if (!confirm('Install the latest RPi ALERT now? The agent restarts, so a burst may be missed during the minute or so it takes.')) return;
    try {
      await api('/api/system/update/install', { method: 'POST', body: {} });
      $('#update-install').hidden = true; $('#update-out').hidden = true;
      $('#update-state').textContent = 'Starting the update…';
      followUpdate();
    } catch (e) { flash($('#f-system'), e.message, false); }
  });
  $('#update-pick').addEventListener('toggle', async (e) => {
    if (!e.target.open) return;
    const sel = $('#update-ref');
    try {
      const r = await api('/api/system/update/releases');
      if (!r.ok) { sel.innerHTML = '<option value="">' + esc(r.error || 'could not read the releases') + '</option>'; return; }
      sel.innerHTML = r.releases.map(x => '<option value="' + esc(x.tag) + '"' + (x.offered ? '' : ' disabled') + '>' + esc(x.tag
        + (x.tag === 'v' + r.current ? ' — this one' : '') + (x.pre ? ' (pre-release)' : '') + (x.at ? ' · ' + x.at.slice(0, 10) : '') + (x.why ? ' — ' + x.why : '')) + '</option>').join('')
        || '<option value="">No releases found</option>';
    } catch (err) { sel.innerHTML = '<option value="">' + esc(err.message) + '</option>'; }
  });
  $('#update-ref-go').addEventListener('click', async () => {
    const ref = $('#update-ref').value;
    if (!ref) return;
    if (!confirm('Install RPi ALERT ' + ref + ' now? The agent restarts on it, and the version before is put back if it does not start.')) return;
    try {
      await api('/api/system/update/install', { method: 'POST', body: { ref } });
      $('#update-state').textContent = 'Installing ' + ref + '…';
      followUpdate();
    } catch (e) { flash($('#f-system'), e.message, false); }
  });
  $('#update-beta').addEventListener('change', async (e) => {
    const on = e.target.checked;
    if (on && !confirm('Put this station on the beta channel? It will take new releases while they are still being tested, before other stations get them.')) { e.target.checked = false; return; }
    try {
      await api('/api/system/update/channel', { method: 'POST', body: { channel: on ? 'beta' : 'stable' } });
      $('#update-beta-hint').hidden = !on;
      flash($('#f-system'), on ? 'This station now takes beta releases.' : 'This station now takes stable releases only.', true);
    } catch (err) { e.target.checked = !on; flash($('#f-system'), err.message, false); }
  });
  $('#update-auto').addEventListener('change', async (e) => {
    const on = e.target.checked;
    try { await api('/api/system/update/auto', { method: 'POST', body: { on } }); flash($('#f-system'), 'Automatic updates ' + (on ? 'on' : 'off') + '.', true); }
    catch (err) { e.target.checked = !on; flash($('#f-system'), err.message, false); }
  });
}

// ── remote management (MegaNet's Base Stations tab) ─────────────────────────

const REMOTE_STATES = {
  ok: 'checking in', starting: 'starting', 'no-token': 'waiting for a Flood-Net token', off: 'off — this base station does not check in',
  unsupported: 'Flood-Net does not take check-ins yet', refused: 'Flood-Net refused the ingest token', error: 'cannot reach Flood-Net just now',
};

function renderRemote() {
  const r = S.status && S.status.remote;
  if (!r) return;
  const bits = [REMOTE_STATES[r.state] || r.state];
  if (r.state === 'ok' && r.lastOkAt) bits.push('last ' + ago(Date.now() - r.lastOkAt));
  if (r.state === 'ok' && r.label) bits.push('as “' + r.label + '”');
  if (r.watch && r.state === 'ok') bits.push('an administrator has it open, so it checks in every few seconds');
  if (r.lastError && r.state !== 'ok') bits.push(r.lastError);
  for (const st of [$('#remote-state'), $('#req-state')]) {
    if (!st) continue;
    st.textContent = 'Now: ' + bits.join(' · ') + '.';
    st.className = 'small ' + (r.state === 'refused' || r.state === 'error' ? 'status bad' : '');
  }
  if (S.tab !== 'requests') return;
  const hist = (r.history || []);
  setHtml($('#remote-history'), hist.length
    ? '<div class="table-wrap"><table class="requests"><thead><tr><th>Time</th><th>Asked to</th><th>What</th><th>Result</th></tr></thead><tbody>'
      + hist.map(h => '<tr><td>' + esc(hhmmss(h.at)) + '</td><td>' + esc(h.label) + '</td><td class="wrap dim small">' + esc(h.detail || '') + '</td><td class="wrap">'
        + (h.ok ? '<span class="ok-t">done</span>' : '<span class="bad-t">not done</span>' + (h.error ? ' <span class="small">' + esc(h.error) + '</span>' : '')) + '</td></tr>').join('')
      + '</tbody></table></div>'
    : '<p class="small dim">Nothing asked from Flood-Net since the agent started.</p>');
}

// ── SSH access ──────────────────────────────────────────────────────────────

const KEY_SOURCES = { local: 'this Pi (SD card or sudo)', github: 'GitHub', meganet: 'Flood-Net team keys' };
const KEY_TYPES = { 'ssh-ed25519': 'Ed25519', 'sk-ssh-ed25519@openssh.com': 'Ed25519, security key', 'ssh-rsa': 'RSA',
  'sk-ecdsa-sha2-nistp256@openssh.com': 'ECDSA, security key' };
const keyType = (t) => KEY_TYPES[t] || (/^ecdsa/.test(t) ? 'ECDSA' : t);
// "cameron (password, 2 keys)" — or how it cannot log in.
const loginText = (l) => l.user + ' (' + ([l.password === 'set' ? 'password' : l.password === 'empty' ? 'EMPTY password' : null,
  l.keys ? l.keys + ' key' + (l.keys === 1 ? '' : 's') : null].filter(Boolean).join(', ') || 'no password or key') + ')';

function renderAccess(a) {
  const box = $('#access-body');
  const ctl = $$('#f-access select, #acc-sync');
  if (!a || !a.available) {
    box.innerHTML = '<p class="small dim">SSH access is set by the Pi\'s system helper, which is not installed here' + (a && a.error ? ' (' + esc(a.error) + ')' : '') + '.</p>';
    ctl.forEach(el => { el.disabled = true; });
    return;
  }
  ctl.forEach(el => { el.disabled = false; });
  const acct = a.account || {}, ssh = a.ssh || {}, pol = a.policy || {};
  $('#acc-ssh').value = ssh.enabled || ssh.active ? 'on' : 'off';
  $('#acc-password').value = pol.passwordLogin || 'unchanged';
  $('#acc-meganet').value = pol.meganetKeys ? 'on' : 'off';
  $('#acc-from').value = pol.from || 'private';
  const rows = [];
  rows.push(['SSH', esc((ssh.active ? 'on' : ssh.enabled ? 'on (starting)' : 'off') + (ssh.port ? ', port ' + ssh.port : '')
    + (ssh.passwordLogin === true ? ' · passwords accepted' : ssh.passwordLogin === false ? ' · keys only' : ''))
    + (ssh.passwordLogin && !(a.keys || []).length ? ' <span class="dim">— add a key, then turn password login off</span>' : '')]);
  if (ssh.why) rows.push(['Why SSH is not running', '<pre class="mono small wrap">' + esc(ssh.why) + '</pre><span class="dim">Repair SSH below tries the usual fixes.</span>']);
  rows.push(['The alert account', !acct.exists ? '<span class="status bad">missing — reinstall, or sudo rpi-alert-access ensure-account</span>'
    : esc((acct.password === 'set' ? 'has a password (the console' + (ssh.passwordLogin ? ' and SSH' : '') + ')' : 'no password — keys only') + (acct.sudo ? ' · may use sudo' : '') + ' · ' + (acct.keys || 0) + ' key' + (acct.keys === 1 ? '' : 's'))]);
  if ((a.logins || []).length) rows.push(['Accounts that can log in', esc(a.logins.map(loginText).join(' · '))]);
  if ((pol.github || []).length) rows.push(['GitHub accounts', esc(pol.github.join(', '))]);
  if (a.lastSync) rows.push(['Keys last fetched', esc(ago(Date.now() - a.lastSync.at) + (a.lastSync.ok ? '' : ' — some could not be fetched')) + ((a.lastSync.notes || []).length ? '<br><span class="dim">' + esc(a.lastSync.notes.slice(0, 3).join(' · ')) + '</span>' : '')]);
  const keys = a.keys || [];
  box.innerHTML = kv(rows) + (keys.length
    ? '<div class="table-wrap"><table class="readings"><thead><tr><th>Key</th><th>Whose</th><th>From</th><th>Works from</th></tr></thead><tbody>'
      + keys.map(k => '<tr><td class="mono small" title="' + esc(k.fingerprint) + '">' + esc(k.fingerprint.slice(0, 20) + '…') + ' <span class="dim">' + esc(keyType(k.type)) + '</span></td><td>' + esc(k.comment || '—')
        + '</td><td class="small">' + esc(KEY_SOURCES[k.source] || k.source) + '</td><td class="small">' + (k.restricted ? 'private networks' : 'anywhere') + '</td></tr>').join('')
      + '</tbody></table></div>'
    : '<p class="small">No key yet, so nobody can log in as <b class="mono">alert</b>. See below for how to add one.</p>');
}

async function loadAccess() {
  try { renderAccess(await api('/api/access')); } catch (e) { $('#access-body').innerHTML = '<p class="small status bad">' + esc(e.message) + '</p>'; }
}

async function accessSet(body, confirmText) {
  if (confirmText && !confirm(confirmText)) { loadAccess(); return; }
  const st = $('#acc-status');
  st.textContent = 'Working…'; st.className = 'small';
  try { renderAccess(await api('/api/access', { method: 'POST', body })); st.textContent = 'Done.'; st.className = 'small status ok'; }
  catch (e) { st.textContent = e.message; st.className = 'small status bad'; loadAccess(); }
}

function bindRemote() {
  $('#f-recover').addEventListener('submit', (e) => {
    e.preventDefault();
    save(e.target, { recover: { mode: e.target.mode.value } });
  });
  $('#f-remote').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/api/remote', { method: 'POST', body: { mode: f.mode.value } });
      flash(f, f.mode.value === 'off' ? 'Saved — Flood-Net is told once, then nothing.' : 'Saved.', true);
      loadConfig().catch(() => {}); refresh();
    } catch (err) { flash(f, err.message, false); }
  });
  $('#acc-ssh').addEventListener('change', (e) => accessSet({ set: 'ssh', value: e.target.value },
    e.target.value === 'off' ? 'Turn SSH off? Nobody can log in over the network until it is turned on again (here, or ssh = on on the SD card).' : null));
  $('#acc-password').addEventListener('change', (e) => accessSet({ set: 'password', value: e.target.value },
    e.target.value === 'on' ? 'Accept passwords over SSH? Anyone who can reach this Pi can then try them.' : null));
  $('#acc-meganet').addEventListener('change', (e) => accessSet({ set: 'meganet', value: e.target.value },
    e.target.value === 'on' ? 'Let Flood-Net\'s team SSH keys log in as alert (with sudo)? Its administrators keep that list.' : null));
  $('#acc-from').addEventListener('change', (e) => accessSet({ set: 'from', value: e.target.value },
    e.target.value === 'any' ? 'Let keys fetched from GitHub and Flood-Net work from any address, not only private networks?' : null));
  $('#acc-sync').addEventListener('click', () => accessSet({ sync: true }));
  $('#acc-repair').addEventListener('click', () => accessSet({ set: 'ssh', value: 'repair' }));
}

function showTab(t) {
  if (!document.getElementById('tab-' + t)) t = 'dash';
  S.tab = t;
  renderHeader();
  $$('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === t)));
  $$('.tab').forEach(s => { s.hidden = s.id !== 'tab-' + t; });
  if (t === 'survey') loadSurvey(true);
  if (t === 'readings') renderReadings();
  if (t === 'bursts') loadRecordings();
  if (t === 'requests') renderRemote();
  if (t === 'term') loadTerminal();
  if (t === 'log') api('/api/log?n=300').then(r => { S.logLines = r.lines; renderLog(); }).catch(() => {});
  if (t === 'dash' || t === 'bursts') renderCharts(true);
}

// A tab by name (#readings); a setting (#set-sdr: the fold holding form
// f-sdr, open). Settings were a tab once: #settings and #settings-sdr still
// lead to them. #rx, the Receivers tab that was: the Overview's receivers.
function route() {
  let h = location.hash.slice(1) || 'dash';
  if (h === 'rx') { showTab('dash'); $('#receivers').scrollIntoView({ block: 'start' }); return; }
  if (h === 'settings') h = 'set-meganet';
  else if (h.startsWith('settings-')) h = 'set-' + h.slice(9);
  if (h.startsWith('set-')) { showTab('dash'); openFold(h.slice(4)); return; }
  showTab(h);
}
// The Pi's own screen keeps the settings out of sight until asked.
$('#show-settings').addEventListener('click', (e) => { e.preventDefault(); document.documentElement.classList.add('show-folds'); $('#receivers').scrollIntoView({ block: 'start' }); });
// A link to a setting already in the address bar opens it again.
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#set-"]');
  if (!a || location.hash !== a.getAttribute('href')) return;
  e.preventDefault();
  route();
});

$$('.tabs button').forEach(b => b.addEventListener('click', () => { location.hash = b.dataset.tab; }));
window.addEventListener('hashchange', route);
window.addEventListener('resize', debounce(() => renderCharts(true), 200));

// The page's start-up errors, for the dashboard check a beta station runs on
// itself (lib/betacheck.js): the count and the first message go to the Pi
// when init() ends, and nothing else.
const pageStart = { errors: 0, what: '' };
function startError(e) { pageStart.errors++; if (!pageStart.what) pageStart.what = String((e && e.message) || e || '').slice(0, 120); }
window.addEventListener('error', (ev) => { if (!pageStart.sent) startError(ev.error || ev.message); });
function sayStarted() {
  if (pageStart.sent) return;
  pageStart.sent = true;
  fetch('/api/page/started', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify({ errors: pageStart.errors, what: pageStart.what }) }).catch(() => {});
}

(async function init() {
  // One part that fails to wire must not keep the rest of the page from
  // loading (0.26.0's Terminal did: called before its script had loaded, it
  // stopped everything here and the page sat on "connecting…").
  for (const wire of [wireSettings, () => wireTerminal(), wireSurvey]) {
    try { wire(); } catch (e) { console.error(e); startError(e); }
  }
  await refresh();
  // Read at once where no password is asked (this Pi's own screen, or logged
  // in): the folds' lines and forms are filled. Elsewhere, a fold opened asks.
  if (S.status && S.status.auth && S.status.auth.authed) loadConfig().catch(() => {});
  await loadReadings();
  loadHistory();
  setInterval(loadHistory, 60 * 1000);
  connectEvents();
  route();
  setInterval(() => renderCharts(), 15000);
})().then(sayStarted, (e) => { console.error(e); startError(e); sayStarted(); });

// A channel in the close-up list: its MHz before the point in a span a phone
// leaves out (".550"), so a phone's narrow list gives the room to the name.
function chanShort(mhz) {
  const t = String(mhz), i = t.indexOf('.');
  return i < 0 ? esc(t) : '<span class="bl-cm">' + esc(t.slice(0, i)) + '</span>' + esc(t.slice(i));
}

// The kind of sensor an address is, as the station register (or the radio's
// own station table) says: water level, rain, battery, or ? when it doesn't
// say. Never guessed from the value.
function kindShort(kind) {
  const k = String(kind || '').toLowerCase();
  if (/batt|volt/.test(k)) return { s: 'BT', c: 'bt', t: 'Battery: the station register lists this address as a battery voltage' };
  if (/rain/.test(k)) return { s: 'RN', c: 'rn', t: 'Rain: the station register lists this address as a rain gauge' };
  if (/lvl|level|stage|height|river/.test(k)) return { s: 'WL', c: 'wl', t: 'Water level: the station register lists this address as a water level' };
  return { s: '?', c: 'unk', t: 'Unknown: the station register does not say what this address measures' };
}

// A value as the list shows it: a rain gauge's count without its "tips" (the
// Type column says rain), so the number has room. Point at the row for the rest.
function listValue(v) { return String(v).replace(/ tips$/, ''); }

// Back to the tab: what is new, and the live trace again, without waiting for the next tick.
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.status) refresh(); });
