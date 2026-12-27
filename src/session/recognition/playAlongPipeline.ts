import { createUnifiedDecoder, createResampler, RATE, F5, type UnifiedDecoder, type AnalyserFactory, type LevelHistory } from '../../../transcriptor/src/unified/index.ts';
import { FOLLOW_HOP } from '../../../transcriptor/src/unified/recipe.ts';
import { TakeLevelMeter, meterFront, type TakeLevel } from '../../../transcriptor/src/unified/takeLevel.ts';
import type { StreamResampler } from '../../../transcriptor/src/unified/resample.ts';
import { LiveFollower, type LiveEstimate } from '../liveFollow';

// ── Play-along: from the microphone's samples to the follower's estimates ────
// Since 2026-12-08 (decoder unification, step 3) the follower reads the
// unified decoder (transcriptor/src/unified/) instead of FolkFriend: its one
// reading (no look-ahead), and the Play-along's feed ("F5": half our 48
// salience rows, half the decoder's class posteriors at their octave
// profiles), one row per follower frame of 1024 samples at 48 kHz. Measured
// on 7 pub sessions and the cello against FolkFriend's take_features: the
// cursor on the right quaver as often, far fewer ghosts, the cello's opening
// followed (liveFollow.ts, LIVE_FOLLOW_DEFAULTS).
//
// The decoder hears everything from the first sample, score or not — its
// running statistics are the room's; a follower starts from scratch with each
// score, at the next row. The follower's clock is the rows' own (row f is
// frame f's sound): of the delay the decoder tells (D0 + 0.5 frames: a row is
// known D0 frames after its frame), only the half frame of its own lateness is
// left to stamp (F5.latAdj), the page carrying each estimate to the moment it
// draws (playAlongClient.ts).
//
// Pure, without a worker: liveFollowWorker.ts runs it on the microphone, the
// tests on a synthetic tune.

/** The follower's frame rate: 1024 samples at the decoder's 48 kHz. */
export const PLAY_FPS = RATE / FOLLOW_HOP;
const ROWS = 48;
/** Frames whose level is held until their row comes (a row is a few frames
 *  late), and the most fed to the decoder at once. */
const RING = 1024;
const PIECE = 64 * FOLLOW_HOP;
/** What is kept for the developer's download: twenty minutes, about 11 MB. */
const KEEP_FRAMES = Math.round(20 * 60 * PLAY_FPS);

export interface PlayAlongEstimate {
  estimate: LiveEstimate;
  /** The context's sample frame (at its own rate) where the follower's clock
   *  starts: `estimate.at` seconds after it is the moment estimated. */
  origin: number;
  /** Seconds of sound heard on the follower's clock. */
  heard: number;
}

export interface PlayAlongPipelineOptions {
  /** The samples' rate (the audio context's): resampled to 48 kHz. */
  rate: number;
  /** The device's learned level (micLevel.ts); {} without history. */
  level?: LevelHistory;
  /** The spectral analysis (the WebAssembly one in the app; spectrum.ts' by default). */
  analyser?: AnalyserFactory;
  /** Each row the follower is fed, with its level: the versions' watch. */
  onFrame?: (row: Float32Array, level: number) => void;
}

export class PlayAlongPipeline {
  private readonly dec: UnifiedDecoder;
  private readonly resampler: StreamResampler | null;
  private readonly meter = new TakeLevelMeter();
  private readonly rate: number;
  private readonly onFrame: ((row: Float32Array, level: number) => void) | undefined;
  private follower: LiveFollower | null = null;
  private score: number[] = [];
  /** The context's sample frame of the decoder's first sample; -1 before it. */
  private decOrigin = -1;
  /** The context's sample frame the next chunk should start at. */
  private nextFrame = 0;
  /** Samples (48 kHz) pushed; rows taken; the first row of this follower. */
  private samples = 0;
  private rows = 0;
  private fStart = 0;
  /** Each recent frame's sum of squares, by frame modulo RING. */
  private readonly energy = new Float64Array(RING);
  private readonly kept: { rows: Float32Array[]; levels: number[] } = { rows: [], levels: [] };

  constructor(o: PlayAlongPipelineOptions) {
    this.rate = o.rate;
    this.onFrame = o.onFrame;
    this.resampler = o.rate === RATE ? null : createResampler(o.rate, RATE);
    this.dec = createUnifiedDecoder({
      rate: RATE,
      level: o.level ?? {},
      // (no second opinion: the recognition's, not read here)
      // (its notes never taken as they settle: not kept for it, over an hour of playing)
      play: true, opinion: false, settled: false,
      ...(o.analyser ? { analyser: o.analyser } : {}),
      onFront: front => meterFront(front, this.meter),
    });
  }

