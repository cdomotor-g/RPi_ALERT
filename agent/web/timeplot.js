'use strict';
// One tall chart of several lanes on one time axis, for the Overview's This Pi
// card (0.27): the Pi's health with an axis each side, and the packets that
// came in as stacked bars under it. Drag across it to zoom in on a stretch of
// time, double-click to go back; a brush under it shows where you are in the
// last day. No library, no CDN — the Pi's own screen has no internet.
//
//   TimePlot.draw(canvas, {
//     t0, t1,
//     lanes: [{
//       weight, title, now: [[text, colour, 'bar'|'line'|undefined]],   the last: what it is drawn as, shown before it
//       axes: [{ side: 'left'|'right', min, max, step, fmt, color,
//                title,                                  what its lines count, in the top corner they leave free
//                lines: [{ pts: [[t, v|null]], color, fill, width, edge }],   edge: a dark edge, over bars
//                refs: [{ v, color, label }] }],
//       stacks: { bin, rows: [[t, v1, v2, …]], colors: [...] },   bars from zero, summed per bin
//     }],
//   })
//   TimePlot.wire(canvas, { tip(t) → text|null, zoom(t0, t1), reset() })
//   TimePlot.brush(canvas, { t0, t1, sel: [a, b]|null, bars: [[t, v]], bin, pick(a, b), reset() })

