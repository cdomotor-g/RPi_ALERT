'use strict';
// Small time charts on a canvas, for the dashboard: no library, no CDN — the
// Pi's own screen has no internet. One call draws one chart:
//
//   Charts.draw(canvas, {
//     t0, t1,                                   the time across (ms)
//     y: { min, max, unit, fmt, ticks },        the scale (min/max from the data if not given)
//     bars:  [{ t, w, v, color }],              from zero, w ms wide
//     stems: [{ t, f, color }],                 0–1 of the height, from the bottom
//     dots:  [{ t, f, color }],                 0–1 of the height
//     lines: [{ pts: [[t, v]], color, fill, gapMs }],
//     refs:  [{ v, color, label }],             dashed level lines
//     xAxis, yAxis: true/false,                 labels (both on by default)
//     gutter: px,                               at least this much for the y labels, so charts stacked line up
//     tip(t): text for the pointer over time t  (or null)
//   })

const Charts = (() => {
  let css = null, cssAt = 0;
  const col = (name) => {
    if (!css || Date.now() - cssAt > 1000) { css = getComputedStyle(document.documentElement); cssAt = Date.now(); }
    return css.getPropertyValue(name).trim() || name;
  };
  const color = (c) => (c && c.startsWith('--') ? col(c) : c);
  // A color at an opacity: hex from the stylesheet, or anything canvas takes.
  function alpha(c, a) {
    c = color(c);
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
    if (!m) return c;
    let h = m[1];
    if (h.length === 3) h = h.split('').map(x => x + x).join('');
    return 'rgba(' + parseInt(h.slice(0, 2), 16) + ',' + parseInt(h.slice(2, 4), 16) + ',' + parseInt(h.slice(4, 6), 16) + ',' + a + ')';
  }

  const MIN = 60 * 1000;
  const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720].map(m => m * MIN);
  function hhmm(t) { return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

  // A step for about one label per 70 px, on round local times.
  function timeTicks(t0, t1, w) {
    const want = Math.max(2, Math.floor(w / 70));
    const step = STEPS.find(s => (t1 - t0) / s <= want) || STEPS[STEPS.length - 1];
    const off = new Date(t0).getTimezoneOffset() * MIN;
    const out = [];
    for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) out.push(t);
    return out;
  }

  function niceStep(span, n) {
    const raw = span / Math.max(1, n), p = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }

  const state = new WeakMap();

  function draw(c, o) {
    if (!c || !c.isConnected) return;
    const dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const font = (H < 70 ? 9.5 : 10.5) + 'px ' + col('--font');
    g.font = font;

    // The scale: what is drawn against it, unless it is given.
    const y = Object.assign({}, o.y || {});
    const vals = [];
    for (const b of o.bars || []) vals.push(b.v);
    for (const l of o.lines || []) for (const p of l.pts) if (p[1] != null) vals.push(p[1]);
    for (const r of o.refs || []) if (r.always) vals.push(r.v);
    if (y.min == null) y.min = vals.length ? Math.min(...vals) : 0;
    if (y.max == null) y.max = vals.length ? Math.max(...vals) : 1;
    if (y.floor != null) y.min = Math.min(y.min, y.floor);
    if (y.minSpan && y.max - y.min < y.minSpan) { const mid = (y.max + y.min) / 2; y.min = mid - y.minSpan / 2; y.max = mid + y.minSpan / 2; if (y.floor != null && y.min < y.floor) { y.max += y.floor - y.min; y.min = y.floor; } }
    if (y.max <= y.min) y.max = y.min + 1;
    const xAxis = o.xAxis !== false, yAxis = o.yAxis !== false && (o.bars || o.lines || []).length > 0 && !o.noY;
    const fmt = y.fmt || (v => String(Math.round(v * 10) / 10));
    let ticksY = [];
    if (yAxis) {
      const st = niceStep(y.max - y.min, H < 90 ? 2 : 3);
      if (y.pad !== false) { y.min = Math.floor(y.min / st) * st; y.max = Math.ceil(y.max / st) * st; }
      for (let v = Math.ceil(y.min / st) * st; v <= y.max + 1e-9; v += st) ticksY.push(Math.round(v * 1e6) / 1e6);
    }
    const left = Math.max(o.gutter || 0, yAxis ? Math.max(...ticksY.map(v => g.measureText(fmt(v)).width), 8) + 6 : 0);
    const bottom = xAxis ? 14 : 0, top = 3;
    const pw = W - left, ph = H - bottom - top;
    const X = (t) => left + (t - o.t0) / (o.t1 - o.t0) * pw;
    const Y = (v) => top + ph - (v - y.min) / (y.max - y.min) * ph;
    state.set(c, { o, X, left, pw });

    // Grid and labels.
    g.strokeStyle = col('--line'); g.lineWidth = 1; g.fillStyle = col('--dim');
    g.textBaseline = 'middle'; g.textAlign = 'right';
    for (const v of ticksY) {
      const yy = Math.round(Y(v)) + 0.5;
      g.globalAlpha = 0.6; g.beginPath(); g.moveTo(left, yy); g.lineTo(W, yy); g.stroke(); g.globalAlpha = 1;
      g.fillText(fmt(v), left - 4, Math.min(H - bottom - 5, Math.max(6, yy)));
    }
    g.beginPath(); g.moveTo(left, top + ph + 0.5); g.lineTo(W, top + ph + 0.5); g.stroke();
    if (xAxis) {
      g.textBaseline = 'alphabetic'; g.textAlign = 'center';
      for (const t of timeTicks(o.t0, o.t1, pw)) {
        const x = Math.round(X(t)) + 0.5;
        g.globalAlpha = 0.35; g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + ph); g.stroke(); g.globalAlpha = 1;
        const s = hhmm(t), tw = g.measureText(s).width;
        g.fillText(s, Math.min(W - tw / 2, Math.max(left + tw / 2, x)), H - 2);
      }
    }
    g.save();
    g.beginPath(); g.rect(left, 0, pw, top + ph); g.clip();

    for (const b of o.bars || []) {
      if (!b.v) continue;
      const x0 = X(b.t), x1 = X(b.t + b.w);
      const yy = Y(Math.min(y.max, b.v)), y0 = Y(Math.max(y.min, 0));
      g.fillStyle = color(b.color || '--accent');
      g.fillRect(x0 + 0.5, yy, Math.max(1, x1 - x0 - 1), Math.max(1, y0 - yy));
    }
    for (const s of o.stems || []) {
      const x = X(s.t);
      g.strokeStyle = color(s.color || '--accent'); g.lineWidth = s.width || 2;
      g.beginPath(); g.moveTo(x, top + ph); g.lineTo(x, top + ph - Math.max(0.06, Math.min(1, s.f)) * ph); g.stroke();
    }
    for (const r of o.refs || []) {
      if (r.v < y.min || r.v > y.max) continue;
      const yy = Math.round(Y(r.v)) + 0.5;
      g.strokeStyle = color(r.color || '--warn'); g.lineWidth = 1; g.setLineDash([4, 3]);
      g.beginPath(); g.moveTo(left, yy); g.lineTo(W, yy); g.stroke(); g.setLineDash([]);
      if (r.label) { g.fillStyle = color(r.color || '--warn'); g.textAlign = 'right'; g.textBaseline = 'bottom'; g.fillText(r.label, W - 3, yy - 1); }
    }
    for (const l of o.lines || []) {
      const gap = l.gapMs || 3 * MIN;
      const runs = [];
      let run = [];
      for (const p of l.pts) {
        if (p[1] == null) { if (run.length) runs.push(run); run = []; continue; }
        if (run.length && p[0] - run[run.length - 1][0] > gap) { runs.push(run); run = []; }
        run.push(p);
      }
      if (run.length) runs.push(run);
      const cc = color(l.color || '--accent');
      for (const r of runs) {
        if (l.fill) {
          g.fillStyle = alpha(cc, 0.16);
          g.beginPath(); g.moveTo(X(r[0][0]), top + ph);
          for (const p of r) g.lineTo(X(p[0]), Y(p[1]));
          g.lineTo(X(r[r.length - 1][0]), top + ph); g.closePath(); g.fill();
        }
        g.strokeStyle = cc; g.lineWidth = l.width || 1.6; g.lineJoin = 'round';
        g.beginPath();
        r.forEach((p, i) => (i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1]))));
        if (r.length === 1) g.lineTo(X(r[0][0]) + 1.5, Y(r[0][1]));
        g.stroke();
      }
    }
    for (const d of o.dots || []) {
      g.fillStyle = color(d.color || '--accent');
      g.beginPath(); g.arc(X(d.t), top + ph - d.f * ph, d.r || 2.5, 0, 7); g.fill();
    }
    g.restore();
    if (!c.dataset.tipWired) wireTip(c);
  }

  // The box beside the pointer, at client point (x, y): every chart's, and the
  // spectrum's and waterfall's (app.js).
  let tipEl = null;
  function showTip(x, y, text) {
    if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'chart-tip'; document.body.appendChild(tipEl); }
    tipEl.textContent = text;
    tipEl.hidden = false;
    const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
    let lx = x + 12, ly = y - th - 8;
    if (lx + tw > window.innerWidth - 4) lx = x - tw - 12;
    if (ly < 4) ly = y + 14;
    tipEl.style.left = lx + 'px'; tipEl.style.top = ly + 'px';
  }
  function hideTip() { if (tipEl) tipEl.hidden = true; }

  // The pointer over a chart: what is at that time, in a box beside it.
  function wireTip(c) {
    c.dataset.tipWired = '1';
    const move = (ev) => {
      const st = state.get(c);
      if (!st || !st.o.tip) return;
      const r = c.getBoundingClientRect();
      const x = ev.clientX - r.left;
      if (x < st.left) { hide(); return; }
      const t = st.o.t0 + (x - st.left) / st.pw * (st.o.t1 - st.o.t0);
      const text = st.o.tip(t);
      if (!text) { hide(); return; }
      showTip(ev.clientX, ev.clientY, text);
    };
    const hide = hideTip;
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerdown', move);
    c.addEventListener('pointerleave', hide);
  }

  // A waterfall: rows of dB, newest at the top, in a blue → yellow → red ramp
  // (NaN: nothing there — the canvas's own background shows); cursor
  // { x: 0–1 across, row } marks a frequency down it, and a row.
  const RAMP = [[0, [8, 16, 40]], [0.3, [20, 60, 150]], [0.55, [30, 170, 200]], [0.75, [240, 220, 70]], [1, [240, 70, 50]]];
  function ramp(f) {
    f = Math.max(0, Math.min(1, f));
    for (let i = 1; i < RAMP.length; i++) {
      if (f <= RAMP[i][0]) {
        const [a, ca] = RAMP[i - 1], [b, cb] = RAMP[i], k = (f - a) / (b - a);
        return [0, 1, 2].map(j => Math.round(ca[j] + (cb[j] - ca[j]) * k));
      }
    }
    return RAMP[RAMP.length - 1][1];
  }
  function waterfall(c, rows, lo, hi, cursor) {
    if (!c || !rows.length) return;
    const dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const n = rows[0].length, img = new ImageData(n, rows.length);
    rows.forEach((row, j) => {
      for (let i = 0; i < n; i++) {
        const v = row[i], k = (j * n + i) * 4;
        if (v !== v) continue;
        const [r, gg, b] = ramp((v - lo) / (hi - lo));
        img.data[k] = r; img.data[k + 1] = gg; img.data[k + 2] = b; img.data[k + 3] = 255;
      }
    });
    const off = document.createElement('canvas');
    off.width = n; off.height = rows.length;
    off.getContext('2d').putImageData(img, 0, 0);
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.imageSmoothingEnabled = true;
    g.clearRect(0, 0, c.width, c.height);
    const full = Math.max(1, c.dataset.rows || rows.length);
    g.drawImage(off, 0, 0, c.width, c.height * Math.min(1, rows.length / full));
    if (cursor) crosshair(g, c, cursor.x, cursor.row != null && cursor.row < rows.length ? (cursor.row + 0.5) / full : null, dpr);
  }

  // The close-up's (0.44): rows of { s, db }, newest first, over `seconds` from
  // the top, each on the screen's own pixels so its edges are sharp; only
  // across, between one bin and the next, is it eased. A signal is at least
  // FINE_PX high: most bursts are a third of a second, a thread at this scale.
  const FINE_PX = 4, FINE_DB = 10;
  const LUT = new Uint32Array(256);
  { const b = new Uint8ClampedArray(LUT.buffer); for (let i = 0; i < 256; i++) b.set([...ramp(i / 255), 255], i * 4); }
  let fineOff = null;
  function waterfallFine(c, rows, seconds, lo, hi, cursor) {
    const dpr = window.devicePixelRatio || 1, W = Math.round(c.clientWidth * dpr), H = Math.round(c.clientHeight * dpr);
    if (!W || !H) return;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, W, H);
    const n = rows.length ? rows[0].db.length : 0;
    if (n) {
      const img = new ImageData(n, H), px = new Uint32Array(img.data.buffer), k = 255 / (hi - lo);
      const min = Math.round(FINE_PX * dpr), from = new Int32Array(n).fill(-1);
      // The signal in column i from y0 up to y1, made taller about its middle.
      const tall = (i, y0, y1) => {
        const top = Math.max(0, y0 - ((min - y1 + y0) >> 1)), foot = Math.min(H, top + min);
        for (let y = top; y < y0; y++) px[y * n + i] = px[y0 * n + i];
        for (let y = y1; y < foot; y++) px[y * n + i] = px[(y1 - 1) * n + i];
      };
      const thin = [];
      let sec = 0, last = 0;
      for (const r of rows) {
        const y0 = Math.round(sec / seconds * H);
        if (y0 >= H) break;
        sec += r.s;
        const y1 = Math.min(H, Math.max(y0 + 1, Math.round(sec / seconds * H)));
        for (let i = 0, at = y0 * n; i < n; i++, at++) {
          const v = r.db[i];
          if (v === v) px[at] = LUT[Math.max(0, Math.min(255, Math.round((v - lo) * k)))];
          if (v >= FINE_DB) { if (from[i] < 0) from[i] = y0; } else if (from[i] >= 0) { if (y0 - from[i] < min) thin.push(i, from[i], y0); from[i] = -1; }
        }
        for (let y = y0 + 1; y < y1; y++) px.copyWithin(y * n, y0 * n, (y0 + 1) * n);
        last = y1;
      }
      for (let i = 0; i < n; i++) if (from[i] >= 0 && last - from[i] < min) thin.push(i, from[i], last);
      for (let j = 0; j < thin.length; j += 3) tall(thin[j], thin[j + 1], thin[j + 2]);
      if (!fineOff) fineOff = document.createElement('canvas');
      fineOff.width = n; fineOff.height = H;
      fineOff.getContext('2d').putImageData(img, 0, 0);
      g.imageSmoothingEnabled = true;
      g.drawImage(fineOff, 0, 0, W, H);
    }
    if (cursor) crosshair(g, c, cursor.x, cursor.sec == null || cursor.sec >= seconds ? null : cursor.sec / seconds, dpr);
  }

  // A frequency down a waterfall (x: 0–1 across), and a place on it (y: 0–1 down, or null).
  function crosshair(g, c, x, y, dpr) {
    if (!(x >= 0 && x <= 1)) return;
    const px = Math.round(x * c.width) + 0.5;
    g.strokeStyle = 'rgba(255,255,255,0.75)'; g.lineWidth = dpr; g.setLineDash([3 * dpr, 3 * dpr]);
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, c.height); g.stroke(); g.setLineDash([]);
    if (y != null) { g.beginPath(); g.arc(px, y * c.height, 4 * dpr, 0, 7); g.stroke(); }
  }

  return { draw, waterfall, waterfallFine, showTip, hideTip, alpha, hhmm, MIN };
})();
