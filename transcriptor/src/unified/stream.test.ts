import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import init, { Analyzer } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { goldenSignal } from '../golden.ts';
import { resample } from '../decoder.ts';
import { synthSignal } from './test/synthSignal.ts';
import { createUnifiedDecoder, decodeFile, frameTime, type UnifiedConfig, type UnifiedDecoder, type UnifiedNote } from './stream.ts';
import { createResampler } from './resample.ts';
import { wasmAnalyser } from './wasm.ts';
import { detectKey, detectKeyFromChroma } from './key.ts';
import { RATE } from './recipe.ts';

// The unified decoder as a stream: whatever the chunking, the same notes, feeds and "as known now"
// readings; a recording fed live gives a file's notes exactly; hours of audio in bounded memory.
// golden.test.ts checks the numbers themselves against the research decoder.

/** pcm pushed in chunks of `size` samples (0: random sizes up to 12 000), stopping exactly at each
 *  time of `stops` (s) to call `at`. */
function feed(d: UnifiedDecoder, pcm: Float32Array, size: number, stops: number[] = [], at: (T: number) => void = () => {}, seed0 = 5): void {
  let i = 0, seed = seed0;
  for (const T of [...stops, Infinity]) {
    const end = T === Infinity ? pcm.length : Math.round(T * RATE);
    while (i < end) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const n = Math.min(end - i, size === 0 ? 1 + (seed % 12000) : size);
      d.push(pcm.subarray(i, i + n));
      i += n;
    }
    if (T !== Infinity) at(T);
  }
}

/** Everything a decoder hands out: readings as known at each stop, settled notes, feeds. */
function run(cfg: UnifiedConfig, pcm: Float32Array, size: number, stops: number[]) {
  const d = createUnifiedDecoder(cfg);
  const seen: unknown[] = [];
  // (what settles when depends on the chunking; what has settled by the end does not)
  const settled = { main: [] as UnifiedNote[], op: [] as UnifiedNote[] };
  const drain = () => { settled.main.push(...d.takeSettled()); settled.op.push(...d.takeSettledOpinion()); };
  feed(d, pcm, size, stops, T => {
    seen.push([T, d.knownFrames, d.notes(T - 10), d.opinionNotes(T - 10)]);
    drain();
  });
  drain();
  d.finish();
  drain();
  const play = d.takePlay(), bpm = d.takeBpm();
  return { seen, settled, play: Array.from(play.rows), post: Array.from(play.posteriors), bpm: Array.from(bpm.classes) };
}

describe('the unified decoder fed in chunks', () => {
  const synth = synthSignal();
  const cases: [string, Float32Array, UnifiedConfig][] = [
    ['golden signal, Play-along + BPM', goldenSignal(), { play: true, bpm: true }],
    ['25 s of the synthetic session, the live recognition (BPM, opinion)', synth.subarray(0, 25 * RATE), { bpm: true }],
  ];
  for (const [label, pcm, cfg] of cases) {
    it(`${label}: any chunking, the same results`, { timeout: 180_000 }, () => {
      const stops = Array.from({ length: Math.floor(pcm.length / RATE) * 2 - 1 }, (_, i) => 0.5 * (i + 1));
      const want = run(cfg, pcm, 0, stops);
      expect(want.settled.main.length).toBeGreaterThan(20);
      if (cfg.play) expect(want.play.length).toBeGreaterThan(0);
      if (cfg.bpm) expect(want.bpm.length).toBeGreaterThan(0);
      for (const size of [127, 1000, 4096, pcm.length]) expect(run(cfg, pcm, size, stops)).toEqual(want);
      // a sample at a time, on the first 1.5 s
      const short = pcm.subarray(0, 1.5 * RATE);
      expect(run(cfg, short, 1, [0.5, 1])).toEqual(run(cfg, short, 0, [0.5, 1]));
    });
  }
});

