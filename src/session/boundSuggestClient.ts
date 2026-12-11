import { followSpan, FollowWorker } from './scoreFollowClient';
import { withPickup } from './scoreFollow';
import { passGeometry, suggestionsIn, withinReach, alignmentPlan, type PassMark, type NoSuggestion } from './boundSuggest';
import { getSettingAbcMeta } from './recognition/indexStore';
import { builderAbc } from './recognition/abcContour';
import { scoreContour, bareScore, meterOf } from '../components/syncedScore';

// ── Bounds from the alignment, computed ──────────────────────────────────────
// Main-thread half of boundSuggest.ts: the detection's stretch, its margins
// on either side, aligned in the score-follow worker on the two scores the
// Synchro audio uses — the drawn ABC of the setting and its index contour,
// the better kept — then the passes read off it. About a second of a
// desktop's CPU per detection (measured 2026-10-31), so it is done when
// asked: the bound editor's opening, a join's button. Since 2026-12-08 the
// stretch is decoded again from the audio into the unified decoder's notes
// (recognition/syncNotes.ts: a live session's bounds come from the same
// reading as an import's, nothing of it stored) — some 2 s of a
// desktop's CPU for a 2-minute tune and its margins (notes ~1.1 s with the
// WebAssembly analysis, the two alignments ~1 s).

export interface BoundSuggestion {
  /** Where the tune's passes begin and end, as aligned — on both sides of a
   *  pause inside it, each numbered on its own. */
  marks: PassMark[];
  /** The rule's bounds, null where it proposes nothing — and why. */
  start: number | null;
  end: number | null;
  why: NoSuggestion;
}

/** What one detection's bounds are as stored, for what decides the result.
 *  `meter`: tells a pickup (withPickup), for numbering the passes. */
interface Span {
  start: number; end: number | null; settingId: string; meter: string;
  /** The tempo it was played at, quavers a second (Detection.quaverRate):
   *  the alignment's tempo search starts from it alone (2026-12-11, the
   *  user's idea, measured on the bounds bench: the alignments twice as fast,
   *  the bounds a little better — cost 1.51 against 1.52, 302 better and 16
   *  worse against 299 and 15, two fewer ends off by more than 5 s). Every
   *  candidate tempo is tried where none was measured. */
  quaverRate?: number;
}

/** Answers already worked out in this page, by recording (its size: a
 *  session's audio does not change), setting, bounds and pauses. Nothing is
 *  written anywhere: moved bounds are a new question. */
const known = new Map<string, BoundSuggestion | null>();

/** The drawn score of `settingId` from the cached index's ABC, or an empty
 *  one — the worker then aligns the index contour alone. An index's ABC is a
 *  tune's body, no header: given the one the index builder makes up from its
 *  meter and mode (builderAbc). Until 2026-12-11 such an ABC was turned away
 *  for want of a K: line, so no TheSession setting was ever aligned on its
 *  drawing — only on the index contour, which may play a part's ornament
 *  once and not on its repeat: The Laurel Tree (883) slid by a whole part,
 *  its end cut 8 s short (the user's capture); on the drawing, right. A
 *  card's version has its own header. */
async function drawnScore(settingId: string): Promise<number[]> {
  const meta = await getSettingAbcMeta(settingId).catch(() => null);
  if (!meta?.abc) return [];
  const abc = /^K:/m.test(meta.abc) ? meta.abc : builderAbc(meta);
  return (await scoreContour(bareScore(abc), meterOf(abc)).catch(() => null)) ?? [];
}

/** The bounds `det` would have by the passes of its tune in `audio` (the
 *  whole session's recording, `duration` long — Infinity while it is being
 *  made; `pauses`: Analysis.pauses). Null when nothing could be aligned.
 *  `signal`: stops the worker; the promise then never settles. `fresh`:
 *  worked out whatever `known` holds — the audio is other than its size
 *  says (BoundAligner.redo), the answer then taking the old one's place.
 *  `onRatio`: how far the work is, 0 to 1 — the stretches on either side of
 *  a pause one after the other. `kept`: the worker of a run of tunes on
 *  `audio` (BoundAligner), and the recording's key there. */
