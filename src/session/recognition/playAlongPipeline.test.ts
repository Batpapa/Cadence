import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import init, { Analyzer } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { synthSignal, SYNTH_RATE, SYNTH_LAYOUT } from '../../../transcriptor/src/unified/test/synthSignal.ts';
import { createResampler, wasmAnalyser } from '../../../transcriptor/src/unified/index.ts';
import { PlayAlongPipeline, PLAY_FPS, type PlayAlongEstimate } from './playAlongPipeline';
import { VersionWatch, versionMerge } from '../liveFollow';

// The Play-along's pipeline as the worker runs it — the microphone's chunks at
// the context's rate, the WebAssembly analysis, the unified decoder, the
// follower — on the unified decoder's synthetic test signal: a reel played
// once through (A A B B) from 3 s, a pause from 22.2 s. Fed at 44.1 kHz in the
// worklet's chunks of 1024 samples, stamped as the worklet stamps them.

// The reel of synthSignal.ts (tune A), [MIDI, quavers] — copied: the signal's
// file is a verbatim copy of the research's and exports only the sound.
const REEL_A = [[74, 1], [69, 1], [66, 1], [69, 1], [74, 1], [76, 1], [78, 1], [76, 1], [74, 1], [71, 1], [69, 1], [66, 1], [64, 1], [66, 1], [67, 1], [69, 1],
  [74, 1], [69, 1], [66, 1], [69, 1], [74, 1], [76, 1], [78, 1], [81, 1], [79, 1], [78, 1], [76, 1], [74, 1], [76, 2], [74, 1], [74, 1]];
const REEL_B = [[78, 1], [79, 1], [81, 1], [78, 1], [79, 1], [78, 1], [76, 1], [74, 1], [76, 1], [78, 1], [79, 1], [76, 1], [74, 1], [73, 1], [71, 1], [69, 1],
  [78, 1], [79, 1], [81, 2], [79, 1], [78, 1], [76, 1], [74, 1], [71, 1], [73, 1], [74, 1], [76, 1], [74, 2], [73, 1], [74, 1]];
/** One pass as drawn, one pitch per quaver: A A B B. */
const SCORE = [REEL_A, REEL_A, REEL_B, REEL_B].flatMap(part => part.flatMap(([m, d]) => Array<number>(d!).fill(m!)));
const { start: T0, quaver: Q } = SYNTH_LAYOUT.tuneA;
const T_END = SYNTH_LAYOUT.pause[0]!;
/** Where the reel is at `t` s (quavers of the pass), null outside it. */
const truth = (t: number): number | null => (t >= T0 && t < T_END ? (t - T0) / Q : null);

const CONTEXT_RATE = 44100;
const CHUNK = 1024;

interface Run { out: { e: PlayAlongEstimate; t: number }[]; pipeline: PlayAlongPipeline; ms: number; seconds: number }

/** The first `seconds` of the signal through the pipeline, the score given
 *  after `scoreAt` s; each estimate with the moment it is for (s). `hole`:
 *  from when to when (s) nothing reaches the worklet — no chunk posted, the
 *  context's clock running on, as while a live's microphone is lost. */
function run(pcm48: Float32Array, seconds: number, scoreAt = 0, onFrame?: (row: Float32Array, level: number) => void, hole?: [number, number]): Run {
  const r = createResampler(SYNTH_RATE, CONTEXT_RATE);
  const pcm = Float32Array.from([...r.push(pcm48.subarray(0, seconds * SYNTH_RATE)), ...r.finish()]);
  const pipeline = new PlayAlongPipeline({ rate: CONTEXT_RATE, analyser: wasmAnalyser(Analyzer), ...(onFrame ? { onFrame } : {}) });
  // The context's clock: the first chunk starts at frame 12 345.
  const first = 12345;
  const out: Run['out'] = [];
  let scored = false;
  const t0 = performance.now();
  for (let at = 0; at + CHUNK <= pcm.length; at += CHUNK) {
    if (!scored && at >= scoreAt * CONTEXT_RATE) { pipeline.setScore(SCORE); scored = true; }
    if (hole && at >= hole[0] * CONTEXT_RATE && at < hole[1] * CONTEXT_RATE) continue;
    for (const e of pipeline.push(pcm.slice(at, at + CHUNK), first + at + CHUNK)) {
      out.push({ e, t: (e.origin - first) / CONTEXT_RATE + e.estimate.at });
    }
  }
  return { out, pipeline, ms: performance.now() - t0, seconds: pcm.length / CONTEXT_RATE };
}

const gapOf = (a: number, b: number) => {
  const N = SCORE.length, d = Math.abs(a - b) % N;
  return Math.min(d, N - d);
};
const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[xs.length >> 1]!;

