'use strict';
// The burst journey (0.46): how far each burst has got, on its way from the air
// to Flood-Net. Four stages: Heard, Decoded, Waiting to be sent, Stored.
//
//   * Every row of the burst list has four lights, one a stage.
//   * The four cards that count them stand side by side (web/grid.js), and light
//     in a burst's own colour as it reaches each. So do ALERT and ALERT2 (0.50), whichever
//     the burst was: its +1 comes in the same colour. A repeat lights its card with no +1.
//   * On a wide screen each of the newest bursts has a track of its own, in the
//     colour and the lane it keeps as it ages: from its row straight up to the Heard card,
//     and down to its bars in Heard, by kind. Just under Heard it splits (0.49): a
//     branch turns off to the ALERT or the ALERT2 card, whichever the burst was, once
//     that is known. The line between the waterfall and the list (drawLeaders in
//     app.js) runs along the same lane.
//   * On a narrower screen, which has no tracks, the ALERT and ALERT2 cards have a dot
//     at their foot for each of those bursts, in its colour.
//
// Journey (lights, words, pathOf …) has no page in it, so its test can
// require() it; the drawing under it is the page's.

const Journey = (function () {
  // How many bursts have a colour, a lane and a track at once. One number: the
  // colours are --lead0 to --lead9 in style.css, so ten at most.
  const LANES = 10;
  const NAMES = ['heard', 'decoded', 'waiting to be sent', 'stored in Flood-Net'];

  // b: the burst; fate: what became of it (fateOf in app.js): 'ok' read, 'rep' a
  // repeat, 'a2' an ALERT2 frame with no new reading, 'bad' nothing decoded,
  // 'wait' still decoding. → four of 'on' | 'off' (not yet) | 'bad' | 'none'
  // (does not go that far).
  function lights(b, fate) {
    if (fate === 'wait') return ['on', 'off', 'off', 'off'];
    if (fate === 'bad') return ['on', 'bad', 'none', 'none'];
    const s = b.send;
    if (!s || !s.q) return ['on', 'on', 'none', 'none'];
    const done = (s.st || 0) + (s.rf || 0) + (s.hd || 0) >= s.q;
    // Set aside as noise: Flood-Net has it, apart from the rest, so not stored.
    return ['on', 'on', 'on', !done ? 'off' : s.rf ? 'bad' : s.st ? 'on' : 'none'];
  }

  // The same in words, for whoever points at the row.
  function words(b, fate) {
    if (fate === 'wait') return 'Heard, decoding now';
    if (fate === 'bad') return 'Heard, but did not decode, so nothing to send';
    if (fate === 'rep') return 'Heard and decoded: a repeat of a reading already heard, so nothing new to send';
    if (fate === 'a2' && !(b.send && b.send.q)) return 'Heard and decoded: ALERT2 with no new reading in it, so nothing to send';
    const s = b.send, n = s ? s.q : 0, r = (k) => k + (k === 1 ? ' reading' : ' readings');
    if (!n) return 'Heard and decoded; kept on this Pi, as sending to Flood-Net is off for it';
    const st = s.st || 0, rf = s.rf || 0, hd = s.hd || 0;
    if (st + rf + hd < n) return 'Heard, decoded, ' + (st ? st + ' of ' + r(n) + ' stored in Flood-Net, the rest waiting' : r(n) + ' waiting to be sent');
    if (rf) return 'Heard, decoded and sent: Flood-Net refused ' + (rf === n ? (n === 1 ? 'it' : 'them') : rf + ' of ' + r(n));
    if (hd) return 'Heard, decoded and sent: Flood-Net set ' + (hd === n ? (n === 1 ? 'it' : 'them') : hd + ' of ' + r(n)) + ' aside as noise, because of the transmitter ' + (hd === 1 ? 'it' : 'they') + ' came through';
    return 'Heard, decoded, sent, and stored in Flood-Net' + (n > 1 ? ' (' + r(n) + ')' : '');
  }

  // A path through points, its corners rounded by r at most.
  function pathOf(pts, r) {
    const f = (v) => String(Math.round(v * 10) / 10), at = (p) => f(p[0]) + ' ' + f(p[1]);
    const P = pts.filter((p, i) => !i || Math.abs(p[0] - pts[i - 1][0]) + Math.abs(p[1] - pts[i - 1][1]) > 0.05);
    let d = 'M' + at(P[0]);
    for (let i = 1; i < P.length - 1; i++) {
      const a = P[i - 1], p = P[i], b = P[i + 1], la = Math.hypot(p[0] - a[0], p[1] - a[1]), lb = Math.hypot(b[0] - p[0], b[1] - p[1]), q = Math.min(r, la / 2, lb / 2);
      d += ' L' + at([p[0] + (a[0] - p[0]) * q / la, p[1] + (a[1] - p[1]) * q / la]) + ' Q' + at(p) + ' ' + at([p[0] + (b[0] - p[0]) * q / lb, p[1] + (b[1] - p[1]) * q / lb]);
    }
    return P.length > 1 ? d + ' L' + at(P[P.length - 1]) : d;
  }

  // Up to the Heard card: from (x, y) straight to the card's foot. The card is
  // over the lanes at every width that has tracks (style.css, .strip).
  // g: { foot: the card's foot }
  function up(x, y, g) { return [[x, y], [x, g.foot + 1]]; }

  // Which of the two protocols a burst was: [], ['ALERT'], ['ALERT2'], or both in
  // one burst. who: its readings (burstWho in board.js); read: what the agent said
  // it came to. A repeat has no new reading but its protocol is known; a burst still
  // decoding, or that did not decode, has none, and none is guessed.
  function protos(who, read) {
    const r = read || {}, has = (p) => (who || []).some(w => w.protocol === p);
    const a1 = has('alert') || r.copies > 0, a2 = has('alert2') || r.a2repeats > 0 || !!(r.alert2 && r.decoded);
    return [a1 && 'ALERT', a2 && 'ALERT2'].filter(Boolean);
  }

  // The branch off it, to a card on the left of Heard: up the lane, along the
  // lane's own level under the cards, then up to its place at the card's foot. The
  // lane nearest that card has the highest level and the place furthest from it, so
  // the branches to one card never cross each other's ends.
  // s: { cx } the card's middle; g: { foot, pitch }
  const SPOT = 8;
  function side(j, x, y, s, g) {
    const by = g.foot + 10 + j * g.pitch, bx = s.cx + ((LANES - 1) / 2 - j) * SPOT;
    return [[x, y], [x, by], [bx, by], [bx, g.foot + 1]];
  }

  // How much of what a card is owed a burst brings with it: its own readings of that
  // protocol, but no more than the count went up by (a repeat's did not), and all of it
  // when the burst does not say which readings were its own.
  function share(owed, who, p) {
    const n = (who || []).filter(w => w.protocol === p.toLowerCase()).length;
    return Math.min(owed || 0, n || owed || 0);
  }

  // Down to one bar: along the lane's own level under the cards, then to its
  // place over the bar. s: { cx, w, y } the bar's middle, width and top.
  function down(j, x, y, s, g) {
    const by = g.top + 5 + j * g.pitch, bx = s.cx + (j - (LANES - 1) / 2) * Math.min(4.4, (s.w - 6) / LANES);
    return [[x, y], [x, by], [bx, by], [bx, s.y]];
  }

  return { LANES, NAMES, lights, words, pathOf, protos, share, up, side, down };
})();
if (typeof module === 'object' && module.exports) module.exports = Journey;

