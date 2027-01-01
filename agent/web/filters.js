'use strict';
// This Pi's filter buttons (0.52): which readings the Readings chart and Heard,
// by kind count. An owner's logo each for the ones heard most, the rest behind
// "+"; the flood sensors alone; rain, level, battery and the rest; ALERT and
// ALERT2; the stations in Flood-Net's list alone; and a reading heard twice
// counted once. The rule is web/sift.js, the counting lib/sift.js. What is
// picked is remembered in this browser (S.filter, null for everything).

const Filters = (function () {
  const SHOWN = 8;            // owners with a button of their own in the row
  const TYPES = [['RN', 'Rain', 'Rain readings'], ['WL', 'Level', 'Water level readings'], ['BT', 'Battery', 'Battery voltages'],
    ['?', 'Other', 'Everything else: flow, volume, gas, and addresses Flood-Net does not know']];
  const PROTOS = [['alert', 'ALERT', 'Legacy ALERT readings'], ['alert2', 'ALERT2', 'ALERT2 readings']];
  const ONLY = [['flood', 'Flood sensors only', 'Only rain, water level and battery readings from stations in Flood-Net\'s list, and no pumping plant: leaves out pump stations, pits, flow and volume meters, and addresses nobody has listed'],
    ['listed', 'Listed only', 'Only stations in Flood-Net\'s list'], ['once', 'Count once', 'A reading heard twice, straight and through a repeater, or through two, counts once']];
  const F = { owners: [], open: false, at: 0, html: '' };

  const key = () => (S.filter ? JSON.stringify(S.filter) : '');
  const name = (o) => { if (!o.key) return 'No owner on record'; const n = o.names.find(x => !x.includes(' / ')) || o.names[0] || o.key; return n.split(' / ')[0]; };
  // Two or three letters for an owner Flood-Net has no logo of.
  function initials(o) {
    const w = name(o).split(/[^A-Za-z0-9]+/).filter(x => x && !/^(city|regional|shire|council|of|and|the|pty|ltd)$/i.test(x));
    return (w.length > 1 ? w.slice(0, 3).map(x => x[0]).join('') : (w[0] || '?').slice(0, 3)).toUpperCase();
  }
  const inRow = () => { const t = F.owners.filter(o => o.key).slice(0, SHOWN); return t.concat(F.owners.filter(o => !o.key)); };
  const rest = () => { const r = new Set(inRow()); return F.owners.filter(o => !r.has(o)); };

  function set(f) {
    S.filter = Sift.tidy(f);
    try { if (S.filter) localStorage.setItem('rpi-alert.filter', key()); else localStorage.removeItem('rpi-alert.filter'); } catch (_) {}
    draw();
    if (typeof renderKinds === 'function') renderKinds();
    loadSifted();
  }
  const copy = () => { const f = S.filter || {}; return Object.assign({}, f, { own: Object.assign({}, f.own), off: (f.off || []).slice() }); };

  function act(what, v) {
    const f = copy();
    if (what === 'all') { f.own = {}; f.rest = 1; }
    else if (what === 'none') { f.own = {}; f.rest = 0; }
    else if (what === 'own') f.own[v] = Sift.ownerOn(S.filter, v) ? 0 : 1;
    else if (what === 'rest') {
      const on = !rest().every(o => Sift.ownerOn(S.filter, o.key));
      f.own = {};
      for (const o of inRow()) f.own[o.key] = Sift.ownerOn(S.filter, o.key) ? 1 : 0;
      f.rest = on ? 1 : 0;
    } else if (what === 'off') f.off = f.off.includes(v) ? f.off.filter(x => x !== v) : f.off.concat(v);
    else if (what === 'only') { if (f[v]) delete f[v]; else f[v] = 1; }
    set(f);
  }

  // What is filtered, in words, for the sign's tip.
  function words() {
    const f = S.filter, out = [];
    if (!f) return '';
    const on = F.owners.filter(o => Sift.ownerOn(f, o.key)), off = F.owners.filter(o => !Sift.ownerOn(f, o.key)), few = (l) => l.slice(0, 5).map(name).join(', ') + (l.length > 5 ? ' and ' + (l.length - 5) + ' more' : '');
    if (f.own || f.rest === 0) out.push(!on.length ? 'every owner off' : on.length <= off.length ? 'owners: ' + few(on) : 'without ' + few(off));
    if (f.flood) out.push('flood sensors only');
    if (f.off) out.push('without ' + f.off.map(x => (TYPES.concat(PROTOS).find(t => t[0] === x) || [])[1]).join(', '));
    if (f.listed) out.push('listed stations only');
    if (f.once) out.push('each reading once');
    return out.join('; ');
  }

  const face = (o) => (!o.key ? '<span class="sf-in">?</span>' : o.logo ? '<img src="/owners/' + encodeURIComponent(o.logo) + '.webp" alt="" decoding="async">' : '<span class="sf-in">' + esc(initials(o)) + '</span>');
  function ownBtn(o, named) {
    const on = Sift.ownerOn(S.filter, o.key), t = name(o), more = o.names.filter(x => x !== t);
    const tip = t + (o.key ? '' : ': the station is not in Flood-Net\'s list, or is there with no owner') + (more.length ? '\nalso ' + more.slice(0, 4).join(', ') + (more.length > 4 ? ' and ' + (more.length - 4) + ' more' : '') : '')
      + '\n' + o.n.toLocaleString('en-AU') + ' readings in the last day\n' + (on ? 'Counted. Press to leave out.' : 'Left out. Press to count.');
    return '<button type="button" class="sf-o" data-sf="own" data-v="' + esc(o.key) + '" aria-pressed="' + on + '" aria-label="' + esc(t) + '" title="' + esc(tip) + '">' + face(o) + (named ? '<span>' + esc(window.shortOwner ? shortOwner(t) : t) + '</span>' : '') + '</button>';
  }
  const btn = (what, v, label, on, tip) => '<button type="button" data-sf="' + what + '" data-v="' + esc(v) + '" aria-pressed="' + on + '" title="' + esc(tip) + '">' + esc(label) + '</button>';

  function draw() {
    const own = $('#sf-own'), kind = $('#sf-kind'), pop = $('#sf-pop');
    if (!own || !kind || !pop) return;
    const f = S.filter, R = rest(), nOn = R.filter(o => Sift.ownerOn(f, o.key)).length;
    const html = [
      F.owners.length ? '<div class="seg"><button type="button" data-sf="all" title="Count every owner">All</button><button type="button" data-sf="none" title="Leave every owner out, then press the ones to count">None</button></div>'
        + '<div class="sf-os">' + inRow().map(o => ownBtn(o)).join('')
        + (R.length ? '<button type="button" class="sf-more" data-sf="open" aria-expanded="' + F.open + '" title="' + R.length + ' more owners heard in the last day, ' + nOn + ' of them counted. Press to pick from them.">' + (nOn && nOn < R.length ? nOn + '/' : nOn ? '+' : '0/') + R.length + '</button>' : '') + '</div>' : '',
      btn('only', 'flood', ONLY[0][1], !!(f && f.flood), ONLY[0][2])
        + '<div class="seg" role="group" aria-label="What is measured">' + TYPES.map(([k, l, t]) => btn('off', k, l, Sift.on(f, k), t)).join('') + '</div>'
        + '<div class="seg" role="group" aria-label="Protocol">' + PROTOS.map(([k, l, t]) => btn('off', k, l, Sift.on(f, k), t)).join('') + '</div>'
        + ONLY.slice(1).map(([k, l, t]) => btn('only', k, l, !!(f && f[k]), t)).join(''),
      F.open ? '<div class="sf-ph"><b>Other owners</b> ' + btn('rest', '', nOn === R.length ? 'Leave all out' : 'Count all', nOn === R.length, 'The ' + R.length + ' owners here together') + '<button type="button" class="ghost small" data-sf="open">Close</button></div><div class="sf-pl">' + R.map(o => ownBtn(o, true)).join('') + '</div>' : '',
    ];
    const text = html.join('\u0001');
    if (text !== F.html) {
      // The button pressed keeps the focus through its redraw.
      const at = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.sf ? [document.activeElement.dataset.sf, document.activeElement.dataset.v, document.activeElement.closest('#sf-pop') ? pop : null] : null;
      const scroll = pop.querySelector('.sf-pl') ? pop.querySelector('.sf-pl').scrollTop : 0;
      F.html = text;
      own.innerHTML = html[0]; kind.innerHTML = html[1]; pop.innerHTML = html[2];
      pop.hidden = !F.open;
      if (F.open) pop.querySelector('.sf-pl').scrollTop = scroll;
      if (at) { const b = [...(at[2] || document).querySelectorAll('[data-sf]')].find(x => x.dataset.sf === at[0] && x.dataset.v === at[1]); if (b) b.focus({ preventScroll: true }); }
    }
    // The sign takes the busy cores' place (the Health lane says them too), so the buttons stay where they are.
    const now = $('#pi-now'); if (now) now.hidden = !!f;
    $$('.sf-sign').forEach(b => { b.hidden = !f; b.title = f ? 'Counting ' + words() + '. Press to count everything again.' : ''; });
  }

  // The owners to offer. The order stays as the page first had it, so a button
  // is never somewhere else when reached for.
  async function load() {
    if (Date.now() - F.at < 10 * 60000) return;
    F.at = Date.now();
    try {
      const d = await api('/api/heard/owners'), now = new Map(d.owners.map(o => [o.key, o])), had = new Set(F.owners.map(o => o.key));
      F.owners = F.owners.map(o => now.get(o.key) || Object.assign({}, o, { n: 0 })).concat(d.owners.filter(o => !had.has(o.key)));
      // Early on there is little to order by: settle it while there is less than a few hundred.
      if (d.owners.reduce((a, o) => a + o.n, 0) < 300 && !F.open) F.owners = d.owners;
      if (!F.owners.length) F.at = Date.now() - 9.5 * 60000;
      draw();
    } catch (_) { F.at = Date.now() - 9.5 * 60000; }
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest ? e.target : null, b = t && t.closest('[data-sf]');
    if (b) { if (b.dataset.sf === 'open') { F.open = !F.open; draw(); } else if (b.dataset.sf === 'clear') set(null); else act(b.dataset.sf, b.dataset.v); }
    else if (F.open && t && !t.closest('#sf-pop')) { F.open = false; draw(); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && F.open) { F.open = false; draw(); } });

  try { S.filter = Sift.parse(localStorage.getItem('rpi-alert.filter')); } catch (_) { S.filter = null; }
  return { draw, load, set, key, words, initials };
})();
Filters.draw();
if (S.filter) loadSifted();
