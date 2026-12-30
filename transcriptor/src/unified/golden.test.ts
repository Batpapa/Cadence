import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { goldenSignal } from '../golden.ts';
import { TempoTracker, TEMPO_OPTIONS } from '../../../src/session/liveTempo.ts';
import { synthSignal } from './test/synthSignal.ts';
import { createUnifiedDecoder, decodeFile, syncRoll, type UnifiedDecoder, type UnifiedNote } from './stream.ts';
import { StreamFront } from './front.ts';
import { RATE, FOLLOW_HOP, VIEW_WEIGHT, OPINION, LEVEL_PRIOR, LEVEL_FOLLOW, MUSIC_HOLD, TUNING_FOLLOW_S } from './recipe.ts';

// The unified decoder against the research decoder it was ported from (the golden references made
// by incremental-decoder/onelane/golden1.mjs, outside the repo, on the one reading — look-ahead 0,
// every statistic since the start, the music hold and its gate — with the same JS analysis): the
// notes, the notes as known when the recognition reads each window, the Play-along and live BPM
// feeds, the sync roll. Integers exact; floats within 1e-6 relative (in V8 they are bit-exact: the
// analysis' Math.cos / sin / log may differ in their last bits on another engine).
// (09-12-2026: the files' regime and the live recognition's 0.213 s left with their references;
// the notes, F5 rows and BPM feed of the one reading are the same references as before, unchanged.
// 23-12-2026: the tuning that follows the sound, recipe.ts TUNING_FOLLOW_S — references made again
// by onelane/golden2.mjs: the notes, the notes at each read, the BPM feed and the sync roll of
// both signals unchanged, only the frame scores and the F5 rows moved.
// 30-12-2026: the level that goes down with the music, recipe.ts LEVEL_FOLLOW — references made
// again by softvoice/golden3.mjs: the notes, the BPM feed and the sync roll unchanged; in
// synth-60s, levels (by ~0.6 dB from 37 to 50 s), frame scores and F5 rows moved.)

interface GoldenNotes { notes: number[][]; opinionNotes: number[][] }
interface GoldenFront { frames: number; seedDb: number | null; candidates: number[]; Etotal: number[]; Ptotal: number[]; odfSum: number; vxSum: number; levelEvery100: number[] }
interface AtQuery { T: number; knownFrames: number; notes: number[][] }
interface Golden {
  seconds: number; samples: number; pcmHash: number;
  recipe: { RECIPE: { view: string; viewWeight: number; opinion: { viewWeight: number; cutCost: number }; levelPrior: Record<string, number>; musicHold: Record<string, number | boolean> }; readDelay: number };
  regimes: { liveA0: GoldenNotes & { front: GoldenFront; atQuery: { main: AtQuery[]; opinion: AtQuery[] } } };
  f5: { frames: number; D0: number; latencyFrames: number; rowsF32: string; rowsHash: number };
  bpm: { lag: number; gap: number; D: number; classPerFrame: number[]; readings: { t: number; state: string; rate: number | null; estimate: { rate: number; strength: number } | null }[] };
  syncRoll: { frames: number; classPerFrame: number[] };
}

