import { describe, expect, it } from 'vitest';
import { RealFFT } from './fft.ts';
import { analyse, createAnalyser, type AnalysisOptions, type Peaks, type PeaksChunk } from './spectrum.ts';

// The streamed analysis (createAnalyser) against the one-shot analyse() as it was before it
// was streamed, frozen below: any chunking of the samples and any schedule of take() must
// give the same frames, bit for bit.

// ---- the reference: spectrum.ts's analyse() before the streaming one, unchanged ----

function median(v: Float64Array, n: number): number {
  // insertion sort of a short array
  for (let i = 1; i < n; i++) { const x = v[i]!; let j = i - 1; while (j >= 0 && v[j]! > x) { v[j + 1] = v[j]!; j--; } v[j + 1] = x; }
  return v[n >> 1]!;
}

function referenceAnalyse(pcm: Float32Array, rate: number, o: AnalysisOptions = {}): Peaks {
  const N = o.size ?? 2048, H = o.hop ?? 256;
  const floor = Math.pow(10, -(o.floorDb ?? 50) / 20);
  const fmin = o.fmin ?? 60, fmax = o.fmax ?? 8000;
  const ht = o.hpssTime ?? 0, hf = o.hpssFreq ?? 9;
  const kt = ht > 0 ? ht >> 1 : 0, kf = hf >> 1;
  const fft = new RealFFT(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const frames = Math.max(0, Math.floor((pcm.length - N) / H) + 1);
  const wantPeaks = o.peaks ?? true;
  const maxPeaks = o.maxPeaks ?? 0;
  const x = new Float64Array(N);
  const half = N / 2;
  // rings of the last 2 kt + 2 frames: magnitudes, and the spectra themselves (the phase is
  // only needed at the peaks, of the frame read and the one before)
  const R = 2 * kt + 2;
  const mags = Array.from({ length: R }, () => new Float64Array(half + 1));
  const res = Array.from({ length: R }, () => new Float64Array(half + 1));
  const ims = Array.from({ length: R }, () => new Float64Array(half + 1));
  const wantFlux = (o.fluxLag ?? 1) > 0, lag = Math.max(1, o.fluxLag ?? 1);
  const logRing = Array.from({ length: wantFlux ? lag + 1 : 0 }, () => new Float64Array(half + 1).fill(-20));
  const kmin = Math.max(2, Math.floor((fmin * N) / rate)), kmax = Math.min(half - 2, Math.ceil((fmax * N) / rate));
  const start = new Uint32Array(frames + 1);
  const freqs: number[] = [], magsOut: number[] = [];
  const energy = new Float32Array(frames), flux = new Float32Array(frames);
  const expected = (2 * Math.PI * H) / N; // phase advance of bin k per hop: k * expected
  const tv = new Float64Array(ht || 1), fv = new Float64Array(hf);
  const ACF_LOW = 40, ACF_N = 61;
  const acf = o.acf ? new Float32Array(frames * ACF_N) : undefined;
  const ax = o.acf ? new Float64Array(N) : undefined, are = o.acf ? new Float64Array(half + 1) : undefined, aim = o.acf ? new Float64Array(half + 1) : undefined;
  // each note's lags (samples) at -1/3, 0, +1/3 semitone
  const lags = Array.from({ length: ACF_N * 3 }, (_, j) => rate / (440 * Math.pow(2, (ACF_LOW + Math.floor(j / 3) + ((j % 3) - 1) / 3 - 69) / 12)));
  const peaksOf = (t: number) => {
    const mag = mags[t % R]!, re = res[t % R]!, im = ims[t % R]!, pre = res[(t + R - 1) % R]!, pim = ims[(t + R - 1) % R]!;
    start[t] = freqs.length;
    let max = 0;
    for (let k = kmin; k <= kmax; k++) if (mag[k]! > max) max = mag[k]!;
    const thr = max * floor;
    for (let k = kmin; k <= kmax; k++) {
      const m = mag[k]!;
      if (m < thr || m <= mag[k - 1]! || m < mag[k + 1]!) continue;
      let hz: number;
      if (t > 0) {
        let d = Math.atan2(im[k]!, re[k]!) - Math.atan2(pim[k]!, pre[k]!) - k * expected;
        d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
        hz = ((k + (d * N) / (2 * Math.PI * H)) * rate) / N;
      } else {
        const a = Math.log(mag[k - 1]! + 1e-12), b = Math.log(m + 1e-12), c = Math.log(mag[k + 1]! + 1e-12);
        hz = ((k + (0.5 * (a - c)) / (a - 2 * b + c || 1)) * rate) / N;
      }
      if (hz < fmin || hz > fmax) continue;
      let w = m;
      if (ht > 0) {
        let c = 0;
        for (let u = Math.max(0, t - kt); u <= Math.min(frames - 1, t + kt); u++) tv[c++] = mags[u % R]![k]!;
        const hm = median(tv, c);
        for (let j = 0; j < hf; j++) fv[j] = mag[Math.min(half, Math.max(0, k - kf + j))]!;
        const pm = median(fv, hf);
        w = m * (hm * hm) / (hm * hm + pm * pm + 1e-20);
      }
      freqs.push(hz); magsOut.push(w);
    }
    // only the frame's maxPeaks loudest kept (those at least as loud as the maxPeaks-th)
    const from = start[t]!, count = freqs.length - from;
    if (maxPeaks > 0 && count > maxPeaks) {
      const loud = magsOut.slice(from).sort((x, y) => y - x)[maxPeaks - 1]!;
      let w = from;
      for (let i = from; i < freqs.length; i++) if (magsOut[i]! >= loud) { freqs[w] = freqs[i]!; magsOut[w] = magsOut[i]!; w++; }
      freqs.length = w; magsOut.length = w;
    }
  };
  for (let f = 0; f < frames; f++) {
    if (o.progress && (f & 511) === 0) o.progress(f / frames);
    const off = f * H;
    for (let i = 0; i < N; i++) x[i] = pcm[off + i]! * win[i]!;
    const re = res[f % R]!, im = ims[f % R]!, mag = mags[f % R]!;
    fft.transform(x, re, im);
    let e = 0;
    for (let k = 0; k <= half; k++) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      mag[k] = Math.sqrt(p);
      e += p;
    }
    energy[f] = e;
    const acfEvery = o.acfEvery ?? 1;
    if (acf && f % acfEvery !== 0) acf.copyWithin(f * ACF_N, (f - 1) * ACF_N, f * ACF_N);
    else if (acf && ax && are && aim) {
      for (let k = 0; k <= half; k++) { const c = Math.cbrt(mag[k]!); ax[k] = c; if (k > 0 && k < half) ax[N - k] = c; }
      fft.transform(ax, are, aim);
      for (let n = 0; n < ACF_N; n++) {
        let best = 0;
        for (let j = 0; j < 3; j++) {
          const L = lags[n * 3 + j]!, i = Math.floor(L), fr = L - i;
          if (i + 1 >= half) continue;
          const v = are[i]! * (1 - fr) + are[i + 1]! * fr;
          if (v > best) best = v;
        }
        acf[f * ACF_N + n] = best;
      }
    }
    let fl = 0;
    if (wantFlux) {
      const logMag = logRing[f % (lag + 1)]!, prevLog = logRing[(f + 1) % (lag + 1)]!; // frame f - lag
      for (let k = kmin - 1; k <= kmax + 1; k++) logMag[k] = Math.log(1e-6 + mag[k]!);
      for (let k = kmin; k <= kmax; k++) {
        const p0 = prevLog[k - 1]!, p1 = prevLog[k]!, p2 = prevLog[k + 1]!;
        const before = p0 > p1 ? (p0 > p2 ? p0 : p2) : (p1 > p2 ? p1 : p2);
        const d = logMag[k]! - before;
        if (d > 0) fl += d;
      }
    }
    flux[f] = wantFlux && f >= lag ? fl : 0;
    if (wantPeaks && f - kt >= 0) peaksOf(f - kt);
  }
  if (wantPeaks) for (let t = Math.max(0, frames - kt); t < frames; t++) peaksOf(t);
  start[frames] = freqs.length;
  return { rate, hop: H, frames, start, freq: Float32Array.from(freqs), mag: Float32Array.from(magsOut), energy, flux, ...(acf ? { acf, acfLow: ACF_LOW, acfNotes: ACF_N } : {}) };
}

