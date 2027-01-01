'use strict';
// Heard, by kind (0.37): one bar chart of the readings heard in This Pi's
// window (30 min, 6 h, 24 h, or the stretch dragged across its chart), counted
// by owner, protocol, type, frequency and the way they came, and the bursts
// that were repeats or decoded nothing. Every reading group adds up to the
// same total, so one scale compares them all. A bar with ALERT2 readings in it
// has them on top in purple (0.45), the legacy ones under in its own colour. Counts come from the agent
// (lib/heard.js kinds(), /api/heard/kinds). The cards at the top of the page
// count from the same answer (0.47, window.kindsNow), so the two always agree.

(function () {
  const K = { data: null, key: '', busy: false, at: 0, up: null, what: '', live: false, base: null, pokeAt: 0, pokeT: 0 };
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
  window.shortOwner = shortOwner;
  // A frequency as its bar says it: three decimals at least.
  // The bar a way in is counted under: the same words here and in kindsSpots.
  const viaLabel = (p) => (p.how === 'direct' ? 'straight' : p.how === 'unknown' ? 'not known' : p.how === 'alert2' ? p.via.map(shortVia).join(' › ') + ' (A2)' : p.via[0]);
  const NO_OWNER = 'no owner on record';
  const freqText = (f) => String(f).replace(/0+$/, '').replace(/\.$/, '.0').padEnd(7, '0');
  const TYPES = { WL: 'water level', RN: 'rain', BT: 'battery', '?': 'unknown' };
  const TYPE_TIP = { WL: 'Water level, as the station register lists the address', RN: 'Rain, as the station register lists the address', BT: 'Battery voltage, as the station register lists the address', '?': 'The station register does not say what the address measures' };

  // The colour of the stick that listens on a frequency.
  function freqColor(mhz) {
    const hz = Number(mhz) * 1e6;
    for (const st of (typeof radioSticks === 'function' ? radioSticks() : [])) if (hz >= st.lo && hz <= st.hi) return st.color;
    return '--accent';
  }

  // A time of day; with its date, once that is not today.
  const when = (t) => (new Date(t).toDateString() === new Date().toDateString() ? '' : new Date(t).toLocaleDateString('en-AU', { weekday: 'short' }) + ' ') + Charts.hhmm(t);

  // The bars, in groups, from the agent's counts.
  function groups(d) {
    const tot = d.readings || 0, pct = (n) => (tot ? Math.round(n / tot * 100) + '% of ' + fmt(tot) + ' readings' : '');
    const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);
    // How many of a bar's readings came each way, for its tip.
    const split = (b) => (!b.n ? '' : !b.n2 ? ' — all legacy ALERT' : b.n2 >= b.n ? ' — all ALERT2' : ' — ' + fmt(b.n - b.n2) + ' legacy ALERT, ' + fmt(b.n2) + ' ALERT2');
    const top = (arr, k, other) => {
      if (arr.length <= k) return arr;
      const rest = arr.slice(k - 1);
      return arr.slice(0, k - 1).concat([Object.assign({ n: sum(rest, 'n'), n2: sum(rest, 'n2'), rest: true }, other)]);
    };
    const owners = top(d.owners.filter(o => o.label).sort((a, b) => b.n - a.n), 7, { label: 'others' });
    const none = d.owners.filter(o => !o.label), unk = sum(none, 'n'), unk2 = sum(none, 'n2');
    const G = [];
    G.push({ name: 'Owner', bars: owners.map(o => ({ label: o.rest ? 'others' : shortOwner(o.label), n: o.n, n2: o.n2, c: '--accent', logo: o.rest ? null : o.logo,
      tip: (o.rest ? 'Other owners' : o.label) + ': ' + fmt(o.n) + ' readings, ' + pct(o.n) + split(o) }))
      .concat(unk ? [{ label: NO_OWNER, n: unk, n2: unk2, c: GREY, tip: 'No owner on record: the station is not in Flood-Net\'s list, or is there with no owner. ' + fmt(unk) + ' readings, ' + pct(unk) + split({ n: unk, n2: unk2 }) }] : []) });
    const pr = (k) => (d.protocols.find(p => p.label === k) || { n: 0 }).n;
    G.push({ name: 'Protocol', bars: [
      { label: 'ALERT', n: pr('alert'), c: '--alert', tip: 'Legacy ALERT: ' + fmt(pr('alert')) + ' readings, ' + pct(pr('alert')) },
      { label: 'ALERT2', n: pr('alert2'), c: '--alert2', a2: true, tip: 'ALERT2: ' + fmt(pr('alert2')) + ' readings, ' + pct(pr('alert2')) }] });
    const ty = (k) => d.types.find(t => t.label === k) || { n: 0 };
    G.push({ name: 'Type', bars: ['WL', 'RN', 'BT', '?'].map(k => ({ label: k, sub: TYPES[k], n: ty(k).n, n2: ty(k).n2, c: k === '?' ? GREY : TYPE, tip: TYPE_TIP[k] + ': ' + fmt(ty(k).n) + ' readings, ' + pct(ty(k).n) + split(ty(k)) })) });
    G.push({ name: 'Frequency (MHz)', bars: d.freqs.filter(f => f.label).map(f => ({ label: freqText(f.label), n: f.n, n2: f.n2, c: freqColor(f.label),
      tip: f.label + ' MHz: ' + fmt(f.n) + ' readings, ' + pct(f.n) + split(f) })) });
    const paths = new Map(), addP = (key, label, q, c, tip, a2) => { const p = paths.get(key) || { label, n: 0, n2: 0, c, tip, a2 }; p.n += q.n; p.n2 += a2 ? q.n : q.n2 || 0; paths.set(key, p); };
    for (const p of d.paths) {
      if (p.how === 'direct') addP('direct', viaLabel(p), p, PATH, 'Straight from the station, no repeater');
      else if (p.how === 'unknown') addP('unknown', viaLabel(p), p, GREY, 'The frequency does not say: not a channel in Flood-Net\'s list of repeaters');
      else if (p.how === 'alert2') addP('a2:' + (p.ids || p.via).join('>'), viaLabel(p), p, '--alert2', 'The ALERT2 transmitter' + (p.via.length > 1 ? 's' : '') + ' it came through, not the station: '
        + p.via.map((n, i) => (p.ids && n !== 'ID ' + p.ids[i] ? n + ' (ID ' + p.ids[i] + ')' : n + (p.ids ? ', no name on record' : ''))).join(' › '), true);
      else addP('r:' + p.via[0], viaLabel(p), p, PATH, 'Through ' + p.via[0] + (p.how === 'maybe' ? ' or straight (it sends on the frequency it listens on)' : '') + (p.guess ? ' — a guess: two repeaters send on that frequency' : ''));
    }
    let came = [...paths.values()].sort((a, b) => b.n - a.n);
    if (came.length > 6) {
      const rest = came.slice(5);
      came = came.slice(0, 5).concat([{ label: 'others', n: sum(rest, 'n'), n2: sum(rest, 'n2'), c: PATH, tip: 'Other repeaters and paths' }]);
    }
    G.push({ name: 'Came through', bars: came.map(p => Object.assign({}, p, { tip: p.tip + ': ' + fmt(p.n) + ' readings, ' + pct(p.n) + (p.a2 ? '' : split(p)) })) });
    const m = d.more || {}, cp = { n: d.copies || 0, n2: d.copies2 || 0 }, rp = (m.rpn || 0) + (m.rpn2 || 0);
    // Through the filter buttons, readings alone: a burst with nothing new in it, or nothing at all, has no owner or type to go by.
    if (!d.filtered) G.push({ name: 'Not new', bursts: true, bars: [
      { label: 'repeats', n: cp.n, n2: cp.n2, c: 'color-mix(in srgb, var(--text) 55%, var(--panel))', tip: 'Bursts with nothing new in them, only readings heard a moment before (a station\'s repeat or a repeater\'s copy): ' + fmt(cp.n) + split(cp)
        + (rp ? '. All repeated readings, those beside a new one too: ' + fmt(rp) : '') + (m.since ? '. Counted since ' + when(m.since) : '') },
      { label: 'did not decode', n: d.failed || 0, c: '--bad', tip: 'Bursts heard that nothing came out of: ' + fmt(d.failed || 0) + (d.bursts ? ' of ' + fmt(d.bursts) + ' bursts' : '')
        + (m.broken ? '. In ' + fmt(m.broken) + ' of them an ALERT2 packet arrived, too broken to read' : '') }] });
    for (const g of G) g.bars = g.bars.filter(b => b.n > 0 || g.name === 'Protocol' || g.name === 'Type' || g.name === 'Not new');
    return G.filter(g => g.bars.length);
  }

  // The steps of the scale. Its top is the highest bar itself (0.40), not the
  // round number above it: the chart is only as tall as what it shows.
  function scale(max) {
    if (max <= 0) return { top: 4, step: 1 };
    const raw = max / 3, mag = Math.pow(10, Math.floor(Math.log10(raw))), step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw);
    return { top: max, step: Math.max(1, step) };
  }
  // The ALERT2 share of a bar len pixels long: what is there at all shows, and
  // so does the rest of it.
  function part2(b, len) {
    if (!b.n2 || !b.n) return 0;
    if (b.n2 >= b.n) return len;
    const least = Math.min(2, len / 2);
    return Math.max(least, Math.min(len - least, len * b.n2 / b.n));
  }
  const tick = (v) => (v >= 1000 ? (v / 1000).toLocaleString('en-AU', { maximumFractionDigits: 1 }) + 'k' : String(v));

  function draw() {
    const card = document.getElementById('kinds-card'), plot = document.getElementById('kinds-plot');
    if (!card || !plot) return;
    const d = K.data, W = plot.clientWidth;
    const phone = W < 600;
    K.spots = null;
    const note = document.getElementById('kinds-note');
    if (!d) { plot.innerHTML = '<div class="kinds-empty dim">Counting…</div>'; return; }
    const what = K.what;
    const sub = document.getElementById('kinds-sub');
    if (sub) sub.textContent = '— readings in ' + what + (d.filtered ? ', filtered: ' + fmt(d.readings) + ' of ' + fmt(d.all.readings) : ', by owner, protocol, type, frequency and path');
    if (!d.readings && !d.copies && !d.failed) {
      plot.style.height = '120px';
      plot.innerHTML = '<div class="kinds-empty dim">' + (d.filtered ? 'No reading in ' + escX(what) + ' gets through the filters.' : d.from === 'minutes' ? 'Nothing heard in ' + escX(what) + ' yet.' + (d.since ? ' Counted since ' + when(d.since) + '.' : '') : 'Nothing heard in ' + escX(what) + '.') + '</div>';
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
    const box = (x, y, w, h, c) => '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2" fill="' + c + '" fill-opacity="0.85"/>';
    // A count inside its purple part, where the part has room for it.
    const inside = (x, y, n) => '<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" text-anchor="middle" font-size="11" font-weight="700" fill="' + css('--panel') + '">' + fmt(n) + '</text>';
    const plus = (x, y, n, anchor) => '<text class="kplus" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '"' + (anchor ? ' text-anchor="' + anchor + '"' : '')
      + ' font-size="12" font-weight="700" fill="' + upCol + '">+' + fmt(n) + '</text>';
    if (phone) {
      // A phone: the same bars lying down, one group under another, so every label has room.
      const lw = 118, rh = 19, gh = 24;
      let y = 4;
      for (const g of G) {
        s += '<text x="0" y="' + (y + 14) + '" font-size="12.5" font-weight="700" fill="' + css('--dim') + '">' + escX(g.name) + (g.bursts ? ' (bursts)' : '') + '</text>'; y += gh;
        for (const b of g.bars) {
          const bw = Math.max(b.n ? 1.5 : 0, (W - lw - 56) * b.n / sc.top), p2 = part2(b, bw);
          if (b.logo) imgs += '<img class="klg" src="/owners/' + encodeURIComponent(b.logo) + '.webp" alt="" style="left:0;top:' + (y + 1) + 'px;width:16px;height:16px">';
          const lab = b.label + (b.sub ? ' ' + b.sub : '');
          s += bar(b, '<rect x="0" y="' + y + '" width="' + W + '" height="' + rh + '" fill="transparent"/>'
            + '<text x="' + (b.logo ? 22 : 0) + '" y="' + (y + 13) + '" font-size="12" fill="' + (b.a2 ? css('--alert2') : css('--text')) + '">' + escX(lab.length > 17 ? lab.slice(0, 16) + '…' : lab) + '</text>'
            + (bw - p2 > 0 ? box(lw, y + 3, bw - p2, rh - 6, col(b.c)) : '') + (p2 > 0 ? box(lw + bw - p2, y + 3, p2, rh - 6, css('--alert2')) : '')
            + (p2 < bw && p2 > 7 * String(fmt(b.n2)).length + 6 ? inside(lw + bw - p2 / 2, y + 13, b.n2) : '')
            + '<text x="' + (lw + bw + 5).toFixed(1) + '" y="' + (y + 13) + '" font-size="11.5" font-weight="600" fill="' + css('--text') + '">' + fmt(b.n) + '</text>'
            + (rise(g, b) ? glow(lw, y + 3, bw, rh - 6) + plus(lw + bw + 12 + 7 * String(fmt(b.n)).length, y + 13, rise(g, b)) : ''));
          y += rh;
        }
        y += 8;
      }
      plot.style.height = y + 'px';
      plot.innerHTML = '<svg width="' + W + '" height="' + y + '" font-family="' + escX(css('--font')) + '">' + s + '</svg>' + imgs;
    } else {
      // Over the highest bar only its number, close under the card's heading, so a
      // "+1" on a bar that tall goes beside the number instead of over the heading.
      plot.style.height = '';
      const Hp = plot.clientHeight || 204;
      // With the bursts' tracks coming down to the bars, room over the highest for their ends.
      const top = typeof tracksOn === 'function' && tracksOn() ? 27 : 16, bot = 64, left = 46, gap = 26;
      const nb = G.reduce((a, g) => a + g.bars.length, 0), bw = (W - left - gap * (G.length - 1) - 8) / nb;
      const Y = (v) => top + (Hp - top - bot) * (1 - v / sc.top);
      for (let t = 0; t <= sc.top + 1e-9; t += sc.step) s += '<line x1="' + left + '" x2="' + (W - 4) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" stroke="' + css('--line') + '"/><text x="' + (left - 6) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="' + css('--dim') + '">' + tick(t) + '</text>';
      K.spots = new Map();
      let x = left + 4;
      G.forEach((g, gi) => {
        const gx = x;
        for (const b of g.bars) {
          const y = Y(b.n), w = Math.min(bw * 0.72, 60), bx = x + (bw - w) / 2, cx = x + bw / 2, h = Math.max(b.n ? 1 : 0, Y(0) - y), p2 = part2(b, h);
          const words = b.sub ? [b.label, b.sub] : String(b.label).split(' ');
          const l1 = words[0], l2 = words.slice(1).join(' '), maxCh = Math.max(4, Math.floor(bw / 6.2));
          const cut = (t) => (t.length > maxCh ? t.slice(0, maxCh - 1) + '…' : t);
          let inner = '<rect x="' + x.toFixed(1) + '" y="' + top + '" width="' + bw.toFixed(1) + '" height="' + (Hp - top).toFixed(1) + '" fill="transparent"/>'
            + (h - p2 > 0 ? box(bx, y + p2, w, h - p2, col(b.c)) : '') + (p2 > 0 ? box(bx, y, w, p2, css('--alert2')) : '')
            + (p2 < h && p2 >= 15 && w > 6.6 * String(fmt(b.n2)).length + 4 ? inside(cx, y + p2 / 2 + 4, b.n2) : '')
            + '<text x="' + cx.toFixed(1) + '" y="' + (y - 5).toFixed(1) + '" text-anchor="middle" font-size="11.5" font-weight="600" fill="' + css('--text') + '">' + fmt(b.n) + '</text>'
            + '<text x="' + cx.toFixed(1) + '" y="' + (Y(0) + (b.logo ? 30 : 15)).toFixed(1) + '" text-anchor="middle" font-size="11" fill="' + (b.a2 ? css('--alert2') : css('--text')) + '">' + escX(cut(l1)) + '</text>';
          if (l2) inner += '<text x="' + cx.toFixed(1) + '" y="' + (Y(0) + (b.logo ? 42 : 27)).toFixed(1) + '" text-anchor="middle" font-size="10.5" fill="' + css('--dim') + '">' + escX(cut(l2)) + '</text>';
          if (rise(g, b)) inner += glow(bx, y, w, Math.max(1, Y(0) - y))
            + (y - 19 < 18 ? plus(cx + 3.6 * String(fmt(b.n)).length + 5, y - 5, rise(g, b)) : plus(cx, y - 19, rise(g, b), 'middle'));
          s += bar(b, inner);
          K.spots.set(g.name + '|' + b.label, { cx, w, y: y - 17 });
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
      note.textContent = 'Each reading group adds up to the same ' + fmt(d.readings) + ' readings, so one scale compares them all.' + (d.filtered ? ' Filtered: repeats and bursts that did not decode are left out, as they have no owner or type to go by.'
          : ' Repeats and did not decode count bursts' + (d.bursts ? ', out of ' + fmt(heardIn(d)) + ' bursts heard' : '') + '.') + ' Point at a bar for its count and share.'
        + (d.guessed > 0 ? ' For ' + fmt(d.guessed) + ' of them, from before the base station kept the two apart by the hour, the purple share is an estimate.' : '')
        + (d.from === 'hours' ? ' Counted in whole hours' + (d.filtered ? '' : ', readings and bursts both') + (d.start ? ' since ' + when(d.start) : '') + '.' : '')
        + (d.est ? ' From before the filters began, so a station\'s rain, level and battery are shared out by its usual mix' + (d.filtered.once ? ', and repeats are still in it' : '') + '.' : '')
        + (d.siftSince ? ' Counted since ' + when(d.siftSince) + ', when the filters began.' : '')
        + (d.since && !d.filtered ? ' Readings and bursts both counted since ' + when(d.since) + ', when this count began.' : '');
    }
    if (typeof redrawTracks === 'function') redrawTracks();
  }

  // Where a burst's bars are, for its track down to them (web/journey.js): on the
  // page, the middle, the width and a place just over the number of each. fate:
  // as in app.js. None while the chart shows a stretch of the past.
  window.kindsSpots = function (b, fate, hz) {
    const plot = document.getElementById('kinds-plot'), at = K.spots;
    if (!at || !plot || (typeof timeRange === 'function' && timeRange().zoomed)) return [];
    const R = plot.getBoundingClientRect(), keys = new Set(), one = (g, l, or) => { const k = [l].concat(or || []).map(x => g + '|' + x).find(x => at.has(x)); if (k) keys.add(k); };
    if (fate === 'rep') one('Not new', 'repeats');
    else if (fate === 'bad') one('Not new', 'did not decode');
    else if (fate === 'ok') {
      // Only a reading the filter buttons let through has bars to go to.
      const type = (k) => { const s = kindShort(k).s; return Sift.TYPES.includes(s) ? s : '?'; };
      const through = (w) => Sift.pass(S.filter, { key: Sift.keyOf(w.logo, w.owner), type: type(w.kind), proto: w.protocol === 'alert2' ? 'alert2' : 'alert', listed: w.listed, plant: w.plant, again: w.again });
      const who = burstWho(b).filter(through), ids = new Set(who.map(w => w.aid));
      for (const w of who) {
        one('Owner', w.owner ? shortOwner(w.owner) : NO_OWNER, w.owner ? 'others' : null);
        one('Protocol', w.protocol === 'alert2' ? 'ALERT2' : 'ALERT');
        one('Type', kindShort(w.kind).s, '?');
      }
      if (hz && who.length) one('Frequency (MHz)', freqText((hz / 1e6).toFixed(4)));
      for (const r of S.readings) {
        if (r.burstT !== b.t || (b.key && r.receiverKey && r.receiverKey !== b.key) || !ids.has(String(r.alert_id))) continue;
        const p = r.via || { how: 'unknown', via: [] };
        one('Came through', viaLabel(p), 'others');
      }
    }
    return [...keys].map(k => { const s = at.get(k); return { id: k, cx: R.left + s.cx, w: s.w, y: R.top + window.scrollY + s.y }; });
  };

  // Every burst heard: those of the receivers that see bursts, and each reading
  // from one that hands over readings alone (a serial receiver).
  function heardIn(d) { return (d.bursts || 0) + ((d.more && d.more.loose) || 0); }

  // The counts as they stand in the agent's status, to add what came in since the last answer.
  function tally() {
    const c = S.status && S.status.counts, m = S.status && S.status.meganet;
    return c && m ? { heard: (c.bursts || 0) + (c.loose || 0), undecoded: c.undecoded || 0, readings: c.readings || 0, alert: c.alert || 0, alert2: c.alert2 || 0,
      stored: m.accepted || 0, had: m.duplicates || 0, held: m.held || 0, refused: m.rejected || 0 } : null;
  }

  // The same stretch for the cards at the top (web/grid.js): its counts, live
  // between one answer and the next, and how to say it. null while counting.
  window.kindsNow = function () {
    // Every other tab shows the cards too, with nothing there to ask for the count.
    if (S.tab !== 'dash' && !document.hidden && Date.now() - K.at >= 30000) load();
    const d = K.data && (K.data.all || K.data);      // whatever the filter buttons leave out below
    if (!d) return null;
    const m = d.more || {}, pr = (k) => (d.protocols.find(p => p.label === k) || { n: 0 }).n, now = K.live && tally(), was = K.base;
    const n = { heard: heardIn(d), undecoded: d.failed || 0, readings: d.readings || 0, alert: pr('alert'), alert2: pr('alert2'),
      stored: m.stored || 0, had: m.had || 0, held: m.held || 0, refused: m.refused || 0 };
    const span = K.what.startsWith('the stretch ') ? K.what.slice(12) : 'in ' + K.what;   // short: a card is narrow
    // Counts that went down are a restarted agent's: nothing to add until the next answer.
    if (now && was) for (const k of Object.keys(n)) n[k] += Math.max(0, now[k] - was[k]);
    return Object.assign(n, { twice: m.twice || 0, twice2: m.twice2 || 0, broken: m.broken || 0,
      text: d.since ? 'since ' + when(d.since) : span, sentText: m.since || d.since ? 'since ' + when(m.since || d.since) : span });
  };

  // Which bars went up between two counts of the same window, and by how much.
  function rises(a, b) {
    const flat = (d) => { const m = new Map(); for (const g of groups(d)) for (const x of g.bars) m.set(g.name + '|' + x.label, x.n); return m; };
    const was = flat(a), by = new Map();
    for (const [k, n] of flat(b)) if (n > (was.get(k) || 0)) by.set(k, n - (was.get(k) || 0));
    if (!by.size) return null;
    const more = (k) => (b[k] || 0) - (a[k] || 0);
    // Purple when all of it was ALERT2: its readings, or a repeat of them.
    return { by, a2: by.has('Protocol|ALERT2') ? !by.has('Protocol|ALERT') : !by.has('Protocol|ALERT') && more('copies2') > 0 && more('copies2') >= more('copies') };
  }

  async function load(force, poked) {
    const r = typeof timeRange === 'function' ? timeRange() : { t0: Date.now() - 30 * 60000, t1: Date.now(), zoomed: false };
    const f = S.filter ? JSON.stringify(S.filter) : '', key = (r.zoomed ? Math.round(r.t0) + '-' + Math.round(r.t1) : S.win) + f;
    if (K.busy && key !== K.asked) K.again = true;      // a button pressed while the last answer was on its way
    if (K.busy || (!force && key === K.key && Date.now() - K.at < 30000)) return;
    K.busy = true; K.asked = key;
    try {
      const q = r.zoomed ? '?t0=' + Math.round(r.t0) + '&t1=' + Math.round(r.t1) : '?t0=' + Math.round(r.t0);
      const sifted = f ? '&f=' + encodeURIComponent(f) : '';
      const d = await api('/api/heard/kinds' + q + sifted);
      // Only a rise from a reading that just came in lights a bar: not the first
      // count, not a new window, and not the half-minute refresh after time away.
      K.up = poked && !document.hidden && K.data && key === K.key && Date.now() - K.at < 60000 ? rises(K.data, d) : null;
      K.data = d; K.key = key; K.at = Date.now();
      K.what = r.zoomed ? 'the stretch from ' + Charts.hhmm(d.t0) + ' to ' + Charts.hhmm(d.t1) : typeof WINDOWS !== 'undefined' && WINDOWS[S.win] ? WINDOWS[S.win].text : 'the last 30 min';
      K.live = d.now - d.t1 < 60000; K.base = tally();
      if (S.tab === 'dash') draw(); else { K.drawnW = 0; K.up = null; }
      if (typeof renderGrid === 'function') renderGrid();
    } catch (_) {} finally { K.busy = false; if (K.again) { K.again = false; load(true); } }
  }

  // Drawn with the rest of the overview: fetched when the window moves, or every half minute.
  window.renderKinds = function () {
    if (S.tab !== 'dash') return;
    const r = typeof timeRange === 'function' ? timeRange() : null;
    const key = (r && r.zoomed ? Math.round(r.t0) + '-' + Math.round(r.t1) : S.win) + (S.filter ? JSON.stringify(S.filter) : '');
    if (key !== K.key || Date.now() - K.at >= 30000) load(key !== K.key);
    else {
      const p = document.getElementById('kinds-plot'), size = p ? p.clientWidth : 0;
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
