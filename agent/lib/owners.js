'use strict';
// Who owns a station, and that owner's logo — the same answer Flood-Net's
// station card gives, worked out on the Pi so the dashboard can show it with
// no internet.
//
// The owner is the Bureau's Service Level Specification's "Station owner"
// where the SLS lists the station (by bureau number, leading zeros aside),
// else the station's own `owner` in the register — Flood-Net's stationOwner()
// in app.js, and sls.js's choice of which SLS entry to quote. A joint owner
// ("Bureau/Seqwater") is split into its parties, and the QLD SLS's "Bureau" is
// the Bureau of Meteorology, as there.
//
// The logos are Flood-Net's own: vendor/meganet/owner-logos.js says which
// owner names carry which file, and vendor/meganet/owners/ holds the files,
// both copied verbatim (agent/scripts/sync-meganet.sh). A name it has no logo
// for gets none — never a guess.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const VENDOR = path.join(__dirname, '..', 'vendor', 'meganet');
const LOGO_DIR = path.join(VENDOR, 'owners');

// The SLS's statements of service, most specific first, and between equals
// Queensland's document before the NSW one (sls.js ROLE_ORDER, DOC_ORDER).
const ROLE_ORDER = ['forecast_location', 'information_location', 'river_data_location',
  'bureau_owned', 'bureau_assists', 'bureau_colocated'];
const DOC_ORDER = ['QLD', 'NSW'];
const PARTY_ALIAS = { 'Bureau': 'Bureau of Meteorology' };

// A bureau number with its leading zeros gone (sls.js key(), meganet.bureau_key()).
function bureauKey(n) {
  const t = String(n == null ? '' : n).trim().replace(/^0+/, '');
  return t || null;
}

function rank(loc) {
  const r = ROLE_ORDER.findIndex(f => loc[f]);
  const d = DOC_ORDER.indexOf(loc.jurisdiction);
  return (r < 0 ? ROLE_ORDER.length : r) * 10 + (d < 0 ? DOC_ORDER.length : d);
}

// sls-locations.json → { bureauKey: owner } from the entry Flood-Net quotes first.
function slsOwners(doc) {
  const best = new Map();
  for (const loc of (doc && Array.isArray(doc.locations) ? doc.locations : [])) {
    const k = bureauKey(loc.bureau_number);
    if (!k) continue;
    const was = best.get(k);
    if (!was || rank(loc) < rank(was)) best.set(k, loc);
  }
  const out = {};
  for (const [k, loc] of best) if (loc.owner && String(loc.owner).trim()) out[k] = String(loc.owner).trim();
  return out;
}

// An owner as written → its parties, tidied (app.js stationOwnerParse).
function parties(raw) {
  const tidy = p => {
    const t = String(p).replace(/\s+/g, ' ').replace(/(\S)\(/g, '$1 (').replace(/[\s\-–]+$/, '').trim();
    return PARTY_ALIAS[t] || t;
  };
  return [...new Set(String(raw || '').split(/\s*[/,]\s*/).map(tidy).filter(Boolean))];
}

let logos = null;
function ownerLogos() {
  if (logos === null) {
    try {
      const src = fs.readFileSync(path.join(VENDOR, 'owner-logos.js'), 'utf8');
      logos = vm.runInNewContext(src + '\n;OwnerLogos', { esc: String, escAttr: String }, { timeout: 1000 });
    } catch (_) { logos = false; }
  }
  return logos || null;
}

// The file (without .webp) of a party's logo, when there is one on disk.
function logoOf(party) {
  const L = ownerLogos();
  const hit = L && L.forParty(party);
  if (!hit || !/^[a-z0-9-]+$/.test(hit.file)) return null;
  return fs.existsSync(path.join(LOGO_DIR, hit.file + '.webp')) ? hit : null;
}

// A register station (stations.json) and the SLS owners → { owner, logo, logoName } or null.
// The logo is the first party's that has one: "Bureau / Seqwater" shows the Bureau's.
function ownerOf(st, sls) {
  const fromSls = sls && st ? sls[bureauKey(st.station_number)] : null;
  const raw = fromSls || (st && st.owner && String(st.owner).trim()) || null;
  if (!raw) return null;
  const ps = parties(raw);
  if (!ps.length) return null;
  let logo = null;
  for (const p of ps) { logo = logoOf(p); if (logo) break; }
  return { owner: ps.join(' / '), logo: logo ? logo.file : null, logoName: logo ? logo.name : null };
}

module.exports = { ownerOf, slsOwners, parties, bureauKey, logoOf, LOGO_DIR };