// ---- the tests ----

const RATE = 48000;

/** A deterministic generator (an LCG), uniform in [0, 1). */
function random(seed: number): () => number {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
}

/** 4 s: a tenth of a second of digital silence, then harmonic tones over a little noise, with
 *  clicks (vertical lines for the harmonic mask) and a chord (more peaks than maxPeaks keeps). */
function signal(): Float32Array {
  const out = new Float32Array(4 * RATE);
  const rnd = random(11);
  for (let i = 0; i < out.length; i++) out[i] = 0.003 * (rnd() - 0.5);
  const tone = (pitch: number, start: number, length: number, gain: number) => {
    const f0 = 440 * 2 ** ((pitch - 69) / 12);
    const s = Math.round(start * RATE), n = Math.round(length * RATE);
    for (let i = 0; i < n && s + i < out.length; i++) {
      const t = i / RATE, env = Math.min(1, t / 0.005, (length - t) / 0.01);
      let v = 0;
      for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * h * f0 * t + h) / h;
      out[s + i] += gain * env * v;
    }
  };
  [62, 66, 69, 74, 71, 67, 64, 62, 69, 76, 74, 73, 71, 69].forEach((p, k) => tone(p, 0.2 + 0.25 * k, 0.24, 0.2));
  for (const p of [50, 57, 62, 66]) tone(p, 1.5, 2, 0.08);
  for (let s = Math.round(0.33 * RATE); s < out.length; s += Math.round(0.37 * RATE)) {
    for (let i = 0; i < 96 && s + i < out.length; i++) out[s + i] += 0.5 * Math.exp(-i / 20) * (rnd() - 0.5);
  }
  out.fill(0, 0, Math.round(0.1 * RATE));
  return out;
}

