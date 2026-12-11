// p0 (2026-12-08): the deterministic ~60 s test signal of the unified decoder's golden references
// (p0/golden/*.json, made by p0/golden.mjs). Standalone, no imports: the app's test copies this file VERBATIM
// and rebuilds the signal bit for bit in any JavaScript engine.
//
// Bit-identical by construction: only IEEE-754 basic operations (+ - * /, correctly rounded everywhere),
// Math.floor, Math.min, Math.imul and integer shifts. NO Math.sin / Math.pow / Math.exp (their last bit
// differs between engines): the sine is a fixed polynomial, the equal-tempered ratios are literals,
// octaves are exact doublings, the noise is a 32-bit LCG. Samples are written into a Float32Array (one
// rounding, deterministic).
//
// The signal (48 kHz mono, 60 s = 2 880 000 samples):
//   0    - 3 s     silent opening: the noise floor only (uniform noise, amplitude 0.0004 peak to peak)
//   3    - 22.2 s  tune A: a reel in D, quaver 0.15 s, parts A A B B (4 x 32 quavers), 6 harmonics (1/h),
//                  level 0.18, plus the same line an octave down at 0.06 (a second instrument)
//   22.2 - 27 s    a pause (noise only)
//   27   - 50.04 s tune B: a jig in G, quaver 0.16 s, parts A A B B A B (6 x 24 quavers), 4 harmonics,
//                  level 0.2, over a G2 drone (3 harmonics, 0.04) from 27 to 50.04 s
//   50.04 - 60 s   the ending: noise only
// Notes: each [MIDI, quavers]; consecutive equal pitches are separate notes (re-articulated: repeated notes).
// Each note: linear attack 5 ms, linear release over its last 10 ms (as transcriptor/src/golden.ts).

export const SYNTH_RATE = 48000;
export const SYNTH_SECONDS = 60;

/** 2^(k/12), k = 0..11, as literals (correctly rounded doubles). */
const SEMI = [1, 1.0594630943592953, 1.122462048309373, 1.189207115002721, 1.2599210498948732, 1.3348398541700344,
  1.4142135623730951, 1.4983070768766815, 1.5874010519681994, 1.681792830507429, 1.7817974362806785, 1.8877486253633868];

/** Frequency of a MIDI note, A4 = 440 Hz: 440 x 2^(k/12) x 2^octaves (exact doublings / halvings). */
export function midiHz(m: number): number {
  let d = m - 69, oct = 0;
  while (d < 0) { d += 12; oct--; }
  while (d >= 12) { d -= 12; oct++; }
  let f = 440 * SEMI[d]!;
  for (; oct > 0; oct--) f *= 2;
  for (; oct < 0; oct++) f /= 2;
  return f;
}

const TWO_PI = 6.283185307179586;
/** sin(2 pi x) for any x, by range reduction to [-1/4, 1/4] and an odd Taylor polynomial of degree 13
 *  (|error| < 1e-9): basic operations only. */
export function sin2pi(x: number): number {
  let y = x - Math.floor(x);          // [0, 1)
  let sign = 1;
  if (y >= 0.5) { y -= 0.5; sign = -1; } // sin(2 pi (y + 1/2)) = -sin(2 pi y), y in [0, 1/2)
  if (y > 0.25) y = 0.5 - y;          // sin(2 pi y) = sin(2 pi (1/2 - y)), y in [0, 1/4]
  const z = TWO_PI * y, z2 = z * z;
  // z - z^3/3! + z^5/5! - ... - z^11/11! + z^13/13!
  const p = z * (1 + z2 * (-1 / 6 + z2 * (1 / 120 + z2 * (-1 / 5040 + z2 * (1 / 362880 + z2 * (-1 / 39916800 + z2 * (1 / 6227020800)))))));
  return sign * p;
}

