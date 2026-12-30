// The unified decoder: ONE analysis of the sound, ONE reading of it (recipe.ts: nothing read past
// the frame, every statistic since the start but the tuning and a part of the level), the same for every use — Play-along,
// live BPM, live recognition, imports, card recordings, sync, bounds, transcription (09-12-2026,
// « une seule lecture, avance 0, partout »). What it hands out:
//   notes          as known now (settled, then the provisional path to the last known frame) or as
//                  they settle (final); the recognition's second opinion beside them;
//   Play-along     the F5 feed (salience rows and class posteriors per follower frame);
//   live BPM       a class per follower frame, the decided notes read BPM_FEED.lag frames late.
// The decoder reads what is known by a fixed rule (the front's readiness: frame t's scores are known
// once the samples it reads are in), never by when the caller happened to push, so the chunking
// changes nothing: a recording fed live, in any chunks, gives the notes a whole file gives, bit for
// bit, and the notes as known after S samples are the same however those S samples came. Memory
// stays bounded over hours: the analysis is taken as it is completed, the statistics keep only what
// they still read, the programme forgets what has settled.

import { createAnalyser, type AnalysisOptions, type StreamAnalyser, type PeaksChunk } from '../spectrum.ts';
import { StreamFront, SHORT_ANALYSIS, LONG_ANALYSIS, longOf } from './front.ts';
import { ViterbiDP, SoftDP, type Segment, type Rows } from './dp.ts';
import { createResampler, type StreamResampler } from './resample.ts';
import { RATE, HOP, SHORT_SIZE, FOLLOW_HOP, DP_MAIN, DP_OPINION, F5, BPM_FEED, frontConfig, type LevelHistory } from './recipe.ts';

/** A note: class 0..11, onset and offset (s), the class's mean share of the salience over it, and
 *  its first and end short frames. */
export interface UnifiedNote { cls: number; onset: number; offset: number; power: number; t0: number; t1: number }

/** Seconds of a short frame's centre. */
export const frameTime = (t: number): number => t * (HOP / RATE) + SHORT_SIZE / 2 / RATE;

/** An analysis fed a chunk at a time (spectrum.ts' by default). */
export type AnalyserFactory = (rate: number, o: AnalysisOptions) => StreamAnalyser;

export interface UnifiedConfig {
  /** Samples a second of what is pushed (default RATE; others are resampled to it). */
  rate?: number;
  /** The device's learned music level and background (dB), for the level prior. */
  level?: LevelHistory;
  /** The opinion's notes too (the recognition's second reading). Default true. */
  opinion?: boolean;
  /** The Play-along's F5 feed (rows and class posteriors per follower frame). */
  play?: boolean;
  /** The live BPM feed. */
  bpm?: boolean;
  /** Settled notes kept for takeSettled() (default true). False when nobody takes them: kept, they
   *  would pile up for as long as the stream goes on (hours live). */
  settled?: boolean;
  /** The music hold of the level and the level that follows the music (recipe.ts MUSIC_HOLD,
   *  LEVEL_FOLLOW; default true; false: neither, research and tests). */
  musicHold?: boolean;
  /** Finalised notes kept for notes(from) readers, seconds behind the settled point (default 30). */
  keepSeconds?: number;
  /** The analysis (default: spectrum.ts'; e.g. wasmAnalyser for the app's WebAssembly one). */
  analyser?: AnalyserFactory;
  /** Diagnostics and tests: the front, as it is made (taps, totals). */
  onFront?: (front: StreamFront) => void;
}

/** What a feed produced since its last take: rows of follower frames first .. first + frames - 1. */
export interface PlayChunk { first: number; frames: number; rows: Float32Array; posteriors: Float32Array }
export interface BpmChunk { first: number; frames: number; classes: Int8Array }

/** The reading: the front, its programmes (main reading, opinion, the Play-along's soft one), the
 *  notes it has settled. */