/** The option sets of the code base: decoder.ts's analyseAudio with its defaults (short, grid,
 *  long), the long window without its mask (experiments/score-follow live), bench/onsets.js and
 *  bench/rust-check.js, the defaults; then every step at once, and a hop longer than the window. */
const OPTION_SETS: [string, AnalysisOptions][] = [
  ['short (analyseAudio)', { size: 1024, hop: 256, acf: true, acfEvery: 1, fluxLag: 4, peaks: false }],
  ['grid (analyseAudio)', { size: 2048, hop: 256, fluxLag: 4, peaks: false }],
  ['long (analyseAudio)', { size: 8192, hop: 1024, fluxLag: 0, hpssTime: 3, hpssFreq: 9, maxPeaks: 60 }],
  ['long without mask', { size: 8192, hop: 1024, fluxLag: 0, hpssTime: 0, hpssFreq: 9, maxPeaks: 60 }],
  ['bench short', { size: 2048, hop: 256, acf: true, peaks: false, fluxLag: 4 }],
  ['bench long', { size: 4096, hop: 512, hpssTime: 5, hpssFreq: 9, maxPeaks: 60 }],
  ['defaults', {}],
  ['everything', { size: 1024, hop: 256, hpssTime: 9, hpssFreq: 7, maxPeaks: 20, acf: true, acfEvery: 3, fluxLag: 2, floorDb: 40, fmin: 100, fmax: 5000 }],
  ['hop over window', { size: 512, hop: 700, hpssTime: 3, acf: true, acfEvery: 2 }],
];

const bitsOf = (a: Float32Array | Uint32Array) => new Uint32Array(a.buffer, a.byteOffset, a.length);

