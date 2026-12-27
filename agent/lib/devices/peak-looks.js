'use strict';
// The dashboard's close-up (0.32): the pipeline's own spectrum is a few looks
// a second, averaged, so a burst between them is missed and one caught is
// smeared. Here, `hz` looks a second at the stick's own samples, on the
// pipeline's FFT size, window and scale, and the strongest each bin reached
// is held until it is taken. A decoder's worker keeps one for the waterfall's
// row a second; the stick keeps one for the live trace (0.42, sdr.js).

const { AlertDsp } = require('../meganet-codecs');

class PeakLooks {
  constructor(hz) { this.hz = hz; this.N = 0; this.win = null; this.clear(); }
  clear() { this.pos = 0; this.fill = 0; this.since = 0; this.hold = null; }
  setup(N, win) {
    if (N === this.N && win === this.win) return;
    this.N = N; this.win = win; this.ring = new Uint8Array(2 * N); this.clear();
    this.re = new Float32Array(N); this.im = new Float32Array(N);
  }
  // u8: interleaved I and Q, `rate` samples a second.
  feed(u8, rate, size, win) {
    this.setup(size, win);
    const N = this.N, n = u8.length >> 1, step = Math.max(N, Math.round(rate / this.hz));
    for (let at = step - this.since; at <= n; at += step) {
      if (at >= N) this.look(u8, at - N, 0);
      else if (this.fill + at >= N) this.look(u8, 0, N - at);
    }
    this.since = (this.since + n) % step;
    // The last N samples, for a look that starts in this chunk and ends in the next.
    const from = Math.max(0, n - N);
    for (let i = from; i < n; i++) { this.ring[2 * this.pos] = u8[2 * i]; this.ring[2 * this.pos + 1] = u8[2 * i + 1]; this.pos = (this.pos + 1) % N; }
    this.fill = Math.min(N, this.fill + n);
  }
  // N samples: the ring's last `old`, then the chunk's from `start`.
  look(u8, start, old) {
    const N = this.N, re = this.re, im = this.im, w = this.win;
    for (let k = 0; k < N; k++) {
      let a, b;
      if (k < old) { const p = 2 * ((this.pos - old + k + N) % N); a = this.ring[p]; b = this.ring[p + 1]; }
      else { const p = 2 * (start + k - old); a = u8[p]; b = u8[p + 1]; }
      re[k] = (a - 127.5) * w[k]; im[k] = (b - 127.5) * w[k];
    }
    AlertDsp.fft(re, im);
    const h = this.hold || (this.hold = new Float32Array(N));
    for (let k = 0; k < N; k++) { const pw = re[k] * re[k] + im[k] * im[k]; if (pw > h[k]) h[k] = pw; }
  }
  // dB, negative frequencies first (as the pipeline's spectrum), and start
  // again. norm: what makes a full-scale tone 0 dB.
  take(norm) {
    const h = this.hold; if (!h) return null;
    this.hold = null;
    const N = this.N, half = N >> 1, out = new Float32Array(N);
    for (let k = 0; k < N; k++) out[k] = 10 * Math.log10(h[(k + half) % N] * norm + 1e-20);
    return out;
  }
}

// The pipeline's window (Blackman-Harris) and what makes a full-scale tone 0 dB
// under it, for looks taken where there is no pipeline.
let made = null;
function lookWindow(N) {
  if (made && made.win.length === N) return made;
  const win = new Float32Array(N);
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const x = 2 * Math.PI * i / (N - 1);
    win[i] = 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x);
    sum += win[i];
  }
  return made = { win, norm: 1 / (sum * sum * 127.5 * 127.5) };
}

module.exports = { PeakLooks, lookWindow };