class Track {
  readonly front: StreamFront;
  private readonly reader: number;
  readonly main: ViterbiDP;
  readonly op: ViterbiDP | null;
  readonly soft: SoftDP | null;
  private readonly keepFrames: number;
  /** Known emissions at the clock's time (the readiness rule), its formula count, the time. */
  tE = 0;
  private tEf = 0;
  /** Settled segments kept (for notes(from)), and those not yet taken. */
  readonly recent: Segment[] = [];
  readonly recentOp: Segment[] = [];
  private pending: Segment[] = [];
  private pendingOp: Segment[] = [];
  private sinceSettle = 0;
  /** Whether settled segments are kept for takeSettled(). */
  private readonly collect: boolean;
  done = false;
  /** Times the readiness rule called a frame known before its numbers were (should never happen). */
  late = 0;

  constructor(front: StreamFront, opts: { soft: number | null; keepSeconds: number; settled: boolean }) {
    this.collect = opts.settled;
    this.front = front;
    this.reader = front.addReader();
    const r0 = this.rows(0);
    this.main = new ViterbiDP(DP_MAIN, r0);
    this.op = front.Eop ? new ViterbiDP(DP_OPINION, this.rows(0, true)) : null;
    this.soft = opts.soft !== null ? new SoftDP(DP_MAIN, opts.soft, r0) : null;
    this.keepFrames = Math.round((opts.keepSeconds * RATE) / HOP);
  }

  /** The prefix rows at frame t (main reading or opinion). */
  rows(t: number, opinion = false): Rows {
    const f = this.front, E = opinion ? f.Eop! : f.E;
    return { E: E.data, e: E.at(t), P: f.P.data, p: f.P.at(t) };
  }

  /** The clock at T samples: candidates decided by then fed to the programmes, the known emissions. */
  advance(T: number): void {
    const f = this.front;
    const n = f.isFinished ? f.n : Infinity;
    while (this.tEf < n && f.emitReadyAt(this.tEf) <= T) this.tEf++;
    if (this.tEf > f.emitted) this.late++;
    this.tE = Math.min(this.tEf, f.emitted);
    for (let c = f.peekCandidate(); c && f.candReadyAt(c.t) <= T && c.t <= f.emitted; c = f.peekCandidate()) {
      f.takeCandidate();
      this.main.add(c.t, this.rows(c.t), c.odf, c.flux);
      this.op?.add(c.t, this.rows(c.t, true), c.odf, c.flux);
      this.soft?.add(c.t, this.rows(c.t), c.odf, c.flux);
      this.sinceSettle++;
    }
    if (!f.isFinished && f.candReadyAt(f.decided) <= T) this.late++;
  }
  /** What the track still reads: prefix rows from `row` on, long rows from short frame `frame` on. */
  release(frame?: number): void {
    const f = this.front, c = f.peekCandidate();
    const row = Math.min(c ? c.t : f.decided, this.tE);
    f.release(this.reader, row, frame === undefined ? f.emitted : Math.min(frame, row));
  }

  /** The settled prefix moved forward (now and then: walking the paths back costs). */
  settle(force = false): void {
    if (this.done || (!force && this.sinceSettle < 8)) return;
    this.sinceSettle = 0;
    this.keep(this.main.settle(), false);
    if (this.op) this.keep(this.op.settle(), true);
  }
  private keep(segs: Segment[], opinion: boolean): void {
    if (!segs.length) return;
    const recent = opinion ? this.recentOp : this.recent;
    for (const s of segs) recent.push(s);
    if (this.collect) {
      if (opinion) for (const s of segs) this.pendingOp.push(s); else for (const s of segs) this.pending.push(s);
    }
    const from = segs[segs.length - 1]!.t1 - this.keepFrames;
    let drop = 0;
    while (drop < recent.length && recent[drop]!.t1 < from) drop++;
    if (drop) recent.splice(0, drop);
  }