describe('the Play-along on the unified decoder', () => {
  let pcm48: Float32Array;
  let whole: Run;
  beforeAll(async () => {
    await init(readFileSync(fileURLToPath(new URL('../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm', import.meta.url))));
    pcm48 = synthSignal();
    whole = run(pcm48, 26);
  }, 120_000);

  it('locks on the reel within seconds, on the right quaver', () => {
    const { out, ms, seconds } = whole;
    console.log(`[play-along pipeline] ${(ms / seconds).toFixed(1)} ms per s of audio (decoder + follower, wasm analysis), ${out.length} estimates`);
    // One estimate per follower frame.
    expect(Math.abs(out.length - seconds * PLAY_FPS)).toBeLessThan(10);
    // Nothing followed in the silent opening.
    expect(out.filter(o => o.t < T0 - 0.2).every(o => o.e.estimate.quaver === null)).toBe(true);
    // Shown on the right quaver within 3 s of the first note.
    const firstRight = out.find(o => o.e.estimate.quaver !== null && truth(o.t) !== null && gapOf(o.e.estimate.quaver, truth(o.t)!) < 0.6);
    expect(firstRight).toBeDefined();
    expect(firstRight!.t - T0).toBeLessThan(3);
    // Then on it all the time.
    const steady = out.filter(o => o.t > T0 + 4 && o.t < T_END - 0.3);
    const right = steady.filter(o => o.e.estimate.quaver !== null && gapOf(o.e.estimate.quaver, truth(o.t)!) < 0.6);
    expect(steady.length).toBeGreaterThan(600);
    expect(right.length / steady.length).toBeGreaterThan(0.95);
  });

  it('stamps each estimate with the moment it is for: no lag left over', () => {
    // The decoder's rows come D0 frames after their frame and the follower
    // reads `lagFrames` back: what is left is the error of the stamp. The
    // quaver estimated against the one played at that moment, in seconds.
    const errs = whole.out
      .filter(o => o.t > T0 + 4 && o.t < T_END - 0.3 && o.e.estimate.quaver !== null)
      .map(o => {
        let d = o.e.estimate.quaver! - truth(o.t)!;
        if (d > SCORE.length / 2) d -= SCORE.length;
        if (d < -SCORE.length / 2) d += SCORE.length;
        return d * Q;
      });
    const shift = median(errs);
    console.log(`[play-along pipeline] median stamp error ${(1000 * shift).toFixed(1)} ms`);
    expect(Math.abs(shift)).toBeLessThan(0.03);
  });

  it('hears a hole in the chunks as the silence it was: the stamps stay right after it', () => {
    // A live's microphone lost for a second and a half mid-reel, then back
    // (sources.ts, recoverLostTrack): the worklet posted nothing meanwhile.
    let rows = 0;
    const holed = run(pcm48, 23, 0, () => { rows++; }, [10, 11.5]);
    // Every frame there, the hole's heard as silence.
    expect(Math.abs(rows - holed.seconds * PLAY_FPS)).toBeLessThan(10);
    // Of the hole's ~70 estimates, a handful posted: the last of the padding,
    // and the rows the decoder still owed for the silence (D0, a few frames
    // late), which come with the next chunk — 6 measured on 2026-12-27.
    const inHole = holed.out.filter(o => o.t > 10.2 && o.t < 11.4);
    expect(inHole.length).toBeLessThan(10);
    // And the stamps right: without the silence, all out by the hole's
    // 1.5 s (measured 2026-12-27).
    const after = holed.out.filter(o => o.t > 15.5 && o.t < T_END - 0.3 && o.e.estimate.quaver !== null);
    expect(after.length).toBeGreaterThan(150);
    const errs = after.map(o => {
      let d = o.e.estimate.quaver! - truth(o.t)!;
      if (d > SCORE.length / 2) d -= SCORE.length;
      if (d < -SCORE.length / 2) d += SCORE.length;
      return d * Q;
    });
    expect(Math.abs(median(errs))).toBeLessThan(0.03);
  }, 60_000);

  it('lets the reel go once it stops', () => {
    const after = whole.out.filter(o => o.t > T_END + 2.5);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every(o => o.e.estimate.state === 'lost')).toBe(true);
  });

  it('measures the take for the device\'s level', () => {
    const take = whole.pipeline.takeLevel()!;
    expect(take).not.toBeNull();
    expect(Math.abs(take.seconds - whole.seconds)).toBeLessThan(0.5);
    // The reel well above the noise floor.
    expect(take.M - take.F).toBeGreaterThan(30);
  });

  it('starts the follower\'s clock where its score came', () => {
    const late = run(pcm48, 12, 1);
    const firstOrigin = late.out[0]!.e.origin - 12345;
    // At the next row made after a second: a row comes a few frames after
    // its frame (D0, 0.1 s).
    expect(firstOrigin / CONTEXT_RATE).toBeGreaterThan(0.8);
    expect(firstOrigin / CONTEXT_RATE).toBeLessThanOrEqual(1);
    expect(late.out.every(o => o.e.origin === late.out[0]!.e.origin)).toBe(true);
    // And the same stamps: the reel's quavers where they are played.
    const steady = late.out.filter(o => o.t > T0 + 4 && o.e.estimate.quaver !== null);
    const right = steady.filter(o => gapOf(o.e.estimate.quaver!, truth(o.t)!) < 0.6);
    expect(right.length / steady.length).toBeGreaterThan(0.95);
  }, 60_000);

  it('tells the versions\' watch which version is played, on the same rows', () => {
    // Another setting of the reel: every other bar otherwise (liveFollow.test.ts's).
    const other = SCORE.map((m, i) => (Math.floor(i / 8) % 2 === 1 ? m + 2 : m));
    const watch = (shown: number) => {
      const w = new VersionWatch([SCORE, other], shown, { fps: PLAY_FPS, merge: versionMerge(2) });
      let first: number | null = null, frames = 0, last: number | null = null;
      run(pcm48, 23, 0, (row, level) => {
        last = w.push(row, level);
        frames++;
        if (last !== null && first === null) first = frames / PLAY_FPS;
      });
      return { first, last };
    };
    const offered = watch(1);
    expect(offered.first).not.toBeNull();
    expect(offered.first!).toBeLessThan(20);
    expect(offered.last).toBe(0);
    expect(watch(0).first).toBeNull();
  }, 120_000);
});
