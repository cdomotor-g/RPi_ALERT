'use strict';
// The cells of the grid at the top of every page (0.40): what each says, from
// the agent's status. The strip that stood there and the number cards beside
// the radio are one grid now, and two that said the same thing are one cell:
//
//   a burst's journey (0.46), one stage after the other, side by side:  Heard
//     (the bursts, and the receivers that hear them) · Decoded (the readings
//     that came out) · Waiting to send · Stored in Flood-Net
//   where they go and what they are:  Flood-Net (its state, the last post, the
//     name it posts as) · ALERT · ALERT2, which style.css puts before Heard where
//     the grid is seven across, so Heard is right over the bursts' tracks
//   how this base station is doing:  Version (the release, its date, whether a
//     newer one is out, how updates arrive, how the last one went) · This Pi ·
//     Temperature · Power · Clock · Location · Also
//
// Loaded by web/index.html as the global TopGrid (web/board.js draws it), and
// with require() by its test.
//
//   TopGrid.cells(status, { upd, newest, authed, receivers, burstT, now, ago, day, states })
//     → [{ k: its name, v: the big words, side: small words beside them, sub: the line under,
//          st: 'ok' | 'warn' | 'bad' | '', tip, icon, cls,
//          n: a count (the cell glows when it goes up), j: a stage of the journey (web/journey.js
//          lights it, in the burst's own colour, so it does not glow by itself as well),
//          pulse: (the icon rings when this changes; 'minute': once a minute too), turn: (the icon turns over when this goes down) }]

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TopGrid = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const MIN = 60 * 1000;
  const pct = (n, of) => (of > 0 ? Math.round(n / of * 100) + '% of them' : 'none yet');
  const num = (n) => Number(n || 0).toLocaleString('en-AU');

  function floodNet(s, x) {
    const m = s.meganet || {}, tr = s.tokenRequest || {};
    const since = m.lastOkAt ? x.now - m.lastOkAt : null, late = since != null && since > 30 * MIN;
    const c = { k: 'Flood-Net', icon: 'send', pulse: m.lastOkAt || 0,
      sub: m.label ? 'as “' + m.label + '”' : '', side: m.lastOkAt ? 'last post ' + x.ago(since) : 'nothing posted yet',
      tip: 'Whether readings are reaching Flood-Net, the name this Pi posts as, and when Flood-Net last took a post.' };
    if (tr.state === 'pending') Object.assign(c, { v: 'Waiting', st: 'warn', side: 'for approval', sub: 'code ' + tr.code });
    else if (!m.tokenSet) Object.assign(c, { v: 'No token', st: 'warn', sub: c.sub || 'readings are kept here until one is set' });
    else if (m.tokenRefused) Object.assign(c, { v: 'Refused', st: 'bad', sub: 'the token was refused' });
    else if (!m.enabled) Object.assign(c, { v: 'Off', st: 'warn', sub: 'sending is switched off' });
    else if (m.lastError) Object.assign(c, { v: 'Retrying', st: 'warn' });
    else Object.assign(c, { v: 'Sending', st: late ? 'warn' : 'ok' });
    if (m.lastError) c.tip += '\nLast error: ' + m.lastError;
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
    x = Object.assign({ now: Date.now(), ago: (ms) => Math.round(ms / 1000) + ' s ago', day: (t) => new Date(t).toDateString(), receivers: [] }, x);
    const c = s.counts || {}, m = s.meganet || {}, all = c.readings || 0;
    const on = x.receivers.filter(d => d.state === 'running').length, of = x.receivers.length;
    // A radio that hands over readings with no burst of its own still heard them.
    const heard = (c.bursts || 0) + (c.loose || 0), dup = m.duplicates || 0;
    return [
      { k: 'Heard', j: 1, v: num(heard), n: heard, icon: 'heard', pulse: x.burstT || 0, st: !of ? 'warn' : on === of ? 'ok' : 'warn',
        side: 'bursts since the agent started', sub: !of ? 'no receivers found' : on + ' of ' + of + ' receiver' + (of === 1 ? '' : 's') + ' receiving',
        tip: 'A burst\'s journey, 1 of 4: heard on the air. Every burst since the agent last started, and how many receivers are receiving now, of those this Pi has (each channel of a stick is one). The icon rings when a burst comes in.' },
      { k: 'Decoded', j: 2, v: num(all), n: all, icon: 'decoded', side: 'readings since the agent started', sub: c.undecoded ? num(c.undecoded) + ' burst' + (c.undecoded === 1 ? '' : 's') + ' did not decode' : 'every burst decoded',
        tip: 'A burst\'s journey, 2 of 4: decoded. Every reading that came out of a burst since the agent last started. One burst can carry several readings, and a repeat carries none that is new.' },
      waiting(s),
      { k: 'Stored in Flood-Net', j: 4, v: num(m.accepted), n: Number(m.accepted) || 0, icon: 'floodnet', side: 'new to it since the agent started', sub: dup ? num(dup) + ' more it already had' : '',
        tip: 'A burst\'s journey, 4 of 4: stored. Readings Flood-Net has taken from this Pi since the agent last started and did not already have. Those it already had, from another base station, are counted under it.' },
      floodNet(s, x),
      { k: 'ALERT', v: num(c.alert), n: c.alert || 0, icon: 'alert', cls: 'i-alert', sub: pct(c.alert || 0, all), tip: 'Readings heard on legacy ALERT.' },
      { k: 'ALERT2', v: num(c.alert2), n: c.alert2 || 0, icon: 'alert2', cls: 'i-alert2', sub: pct(c.alert2 || 0, all), tip: 'Readings heard on ALERT2.' },
      version(s, x), thisPi(s, x), temperature(s), power(s), clock(s), location(s), also(s),
    ];
  }

  return { cells };
}));
