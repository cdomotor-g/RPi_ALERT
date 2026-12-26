'use strict';
// Heard, by kind (0.37): one bar chart of the readings heard in This Pi's
// window (30 min, 6 h, 24 h, or the stretch dragged across its chart), counted
// by owner, protocol, type, frequency and the way they came, and the bursts
// that were repeats or decoded nothing. Every reading group adds up to the
// same total, so one scale compares them all. Counts come from the agent
// (lib/heard.js kinds(), /api/heard/kinds).

(function () {
  const K = { data: null, key: '', busy: false, at: 0, up: null, pokeAt: 0, pokeT: 0 };
  const GREY = '#6b7f92', TYPE = '#4fb3c9', PATH = '#8fb8d6';
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const col = (c) => (c.startsWith('--') ? css(c) : c);
  const fmt = (n) => Number(n).toLocaleString('en-AU');
  const escX = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // An owner's name, short enough for under a bar; the full one on pointing.
  function shortOwner(o) {
    return String(o).replace(/^Bureau of Meteorology$/i, 'Bureau').replace(/ (City|Regional|Shire) Council$/i, '').replace(/ Council$/i, '')
      .replace(/^Lockyer Valley$/, 'Lockyer V.').trim();
  }
  const TYPES = { WL: 'water level', RN: 'rain', BT: 'battery', '?': 'unknown' };
  const TYPE_TIP = { WL: 'Water level, as the station register lists the address', RN: 'Rain, as the station register lists the address', BT: 'Battery voltage, as the station register lists the address', '?': 'The station register does not say what the address measures' };

  // The colour of the stick that listens on a frequency.
  function freqColor(mhz) {
    const hz = Number(mhz) * 1e6;
    for (const st of (typeof radioSticks === 'function' ? radioSticks() : [])) if (hz >= st.lo && hz <= st.hi) return st.color;
    return '--accent';
  }

  // The bars, in groups, from the agent's counts.
  function groups(d) {
    const tot = d.readings || 0, pct = (n) => (tot ? Math.round(n / tot * 100) + '% of ' + fmt(tot) + ' readings' : '');
    const top = (arr, k, other) => {
      if (arr.length <= k) return arr;
      const rest = arr.slice(k - 1).reduce((a, x) => a + x.n, 0);
      return arr.slice(0, k - 1).concat([Object.assign({ n: rest, rest: true }, other)]);
    };
    const owners = top(d.owners.filter(o => o.label).sort((a, b) => b.n - a.n), 7, { label: 'others' });
    const unk = d.owners.filter(o => !o.label).reduce((a, o) => a + o.n, 0);
    const G = [];
    G.push({ name: 'Owner', bars: owners.map(o => ({ label: o.rest ? 'others' : shortOwner(o.label), n: o.n, c: '--accent', logo: o.rest ? null : o.logo,
      tip: (o.rest ? 'Other owners' : o.label) + ': ' + fmt(o.n) + ' readings, ' + pct(o.n) }))
      .concat(unk ? [{ label: 'unknown', n: unk, c: GREY, tip: 'Not in Flood-Net\'s station list, so no owner known: ' + fmt(unk) + ' readings, ' + pct(unk) }] : []) });
    const pr = (k) => (d.protocols.find(p => p.label === k) || { n: 0 }).n;
    G.push({ name: 'Protocol', bars: [
      { label: 'ALERT', n: pr('alert'), c: '--alert', tip: 'Legacy ALERT: ' + fmt(pr('alert')) + ' readings, ' + pct(pr('alert')) },
      { label: 'ALERT2', n: pr('alert2'), c: '--alert2', a2: true, tip: 'ALERT2: ' + fmt(pr('alert2')) + ' readings, ' + pct(pr('alert2')) }] });
    const ty = (k) => (d.types.find(t => t.label === k) || { n: 0 }).n;
    G.push({ name: 'Type', bars: ['WL', 'RN', 'BT', '?'].map(k => ({ label: k, sub: TYPES[k], n: ty(k), c: k === '?' ? GREY : TYPE, tip: TYPE_TIP[k] + ': ' + fmt(ty(k)) + ' readings, ' + pct(ty(k)) })) });
    G.push({ name: 'Frequency (MHz)', bars: d.freqs.filter(f => f.label).map(f => ({ label: f.label.replace(/0+$/, '').replace(/\.$/, '.0').padEnd(7, '0'), n: f.n, c: freqColor(f.label),
      tip: f.label + ' MHz: ' + fmt(f.n) + ' readings, ' + pct(f.n) })) });
    const paths = new Map(), addP = (key, label, n, c, tip, a2) => { const p = paths.get(key) || { label, n: 0, c, tip, a2 }; p.n += n; paths.set(key, p); };
    for (const p of d.paths) {
      if (p.how === 'direct') addP('direct', 'straight', p.n, PATH, 'Straight from the station, no repeater');
      else if (p.how === 'unknown') addP('unknown', 'not known', p.n, GREY, 'The frequency does not say: not a channel in Flood-Net\'s list of repeaters');
      else if (p.how === 'alert2') addP('a2:' + p.via.join('>'), p.via.join(' › ') + ' (A2)', p.n, '--alert2', 'ALERT2, by the path it carries: ' + p.via.join(' › '), true);
      else addP('r:' + p.via[0], p.via[0], p.n, PATH, 'Through ' + p.via[0] + (p.how === 'maybe' ? ' or straight (it sends on the frequency it listens on)' : '') + (p.guess ? ' — a guess: two repeaters send on that frequency' : ''));
    }
    let came = [...paths.values()].sort((a, b) => b.n - a.n);
    if (came.length > 6) {
      const rest = came.slice(5).reduce((a, x) => a + x.n, 0);
      came = came.slice(0, 5).concat([{ label: 'others', n: rest, c: PATH, tip: 'Other repeaters and paths' }]);
    }
    G.push({ name: 'Came through', bars: came.map(p => Object.assign({}, p, { tip: p.tip + ': ' + fmt(p.n) + ' readings, ' + pct(p.n) })) });
    G.push({ name: 'Not new', bursts: true, bars: [
      { label: 'repeats', n: d.copies || 0, c: 'rgba(255,255,255,0.6)', tip: 'Bursts that repeated a reading already heard (a station\'s repeat or a repeater\'s copy): ' + fmt(d.copies || 0) },
      { label: 'did not decode', n: d.failed || 0, c: '--bad', tip: 'Bursts heard that nothing came out of: ' + fmt(d.failed || 0) + (d.bursts ? ' of ' + fmt(d.bursts) + ' bursts' : '') }] });
    for (const g of G) g.bars = g.bars.filter(b => b.n > 0 || g.name === 'Protocol' || g.name === 'Type' || g.name === 'Not new');
    return G.filter(g => g.bars.length);
  }

  // A round top for the scale, and its steps.
  function scale(max) {
    if (max <= 0) return { top: 4, step: 1 };
    const raw = max / 3, mag = Math.pow(10, Math.floor(Math.log10(raw))), step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw);
    return { top: Math.ceil(max * 1.08 / step) * step, step };
  }
  const tick = (v) => (v >= 1000 ? (v / 1000).toLocaleString('en-AU', { maximumFractionDigits: 1 }) + 'k' : String(v));

  function draw() {
    const card = document.getElementById('kinds-card'), plot = document.getElementById('kinds-plot');
    if (!card || !plot) return;
    const whole = document.getElementById('whole-card');
    const wh = whole && !whole.hidden ? Math.round(whole.getBoundingClientRect().height) : 0;
    const d = K.data, W = plot.clientWidth;
    const phone = W < 600;
    card.style.height = phone ? 'auto' : (wh > 200 ? wh : 380) + 'px';
    const note = document.getElementById('kinds-note');
    if (!d) { plot.innerHTML = '<div class="kinds-empty dim">Counting…</div>'; return; }
    const span = typeof timeRange === 'function' ? timeRange() : null;
    const what = span && span.zoomed ? 'from ' + Charts.hhmm(d.t0) + ' to ' + Charts.hhmm(d.t1) : (typeof WINDOWS !== 'undefined' && WINDOWS[S.win] ? WINDOWS[S.win].text : '');
    const sub = document.getElementById('kinds-sub');
    if (sub) sub.textContent = '— readings in ' + what + ', by owner, protocol, type, frequency and path';
    if (!d.readings && !d.copies && !d.failed) {
      plot.style.height = phone ? '120px' : '';
      plot.innerHTML = '<div class="kinds-empty dim">' + (d.from === 'minutes' ? 'Nothing heard in ' + escX(what) + ' yet. The 30 min view counts from when the agent started.' : 'Nothing heard in ' + escX(what) + '.') + '</div>';
      if (note) note.textContent = '';
      return;
    }
    const G = groups(d);
    const max = Math.max(1, ...G.flatMap(g => g.bars.map(b => b.n))), sc = scale(max);
    let s = '', imgs = '';
    const bar = (b, inner) => '<g class="kb"><title>' + escX(b.tip) + '</title>' + inner + '</g>';
    // 0.38: the bars that went up since the last count light for a moment,
    // all of one burst's together, purple when it was ALERT2, with a "+1".
    // Drawn once: a redraw for a new size does not light them again.
    const up = K.up, upCol = up ? (up.a2 ? css('--alert2') : css('--text')) : '';
    K.up = null;
    const rise = (g, b) => (up ? up.by.get(g.name + '|' + b.label) || 0 : 0);
    const glow = (x, y, w, h) => '<rect class="kglow" x="' + (x - 3).toFixed(1) + '" y="' + (y - 3).toFixed(1) + '" width="' + (w + 6).toFixed(1) + '" height="' + (h + 6).toFixed(1)
      + '" rx="4" fill="' + upCol + '" fill-opacity="0.28" stroke="' + upCol + '" stroke-width="2"/>';
    const plus = (x, y, n, anchor) => '<text class="kplus" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '"' + (anchor ? ' text-anchor="' + anchor + '"' : '')
      + ' font-size="12" font-weight="700" fill="' + upCol + '">+' + fmt(n) + '</text>';
    if (phone) {
      // A phone: the same bars lying down, one group under another, so every label has room.
      const lw = 118, rh = 19, gh = 24;
      let y = 4;
      for (const g of G) {
        s += '<text x="0" y="' + (y + 14) + '" font-size="12.5" font-weight="700" fill="' + css('--dim') + '">' + escX(g.name) + (g.bursts ? ' (bursts)' : '') + '</text>'; y += gh;
        for (const b of g.bars) {
          const bw = Math.max(b.n ? 1.5 : 0, (W - lw - 56) * b.n / sc.top);
          if (b.logo) imgs += '<img class="klg" src="/owners/' + encodeURIComponent(b.logo) + '.webp" alt="" style="left:0;top:' + (y + 1) + 'px;width:16px;height:16px">';
          const lab = b.label + (b.sub ? ' ' + b.sub : '');
          s += bar(b, '<rect x="0" y="' + y + '" width="' + W + '" height="' + rh + '" fill="transparent"/>'
            + '<text x="' + (b.logo ? 22 : 0) + '" y="' + (y + 13) + '" font-size="12" fill="' + (b.a2 ? css('--alert2') : css('--text')) + '">' + escX(lab.length > 17 ? lab.slice(0, 16) + '…' : lab) + '</text>'
            + '<rect x="' + lw + '" y="' + (y + 3) + '" width="' + bw.toFixed(1) + '" height="' + (rh - 6) + '" rx="2" fill="' + col(b.c) + '" fill-opacity="0.85"/>'
            + '<text x="' + (lw + bw + 5).toFixed(1) + '" y="' + (y + 13) + '" font-size="11.5" font-weight="600" fill="' + css('--text') + '">' + fmt(b.n) + '</text>'
            + (rise(g, b) ? glow(lw, y + 3, bw, rh - 6) + plus(lw + bw + 12 + 7 * String(fmt(b.n)).length, y + 13, rise(g, b)) : ''));
          y += rh;
        }
        y += 8;
      }
      plot.style.height = y + 'px';
      plot.innerHTML = '<svg width="' + W + '" height="' + y + '" font-family="' + escX(css('--font')) + '">' + s + '</svg>' + imgs;
    } else {
      plot.style.height = '';
      const Hp = plot.clientHeight || 260;
      const top = 22, bot = 64, left = 46, gap = 26;
      const nb = G.reduce((a, g) => a + g.bars.length, 0), bw = (W - left - gap * (G.length - 1) - 8) / nb;
      const Y = (v) => top + (Hp - top - bot) * (1 - v / sc.top);
      for (let t = 0; t <= sc.top + 1e-9; t += sc.step) s += '<line x1="' + left + '" x2="' + (W - 4) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" stroke="' + css('--line') + '"/><text x="' + (left - 6) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="' + css('--dim') + '">' + tick(t) + '</text>';
      let x = left + 4;
      G.forEach((g, gi) => {
        const gx = x;
        for (const b of g.bars) {
          const y = Y(b.n), w = Math.min(bw * 0.72, 60), bx = x + (bw - w) / 2, cx = x + bw / 2;
          const words = b.sub ? [b.label, b.sub] : String(b.label).split(' ');
          const l1 = words[0], l2 = words.slice(1).join(' '), maxCh = Math.max(4, Math.floor(bw / 6.2));
          const cut = (t) => (t.length > maxCh ? t.slice(0, maxCh - 1) + '…' : t);
          let inner = '<rect x="' + x.toFixed(1) + '" y="' + top + '" width="' + bw.toFixed(1) + '" height="' + (Hp - top).toFixed(1) + '" fill="transparent"/>'
            + '<rect x="' + bx.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + Math.max(b.n ? 1 : 0, Y(0) - y).toFixed(1) + '" rx="2" fill="' + col(b.c) + '" fill-opacity="0.85"/>'
            + '<text x="' + cx.toFixed(1) + '" y="' + (y - 5).toFixed(1) + '" text-anchor="middle" font-size="11.5" font-weight="600" fill="' + css('--text') + '">' + fmt(b.n) + '</text>'
            + '<text x="' + cx.toFixed(1) + '" y="' + (Y(0) + (b.logo ? 30 : 15)).toFixed(1) + '" text-anchor="middle" font-size="11" fill="' + (b.a2 ? css('--alert2') : css('--text')) + '">' + escX(cut(l1)) + '</text>';
          if (l2) inner += '<text x="' + cx.toFixed(1) + '" y="' + (Y(0) + (b.logo ? 42 : 27)).toFixed(1) + '" text-anchor="middle" font-size="10.5" fill="' + css('--dim') + '">' + escX(cut(l2)) + '</text>';
          if (rise(g, b)) inner += glow(bx, y, w, Math.max(1, Y(0) - y)) + plus(cx, y - 19, rise(g, b), 'middle');
          s += bar(b, inner);
          if (b.logo) imgs += '<img class="klg" src="/owners/' + encodeURIComponent(b.logo) + '.webp" alt="" style="left:' + (cx - 9).toFixed(1) + 'px;top:' + (Y(0) + 4).toFixed(1) + 'px">';
          x += bw;
        }
        s += '<text x="' + ((gx + x) / 2).toFixed(1) + '" y="' + (Hp - 3) + '" text-anchor="middle" font-size="11.5" font-weight="700" fill="' + css('--dim') + '">' + escX(g.name) + (g.bursts ? ' (bursts)' : '') + '</text>';
        if (gi < G.length - 1) s += '<line x1="' + (x + gap / 2).toFixed(1) + '" x2="' + (x + gap / 2).toFixed(1) + '" y1="' + top + '" y2="' + (Hp - 2) + '" stroke="' + css('--line') + '" stroke-dasharray="3 3"/>';
        x += gap;
      });
      plot.innerHTML = '<svg width="' + W + '" height="' + Hp + '" font-family="' + escX(css('--font')) + '">' + s + '</svg>' + imgs;
    }
    if (note) {
      note.textContent = 'Each reading group adds up to the same ' + fmt(d.readings) + ' readings, so one scale compares them all. Repeats and did not decode count bursts'
        + (d.bursts ? ', out of ' + fmt(d.bursts) + ' bursts heard' : '') + '. Point at a bar for its count and share.'
        + (d.from === 'hours' ? ' Counted by the hour, so the first hour may reach a little further back.' : '')
        + (d.from === 'minutes' && d.since && d.since > d.t0 + 60000 ? ' Counting since ' + Charts.hhmm(d.since) + ', when the agent started.' : '');
    }
  }

  // Which bars went up between two counts of the same window, and by how much.
  function rises(a, b) {
    const flat = (d) => { const m = new Map(); for (const g of groups(d)) for (const x of g.bars) m.set(g.name + '|' + x.label, x.n); return m; };
    const was = flat(a), by = new Map();
    for (const [k, n] of flat(b)) if (n > (was.get(k) || 0)) by.set(k, n - (was.get(k) || 0));
    if (!by.size) return null;
    return { by, a2: by.has('Protocol|ALERT2') && !by.has('Protocol|ALERT') };
  }

  async function load(force, poked) {
    const r = typeof timeRange === 'function' ? timeRange() : { t0: Date.now() - 30 * 60000, t1: Date.now(), zoomed: false };
    const key = r.zoomed ? Math.round(r.t0) + '-' + Math.round(r.t1) : S.win;
    if (K.busy || (!force && key === K.key && Date.now() - K.at < 30000)) return;
    K.busy = true;
    try {
      const q = r.zoomed ? '?t0=' + Math.round(r.t0) + '&t1=' + Math.round(r.t1) : '?t0=' + Math.round(r.t0);
      const d = await api('/api/heard/kinds' + q);
      // Only a rise from a reading that just came in lights a bar: not the first
      // count, not a new window, and not the half-minute refresh after time away.
      K.up = poked && !document.hidden && K.data && key === K.key && Date.now() - K.at < 60000 ? rises(K.data, d) : null;
      K.data = d; K.key = key; K.at = Date.now();
      draw();
    } catch (_) {} finally { K.busy = false; }
  }

  // Drawn with the rest of the overview: fetched when the window moves, or every half minute.
  window.renderKinds = function () {
    if (S.tab !== 'dash') return;
    const r = typeof timeRange === 'function' ? timeRange() : null;
    const key = r && r.zoomed ? Math.round(r.t0) + '-' + Math.round(r.t1) : S.win;
    if (key !== K.key || Date.now() - K.at >= 30000) load(key !== K.key);
    else {
      const w = document.getElementById('whole-card'), p = document.getElementById('kinds-plot');
      const size = (p ? p.clientWidth : 0) + 'x' + (w && !w.hidden ? Math.round(w.getBoundingClientRect().height) : 0);
      if (size !== K.drawnW) { K.drawnW = size; draw(); }
    }
  };
  window.addEventListener('resize', () => { K.drawnW = 0; });

  // A reading came in: count again a moment later (the agent has added it by
  // then), and at most every four seconds, so a busy minute is one request
  // every few seconds and not one a reading.
  window.kindsPoke = function () {
    if (S.tab !== 'dash' || K.pokeT || document.hidden) return;
    const wait = Math.max(1200, K.pokeAt + 4000 - Date.now());
    K.pokeT = setTimeout(() => { K.pokeT = 0; K.pokeAt = Date.now(); load(true, true); }, wait);
  };
})();