describe('a recording fed live', () => {
  it('gives a file\'s notes exactly, and settles them as the sound goes on', { timeout: 120_000 }, () => {
    const pcm = synthSignal();
    const d = createUnifiedDecoder({ bpm: true });
    const notes: UnifiedNote[] = [], op: UnifiedNote[] = [];
    const drain = () => { notes.push(...d.takeSettled()); op.push(...d.takeSettledOpinion()); };
    let behind = 0;
    feed(d, pcm, 0, Array.from({ length: 59 }, (_, i) => i + 1), T => {
      drain();
      // (the settled point trails the sound by a few seconds at most)
      if (T > 10) behind = Math.max(behind, T - frameTime(d.settledFrame));
    }, 17);
    expect(notes.length).toBeGreaterThan(200);
    // (7.2 s at most here: in the pauses the paths agree late)
    expect(behind).toBeLessThan(10);
    d.finish();
    drain();
    const file = decodeFile(pcm, RATE);
    expect(file.notes.length).toBeGreaterThan(200);
    expect(notes).toEqual(file.notes);
    expect(op).toEqual(file.opinionNotes);
  });
});

describe('a long pause', () => {
  it('stays silent, however long: the voicing level is read since the start', { timeout: 120_000 }, () => {
    // the synthetic session cut at 25 s (in its pause), 90 s of its own noise floor, then its jig
    const s = synthSignal(), P = 90, pcm = new Float32Array(s.length + P * RATE);
    pcm.set(s.subarray(0, 25 * RATE), 0);
    for (let i = 0; i < P * RATE; i++) pcm[25 * RATE + i] = s[i % (3 * RATE)]!;
    pcm.set(s.subarray(25 * RATE), (25 + P) * RATE);
    const inPause = (musicHold: boolean) => decodeFile(pcm, RATE, { opinion: false, musicHold }).notes.filter(n => n.onset >= 25.3 && n.onset < 25 + P).length;
    // (the whole-recording level's own handful every 10 s: 29 notes; every statistic over the past
    // 60 s, step 0's window of 08-12, voiced the pause against itself once the music had left it: 445)
    expect(inPause(true)).toBeLessThan(60);
    expect(inPause(false)).toBeLessThan(60);
  });
});

describe('a silent opening', () => {
  // 30 s of the synthetic session's own noise floor before it (with its own 3 s: 33 s before the reel)
  const s = synthSignal(), O = 30, pcm = new Float32Array(s.length + O * RATE);
  for (let i = 0; i < O * RATE; i++) pcm[i] = s[i % (3 * RATE)]!;
  pcm.set(s, O * RATE);
  const music = O + 3;
  const notesOf = (x: Float32Array, musicHold = true) => decodeFile(x, RATE, { opinion: false, musicHold }).notes;
  const before = (ns: UnifiedNote[]) => ns.filter(n => n.onset < music - 0.3).length;

  it('stays silent until the music: the level is held until music is detected', { timeout: 120_000 }, () => {
    // (measured: 10 notes, as the whole-recording decoder, its own handful in that noise; without the
    // hold the level, a quantile of the opening itself, heard it once it outnumbered the prior: 343)
    const held = notesOf(pcm), old = notesOf(pcm, false);
    expect(before(held)).toBeLessThan(20);
    expect(before(old)).toBeGreaterThan(150);
    // the music itself: the same notes once it has begun (the level is then the recipe's exactly)
    const key = (n: UnifiedNote) => `${n.cls}:${n.t0}:${n.t1}`;
    expect(held.filter(n => n.onset >= music + 1).map(key)).toEqual(old.filter(n => n.onset >= music + 1).map(key));
  });

  it('keeps every note of a quiet capture (30 dB under the synthetic session, its noise floor kept)', { timeout: 120_000 }, () => {
    const g = Math.pow(10, -30 / 20), quiet = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) quiet[i] = i < music * RATE ? pcm[i]! : pcm[i]! * g + s[i % (3 * RATE)]!;
    const held = notesOf(quiet), old = notesOf(quiet, false);
    const inMusic = (ns: UnifiedNote[]) => ns.filter(n => n.onset >= music);
    expect(before(held)).toBeLessThan(20);
    expect(inMusic(held).length).toBeGreaterThan(240);
    // the music's notes from its first second on as without the hold (the first one kept besides)
    const later = (ns: UnifiedNote[]) => ns.filter(n => n.onset >= music + 1);
    expect(later(held)).toEqual(later(old));
    expect(inMusic(held).length).toBeGreaterThanOrEqual(inMusic(old).length);
  });

  it('stays silent after a short sound (a note tried, then the wait): the silence never enters the level', { timeout: 120_000 }, () => {
    // 2 s of noise floor, the reel's first 0.4 s, 60 s of noise floor, then the synthetic session
    const L = 60, blip = s.subarray(3 * RATE, 3.4 * RATE), x = new Float32Array((2 + L) * RATE + blip.length + s.length);
    for (let i = 0; i < 2 * RATE; i++) x[i] = s[i % (3 * RATE)]!;
    x.set(blip, 2 * RATE);
    const a = 2 * RATE + blip.length;
    for (let i = 0; i < L * RATE; i++) x[a + i] = s[i % (3 * RATE)]!;
    x.set(s, a + L * RATE);
    const inSilence = (ns: UnifiedNote[]) => ns.filter(n => n.onset >= 2.9 && n.onset < 2.4 + L - 0.3).length;
    // (research, voicing/: 18 notes, the whole-recording decoder's 19; the hold without its gate 554,
    // the level as before it 554: the 0.4 s and the prior outnumbered after ~10 s)
    expect(inSilence(notesOf(x))).toBeLessThan(40);
    expect(inSilence(notesOf(x, false))).toBeGreaterThan(300);
  });
});