  /** The stream is over: every candidate fed, the path read to the last frame and settled. */
  close(): void {
    const f = this.front;
    this.advance(Infinity);
    const n = f.n;
    if (n < 8) {
      // (decode(): too short to hold a note)
      this.recent.length = 0; this.recentOp.length = 0; this.pending = []; this.pendingOp = [];
    } else {
      this.keep(this.main.pathTo(n, this.rows(n)), false);
      if (this.op) this.keep(this.op.pathTo(n, this.rows(n, true)), true);
    }
    this.done = true;
  }

  /** Segments as known now (settled kept + the provisional path to the last known frame). */
  segments(opinion = false): Segment[] {
    const dp = opinion ? this.op! : this.main, recent = opinion ? this.recentOp : this.recent;
    if (this.done || this.tE <= dp.lastFrame) return recent.slice();
    return recent.concat(dp.pathTo(this.tE, this.rows(this.tE, opinion)));
  }
  /** Settled segments not yet taken (the memory checks). */
  get untaken(): number { return this.pending.length + this.pendingOp.length; }
  takeSettled(opinion = false): Segment[] {
    const out = opinion ? this.pendingOp : this.pending;
    if (opinion) this.pendingOp = []; else this.pending = [];
    return out;
  }
  /** The state at frame t of a path whose provisional part is `segs` (settled kept before it):
   *  [class, the segment's first frame], [12, -1] when none. */
  stateAt(segs: Segment[], t: number): [number, number] {
    if (t < 0) return [12, -1];
    for (let i = segs.length - 1; i >= 0; i--) { const s = segs[i]!; if (s.t0 <= t && t < s.t1) return [s.k, s.t0]; }
    for (let i = this.recent.length - 1; i >= 0; i--) { const s = this.recent[i]!; if (s.t0 <= t && t < s.t1) return [s.k, s.t0]; }
    return [12, -1];
  }
}

function notesOf(segs: Segment[], from = -Infinity): UnifiedNote[] {
  const out: UnifiedNote[] = [];
  for (const s of segs) {
    if (s.k === 12) continue;
    const offset = frameTime(s.t1);
    if (offset <= from) continue;
    out.push({ cls: s.k, onset: frameTime(s.t0), offset, power: s.power, t0: s.t0, t1: s.t1 });
  }
  return out;
}

export interface UnifiedDecoder {
  /** More sound (at the configured rate), any length. */
  push(pcm: Float32Array): void;
  /** No more sound: everything decided, the notes final. */
  finish(): void;
  /** Notes as known now — settled, then the provisional ones (the last still open) — ending after
   *  `from` s (as far back as the kept settled notes go). */
  notes(from?: number): UnifiedNote[];
  opinionNotes(from?: number): UnifiedNote[];
  /** Notes settled (final) since the last call: for whoever keeps them all. */
  takeSettled(): UnifiedNote[];
  takeSettledOpinion(): UnifiedNote[];
  /** Short frames whose scores are known now; the frame up to which the notes are final. */
  readonly knownFrames: number;
  readonly settledFrame: number;
  /** The frame up to which the opinion's notes are final (settledFrame without an opinion). */
  readonly opinionSettledFrame: number;
  /** The Play-along's rows since the last take (row f = follower frame f, produced latencyFrames late). */
  takePlay(): PlayChunk;
  /** The live BPM's classes since the last take (-1 silent), produced bpmDelay frames late. */
  takeBpm(): BpmChunk;
  /** Told to the follower: the F5 rows' delay, frames (D0 + 0.5). */
  readonly playLatencyFrames: number;
  /** The BPM feed's delay, frames. */
  readonly bpmDelayFrames: number;
  /** Samples pushed (at RATE). */
  readonly samples: number;
  /** Values held by every store (the memory checks). */
  held(): Record<string, number>;
  /** Readiness-rule violations seen (diagnostics: 0 expected). */
  readonly late: number;
}

