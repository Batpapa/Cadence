import { ScoreAligner } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { FOLLOW_DEFAULTS, keyOf, shareOf, type FollowOptions, type FollowResult } from '../scoreFollow';

// ── A recording laid on its score (scoreFollow.ts says what the model is) ────
// The alignment itself, out of scoreFollow.ts since 2026-12-11: its dynamic
// programme runs in the WebAssembly module (transcriptor/rust/src/align.rs),
// the same sums in the same order as the TypeScript it replaced — the same
// alignments, bit for bit (incremental-decoder/calage: 514 of 514 on the 341
// detections of the bounds bench), 3.6 times faster with SIMD, 2.1 without.
// The user's aim: the bounds worked out at least as fast as the analysis
// itself. Measured on an hour's import (Korea, desktop, 2026-12-11): the
// analysis 12.3 ms a second of sound; the bounds 15.8 before, 10.7 since
// (their stretches decoded 8.9, the two alignments 1.9 instead of 6.9).
// The module is the workers' only (scoreFollowWorker.ts, which loads it before
// any alignment): the page keeps scoreFollow.ts, and none of this.

/** Pitches per feature frame (`features` is frames × this), from MIDI_LOW. */
const MIDI_LOW = 48;
const MIDI_NUM = 48;

/** Per-frame log share of each pitch, octave-folded. Quiet frames say nothing:
 *  every pitch gets the same value there. */
function emissions(features: Float32Array, frames: number): Float32Array {
  const octaveWeight = 0.6, floor = 0.01;
  const L = new Float32Array(frames * MIDI_NUM);
  const energy = new Float32Array(frames);
  for (let t = 0; t < frames; t++) {
    let sum = 0;
    for (let p = 0; p < MIDI_NUM; p++) sum += features[t * MIDI_NUM + p]!;
    energy[t] = sum;
  }
  const sorted = Array.from(energy).sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.9)] || 1;
  const flat = Math.log(floor + 1 / MIDI_NUM);
  for (let t = 0; t < frames; t++) {
    const sum = energy[t]!;
    const base = t * MIDI_NUM;
    if (sum < loud * 0.05) { L.fill(flat, base, base + MIDI_NUM); continue; }
    for (let p = 0; p < MIDI_NUM; p++) {
      const below = p >= 12 ? features[base + p - 12]! : 0;
      const above = p + 12 < MIDI_NUM ? features[base + p + 12]! : 0;
      L[base + p] = Math.log(floor + (features[base + p]! + octaveWeight * Math.max(below, above)) / sum);
    }
  }
  return L;
}

/** Cumulative emission per pitch: a segment's score is C[p][b] − C[p][a]. */
function cumulate(L: Float32Array, frames: number): Float64Array {
  const C = new Float64Array(MIDI_NUM * (frames + 1));
  for (let p = 0; p < MIDI_NUM; p++) {
    const row = p * (frames + 1);
    for (let t = 0; t < frames; t++) C[row + t + 1] = C[row + t]! + L[t * MIDI_NUM + p]!;
  }
  return C;
}

/** Cumulative score of "not this tune" — another tune or noise: G[b] − G[a]
 *  for frames [a, b). */
function cumulateOther(L: Float32Array, frames: number, penalty: number, noiseFloor: number): Float64Array {
  const G = new Float64Array(frames + 1);
  for (let t = 0; t < frames; t++) {
    let top = -Infinity;
    for (let p = 0; p < MIDI_NUM; p++) top = Math.max(top, L[t * MIDI_NUM + p]!);
    G[t + 1] = G[t]! + Math.max(top - penalty, noiseFloor);
  }
  return G;
}

interface Pass { score: number; onsets: Array<{ frame: number; index: number }>; end: number }

/** Frames run between two progress calls. */
const TICK_FRAMES = 256;

/** The best path of `score` over the frames `aligner` holds, at a quaver of
 *  `framesPerQuaver` frames, the score moved by `transpose` semitones: each
 *  quaver ENDS at some frame, entered from the quaver before or from "not
 *  this tune", its length within [minRatio, maxRatio] of the tempo's and
 *  penalised by its squared log-ratio; after the last quaver comes the first.
 *  The programme runs in the module (align.rs), these the numbers it is given. */
function alignAt(
  aligner: ScoreAligner, frames: number, score: number[], framesPerQuaver: number, transpose: number,
  opt: FollowOptions,
  /** Called with the frames done so far, every TICK_FRAMES. */
  tick?: (framesDone: number) => void,
): Pass {
  const d = framesPerQuaver;
  const dMin = Math.max(1, Math.floor(d * opt.minRatio));
  const dMax = Math.ceil(d * opt.maxRatio);
  const pen = new Float64Array(dMax + 1);
  for (let k = dMin; k <= dMax; k++) pen[k] = -opt.durWeight * Math.log(k / d) ** 2;
  const rows = new Uint32Array(score.map((m) => {
    let p = m - MIDI_LOW + transpose;
    while (p < 0) p += 12;
    while (p >= MIDI_NUM) p -= 12;
    return p;
  }));
  aligner.begin(rows, pen, dMin, dMax);
  let t = 0;
  while (t < frames) {
    t = aligner.run(t + TICK_FRAMES);
    if (tick && t < frames) tick(t);
  }
  // total, last quaver's end frame and index, then (frame, quaver) per onset
  const out = aligner.finish();
  const onsets: Array<{ frame: number; index: number }> = [];
  for (let k = 3; k + 1 < out.length; k += 2) onsets.push({ frame: out[k]!, index: out[k + 1]! });
  return { score: out[0]!, onsets, end: out[1]! };
}