if (typeof window !== 'undefined') (function () {
  const $1 = (q) => document.querySelector(q);
  const still = () => KIOSK || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cardOf = (k) => $1('#strip .stat[data-k="' + k + '"]');
  const CARDS = ['Heard', 'Decoded', 'Waiting to send', 'Stored in Flood-Net'];
  const STRIP = 3;          // px between lanes where they run across, under the number cards and under the Radio card
  const T = { svg: null, dots: null, els: new Map(), next: new Map(), last: null };

  // Whether there is room for tracks: the Radio card right under the number
  // cards, with its close-up, on a wide screen.
  window.tracksOn = function () {
    const r = $1('#radio'), z = $1('#wfz');
    return !!(S.tab === 'dash' && r && !r.hidden && z && !z.hidden && $1('#kinds-card') && window.matchMedia('(min-width: 1600px)').matches);
  };
  // The lanes' room beside the waterfall, and the strip below the cards, are there only with the tracks (style.css, .tracks).
  window.tracksRoom = function () {
    const on = window.tracksOn(), c = document.documentElement.classList;
    if (c.contains('tracks') !== on) c.toggle('tracks', on);
    if (!on && T.svg) { T.svg.remove(); T.dots.remove(); T.svg = T.dots = T.last = null; T.els.clear(); }
    return on;
  };
  const pitch = () => (window.innerWidth >= 2000 ? 4.4 : 3.5);
  // Where lane j runs, across from the waterfall's right edge.
  window.laneX = (right, j) => right + 9 + j * pitch();

  function layers() {
    if (T.svg) return;
    T.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    T.svg.id = 'tracks'; T.svg.setAttribute('aria-hidden', 'true');
    T.dots = document.createElement('div'); T.dots.id = 'track-dots'; T.dots.setAttribute('aria-hidden', 'true');
    document.body.append(T.svg, T.dots);
  }

  // One burst's way in one direction: faint along its length, strong at each end,
  // where a dot sits. ways: its branches, all from the same place, as one shape,
  // so that the part they share is no stronger than the rest. Kept from one
  // drawing to the next, and written only when it has moved.
  function shape(g, id, ways) {
    const d = ways.map(w => Journey.pathOf(w, 5)).join(' ');
    let q = g['_' + id];
    if (!q) {
      q = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      q.innerHTML = '<path class="ln"/><path class="c2"/><path class="c1"/><path class="dt"/>';
      g.appendChild(q); g['_' + id] = q;
    }
    if (q._d === d) return;
    q._d = d;
    const ends = ways.map(w => { const e = w[w.length - 1], from = w[w.length - 2][1]; return [e[0], e[1], from > e[1] ? 1 : -1, Math.abs(from - e[1])]; }), f = (v) => v.toFixed(1);
    const tail = (n) => ends.map(e => 'M' + f(e[0]) + ' ' + f(e[1]) + 'v' + f(e[2] * Math.min(n, e[3]))).join('');
    const [ln, c2, c1, dt] = q.children;
    ln.setAttribute('d', d); c2.setAttribute('d', tail(15)); c1.setAttribute('d', tail(8)); dt.setAttribute('d', tail(0.01));
  }

  // The tracks of the bursts that have a line between the waterfall and the list.
  // rows: [{ b, li: its row, lane, fate, hz, y: its row's middle, on the page }].
  // A track starts at the row, not at the dot, which moves with the waterfall:
  // so nothing here changes until the list does.
  window.drawTracks = function (rows, laneRight) {
    if (!window.tracksOn()) return;
    const heard = cardOf('Heard'), kinds = $1('#kinds-card'), duo = $1('.duo');
    if (!heard || !kinds || !duo) return;
    layers();
    T.last = [rows, laneRight];
    const H = heard.getBoundingClientRect(), D = duo.getBoundingClientRect(), K = kinds.getBoundingClientRect(), sy = window.scrollY;
    const w = String(document.documentElement.clientWidth), h = String(Math.ceil(K.bottom + sy));
    if (T.svg.getAttribute('width') !== w) T.svg.setAttribute('width', w);
    if (T.svg.getAttribute('height') !== h) T.svg.setAttribute('height', h);
    // The two protocols' cards, where they stand beside Heard in its row.
    const sides = {};
    for (const p of ['ALERT', 'ALERT2']) { const q = cardOf(p), Q = q && q.getBoundingClientRect(); if (Q && Math.abs(Q.top - H.top) < 2) sides[p] = { cx: Math.round(Q.left + Q.width / 2) }; }
    const gu = { foot: H.bottom + sy + 1, pitch: STRIP }, gd = { top: D.bottom + sy, pitch: STRIP };
    const seen = new Set();
    for (const r of rows) {
      const k = CloseUp.key(r.b), x = window.laneX(laneRight, r.lane);
      let g = T.els.get(k);
      if (!g) {
        const young = !still() && Date.now() - r.b.t < 6000;
        g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.setAttribute('class', 'trk' + (young ? ' fresh' : ''));
        if (young) setTimeout(() => g.classList.remove('fresh'), 4500);
        g.style.setProperty('--c', 'var(--lead' + r.lane + ')');
        T.svg.appendChild(g); T.els.set(k, g);
      }
      seen.add(k);
      if (g.dataset.li !== r.li) g.dataset.li = r.li;
      g._sides = Journey.protos(burstWho(r.b), r.b.read).filter(p => sides[p]).map(p => Journey.side(r.lane, x, r.y, sides[p], gu));
      g._ways = [Journey.up(x, r.y, gu)].concat(g._sides);
      shape(g, 'up', g._ways);
      const down = r.fate === 'wait' || typeof kindsSpots !== 'function' ? [] : kindsSpots(r.b, r.fate, r.hz).map(s => Journey.down(r.lane, x, r.y, s, gd));
      g._downs = down;
      if (down.length) shape(g, 'dn', down);
      else if (g._dn) { g._dn.remove(); g._dn = null; }
    }
    for (const [k, g] of T.els) if (!seen.has(k)) { T.els.delete(k); g.classList.add('gone'); setTimeout(() => g.remove(), still() ? 0 : 700); }
    window.lightTracks(S.leadOn);
  };
  // The bars moved (web/kinds.js): the same bursts, to where the bars are now.
  window.redrawTracks = () => { if (T.last && T.svg) window.drawTracks(T.last[0], T.last[1]); };
  // Light the track of the burst on that row of the list, or none.
  window.lightTracks = function (li) {
    if (!T.svg) return;
    let any = false;
    for (const g of T.els.values()) { const on = li != null && g.dataset.li === String(li); g.classList.toggle('on', on); any = any || on; }
    T.svg.classList.toggle('lit', any);
  };

  // ── a burst on its way ────────────────────────────────────────────────────

  const colourOf = (b) => { const n = S.leadCols && S.leadCols.get(CloseUp.key(b)); return n == null ? 'var(--text)' : 'var(--lead' + n + ')'; };
  function lightCard(i, c) { light(cardOf(CARDS[i]), c); }
  function light(el, c) {
    if (!el || document.hidden) return;
    flare(el, 'jglow');
    const g = el.querySelector(':scope > .jglow');
    if (!g) return;
    g.style.setProperty('--c', c);
    // The Pi's own screen: lit, then out, with no fade to draw.
    if (KIOSK) setTimeout(() => g.remove(), 1200);
  }
  const looseNow = () => (S.status && S.status.counts && S.status.counts.loose) || 0;
  // The ALERT or ALERT2 card's count went up (web/board.js): the burst that did it is
  // on its way, and brings the light and the +1 with it. false for a reading that came
  // with no burst (a radio that hands over only the words), and away from the
  // Overview, where no burst has a colour: the card shows those at once, in white.
  // What no burst comes for is dropped, not shown late.
  window.cardOwed = function (el, n) {
    if (S.tab !== 'dash' || (T.loose != null && looseNow() > T.loose)) return false;
    el._owed = (el._owed || 0) + n;
    clearTimeout(el._owedT); el._owedT = setTimeout(() => { el._owed = 0; }, 8000);
    return true;
  };
  function lightProto(p, b, c) {
    const el = cardOf(p);
    if (!el || document.hidden) return;
    const n = Journey.share(el._owed, burstWho(b), p);
    light(el, c);
    if (!n) return;
    el._owed -= n;
    flare(el, 'splus', '+' + n.toLocaleString('en-AU'));
    el.querySelector(':scope > .splus').style.setProperty('--c', c);
  }
  // A dot along a path of the page, once.
  function ride(pts, c, ms) {
    if (still() || !T.dots || T.dots.childElementCount > 40 || !pts || pts.length < 2) return;
    const d = document.createElement('i');
    d.style.setProperty('--c', c); d.style.offsetPath = 'path("' + Journey.pathOf(pts, 5) + '")';
    T.dots.appendChild(d);
    const a = d.animate([{ offsetDistance: '0%', opacity: 1 }, { offsetDistance: '92%', opacity: 1 }, { offsetDistance: '100%', opacity: 0 }], { duration: ms, easing: 'cubic-bezier(.45,.05,.35,1)' });
    a.onfinish = a.oncancel = () => d.remove();
  }
  // From one card to the next, along the row's foot, while they stand side by
  // side. g: the burst's track, where it has one: the first hop starts where that ends.
  function hop(i, c, g) {
    const a = cardOf(CARDS[i]), b = cardOf(CARDS[i + 1]);
    if (!a || !b) return;
    const A = a.getBoundingClientRect(), B = b.getBoundingClientRect(), sy = window.scrollY;
    if (Math.abs(A.top - B.top) > 2 || !T.dots) return;
    const y = A.bottom + sy - 5;
    ride([[g ? g._ways[0][1][0] : A.left + A.width / 2, y], [B.left + B.width / 2, y]], c, 620);
  }
  // One stage after another for each burst: a stage starts when the one before it
  // has been shown, however quickly the Pi got through them.
  const pause = (ms) => new Promise(r => setTimeout(r, ms));
  function then(b, go) {
    const k = CloseUp.key(b), was = T.next.get(k) || Promise.resolve();
    const p = was.then(() => (S.tab === 'dash' && !document.hidden ? go() : null)).catch(() => {}).then(() => { if (T.next.get(k) === p) T.next.delete(k); });
    T.next.set(k, p);
  }
  window.journeyStep = function (kind, b) {
    if (S.tab !== 'dash' || document.hidden) return;
    const track = () => T.els.get(CloseUp.key(b)), stops = b.read && !b.read.decoded && !b.read.shadows;
    if (kind === 'heard') then(b, async () => {
      // Its dot, and with it its colour, comes with the waterfall's next line.
      for (let i = 0; i < 14 && !(S.leadCols && S.leadCols.has(CloseUp.key(b))); i++) await pause(150);
      const g = track();
      if (g && !still()) { ride(g._ways[0], colourOf(b), 750); await pause(700); }
      lightCard(0, colourOf(b)); await pause(250);
    });
    else if (kind === 'decoded' && !stops) then(b, async () => {
      renderCharts(true);
      const c = colourOf(b), g = track();
      if (g) { for (const p of g._downs) ride(p, c, 950); for (const p of g._sides) ride(p.slice(1), c, 800); }
      // As its dot gets there, or, with no branch to ride, along with Decoded.
      const ps = Journey.protos(burstWho(b), b.read), late = g && g._sides.length && !still() ? 740 : 560;
      setTimeout(() => { for (const p of ps) lightProto(p, b, c); }, late);
      hop(0, c, g); await pause(560); lightCard(1, c); await pause(250);
      if (!b.send || !b.send.q) return;
      hop(1, c); await pause(560); lightCard(2, c); waitingDots(); await pause(250);
    });
    else if (kind === 'sent') then(b, async () => {
      const c = colourOf(b);
      waitingDots();
      if (!b.send.st && !b.send.rf) return;       // all of it set aside as noise
      hop(2, c); await pause(560);
      if (b.send.st && !b.send.rf) lightCard(3, c);
    });
  };
  // On the Waiting card, a dot for each coloured burst that is waiting now; with no
  // tracks to branch, one on ALERT or ALERT2 for each that was that.
  function waitingDots() {
    T.loose = looseNow();       // the cards have been written (renderGrid in board.js)
    const coloured = S.leadCols ? S.bursts.slice(0, 60).filter(b => S.leadCols.has(CloseUp.key(b))) : [];
    dotsOn('Waiting to send', coloured.filter(b => b.send && (b.send.st || 0) + (b.send.rf || 0) < b.send.q));
    const of = window.tracksOn() ? [] : coloured.map(b => [b, Journey.protos(burstWho(b), b.read)]);
    for (const p of ['ALERT', 'ALERT2']) dotsOn(p, of.filter(x => x[1].includes(p)).map(x => x[0]));
  }
  function dotsOn(k, bursts) {
    const el = cardOf(k);
    if (!el) return;
    let r = el.querySelector(':scope > .jrest');
    if (!r) { r = document.createElement('span'); r.className = 'jrest'; r.setAttribute('aria-hidden', 'true'); el.appendChild(r); }
    setHtml(r, bursts.slice(0, Journey.LANES).map(b => '<i style="--c:' + colourOf(b) + '"></i>').join(''));
  }
  window.waitingDots = waitingDots;
})();
