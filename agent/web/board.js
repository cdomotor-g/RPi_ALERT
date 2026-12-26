'use strict';
// The Overview's newer pictures (0.25.0), on top of app.js (its S, $, esc,
// ago, setHtml, keyedRows, Charts and the rest):
//   - the stations named on the waterfall, where each burst landed;
//   - the station board: who is heard, how often, their signal, how they came;
//   - stations expected nearby but not heard;
//   - Flood-Net and the software, at a glance;
//   - how many bursts each channel reads;
//   - each receiver's noise floor across the day.

const HOUR_MS = 60 * MIN;

// ── the waterfall's names ───────────────────────────────────────────────────

const WF_LABEL_MODES = { names: 'Names', aids: 'Addresses', off: 'Off' };
try { const m = localStorage.getItem('rpi-alert.wf-labels'); if (WF_LABEL_MODES[m]) S.wfLabels = m; } catch (_) {}
if (!S.wfLabels) S.wfLabels = 'names';

// Who a burst was: its readings (each names its burst), and what the agent
// said when it told the burst's outcome. → [{ aid, name, shared }]
function burstWho(b) {
  const out = new Map();
  for (const r of S.readings) {
    if (r.burstT !== b.t || (b.key && r.receiverKey && r.receiverKey !== b.key)) continue;
    out.set(String(r.alert_id), { aid: String(r.alert_id), name: r.station ? r.station.name : null, shared: r.shared || 0, value: r.eng != null ? r.eng : r.value_raw,
      logo: r.station && r.station.logo || null, owner: r.station && r.station.owner || null, kind: r.kind || null, protocol: r.protocol || null });
  }
  for (const h of b.heard || []) if (!out.has(h.aid)) out.set(h.aid, h);
  return [...out.values()];
}

// The owner's logo for the station a burst names first (its label's own
// station), or null: a burst with no known station has none.
function burstOwner(b) {
  const w = burstWho(b)[0];
  return w && w.owner ? { logo: w.logo || null, owner: w.owner } : null;
}

// A burst's label in the chosen mode; null for nothing to say.
function wfLabel(b, mode) {
  const who = burstWho(b);
  if (!who.length) return b.read && b.read.copies ? '↻ a repeat' : null;
  const one = (w) => mode === 'aids' ? w.aid : (w.name || 'address ' + w.aid) + (w.shared > 1 ? ' ?' : '');
  return one(who[0]) + (who.length > 1 ? ' +' + (who.length - 1) : '');
}

// The burst marks still on the waterfall: [{ row, hz, b }], newest first.
function wfMarksInView() {
  const R = S.radio, out = [];
  if (!R.marks || !R.times.length) return out;
  const rowOf = new Map(R.times.map((t, i) => [t, i]));
  for (const m of R.marks) { const row = rowOf.get(m.t); if (row != null) out.push({ row, hz: m.hz, b: m.b }); }
  return out;
}

// The names drawn on the waterfall (canvas already drawn by Charts.waterfall,
// device pixels), newest first, none over another.
function drawWfLabels(wc) {
  const R = S.radio;
  if (S.wfLabels === 'off' || !R.span) return;
  const g = wc.getContext('2d'), dpr = window.devicePixelRatio || 1, W = wc.width, H = wc.height;
  const k = W / (R.span[1] - R.span[0]), rowH = H / WF_ROWS;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.font = (KIOSK ? 12 : 11) * dpr + 'px ' + getComputedStyle(document.documentElement).getPropertyValue('--font').trim();
  g.textBaseline = 'middle'; g.textAlign = 'left';
  const placed = [], pad = 3 * dpr, hgt = 15 * dpr;
  let n = 0;
  for (const m of wfMarksInView()) {
    if (m.row >= WF_ROWS) continue;
    if (n >= 30) break;
    const text = wfLabel(m.b, S.wfLabels);
    if (!text) continue;
    const tw = g.measureText(text).width + pad * 2, cx = (m.hz - R.span[0]) * k, cy = (m.row + 0.5) * rowH;
    // Beside the burst, to its right unless that runs off the picture.
    let x = cx + 6 * dpr;
    if (x + tw > W) x = cx - 6 * dpr - tw;
    const y = Math.max(0, Math.min(H - hgt, cy - hgt / 2));
    if (placed.some(p => x < p[2] && x + tw > p[0] && y < p[3] && y + hgt > p[1])) continue;
    placed.push([x, y, x + tw, y + hgt]);
    g.fillStyle = 'rgba(8,16,40,0.78)';
    g.beginPath();
    if (g.roundRect) g.roundRect(x, y, tw, hgt, 4 * dpr); else g.rect(x, y, tw, hgt);
    g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = dpr;
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(x < cx ? x + tw : x, y + hgt / 2); g.stroke();
    g.fillStyle = '#fff';
    g.fillText(text, x + pad, y + hgt / 2 + 0.5 * dpr);
    n++;
  }
}

