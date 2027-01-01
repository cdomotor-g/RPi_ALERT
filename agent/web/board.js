'use strict';
// The Overview's newer pictures (0.25.0), on top of app.js (its S, $, esc,
// ago, setHtml, keyedRows, Charts and the rest):
//   - the stations named on the waterfall, where each burst landed;
//   - the station board: who is heard, how often, their signal, how they came;
//   - stations expected nearby but not heard;
//   - the grid of numbers at the top of every page (what each cell says: web/grid.js);
//   - the stations heard, by the hour (web/hours.js);
//   - how many bursts each channel reads;
//   - each receiver's noise floor across the day.

const HOUR_MS = 60 * MIN;

// ── the waterfall's names ───────────────────────────────────────────────────

const WF_LABEL_MODES = { names: 'Names', aids: 'Addresses', off: 'Off' };
try { const m = localStorage.getItem('rpi-alert.wf-labels'); if (WF_LABEL_MODES[m]) S.wfLabels = m; } catch (_) {}
if (!S.wfLabels) S.wfLabels = 'names';

// An ALERT2 transmitter's or a repeater's name, without the letters its record ends in.
function shortVia(n) { return String(n == null ? '' : n).replace(/\s*\(Rptr\)$/i, '').replace(/ AL$/, '').trim(); }

// The station a reading is of; with none on record its address, and the ALERT2
// transmitter it came through (short, so the name still fits the burst list).
function nameOrVia(w) { return w.name || (w.a2Name ? w.aid + ' via ' + shortVia(w.a2Name) : 'address ' + w.aid); }