/** Adds one note: `harmonics` partials at 1/h, linear attack 5 ms, linear release over the last 10 ms. */
function addTone(out: Float32Array, scratch: Float64Array, midi: number, start: number, length: number, gain: number, harmonics: number): void {
  const f0 = midiHz(midi);
  const s = Math.floor(start * SYNTH_RATE + 0.5), n = Math.floor(length * SYNTH_RATE + 0.5);
  for (let k = 0; k < n && s + k < out.length; k++) {
    const x = k / SYNTH_RATE;
    const env = Math.min(1, x / 0.005, (length - x) / 0.01);
    let v = 0;
    for (let h = 1; h <= harmonics; h++) v += sin2pi(h * f0 * x) / h;
    scratch[s + k]! += gain * env * v;
  }
}

/** Plays a line of [MIDI, quavers] from `t0` (s), quaver `q` (s); returns the end time. */
function addLine(out: Float32Array, scratch: Float64Array, line: number[][], t0: number, q: number, gain: number, harmonics: number, octaveGain: number): number {
  let t = t0;
  for (const [m, d] of line) {
    const len = d! * q;
    addTone(out, scratch, m!, t, len, gain, harmonics);
    if (octaveGain > 0) addTone(out, scratch, m! - 12, t, len, octaveGain, 4);
    t += len;
  }
  return t;
}

// Tune A, a reel in D: parts of 32 quavers.
const REEL_A = [[74, 1], [69, 1], [66, 1], [69, 1], [74, 1], [76, 1], [78, 1], [76, 1], [74, 1], [71, 1], [69, 1], [66, 1], [64, 1], [66, 1], [67, 1], [69, 1],
  [74, 1], [69, 1], [66, 1], [69, 1], [74, 1], [76, 1], [78, 1], [81, 1], [79, 1], [78, 1], [76, 1], [74, 1], [76, 2], [74, 1], [74, 1]];
const REEL_B = [[78, 1], [79, 1], [81, 1], [78, 1], [79, 1], [78, 1], [76, 1], [74, 1], [76, 1], [78, 1], [79, 1], [76, 1], [74, 1], [73, 1], [71, 1], [69, 1],
  [78, 1], [79, 1], [81, 2], [79, 1], [78, 1], [76, 1], [74, 1], [71, 1], [73, 1], [74, 1], [76, 1], [74, 2], [73, 1], [74, 1]];
// Tune B, a jig in G: parts of 24 quavers.
const JIG_A = [[67, 1], [71, 1], [74, 1], [74, 1], [71, 1], [74, 1], [72, 1], [76, 1], [74, 1], [72, 1], [71, 1], [69, 1],
  [67, 1], [71, 1], [74, 1], [79, 1], [78, 1], [76, 1], [74, 1], [71, 1], [69, 1], [67, 2], [67, 1]];
const JIG_B = [[79, 1], [78, 1], [79, 1], [81, 1], [79, 1], [78, 1], [76, 1], [74, 1], [72, 1], [71, 1], [72, 1], [74, 1],
  [79, 1], [78, 1], [79, 1], [81, 1], [83, 1], [81, 1], [79, 1], [74, 1], [71, 1], [67, 1], [69, 1], [71, 1]];

export const SYNTH_LAYOUT = { tuneA: { start: 3, quaver: 0.15, parts: 'AABB' }, pause: [22.2, 27], tuneB: { start: 27, quaver: 0.16, parts: 'AABBAB' } };

/** The ~60 s test signal (see the header). */
export function synthSignal(): Float32Array {
  const N = SYNTH_RATE * SYNTH_SECONDS;
  const out = new Float32Array(N);
  const acc = new Float64Array(N);
  let seed = 12345;
  for (let i = 0; i < N; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) | 0; acc[i] = 0.0004 * ((seed >>> 8) / 16777216 - 0.5); }
  let t = 3;
  for (const p of ['A', 'A', 'B', 'B']) t = addLine(out, acc, p === 'A' ? REEL_A : REEL_B, t, 0.15, 0.18, 6, 0.06);
  let u = 27;
  for (const p of ['A', 'A', 'B', 'B', 'A', 'B']) u = addLine(out, acc, p === 'A' ? JIG_A : JIG_B, u, 0.16, 0.2, 4, 0);
  addTone(out, acc, 43, 27, u - 27, 0.04, 3);
  for (let i = 0; i < N; i++) out[i] = acc[i]!;
  return out;
}