export async function suggestBounds(
  audio: Blob, det: Span, duration: number, signal?: AbortSignal, pauses: readonly number[] = [], fresh = false,
  onRatio?: (r: number) => void, kept?: { worker: FollowWorker; key: string },
): Promise<BoundSuggestion | null> {
  const end = det.end ?? duration;
  // crotchets a minute, the alignment's unit: a quaver a contour symbol
  const bpm = det.quaverRate ? Math.round(30 * det.quaverRate) : undefined;
  const key = `${audio.size}|${det.settingId}|${det.start.toFixed(3)}|${end.toFixed(3)}|${pauses.join(',')}|${bpm ?? ''}`;
  if (!fresh && known.has(key)) return known.get(key)!;
  if (!det.settingId) return null;
  const score = await drawnScore(det.settingId);
  const marks: PassMark[] = [];
  let start: number | null = null, stop: number | null = null;
  const why: NoSuggestion = { start: 'unsure', end: 'unsure' };
  let aligned = false;
  const plan = alignmentPlan(det.start, end, duration, pauses);
  for (const [k, span] of plan.entries()) {
    const r = await followSpan(audio, score, det.settingId, span.from, span.to, signal,
      onRatio && (x => onRatio((k + x) / plan.length)), kept, bpm);
    const g = typeof r === 'string' ? null : passGeometry(withPickup(r, det.meter), r.from);
    if (!g) continue;
    aligned = true;
    marks.push(...g.marks);
    const s = suggestionsIn(g, span.lo, span.hi);
    if (span.bounds !== 'end') {
      start = withinReach(s.start, det.start);
      why.start = s.why.start ?? (start === null ? 'far' : null);
    }
    if (span.bounds !== 'start') {
      stop = withinReach(s.end, end);
      why.end = s.why.end ?? (stop === null ? 'far' : null);
    }
  }
  const out = aligned ? { marks, start, end: stop, why } : null;
  known.set(key, out);
  return out;
}

/** What a job's race gives when the job was let go (BoundAligner.run). */
const LET_GO = Symbol('let go');

/** A detection to work out, as DetectionTracker.toAlign lists it. */
export interface AlignJob { key: string; start: number; end: number; settingId: string; meter: string }

/** Works out the suggestions of an analysis as it goes — an import, a live
 *  recording (2026-11-01, the user) — one detection at a
 *  time, in the background: the recognition carries on meanwhile, in its own
 *  worker. Measured on an 85 min import (2026-10-31): 15 % more work, about a
 *  second per detection, so it keeps up and the end waits a second or two.
 *  `audio`: the recording as it stands; `duration`: its length — Infinity
 *  while it is being made; `pauses`: where it was paused so far.
 *  `onProgress`: a job taken in hand, or its work gone further — for the end
 *  of an analysis, which shows it (finishingModal). */
export class BoundAligner {
  /** `fresh`: a redo, never answered from `known`. */
  private readonly queue: Array<AlignJob & { fresh?: boolean }> = [];
  /** Offered once: a key is a question, asked once. */
  private readonly seen = new Set<string>();
  private running = false;
  private stopped = false;
  /** The job in hand, how far it is, and what stops it alone (skip). */
  private current: { job: AlignJob; ratio: number; stop: AbortController } | null = null;
  /** Jobs out of hand so far, however they ended: what the end of an
   *  analysis counts its tunes from (standing). */
  private ended = 0;
  private waiters: Array<() => void> = [];
  /** One worker for all the tunes (scoreFollowClient.ts FollowWorker), the
   *  recording opened there once; told another recording by its key —
   *  `audioKey`, moved on with setAudio, and the recording's size (a live
   *  one grows until it stops). */
  private readonly follower = new FollowWorker();
  private audioKey = 0;

  constructor(
    private audio: () => Promise<Blob | undefined>,
    private readonly duration: () => number,
    private readonly pauses: () => readonly number[],
    private readonly onResult: (key: string, suggestion: { start: number | null; end: number | null } | null) => void,
    private readonly onProgress: () => void = () => {},
    /** The tempo measured over a stretch of the recording, quavers a second,
     *  or null — asked when its tune is taken in hand (the analysis has read
     *  the tune by then). */
    private readonly tempoOf: (span: { start: number; end: number }) => number | null = () => null,
  ) {}

  /** From now on, the recording comes from here — a live one's file, once
   *  stopped: its chunks are gone from the database. */
  setAudio(audio: () => Promise<Blob | undefined>): void {
    this.audio = audio;
    this.audioKey++;
  }

  offer(jobs: readonly AlignJob[]): void {
    if (this.stopped) return;
    for (const j of jobs) {
      if (this.seen.has(j.key)) continue;
      this.seen.add(j.key);
      this.queue.push(j);
    }
    void this.run();
  }

