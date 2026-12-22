'use strict';
// rpi-alert-update takes the latest release only when its tag is a version.
// A tag that is not one would not be fetched as a signed release, so it is no
// update at all — never the unsigned source archive on the automatic routes.
// curl is stood in for, so nothing here touches the network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'os', 'libexec', 'rpi-alert-update');

function check(tag) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-upd-'));
  fs.writeFileSync(path.join(bin, 'curl'),
    `#!/bin/sh\ncase "$*" in *api.github.com*) printf '{"tag_name": "%s"}\\n' "${tag}" ;; *) exit 22 ;; esac\n`, { mode: 0o755 });
  const r = spawnSync('bash', [SCRIPT, '--check'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  return r.stdout + r.stderr;
}

test('a version tag is a release', () => {
  assert.match(check('v0.99.0'), /Release 0\.99\.0 is available/);
  assert.match(check('v1.2.3-rc.1'), /Release 1\.2\.3-rc\.1 is available/);
});

test('a tag that is not a version is no release, so nothing is installed', () => {
  for (const tag of ['vnext', 'next', 'v1', 'vmain', 'v0.99.0;x', 'v0.99.0/../main']) {
    const out = check(tag);
    assert.doesNotMatch(out, /is available/, `${tag}: ${out}`);
    assert.match(out, /No published release found/, tag);
  }
});

// bash defines a function only when it reaches the definition, so a call
// above it fails with "command not found" — inside `x || { … }` that is the
// refusal branch, and every automatic update would stop there. Every call the
// script makes outside a function body must come after the definition.
test('every function is defined before the script first calls it', () => {
  const lines = fs.readFileSync(SCRIPT, 'utf8').split('\n');
  const DEF = /^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{/;
  const names = lines.map(l => (DEF.exec(l) || [])[1]).filter(Boolean);
  const defined = new Set();
  let depth = 0;
  lines.forEach((line, i) => {
    const code = line.replace(/^\s*#.*$/, '');
    const def = DEF.exec(code);
    if (def) {
      defined.add(def[1]);
      if (!/\}\s*$/.test(code.trim())) depth++;
      return;
    }
    if (depth > 0) { if (/^\}/.test(code)) depth--; return; }
    for (const n of names) {
      if (!defined.has(n) && new RegExp(`(^|[\\s;|&!({'"$])${n}(\\s|;|$|\\))`).test(code)) {
        assert.fail(`line ${i + 1} calls ${n}() before it is defined: ${line.trim()}`);
      }
    }
  });
});

// The beta channel. GitHub's "latest" never names a pre-release, so a stable
// Pi never takes a beta; a beta Pi reads the list of releases and takes the
// newest signed one, pre-releases included, never older than stable.
function checkOn(channel, latest, list, how = 'flag') {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-upd-'));
  fs.writeFileSync(path.join(bin, 'latest.json'), JSON.stringify({ tag_name: latest }));
  fs.writeFileSync(path.join(bin, 'list.json'), JSON.stringify(list));
  fs.writeFileSync(path.join(bin, 'curl'),
    `#!/bin/sh\ncase "$*" in *releases/latest*) cat "${bin}/latest.json" ;; *'releases?per_page'*) cat "${bin}/list.json" ;; *) exit 22 ;; esac\n`, { mode: 0o755 });
  const file = path.join(bin, 'channel');
  if (how === 'file') fs.writeFileSync(file, channel + '\n');
  const args = how === 'flag' ? ['--check', '--channel', channel] : ['--check'];
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RPI_ALERT_CHANNEL_FILE: file } });
  return r.stdout + r.stderr;
}
const rel = (tag, pre, signed = true, draft = false) => ({ tag_name: tag, prerelease: pre, draft,
  assets: signed ? [{ name: `rpi-alert-${tag}-src.tar.gz` }, { name: `rpi-alert-${tag}-src.tar.gz.sig` }] : [] });

test('a stable Pi sees only the latest stable release, whatever betas there are', () => {
  const list = [rel('v0.99.1', true), rel('v0.99.0', false)];
  assert.match(checkOn('stable', 'v0.99.0', list), /Release 0\.99\.0 is available/);
  assert.match(checkOn('stable', 'v0.99.0', list, 'none'), /Release 0\.99\.0 is available/);
  assert.doesNotMatch(checkOn('stable', 'v0.99.0', list), /beta channel/);
});

