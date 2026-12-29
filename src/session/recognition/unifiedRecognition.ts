import { createUnifiedDecoder, frameTime, RATE, BPM_FEED, type UnifiedDecoder, type UnifiedNote, type AnalyserFactory } from '../../../transcriptor/src/unified/index.ts';
import { FOLLOW_HOP, LONG_HOP, LONG_SIZE } from '../../../transcriptor/src/unified/recipe.ts';
import { TakeLevelMeter, meterFront, type TakeLevel } from '../../../transcriptor/src/unified/takeLevel.ts';
import { contourOf } from '../../../transcriptor/src/recognition.ts';
import { IncrementalViterbiSegmenter } from './viterbiSegmenter';
import type { RecordingPause } from '../pauses';
import { FollowedTunes, rescored } from './followedTunes';
import { ScreenDetections, type LiveLook, type ScreenLook } from './screenDetections';
import { TuneTracker, contourSourceOf, type TuneTrackerOptions } from './tuneTracker';
import { TempoTracker, TEMPO_PITCHES, type TempoReading } from '../liveTempo';
import type { DetectionEvent, WindowCandidate, WindowResult } from '../model';

// ── The recognition on the unified decoder (2026-12-08, decoder unification, steps 4 and 6) ──
// One decoder (transcriptor/src/unified/) hears the recording once, in chunks,
// live or from a file; the index is searched by Cadence's own search, derived
// from FolkFriend's (folkfriendQuery.ts).
// Windows of 10 s every 5 s, as before, on a fixed grid of the recording's own
// clock (ends at 10, 15, 20 s...), each window's notes made into the index's
// query as transcriptor/src/recognition.ts says (a pitch class a quaver, the
// tempo searched as FolkFriend's contour.rs, a note lasting to the next onset),
// then completed by the tunes the segmenter follows and re-scored by the
// decoder's second opinion (followedTunes.ts) — the research pipeline measured
// end to end in incremental-decoder/p0 (outside the repo, JOURNAL-p0.md: THE
// RECIPE; live recognition as run 687/703 tunes, 16 false positives).
//
// ONE reading, ONE lane (the user's decision of 2026-12-09, « une seule
// lecture, avance 0, partout », after the double lane of 2026-12-08): the
// decoder reads the sound once, nothing past the frame (transcriptor/src/
// unified/recipe.ts), live and from a file alike, and window k is read
// FAST_READ_DELAY_S after its end from its notes as known then (settled, then
// provisional), at a fixed sample of the input: one index query, one
// segmenter, whose events are both what the screen shows and what is saved.
// A live recording and an import of the same audio therefore read the same
// windows at the same samples, step the same segmenter and save the same
// detections, by construction — whatever the chunks. Measured end to end
// against the double lane it replaced (a fast lane for the screen, the files'
// reading 8 s later for what was kept, a screen made of both through a copy
// of the segmenter; incremental-decoder/onelane, outside the repo,
// JOURNAL-onelane.md, 18 annotated sessions): the files' reading brought
// nothing over look-ahead 0 on any judge (import recognition 688 / 15 false
// positives against 687 / 16), and the revised lane nothing on the screen
// over the fast one (incremental-decoder/windowing). Read 0.25 s after its
// end, a window has its final notes 99.83 % of the time (FAST_READ_DELAY_S).
// The one lane end to end (onelane/sim1.mjs, the screen sampled every second):
// saved 688/703 tunes, 15 false positives (the double lane's 686 / 16); wrong
// names shown briefly 25 (30), the right name playing now 86.0 % of the tunes'
// time (86.0), a wrong one 8.5 % (8.6), a tune named 13.1 s after its start on
// average (12.8: the fast lane's 0.213 s of look-ahead on its onset medians);
// the decoder 9.0 ms per second of sound instead of 14.3 on a desktop, one
// index search a window instead of two (12.6 ms per second of sound saved).
// Live too, the tune trackers (tuneTracker.ts): the play-along's score
// follower run on the tunes the windows shortlist, on the same notes; the
// screen shows a name of the segmenter once the trackers rank its tune first,
// and the tune they hear clearly before the segmenter names it
// (screenDetections.ts). The screen only: what is saved never sees them.
// Measured again over the one lane (onelane, 18 sessions): wrong names shown
// briefly 25 -> 18 (halves 17 -> 11, 8 -> 7), the right name playing now 86.0
// -> 86.5 %, a wrong one 8.5 -> 8.2 %, a tune named within 10 s of its start
// 29 -> 38 % (mean 13.11 -> 12.68 s); ~15 followers, ~8 ms per second of
// sound on a desktop.
// Since 2026-12-27 the trackers search the index themselves between two
// windows, live: every PROPOSE_EVERY_S, the last PROPOSE_SPAN_S of notes, their
// first tunes offered to the trackers alone (never to the segmenter: what is
// saved is the same) — while nothing still heard is shown (from cold, and when
// the tune shown is no longer heard), and while a branch is open at the end of a
// pass of the tune heard, on the notes since its boundary (tuneTracker.ts). Ten
// seconds of notes mixed the tune ending and the one starting; searching all the
// time cost 2.5 times live recognition's computing, the searches in branches that
// closed at once most of it. Measured with the trackers' fast path and branch:
// tuneTracker.ts's header.
// The live BPM reads the decoder's own feed at look-ahead 0 (its notes, 8
// frames behind the earliest moment they are known, a note's last frame
// silent), into the same TempoTracker as before. Each detection's tempo, which
// is saved, is read in the novelty of the settled notes' roll — live and import
// alike, so that it too is the same both ways.