  /** Works out again, before anything else waiting and in the order given,
   *  the jobs already worked out — or in hand — on audio that has changed
   *  since: a live recording whose holes were filled at the stop (2026-12-10,
   *  the user: the passes read in the unrepaired chunks slid by what was
   *  missing). `seen` does not stand in the way: it says a key was asked, not
   *  on what. A job still waiting is left where it is — it will read the new
   *  audio anyway — and one never offered is left to `offer`. */
  redo(jobs: readonly AlignJob[]): void {
    if (this.stopped) return;
    const waiting = new Set(this.queue.map(j => j.key));
    const again = jobs.filter(j => this.seen.has(j.key) && !waiting.has(j.key));
    this.queue.unshift(...again.map(j => ({ ...j, fresh: true })));
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    while (this.queue.length > 0 && !this.stopped) {
      const job = this.queue.shift()!;
      const hand = { job, ratio: 0, stop: new AbortController() };
      this.current = hand;
      // Settles the moment the job is let go — skipped, or everything
      // stopped — where the work itself never would: its signal stops the
      // worker, and suggestBounds then never settles.
      const letGo = new Promise<typeof LET_GO>((resolve) => {
        hand.stop.signal.addEventListener('abort', () => resolve(LET_GO), { once: true });
      });
      this.progress();
      try {
        const blob = await Promise.race([this.audio(), letGo]);
        if (blob === LET_GO) continue;
        const s = blob ? await Promise.race([
          suggestBounds(blob, { ...job, quaverRate: this.tempoOf(job) ?? undefined }, this.duration(), hand.stop.signal, this.pauses(), job.fresh, (r) => {
            hand.ratio = r;
            if (this.current === hand) this.progress();
          }, { worker: this.follower, key: `${this.audioKey}|${blob.size}` }),
          letGo,
        ]) : null;
        // Let go: no answer at all, as if never asked — its bounds stay the
        // recognition's. Still `seen`: not asked again.
        if (this.stopped || s === LET_GO) continue;
        this.onResult(job.key, s && { start: s.start, end: s.end });
      } catch {
        // Asked again on the next offer: a live recording's chunks may have
        // gone from under the read, the file taking their place.
        if (!hand.stop.signal.aborted) this.seen.delete(job.key);
      } finally {
        this.current = null;
        this.ended++;
      }
    }
    this.running = false;
    this.progress();
    for (const w of this.waiters.splice(0)) w();
  }

  /** onProgress, whose failure is only a screen not told: the loop goes on
   *  — thrown out of it, it would stay `running` and never end a drain. */
  private progress(): void {
    try { this.onProgress(); } catch { /* nothing but what is shown */ }
  }

  /** Tunes still to work out, the one in hand included. */
  pending(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  /** Jobs out of hand so far, however they ended — for `standing`. */
  endedSoFar(): number {
    return this.ended;
  }

  /** Where the work is, for the end of an analysis (finishingModal): the job
   *  in hand and how far it is, 0 to 1; its rank among the jobs taken since
   *  `since` — endedSoFar when the end began — and how many those are in
   *  all, the ones waiting included. Null when none is in hand. */
  standing(since: number): { job: AlignJob; ratio: number; index: number; total: number } | null {
    if (!this.current || this.stopped || this.current.stop.signal.aborted) return null;
    const index = this.ended - since + 1;
    return { job: this.current.job, ratio: this.current.ratio, index, total: index + this.queue.length };
  }

  /** Lets go of the job in hand, if it is still `key`'s — the user's « Passer »
   *  at the end of an analysis (2026-12-11): it gets no answer, as if it had
   *  never been asked, and the next one is taken in hand. The key, so that a
   *  press landing as one job ends does not skip the next. */
  skip(key: string): void {
    if (this.current?.job.key === key) this.current.stop.abort();
  }

  /** Resolves once everything offered is worked out — or let go (skip,
   *  dispose). No time limit since 2026-12-11 (the user): the end of an
   *  analysis waits for all its bounds, and whoever waits decides, with the
   *  buttons of finishingModal. */
  drain(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  /** Stops the work in hand and everything after it — also the end of an
   *  analysis' « Tout passer »: nothing more is answered, nor taken. */
  dispose(): void {
    this.stopped = true;
    this.queue.length = 0;
    this.current?.stop.abort();
    this.follower.dispose();
    for (const w of this.waiters.splice(0)) w();
  }
}
