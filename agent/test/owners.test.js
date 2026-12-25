'use strict';
// Station owners and their logos: worked out on the Pi the way Flood-Net's
// station card works them out, and the logo files served by the Pi itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const owners = require('../lib/owners');
const { buildIndex, slsUrlFor } = require('../lib/stations');

test('the SLS owner comes from the entry Flood-Net quotes first, by bureau number without its zeros', () => {
  const sls = owners.slsOwners({ locations: [
    { bureau_number: '040713', jurisdiction: 'NSW', owner: 'Someone Else', bureau_assists: true },
    { bureau_number: '040713', jurisdiction: 'QLD', owner: 'Brisbane City Council', river_data_location: true },
    { bureau_number: '540162', jurisdiction: 'QLD', owner: '  ', forecast_location: true },
  ] });
  assert.deepStrictEqual(sls, { 40713: 'Brisbane City Council' });
});

test('owner: the SLS first, else the register, split into parties, "Bureau" read as the Bureau', () => {
  const sls = { 540249: 'Bureau', 540600: 'Bureau/Seqwater' };
  const a = owners.ownerOf({ station_number: '540249', owner: 'Ipswich City Council' }, sls);
  assert.deepStrictEqual(a, { owner: 'Bureau of Meteorology', logo: 'bom', logoName: 'Bureau of Meteorology' });
  const b = owners.ownerOf({ station_number: '540600' }, sls);
  assert.strictEqual(b.owner, 'Bureau of Meteorology / Seqwater');
  assert.strictEqual(b.logo, 'bom', 'a joint owner shows its first party that has a logo');
  const c = owners.ownerOf({ station_number: '999', owner: 'Lockyer Valley Regional Council' }, sls);
  assert.strictEqual(c.logo, 'lockyer-valley');
  assert.strictEqual(owners.ownerOf({ station_number: '998' }, sls), null);
});

test('an owner Flood-Net has no logo for gets none, never a guess', () => {
  const o = owners.ownerOf({ owner: 'North Burnett Regional Council' }, {});
  assert.deepStrictEqual(o, { owner: 'North Burnett Regional Council', logo: null, logoName: null });
});

test('the station index carries the owner and its logo', () => {
  const idx = buildIndex({ stations: [
    { id: 'a', name: 'Cannery Ck AL', station_number: '540468', alert_ids: { rainfall: 1843 } },
    { id: 'b', name: 'Nobody AL', station_number: '1', alert_ids: { rainfall: 1844 } },
  ] }, { 540468: 'Brisbane City Council' });
  assert.strictEqual(idx.v, 3);
  assert.strictEqual(idx.stations[0].owner, 'Brisbane City Council');
  assert.strictEqual(idx.stations[0].logo, 'brisbane');
  assert.ok(!('owner' in idx.stations[1]) && !('logo' in idx.stations[1]));
});

test('the SLS sits beside the stations.json it is fetched with', () => {
  assert.strictEqual(slsUrlFor('https://floodwarning.net/stations.json'), 'https://floodwarning.net/data/sls-locations.json');
  assert.strictEqual(slsUrlFor('https://cdomotor-g.github.io/MegaNet/stations.json'), 'https://cdomotor-g.github.io/MegaNet/data/sls-locations.json');
  assert.strictEqual(slsUrlFor('https://example.com/other.json'), null);
});

test('every logo owner-logos.js names is on disk', () => {
  const vm = require('node:vm');
  const L = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'meganet', 'owner-logos.js'), 'utf8') + '\n;OwnerLogos', { esc: String, escAttr: String });
  const files = L.files();
  assert.ok(files.length > 50);
  for (const f of files) assert.ok(fs.existsSync(path.join(owners.LOGO_DIR, f + '.webp')), f);
});

test('the Pi serves a logo from its own copy, and nothing but a logo', async () => {
  const { WebServer } = require('../lib/web/server');
  const get = (p) => new Promise((resolve) => {
    let status = 0, type = null; const chunks = [];
    const res = { writeHead(c, h) { status = c; type = h && h['Content-Type']; return res; }, end(d) { if (d) chunks.push(Buffer.from(d)); resolve({ status, type, body: Buffer.concat(chunks) }); } };
    WebServer.prototype.ownerLogo.call({}, p, res);
  });
  const ok = await get('/owners/bom.webp');
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.type, 'image/webp');
  assert.strictEqual(ok.body.subarray(8, 12).toString(), 'WEBP');
  for (const bad of ['/owners/../package.json', '/owners/%2e%2e%2fpackage.json', '/owners/bom.png', '/owners/nope.webp', '/owners/BOM.webp', '/owners/a/b.webp'])
    assert.strictEqual((await get(bad)).status, 404, bad);
});