/** For each aligned quaver, of its frames that had a pitch at all, how many
 *  had the score's pitch class loudest. */
function quaverHits(features: Float32Array, score: number[], r: Pass, transpose: number): { hits: number[]; counted: number[] } {
  const hits: number[] = [], counted: number[] = [];
  for (let k = 0; k < r.onsets.length; k++) {
    const a = r.onsets[k]!.frame;
    const b = k + 1 < r.onsets.length ? r.onsets[k + 1]!.frame : r.end;
    const pc = (score[r.onsets[k]!.index]! + transpose) % 12;
    let hit = 0, n = 0;
    for (let t = a; t < b; t++) {
      let top = 0, arg = 0;
      for (let p = 0; p < MIDI_NUM; p++) {
        const v = features[t * MIDI_NUM + p]!;
        if (v > top) { top = v; arg = p; }
      }
      if (top <= 0) continue;
      n++;
      if ((arg + MIDI_LOW) % 12 === pc) hit++;
    }
    hits.push(hit);
    counted.push(n);
  }
  return { hits, counted };
}

/** Frames the coarse tempo search looks at: a stretch of the tune is enough to
 *  hear its tempo, and the search then costs the same however long the tune. */
const TEMPO_PROBE_S = 30;

/** What `followScore` is doing, for a progress display: the tempo search,
 *  then the alignment of the whole recording, each from 0 to 1. */
export type FollowProgress = { stage: 'tempo' | 'align'; ratio: number };

/** The best alignment of `score` over `features`.
 *
 *  The tempo and transposition are chosen on a 30 s stretch from a quarter in
 *  (past any lead-in): every candidate, then ±5 around the best. The whole
 *  recording is then aligned ONCE, at that tempo — a tempo is only the centre
 *  of each quaver's free length, so ±5 more on the whole changes little and
 *  cost three times as much. On a phone that is the difference between a few
 *  seconds and a quarter of a minute. Null when nothing could be aligned.
 *  The WebAssembly module must be loaded (transcriptorInit.ts). */
export function followScore(
  features: Float32Array, score: number[], options: Partial<FollowOptions> = {},
  onProgress?: (p: FollowProgress) => void,
): FollowResult | null {
  const opt = { ...FOLLOW_DEFAULTS, ...options };
  const frames = Math.floor(features.length / MIDI_NUM);
  if (frames < 2 || score.length < 2) return null;
  const fps = opt.fps;
  const fpq = (bpm: number) => fps / ((bpm / 60) * 2);
  // Each stretch's emissions handed to the module once, for every tempo and
  // key tried on it; its memory given back however the alignment ends.
  const held: ScoreAligner[] = [];
  const prepare = (f: Float32Array, n: number) => {
    const L = emissions(f, n);
    const aligner = new ScoreAligner(cumulate(L, n), cumulateOther(L, n, opt.otherPenalty, opt.noiseFloor), n);
    held.push(aligner);
    return { n, aligner };
  };
  try {
    type Tempo = { bpm: number; transpose: number };
    type Found = Pass & Tempo;

    // The probe: the whole recording when it is short, else 30 s of it.
    const probeFrames = Math.min(frames, Math.round(TEMPO_PROBE_S * fps));
    const at = Math.max(0, Math.min(Math.floor(frames / 4), frames - probeFrames));
    const probe = probeFrames === frames ? prepare(features, frames)
      : prepare(features.subarray(at * MIDI_NUM, (at + probeFrames) * MIDI_NUM), probeFrames);
    const transposes = opt.findKey ? [keyOf(features, score)] : opt.transposes;
    const coarse = transposes.flatMap(transpose => opt.bpms.map(bpm => ({ bpm, transpose })));
    const runs = coarse.length + 2;
    let done = 0;
    const search = (tempi: Tempo[]): Found | null => {
      let top: Found | null = null;
      for (const t of tempi) {
        if (t.bpm > 0) {
          const r = alignAt(probe.aligner, probe.n, score, fpq(t.bpm), t.transpose, opt);
          if (!top || r.score > top.score) top = { ...r, ...t };
        }
        onProgress?.({ stage: 'tempo', ratio: ++done / runs });
      }
      return top;
    };
    const rough = search(coarse);
    if (!rough) return null;
    const fine = search([-5, 5].map(d => ({ bpm: rough.bpm + d, transpose: rough.transpose })));
    const tempo: Found = fine && fine.score > rough.score ? fine : rough;

    const whole = probeFrames === frames ? probe : prepare(features, frames);
    const r: Found = probeFrames === frames ? tempo : {
      ...alignAt(whole.aligner, frames, score, fpq(tempo.bpm), tempo.transpose, opt,
        (t) => onProgress?.({ stage: 'align', ratio: t / frames })),
      bpm: tempo.bpm, transpose: tempo.transpose,
    };
    onProgress?.({ stage: 'align', ratio: 1 });
    if (r.onsets.length === 0) return null;
    const { hits, counted } = quaverHits(features, score, r, r.transpose);
    return {
      times: r.onsets.map(o => o.frame / fps),
      indices: r.onsets.map(o => o.index),
      end: r.end / fps,
      bpm: r.bpm,
      transpose: r.transpose,
      perFrame: r.score / frames,
      match: shareOf(hits, counted) ?? 0,
      hits,
      counted,
      quavers: score.length,
      pitches: score,
    };
  } finally {
    for (const a of held) a.free();
  }
}