/** The index search, as folkfriendQuery.ts's TuneQuery offers it. */
export interface WindowQuery {
  query(contour: string, tuning: number | undefined): WindowCandidate[];
  shortlist(contour: string, tuneIds: string[], tuning: number | undefined): WindowCandidate[];
  abcOf(contour: string): string | null;
}

export interface RecognitionOutput {
  /** Window `index` read, in order, and its notes as ABC (the screen's), as the segmenter takes it. */
  window?: (result: WindowResult, abc: string | null) => void;
  /** The same window, by its index: what a recording keeps (crash recovery replays them). */
  kept?: (result: WindowResult, index: number) => void;
  /** The detections shown moved. */
  events?: (events: DetectionEvent[]) => void;
  /** Live: what the tune trackers' look said, at each look (about once a second), told before the
   *  events of the same look — for the page's cards only, never stored. */
  look?: (look: LiveLook) => void;
  /** The tempo shown, about once a second (with `tempo`). */
  tempo?: (reading: TempoReading) => void;
  /** The novelty each detection's tempo is read in, from frame `at` (1024 samples at 48 kHz) on. */
  novelty?: (values: Float32Array, at: number) => void;
  /** The take's sound level so far, every few seconds (live): micLevel.ts keeps it. */
  level?: (take: TakeLevel) => void;
}

export interface UnifiedRecognitionOptions {
  /** The samples' rate (resampled to 48 kHz). */
  rate: number;
  /** A live recording (the live BPM, the take's level, pieces of sound at a time) or a file:
   *  the same reading either way. */
  live: boolean;
  query: WindowQuery;
  /** Seconds between window ends, and a window's length. */
  hopS: number;
  windowS: number;
  /** The tempo too (readings and the novelty). */
  tempo?: boolean;
  /** A live recording read again: its pauses, all known (pauseSplit.ts). Live: pausedAt(). */
  pauses?: readonly RecordingPause[];
  analyser?: AnalyserFactory;
  /** Live: the tune trackers' look at the screen (tuneTracker.ts; default on, when the query's
   *  index can give its settings' contours); false: none. */
  trackers?: boolean | Partial<TuneTrackerOptions>;
  out: RecognitionOutput;
}

