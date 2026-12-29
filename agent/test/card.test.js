'use strict';
// site/card.js — what the set-up page here and Flood-Net's "Add a base
// station" guide write on the card — read back by the Pi's own reader.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Card = require('../../site/card.js');
const { parse, toPatch, redactText } = require('../lib/bootconf');

const v = (x) => Object.assign({}, Card.DEFAULTS, x);
const read = (x) => parse(Card.text(v(x)));

test('a blank form asks for a token and says nothing the reader does not know', () => {
  const kv = read({});
  assert.equal(kv.request_token, 'yes');
  assert.equal(kv.sdr_frequency_mhz, '151.5, 151.525, 151.95, 152.4');
  assert.equal(Object.keys(kv).filter(k => k.startsWith('_bad_')).length, 0);
  const { patch, notes } = toPatch(kv);
  assert.equal(patch.meganet.autoRequest, true);
  assert.deepEqual(notes, []);
});

test('a full form comes back as it was typed', () => {
  const kv = read({
    name: 'Mt Example base', station: { id: 'example_al', name: 'Example AL', lat: -27.5, lon: 153.1 }, latitude: '1', longitude: '2',
    wifi_ssid: 'Example net', wifi_password: 'p@ss # word', web_password: '"quoted"', hostname: 'Base-1',
    ssh_keys: 'ssh-ed25519 AAAAC3Nz a@b\n\nssh-ed25519 AAAAC3Nq c@d', ssh_github: '@one, two', remote_management: 'report', ssh: false,
  });
  assert.equal(kv.name, 'Mt Example base');
  assert.equal(kv.location_station, 'example_al');
  assert.equal(kv.latitude, '-27.5');
  assert.equal(kv.longitude, '153.1');
  assert.equal(kv.wifi_ssid, 'Example net');
  assert.equal(kv.wifi_password, 'p@ss # word');
  assert.equal(kv.web_password, '"quoted"');
  assert.equal(kv.hostname, 'base-1');
  assert.deepEqual(kv.ssh_key, ['ssh-ed25519 AAAAC3Nz a@b', 'ssh-ed25519 AAAAC3Nq c@d']);
  assert.equal(kv.ssh_github, 'one, two');
  assert.equal(kv.remote_management, 'report');
  assert.equal(kv.ssh, 'off');
});

test('a token given is used, and none is asked for', () => {
  const kv = read({ token: 'mgn_example' });
  assert.equal(kv.token, 'mgn_example');
  assert.equal('request_token' in kv, false);
});

test('a value cannot add a line of its own', () => {
  const kv = read({ name: 'A\r\nalert_password = x' });
  assert.equal('alert_password' in kv, false);
});

test('no secret in the text for the screen, by either hand', () => {
  const s = Card.text(v({ token: 'mgn_SECRET1', web_password: 'SECRET2', wifi_ssid: 'n', wifi_password: 'SECRET33', gps_bluetooth: '58:A8:39:01:93:61', gps_bluetooth_pin: 'SECRET4' }));
  assert.equal((s.match(/SECRET/g) || []).length, 4);
  assert.doesNotMatch(Card.redact(s), /SECRET/);
  assert.doesNotMatch(redactText(s), /SECRET/);
});

test('what would be read wrongly is said first', () => {
  assert.deepEqual(Card.problems(v({})), []);
  for (const bad of [{ latitude: '-27' }, { latitude: 'x', longitude: '1' }, { token: 'abc' }, { hostname: 'No Spaces' }, { wifi_password: 'short' },
    { name: 'Base #2' }, { wifi_ssid: 'My #1' }, { gps_bluetooth: '12' }, { ssh_keys: 'hello' }, { ssh_github: 'a_b' }, { ssh_password_off: true }]) {
    assert.equal(Card.problems(v(bad)).length, 1, JSON.stringify(bad));
  }
});

test('Raspberry Pi Imager: the link, the command and the image', () => {
  assert.equal(new URL(Card.imagerLink()).searchParams.get('repo'), Card.REPO_URL);
  assert.match(Card.imagerCommand('Windows NT 10.0'), /rpi-imager\.exe" --repo https:/);
  assert.match(Card.imagerCommand('Macintosh; Intel Mac OS X'), /MacOS\/rpi-imager" --repo https:/);
  const list = [{ url: 'https://x/rpi-alert-0.26.1-arm64.img.xz' }, { url: 'https://x/rpi-alert-0.26.1-armhf.img.xz' }];
  assert.equal(Card.imageFor(list, 'pi5'), list[0]);
  assert.equal(Card.imageFor(list, 'old'), list[1]);
  assert.equal(Card.versionOf(list[0]), '0.26.1');
});

test('every Pi Imager offers has an image, by the tags the build gives them', () => {
  const devices = JSON.parse(fs.readFileSync(path.join(__dirname, '../../site/imager-devices.json'), 'utf8'));
  const build = fs.readFileSync(path.join(__dirname, '../../build/build-image.sh'), 'utf8');
  const tags = new Set(build.match(/pi\d-(?:64|32)bit/g));
  assert.ok(devices.length > 5);
  for (const d of devices) if (d.tags.length) assert.ok(d.tags.some(t => tags.has(t)), d.name);
});

test('a drive is a card only with a Raspberry Pi boot file on it, and the file lands whole', async () => {
  const files = { 'config.txt': '' };
  const dir = {
    getFileHandle: async (n, o) => {
      if (!(n in files) && !(o && o.create)) throw new Error('not found');
      return { createWritable: async () => { let s = ''; return { write: async x => { s += x; }, close: async () => { files[n] = s; } }; } };
    },
  };
  assert.equal(await Card.looksLikeCard(dir), true);
  assert.equal(await Card.looksLikeCard({ getFileHandle: async () => { throw new Error('no'); } }), false);
  await Card.writeTo(dir, 'x = 1\r\n');
  assert.equal(files['rpi-alert.conf'], 'x = 1\r\n');
});