/** The least delay (follower frames) at which every follower frame's state is known on a front
 *  (frame f reads short frame 4f - 1, and 4f + 3 with the gap), as the research driver measures it
 *  (readiness is the same for every frame past the first few). */
function minDelay(front: StreamFront, gap: number): number {
  const need = (f: number) => Math.max(front.emitReadyAt(4 * f - 1 + (gap ? 4 : 0)), front.candReadyAt(4 * f - 1 + (gap ? 4 : 0)));
  let D = 0;
  for (let f = 1; f < 120; f += 7) D = Math.max(D, Math.ceil(need(f) / FOLLOW_HOP) - (f + 1));
  return D;
}

const ROWS = 48;

/** The samples with anything that is not a number (NaN, infinite: a float WAV can hold some) read as
 *  silence — a copy, only when there is one. A single one left in would spread through the running
 *  sums (levels, tuning, noise floor) and leave the whole recording without a note. */
function finite(pcm: Float32Array): Float32Array {
  let i = 0;
  while (i < pcm.length && Number.isFinite(pcm[i]!)) i++;
  if (i === pcm.length) return pcm;
  const x = pcm.slice();
  for (; i < x.length; i++) if (!Number.isFinite(x[i]!)) x[i] = 0;
  return x;
}

export function createUnifiedDecoder(cfg: UnifiedConfig = {}): UnifiedDecoder {
  const rate = cfg.rate ?? RATE, keepSeconds = cfg.keepSeconds ?? 30;
  const play = !!cfg.play, bpm = !!cfg.bpm;
  const front = new StreamFront(frontConfig(cfg.level ?? {}, cfg.opinion ?? true, cfg.musicHold ?? true));
  const tr = new Track(front, { soft: play ? F5.temp : null, keepSeconds, settled: cfg.settled ?? true });
  cfg.onFront?.(front);
  const make = cfg.analyser ?? createAnalyser;
  const short = make(RATE, SHORT_ANALYSIS), long = make(RATE, LONG_ANALYSIS);
  const resampler: StreamResampler | null = rate === RATE ? null : createResampler(rate, RATE);
  let samples = 0, finished = false;
  // the follower clocks: F5 frame f read at (f + D0 + 1) x 1024 samples, BPM at (f + D + 1) x 1024
  const D0 = minDelay(front, 0), Dbpm = bpm ? minDelay(front, BPM_FEED.gap) + BPM_FEED.lag : 0;
  let fPlay = 0, fBpm = 0, framesTotal = Infinity;
  let playRows: number[] = [], playPost: number[] = [], playFirst = 0, bpmCls: number[] = [], bpmFirst = 0;
  const post = new Float64Array(13), sal = new Float32Array(ROWS), oct = new Float32Array(ROWS), p13 = new Float32Array(13), row = new Float64Array(ROWS);

  /** The decoder's octave profile of class k at frame t (decode()'s on one long frame: the odd
   *  harmonics' salience at MIDI 48 + k + 12 o, each octave up / 1.07, to the 7th), normalised. */
  const octProfile = (k: number, t: number, out: Float32Array) => {
    let p0 = 0, p1 = 0, p2 = 0, p3 = 0;
    const j = t >= 0 && t < front.n ? longOf(t) : -1;
    if (j >= 0) {
      const d = front.cleanData, i = front.cleanAt(j, true) + 48 + k - StreamFront.LOW;
      p0 = Math.pow(d[i]! / Math.pow(1.07, 0), 7); p1 = Math.pow(d[i + 12]! / Math.pow(1.07, 1), 7);
      p2 = Math.pow(d[i + 24]! / Math.pow(1.07, 2), 7); p3 = Math.pow(d[i + 36]! / Math.pow(1.07, 3), 7);
    }
    const s = p0 + p1 + p2 + p3;
    if (s > 0) { out[k] = p0 / s; out[k + 12] = p1 / s; out[k + 24] = p2 / s; out[k + 36] = p3 / s; } else { out[k] = 0.25; out[k + 12] = 0.25; out[k + 24] = 0.25; out[k + 36] = 0.25; }
  };

  /** F5 row of follower frame f, at the clock's time. */
  const playFrame = (f: number) => {
    const ts = 4 * f - 1;
    // our 48 salience energies (cleaned, all harmonics) at the long frame under ts, normalised
    sal.fill(0);
    const t = Math.min(front.n - 1, ts);
    const j = t >= 0 ? longOf(t) : -1;
    if (j >= 0) {
      const d = front.cleanData, i = front.cleanAt(j, false) + 48 - StreamFront.LOW;
      let s = 0;
      for (let p = 0; p < ROWS; p++) s += (sal[p] = d[i + p]!);
      if (s > 0) for (let p = 0; p < ROWS; p++) sal[p] = sal[p]! / s;
    }
    for (let k = 0; k < 12; k++) octProfile(k, ts, oct);
    // the class posteriors (zero while nothing is known past the last boundary)
    p13.fill(0);
    if (tr.tE > tr.soft!.lastFrame) {
      const tq = Math.min(ts, tr.tE - 1);
      if (tq >= 0) { tr.soft!.posteriorAt(tr.tE, tr.rows(tr.tE), tq, post); p13.set(post); }
    }
    let sd = 0;
    for (let k = 0; k < 12; k++) { const pk = p13[k]!; for (let o2 = 0; o2 < 4; o2++) { const x = pk * oct[k + 12 * o2]!; row[k + 12 * o2] = x; sd += x; } }
    let sf = 0;
    for (let p = 0; p < ROWS; p++) sf += sal[p]!;
    for (let p = 0; p < ROWS; p++) playRows.push(Math.fround((sf > 0 ? (1 - F5.w) * sal[p]! / sf : 0) + (sd > 0 ? F5.w * row[p]! / sd : 0)));
    for (let k = 0; k < 13; k++) playPost.push(p13[k]!);
  };
  /** BPM class of follower frame f: the decided note at 4f - 1 (silent on its last frame). */
  const bpmFrame = (f: number) => {
    const ts = 4 * f - 1, tn = ts + 4;
    let cls = -1;
    if (tr.tE > tr.main.lastFrame) {
      const segs = tr.main.pathTo(tr.tE, tr.rows(tr.tE), Math.max(0, ts - 1));
      const [k, si] = tr.stateAt(segs, Math.min(ts, tr.tE - 1));
      if (k !== 12) {
        const [, sj] = tr.stateAt(segs, Math.min(tn, tr.tE - 1));
        if (!BPM_FEED.gap || sj === si) cls = k;
      }
    }
    bpmCls.push(cls);
  };
  /** The follower clocks up to T samples (in time order), then the track's clock at T. */
  const clocks = (T: number) => {
    if (play || bpm) {
      for (;;) {
        const tp = play && fPlay < framesTotal ? (fPlay + D0 + 1) * FOLLOW_HOP : Infinity;
        const tb = bpm && fBpm < framesTotal ? (fBpm + Dbpm + 1) * FOLLOW_HOP : Infinity;
        const tn = Math.min(tp, tb);
        if (tn > T || tn === Infinity) break;
        if (tp === tn) { tr.advance(tn); playFrame(fPlay++); }
        if (tb === tn) { tr.advance(tn); bpmFrame(fBpm++); }
      }
    }
    if (T !== Infinity) tr.advance(T);
  };
  const feed = (x: Float32Array) => {
    if (!x.length) return;
    short.push(x); long.push(x);
    samples += x.length;
    take(short.take(), long.take());
  };
  const take = (s: PeaksChunk, l: PeaksChunk) => {
    front.pushShort(s); front.pushLong(l); front.pump();
  };

  return {
    push(pcm) {
      if (finished) throw new Error('UnifiedDecoder: push after finish');
      const x = finite(pcm);
      feed(resampler ? resampler.push(x) : x);
      clocks(samples);
      tr.settle();
      // (the long rows: read again only by the Play-along feed)
      tr.release(play ? 4 * fPlay - 1 : undefined);
    },
    finish() {
      if (finished) return;
      finished = true;
      if (resampler) feed(resampler.finish());
      front.pushShort(short.finish()); front.pushLong(long.finish()); front.finish();
      // the follower frames left, time going on past the end (the readiness rule now knows the end)
      framesTotal = Math.floor(samples / FOLLOW_HOP);
      clocks(Infinity);
      tr.close();
    },
    notes: (from) => notesOf(tr.segments(), from),
    opinionNotes: (from) => (tr.op ? notesOf(tr.segments(true), from) : []),
    takeSettled: () => notesOf(tr.takeSettled()),
    takeSettledOpinion: () => notesOf(tr.takeSettled(true)),
    get knownFrames() { return tr.tE; },
    get settledFrame() { return tr.done ? front.n : tr.main.settledFrame; },
    get opinionSettledFrame() { return tr.done ? front.n : (tr.op ?? tr.main).settledFrame; },
    takePlay() {
      const out = { first: playFirst, frames: playRows.length / ROWS, rows: Float32Array.from(playRows), posteriors: Float32Array.from(playPost) };
      playFirst += out.frames; playRows = []; playPost = [];
      return out;
    },
    takeBpm() {
      const out = { first: bpmFirst, frames: bpmCls.length, classes: Int8Array.from(bpmCls) };
      bpmFirst += out.frames; bpmCls = [];
      return out;
    },
    playLatencyFrames: D0 + F5.latAdj,
    bpmDelayFrames: Dbpm,
    get samples() { return samples; },
    held() {
      const out: Record<string, number> = { ...front.held() };
      out['dp'] = tr.main.held + (tr.op?.held ?? 0) + (tr.soft?.held ?? 0);
      out['recent'] = tr.recent.length + tr.recentOp.length;
      out['untaken'] = tr.untaken;
      out['playRows'] = playRows.length; out['bpm'] = bpmCls.length;
      return out;
    },
    get late() { return tr.late; },
  };
}