/** The contour's frames (its durations, the followers' rolls): 1024 samples at 48 kHz. */
const FPS = RATE / FOLLOW_HOP;
/** A note lasts to the next onset, at most this long past its own end: rests are not symbols
 *  (measured with recognition.ts's tempo choice: see there). */
const GAP = 0.25;
/** Samples (at 48 kHz) fed to the decoder at a time live: the BPM feed and the take's level move on
 *  at least this often (a window is read at its own sample, whatever the pieces). */
const LIVE_PIECE = 4096;
/** How often the take's level is told, seconds of sound. */
const LEVEL_EVERY_S = 5;
/** Live: the tune trackers look at the screen at least this often, seconds of sound (the bench's
 *  ticks: JOURNAL-tracking.md). */
const LOOK_EVERY_S = 1;
/** A window is read this long after its end (see the header). The notes' settling (onelane/
 *  settle.mjs, 4 sessions x 10 min): start and pitch final 0.16 s after a note's start (p95 0.23 s),
 *  its end 0.15 s after it ends (p95 0.21 s). Of the 18 617 windows of the 18 sessions, read this
 *  late, 99.83 % have the contour their final notes give (0.5 s: 99.98 %; at their end: 33 %); in
 *  the double lane (windowing/), 0.5 to 2 s bought no fewer wrong names on the screen. */
export const FAST_READ_DELAY_S = 0.25;
/** Live: the trackers' own searches between windows (see the header): this often, seconds of sound;
 *  on this many seconds of notes (those since a branch's boundary when one is open, PROPOSE_MIN_S at
 *  least); their first PROPOSE_TOP tunes offered; while no open detection's tune has at least
 *  ALIVE_MIN of evidence, or a branch is open. Every second instead: as fast, +45 % of computing
 *  instead of +12. */
const PROPOSE_EVERY_S = 2;
const PROPOSE_SPAN_S = 5;
const PROPOSE_MIN_S = 2.5;
const PROPOSE_TOP = 3;
const ALIVE_MIN = 20;

type WindowNotes = [number, number, number][];

/** A window's notes as the research read them (p0/query.mjs windowNotes over the notes known at
 *  the read that overlap the window): each to the next onset, at most GAP past its end; the last
 *  one's successor unknown, it ends at its own end. */
function windowNotes(known: readonly UnifiedNote[], T: number, span: number): WindowNotes {
  const t0 = T - span, ns = known.filter(n => n.offset > t0 && n.onset < T), out: WindowNotes = [];
  ns.forEach((n, i) => {
    const next = i + 1 < ns.length ? ns[i + 1]!.onset : n.offset;
    const end = Math.max(n.offset, Math.min(next, n.offset + GAP));
    const a = Math.max(n.onset, t0), b = Math.min(end, T);
    if (b > a) out.push([n.cls, (b - a) * FPS, n.power]);
  });
  return out;
}

/** The seconds of sound a window's contour is made of (its notes recognition.ts's contourOf
 *  keeps: 3 frames at least, some power): the window's quavers over these, its tempo, whatever
 *  silence it holds. */
function heardSeconds(notes: WindowNotes): number {
  let frames = 0;
  for (const n of notes) if (n[1] >= 3 && n[2] > 0) frames += n[1];
  return frames / FPS;
}

/** The settled notes as the followers' roll (unified/stream.ts syncRoll: a frame per 1024 samples,
 *  the note's class, its last frame silent), frame by frame as they are final. */
class NotesRoll {
  private next = 0;
  private readonly queue: { a: number; b: number; cls: number }[] = [];

  add(ns: readonly UnifiedNote[]): void {
    for (const n of ns) {
      const a = Math.max(0, Math.round(n.onset * FPS)), b = Math.round(n.offset * FPS) - BPM_FEED.gap;
      if (b > a) this.queue.push({ a, b, cls: n.cls });
    }
  }