describe('music that grows quieter', () => {
  it('is still heard 30 dB lower (a phone put in a pocket), and the silence after it stays silent', { timeout: 120_000 }, () => {
    // the synthetic session's reel, its jig three times 30 dB lower over the same noise floor, then 60 s of that floor
    const s = synthSignal(), reel = s.subarray(3 * RATE, 22.2 * RATE), jig = s.subarray(27 * RATE, 50 * RATE);
    const g = Math.pow(10, -30 / 20), quiet = reel.length, silence = quiet + 3 * jig.length, x = new Float32Array(silence + 60 * RATE);
    x.set(reel, 0);
    for (let i = quiet; i < x.length; i++) x[i] = s[i % (3 * RATE)]! + (i < silence ? jig[(i - quiet) % jig.length]! * g : 0);
    const between = (ns: UnifiedNote[], a: number, b: number) => ns.filter(n => n.onset >= a / RATE + 0.3 && n.onset < b / RATE).length;
    const now = decodeFile(x, RATE, { opinion: false }).notes, old = decodeFile(x, RATE, { opinion: false, musicHold: false }).notes;
    // (the level comes down once the last 10 s of music are the quiet ones: the last two jigs whole)
    const from = quiet + jig.length;
    expect(between(now, from, silence)).toBeGreaterThan(240);
    expect(between(old, from, silence)).toBeLessThan(40);
    expect(between(now, silence, x.length)).toBeLessThan(40);
  });

  it('does not let a noisy room be written after it: only pitched sound is read at the lowered level', { timeout: 120_000 }, () => {
    // the reel, 15 s of the jig 25 dB lower, then 30 s of a room with no music (pink noise, -50 dB rms)
    const s = synthSignal(), reel = s.subarray(3 * RATE, 22.2 * RATE), jig = s.subarray(27 * RATE, 42 * RATE), room = new Float32Array(30 * RATE);
    let seed = 7, a = 0, b = 0, c = 0, e = 0;
    for (let i = 0; i < room.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      const w = (seed >>> 0) / 4294967296 - 0.5;
      a = 0.99765 * a + w * 0.099046; b = 0.963 * b + w * 0.2965164; c = 0.57 * c + w * 1.0526913;
      room[i] = a + b + c + w * 0.1848; e += room[i]! ** 2;
    }
    const g = Math.pow(10, -25 / 20), k = Math.pow(10, -50 / 20) / Math.sqrt(e / room.length), from = reel.length + jig.length;
    const x = new Float32Array(from + room.length);
    x.set(reel, 0);
    for (let i = 0; i < jig.length; i++) x[reel.length + i] = jig[i]! * g;
    for (let i = 0; i < room.length; i++) x[from + i] = room[i]! * k;
    const notes = decodeFile(x, RATE, { opinion: false }).notes;
    expect(notes.filter(n => n.onset >= reel.length / RATE && n.onset < from / RATE).length).toBeGreaterThan(60);
    // (10 or so, as before any quiet music; with the lowered level read at every frame, over 200)
    expect(notes.filter(n => n.onset >= from / RATE + 0.3).length).toBeLessThan(25);
  });
});