test('a beta Pi takes the newest signed release, pre-releases included', () => {
  const list = [rel('v0.99.2', true, false), rel('v0.99.3', false, true, true), rel('v0.99.1', true), rel('v0.99.0', false)];
  const out = checkOn('beta', 'v0.99.0', list);
  assert.match(out, /beta channel/);
  assert.match(out, /Release 0\.99\.1 is available/, 'unsigned and draft releases are skipped');
  assert.match(checkOn('beta', 'v0.99.0', list, 'file'), /Release 0\.99\.1 is available/, 'the channel file is read');
});

test('a beta Pi is never held behind stable, and falls back to stable when the list cannot be read', () => {
  assert.match(checkOn('beta', 'v0.99.5', [rel('v0.99.1', true)]), /Release 0\.99\.5 is available/);
  assert.match(checkOn('beta', 'v0.99.5', { message: 'API rate limit exceeded' }), /Release 0\.99\.5 is available/);
  assert.match(checkOn('beta', 'v0.99.0', [rel('v0.99.1-rc.1', true), rel('v0.99.1', true)]), /Release 0\.99\.1 is available/,
    'a plain version ranks above its -rc');
});

test('only beta or stable is a channel', () => {
  const r = spawnSync('bash', [SCRIPT, '--check', '--channel', 'nightly'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});

// 0.24.0 came up healthy and could never update again. An install is "ok" only
// once the new version's own updater has looked for releases and found them.
test('an install is ok only after the new updater has checked it can update again', () => {
  const s = fs.readFileSync(SCRIPT, 'utf8');
  const ok = s.indexOf('status ok "RPi ALERT is now');
  const works = s.indexOf('if why=$(updater_works); then');
  assert.ok(works > 0 && works < ok, 'updater_works guards the ok');
  assert.match(s, /updater_works\(\) \{[\s\S]*bash -n[\s\S]*--check[\s\S]*No published release found[\s\S]*latest_release/);
  assert.match(s, /\$broken, so it could not update itself again; \$current was put back/);
});

// The guard itself, run against updaters that work and that do not. The
// function is lifted out of the script and run with this updater's own lookup
// stood in for, so nothing here needs root or the network.
function guard(newUpdater, { latest = '0.99.0', oldFinds = '0.99.0' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-guard-'));
  fs.mkdirSync(path.join(dir, 'libexec'));
  fs.writeFileSync(path.join(dir, 'libexec', 'rpi-alert-update'), newUpdater);
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const fn = /^updater_works\(\) \{[\s\S]*?^\}$/m.exec(src)[0];
  const harness = `PREFIX='${dir}'; latest='${latest}'\nlatest_release() { printf '%s' '${oldFinds}'; }\n${fn}\nif why=$(updater_works); then echo WORKS; else echo "BROKEN: $why"; fi\n`;
  return spawnSync('bash', ['-c', harness], { encoding: 'utf8' }).stdout.trim();
}

test('the guard passes an updater that finds releases, and one that finds none when there are none', () => {
  assert.equal(guard('echo "This Pi runs RPi ALERT 0.99.0."; echo "That is the latest release."'), 'WORKS');
  assert.equal(guard('echo "This Pi runs RPi ALERT 0.99.0."; echo "No published release found (or no internet)."', { oldFinds: '' }), 'WORKS',
    'no internet just now is not a broken updater');
});

test('the guard stops an updater like 0.24.0, which could not find releases that were there', () => {
  // 0.24.0 called is_version before defining it: --check ran, and found nothing.
  const like0240 = 'set -u\nv=$(is_version 0.99.0 && echo 0.99.0 || true)\nis_version() { :; }\necho "This Pi runs RPi ALERT 0.99.0."\n[ -n "$v" ] || echo "No published release found (or no internet)."\n';
  assert.match(guard(like0240), /^BROKEN: its updater finds no releases, though there are/);
  assert.match(guard('if then'), /^BROKEN: its updater does not parse/);
  assert.match(guard('echo oops >&2; exit 3'), /^BROKEN: its updater stopped with an error \(oops\)/);
  assert.match(guard('echo "hello"'), /^BROKEN: its updater did not say which version/);
});