// Who a burst was: its readings (each names its burst), and what the agent
// said when it told the burst's outcome. → [{ aid, name, shared }]
function burstWho(b) {
  const out = new Map();
  for (const r of S.readings) {
    if (r.burstT !== b.t || (b.key && r.receiverKey && r.receiverKey !== b.key)) continue;
    out.set(String(r.alert_id), { aid: String(r.alert_id), name: r.station ? r.station.name : null, shared: r.shared || 0, value: r.eng != null ? r.eng : r.value_raw,
      logo: r.station && r.station.logo || null, owner: r.station && r.station.owner || null, kind: r.kind || null, protocol: r.protocol || null, a2Name: r.a2Name || null,
      listed: !!(r.station && r.station.id != null), plant: !!(r.station && r.station.plant), again: !!r.again });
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
  if (!who.length) return b.read && (b.read.copies || b.read.a2repeats) ? '↻ a repeat' : null;
  const one = (w) => mode === 'aids' ? w.aid : nameOrVia(w) + (w.shared > 1 ? ' ?' : '');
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
function wfHoverLines(row, hz, marks) {
  const out = [];
  for (const m of marks || wfMarksInView()) {
    if (Math.abs(m.row - row) > (marks ? 1.6 : 3) || Math.abs(m.hz - hz) > 8000) continue;
    const who = burstWho(m.b);
    out.push('Burst ' + hhmmss(m.b.t) + ': ' + (who.length ? who.map(w => (w.name || 'address') + ' (' + w.aid + ')' + (w.shared > 1 ? ' — or another station with this address' : '')).join(', ')
      : m.b.read && (m.b.read.copies || m.b.read.a2repeats) ? 'a repeat of a reading already heard' : m.b.read ? 'nothing read' : 'still being decoded')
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
  renderBoard(); renderExpected(); renderPaths(); renderHours();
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
  $('#board-note').textContent = list.length ? '— ' + day + ' heard in the last 24 h' + (quiet ? ', ' + quiet + ' gone quiet' : '') : '';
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
    + (!silent.length && !never.length ? '<p class="dim small">' + (h.near ? 'Nothing missing: every station heard this week was heard in the last 24 h, and every repeater near enough sending on these frequencies has been heard.'
      : 'Every station heard this week was heard in the last 24 h. Give this Pi its location (This Pi → Location) and the repeaters near it are checked too.') + '</p>' : '')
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
    const label = p.how === 'direct' ? '→ this Pi' : p.how === 'unknown' ? 'not known (a frequency not in Flood-Net\'s list)'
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

// ── the grid of numbers ─────────────────────────────────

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
  renderGrid();
}
S.upd = null;
let updAt = 0;
async function loadUpd() {
  // Updates are behind the login: a viewer who has not logged in is not asked for it every minute.
  if (!S.status || !(S.status.auth && S.status.auth.authed) || Date.now() - updAt < 60000) return;
  updAt = Date.now();
  try { S.upd = await api('/api/system/update'); } catch (_) {}
  renderGrid();
}

// Each icon is a small line drawing in the card's own colour; Flood-Net's is its mark.
const CARD_ICONS = {
  heard: '<path d="M12 21V11"/><circle cx="12" cy="9" r="1.6"/><path d="M8.2 5.6a5.4 5.4 0 0 0 0 6.8M15.8 5.6a5.4 5.4 0 0 1 0 6.8M5.6 3.4a9 9 0 0 0 0 11.2M18.4 3.4a9 9 0 0 1 0 11.2"/>',
  alert: '<path d="M2 15h3V8h3v7h3V8h3v7h3V8h3v7h2"/>',
  alert2: '<rect x="3" y="5" width="18" height="5" rx="1.2"/><rect x="3" y="14" width="18" height="5" rx="1.2"/><path d="M6.5 7.5h3M6.5 16.5h3M13 7.5h4.5M13 16.5h4.5"/>',
  decoded: '<path d="M2.5 11h3l2-5.5 3.2 11 2.3-5.5h3"/><path d="M14.5 17.2l2.4 2.4 4.6-5"/>',
  wait: '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.2 2"/>',
  chip: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.5"/><rect x="9.5" y="9.5" width="5" height="5" rx=".6"/><path d="M9.5 3v3.5M14.5 3v3.5M9.5 17.5V21M14.5 17.5V21M3 9.5h3.5M3 14.5h3.5M17.5 9.5H21M17.5 14.5H21"/>',
  release: '<path d="M3.5 8 12 3.5 20.5 8v8L12 20.5 3.5 16z"/><path d="M3.5 8 12 12.5 20.5 8M12 12.5v8"/>',
  temp: '<path d="M14 13.6V5.5a2.5 2.5 0 0 0-5 0v8.1a4.5 4.5 0 1 0 5 0z"/><path d="M11.5 8.5v7.5"/><circle cx="11.5" cy="17.2" r="1.4" fill="currentColor"/><path d="M17.5 5.5h3M17.5 9h2M17.5 12.5h3"/>',
  power: '<path d="M13 2.8 5.5 13.5H11l-1 7.7 7.5-10.7H12z"/>',
  pin: '<path d="M12 21c4.6-5 6.8-8.6 6.8-11.4a6.8 6.8 0 0 0-13.6 0C5.2 12.4 7.4 16 12 21z"/><circle cx="12" cy="9.6" r="2.4"/>',
  list: '<path d="M4 5.5h16M4 10.5h7M4 15.5h7"/><path d="M17 9.5v9M13.5 15l3.5 3.5 3.5-3.5"/>',
  also: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 21h4M12 5V3"/>',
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

// The cells kept in place: built once, then only the words that change are
// written, so a glow is not cut short by the next refresh. A cell is what
// TopGrid.cells() gives.
function gridCells(box, cells, of) {
  // Glow only for a change seen while watching: not after the browser tab was
  // hidden, nor when it comes back after a while away.
  const now = Date.now(), fresh = !document.hidden && now - (Number(box.dataset.at) || 0) < 20000 && (box.dataset.of || '') === (of || '');
  box.dataset.at = now;
  // of: the stretch the counts cover. Counts of another stretch are not news.
  box.dataset.of = of || '';
  if (box.children.length !== cells.length) {
    box.innerHTML = cells.map(c => '<div class="stat" data-k="' + esc(c.k) + '"><div class="k"></div><span class="si"></span><div class="v"></div><div class="sub"></div></div>').join('');
  }
  cells.forEach((c, i) => {
    const el = box.children[i], si = $('.si', el);
    const cls = 'stat' + (c.st ? ' ' + c.st : '') + (c.cls ? ' ' + c.cls : '') + (c.long ? ' long' : '') + (c.j ? ' jn jn' + c.j : '');
    if (el.className !== cls) el.className = cls;
    if ((c.tip || '') !== (el.getAttribute('title') || '')) el.setAttribute('title', c.tip || '');
    setHtml(si, cardIcon(c.icon));
    setHtml($('.k', el), esc(c.k));
    setHtml($('.v', el), esc(c.v) + (c.side ? ' <small>' + esc(c.side) + '</small>' : ''));
    setHtml($('.sub', el), (c.now ? '<b class="now">' + esc(c.now) + '</b> · ' : '') + String(c.sub || '').split(' · ').map(t => '<span>' + esc(t) + '</span>').join(' · '));
    // was(name, v): what this cell held the last time, if that is news now.
    const was = (name, v) => { const o = el.dataset[name]; el.dataset[name] = String(v); return fresh && o != null && o !== String(v) ? o : null; };
    if (c.n != null) {
      const o = was('n', c.n);
      if (o != null && c.n > Number(o) && !(c.own && typeof cardOwed === 'function' && cardOwed(el, c.n - Number(o)))) { if (!c.j) flare(el, 'sglow'); flare(el, 'splus', '+' + (c.n - Number(o)).toLocaleString('en-AU')); }
    }
    if (c.turn != null) {
      const o = was('t', c.turn), svg = si.firstElementChild;
      if (o != null && c.turn < Number(o) && svg) { svg.classList.remove('sturn'); void svg.getBoundingClientRect(); svg.classList.add('sturn'); }
    }
    // A cell that rarely changes rings once a minute as well, one after the
    // other across the grid: it is being kept up to date.
    if (c.pulse != null && was('p', c.pulse === 'minute' ? c.v + '|' + Math.floor((now / 1000 - i * 3) / 60) : c.pulse) != null) flare(si, 'spulse');
  });
}

function renderGrid() {
  const box = $('#strip'), s = S.status;
  if (!box || !s) return;
  loadUpd(); checkNewest();
  const win = typeof kindsNow === 'function' ? kindsNow() : null;
  gridCells(box, TopGrid.cells(s, { win, upd: S.upd, newest: S.newest, authed: !!(s.auth && s.auth.authed), receivers: receivers().filter(d => d.kind !== 'gps'),
    burstT: S.bursts.length ? S.bursts[0].t : 0, now: Date.now(), ago, states: UPDATE_STATES,
    day: (t) => new Date(t).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }),
    at: (t) => { const d = new Date(t), h = d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? h : d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) + ', ' + h; } }), win ? win.text : '');
  waitingDots();
}

// ── the stations heard, by the hour ─────────────────────────────────────────

// Every station has a row; the canvas is only as big as the box, and draws the
// rows scrolled to. Drawn again when the list is fetched (every 20 s), when
// the box changes size and when it is scrolled, not every refresh.
const HRS = { rowH: KIOSK ? 18 : 16, head: 18, order: null, from: null, at: null, logos: false, raf: 0 };
const LOGO_TILE = '#f4f6f8';
const HRS_ALPHA = [0, 0.22, 0.4, 0.6, 0.8, 1];

// The owner's logo stands before the name, in a slot every row keeps so that
// the names line up; no slot when no station here has one. The names keep the
// room they had: the slot comes out of the squares, about a pixel each.
function hoursLayout(box) {
  const W = box.clientWidth, side = W < 420 ? 40 : 74, logo = !HRS.logos ? 0 : W < 420 ? 22 : 26;
  const name = Math.min(210, Math.max(104, W * 0.27)) + logo;
  return { W, H: box.clientHeight, name, side, logo, cw: (W - name - side) / 24 };
}

// The logo files as pictures a canvas can draw (the same files as ownerLogo in
// web/app.js), each fetched once. One that is not here yet is drawn when it
// comes; one that never comes leaves its slot empty, and is asked for again
// a minute later.
const LOGO_IMG = new Map();
function logoImage(st) {
  const f = logoFile(st);
  if (!f) return null;
  let e = LOGO_IMG.get(f);
  if (!e || (e.failed && Date.now() - e.failed > 60000)) {
    e = { img: new Image(), ok: false, failed: 0 };
    LOGO_IMG.set(f, e);
    e.img.onload = () => { e.ok = e.img.naturalWidth > 0; if (e.ok && !HRS.raf) HRS.raf = requestAnimationFrame(() => { HRS.raf = 0; drawHours(); }); };
    e.img.onerror = () => { e.failed = Date.now(); };
    e.img.src = '/owners/' + f + '.webp';
  }
  return e.ok ? e.img : null;
}

// On the same light tile as everywhere else: most logos are drawn for a white page.
function drawLogo(g, img, w, h, cy) {
  const k = Math.min((w - 2) / img.naturalWidth, (h - 2) / img.naturalHeight), iw = img.naturalWidth * k, ih = img.naturalHeight * k;
  g.fillStyle = LOGO_TILE;
  g.beginPath();
  if (g.roundRect) g.roundRect(0, cy - h / 2, w, h, 3); else g.rect(0, cy - h / 2, w, h);
  g.fill();
  g.drawImage(img, (w - iw) / 2, cy - ih / 2, iw, ih);
}

// How fresh the names here are: Flood-Net's list, asked about once an hour whether it changed.
function namesAge() {
  const st = S.status && S.status.stations;
  if (!st || !st.count) return '';
  const n = st.count.toLocaleString('en-AU') + ' stations';
  const at = t => new Date(t).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  if (!st.live) return ' · <span title="' + n + ', from the website\'s copy, which can be a week or more behind. This Pi keeps trying Flood-Net\'s database for the latest list.">names from the website\'s copy</span>';
  const old = Date.now() - Date.parse(st.checkedAt || st.builtAt);
  return ' · <span' + (old > 2 * 864e5 ? ' class="warn-t"' : '') + ' title="' + n + ', from Flood-Net\'s database, where the list last changed ' + esc(at(st.live)) + '. This Pi asks about once an hour whether it has changed, and keeps this list while it cannot ask.">names checked ' + ago(old) + '</span>';
}

function renderHours() {
  const card = $('#hrs'), box = $('#hrs-box'), h = S.heard;
  if (!card || !h || S.tab !== 'dash') return;
  const some = (h.stations || []).some(s => StationHours.total(s) > 0);
  card.hidden = !some;
  if (!some) return;
  setHtml($('#hrs-names'), namesAge());
  HRS.logos = h.stations.some(s => logoFile(s) && StationHours.total(s) > 0);
  const L = hoursLayout(box), fit = Math.floor((L.H - HRS.head) / HRS.rowH), size = L.W + 'x' + L.H;
  if (HRS.from === h && HRS.size === size) return;
  HRS.from = h; HRS.size = size;
  const o = HRS.order = StationHours.order(h.stations, fit);
  setHtml($('#hrs-sub'), '— last 24 h' + (o.quietAll ? ' · <span class="warn-t" title="Stations heard in ' + StationHours.REGULAR_HOURS + ' or more of the day\'s hours, now silent for three of their usual gaps and two hours at least">' + o.quietAll + ' gone quiet</span>' : '') + (o.rows.length > fit ? ' · scroll for all ' + o.rows.length.toLocaleString('en-AU') : ''));
  setHtml($('#hrs-key'), 'readings an hour ' + StationHours.STEPS.map((n, i) => '<i style="--a:' + HRS_ALPHA[i + 1] * 100 + '%"></i>' + n + (i === StationHours.STEPS.length - 1 ? '+' : '')).join(' '));
  $('#hrs-len').style.height = Math.max(0, o.rows.length * HRS.rowH + HRS.head - L.H) + 'px';
  drawHours();
}

function drawHours() {
  const box = $('#hrs-box'), c = $('#hrs-c'), o = HRS.order;
  if (!o || !o.rows.length) return;
  const L = hoursLayout(box), dpr = window.devicePixelRatio || 1, css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
  const w = Math.round(L.W * dpr), ht = Math.round(L.H * dpr);
  if (c.width !== w || c.height !== ht) { c.width = w; c.height = ht; c.style.width = L.W + 'px'; c.style.height = L.H + 'px'; }
  const g = c.getContext('2d'), text = v('--text'), dim = v('--dim'), warn = v('--warn'), now = Date.now(), rh = HRS.rowH;
  const cols = HRS_ALPHA.map(a => Charts.alpha('--accent', a)), none = v('--line'), small = (KIOSK ? 12 : 11) + 'px ' + v('--font'), font = (KIOSK ? 13 : 12) + 'px ' + v('--font');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, L.W, L.H);
  g.textBaseline = 'middle';
  const first = Math.floor(box.scrollTop / rh), off = box.scrollTop - first * rh;
  g.save(); g.beginPath(); g.rect(0, HRS.head, L.W, L.H - HRS.head); g.clip();
  for (let i = first; i < o.rows.length; i++) {
    const s = o.rows[i], y = HRS.head + (i - first) * rh - off;
    if (y > L.H) break;
    const cy = y + rh / 2, quiet = !!s.quiet, room = L.name - L.logo - 8, img = logoImage(s);
    if (img) drawLogo(g, img, L.logo - 4, rh - 2, cy);
    g.font = font; g.textAlign = 'left'; g.fillStyle = quiet ? warn : text;
    let nm = s.name || 'address ' + s.aids[0];
    if (g.measureText(nm).width > room) { while (nm.length > 3 && g.measureText(nm + '…').width > room) nm = nm.slice(0, -1); nm = nm.trimEnd() + '…'; }
    g.fillText(nm, L.logo, cy);
    s.spark.forEach((hr, j) => {
      const l = StationHours.level(hr[1]);
      g.fillStyle = l ? cols[l] : none;
      const x = L.name + j * L.cw, sw = Math.max(1, L.cw - 2), sh = rh - 3;
      if (l) g.fillRect(x, y + 1.5, sw, sh); else g.fillRect(x + sw / 2 - 1.5, cy - 1.5, 3, 3);
    });
    g.font = small; g.textAlign = 'right'; g.fillStyle = quiet ? warn : dim;
    const gone = ago(now - s.last).replace(' ago', '');
    g.fillText(quiet ? (L.side > 60 ? 'quiet ' + gone : gone) : StationHours.total(s).toLocaleString('en-AU'), L.W - 2, cy);
    // Between the quiet ones and the rest.
    if (i === o.quiet && o.quiet) { g.fillStyle = dim; g.fillRect(0, y - 0.5, L.W, 1); }
  }
  g.restore();
  // The hours, along the top; the last is the one under way.
  const spark = o.rows[0].spark, every = L.cw * 3 < 44 ? 6 : 3, hour = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric' });
  g.font = small; g.fillStyle = dim; g.textAlign = 'center';
  spark.forEach((hr, j) => { if (j % every === every - 1 && j < 23) g.fillText(hour(hr[0]), L.name + (j + 0.5) * L.cw, HRS.head / 2 - 1); });
  g.fillText('now', L.name + 23.5 * L.cw, HRS.head / 2 - 1);
  g.textAlign = 'left'; g.fillText(!o.quiet ? 'busiest first' : L.name - L.logo < 150 ? 'quiet first' : 'gone quiet, then busiest', 0, HRS.head / 2 - 1);
  if (L.side > 60) { g.textAlign = 'right'; g.fillText('readings', L.W - 2, HRS.head / 2 - 1); }
}

(function () {
  const box = $('#hrs-box');
  box.addEventListener('scroll', () => { Charts.hideTip(); if (!HRS.raf) HRS.raf = requestAnimationFrame(() => { HRS.raf = 0; drawHours(); }); }, { passive: true });
  box.addEventListener('pointermove', (e) => {
    const o = HRS.order, r = box.getBoundingClientRect(), y = e.clientY - r.top - HRS.head, L = hoursLayout(box);
    const s = o && y >= 0 ? o.rows[Math.floor((y + box.scrollTop) / HRS.rowH)] : null;
    if (!s) { Charts.hideTip(); return; }
    const j = Math.floor((e.clientX - r.left - L.name) / L.cw), hr = j >= 0 && s.spark[j];
    Charts.showTip(e.clientX, e.clientY, (s.name || 'Unknown station') + ' (' + s.aids.join(', ') + ')' + (s.owner ? ', ' + s.owner : '') + ' · '
      + (hr ? Charts.hhmm(hr[0]) + ' to ' + Charts.hhmm(hr[0] + HOUR_MS) + ' · ' + (hr[1] || 'no') + ' reading' + (hr[1] === 1 ? '' : 's') + (hr[2] != null ? ' · signal ' + Math.round(hr[2]) + ' dB' : '')
        : StationHours.total(s).toLocaleString('en-AU') + ' readings in the day')
      + ' · last heard ' + ago(Date.now() - s.last) + (s.quiet && s.gapMs ? ', usually every ' + spanText(s.gapMs) : ''));
  });
  box.addEventListener('pointerleave', () => Charts.hideTip());
})();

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
const FATE = [['read', 'read', '--ok'], ['repeat', 'read, nothing new', '--dim'], ['shadow', 'a shadow', '--warn'], ['nothing', 'nothing read', '--bad']];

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
    + '<p class="dim small">Every burst in the last 30 min. Read, nothing new: a reading heard a moment before, sent again, or an ALERT2 packet with no reading in it. Nothing read: too weak, two at once, or a format this receiver is not set to.</p>'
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
  renderWfNow(); renderReadRate(); renderNoise(); loadHeard(); renderHours();
}