describe('settled notes nobody takes', () => {
  it('are not kept with `settled: false`, and the readings as known now are unchanged', { timeout: 120_000 }, () => {
    const pcm = synthSignal().subarray(0, 30 * RATE);
    const make = (settled: boolean | undefined) => createUnifiedDecoder({ bpm: true, settled });
    const kept = make(undefined), dropped = make(false);
    for (const d of [kept, dropped]) feed(d, pcm, 4800);
    // (by default they wait for takeSettled(): a live recording's notes, never taken, grew for
    // hours — 2026-12-08 review)
    expect(kept.held()['untaken']).toBeGreaterThan(50);
    expect(dropped.held()['untaken']).toBe(0);
    expect(dropped.takeSettled()).toEqual([]);
    expect(dropped.notes(20)).toEqual(kept.notes(20));
    expect(dropped.opinionNotes(20)).toEqual(kept.opinionNotes(20));
    expect(dropped.takeBpm()).toEqual(kept.takeBpm());
  });
});

describe('the unified decoder over 20 minutes', () => {
  beforeAll(async () => {
    await init(readFileSync(fileURLToPath(new URL('../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm', import.meta.url))));
  });

  it('holds bounded memory (WebAssembly analysis; the live recognition and its BPM)', { timeout: 300_000 }, () => {
    const one = synthSignal();
    const d = createUnifiedDecoder({ bpm: true, analyser: wasmAnalyser(Analyzer) });
    const held: Record<string, number>[] = [];
    let notes = 0;
    for (let m = 0; m < 20; m++) {
      for (let i = 0; i < one.length; i += 4800) d.push(one.subarray(i, i + 4800));
      notes += d.takeSettled().length + d.takeSettledOpinion().length;
      d.takePlay(); d.takeBpm();
      held.push(d.held());
    }
    d.finish();
    // the notes keep coming (about 510 a minute, both readings), the readiness rule never runs ahead
    expect(notes).toBeGreaterThan(19 * 480);
    expect(d.late).toBe(0);
    // every store as large at 20 minutes as it was by 5 (a doubling of capacity at most)
    const early = held.slice(2, 5), last = held[19]!;
    for (const [k, v] of Object.entries(last)) {
      const before = Math.max(64, ...early.map(h => h[k] ?? 0));
      if (v > 2 * before) expect([k, v]).toEqual([k, before]);
    }
    const total = (h: Record<string, number>) => Object.values(h).reduce((a, b) => a + b, 0);
    expect(total(last)).toBeLessThan(1.25 * total(held[4]!));
    // (what the medians and the 10 s sustain and drone windows read, not the 20 minutes: see the
    // report of held(); ~0.39e6 values, the files' 60 s window and the double lane held ~0.87e6)
    expect(total(last)).toBeLessThan(0.5e6);
  });

  it('agrees with the JS analysis through the WebAssembly one', { timeout: 120_000 }, () => {
    const pcm = synthSignal();
    const js = decodeFile(pcm, RATE).notes, wasm = decodeFile(pcm, RATE, { analyser: wasmAnalyser(Analyzer) }).notes;
    const key = (n: UnifiedNote) => `${n.cls}:${n.t0}:${n.t1}`;
    const same = new Set(js.map(key));
    expect(Math.abs(wasm.length - js.length)).toBeLessThanOrEqual(2);
    expect(wasm.filter(n => same.has(key(n))).length / js.length).toBeGreaterThan(0.97);
  });
});