const load = (name: string): Golden => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../test-fixtures/unified-decoder/${name}.json`, import.meta.url)), 'utf8')) as Golden;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const hashF32 = (a: Float32Array) => { let h = 0; const u = new Uint32Array(a.buffer, a.byteOffset, a.length); for (let i = 0; i < u.length; i++) h = (Math.imul(h, 31) + u[i]!) | 0; return h >>> 0; };
/** A note as the references write it: class, first and end short frames, power to 6 decimals. */
const asRef = (n: UnifiedNote, f32 = false) => [n.cls, n.t0, n.t1, r6(f32 ? Math.fround(n.power) : n.power)];

/** a and b equal, numbers within `rel` relative (absolute below 1). */
function close(a: number[], b: number[], rel = 1e-6): void {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > rel * Math.max(1, Math.abs(b[i]!))) expect([i, a[i]]).toEqual([i, b[i]]);
}
function sameNotes(got: UnifiedNote[], want: number[][], f32 = false): void {
  expect(got.map(n => [n.cls, n.t0, n.t1])).toEqual(want.map(n => [n[0], n[1], n[2]]));
  close(got.map(n => asRef(n, f32)[3]!), want.map(n => n[3]!), 2e-6);
}

/** The front's checkpoints, as the references sum them up (taps on the front). */
function summary(front: StreamFront) {
  const out = { candidates: [] as number[], odfSum: 0, vxSum: 0, levelEvery100: [] as number[] };
  front.tap = {
    cand: t => out.candidates.push(t), odf: (_t, v) => { out.odfSum += v; },
    emit: (t, vx, level) => { out.vxSum += vx; if (t % 100 === 0) out.levelEvery100.push(level); },
  };
  return () => {
    const n = front.n, e = front.E.at(n), p = front.P.at(n);
    return { ...out, frames: n, seedDb: front.seedDb, Etotal: Array.from(front.E.data.subarray(e, e + 13)), Ptotal: Array.from(front.P.data.subarray(p, p + 12)) };
  };
}
function sameFront(got: ReturnType<ReturnType<typeof summary>>, want: GoldenFront): void {
  expect([got.frames, got.candidates]).toEqual([want.frames, want.candidates]);
  expect(got.seedDb).toBeCloseTo(want.seedDb!, 9);
  close([...got.Etotal, ...got.Ptotal, got.odfSum, got.vxSum, ...got.levelEvery100], [...want.Etotal, ...want.Ptotal, want.odfSum, want.vxSum, ...want.levelEvery100]);
}

/** pcm pushed in chunks (a few thousand samples, of varying sizes), `at` called once each time in
 *  `stops` (seconds) is reached exactly. */
function feed(d: UnifiedDecoder, pcm: Float32Array, stops: number[] = [], at: (T: number) => void = () => {}): void {
  let i = 0, seed = 3;
  for (const T of [...stops, Infinity]) {
    const end = T === Infinity ? pcm.length : Math.round(T * RATE);
    while (i < end) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; const n = Math.min(end - i, 1 + (seed % 6000)); d.push(pcm.subarray(i, i + n)); i += n; }
    if (T !== Infinity) at(T);
  }
}

for (const [name, make] of [['golden-signal', goldenSignal], ['synth-60s', synthSignal]] as const) {
  describe(`unified decoder on ${name}`, () => {
    const G = load(name);
    const pcm = make();

    it('rebuilds the reference samples and recipe', () => {
      expect([pcm.length, hashF32(pcm)]).toEqual([G.samples, G.pcmHash]);
      expect(G.recipe.RECIPE).toEqual({ view: 'acf', viewWeight: VIEW_WEIGHT, opinion: { ...OPINION }, levelPrior: { ...LEVEL_PRIOR }, musicHold: { ...MUSIC_HOLD }, tuningFollowS: TUNING_FOLLOW_S, levelFollow: { ...LEVEL_FOLLOW } });
    });

    it('Play-along: notes, F5 rows', { timeout: 120_000 }, () => {
      let sum: (() => ReturnType<ReturnType<typeof summary>>) | null = null;
      const d = createUnifiedDecoder({ play: true, onFront: f => { sum = summary(f); } });
      const notes: UnifiedNote[] = [], op: UnifiedNote[] = [];
      feed(d, pcm);
      notes.push(...d.takeSettled()); op.push(...d.takeSettledOpinion());
      d.finish();
      notes.push(...d.takeSettled()); op.push(...d.takeSettledOpinion());
      sameFront(sum!(), G.regimes.liveA0.front);
      sameNotes(notes, G.regimes.liveA0.notes);
      sameNotes(op, G.regimes.liveA0.opinionNotes);
      expect(d.late).toBe(0);
      // F5: rows of 48 per follower frame, told D0 + 0.5
      const play = d.takePlay();
      expect([play.first, play.frames, d.playLatencyFrames]).toEqual([0, G.f5.frames, G.f5.latencyFrames]);
      const want = new Float32Array(new Uint8Array(Buffer.from(G.f5.rowsF32, 'base64')).buffer);
      close(Array.from(play.rows), Array.from(want));
    });

    it('live recognition and BPM: the notes as known at each window\'s read, the BPM feed', { timeout: 120_000 }, () => {
      const d = createUnifiedDecoder({ bpm: true });
      const Q = G.regimes.liveA0.atQuery;
      const main: AtQuery[] = [], opinion: AtQuery[] = [];
      // the notes overlapping the window [T - 10, T], as known at T + the read's delay (settled + provisional)
      const win = (ns: UnifiedNote[], T: number) => ns.filter(x => x.offset > T - 10 && x.onset < T);
      const delay = G.recipe.readDelay;
      feed(d, pcm, Q.main.map(q => q.T + delay), at => {
        const T = Math.round((at - delay) * 1000) / 1000;
        main.push({ T, knownFrames: d.knownFrames, notes: win(d.notes(T - 14), T).map(n => asRef(n, true)) });
        opinion.push({ T, knownFrames: d.knownFrames, notes: win(d.opinionNotes(T - 14), T).map(n => asRef(n, true)) });
      });
      const notes = d.takeSettled(), op = d.takeSettledOpinion();
      d.finish();
      notes.push(...d.takeSettled()); op.push(...d.takeSettledOpinion());
      sameNotes(notes, G.regimes.liveA0.notes);
      sameNotes(op, G.regimes.liveA0.opinionNotes);
      for (const [got, want] of [[main, Q.main], [opinion, Q.opinion]] as const) {
        expect(got.map(q => [q.T, q.knownFrames, q.notes.map(n => n.slice(0, 3))])).toEqual(want.map(q => [q.T, q.knownFrames, q.notes.map(n => n.slice(0, 3))]));
        close(got.flatMap(q => q.notes.map(n => n[3]!)), want.flatMap(q => q.notes.map(n => n[3]!)), 2e-6);
      }
      expect(d.late).toBe(0);
      // the live BPM: a class per follower frame, and the app's tempo tracker on it
      const bpm = d.takeBpm();
      expect([bpm.frames, d.bpmDelayFrames]).toEqual([G.bpm.classPerFrame.length, G.bpm.D]);
      expect(Array.from(bpm.classes)).toEqual(G.bpm.classPerFrame);
      const fps = RATE / FOLLOW_HOP, D = d.bpmDelayFrames, F = new Float32Array(bpm.frames * 48);
      for (let f = D; f < bpm.frames; f++) { const k = bpm.classes[f - D]!; if (k >= 0) for (let o = 0; o < 4; o++) F[f * 48 + k + 12 * o] = 1; }
      const tracker = new TempoTracker(fps, TEMPO_OPTIONS), step = Math.round(fps) * 48, readings = [];
      for (let a = 0; a < F.length; a += step) {
        tracker.push(F.subarray(a, Math.min(F.length, a + step)));
        const { reading, estimate } = tracker.read(tracker.frames / fps);
        readings.push({ t: r6(reading.t), state: reading.state, rate: 'rate' in reading && reading.rate !== undefined ? r6(reading.rate) : null, estimate: estimate ? { rate: r6(estimate.rate), strength: r6(estimate.strength) } : null });
      }
      expect(readings.map(r => r.state)).toEqual(G.bpm.readings.map(r => r.state));
      const nums = (rs: typeof G.bpm.readings) => rs.flatMap(r => [r.t, r.rate ?? -1, r.estimate?.rate ?? -1, r.estimate?.strength ?? -1]);
      close(nums(readings), nums(G.bpm.readings));
    });

    it('a file: the same notes, and their sync roll', { timeout: 120_000 }, () => {
      const file = decodeFile(pcm, RATE);
      sameNotes(file.notes, G.regimes.liveA0.notes);
      sameNotes(file.opinionNotes, G.regimes.liveA0.opinionNotes);
      const roll = syncRoll(file.notes, G.syncRoll.frames);
      const cls = Array.from({ length: G.syncRoll.frames }, (_, f) => { for (let k = 0; k < 12; k++) if (roll[f * 48 + k]! > 0) return k; return -1; });
      expect(cls).toEqual(G.syncRoll.classPerFrame);
    });
  });
}
