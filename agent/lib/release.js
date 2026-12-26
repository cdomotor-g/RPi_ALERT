'use strict';
// When the release this Pi runs came out, for the dashboard's Updates card.
//
// The date is GitHub's own for the release (its published_at), read once
// through the updater's list of releases (rpi-alert-priv update-releases) and
// kept in state.json — never the day it was installed here. Without internet
// it is asked for again later, and until then the card says it is not known.

const system = require('./system');

const FIRST_MS = 20 * 1000;          // the start's own work first
const RETRY_MS = 30 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;

// The release `version` in update-releases' answer (tag, date, … a line each): its date, or null.
function dateOf(text, version) {
  for (const l of String(text || '').split('\n')) {
    const [tag, at] = l.split('\t');
    if (tag === 'v' + version && at && Number.isFinite(Date.parse(at))) return new Date(Date.parse(at)).toISOString();
  }
  return null;
}

class ReleaseDate {
  constructor({ version, state, log, priv, firstMs, retryMs }) {
    this.version = version; this.state = state; this.log = log;
    this.priv = priv || system.priv;
    this.firstMs = firstMs ?? FIRST_MS; this.retryMs = retryMs ?? RETRY_MS;
    this.timer = null; this.stopped = false;
  }

  status() {
    const r = this.state.data.release;
    return { version: this.version, at: r && r.version === this.version && r.at || null };
  }

  start() { if (!this.status().at) this.later(this.firstMs); return this; }
  stop() { this.stopped = true; clearTimeout(this.timer); }
  later(ms) { if (this.stopped) return; this.timer = setTimeout(() => this.ask(), ms); this.timer.unref?.(); }

  async ask() {
    let r;
    try { r = await this.priv('update-releases'); } catch (e) { r = { code: -1, stdout: '', stderr: e.message }; }
    if (this.stopped || r.missing) return;       // no helper here (a development machine): nothing to ask
    const at = r.code === 0 ? dateOf(r.stdout, this.version) : null;
    if (at) {
      this.state.data.release = { version: this.version, at };
      this.state.saveSoon();
      this.log.info('RPi ALERT ' + this.version + ' was released ' + at.slice(0, 10));
      return;
    }
    // No internet, or a version that is not among the newest releases: less and less often.
    this.later(this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }
}

module.exports = { ReleaseDate, dateOf };