// Under the whole-window waterfall: how bursts are named, there and in the
// close-up's burst list. (The list of stations that stood here went: the
// burst list beside the close-up says the same, burst by burst.)
function renderWfNow() {
  const box = $('#wf-now');
  if (!box) return;
  setHtml(box, '<span class="wf-now-h">Name each burst by</span> <span class="seg small" role="group" aria-label="How bursts are named">'
    + Object.entries(WF_LABEL_MODES).map(([k, v]) =>
      '<button type="button" data-wf-labels="' + k + '" aria-pressed="' + (S.wfLabels === k) + '">' + v + '</button>').join('') + '</span>');
}
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('[data-wf-labels]');
  if (!b) return;
  S.wfLabels = b.dataset.wfLabels;
  try { localStorage.setItem('rpi-alert.wf-labels', S.wfLabels); } catch (_) {}
  renderWfNow(); drawRadio();
});

// The stations of the bursts near a point on the waterfall, for its tooltip.
function wfHoverLines(row, hz) {
  const out = [];
  for (const m of wfMarksInView()) {
    if (Math.abs(m.row - row) > 3 || Math.abs(m.hz - hz) > 8000) continue;
    const who = burstWho(m.b);
    out.push('Burst ' + hhmmss(m.b.t) + ': ' + (who.length ? who.map(w => (w.name || 'address') + ' (' + w.aid + ')' + (w.shared > 1 ? ' — or another station with this address' : '')).join(', ')
      : m.b.read && m.b.read.copies ? 'a repeat of a reading already heard' : m.b.read ? 'nothing read' : 'still being decoded')
      + (burstOffHz(m.b) != null ? ' · carrier ' + offText(burstOffHz(m.b)) + ' off the channel' : ''));
    if (out.length >= 3) break;
  }
  return out;
}

// ── the station board ───────────────────────────────────────────────────────

S.heard = null;
S.boardOpen = null;
S.boardAll = false;
let heardAt = 0;
async function loadHeard(force) {
  if (!force && Date.now() - heardAt < 20000) return;
  heardAt = Date.now();
  try { S.heard = await api('/api/heard'); } catch (_) { return; }
  renderBoard(); renderExpected(); renderPaths();
}

// A path in words: 'direct', 'through X', 'straight or through X'.
function pathText(p) {
  if (!p) return '';
  if (p.how === 'direct') return 'straight to this Pi';
  if (p.how === 'unknown') return 'not known';
  if (p.how === 'alert2') return 'ALERT2 through ' + p.via.join(' → ');
  const name = p.via[0] + (p.guess ? ' ?' : '');
  return p.how === 'via' ? 'through ' + name : 'straight, or through ' + name;
}
const PATH_TIP = 'Worked out from the frequency it was heard on and Flood-Net\'s list of repeaters. A ? means more than one repeater sends on that frequency, and the nearest is named.';

// A day of counts as a small SVG: bars as tall as the hour's readings, in the
// colour of their mean signal.
function sparkSvg(spark) {
  const max = Math.max(1, ...spark.map(s => s[1])), w = 96, h = 22, bw = w / spark.length;
  const bars = spark.map((s, i) => {
    if (!s[1]) return '';
    const bh = Math.max(2, s[1] / max * (h - 2)), c = s[2] == null ? 'var(--dim)' : s[2] >= 20 ? 'var(--ok)' : s[2] >= 10 ? 'var(--accent)' : 'var(--warn)';
    return '<rect x="' + (i * bw + 0.5).toFixed(1) + '" y="' + (h - bh).toFixed(1) + '" width="' + Math.max(1, bw - 1).toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + c + '"/>';
  }).join('');
  return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" aria-hidden="true">' + bars + '</svg>';
}