describe('samples that are not numbers', () => {
  it('are read as silence, the rest of the recording heard as if they were zeros', { timeout: 120_000 }, () => {
    const zeros = goldenSignal(), broken = zeros.slice();
    for (const [i, v] of [[RATE, NaN], [2 * RATE, Infinity], [2 * RATE + 1, -Infinity]] as const) { zeros[i] = 0; broken[i] = v; }
    for (const [rate, cfg] of [[RATE, {}], [44100, {}], [RATE, { analyser: wasmAnalyser(Analyzer) }]] as const) {
      const got = decodeFile(broken, rate, cfg);
      expect(got.notes.length).toBeGreaterThan(20);
      expect(got).toEqual(decodeFile(zeros, rate, cfg));
    }
    // (the caller's samples are left as they were)
    expect([broken[RATE], broken[2 * RATE]]).toEqual([NaN, Infinity]);
  });
});

describe('resampling', () => {
  it('streams decoder.ts resample() bit for bit, whatever the chunking', { timeout: 120_000 }, () => {
    const pcm = goldenSignal().subarray(0, 100_003);
    for (const [from, to] of [[44100, 48000], [96000, 48000], [32000, 48000], [48000, 44100]] as const) {
      const want = resample(pcm, from, to);
      for (const size of [1, 333, 4096, pcm.length]) {
        const r = createResampler(from, to), parts: Float32Array[] = [];
        for (let i = 0; i < pcm.length; i += size) parts.push(r.push(pcm.subarray(i, i + size)));
        parts.push(r.finish());
        const got = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
        let o = 0;
        for (const p of parts) { got.set(p, o); o += p.length; }
        expect([from, to, size, got.length]).toEqual([from, to, size, want.length]);
        expect(Buffer.compare(Buffer.from(got.buffer), Buffer.from(want.buffer))).toBe(0);
      }
    }
  });

  it('decodes another rate as the same audio brought to 48 kHz', { timeout: 60_000 }, () => {
    const at44 = resample(goldenSignal(), RATE, 44100);
    expect(decodeFile(at44, 44100)).toEqual(decodeFile(resample(at44, 44100, RATE), RATE));
  });
});

describe('the key from our profiles', () => {
  it('reads the usual Irish keys from a quaver contour', () => {
    // golden.ts' reel line (D major) and a G mixolydian line (F natural), an A dorian one, E minor
    expect(detectKey([74, 69, 66, 69, 74, 76, 78, 76, 74, 71, 69, 66, 64, 66, 69, 71, 69, 69, 74, 69, 66, 69, 71, 73])).toEqual({ tonic: 2, mode: 'maj', relMajor: 2 });
    expect(detectKey([67, 71, 74, 71, 65, 69, 72, 69, 67, 71, 74, 77, 74, 71, 67, 67, 65, 62, 65, 69, 67, 71, 67, 67])).toEqual({ tonic: 7, mode: 'mix', relMajor: 0 });
    expect(detectKey([69, 64, 69, 71, 72, 71, 69, 67, 69, 64, 67, 64, 66, 67, 69, 71, 72, 74, 69, 69, 71, 69, 67, 69])?.mode).toBe('dor');
    expect(detectKey([64, 67, 71, 67, 64, 66, 67, 69, 71, 72, 71, 69, 67, 66, 64, 64, 67, 71, 74, 71, 72, 71, 69, 71, 67, 64])).toMatchObject({ tonic: 4 });
    expect(detectKey([])).toBeNull();
    // chroma: shares instead of counts, the same answer for the same proportions
    const q = new Array(12).fill(0);
    for (const m of [74, 69, 66, 69, 74, 76, 78, 76]) q[m % 12]++;
    expect(detectKeyFromChroma(q)).toEqual(detectKey([74, 69, 66, 69, 74, 76, 78, 76]));
  });
});