  /** The classes (-1: silent) of the frames from the last taken up to `upTo`, nothing being able
   *  to start before it any more; and the first of them. */
  take(upTo: number): { first: number; classes: Int8Array } {
    const first = this.next, out = new Int8Array(Math.max(0, upTo - first));
    for (let f = first; f < upTo; f++) {
      while (this.queue.length && this.queue[0]!.b <= f) this.queue.shift();
      const q = this.queue[0];
      out[f - first] = q && q.a <= f ? q.cls : -1;
    }
    this.next = Math.max(first, upTo);
    return { first, classes: out };
  }
}

/** A roll of classes into the TempoTracker (liveTempo.ts), fed as ffWorker.ts fed FolkFriend's
 *  features: a reading at each second of frames, whatever the chunks. */
class RollTempo {
  private readonly tracker = new TempoTracker(FPS);
  private nextRead = 0;

  reset(): void {
    this.tracker.reset();
    this.nextRead = 0;
  }

  /** `classes` of the frames from `first` on: their novelty; with `read`, a reading at each second,
   *  stamped `stamp(the frame after the last pushed)`. */
  push(classes: Int8Array, first: number, read?: (reading: TempoReading) => void, stamp: (end: number) => number = end => end / FPS): Float32Array {
    const n = classes.length, novelty = new Float32Array(n);
    for (let i = 0; i < n;) {
      const take = Math.min(n - i, Math.max(1, this.nextRead - this.tracker.frames));
      // (the trackers' frames: MIDI 48-95, the class lit in each of the four octaves)
      const rows = new Float32Array(take * TEMPO_PITCHES);
      for (let k = 0; k < take; k++) {
        const c = classes[i + k]!;
        if (c >= 0) for (let o = 0; o < 4; o++) rows[k * TEMPO_PITCHES + c + 12 * o] = 1;
      }
      novelty.set(this.tracker.push(rows), i);
      i += take;
      if (this.tracker.frames < this.nextRead) continue;
      this.nextRead = this.tracker.frames + Math.round(this.tracker.fps);
      if (read) read(this.tracker.read(stamp(first + i)).reading);
    }
    return novelty;
  }
}

/** The long frame centred nearest t (s): whose tuning a window ending at t is read with. */
const longFrameAt = (t: number): number => Math.max(0, Math.round((t * RATE - LONG_SIZE / 2) / LONG_HOP));

export class UnifiedRecognition {
  private readonly o: UnifiedRecognitionOptions;
  private readonly dec: UnifiedDecoder;
  /** The segmenter: every window, in order — what is shown and what is kept. */
  private readonly seg: IncrementalViterbiSegmenter;
  private readonly followed = new FollowedTunes();
  /** Live: what the screen shows of the segmenter's list (the trackers' look), the tune trackers on
   *  the decoder's notes, and the sound heard at their last look. */
  private readonly screen: ScreenDetections | null;
  private readonly tracker: TuneTracker | null;
  private lastLook = 0;
  /** The sound heard at the trackers' last own search (PROPOSE_EVERY_S). */
  private lastPropose = 0;
  private readonly roll = new NotesRoll();
  private readonly rollTempo: RollTempo | null;
  private readonly bpmTempo: RollTempo | null;
  private readonly meter: TakeLevelMeter | null;
  /** The front's tuning at each grid window's long frame, taken as it is made; the latest made
   *  (a window whose long frame is not made yet when it is read, and the last seconds' window). */
  private readonly tunings = new Map<number, number>();
  private tuneK = 0;
  private lastTuning = NaN;
  /** Samples of the input pushed (the windows' reads are fixed samples of it); next window index. */
  private input = 0;
  private next = 0;
  private sinceLevel = 0;
  private finished = false;
  /** Events gathered rather than told (finish()). */
  private gathered: DetectionEvent[] | null = null;