function boardRowHtml(s) {
  const now = Date.now(), p = s.paths && s.paths[0];
  const state = s.quiet ? 'warn' : now - s.last < 2 * HOUR_MS ? 'ok' : '';
  const tip = s.quiet ? 'Quiet: not heard for ' + ago(now - s.last).replace(' ago', '') + (s.gapMs ? ', and it is usually heard every ' + spanText(s.gapMs) : '') : 'Heard ' + ago(now - s.last);
  return '<td><span class="dot ' + (state === 'ok' ? 'running' : state === 'warn' ? 'error' : '') + '" title="' + esc(tip) + '"></span></td>'
    + '<td class="wrap">' + ownerLogo(s) + '<b>' + esc(s.name || 'Unknown station') + '</b>' + (s.shared > 1 ? ' <span class="dim" title="Several stations use this address; the nearest is named">?</span>' : '')
    + ' <span class="dim small">' + esc(s.aids.join(', ')) + (s.km != null ? ' · ' + esc(Math.round(s.km)) + ' km' : '') + '</span></td>'
    + '<td class="wrap">' + (s.lastEng != null ? esc(s.lastEng) : '') + ' <span class="dim small">' + esc(ago(now - s.last)) + '</span></td>'
    + '<td class="num">' + esc(s.day) + '</td>'
    + '<td title="Readings each hour across the last day, coloured by their signal: green strong, blue fair, amber weak">' + sparkSvg(s.spark) + '</td>'
    + '<td class="num">' + (s.lastSnr != null ? esc(Math.round(s.lastSnr)) + ' dB' : '') + '</td>'
    + '<td class="wrap small" title="' + esc(PATH_TIP) + '">' + esc(pathText(p)) + (s.copies ? ' <span class="dim">· ' + esc(s.copies) + ' repeat' + (s.copies === 1 ? '' : 's') + '</span>' : '') + '</td>';
}

function renderBoard() {
  const card = $('#board-card'), h = S.heard;
  if (!card || !h) return;
  const list = h.stations || [];
  const quiet = list.filter(s => s.quiet).length, day = list.filter(s => Date.now() - s.last < 24 * HOUR_MS).length;
  $('#board-note').textContent = list.length ? '— ' + day + ' heard today' + (quiet ? ', ' + quiet + ' gone quiet' : '') : '';
  const shown = S.boardAll ? list : list.slice(0, 15);
  const body = $('#board-rows');
  if (!shown.length) { setHtml(body, '<tr class="none"><td colspan="7" class="dim">No station heard yet. Each one shows here once a reading comes from it, and is kept for a week.</td></tr>'); }
  else {
    setHtml(body, shown.map(s => '<tr class="board-row' + (S.boardOpen === s.key ? ' open' : '') + '" data-board="' + esc(s.key) + '" tabindex="0" title="Show its signal over the week">' + boardRowHtml(s) + '</tr>'
      + (S.boardOpen === s.key ? '<tr class="board-detail"><td colspan="7"><div class="chart-label" id="board-chart-label">Signal over the last 7 days</div><canvas class="chart" id="board-chart" aria-label="Signal over the week"></canvas><div class="dim small" id="board-chart-note"></div></td></tr>' : '')).join(''));
  }
  const more = $('#board-more');
  more.hidden = list.length <= 15;
  more.textContent = S.boardAll ? 'Show the 15 newest' : 'Show all ' + list.length;
  if (S.boardOpen) drawStationChart();
}

document.addEventListener('click', (e) => {
  const row = e.target.closest && e.target.closest('[data-board]');
  if (row) { S.boardOpen = S.boardOpen === row.dataset.board ? null : row.dataset.board; S.stationWeek = null; renderBoard(); return; }
  if (e.target.id === 'board-more') { S.boardAll = !S.boardAll; renderBoard(); }
});
document.addEventListener('keydown', (e) => {
  const row = e.key === 'Enter' && e.target.closest && e.target.closest('[data-board]');
  if (row) { e.preventDefault(); row.click(); }
});

