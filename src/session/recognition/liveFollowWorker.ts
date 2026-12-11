import { Analyzer } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { wasmAnalyser, RATE, type LevelHistory } from '../../../transcriptor/src/unified/index.ts';
import type { TakeLevel } from '../../../transcriptor/src/unified/takeLevel.ts';
import { initTranscriptor } from './transcriptorInit';
import { PlayAlongPipeline, type PlayAlongEstimate } from './playAlongPipeline';
import { TAP_STRIDE } from '../liveFollow';
import type { StampedChunk } from '../audio/pcmWorklet';
import type { FrameBatch } from './versionWatchWorker';

// ── Play-along worker ────────────────────────────────────────────────────────
// The microphone, in small stamped chunks (the worklet posts them straight
// here), through the unified decoder into the live follower
// (playAlongPipeline.ts) — each estimate posted to the page, which carries it
// to the moment it draws (playAlongClient.ts). FolkFriend is out of it since
// 2026-12-08 (decoder unification, step 3). The score is given, as for the
// recording's alignment (scoreFollowWorker.ts).
//
// What was heard is kept — the follower's rows and levels, not the sound — for
// the developer's download: a run that went wrong replays in a bench with the
// same follower. And the take's sound level, measured as it goes, for the
// page to keep on the device (micLevel.ts).

export type LiveFollowRequest =
  /** `rate`: the context's sample rate. `port`: where the worklet's chunks
   *  arrive. `level`: the device's learned sound level ({} without history). */
  | { type: 'start'; rate: number; port: MessagePort; level: LevelHistory }
  /** What to follow, one MIDI pitch per quaver of a pass, as drawn: from
   *  scratch, the follower's clock starting at the next row — and what was
   *  kept for the download with it, a take being of one score. */
  | { type: 'score'; score: number[] }
  | { type: 'dump' }
  /** Where every frame's features and level go too, in batches: the
   *  versions' watch (versionWatchWorker.ts). */
  | { type: 'tap'; port: MessagePort };

export type LiveFollowResponse =
  /** `origin`: the context's sample frame where the follower's clock starts.
   *  `heard`: seconds of sound heard on that clock. */
  | ({ type: 'estimate' } & PlayAlongEstimate)
  /** The take's sound level so far, now and then. */
  | { type: 'level'; take: TakeLevel }
  /** `rate`: the rate the frames are counted at (1024 samples a frame);
   *  `latencyFrames`: what the follower was told. */
  | { type: 'dump'; features: Float32Array; levels: Float32Array; rate: number; score: number[]; origin: number; latencyFrames: number }
  | { type: 'error'; message: string };

interface WorkerScope {
  postMessage(msg: LiveFollowResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<LiveFollowRequest>) => void) | null;
}
const ctx = self as unknown as WorkerScope;

const MIDI_NUM = 48;
/** How often the take's level is posted, seconds of sound. */
const LEVEL_EVERY_S = 5;

let pipeline: PlayAlongPipeline | null = null;
let score: number[] = [];
/** The versions' watch, and the frames not posted to it yet. */
let tap: MessagePort | null = null;
const TAP_BATCH = 8;
let tapped = new Float32Array(TAP_BATCH * TAP_STRIDE);
let tapN = 0;
let sinceLevel = 0;

function onFrame(row: Float32Array, level: number): void {
  if (!tap) return;
  tapped.set(row, tapN * TAP_STRIDE);
  tapped[tapN * TAP_STRIDE + MIDI_NUM] = level;
  if (++tapN === TAP_BATCH) {
    const batch: FrameBatch = { frames: tapped };
    tap.postMessage(batch, [tapped.buffer]);
    tapped = new Float32Array(TAP_BATCH * TAP_STRIDE);
    tapN = 0;
  }
}

function onChunk(chunk: StampedChunk, rate: number): void {
  if (!pipeline) return;
  for (const e of pipeline.push(chunk.pcm, chunk.end)) ctx.postMessage({ type: 'estimate', ...e });
  sinceLevel += chunk.pcm.length / rate;
  if (sinceLevel >= LEVEL_EVERY_S) {
    sinceLevel = 0;
    const take = pipeline.takeLevel();
    if (take) ctx.postMessage({ type: 'level', take });
  }
}

ctx.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'start') {
    void (async () => {
      try {
        // The WebAssembly analysis where it loads (twice as fast), else the
        // TypeScript one: the same numbers within float rounding.
        const native = await initTranscriptor();
        pipeline = new PlayAlongPipeline({
          rate: msg.rate,
          level: msg.level,
          ...(native ? { analyser: wasmAnalyser(Analyzer) } : {}),
          onFrame,
        });
        if (score.length) pipeline.setScore(score);
        // Out of the try above, an error here went up to the page uncaught
        // (ffWorker.ts's live path, 2026-11-02). Said once: a decoder that
        // failed is not fed again.
        let failed = false;
        msg.port.onmessage = (ev: MessageEvent<StampedChunk>) => {
          if (failed) return;
          try {
            onChunk(ev.data, msg.rate);
          } catch (err) {
            failed = true;
            ctx.postMessage({ type: 'error', message: err instanceof Error ? err.stack ?? err.message : String(err) });
          }
        };
      } catch (err) {
        ctx.postMessage({ type: 'error', message: String(err) });
      }
    })();
  } else if (msg.type === 'score') {
    score = msg.score;
    // Before the decoder is ready, `start` takes it from here.
    pipeline?.setScore(score);
  } else if (msg.type === 'tap') {
    tap = msg.port;
    tapN = 0;
  } else if (msg.type === 'dump') {
    const d = pipeline?.dump() ?? { rows: new Float32Array(0), levels: new Float32Array(0), score, origin: 0, latencyFrames: 0 };
    ctx.postMessage({ type: 'dump', features: d.rows, levels: d.levels, rate: RATE, score: d.score, origin: d.origin, latencyFrames: d.latencyFrames }, [d.rows.buffer, d.levels.buffer]);
  }
};