  constructor(o: UnifiedRecognitionOptions) {
    this.o = o;
    this.seg = new IncrementalViterbiSegmenter(o.hopS, undefined, o.pauses);
    this.rollTempo = o.tempo ? new RollTempo() : null;
    this.bpmTempo = o.tempo && o.live ? new RollTempo() : null;
    this.meter = o.live ? new TakeLevelMeter() : null;
    const contours = o.live && o.trackers !== false ? contourSourceOf(o.query) : null;
    this.tracker = contours ? new TuneTracker(contours, typeof o.trackers === 'object' ? o.trackers : {}) : null;
    this.screen = this.tracker ? new ScreenDetections() : null;
    this.dec = createUnifiedDecoder({
      rate: o.rate,
      // (no device's level: the level prior an import of the recording is told, so that the two
      // read the same notes; the take's level is still measured for the Play-along's prior)
      bpm: o.live && !!o.tempo,
      // (the settled notes feed the tempo's roll alone: not kept without it)
      settled: !!o.tempo,
      ...(o.analyser ? { analyser: o.analyser } : {}),
      onFront: front => {
        if (this.meter) meterFront(front, this.meter);
        front.tap = { ...front.tap, tuning: (j, tuning) => this.tuning(j, tuning) };
      },
    });
  }

  /** The end of grid window k (s). */
  private windowEnd(k: number): number {
    return this.o.windowS + k * this.o.hopS;
  }
  /** The input sample at which window k is read (FAST_READ_DELAY_S after its end). */
  private readAt(k: number): number {
    return Math.round((this.windowEnd(k) + FAST_READ_DELAY_S) * this.o.rate);
  }

  private tuning(j: number, tuning: number): void {
    while (longFrameAt(this.windowEnd(this.tuneK)) <= j) this.tunings.set(this.tuneK++, tuning);
    this.lastTuning = tuning;
  }

  /** Seconds heard (the decoder's clock). */
  get heard(): number {
    return this.dec.samples / RATE;
  }

  /** More sound, at the configured rate: cut at each window's read, and live in pieces. */
  push(pcm: Float32Array): void {
    if (this.finished) throw new Error('UnifiedRecognition: push after finish');
    const piece = this.o.live ? Math.max(1, Math.round((LIVE_PIECE * this.o.rate) / RATE)) : Infinity;
    for (let at = 0; at < pcm.length;) {
      const n = Math.min(pcm.length - at, piece, this.readAt(this.next) - this.input);
      const x = pcm.subarray(at, at + n);
      at += n;
      this.dec.push(x);
      this.input += n;
      this.track();
      while (this.input >= this.readAt(this.next)) { const k = this.next++; this.window(k, this.windowEnd(k)); }
      this.bpm();
      this.feedRoll(false);
      this.tellLevel(n / this.o.rate);
    }
  }

  /** The music after a pause, or after audio lost, is not the music before it: the tempo shown
   *  starts again (what is kept does not: the recording joins the two, as its file does). */
  restartTempo(): void {
    this.bpmTempo?.reset();
  }

  /** Live: a pause just over, for the segmenter (pauseSplit.ts). */
  pausedAt(pause: RecordingPause): void {
    this.seg.addPause(pause);
  }

  /** No more sound: the windows not read yet read on the final notes, the last seconds in a window
   *  of their own (ffWorker.ts since 2026-09-01: what nothing else would ever hear). The events
   *  that take the detections to their final state. */
  finish(): DetectionEvent[] {
    if (this.finished) return [];
    this.finished = true;
    this.gathered = [];
    this.dec.finish();
    this.feedRoll(true);
    const end = this.dec.samples;
    while (end >= Math.round(this.windowEnd(this.next) * RATE)) { const k = this.next++; this.window(k, this.windowEnd(k)); }
    const lastEnd = this.next ? Math.round(this.windowEnd(this.next - 1) * RATE) : -1;
    if (end >= Math.round(this.o.windowS * RATE) && end > lastEnd) this.window(this.next++, this.heard);
    this.tell(this.seg.finalize());
    const events = this.gathered;
    this.gathered = null;
    return events;
  }