// One station's signal across the week: its mean each hour, between its
// weakest and strongest; and how many readings, faint behind.
S.stationWeek = null;
async function drawStationChart() {
  const key = S.boardOpen, c = $('#board-chart');
  if (!c || !key) return;
  if (!S.stationWeek || S.stationWeek.key !== key || Date.now() - S.stationWeek.at > 60000) {
    try { S.stationWeek = Object.assign(await api('/api/heard/station?key=' + encodeURIComponent(key)), { at: Date.now() }); }
    catch (_) { $('#board-chart-note').textContent = 'Not heard this week.'; return; }
    if (S.boardOpen !== key) return;
  }
  const w = S.stationWeek, hrs = w.hours || [];
  const t1 = Date.now(), t0 = t1 - 7 * 24 * HOUR_MS;
  const mid = (p) => [p[0] + HOUR_MS / 2, p[2]];
  const withSnr = hrs.filter(p => p[2] != null);
  const total = hrs.reduce((a, p) => a + p[1], 0);
  Charts.draw($('#board-chart'), {
    t0, t1, gutter: 34,
    lines: [
      { pts: withSnr.map(p => [p[0] + HOUR_MS / 2, p[3]]), color: Charts.alpha('--accent', 0.35), gapMs: 2 * HOUR_MS },
      { pts: withSnr.map(p => [p[0] + HOUR_MS / 2, p[4]]), color: Charts.alpha('--accent', 0.35), gapMs: 2 * HOUR_MS },
      { pts: withSnr.map(mid), color: '--accent', gapMs: 2 * HOUR_MS },
    ],
    y: { minSpan: 10, fmt: v => Math.round(v) + '' },
    tip: (t) => {
      const p = hrs.find(x => t >= x[0] && t < x[0] + HOUR_MS);
      if (!p) return null;
      return new Date(p[0]).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) + ' · ' + p[1] + ' reading' + (p[1] === 1 ? '' : 's')
        + (p[2] != null ? ' · signal ' + p[2] + ' dB (' + p[3] + ' to ' + p[4] + ')' : '');
    },
  });
  const days = new Set(hrs.map(p => new Date(p[0]).toDateString())).size;
  $('#board-chart-label').textContent = 'Signal over the last 7 days (dB over the noise floor) — ' + (w.name || 'address ' + (w.aids || [])[0]);
  $('#board-chart-note').textContent = total + ' reading' + (total === 1 ? '' : 's') + ' on ' + days + ' day' + (days === 1 ? '' : 's')
    + '. The dark line is the hour\'s average; the pale lines its weakest and strongest. A falling line can mean a flat battery, a moved aerial or a blocked path.';
}

// ── expected nearby, not heard ──────────────────────────────────────────────

function renderExpected() {
  const box = $('#expected'), h = S.heard;
  if (!box || !h) return;
  const ex = h.expected || [];
  const silent = ex.filter(e => e.why === 'silent'), never = ex.filter(e => e.why === 'never');
  const line = (e) => '<li><b>' + esc(e.name) + '</b>' + (e.km != null ? ' <span class="dim">' + esc(Math.round(e.km)) + ' km</span>' : '')
    + (e.why === 'silent' ? ' — <span class="warn-t">last heard ' + esc(whenText(e.last)) + '</span>'
      : ' — <span class="dim">sends on ' + esc(Channels.mhz(e.mhz * 1e6)) + ' MHz, never heard here</span>') + '</li>';
  setHtml(box, (silent.length ? '<div class="small dim">Heard this week, silent for a day or more</div><ul class="plain">' + silent.slice(0, 12).map(line).join('') + '</ul>' : '')
    + (never.length ? '<div class="small dim">Repeaters within 150 km that send on a frequency this Pi listens to</div><ul class="plain">' + never.slice(0, 12).map(line).join('') + '</ul>' : '')
    + (!silent.length && !never.length ? '<p class="dim small">' + (h.near ? 'Nothing missing: every station heard this week was heard today, and every repeater near enough sending on these frequencies has been heard.'
      : 'Every station heard this week was heard today. Give this Pi its location (This Pi → Location) and the repeaters near it are checked too.') + '</p>' : '')
    + '<p class="dim small">Flood-Net\'s register lists what repeaters and bases send on, not each field station\'s own frequency, so field stations show here only once they have been heard and then go quiet.</p>');
}

// ── the way stations reach this Pi ──────────────────────────────────────────