const TimePlot = (() => {
  const MIN = 60 * 1000;
  let css = null, cssAt = 0;
  const col = (n) => {
    if (!css || Date.now() - cssAt > 1000) { css = getComputedStyle(document.documentElement); cssAt = Date.now(); }
    return css.getPropertyValue(n).trim() || n;
  };
  const C = (c) => (c && c.startsWith('--') ? col(c) : c);
  const fade = (c, a) => (typeof Charts !== 'undefined' ? Charts.alpha(c, a) : C(c));
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720].map(m => m * MIN);
  function niceStep(span, n) {
    const raw = span / Math.max(1, n), p = Math.pow(10, Math.floor(Math.log10(raw || 1))), f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  // Round local times, about one label per 90 px.
  function timeTicks(t0, t1, w) {
    const step = STEPS.find(s => (t1 - t0) / s <= Math.max(2, w / 90)) || STEPS[STEPS.length - 1];
    const off = new Date(t0).getTimezoneOffset() * MIN, out = [];
    for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) out.push(t);
    return out;
  }
  function fit(c) {
    const dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return null;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    return { g, W, H };
  }

  // Bars summed into bins: Map(binStart → [v1, v2, …]).
  function binned(s, t0, t1) {
    const bins = new Map();
    for (const r of s.rows) {
      if (r[0] < t0 - s.bin || r[0] > t1) continue;
      const b = Math.floor(r[0] / s.bin) * s.bin;
      const a = bins.get(b) || r.slice(1).map(() => 0);
      for (let i = 1; i < r.length; i++) a[i - 1] += r[i] || 0;
      bins.set(b, a);
    }
    return bins;
  }

  function axis(g, side, x, top, bot, min, max, step, fmt, color, W, L, R, grid) {
    g.font = '10.5px ' + col('--font'); g.textBaseline = 'middle'; g.textAlign = side === 'left' ? 'right' : 'left';
    for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + 1e-9; v += step) {
      const yy = Math.round(bot - (v - min) / (max - min) * (bot - top)) + 0.5;
      if (grid) { g.strokeStyle = col('--line'); g.globalAlpha = 0.7; g.beginPath(); g.moveTo(L, yy); g.lineTo(W - R, yy); g.stroke(); g.globalAlpha = 1; }
      g.fillStyle = color ? C(color) : col('--dim');
      g.fillText(fmt(Math.round(v * 100) / 100), side === 'left' ? x - 5 : x + 5, Math.max(top + 5, Math.min(bot - 5, yy)));
    }
  }

  // A lane's words, laid out: what it reads now, wrapped into as many lines
  // as the width needs. → { at: [[text, colour, x, line, mark]], lines }
  function words(g, lane, L, R, W) {
    g.font = '600 12px ' + col('--font');
    let x = L + g.measureText(lane.title).width + 10, line = 0;
    g.font = '11.5px ' + col('--font');
    const at = [];
    for (const [txt, cc, mark] of lane.now || []) {
      const mw = mark ? 13 : 0, w = mw + g.measureText(txt).width;
      if (x + w > W - R && x > L + 40) { x = L; line++; }
      at.push([txt, cc, x, line, mark]); x += w + 12;
    }
    return { at, lines: line + 1 };
  }

  const state = new WeakMap();

  function draw(c, o) {
    if (!c || !c.isConnected) return;
    const f = fit(c);
    if (!f) return;
    const { g, W, H } = f;
    const L = 44, R = o.lanes.some(l => l.axes.some(a => a.side === 'right')) ? 44 : 10, bottom = 18, gap = 12;
    const tot = o.lanes.reduce((s, l) => s + l.weight, 0), ph = H - bottom - gap * (o.lanes.length - 1);
    const X = (t) => L + (t - o.t0) / (o.t1 - o.t0) * (W - L - R);
    const ticks = timeTicks(o.t0, o.t1, W - L - R);
    const boxes = [];
    let y = 0;
    for (const lane of o.lanes) {
      const say = words(g, lane, L, R, W), head = 17 + 13 * (say.lines - 1);
      const h = ph * lane.weight / tot, top = y + head, bot = y + h;
      boxes.push({ lane, top, bot });
      g.fillStyle = col('--panel2'); g.fillRect(L, top, W - L - R, bot - top);
      g.strokeStyle = col('--line'); g.lineWidth = 1;
      for (const t of ticks) { const x = Math.round(X(t)) + 0.5; g.globalAlpha = 0.5; g.beginPath(); g.moveTo(x, top); g.lineTo(x, bot); g.stroke(); }
      g.globalAlpha = 1;
      // The lane's name, then what it reads now, each in its trace's colour.
      g.textBaseline = 'alphabetic'; g.textAlign = 'left'; g.font = '600 12px ' + col('--font'); g.fillStyle = col('--text');
      g.fillText(lane.title, L, y + 12);
      g.font = '11.5px ' + col('--font');
      for (const [txt, cc, x, line, mark] of say.at) {
        const ty = y + 12 + 13 * line;
        g.fillStyle = C(cc);
        if (mark === 'bar') g.fillRect(x, ty - 8, 8, 8);
        else if (mark === 'line') g.fillRect(x, ty - 5, 10, 2.4);
        g.fillText(txt, x + (mark ? 13 : 0), ty);
      }
      if (lane.stacks) {
        const s = lane.stacks, bins = binned(s, o.t0, o.t1);
        let mx = 1;
        for (const a of bins.values()) mx = Math.max(mx, a.reduce((p, q) => p + q, 0));
        const st = niceStep(mx, 2); mx = Math.ceil(mx / st) * st;
        const Y = (v) => bot - v / mx * (bot - top);
        axis(g, 'left', L, top, bot, 0, mx, st, v => String(v), null, W, L, R, true);
        g.save(); g.beginPath(); g.rect(L, top, W - L - R, bot - top); g.clip();
        for (const [b, a] of bins) {
          let acc = 0;
          const x0 = X(b), x1 = X(b + s.bin);
          a.forEach((v, i) => {
            if (!v) return;
            g.fillStyle = C(s.colors[i]);
            g.fillRect(x0 + 0.5, Y(acc + v), Math.max(1, x1 - x0 - 1.5), Y(acc) - Y(acc + v));
            acc += v;
          });
        }
        g.restore();
      }
      for (const ax of lane.axes) {
        const Y = (v) => bot - (v - ax.min) / (ax.max - ax.min) * (bot - top);
        const grid = !lane.stacks && ax.side === 'left';
        axis(g, ax.side, ax.side === 'left' ? L : W - R, top, bot, ax.min, ax.max, ax.step || niceStep(ax.max - ax.min, 2), ax.fmt, grid ? null : ax.color, W, L, R, grid);
        g.save(); g.beginPath(); g.rect(L, top, W - L - R, bot - top); g.clip();
        g.font = '10.5px ' + col('--font');
        for (const r of ax.refs || []) {
          const yy = Math.round(Y(r.v)) + 0.5;
          g.strokeStyle = C(r.color); g.setLineDash([5, 4]); g.lineWidth = 1.3;
          g.beginPath(); g.moveTo(L, yy); g.lineTo(W - R, yy); g.stroke(); g.setLineDash([]);
          if (r.label) {
            // A left axis's line is named at the left, a right axis's at the right, so two lines near each other keep both names; under the line when it is near the top.
            const under = yy - top < 14;
            g.fillStyle = C(r.color); g.textAlign = ax.side === 'left' ? 'left' : 'right'; g.textBaseline = under ? 'top' : 'bottom';
            g.fillText(r.label, ax.side === 'left' ? L + 4 : W - R - 4, under ? yy + 2 : yy - 2);
          }
        }
        for (const l of ax.lines) {
          // A gap where a point is missing, or the agent was not running.
          const runs = [];
          let run = [], last = null;
          for (const p of l.pts) {
            if (p[0] < o.t0 - 5 * MIN || p[0] > o.t1 + MIN) continue;
            if (p[1] == null || (last != null && p[0] - last > (l.gapMs || 5 * MIN))) { if (run.length) runs.push(run); run = []; }
            if (p[1] != null) { run.push(p); last = p[0]; }
          }
          if (run.length) runs.push(run);
          for (const r of runs) {
            if (l.fill && r.length > 1) {
              g.fillStyle = fade(l.color, 0.16); g.beginPath(); g.moveTo(X(r[0][0]), bot);
              for (const p of r) g.lineTo(X(p[0]), Y(Math.max(ax.min, Math.min(ax.max, p[1]))));
              g.lineTo(X(r[r.length - 1][0]), bot); g.fill();
            }
            g.lineJoin = 'round'; g.beginPath();
            r.forEach((p, i) => { const yy = Y(Math.max(ax.min, Math.min(ax.max, p[1]))); i ? g.lineTo(X(p[0]), yy) : g.moveTo(X(p[0]), yy); });
            if (r.length === 1) g.lineTo(X(r[0][0]) + 1.5, Y(r[0][1]));
            if (l.edge) { g.strokeStyle = col('--panel2'); g.lineWidth = (l.width || 1.6) + 1.8; g.stroke(); }
            g.strokeStyle = C(l.color); g.lineWidth = l.width || 1.6; g.stroke();
          }
        }
        if (ax.title) {
          // How high its lines go behind the words, in each corner.
          const tw = g.measureText(ax.title).width + 10;
          const high = (a, b) => { let m = 0; for (const l of ax.lines) for (const p of l.pts) if (p[1] > m && X(p[0]) >= a && X(p[0]) <= b) m = p[1]; return m; };
          const right = high(W - R - tw, W - R), left = right > ax.max * 0.75 && high(L, L + tw) < right;
          g.textAlign = left ? 'left' : 'right'; g.textBaseline = 'top'; g.lineJoin = 'round';
          g.strokeStyle = col('--panel2'); g.lineWidth = 3.5; g.strokeText(ax.title, left ? L + 4 : W - R - 4, top + 3);
          g.fillStyle = col('--dim'); g.fillText(ax.title, left ? L + 4 : W - R - 4, top + 3);
        }
        g.restore();
      }
      y = bot + gap;
    }
    g.fillStyle = col('--dim'); g.textAlign = 'center'; g.textBaseline = 'alphabetic'; g.font = '11px ' + col('--font');
    for (const t of ticks) {
      const s = hhmm(t), tw = g.measureText(s).width;
      g.fillText(s, Math.min(W - R - tw / 2, Math.max(L + tw / 2, X(t))), H - 4);
    }
    const st = state.get(c) || {};
    Object.assign(st, { o, L, R, W, H, boxes, bottom });
    state.set(c, st);
    overlay(c);
  }

  // The pointer's line down every lane, and the stretch being dragged.
  function overlay(c) {
    const st = state.get(c);
    if (!st || !st.o) return;
    const g = c.getContext('2d'), { o, L, R, W, H, bottom } = st;
    const X = (t) => L + (t - o.t0) / (o.t1 - o.t0) * (W - L - R);
    if (st.cursor != null) {
      const x = Math.round(X(st.cursor)) + 0.5;
      g.strokeStyle = col('--text'); g.globalAlpha = 0.55; g.setLineDash([3, 3]); g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, 14); g.lineTo(x, H - bottom); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
    }
    if (st.drag) {
      const a = X(st.drag[0]), b = X(st.drag[1]);
      g.fillStyle = fade('--accent', 0.2); g.fillRect(Math.min(a, b), 14, Math.abs(b - a), H - bottom - 14);
    }
  }

  function timeAt(c, clientX) {
    const st = state.get(c);
    if (!st || !st.o) return null;
    const r = c.getBoundingClientRect(), x = clientX - r.left;
    const f = Math.max(0, Math.min(1, (x - st.L) / (st.W - st.L - st.R)));
    return { t: st.o.t0 + f * (st.o.t1 - st.o.t0), inside: x >= st.L && x <= st.W - st.R };
  }

  // Pointing shows what was there; dragging across zooms; a double-click (or
  // a double tap) goes back.
  function wire(c, h) {
    if (c.dataset.plotWired) { (state.get(c) || {}).h = h; return; }
    c.dataset.plotWired = '1';
    const st = state.get(c) || {};
    st.h = h; state.set(c, st);
    let down = null;
    const redraw = () => { const s = state.get(c); if (s && s.o) draw(c, s.o); };
    c.addEventListener('pointermove', (ev) => {
      const s = state.get(c), at = timeAt(c, ev.clientX);
      if (!s || !at) return;
      if (down) {
        s.drag = [down.t, at.t];
        if (Math.abs(ev.clientX - down.x) > 4) down.moved = true;
      }
      s.cursor = at.inside ? at.t : null;
      redraw();
      const text = at.inside && s.h.tip ? s.h.tip(at.t) : null;
      if (text) Charts.showTip(ev.clientX, ev.clientY, text); else Charts.hideTip();
    });
    c.addEventListener('pointerdown', (ev) => {
      const at = timeAt(c, ev.clientX);
      if (!at || !at.inside) return;
      down = { t: at.t, x: ev.clientX };
      try { c.setPointerCapture(ev.pointerId); } catch (_) {}
    });
    const up = (ev) => {
      const s = state.get(c), d = down;
      down = null;
      if (!s) return;
      const span = s.drag ? Math.abs(s.drag[1] - s.drag[0]) : 0;
      const drag = s.drag;
      s.drag = null;
      if (d && d.moved && drag && span >= 2 * MIN) s.h.zoom(Math.min(...drag), Math.max(...drag));
      else if (d && ev.type === 'pointerup' && ev.pointerType !== 'mouse') {
        // A double tap, where there is no double-click.
        if (s.lastTap && Date.now() - s.lastTap < 350) { s.lastTap = 0; s.h.reset(); } else s.lastTap = Date.now();
      }
      redraw();
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('pointerleave', () => { const s = state.get(c); if (s && !down) { s.cursor = null; redraw(); } Charts.hideTip(); });
    c.addEventListener('dblclick', () => { const s = state.get(c); if (s) s.h.reset(); });
  }

  // The last day in miniature, the stretch shown marked on it; drag on it to
  // pick a stretch, click it to go back to the whole window.
  function brush(c, o) {
    if (!c || !c.isConnected) return;
    const f = fit(c);
    if (!f) return;
    const { g, W, H } = f, L = 44, R = o.right || 10;
    const X = (t) => L + (t - o.t0) / (o.t1 - o.t0) * (W - L - R);
    g.fillStyle = col('--panel2'); g.fillRect(L, 0, W - L - R, H - 12);
    let mx = 1;
    for (const b of o.bars) mx = Math.max(mx, b[1]);
    g.fillStyle = fade('--dim', 0.6);
    for (const b of o.bars) {
      if (!b[1]) continue;
      const x0 = X(b[0]), x1 = X(b[0] + o.bin), hh = b[1] / mx * (H - 16);
      g.fillRect(x0, H - 12 - hh, Math.max(1, x1 - x0 - 0.5), hh);
    }
    if (o.sel) {
      const a = X(Math.max(o.t0, o.sel[0])), b = X(Math.min(o.t1, o.sel[1]));
      g.fillStyle = 'rgba(0,0,0,0.35)';
      g.fillRect(L, 0, Math.max(0, a - L), H - 12); g.fillRect(b, 0, Math.max(0, W - R - b), H - 12);
      g.strokeStyle = col('--accent'); g.lineWidth = 1.5; g.strokeRect(a + 0.5, 0.5, Math.max(2, b - a - 1), H - 13);
    }
    g.fillStyle = col('--dim'); g.font = '10px ' + col('--font'); g.textBaseline = 'alphabetic';
    g.textAlign = 'left'; g.fillText(hhmm(o.t0), L, H - 1);
    g.textAlign = 'right'; g.fillText('now', W - R, H - 1);
    g.textAlign = 'right'; g.fillText('last day', L - 5, H - 14);
    const st = state.get(c) || {};
    Object.assign(st, { bo: o, L, R, W });
    state.set(c, st);
    if (c.dataset.brushWired) return;
    c.dataset.brushWired = '1';
    let down = null;
    const tAt = (ev) => { const s = state.get(c), r = c.getBoundingClientRect(); const fx = Math.max(0, Math.min(1, (ev.clientX - r.left - s.L) / (s.W - s.L - s.R))); return s.bo.t0 + fx * (s.bo.t1 - s.bo.t0); };
    c.addEventListener('pointerdown', (ev) => { down = { t: tAt(ev), x: ev.clientX }; try { c.setPointerCapture(ev.pointerId); } catch (_) {} });
    c.addEventListener('pointermove', (ev) => {
      if (!down) return;
      const s = state.get(c), t = tAt(ev);
      if (Math.abs(ev.clientX - down.x) > 4) { down.moved = true; brush(c, Object.assign({}, s.bo, { sel: [Math.min(down.t, t), Math.max(down.t, t)] })); }
    });
    c.addEventListener('pointerup', (ev) => {
      const s = state.get(c), t = tAt(ev), d = down;
      down = null;
      if (!d) return;
      if (d.moved && Math.abs(t - d.t) >= 2 * MIN) s.bo.pick(Math.min(d.t, t), Math.max(d.t, t));
      else s.bo.reset();
    });
  }

  return { draw, wire, brush, binned, niceStep, MIN };
})();