  /** The recording given up (its decoder failed, or failed to finish): the windows read so far,
   *  finalized as they stand. */
  abandon(): DetectionEvent[] {
    this.finished = true;
    // (the events of the windows a failed finish() had read)
    const before = this.gathered ?? [];
    this.gathered = null;
    const last = this.seg.finalize();
    return this.screen ? [...before, ...this.screen.refresh(last)] : [...before, ...last];
  }

  /** Window k ending at T, on the notes known now: queried, stepped, told. */
  private window(k: number, T: number): void {
    const span = this.o.windowS, from = T - span;
    // (the notes known now: those that started before T, nothing after it)
    const mainNotes = windowNotes(this.dec.notes(from), T, span);
    const main = contourOf(mainNotes);
    const op = contourOf(windowNotes(this.dec.opinionNotes(from), T, span));
    const tuning = this.tunings.get(k) ?? this.lastTuning;
    this.tunings.delete(k);
    const result = this.query(k, T, main, op, tuning);
    const events = this.seg.step(result);
    this.tracker?.offer(result.candidates, main.length, heardSeconds(mainNotes), this.heard, this.followed.tunes(k));
    this.followed.update(events, k);
    this.o.out.window?.(result, this.abcOf(main));
    this.o.out.kept?.(result, k);
    this.tell(events);
  }

  /** Live: the notes' new frames into the trackers; once a second of sound, their look at the
   *  screen between two windows (a name confirmed, the tune playing now heard). */
  private track(): void {
    if (!this.tracker || !this.screen) return;
    this.tracker.advance(this.dec.notes(this.tracker.notesFrom), this.heard);
    this.propose();
    if (this.heard - this.lastLook < LOOK_EVERY_S) return;
    const events = this.screen.relook(this.look()!);
    this.tellLook();
    if (events.length) this.o.out.events?.(events);
  }

  /** Live: the trackers' own search between windows (PROPOSE_EVERY_S), its first tunes offered to them. */
  private propose(): void {
    const tr = this.tracker, screen = this.screen;
    if (!tr || !screen || this.heard - this.lastPropose < PROPOSE_EVERY_S) return;
    this.lastPropose = this.heard;
    const branchFrom = tr.branchFromS;
    if (branchFrom === null && screen.openTuneIds().some(id => (tr.evidence(id) ?? -Infinity) >= ALIVE_MIN)) return;
    const T = this.heard - FAST_READ_DELAY_S;
    if (T <= 0) return;
    const span = branchFrom === null ? PROPOSE_SPAN_S : Math.min(PROPOSE_SPAN_S, Math.max(PROPOSE_MIN_S, T - branchFrom));
    const notes = windowNotes(this.dec.notes(T - span), T, span);
    const main = contourOf(notes);
    if (!main.length) return;
    const candidates = this.o.query.query(main, Number.isFinite(this.lastTuning) ? this.lastTuning : undefined);
    if (!candidates.length) return;
    tr.offer(candidates.slice(0, PROPOSE_TOP), main.length, heardSeconds(notes), this.heard, this.followed.tunes(Math.max(0, this.next - 1)));
  }

  /** What the look said, for the page's cards (RecognitionOutput.look). */
  private tellLook(): void {
    if (!this.tracker || !this.screen || !this.o.out.look) return;
    this.o.out.look({ provisional: this.screen.provisionalId, followed: this.tracker.followedNow() });
  }

  /** What the trackers say now, for the screen (none without trackers, nor once the recording is
   *  over: the end shows the segmenter's list as it is). */
  private look(): ScreenLook | undefined {
    const tr = this.tracker;
    if (!tr || this.finished) return undefined;
    this.lastLook = this.heard;
    const playing = tr.playing();
    return { confirms: tuneId => tr.confirms(tuneId), playing: playing ? { candidate: playing, at: this.heard } : null };
  }

