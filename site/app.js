'use strict';
// The "set up a base station" page: which image, how to write it, and the
// card's rpi-alert.conf — written straight onto the SD card's boot partition
// where the browser allows it (Chrome and Edge: the File System Access API),
// downloaded where it does not. What the file says is card.js, which Flood-Net's
// "Add a base station" guide shares; this is the page round it.

const $ = (s) => document.querySelector(s);
const REPO_URL = new URL('os_list.json', location.href).href;
const PI = RpiCard.PI;

let release = null;

async function loadRelease() {
  try {
    const r = await fetch('os_list.json', { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    release = j.os_list || [];
  } catch (_) { release = []; }
  const any = release[0];
  $('#release-line').textContent = any ? 'Latest image: ' + any.name.replace(/ \(.*/, '') + ' ' + RpiCard.versionOf(any) + ', built ' + any.release_date + '.'
    : 'No image has been released yet — the "Already running Raspberry Pi OS?" route below works today.';
  showPi();
}

function showPi() {
  const pi = (document.querySelector('input[name=pi]:checked') || {}).value || 'pi4';
  const info = PI[pi];
  $('#pi-note').innerHTML = info.note;
  const img = RpiCard.imageFor(release, pi);
  $('#dl-box').innerHTML = img
    ? '<a href="' + img.url + '"><b>' + esc(img.url.split('/').pop()) + '</b></a> (' + Math.round(img.image_download_size / 1048576) + ' MB)<br><span class="small">SHA-256 of the download: <code>' + esc(img.image_download_sha256) + '</code></span>'
    : (release ? 'No ' + (info.arch === 'arm64' ? '64-bit' : '32-bit') + ' image has been released yet.' : 'Loading…');
}

function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// ── the file ────────────────────────────────────────────────────────────────

let stations = null, pickedStation = null;

// The form, as card.js takes it.
function values() {
  const f = $('#conf'), v = {};
  for (const k of Object.keys(RpiCard.DEFAULTS)) {
    const el = f.elements[k];
    if (el && k !== 'station') v[k] = el.type === 'checkbox' ? el.checked : el.value;
  }
  v.station = pickedStation && f.elements.station.value.trim() === pickedStation.name ? pickedStation : null;
  return v;
}
const confText = () => RpiCard.text(values());
const problems = () => RpiCard.problems(values());

function preview() {
  $('#preview').textContent = RpiCard.redact(confText());
}

function status(msg, ok) { const s = $('#write-status'); s.textContent = msg; s.className = 'small ' + (ok ? 'ok' : 'bad'); }

async function write() {
  const bad = problems();
  if (bad.length) return status('Check: ' + bad.join('; ') + '.', false);
  if (!window.showDirectoryPicker) { download(); status('This browser cannot write to the card directly — the file was downloaded instead: copy it onto the card\'s bootfs drive.', true); return; }
  let dir;
  try { dir = await window.showDirectoryPicker({ id: 'rpi-bootfs', mode: 'readwrite', startIn: 'desktop' }); }
  catch (e) {
    // Cancelled, or a browser (an embedded one) that cannot show the picker: say so —
    // a silent page reads as "written" when nothing was.
    status(e && e.name === 'AbortError'
      ? 'Nothing written — no drive was chosen. Press Write again and pick the bootfs drive, or use Download.'
      : 'Could not open a drive: ' + (e && e.message) + ' — use Download instead.', false);
    return;
  }
  // Make sure it is a Raspberry Pi boot partition, not someone's Documents.
  const isBoot = await RpiCard.looksLikeCard(dir);
  if (!isBoot && !confirm('"' + dir.name + '" does not look like a Raspberry Pi boot partition (no config.txt in it). Write rpi-alert.conf there anyway?')) return;
  try {
    await RpiCard.writeTo(dir, confText());
    status('Written to ' + dir.name + '/rpi-alert.conf. Eject the card safely and put it in the Pi.', true);
  } catch (e) { status('Could not write: ' + e.message + ' — use Download instead.', false); }
}

function download() {
  const bad = problems();
  if (bad.length) return status('Check: ' + bad.join('; ') + '.', false);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([confText()], { type: 'text/plain' }));
  a.download = 'rpi-alert.conf';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  status('Downloaded. Copy rpi-alert.conf onto the card\'s bootfs drive (next to config.txt).', true);
}

async function loadStations() {
  if (stations) return;
  stations = [];
  for (const u of ['https://cdomotor-g.github.io/MegaNet/stations.json', 'https://floodwarning.net/stations.json']) {
    try {
      $('#station-note').textContent = 'Loading MegaNet\'s station list…';
      const j = await (await fetch(u)).json();
      stations = (j.stations || []).filter(s => s.lat != null).map(s => ({ id: s.id, name: s.name, number: s.station_number || '', lat: s.lat, lon: s.lon }));
      $('#station-note').textContent = stations.length + ' stations — type a name or number.';
      return;
    } catch (_) {}
  }
  $('#station-note').textContent = 'Could not load the station list; type the coordinates instead.';
}

function onStation() {
  const q = $('#conf').elements.station.value.trim().toLowerCase();
  if (q.length < 2 || !stations) return;
  const hits = stations.filter(s => s.name.toLowerCase().includes(q) || s.number === q || s.id === q).slice(0, 12);
  $('#stations').innerHTML = hits.map(s => '<option value="' + esc(s.name) + '">' + esc(s.number + ' · ' + s.id) + '</option>').join('');
  const exact = stations.find(s => s.name.toLowerCase() === q) || (hits.length === 1 ? hits[0] : null);
  pickedStation = exact;
  if (exact) {
    $('#station-note').textContent = exact.name + ' — ' + exact.lat + ', ' + exact.lon;
    $('#conf').elements.latitude.value = exact.lat; $('#conf').elements.longitude.value = exact.lon;
  }
}

document.querySelectorAll('input[name=pi]').forEach(r => r.addEventListener('change', showPi));
document.querySelectorAll('pre.copy').forEach(p => p.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(p.textContent); p.classList.add('copied'); setTimeout(() => p.classList.remove('copied'), 1500); } catch (_) {}
}));
$('#imager-cmd').textContent = RpiCard.imagerCommand(navigator.userAgent, REPO_URL);
$('#conf').addEventListener('input', preview);
$('#conf').elements.station.addEventListener('focus', loadStations);
$('#conf').elements.station.addEventListener('input', onStation);
$('#here').addEventListener('click', () => {
  if (!navigator.geolocation) return status('This browser cannot give a location.', false);
  navigator.geolocation.getCurrentPosition(p => {
    $('#conf').elements.latitude.value = p.coords.latitude.toFixed(5);
    $('#conf').elements.longitude.value = p.coords.longitude.toFixed(5);
    preview();
    status('Location filled in (±' + Math.round(p.coords.accuracy) + ' m) — this computer\'s, so check it is where the Pi will be.', true);
  }, e => status('No location: ' + e.message, false), { timeout: 15000 });
});
$('#write').addEventListener('click', write);
$('#download').addEventListener('click', download);
$('#write-hint').textContent = window.showDirectoryPicker
  ? 'Write to the SD card asks you to choose a drive: pick the one called bootfs (it holds config.txt).'
  : 'This browser cannot write to a drive itself (Chrome and Edge can), so it downloads the file for you to copy onto the bootfs drive.';
preview();
loadRelease();