  /** The rows' delay the decoder tells, frames (D0 + 0.5). */
  get latencyFrames(): number { return this.dec.playLatencyFrames; }

  /** Following `score` (one MIDI pitch per quaver of a pass) from the next
   *  row on; what was kept for the download goes with the score before. */
  setScore(score: number[]): void {
    this.score = score;
    this.follower = new LiveFollower(score, { fps: PLAY_FPS, latencyFrames: F5.latAdj });
    this.fStart = this.rows;
    this.kept.rows = [];
    this.kept.levels = [];
  }

  /** More of the microphone, at the context's rate; `end`: the context's
   *  sample frame just after its last sample. The estimates it led to. */
  push(pcm: Float32Array, end: number): PlayAlongEstimate[] {
    const out: PlayAlongEstimate[] = [];
    const start = end - pcm.length;
    if (this.decOrigin < 0) {
      this.decOrigin = start;
    } else if (start > this.nextFrame) {
      // A stretch nothing fed the worklet, which then posts nothing while the
      // context's clock runs on: a live's microphone lost and being taken
      // back (sources.ts, recoverLostTrack). Heard as the silence it was —
      // the stamps say exactly how long — the follower's clock stays the
      // context's, as the recognition's does (ffWorker.ts, padToWallClock) —
      // without it, every stamp after the hole was out by its length
      // (playAlongPipeline.test.ts). A second at a time, as there. Of the
      // estimates the silence leads to, the last alone goes on: minutes of a
      // lost microphone were thousands of messages to the page at once.
      const padded: PlayAlongEstimate[] = [];
      for (let left = start - this.nextFrame; left > 0; left -= this.rate) {
        this.hear(new Float32Array(Math.min(left, this.rate)), padded);
      }
      const last = padded.at(-1);
      if (last) out.push(last);
    }
    this.nextFrame = end;
    this.hear(pcm, out);
    return out;
  }

  private hear(pcm: Float32Array, out: PlayAlongEstimate[]): void {
    const x = this.resampler ? this.resampler.push(pcm) : pcm;
    for (let at = 0; at < x.length; at += PIECE) {
      const piece = x.subarray(at, Math.min(x.length, at + PIECE));
      this.measure(piece);
      this.dec.push(piece);
      this.follow(out);
    }
  }

  /** The take's level so far (micLevel.ts keeps it once long enough). */
  takeLevel(): TakeLevel | null {
    return this.meter.result();
  }

  /** What the follower was fed since its score, for the bench. */
  dump(): { rows: Float32Array; levels: Float32Array; score: number[]; origin: number; latencyFrames: number } {
    const rows = new Float32Array(this.kept.rows.length * ROWS);
    this.kept.rows.forEach((r, k) => rows.set(r, k * ROWS));
    return { rows, levels: Float32Array.from(this.kept.levels), score: this.score, origin: this.origin(), latencyFrames: F5.latAdj };
  }

  private origin(): number {
    return Math.max(0, this.decOrigin) + (this.fStart * FOLLOW_HOP * this.rate) / RATE;
  }

  /** Each sample's square into its frame's sum. */
  private measure(x: Float32Array): void {
    const E = this.energy;
    let s = this.samples, i = 0;
    while (i < x.length) {
      const f = Math.floor(s / FOLLOW_HOP), slot = f % RING;
      if (s % FOLLOW_HOP === 0) E[slot] = 0;
      const n = Math.min(x.length - i, (f + 1) * FOLLOW_HOP - s);
      let e = E[slot]!;
      for (let k = i; k < i + n; k++) e += x[k]! * x[k]!;
      E[slot] = e;
      i += n; s += n;
    }
    this.samples = s;
  }

  /** The rows the decoder has made, to the follower. */
  private follow(out: PlayAlongEstimate[]): void {
    const c = this.dec.takePlay();
    for (let k = 0; k < c.frames; k++) {
      const f = c.first + k;
      this.rows = f + 1;
      const lf = this.follower;
      if (!lf || f < this.fStart) continue;
      const row = c.rows.subarray(k * ROWS, (k + 1) * ROWS);
      const level = this.energy[f % RING]! / FOLLOW_HOP;
      const estimate = lf.push(row, level);
      if (this.kept.levels.length < KEEP_FRAMES) { this.kept.rows.push(row.slice()); this.kept.levels.push(level); }
      this.onFrame?.(row, level);
      out.push({ estimate, origin: this.origin(), heard: (this.samples - this.fStart * FOLLOW_HOP) / RATE });
    }
  }
}