function renderPaths() {
  const box = $('#paths'), h = S.heard;
  if (!box || !h) return;
  const groups = new Map();
  for (const s of h.stations || []) {
    if (Date.now() - s.last > 24 * HOUR_MS) continue;
    const p = s.paths && s.paths[0];
    if (!p) continue;
    const label = p.how === 'direct' ? '→ this Pi' : p.how === 'unknown' ? 'not known (a frequency not in the register)'
      : p.how === 'alert2' ? '→ ' + p.via.join(' → ') + ' → this Pi (ALERT2)'
      : p.how === 'maybe' ? '→ ' + p.via[0] + (p.guess ? ' ?' : '') + ' → this Pi, or straight' : '→ ' + p.via[0] + (p.guess ? ' ?' : '') + ' → this Pi';
    const g = groups.get(label) || groups.set(label, { label, how: p.how, names: [] }).get(label);
    g.names.push(s.name || 'address ' + s.aids[0]);
  }
  const order = { via: 0, alert2: 1, maybe: 2, direct: 3, unknown: 4 };
  const list = [...groups.values()].sort((a, b) => order[a.how] - order[b.how] || b.names.length - a.names.length);
  setHtml(box, list.length ? '<ul class="plain paths">' + list.map(g => '<li><span>' + esc(g.names.slice(0, 6).join(', ')) + (g.names.length > 6 ? ' <span class="dim">and ' + (g.names.length - 6) + ' more</span>' : '')
    + '</span> <b class="' + (g.how === 'direct' ? 'ok-t' : '') + '">' + esc(g.label) + '</b></li>').join('') + '</ul><p class="dim small">' + esc(PATH_TIP) + '</p>'
    : '<p class="dim small">Once stations are heard, the way each one reaches this Pi shows here.</p>');
}

// ── Flood-Net and the software, at a glance ─────────────────────────────────

S.newest = null;
let newestAt = 0;
async function checkNewest() {
  if (!S.status || !(S.status.auth && S.status.auth.authed) || Date.now() - newestAt < 6 * HOUR_MS) return;
  newestAt = Date.now();
  try {
    const r = await api('/api/system/update', { method: 'POST', body: {} });
    const m = /Release (\S+) is available/.exec(r.message || '');
    S.newest = m ? { version: m[1], newer: true } : /latest release/.test(r.message || '') ? { version: r.version, newer: false } : null;
  } catch (_) {}
  renderGlance();
}
S.upd = null;
let updAt = 0;
async function loadUpd() {
  // Updates are behind the login: a viewer who has not logged in is not asked for it every minute.
  if (!S.status || !(S.status.auth && S.status.auth.authed) || Date.now() - updAt < 60000) return;
  updAt = Date.now();
  try { S.upd = await api('/api/system/update'); } catch (_) {}
  renderGlance();
}

function tileHtml(k, v, sub, cls, tip) {
  return '<div class="stat' + (cls ? ' ' + cls : '') + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '><div class="v">' + v + '</div><div class="k">' + esc(k) + '</div>'
    + (sub ? '<div class="sub">' + sub + '</div>' : '') + '</div>';
}

// ── number cards (0.38): an icon in the top right of each, and a glow when a count goes up ──

// Each icon is a small line drawing in the card's own colour; Flood-Net's is its mark.
const CARD_ICONS = {
  heard: '<path d="M12 21V11"/><circle cx="12" cy="9" r="1.6"/><path d="M8.2 5.6a5.4 5.4 0 0 0 0 6.8M15.8 5.6a5.4 5.4 0 0 1 0 6.8M5.6 3.4a9 9 0 0 0 0 11.2M18.4 3.4a9 9 0 0 1 0 11.2"/>',
  alert: '<path d="M2 15h3V8h3v7h3V8h3v7h3V8h3v7h2"/>',
  alert2: '<rect x="3" y="5" width="18" height="5" rx="1.2"/><rect x="3" y="14" width="18" height="5" rx="1.2"/><path d="M6.5 7.5h3M6.5 16.5h3M13 7.5h4.5M13 16.5h4.5"/>',
  rx: '<rect x="2.5" y="8" width="14" height="8" rx="2"/><path d="M16.5 10.5h3v3h-3M6 12h6"/><path d="M19.5 12h2"/>',
  send: '<path d="M7 17.5h-.5a4 4 0 0 1-.6-7.95A5.5 5.5 0 0 1 16.6 8.1 3.8 3.8 0 0 1 17.5 17.5H17"/><path d="M12 19.5v-7M9 15l3-3 3 3"/>',
  wait: '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.2 2"/>',
  chip: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.5"/><rect x="9.5" y="9.5" width="5" height="5" rx=".6"/><path d="M9.5 3v3.5M14.5 3v3.5M9.5 17.5V21M14.5 17.5V21M3 9.5h3.5M3 14.5h3.5M17.5 9.5H21M17.5 14.5H21"/>',
  release: '<path d="M3.5 8 12 3.5 20.5 8v8L12 20.5 3.5 16z"/><path d="M3.5 8 12 12.5 20.5 8M12 12.5v8"/>',
  updates: '<path d="M19.5 12a7.5 7.5 0 0 1-13 5.1M4.5 12a7.5 7.5 0 0 1 13-5.1"/><path d="M17.8 3.6v3.5h-3.5M6.2 20.4v-3.5h3.5"/>',
};
function cardIcon(name) {
  if (name === 'floodnet') return '<img src="floodnet.svg" alt="">';
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (CARD_ICONS[name] || '') + '</svg>';
}