/** The first index where the two arrays' bits differ (-1: none; -2: lengths differ). */
function firstDiff(a: Float32Array | Uint32Array | undefined, b: Float32Array | Uint32Array | undefined): number {
  if (!a || !b) return a === b ? -1 : -2;
  if (a.length !== b.length) return -2;
  const x = bitsOf(a), y = bitsOf(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return i;
  return -1;
}

function expectSame(got: Peaks, want: Peaks): void {
  expect(got.rate).toBe(want.rate);
  expect(got.hop).toBe(want.hop);
  expect(got.frames).toBe(want.frames);
  expect(Object.keys(got)).toEqual(Object.keys(want));
  for (const k of ['start', 'freq', 'mag', 'energy', 'flux', 'acf'] as const) expect([k, firstDiff(got[k], want[k])]).toEqual([k, -1]);
  expect(got.acfLow).toBe(want.acfLow);
  expect(got.acfNotes).toBe(want.acfNotes);
}

/** The stretches put back together, checked on the way: consecutive, starts counted from each
 *  stretch's own first peak. */
function concat(chunks: PeaksChunk[]): Peaks {
  let frames = 0, peaks = 0;
  for (const c of chunks) {
    if (c.firstFrame !== frames || c.start.length !== c.frames + 1 || c.start[0] !== 0 || c.start[c.frames] !== c.freq.length || c.mag.length !== c.freq.length
      || c.energy.length !== c.frames || c.flux.length !== c.frames || (c.acf && c.acf.length !== c.frames * c.acfNotes!)) {
      throw new Error(`stretch from frame ${c.firstFrame} malformed (frames so far ${frames})`);
    }
    frames += c.frames; peaks += c.freq.length;
  }
  const first = chunks[0]!;
  const start = new Uint32Array(frames + 1), freq = new Float32Array(peaks), mag = new Float32Array(peaks);
  const energy = new Float32Array(frames), flux = new Float32Array(frames);
  const acf = first.acf ? new Float32Array(frames * first.acfNotes!) : undefined;
  let f = 0, p = 0;
  for (const c of chunks) {
    for (let t = 0; t < c.frames; t++) start[f + t] = p + c.start[t]!;
    freq.set(c.freq, p); mag.set(c.mag, p);
    energy.set(c.energy, f); flux.set(c.flux, f);
    if (acf) acf.set(c.acf!, f * first.acfNotes!);
    f += c.frames; p += c.freq.length;
  }
  start[frames] = p;
  return { rate: first.rate, hop: first.hop, frames, start, freq, mag, energy, flux, ...(acf ? { acf, acfLow: first.acfLow, acfNotes: first.acfNotes } : {}) };
}

type Chunking = number | 'random' | 'whole';
type Schedule = 'end' | 'each' | 'random';

/** The signal pushed in chunks, take() called on the schedule, then finish(). */
function streamed(pcm: Float32Array, o: AnalysisOptions, chunking: Chunking, schedule: Schedule): Peaks {
  const a = createAnalyser(RATE, o);
  const chunks: PeaksChunk[] = [];
  const keep = (c: PeaksChunk) => { if (c.frames > 0 || chunks.length === 0) chunks.push(c); else if (c.firstFrame !== chunks[chunks.length - 1]!.firstFrame + chunks[chunks.length - 1]!.frames || c.freq.length > 0) throw new Error('empty stretch out of place'); };
  const sizes = random(5), takes = random(9);
  for (let i = 0; i < pcm.length;) {
    const n = chunking === 'whole' ? pcm.length : chunking === 'random' ? 1 + Math.floor(sizes() * 12000) : chunking;
    a.push(pcm.subarray(i, i + n));
    i += n;
    if (schedule === 'each' || (schedule === 'random' && takes() < 0.1)) keep(a.take());
  }
  keep(a.finish());
  return concat(chunks);
}

describe('the streamed spectral analysis', () => {
  const pcm = signal();
  for (const [label, o] of OPTION_SETS) {
    describe(label, () => {
      const want = referenceAnalyse(pcm, RATE, o);

      it('analyse() gives the reference result, progress included', { timeout: 60_000 }, () => {
        const pg: number[] = [], pw: number[] = [];
        expectSame(analyse(pcm, RATE, { ...o, progress: r => pg.push(r) }), referenceAnalyse(pcm, RATE, { ...o, progress: r => pw.push(r) }));
        expect(pg).toEqual(pw);
        expectSame(analyse(pcm, RATE, o), want);
      });

      for (const chunking of [1, 997, 4096, 'random', 'whole'] as Chunking[]) {
        for (const schedule of ['end', 'each', 'random'] as Schedule[]) {
          // (a sample at a time, a take() after each: some 200 000 calls)
          it(`chunks of ${chunking}, take() ${schedule}`, { timeout: 60_000 }, () => {
            expectSame(streamed(pcm, o, chunking, schedule), want);
          });
        }
      }

      it('completes each frame once the frames its mask reads are in', () => {
        const N = o.size ?? 2048, H = o.hop ?? 256;
        const pending = (o.peaks ?? true) ? (o.hpssTime ?? 0) >> 1 : 0;
        const a = createAnalyser(RATE, o);
        let pushed = 0, taken = 0;
        for (let i = 0; i < pcm.length; i += 997) {
          a.push(pcm.subarray(i, i + 997));
          pushed = Math.min(pcm.length, i + 997);
          taken += a.take().frames;
          const analysed = pushed >= N ? Math.floor((pushed - N) / H) + 1 : 0;
          expect(taken).toBe(Math.max(0, analysed - pending));
        }
        const last = a.finish();
        expect(last.firstFrame).toBe(taken);
        expect(taken + last.frames).toBe(want.frames);
        const after = a.take();
        expect([after.firstFrame, after.frames, after.freq.length]).toEqual([want.frames, 0, 0]);
        expect(() => a.push(pcm.subarray(0, 10))).toThrow();
      });
    });
  }

  it('gives nothing for a recording shorter than a window', () => {
    for (const n of [0, 1, 2047]) expectSame(analyse(pcm.subarray(0, n), RATE, {}), referenceAnalyse(pcm.subarray(0, n), RATE, {}));
    const a = createAnalyser(RATE, {});
    a.push(pcm.subarray(0, 2047));
    expect(a.take().frames).toBe(0);
    expectSame(concat([a.finish()]), referenceAnalyse(pcm.subarray(0, 2047), RATE, {}));
  });
});