/** A whole recording through the decoder: its notes (and the opinion's), final. */
export function decodeFile(pcm: Float32Array, rate = RATE, opts: { level?: LevelHistory; opinion?: boolean; musicHold?: boolean; analyser?: AnalyserFactory } = {}): { notes: UnifiedNote[]; opinionNotes: UnifiedNote[] } {
  const d = createUnifiedDecoder({ rate, level: opts.level, opinion: opts.opinion ?? true, musicHold: opts.musicHold ?? true, ...(opts.analyser ? { analyser: opts.analyser } : {}) });
  const notes: UnifiedNote[] = [], opinionNotes: UnifiedNote[] = [];
  d.push(pcm);
  for (const x of d.takeSettled()) notes.push(x);
  for (const x of d.takeSettledOpinion()) opinionNotes.push(x);
  d.finish();
  for (const x of d.takeSettled()) notes.push(x);
  for (const x of d.takeSettledOpinion()) opinionNotes.push(x);
  return { notes, opinionNotes };
}

/** The followers' roll of notes (one frame per 1024 samples at RATE, each note's class in all four
 *  octaves, rests silent): what the audio sync reads (the research benches' rollOf, verbatim). */
export function syncRoll(notes: readonly { cls: number; onset: number; offset: number }[], frames: number, { offset = 0, gap = 0 } = {}): Float32Array {
  const FPS = RATE / FOLLOW_HOP, out = new Float32Array(frames * ROWS);
  for (const n of notes) {
    const a = Math.max(0, Math.round(n.onset * FPS) - offset), b = Math.min(frames, Math.round(n.offset * FPS) - offset - gap);
    for (let t = a; t < b; t++) for (let o2 = 0; o2 < 4; o2++) out[t * ROWS + n.cls + 12 * o2] = 1;
  }
  return out;
}