// Lights a card, or a part of one, for a moment: the glow is a fresh element
// each time, so a second rise restarts it, and nothing runs once it fades.
function flare(el, cls, html) {
  if (!el) return;
  const old = el.querySelector(':scope > .' + cls);
  if (old) old.remove();
  const f = document.createElement('span');
  f.className = cls; f.setAttribute('aria-hidden', 'true');
  if (html) f.textContent = html;
  f.addEventListener('animationend', () => f.remove(), { once: true });
  el.appendChild(f);
}

// Number cards kept in place: built once, then only the words that change are
// written, so a glow is not cut short by the next refresh. Each card:
// { k, v (HTML), sub (HTML), cls, tip, icon, n (a count: it glows when it rises),
//   pulse (any change in it pulses the icon) }.
function numberCards(box, cards) {
  if (!box) return;
  // Glow only for a rise seen while watching: not after the browser tab was
  // hidden, nor when coming back to the overview after a while away.
  const fresh = !document.hidden && box.offsetParent !== null && Date.now() - (Number(box.dataset.at) || 0) < 20000;
  box.dataset.at = Date.now();
  const keyOf = (c) => c.k;
  if (box.dataset.keys !== cards.map(keyOf).join('|')) {
    box.innerHTML = cards.map(c => '<div class="stat" data-k="' + esc(c.k) + '"><span class="si"></span><div class="v"></div><div class="k"></div><div class="sub"></div></div>').join('');
    box.dataset.keys = cards.map(keyOf).join('|');
  }
  cards.forEach((c, i) => {
    const el = box.children[i];
    const cls = 'stat' + (c.cls ? ' ' + c.cls : '') + (c.icon ? ' has-icon' : '');
    if (el.className !== cls) el.className = cls;
    if ((c.tip || '') !== (el.getAttribute('title') || '')) { if (c.tip) el.setAttribute('title', c.tip); else el.removeAttribute('title'); }
    setHtml(el.querySelector('.si'), c.icon ? cardIcon(c.icon) : '');
    setHtml(el.querySelector('.v'), c.v);
    setHtml(el.querySelector('.k'), esc(c.k));
    const sub = el.querySelector('.sub');
    setHtml(sub, c.sub || ''); sub.hidden = !c.sub;
    if (typeof c.n === 'number' && Number.isFinite(c.n)) {
      const was = el.dataset.n != null ? Number(el.dataset.n) : null;
      if (fresh && was != null && c.n > was) {
        flare(el, 'sglow');
        flare(el, 'splus', '+' + (c.n - was).toLocaleString('en-AU'));
      }
      el.dataset.n = c.n;
    }
    if (c.pulse != null) {
      const was = el.dataset.p;
      if (fresh && was != null && was !== String(c.pulse)) flare(el.querySelector('.si'), 'spulse');
      el.dataset.p = String(c.pulse);
    }
  });
}