  /** The live BPM's feed since the last time, into the tempo shown. */
  private bpm(): void {
    if (!this.bpmTempo) return;
    const c = this.dec.takeBpm();
    if (!c.frames) return;
    const D = this.dec.bpmDelayFrames;
    this.bpmTempo.push(c.classes, c.first, r => this.o.out.tempo?.(r), end => (end + D) / FPS);
  }

  /** The settled notes' roll, as far as it is final, into the novelty each detection's tempo is
   *  read in (and from a file the readings: there is no other tempo then). */
  private feedRoll(final: boolean): void {
    if (!this.rollTempo) return;
    this.roll.add(this.dec.takeSettled());
    this.dec.takeSettledOpinion();
    const frames = Math.floor(this.dec.samples / FOLLOW_HOP);
    const upTo = final ? frames : Math.min(frames, Math.round(frameTime(this.dec.settledFrame) * FPS));
    const { first, classes } = this.roll.take(upTo);
    if (!classes.length) return;
    const novelty = this.rollTempo.push(classes, first, this.o.live ? undefined : r => this.o.out.tempo?.(r));
    this.o.out.novelty?.(novelty, first);
  }

  /** Window k ending at T: its candidates (the main contour queried, completed by the tunes the
   *  segmenter follows, re-scored by the opinion's contour), as the window's result. */
  private query(k: number, T: number, contour: string, opinion: string, tuning: number): WindowResult {
    const q = this.o.query, tu = Number.isFinite(tuning) ? tuning : undefined;
    let candidates = contour ? q.query(contour, tu) : [];
    if (contour) {
      // the tune the segmenter follows, scored here even when it fell out of the 10
      const missing = this.followed.tunes(k).filter(t => !candidates.some(c => c.tuneId === t));
      if (missing.length) candidates = [...candidates, ...q.shortlist(contour, missing, tu)].sort((p, r) => r.score - p.score);
      // the shortlist re-scored by the window's second opinion
      if (opinion && candidates.length) {
        const tunes = candidates.map(c => c.tuneId);
        candidates = rescored(candidates, [new Map(q.shortlist(opinion, tunes, tu).map(c => [c.tuneId, c.score]))]);
      }
    }
    return {
      tWindowStart: T - this.o.windowS, tWindowEnd: T, empty: candidates.length === 0, candidates,
      debug: { contour: contour || null, octaveShiftApplied: 0, features: null },
    };
  }

  /** The window's notes as ABC, as `window` tells them. */
  private abcOf(contour: string): string | null {
    return contour ? this.o.query.abcOf(contour) : null;
  }

  /** The segmenter's events, as the screen shows them (live, through the trackers' look). */
  private tell(events: DetectionEvent[]): void {
    const look = this.screen ? this.look() : undefined;
    const shown = this.screen ? this.screen.refresh(events, look) : events;
    if (this.gathered) { for (const e of shown) this.gathered.push(e); return; }
    // (a provisional name a window's look puts on the screen is known as such with its card)
    if (look) this.tellLook();
    if (shown.length) this.o.out.events?.(shown);
  }

  private tellLevel(seconds: number): void {
    if (!this.meter) return;
    this.sinceLevel += seconds;
    if (this.sinceLevel < LEVEL_EVERY_S) return;
    this.sinceLevel = 0;
    const take = this.meter.result();
    if (take) this.o.out.level?.(take);
  }

  /** For the tests: the segmenter's windows. */
  keptWindows(): readonly WindowResult[] {
    return this.seg.windowList();
  }
  /** What is held for the windows to come (the memory checks). */
  held(): Record<string, number> {
    return { ...this.dec.held(), tunings: this.tunings.size, followers: this.tracker?.followers ?? 0 };
  }
}
