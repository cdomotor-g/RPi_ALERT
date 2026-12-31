'use strict';
// The cells of the grid at the top of every page (0.40): what each says, from
// the agent's status. The strip that stood there and the number cards beside
// the radio are one grid now, and two that said the same thing are one cell:
//
//   a burst's journey (0.46), one stage after the other, side by side:  Heard
//     (the bursts, and the receivers that hear them) · Decoded (the readings
//     that came out) · Waiting to send · Stored in Flood-Net
//     (with how the sending is going, and the last post)
//   what they are and where the names come from:  Station list (how the last
//     download of it went, and when) · ALERT · ALERT2, which style.css puts before Heard where
//     the grid is seven across, so Heard is right over the bursts' tracks
//   how this base station is doing:  Version (the release, its date, whether a
//     newer one is out, how updates arrive, how the last one went) · This Pi ·
//     Temperature · Power · Clock · Location · Also
//
// Loaded by web/index.html as the global TopGrid (web/board.js draws it), and
// with require() by its test.
//
// The counts of Heard, Decoded, Stored, ALERT and ALERT2 (0.47) cover the same
// stretch as the chart under them, Heard by kind, and come from the same answer
// (win, web/kinds.js kindsNow): they go down as well as up.
//
//   TopGrid.cells(status, { win, upd, newest, authed, receivers, burstT, now, ago, day, at, states })
//     → [{ k: its name, v: the big words, side: small words beside them, sub: the line under,
//          now: a word or two in the state's colour, at the start of sub, st: 'ok' | 'warn' | 'bad' | '', tip, icon, cls,
//          n: a count (the cell glows when it goes up), j: a stage of the journey (web/journey.js
//          lights it, in the burst's own colour, so it does not glow by itself as well),
//          own: (0.50) the same for ALERT and ALERT2: the burst lights it and brings its +1, when it gets there,
//          pulse: (the icon rings when this changes; 'minute': once a minute too), turn: (the icon turns over when this goes down) }]

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TopGrid = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const MIN = 60 * 1000;
  const pct = (n, of) => (of > 0 ? Math.round(n / of * 100) + '% of readings' : 'none yet');
  const num = (n) => Number(n || 0).toLocaleString('en-AU');

  // How the sending is going, for the foot of the Stored card: its colour, a
  // word or two, and what goes with them.
  function sending(s, x) {
    const m = s.meganet || {}, tr = s.tokenRequest || {};
    const since = m.lastOkAt ? x.now - m.lastOkAt : null, post = since != null ? 'last post ' + x.ago(since) : 'nothing posted yet';
    const [st, now, rest] = tr.state === 'pending' ? ['warn', 'Waiting for approval', 'code ' + tr.code]
      : !m.tokenSet ? ['warn', 'No token', 'readings are kept here'] : m.tokenRefused ? ['bad', 'Not sending', 'the token was refused']
      : !m.enabled ? ['warn', 'Not sending', 'switched off'] : m.lastError ? ['warn', 'Retrying', post] : [since > 30 * MIN ? 'warn' : 'ok', 'Sending', post];
    return { st, now, rest, tip: '\nSending: ' + now.toLowerCase() + ', ' + rest + '.' + (m.label ? '\nThis Pi posts as \u201c' + m.label + '\u201d.' : '') + (m.lastError ? '\nLast error: ' + m.lastError : '') };
  }

  // The list of stations and ALERT2 IDs the names come from (lib/stations.js):
  // how the last try at it went, and when. An hourly check that finds nothing
  // new leaves the download's own time standing, and is said under it.
  function stationList(s, x) {
    const g = s.stations || {}, t = g.last, ms = (v) => (v ? Date.parse(v) : 0), n = g.count || 0, got = ms(g.builtAt), next = ms(g.nextAt), old = x.now - got > 48 * 60 * MIN;
    const many = num(n) + ' stations', c = { k: 'Station list', icon: 'list', pulse: t ? t.at : 0,
      tip: 'The list of stations and ALERT2 IDs that the names on this page come from. This Pi asks Flood-Net about once an hour whether it has changed, downloads it when it has, and at least once a day.' };
    if (g.busy) Object.assign(c, { v: 'Downloading', side: 'under way now', sub: n ? many + ' held until it is in' : 'the first one', st: 'ok' });
    else if (t && !t.ok) Object.assign(c, { v: 'Failed', st: n && !old ? 'warn' : 'bad', side: x.at(ms(t.at)) + (next > x.now ? ' · next try ' + x.at(next) : ''),
      sub: (t.what === 'download' ? 'the download broke off' : 'could not reach Flood-Net') + ' · ' + (n ? 'using the list from ' + x.at(got) : 'no list yet, so no names') });
    else if (!n) Object.assign(c, { v: 'Not yet', side: 'none downloaded', sub: 'stations show as numbers until it is', st: 'warn' });
    else if (!g.live) Object.assign(c, { v: 'Older copy', side: x.at(got), sub: many + ' from the website · could not reach Flood-Net', st: 'warn' });
    else Object.assign(c, { v: 'Downloaded', side: x.at(got), st: old ? 'warn' : 'ok',
      sub: many + ' · ' + (!t ? 'not checked since the restart' : ms(t.at) - got < MIN ? 'checked every hour' : 'checked ' + x.ago(x.now - ms(t.at)) + ', no change') });
    if (n) c.tip += '\nIn use: ' + many + (g.live ? ', from Flood-Net\'s database, downloaded ' + x.at(got) + '.' : ', from the website\'s copy, which can be a week or more behind.');
    if (t) c.tip += '\nLast try: ' + x.at(ms(t.at)) + ', ' + (!t.ok ? 'failed' + (t.error ? ' (' + t.error + ')' : '') : t.what === 'check' ? 'nothing new, so nothing to download' : 'downloaded') + '.';
    if (next > x.now) c.tip += '\nNext try: ' + x.at(next) + '.';
    return c;
  }

  // Amber from 50 readings kept here (about two minutes of a busy network),
  // red from 500 (Flood-Net out of reach for a while).
  function waiting(s) {
    const m = s.meganet || {}, hold = m.waitingForClock || 0, n = (m.queued || 0) + hold;
    return { k: 'Waiting to send', j: 3, v: num(n), icon: 'wait', turn: n, st: n >= 500 ? 'bad' : n >= 50 ? 'warn' : 'ok',
      side: hold ? hold + ' wait for the clock' : '', sub: n ? 'kept here until Flood-Net takes them' : 'nothing waiting',
      tip: 'A burst\'s journey, 3 of 4: waiting. Readings kept on this Pi that have not reached Flood-Net yet: sent once it can be reached, and once the clock is set. Amber from 50, red from 500.' };
  }

  function version(s, x) {
    const u = x.upd, l = u && u.last, failed = !!l && (l.state === 'failed' || l.state === 'rolled-back'), nw = x.newest;
    const at = s.release && s.release.at ? s.release.at : null;
    const when = l ? x.ago(x.now - l.at * 1000) : '';
    const how = u && u.available ? (u.auto ? 'installs nightly' : 'installed by hand') : '';
    const last = failed ? 'last one failed ' + when : l ? ((x.states && x.states[l.state]) || l.state).toLowerCase() + ' ' + when : '';
    // Whether a newer one is out is asked once somebody is logged in: updates are behind the login.
    const news = nw ? (nw.newer ? nw.version + ' is out' : 'the newest') : x.authed ? 'newest not checked yet' : 'log in to check for a newer one';
    return { k: 'Version', v: s.version || '—', icon: 'release', pulse: 'minute', st: failed ? 'bad' : nw && nw.newer ? 'warn' : nw ? 'ok' : '',
      side: at ? 'released ' + x.day(at) : 'release date not known yet', sub: [news, how, last].filter(Boolean).join(' · '),
      tip: 'The RPi ALERT release this Pi runs' + (at ? ' and the day it came out (the release\'s own date, not the day it was installed here)' : '') + '.'
        + (nw ? '\nNewest release: ' + nw.version + (nw.newer ? ', waiting to be installed.' : ', the one here.') : '\nThe newest release is checked when you are logged in.')
        + (how ? '\nUpdates install ' + (u.auto ? 'by themselves overnight' : 'when somebody asks for them') + '.' : '')
        + (l ? '\nLast update: ' + last + (l.message ? ' (' + l.message + ')' : '') : '') };
  }

  function thisPi(s, x) {
    const sy = s.system || {}, d = sy.disk, free = d ? (d.freeMb >= 1024 ? (d.freeMb / 1024).toFixed(1) + ' GB' : d.freeMb + ' MB') + ' free' : '';
    const low = !!d && d.freeMb < 500;
    return { k: 'This Pi', v: 'Up ' + x.ago((sy.uptimeS || 0) * 1000).replace(' ago', ''), sub: free ? free + ' on the SD card' : 'room left not reported', icon: 'chip', pulse: 'minute',
      st: low ? 'warn' : d ? 'ok' : '', tip: 'How long since the Pi last started, and the room left on its SD card. Amber under 500 MB.' };
  }

  function temperature(s) {
    const t = s.system && s.system.tempC != null ? s.system.tempC : null;
    return { k: 'Temperature', v: t != null ? t + ' °C' : 'Not reported', icon: 'temp', pulse: t != null ? Math.round(t) : null, st: t == null ? '' : t > 75 ? 'bad' : t > 65 ? 'warn' : 'ok',
      sub: t == null ? '' : t > 75 ? 'hot: slows down at 80 °C' : t > 65 ? 'warm' : 'normal, warm from 65 °C',
      tip: 'The Pi\'s own chip. Above 65 °C is warm; at 80 °C it slows itself down to cool off.' };
  }

  function power(s) {
    const p = s.system && s.system.power;
    const [st, v, sub] = !p ? ['', 'Not reported', ''] : p.underVoltageNow ? ['bad', 'Low now', 'under-voltage'] : p.throttledNow ? ['bad', 'Slowed now', 'the Pi has slowed itself down']
      : p.underVoltageSinceBoot ? ['warn', 'Was low', 'under-voltage since boot'] : p.throttledSinceBoot ? ['warn', 'Was slowed', 'slowed down since boot'] : ['ok', 'Fine', 'since boot'];
    return { k: 'Power', v, sub, st, icon: 'power', pulse: 'minute',
      tip: 'Whether the power supply has dropped too low (under-voltage), or the Pi has slowed itself down, since it last started.' };
  }

  const CLOCKS = { ntp: ['Internet time', 'ntp'], gps: ['GPS time', 'gps'], rtc: ['Clock chip', 'rtc'], assumed: ['Assumed', ''] };
  function clock(s) {
    const c = s.clock || {}, [v, code] = CLOCKS[c.source] || [c.source || '—', ''];
    return { k: 'Clock', v: c.trusted ? v : 'Not set yet', sub: c.trusted ? (code ? code + ', ' : '') + 'trusted' : 'readings wait for it', st: c.trusted ? 'ok' : 'warn', icon: 'clock', pulse: 'minute',
      tip: 'Where this Pi gets the time from. Readings wait until the time is trusted.' + (c.gpsNote ? '\nGPS time not used: ' + c.gpsNote : '') };
  }

  function location(s) {
    const L = s.location || { source: 'none' };
    const [v, sub] = L.source === 'gps' ? ['GPS fix', L.accuracy_m != null ? 'within ' + Math.round(L.accuracy_m) + ' m' : 'from its own GPS']
      : L.source === 'station' ? ['Station', L.stationName ? 'at ' + L.stationName : 'at a station in Flood-Net'] : L.source === 'manual' ? ['Set by hand', 'manual, no GPS']
      : ['None', L.gpsLost ? 'its GPS has no fix' : 'not set'];
    return { k: 'Location', v, sub, st: L.source === 'none' ? 'warn' : 'ok', icon: 'pin', pulse: 'minute',
      tip: 'Where this base station says it is: from its GPS, from the station it stands at, or set by hand.' };
  }

  function also(s) {
    const a = [], sv = s.survey, h = s.hotspot;
    if (s.clock && s.clock.gpsNote) a.push(['warn', 'GPS time not used']);
    if (sv && sv.state === 'armed') a.push(['warn', 'Survey at next power-up']);
    if (sv && sv.state === 'running') a.push(['ok', 'Surveying ' + sv.name + ' · ' + sv.addresses + ' heard']);
    if (h && h.active) a.push(['ok', 'Hotspot ' + h.ssid + (h.clients ? ' · ' + h.clients + ' on it' : '')]);
    if (s.remote && s.remote.watch && s.remote.state === 'ok') a.push(['ok', 'An administrator is looking']);
    return { k: 'Also', v: a.length ? a[0][1] : 'Nothing else', sub: a.length ? a.slice(1).map(x => x[1]).join(' · ') : 'no warnings', long: a.length > 0,
      st: a.some(x => x[0] === 'warn') ? 'warn' : a.length ? 'ok' : '', icon: 'also', pulse: a.map(x => x[1]).join('|') || 'none',
      tip: 'Anything else going on: an administrator watching from Flood-Net, the hotspot, a survey, or a GPS whose time is not used.' + (a.length ? '\n' + a.map(x => x[1]).join('\n') : '') };
  }

  function cells(s, x) {
    x = Object.assign({ now: Date.now(), ago: (ms) => Math.round(ms / 1000) + ' s ago', day: (t) => new Date(t).toDateString(), at: (t) => new Date(t).toISOString().slice(0, 16), receivers: [] }, x);
    const w = x.win, out = sending(s, x);
    const on = x.receivers.filter(d => d.state === 'running').length, of = x.receivers.length;
    const n = (k) => (w ? { v: num(w[k]), n: w[k] } : { v: '…', n: null, pulse: '' });
    const text = w ? w.text : 'being counted', sent = w ? w.sentText : 'being counted';
    const same = '\nIt covers the same time as Heard, by kind, and follows its 30 min, 6 h and 24 h buttons.';
    const some = (k, words) => (w && w[k] ? num(w[k]) + ' ' + words : '');
    return [
      { k: 'Heard', j: 1, icon: 'heard', ...n('heard'), pulse: x.burstT || 0, st: !of ? 'warn' : on === of ? 'ok' : 'warn',
        side: 'bursts ' + text, sub: !of ? 'no receivers found' : on + ' of ' + of + ' receiver' + (of === 1 ? '' : 's') + ' receiving',
        tip: 'A burst\'s journey, 1 of 4: heard on the air. Every burst ' + text + ', and how many receivers are receiving now, of those this Pi has (each channel of a stick is one). The icon rings when a burst comes in.' + same },
      { k: 'Decoded', j: 2, icon: 'decoded', ...n('readings'), side: 'readings ' + text, sub: !w ? '' : some('undecoded', 'burst' + (w.undecoded === 1 ? '' : 's') + ' did not decode') || (w.heard ? 'every burst decoded' : ''),
        tip: 'A burst\'s journey, 2 of 4: decoded. Every reading that came out of a burst ' + text + '. One burst can carry several readings, and a repeat carries none that is new.'
          + (w && w.broken ? '\nIn ' + num(w.broken) + ' of the bursts that did not decode, an ALERT2 packet arrived too broken to read.' : '') + same },
      waiting(s),
      { k: 'Stored in Flood-Net', j: 4, icon: 'floodnet', ...n('stored'), pulse: (s.meganet && s.meganet.lastOkAt) || 0, st: out.st, side: 'new to it ' + sent, now: out.now,
        sub: [out.rest, some('had', 'already there'), some('held', 'set aside'), some('refused', 'refused')].filter(Boolean).join(' · '),
        tip: 'A burst\'s journey, 4 of 4: stored. Readings from this Pi that were new to Flood-Net ' + sent + '. Of the others it was sent:'
          + '\nAlready there: this Pi heard the same reading on a second channel, or another base station sent it first.'
          + '\nSet aside: Flood-Net keeps these apart as noise, because of the transmitter they came through.'
          + '\nRefused: Flood-Net could not take them.' + same + out.tip },
      stationList(s, x),
      { k: 'ALERT', icon: 'alert', cls: 'i-alert', own: true, ...n('alert'), side: text, sub: w ? [pct(w.alert, w.readings), some('twice', 'heard twice')].filter(Boolean).join(' · ') : '',
        tip: 'Readings heard on legacy ALERT ' + text + '. Heard twice: the same reading, on a second channel as well.' + same },
      { k: 'ALERT2', icon: 'alert2', cls: 'i-alert2', own: true, ...n('alert2'), side: text, sub: w ? [pct(w.alert2, w.readings), some('twice2', 'heard twice'), some('held', 'set aside as noise')].filter(Boolean).join(' · ') : '',
        tip: 'Readings heard on ALERT2 ' + text + '. Heard twice: the same reading, on a second channel as well. Set aside as noise: Flood-Net keeps apart what comes through a transmitter it does not trust.' + same },
      version(s, x), thisPi(s, x), temperature(s), power(s), clock(s), location(s), also(s),
    ];
  }

  return { cells };
}));
