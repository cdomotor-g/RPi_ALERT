'use strict';
// The Terminal tab (lib/terminal.js; docs/terminal.md): a login prompt on the
// Pi, in the page. xterm.js draws it, loaded from the Pi the first time the
// tab opens. Keys go up in small posts, the screen comes down as server-sent
// events; the session is this page's alone.

const TERM = { t: null, fit: null, id: null, es: null, loaded: null, status: null, q: '', busy: false };

const TERM_SOURCES = { screen: 'the Pi\'s own screen', web: 'the web page', meganet: 'Flood-Net' };

function loadXterm() {
  if (TERM.loaded) return TERM.loaded;
  TERM.loaded = new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = 'vendor/xterm.css';
    document.head.appendChild(css);
    const add = (src, next) => { const s = document.createElement('script'); s.src = src; s.onload = next; s.onerror = () => reject(new Error('could not load ' + src)); document.head.appendChild(s); };
    add('vendor/xterm.js', () => add('vendor/addon-fit.js', resolve));
  });
  return TERM.loaded;
}

function termMsg(text, bad) {
  const el = $('#term-status');
  el.textContent = text || ''; el.className = 'small status ' + (bad ? 'bad' : '');
}

function renderTerminal() {
  const s = TERM.status;
  if (!s) return;
  const open = !!TERM.id;
  $('#term-open').hidden = open; $('#term-close').hidden = !open;
  $('#term-open').disabled = !s.allowed;
  $('#term-why').textContent = s.allowed ? '' : s.why;
  $('#term-web').value = s.web;
  $('#term-remote').checked = !!s.remote;
  const live = (s.sessions || []).filter(x => !x.endedAt);
  $('#term-live').textContent = live.length
    ? 'Open now: ' + live.map(x => 'from ' + (TERM_SOURCES[x.source] || x.source) + (x.by ? ' (' + x.by + ')' : x.address ? ' (' + x.address + ')' : '') + ', ' + ago(Date.now() - x.startedAt).replace(' ago', '') + (x.mine ? ' — this page' : '')).join(' · ')
    : '';
  const h = s.history || [];
  setHtml($('#term-history'), h.length
    ? '<div class="table-wrap"><table class="requests"><thead><tr><th>Opened</th><th>From</th><th>For</th><th>Ended</th></tr></thead><tbody>'
      + h.map(x => '<tr><td>' + esc(new Date(x.startedAt).toLocaleString()) + '</td><td>' + esc(TERM_SOURCES[x.source] || x.source)
        + (x.by ? ' <span class="dim small">' + esc(x.by) + '</span>' : x.address ? ' <span class="dim small">' + esc(x.address) + '</span>' : '')
        + '</td><td>' + esc(Math.max(1, Math.round((x.at - x.startedAt) / 60000)) + ' min') + '</td><td class="wrap small">' + esc(x.why || '') + '</td></tr>').join('')
      + '</tbody></table></div>'
    : '<p class="small dim">No terminal has been opened on this Pi yet.</p>');
}

async function loadTerminal() {
  try { TERM.status = await api('/api/terminal'); renderTerminal(); }
  catch (e) { termMsg(e.message, true); }
}

function termSend() {
  if (TERM.busy || !TERM.q || !TERM.id) return;
  TERM.busy = true;
  const d = TERM.q; TERM.q = '';
  fetch('/api/terminal/' + TERM.id + '/in', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ d }) })
    .catch(() => {}).finally(() => { TERM.busy = false; termSend(); });
}

function termResize() {
  if (!TERM.fit || !TERM.t) return;
  try { TERM.fit.fit(); } catch (_) {}
  if (TERM.id) api('/api/terminal/' + TERM.id + '/in', { method: 'POST', body: { rows: TERM.t.rows, cols: TERM.t.cols } }).catch(() => {});
}

function termAttach() {
  const es = new EventSource('/api/terminal/' + TERM.id + '/out');
  TERM.es = es;
  es.onmessage = (e) => { const b = atob(e.data); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); TERM.t.write(u); };
  es.addEventListener('end', (e) => {
    let why = 'closed'; try { why = JSON.parse(e.data); } catch (_) {}
    TERM.t.write('\r\n\x1b[2m[the terminal has closed: ' + why + ']\x1b[0m\r\n');
    es.close(); TERM.es = null; TERM.id = null;
    loadTerminal();
  });
  es.onerror = () => { if (es.readyState === EventSource.CLOSED && TERM.es === es) { TERM.es = null; termMsg('Lost touch with the Pi — open it again if it has closed.', true); } };
}

async function openTerminal() {
  termMsg('Opening…');
  try {
    await loadXterm();
    if (!TERM.t) {
      TERM.t = new Terminal({ cursorBlink: true, fontSize: KIOSK ? 17 : 14, scrollback: 3000,
        fontFamily: 'ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace', theme: { background: '#0b0f14' } });
      TERM.fit = new FitAddon.FitAddon();
      TERM.t.loadAddon(TERM.fit);
      TERM.t.open($('#term'));
      TERM.t.onData((d) => { TERM.q += d; termSend(); });
      window.addEventListener('resize', debounce(termResize, 200));
    }
    $('#term').hidden = false;
    try { TERM.fit.fit(); } catch (_) {}
    TERM.t.reset();
    const r = await api('/api/terminal/open', { method: 'POST', body: { rows: TERM.t.rows, cols: TERM.t.cols } });
    TERM.id = r.id;
    termAttach();
    termMsg('');
    TERM.t.focus();
  } catch (e) { termMsg(e.message, true); }
  loadTerminal();
}

async function closeTerminal() {
  if (!TERM.id) return;
  try { await api('/api/terminal/' + TERM.id + '/close', { method: 'POST', body: {} }); } catch (e) { termMsg(e.message, true); }
}

async function termSettings(body, confirmText) {
  if (confirmText && !confirm(confirmText)) { renderTerminal(); return; }
  try { TERM.status = await api('/api/terminal/settings', { method: 'POST', body }); renderTerminal(); termMsg('Saved.'); }
  catch (e) { termMsg(e.message, true); loadTerminal(); }
}

function wireTerminal() {
  $('#term-open').addEventListener('click', openTerminal);
  $('#term-close').addEventListener('click', closeTerminal);
  $('#term-console').addEventListener('click', async () => {
    if (!confirm('Switch this screen to the text console? It asks for a login there. To come back to this page, press Ctrl+Alt+F7 (or the key the console names).')) return;
    try { const r = await api('/api/terminal/console', { method: 'POST', body: {} }); termMsg('Back to this page: Ctrl+Alt+F' + r.back + '.'); }
    catch (e) { termMsg(e.message, true); }
  });
  $('#term-web').addEventListener('change', (e) => termSettings({ web: e.target.value },
    e.target.value === 'private' ? 'Let a logged-in page on the home or office network open a terminal? It still asks for a Linux account and its password.' : null));
  $('#term-remote').addEventListener('change', (e) => termSettings({ remote: e.target.checked },
    e.target.checked ? 'Let Flood-Net\'s administrators open a terminal on this Pi, from anywhere? It still asks for a Linux account and its password.' : null));
}
