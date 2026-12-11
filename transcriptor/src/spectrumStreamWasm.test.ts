import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import init, { Analyzer, analyse, type Spectrum } from '../../vendor/cadence-transcriptor/cadence_transcriptor.js';

// The WebAssembly Analyzer (rust/src/lib.rs, the SIMD build Cadence loads) taken a stretch at a
// time against its one-shot analysis: any chunking and any schedule of take() must give the
// same frames, bit for bit (spectrumStream.test.ts does the same for spectrum.ts).

const RATE = 48000;

/** 4 s of harmonic tones, a chord and clicks over a little noise, after digital silence. */
function signal(): Float32Array {
  const out = new Float32Array(4 * RATE);
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
  for (let i = 0; i < out.length; i++) out[i] = 0.003 * (rnd() - 0.5);
  const tone = (pitch: number, start: number, length: number, gain: number) => {
    const f0 = 440 * 2 ** ((pitch - 69) / 12), s = Math.round(start * RATE), n = Math.round(length * RATE);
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

/** Analyzer's arguments after the rate: size, hop, floor_db, fmin, fmax, hpss_time, hpss_freq,
 *  acf, acf_every, peaks, flux_lag, max_peaks, energy — decoder.ts's analyseAudio (short, grid,
 *  long as transcriptorInit.ts's nativeAnalyse passes them), the unified decoder's long window
 *  (front.ts LONG_ANALYSIS: no energy), then every step at once. */
type Args = [number, number, number, number, number, number, number, boolean, number, boolean, number, number, boolean];
const SETS: [string, Args][] = [
  ['short (analyseAudio)', [1024, 256, 50, 60, 8000, 0, 9, true, 1, false, 4, 0, true]],
  ['grid (analyseAudio)', [2048, 256, 50, 60, 8000, 0, 9, false, 1, false, 4, 0, true]],
  ['long (analyseAudio)', [8192, 1024, 50, 60, 8000, 3, 9, false, 1, true, 0, 60, true]],
  ['long (unified front)', [8192, 1024, 50, 60, 8000, 3, 9, false, 1, true, 0, 60, false]],
  ['everything', [1024, 256, 40, 100, 5000, 9, 7, true, 3, true, 2, 20, true]],
];

interface Plain { first: number; frames: number; start: Uint32Array; freq: Float32Array; mag: Float32Array; energy: Float32Array; flux: Float32Array; acf: Float32Array }

function plain(s: Spectrum): Plain {
  try {
    return { first: s.first(), frames: s.frames(), start: s.start(), freq: s.freq(), mag: s.mag(), energy: s.energy(), flux: s.flux(), acf: s.acf() };
  } finally {
    s.free();
  }
}

/** a's bits appended to `to`. */
function addBits(to: number[], a: Float32Array): void {
  const b = new Uint32Array(a.buffer, a.byteOffset, a.length);
  for (let i = 0; i < b.length; i++) to.push(b[i]!);
}

/** The stretches put back together (checked consecutive), as bits. */
function concat(parts: Plain[]) {
  const out = { frames: 0, start: [] as number[], freq: [] as number[], mag: [] as number[], energy: [] as number[], flux: [] as number[], acf: [] as number[] };
  for (const p of parts) {
    if (p.first !== out.frames || p.start.length !== p.frames + 1 || p.start[0] !== 0 || p.start[p.frames] !== p.freq.length) throw new Error(`stretch from frame ${p.first} malformed`);
    const base = out.freq.length;
    for (let t = 0; t < p.frames; t++) out.start.push(base + p.start[t]!);
    out.frames += p.frames;
    addBits(out.freq, p.freq); addBits(out.mag, p.mag);
    addBits(out.energy, p.energy); addBits(out.flux, p.flux); addBits(out.acf, p.acf);
  }
  out.start.push(out.freq.length);
  return out;
}

describe('the WebAssembly analysis taken a stretch at a time', () => {
  beforeAll(async () => {
    await init(readFileSync(resolve(__dirname, '../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm')));
  });
  const pcm = signal();

  for (const [label, args] of SETS) {
    // chunking 0: random sizes; a sample at a time is slow across the module's boundary
    for (const chunking of [1, 997, 4096, 0, Infinity]) {
      for (const schedule of ['end', 'each', 'random']) {
        it(`${label}: chunks of ${chunking || 'random'}, take() ${schedule}`, { timeout: 60_000 }, () => {
          const want = concat([plain(analyse(pcm, RATE, ...args))]);
          expect(want.frames).toBeGreaterThan(0);
          let s1 = 5, s2 = 9;
          const sizes = () => { s1 = (s1 * 1103515245 + 12345) & 0x7fffffff; return s1 / 0x80000000; };
          const takes = () => { s2 = (s2 * 1103515245 + 12345) & 0x7fffffff; return s2 / 0x80000000; };
          const a = new Analyzer(RATE, ...args);
          const parts: Plain[] = [];
          for (let i = 0; i < pcm.length;) {
            const n = chunking === 0 ? 1 + Math.floor(sizes() * 12000) : chunking;
            a.push(pcm.subarray(i, i + n));
            i += n;
            if (schedule === 'each' || (schedule === 'random' && takes() < 0.1)) {
              const p = plain(a.take());
              if (p.frames > 0 || parts.length === 0) parts.push(p);
            }
          }
          parts.push(plain(a.finish()));
          expect(concat(parts)).toEqual(want);
        });
      }
    }
  }
});

// Every SIMD step of rust/src/lib.rs does the scalar code's operations lane by lane: the build
// without SIMD (scalar code only) must give the same analysis, bit for bit.
describe('the WebAssembly analysis with and without SIMD', () => {
  const VENDOR = resolve(__dirname, '../../vendor/cadence-transcriptor');
  /** A module of its own (the glue keeps the first build it is given) running each set at once. */
  async function run(wasm: string) {
    vi.resetModules();
    const glue = await import('../../vendor/cadence-transcriptor/cadence_transcriptor.js');
    await glue.default(readFileSync(resolve(VENDOR, wasm)));
    return SETS.map(([, args]) => concat([plain(glue.analyse(signal(), RATE, ...args))]));
  }

  it('gives the same frames, peaks and onset values', { timeout: 60_000 }, async () => {
    const simd = await run('cadence_transcriptor_bg_simd.wasm');
    const scalar = await run('cadence_transcriptor_bg.wasm');
    for (let i = 0; i < SETS.length; i++) {
      expect(simd[i]!.frames, SETS[i]![0]).toBeGreaterThan(0);
      expect(simd[i], SETS[i]![0]).toEqual(scalar[i]);
    }
  });
});