function renderGlance() {
  const box = $('#glance'), s = S.status;
  if (!box || !s) return;
  loadUpd(); checkNewest();
  const m = s.meganet, tr = s.tokenRequest || {};
  const [word, cls] = tr.state === 'pending' ? ['Waiting', 'warn'] : !m.tokenSet ? ['No token', 'warn'] : m.tokenRefused ? ['Refused', 'bad']
    : !m.enabled ? ['Off', 'warn'] : m.lastError ? ['Retrying', 'warn'] : ['Sending', 'ok'];
  const waiting = (m.queued || 0) + (m.waitingForClock || 0);
  const u = S.upd, l = u && u.last, failed = l && (l.state === 'failed' || l.state === 'rolled-back');
  const nw = S.newest;
  // The release this Pi runs and the day it came out (GitHub's date for it,
  // lib/release.js), shown to a viewer who has not logged in too; under it
  // how updates arrive and how the last one went.
  const rel = s.release && s.release.at ? new Date(s.release.at) : null;
  const relDay = rel ? rel.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  const how = u && u.available ? (u.auto ? 'nightly' : 'by hand') : '';
  const lastUp = failed ? '<span class="bad-t">last one failed ' + esc(ago(Date.now() - l.at * 1000)) + '</span>'
    : l ? esc((UPDATE_STATES[l.state] || l.state).toLowerCase() + ' ' + ago(Date.now() - l.at * 1000)) : '';
  // Waiting to send: amber from 50 readings kept here (about two minutes of a
  // busy network), red from 500 (Flood-Net out of reach for a while).
  const wcls = waiting >= 500 ? 'bad' : waiting >= 50 ? 'warn' : '';
  numberCards(box, [
    { k: 'Flood-Net', v: esc(word), sub: m.label ? esc('as “' + m.label + '”') : '', cls, tip: m.lastError || '', icon: 'send', pulse: m.lastOkAt || 0 },
    { k: 'Waiting to send', v: esc(waiting), sub: waiting ? 'kept here until Flood-Net takes them' : 'nothing waiting', cls: wcls, icon: 'wait',
      tip: 'Readings kept on this Pi that have not reached Flood-Net yet. Amber from 50, red from 500.' },
    { k: 'Last post', v: m.lastOkAt ? esc(ago(Date.now() - m.lastOkAt).replace(' ago', '')) : '—', sub: m.lastOkAt ? 'ago' : 'none yet',
      cls: m.lastOkAt && Date.now() - m.lastOkAt > 30 * MIN && m.enabled ? 'warn' : '', icon: 'clock' },
    { k: 'This Pi runs', v: esc(s.version || '—'), sub: 'RPi ALERT', icon: 'chip' },
    { k: 'Newest release', v: nw ? esc(nw.version) : '—', sub: nw ? (nw.newer ? '<span class="warn-t">an update is waiting</span>' : 'this Pi is up to date') : 'checked when you are logged in',
      cls: nw && nw.newer ? 'warn' : '', icon: 'release' },
    { k: 'Updates', v: esc(s.version || '—'),
      sub: (relDay ? 'released <span class="nw">' + esc(relDay) + '</span>' : 'release date not known yet')
        + (how || lastUp ? '<br>' + [how, lastUp && '<span class="nw">' + lastUp + '</span>'].filter(Boolean).join(' · ') : ''),
      cls: failed ? 'bad' : '', icon: 'updates',
      tip: (failed ? l.message + '\n' : '') + 'The firmware release this Pi runs' + (rel ? ', released ' + rel.toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' }) + ' (the release\'s own date, not the day it was installed here)' : '')
        + (how ? '. Updates install ' + (u.auto ? 'by themselves overnight' : 'when somebody asks for them') + '.' : '.') },
  ]);
}

// ── how many bursts each channel reads ──────────────────────────────────────

// A burst's outcome in one word: read, repeat, shadow, nothing; null while it is still being decoded.
function burstFate(b) {
  if (b.kind !== 'sdr') return b.frames > 0 || burstWho(b).length ? 'read' : 'nothing';
  const o = b.read;
  if (!o) return Date.now() - b.t > 15000 ? 'nothing' : null;
  if (o.readings || burstWho(b).length) return 'read';
  if (o.copies || o.decoded) return 'repeat';
  if (o.shadows) return 'shadow';
  return 'nothing';
}
const FATE = [['read', 'read', '--ok'], ['repeat', 'a repeat', '--alert2'], ['shadow', 'a shadow', '--warn'], ['nothing', 'nothing read', '--bad']];

function renderReadRate() {
  const box = $('#read-rate');
  if (!box) return;
  const t0 = Date.now() - 30 * MIN;
  const rows = receivers().filter(d => d.kind !== 'gps').map(d => {
    const n = { read: 0, repeat: 0, shadow: 0, nothing: 0 };
    for (const b of S.bursts) { if (b.t < t0) break; if (!burstOf(b, d)) continue; const f = burstFate(b); if (f) n[f]++; }
    const total = n.read + n.repeat + n.shadow + n.nothing;
    return { d, n, total };
  }).filter(o => o.total);
  setHtml(box, rows.length ? rows.map(o => {
    const pct = (k) => o.n[k] / o.total * 100;
    const ok = Math.round((o.n.read + o.n.repeat) / o.total * 100);
    return '<div class="rate"><div class="rate-h"><span>' + esc(o.d.name) + (o.d.freqHz ? ' <span class="dim">' + esc(Channels.mhz(o.d.freqHz)) + ' MHz</span>' : '')
      + '</span><span class="' + (ok >= 80 ? 'ok-t' : ok >= 50 ? '' : 'warn-t') + '">' + ok + '% read</span></div>'
      + '<div class="rate-bar" title="' + esc(FATE.map(([k, w]) => o.n[k] + ' ' + w).join(', ') + ' — of ' + o.total + ' bursts in the last 30 min') + '">'
      + FATE.map(([k, , c]) => o.n[k] ? '<i style="width:' + pct(k).toFixed(1) + '%;background:var(' + c + ')"></i>' : '').join('') + '</div></div>';
  }).join('') + '<div class="legend small">' + FATE.map(([, w, c]) => '<span class="lg" style="--c: var(' + c + ')"><i></i>' + esc(w) + '</span>').join('') + '</div>'
    + '<p class="dim small">Every burst in the last 30 min. A repeat is a reading heard a moment before, sent again by a repeater: decoded, nothing new. Nothing read: too weak, two at once, or a format this receiver is not set to.</p>'
    : '<p class="dim small">No bursts in the last 30 min.</p>');
}

// ── each receiver's noise floor across the day ──────────────────────────────

const median = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };

function renderNoise() {
  const box = $('#noise');
  if (!box) return;
  const t1 = Date.now(), t0 = t1 - 24 * HOUR_MS;
  const list = [...S.hist.rx.entries()].map(([key, h]) => ({ key, h, pts: h.rows.filter(p => p[0] >= t0 && p[3] != null).map(p => [p[0] + MIN / 2, p[3]]) }))
    .filter(o => o.pts.length >= 2);
  keyedRows(box, list, {
    key: o => o.key, cls: 'noise-row', make: '<div class="chart-label"></div><canvas class="chart small-chart"></canvas>',
    empty: '<p class="dim small none">The noise floor shows here after a few minutes of listening.</p>',
    update: (el, o) => {
      const vals = o.pts.map(p => p[1]), base = median(vals), recent = median(o.pts.filter(p => p[0] >= t1 - 30 * MIN).map(p => p[1]));
      const unit = o.h.unit || '';
      let note = '';
      if (base != null && recent != null && recent - base >= 6) {
        // Since when: back from now while it stays well over the day's middle.
        let since = o.pts[o.pts.length - 1][0];
        for (let i = o.pts.length - 1; i >= 0 && o.pts[i][1] > base + 3; i--) since = o.pts[i][0];
        note = ' <span class="warn-t" title="A raised noise floor hides weak stations: something nearby may be making noise (a power supply, a new device), or the aerial has a fault">up ' + Math.round(recent - base) + ' dB since ' + esc(Charts.hhmm(since)) + '</span>';
      }
      setHtml($('.chart-label', el), esc(o.h.name) + ' <span class="dim small">' + esc(unit) + ' · now ' + esc(Math.round(vals[vals.length - 1])) + ', usually ' + esc(Math.round(base)) + '</span>' + note);
      Charts.draw($('canvas', el), { t0, t1, gutter: 34, lines: [{ pts: o.pts, color: '--accent' }], refs: base != null ? [{ v: base, color: '--dim' }] : [],
        y: { minSpan: 8, fmt: v => String(Math.round(v)) },
        tip: (t) => { let b = null; for (const p of o.pts) if (!b || Math.abs(p[0] - t) < Math.abs(b[0] - t)) b = p; return b && Math.abs(b[0] - t) < 5 * MIN ? Charts.hhmm(b[0]) + ' · ' + b[1] + ' ' + unit : null; } });
    },
  });
}

// ── all of it, as the Overview draws ────────────────────────────────────────

function renderOverviewExtras() {
  if (S.tab !== 'dash') return;
  renderWfNow(); renderReadRate(); renderNoise(); loadHeard();
}
