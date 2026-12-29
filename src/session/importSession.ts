import { WakeLockManager } from '../services/wakeLock';
import { createFileSource } from './audio/sources';
import type { PcmSource } from './audio/sources';
import { RecognitionClient } from './recognitionClient';
import { describeFailure } from '../services/networkRequest';
import { saveSessionMeta, saveReanalysis, loadSessionMeta, forgetSessionAudio, saveSessionAudio, replaceSessionAudioCopy, isSessionAudioSynced } from './db';
import { keepRecordings } from './keepRecordings';
import { ANALYSIS_SAMPLE_RATE, HOP_S_IMPORT, IMPORT_MIN_S } from './sessionConfig';
import { FOLLOW_HOP } from '../../transcriptor/src/unified/recipe.ts';
import type { Analysis, Detection, WindowResult, DetectionEvent, DetectionAlternate, TunesetRecord } from './model';
import { withSets } from './tunesets';
import { DetectionTracker } from './detectionState';
import type { IndexProgress } from './recognition/indexStore';
import { knownPauses } from './pauses';
import type { BoundAligner } from './boundSuggestClient';
import { FinishingSteps, type FinishingState } from './finishingSteps';
import { clockOf, type SessionClock } from './reviewLink';
import { NoveltyStore, type TempoReading } from './liveTempo';
import { withTempo, DetectionTempoCache, insideTempo } from './tempoSummary';

// ── Import session orchestrator ───────────────────────────────────────────────
// Turns a user-provided audio file into a full Cadence session: the original
// file is stored AS-IS (no re-encoding, native seeking) and the recognition
// pipeline runs over the decoded PCM faster than real time, through the exact
// same worker path as live capture.

export type ImportPhase = 'idle' | 'initializing' | 'extracting' | 'checking' | 'repairing' | 'decoding' | 'analyzing' | 'saving' | 'done' | 'cancelled' | 'error';

// ── ETA estimation ─────────────────────────────────────────────────────────
// Pure helpers (exported for unit testing) backing onWindow()'s progress
// callback — a TRAILING rate over the last RATE_WINDOW_S of wall time, not a
// plain average since analysis started. That average-since-start version
// (2026-08-25 bug, reported by the user: "j'ai l'impression qu'il sous-
// estime systématiquement") anchored on whatever throughput the very first
// few windows happened to show — and StreamingFileSource can have a few
// chunks already decoded and queued (MAX_DECODE_QUEUE) the instant analysis
// starts, so those first windows can land unusually fast. That early burst
// permanently dragged the since-start average optimistic for the rest of
// the run, even once the real, slower steady-state rate took over. A
// trailing window self-corrects instead of anchoring on t=0 forever.

export interface RateSample { t: number; analyzedS: number }

export const RATE_WINDOW_S = 20;

/** Drops samples older than RATE_WINDOW_S, always keeping at least one
 *  (the most recent) so there's always something to compute against. */
export function pruneRateSamples(samples: RateSample[], now: number): RateSample[] {
  const cutoff = now - RATE_WINDOW_S * 1000;
  let i = 0;
  while (i < samples.length - 1 && samples[i]!.t < cutoff) i++;
  return samples.slice(i);
}

/** null until the trailing window covers enough real time (>3s) to trust —
 *  same "don't show a wild estimate from a single data point" gate the
 *  since-start version had, just measured against the window's own span
 *  instead of absolute elapsed time. */
export function estimateEtaS(samples: RateSample[], totalS: number, analyzedS: number, now: number): number | null {
  const oldest = samples[0];
  if (!oldest) return null;
  const spanS = (now - oldest.t) / 1000;
  const coveredS = analyzedS - oldest.analyzedS;
  return spanS > 3 && coveredS > 0 ? Math.max(0, (totalS - analyzedS) * (spanS / coveredS)) : null;
}

export interface ImportProgress {
  analyzedS: number;
  totalS: number;
  /** Estimated seconds of wall time remaining, null before the rate stabilises. */
  etaS: number | null;
}

export interface ImportSessionCallbacks {
  onPhase?: (phase: ImportPhase) => void;
  onIndexProgress?: (steps: IndexProgress[]) => void;
  /** RecognitionClient's, passed on — also kept in `cardsUnreachable`. */
  onCardsUnreachable?: (count: number) => void;
  onProgress?: (p: ImportProgress) => void;
  onDetections?: (events: DetectionEvent[], all: Detection[]) => void;
  /** The end of the analysis, past the recognition: the tunes still being
   *  put on their passes, then the saving — null once over (finishingModal). */
  onFinishing?: (state: FinishingState | null) => void;
  /** 0 → 1 while a video's audio is being copied out of it (phase
   *  'extracting'). Never called for a file that keeps its own bytes. */
  onExtractProgress?: (ratio: number) => void;
  /** 0 → 1 while a WebM with holes is being repaired (phase 'repairing'). */
  onRepairProgress?: (ratio: number) => void;
  /** The file to play from now on — a video's extracted audio, which the
   *  browser can open where the video itself could not. Fires once, before the
   *  analysis starts, and only when a file was actually replaced. */
  onPlaybackFile?: (file: File) => void;
  onError?: (message: string) => void;
}

/** What a re-analysis takes from the analysis it replaces as it is — save()
 *  builds the new one from scratch and would otherwise drop it: the user's
 *  notes, and the versions a received analysis brought with it, which its kept
 *  detections still name and this device may have nowhere else
 *  (cardIndexSource.ts, externalIndex.ts). */
function carriedByReanalysis({ notes, cardVersions, indexVersions, indexes }: Analysis): Partial<Analysis> {
  return {
    ...(notes ? { notes } : {}),
    ...(cardVersions ? { cardVersions } : {}),
    ...(indexVersions ? { indexVersions } : {}),
    ...(indexes ? { indexes } : {}),
  };
}

export class ImportSession {
  private cb: ImportSessionCallbacks;
  private phase: ImportPhase = 'idle';
  /** The file the user picked, whatever it holds. Keeps its name, its date and
   *  its type — what the analysis is CALLED comes from here. */
  readonly file: File;
  /** Set once a video has been reduced to its sound — see keepAudioOnly. */
  private audioFile: File | null = null;

  /** What is analysed, played and stored: the extracted audio when there was a
   *  picture to leave behind, the file itself otherwise. */
  get playbackFile(): File { return this.audioFile ?? this.file; }

  private recognition: RecognitionClient | null = null;
  private source: PcmSource | null = null;
  private wakeLock = new WakeLockManager();
  private readonly tracker = new DetectionTracker();
  /** Raw per-window results — the detectionTemporalConfig.ts calibration dump. */
  readonly windows: WindowResult[] = [];
  private cancelRequested = false;
  /** What the recognition worker said went wrong, once it did: the analysis
   *  then stops and fails — nothing saved, a re-analysis leaving the analysis
   *  it re-ran as it was — rather than saving what the decoder had heard
   *  before it threw as if it were the whole file (2026-12-08 review). */
  private recognitionFailure: string | null = null;
  /** Backs the ETA in onWindow() — see the RateSample/estimateEtaS doc above. */
  private rateSamples: RateSample[] = [];
  /** Actual analyzed length (worker's own sample-accurate clock) — can exceed
   *  `source.duration` when that was only a pre-decode ESTIMATE (no Cues to
   *  compute it exactly for a Cue-less MediaRecorder webm) that undershot the
   *  real content; used as a floor for the persisted session duration so a
   *  long recording never gets saved shorter than what was actually analyzed. */
  private analyzedDurationS = 0;
  /** Cards this recognition went without, their ABC on Drive out of reach
   *  (2026-12-06). Kept here for a screen reopened after it was said: the
   *  callback fires once, when the cards are read. */
  cardsUnreachable = 0;

  readonly sessionId: string;
  /** Editable during analysis (renderImportAnalysis title input) — same field save() persists under. */
  name = '';
  /** Editable during analysis. No trustworthy t=0 for a file: a new import
   *  starts on a guess from the file's modification time (see fileStartDate),
   *  null when that says nothing — and the user corrects or erases it here or
   *  in the summary. */
  dateOverride: string | null = null;
  /** Overrides the persisted session's `source` on save() — only set when
   *  re-analyzing an existing session (sessionModule.tsx's startReanalyze), so
   *  a live recording re-processed this way still shows as "live" in the
   *  library, not "import". null = the normal fresh-import behavior. */
  sourceOverride: Analysis['source'] | null = null;
  /** The pauses of the live recording being re-analyzed (Analysis.pauses),
   *  carried over by save() and heeded when bounds are put on the passes.
   *  Empty for a fresh import: a file has none anyone knows of. */
  pauses: number[] = [];
  /** How long those pauses lasted (Analysis.pauseDurations), carried over the same way. */
  pauseDurations: (number | null)[] = [];
  /** A live recording re-analysed: its length (Analysis.duration), which the
   *  repair of its holes must not run past (keepRepaired). Null otherwise. */
  liveDurationS: number | null = null;
  /** The analysis being re-analysed, once its marks are carried over
   *  (carryOver). Null for a fresh import. */
  private previous: Analysis | null = null;
  /** Whether what this saves takes the place of an analysis already there. */
  get replacesAnalysis(): boolean { return this.previous !== null; }
  private rated: (d: Detection) => boolean = () => false;
  /** The analysis being re-analysed was deleted meanwhile, on this device or
   *  another: nothing was saved, start() resolved null. */
  gone = false;

  /** A re-analysis (2026-12-17): what the user put on the analysis being
   *  redone carries over — see detectionState.ts's carryOver. Before start().
   *  `rated`: whether a detection of it holds a rating. */
  carryOver(previous: Analysis, rated: (d: Detection) => boolean): void {
    this.previous = previous;
    this.rated = rated;
    this.tracker.carryOver(previous, rated);
  }

  /** The analysis being redone as it stands NOW, taken in just before the save
   *  (2026-12-29): its summary stays open to edits while this runs, and a Drive
   *  copy can bring some too — all of it was overwritten. What it says of
   *  itself — name, date — is taken unless this screen changed it. */
  private carryLatest(previous: Analysis, now: Analysis): void {
    if (this.name === previous.name) this.name = now.name;
    if (this.dateOverride === previous.date) this.dateOverride = now.date;
    this.tracker.carryOver(now, this.rated);
    this.tracker.settleCarried();
    this.previous = now;
  }

  /** What dates the analysis's seconds (reviewLink.ts): the date given, and the
   *  pauses of the live recording being re-analyzed. */
  get clock(): SessionClock | undefined {
    return clockOf({ date: this.dateOverride, pauses: this.pauses, pauseDurations: this.pauseDurations }) ?? undefined;
  }
  /** Whether save() stores the file: "Keep the recordings" when the import
   *  began (keepRecordings.ts). A re-analysis sets it back on — it re-runs a
   *  recording already kept, and is no new one. */
  keepAudio = keepRecordings.peek();

  constructor(file: File, callbacks: ImportSessionCallbacks = {}, sessionId?: string) {
    this.file = file;
    this.cb = callbacks;
    this.sessionId = sessionId ?? crypto.randomUUID();
  }

  /** Rebind UI callbacks (the modal can close and reopen during an import). */
  setCallbacks(callbacks: ImportSessionCallbacks): void {
    this.cb = callbacks;
  }

  private setPhase(phase: ImportPhase): void {
    this.phase = phase;
    console.debug(`[import] phase: ${phase}`);
    this.cb.onPhase?.(phase);
  }

  getPhase(): ImportPhase { return this.phase; }

  getDetections(): Detection[] {
    return this.tracker.list();
  }

  /** The tempo readings so far, one a second of the file (liveTempo.ts) —
   *  what each detection's tempo is taken from when the analysis is saved
   *  (2026-11-01, the user: an import and a re-analysis give every detection
   *  its tempo). Always followed, shown or not, as by a live recording. Read
   *  since 2026-12-08 off the decoder's own notes (the roll of its settled
   *  notes: unifiedRecognition.ts), at almost no cost. */
  readonly tempo: TempoReading[] = [];
  /** Their novelty, frame by frame: each detection's own tempo is read in it
   *  (tempoSummary.ts's insideTempo), at the save and on the feed. */
  readonly novelty = new NoveltyStore(ANALYSIS_SAMPLE_RATE / FOLLOW_HOP);
  readonly tempoCache = new DetectionTempoCache();

  /** Closed annotations — what a partial keep after cancellation would retain. */
  getClosedCount(): number {
    return this.getDetections().filter(a => a.end !== null).length;
  }

  /**
   * Runs the full import. Returns the saved session, or null when cancelled —
   * call keepPartial() afterwards to save what was recognised anyway. Deleting
   * the analysis (cancel({ discard: true })) never gets that offer. Null too
   * when the analysis it re-ran was deleted meanwhile (`gone`).
   */
  async start(): Promise<Analysis | null> {
    try {
      this.setPhase('initializing');
      this.recognition = new RecognitionClient(ANALYSIS_SAMPLE_RATE, {
        onIndexProgress: p => this.cb.onIndexProgress?.(p),
        onCardsUnreachable: count => { this.cardsUnreachable = count; this.cb.onCardsUnreachable?.(count); },
        onWindow: result => this.onWindow(result),
        onDetections: events => this.applyEvents(events),
        onError: message => {
          this.recognitionFailure ??= message;
          this.source?.stop();
          this.cb.onError?.(message);
        },
        onTempo: reading => { this.tempo.push(reading); },
        onNovelty: (values, at) => { this.novelty.write(at, values); },
        // A file: the same reading and windows as a live recording of the
        // same audio (unifiedRecognition.ts).
      }, { hopS: HOP_S_IMPORT, tempo: true, file: true, pauses: knownPauses(this) });
      const version = await this.recognition.ready;
      console.debug(`[import] engine ready (index search: ${version})`);

      // cancel() only has anything to actually stop() once `source` exists
      // (see its own doc) — a cancel requested during initializing/decoding
      // would otherwise be silently dropped and only take effect once the
      // FULL file finished analyzing normally, defeating the point of
      // cancelling early. Bail out here before starting anything that would
      // need stopping.
      if (this.cancelRequested) {
        this.setPhase('cancelled');
        return null;
      }

      // Before anything reads the file: a video is reduced to its sound, and
      // everything that follows — the analysis, the slice playback on this
      // screen, what is stored — works on that. See audioOnly().
      await this.keepAudioOnly();
      if (this.cancelRequested) {
        this.setPhase('cancelled');
        return null;
      }
      // And a WebM with holes repaired, before anything reads it either.
      await this.keepRepaired();
      if (this.cancelRequested) {
        this.setPhase('cancelled');
        return null;
      }

      this.setPhase('decoding');
      this.source = await createFileSource(this.playbackFile);
      console.debug(`[import] decoded: ${this.source.duration!.toFixed(1)}s @ ${this.source.sampleRate}Hz`);
      if (this.source.duration! < IMPORT_MIN_S) {
        throw new Error(`too-short:${Math.round(this.source.duration!)}`);
      }

      if (this.cancelRequested) {
        this.setPhase('cancelled');
        return null;
      }

      await this.wakeLock.start();
      this.setPhase('analyzing');
      this.startAligner();
      await this.source.start(this.recognition); // resolves when fully emitted or stopped
      // Not asked to stop: a worker that died would never answer.
      if (this.recognitionFailure !== null) throw new Error(this.recognitionFailure);

      const { events, tFinal } = await this.recognition.stop();
      this.analyzedDurationS = tFinal;

      if (this.cancelRequested) {
        this.applyEvents(events, true);
        this.setPhase('cancelled');
        return null;
      }

      this.applyEvents(events, true);
      // The last detections, finalized only now: a second or two each.
      // Waited for to the last (2026-12-11, the user): the modal shows how it
      // goes. Nothing to skip since 2026-12-13 (the user: the bounds are put
      // on their passes fast enough now).
      this.finishingFrom = this.aligner?.endedSoFar() ?? 0;
      this.finishing = true;
      const steps = this.steps = new FinishingSteps(['last', 'save'], () => this.reportFinishing());
      steps.begin('last');
      await this.aligner?.drain();
      steps.begin('save');
      const saved = await this.save();
      steps.end();
      return saved;
    } catch (err) {
      this.setPhase('error');
      // The network in its words (2026-12-06); anything else as before.
      this.cb.onError?.(describeFailure(err, words => words));
      throw err;
    } finally {
      this.wakeLock.stop();
      this.recognition?.dispose();
      this.recognition = null;
      // A partial keep after a cancellation saves what is there: no more.
      this.alignerOff = true;
      this.aligner?.dispose();
      if (this.finishing) { this.finishing = false; this.cb.onFinishing?.(null); }
    }
  }

  /** In the end of the analysis (start's), so the screen hears of it. */
  private finishing = false;
  /** The aligner's count of jobs done when the end began: its tunes are
   *  counted from there (finishingModal's "tune i of n"). */
  private finishingFrom = 0;
  /** The steps of the end (finishingSteps.ts). */
  private steps: FinishingSteps | null = null;

  private reportFinishing(): void {
    if (!this.finishing || !this.steps) return;
    const at = this.aligner?.standing(this.finishingFrom) ?? null;
    this.cb.onFinishing?.({
      steps: this.steps.view(),
      aligning: at && {
        index: at.index,
        total: at.total,
        ratio: at.ratio,
      },
    });
  }

  /** The bounds put on the tunes' passes as the analysis
   *  goes (boundSuggest.ts). Off the recognition's worker — in a worker of
   *  its own — and on the file being analysed. Loaded only then: it brings
   *  the score's drawing with it. */
  private aligner: BoundAligner | null = null;
  private alignerOff = false;
  /** The aligner was asked for: bounds not yet put on the passes are marked. */
  private refining = false;

  /** Which bounds of a detection are yet to be put on the passes — the ~ of
   *  the feed. Null when the analysis does not refine its bounds. */
  unrefinedBounds(id: string): { start: boolean; end: boolean } | null {
    return this.refining ? this.tracker.unrefined(id) : null;
  }

  private startAligner(): void {
    this.refining = true;
    void import('./boundSuggestClient').then(({ BoundAligner }) => {
      if (this.alignerOff) return;
      this.aligner = new BoundAligner(
        async () => this.playbackFile,
        () => Math.max(this.analyzedDurationS, this.source?.duration ?? 0),
        () => this.pauses,
        (key, suggestion) => {
          this.tracker.setSuggestion(key, suggestion);
          this.afterChange([], false);
        },
        () => this.reportFinishing(),
        // each tune's tempo, measured on the novelty heard so far: the
        // alignment's tempo search starts from it (boundSuggestClient.ts)
        span => insideTempo(span, this.novelty)?.rate ?? null,
      );
      this.aligner.offer(this.tracker.toAlign());
    }).catch(() => { /* not loaded: the bounds stay the recogniser's */ });
  }

  /** Set when the cancellation came from DELETE rather than from "Cancel"
   *  beside the progress bar. Two buttons, two meanings: cancelling stops the
   *  work and leaves what was recognised worth offering, deleting means the
   *  analysis goes — partial or not (2026-09-12). Only the caller that handles
   *  the outcome can tell them apart, so which one it was is recorded here
   *  rather than guessed there. */
  discardOnCancel = false;

  /** Stop the analysis; start() then resolves null (nothing saved). Safe to
   *  call at any phase — during initializing/decoding there's no `source`
   *  yet to stop(), so the two cancelRequested checks in start() (right
   *  after each of those phases) are what actually makes cancelling early
   *  take effect immediately instead of only once the file finishes
   *  analyzing on its own.
   *
   *  `discard` says this was the delete button: see discardOnCancel. */
  cancel(opts: { discard?: boolean } = {}): void {
    this.discardOnCancel = opts.discard === true;
    this.cancelRequested = true;
    this.source?.stop();
  }

  /** After a cancellation: save the partially analysed session anyway. Null as
   *  for start(): the analysis it re-ran is gone. */
  async keepPartial(): Promise<Analysis | null> {
    this.setPhase('saving');
    return this.save();
  }

  private onWindow(result: WindowResult): void {
    this.windows.push(result);
    const totalS = this.source?.duration ?? 0;
    const analyzedS = result.tWindowEnd;
    const now = Date.now();

    this.rateSamples = pruneRateSamples([...this.rateSamples, { t: now, analyzedS }], now);
    const etaS = estimateEtaS(this.rateSamples, totalS, analyzedS, now);
    this.cb.onProgress?.({ analyzedS, totalS, etaS });
  }

  /** `final` for the decoder's last events. Ratings follow their detections
   *  as LiveSession's do — see ratingFollow.ts. */
  private applyEvents(events: DetectionEvent[], final = false): void {
    if (final) this.tracker.finish(events); else this.tracker.apply(events);
    this.afterChange(events, final);
  }

  /** The list moved — the decoder's events, or a detection's bounds put on
   *  its passes: ratings follow, the screen hears of it, and what is newly
   *  finalized goes to the aligner. */
  private afterChange(events: DetectionEvent[], final: boolean): void {
    const settled = this.tracker.takeSettled();
    const dominated = final ? this.tracker.dominated() : [];
    // A re-analysis moves no rating while it runs: stopped or failed, the
    // analysis stays as it was, and so must the ratings filed under it. Its
    // ratings follow once it is saved (save()).
    if (this.previous === null && this.dateOverride !== null && (settled.length > 0 || dominated.length > 0)) {
      const ref = { id: this.sessionId, date: this.dateOverride, pauses: this.pauses, pauseDurations: this.pauseDurations };
      void import('./ratingFollow').then(async m => {
        await m.repinSettledRatings(ref, settled);
        await m.settleDominatedRatings(ref, dominated);
      }).catch(() => { /* best-effort */ });
    }
    this.cb.onDetections?.(events, this.getDetections());
    this.aligner?.offer(this.tracker.toAlign());
  }

  /** Toggle the "I liked this tune" marker — no bearing on recognition. */
  toggleLike(annotationId: string): void {
    this.tracker.toggleLike(annotationId);
  }

  /** See LiveSession's identical method. */
  setNotes(annotationId: string, notes: string): void {
    this.tracker.setNotes(annotationId, notes);
  }

  /** The sets heard so far, with the identity a heart or a review hangs on —
   *  asked for by the feed, and only with set detection on. Handed to
   *  the analysis when it is saved (see DetectionTracker.finalSets). */
  getTunesets(): TunesetRecord[] {
    return this.tracker.setTable(() => crypto.randomUUID(), knownPauses(this));
  }

  /** Toggle "I liked this set". */
  toggleSetLike(tunesetId: string): void {
    this.tracker.toggleSetLike(tunesetId);
  }

  /** See LiveSession's identical method. */
  setSetNotes(tunesetId: string, notes: string): void {
    this.tracker.setSetNotes(tunesetId, notes);
  }

  /** See LiveSession's identical method. */
  setOpensSet(annotationId: string, opens: boolean | undefined): void {
    this.tracker.setOpensSet(annotationId, opens);
  }

  /** Records the user's verdict on this detection's identity — see
   *  LiveSession's identical method for the full doc. */
  selectAlternate(annotationId: string, pick: DetectionAlternate | null): void {
    this.tracker.confirm(annotationId, pick);
  }

  /** Adds a tune named by hand to this detection's variants, choosing nothing
   *  — see model.ts's withManualAlternate. */
  addManualAlternate(annotationId: string, tune: DetectionAlternate): void {
    this.tracker.addManualAlternate(annotationId, tune);
  }

  /** Removes a hand-named variant — see model.ts's manualAlternateRemovalFields. */
  removeManualAlternate(annotationId: string, tuneId: string): void {
    this.tracker.removeManualAlternate(annotationId, tuneId);
  }

  /** Filename without extension — the default name shown/persisted until renamed. */
  defaultName(): string {
    return this.file.name.replace(/\.[^.]+$/, '');
  }

  /** The audio of an imported VIDEO, to store in place of the whole film.
   *
   *  Null whenever the file stays as it is — audio already, a container this
   *  cannot rewrite, or a copy that would not be exact (extractAudioOnly says
   *  which). A failure here is never the import's failure: it is logged, and
   *  the whole file is used exactly as it was before 2026-09-18.
   *
   *  It runs in its own phase because it is the one step whose cost follows
   *  the size of the FILE rather than the length of the music: a minute of 4K
   *  is hundreds of megabytes to read through for a few of sound. */
  /** Replaces the file everything downstream works on by its sound alone,
   *  when there is a picture to leave behind.
   *
   *  Done BEFORE the analysis rather than at save time (2026-09-18, second
   *  pass): the analysis then reads a few megabytes instead of seeking through
   *  a whole film, and — the reason the user asked — the slices become
   *  listenable while it runs, since neither QuickTime nor AVI can be played
   *  by the browser while an m4a or a WAV can.
   *
   *  The peak memory is the same either way: nothing here ever holds the video
   *  (the packets are streamed), and what is held is the extracted audio, a
   *  few MB, whichever end of the import it is made at. */
  private async keepAudioOnly(): Promise<void> {
    const stripped = await this.audioOnly();
    if (stripped) {
      // Keeps the original's base name, so the analysis is still called after
      // the file the user picked — defaultName() reads this one.
      const base = this.file.name.replace(/\.[^.]+$/, '');
      this.audioFile = new File([stripped.blob], `${base}.${stripped.extension}`, { type: stripped.blob.type });
    }
    // Announced even when nothing was replaced: this is the moment the screen
    // learns what it will be able to play, and "the file as it is" is an
    // answer to that question too.
    this.cb.onPlaybackFile?.(this.playbackFile);
  }

  /** A WebM whose packets' timestamps have holes — a live recording of a
   *  device that could not keep up, made before the stop repaired them
   *  (2026-12-10), or one from elsewhere — repaired before anything reads it
   *  (2026-12-13, the user: « on garantit toujours avoir un audio sain »): the
   *  analysis, the bounds, the playback and what is stored, all on the
   *  repaired file. A re-analysis too, which replaces the recording kept with
   *  it. Any other file is told apart from its header at once; a WebM without
   *  holes costs a read of its packets' headers (~1 s for 4 hours on a
   *  desktop); a repair not sure of itself leaves the file as it is. */
  private repaired = false;

  private async keepRepaired(): Promise<void> {
    const file = this.playbackFile;
    // By its first bytes (EBML), never its name or type: a re-analysis hands
    // over a File named after the analysis, typed as Drive answered — maybe
    // application/octet-stream. Anything else than a WebM in Opus is left to
    // openOpusWebm, which reads the header only.
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) return;
    this.setPhase('checking');
    // A cancel stops the reading at its next pause (a thrown error, below).
    const stopIfCancelled = () => { if (this.cancelRequested) throw new Error('cancelled'); };
    try {
      const { detectGaps, repairGaps } = await import('./audio/webmGapRepair');
      const gaps = await detectGaps(file, stopIfCancelled);
      if (!gaps?.hasGaps || this.cancelRequested) return;
      this.setPhase('repairing');
      const span = Math.max(1, gaps.spanS);
      const repaired = await repairGaps(file, {
        // A live recording re-analysed is held to its own length, as at its
        // stop (webmGapRepair.ts maxEndS): timestamps that ran on through a
        // pause are not a hole to fill. A file imported has no such length:
        // the one it was analysed at read its holes end to end.
        ...(this.liveDurationS !== null ? { maxEndS: this.liveDurationS + 1 } : {}),
        reached: (s, pass) => { stopIfCancelled(); this.cb.onRepairProgress?.(Math.min(1, (pass + s / span) / 2)); },
      });
      console.debug(`[import] holes: ${gaps.missingS.toFixed(3)} s missing${repaired ? `, repaired (${repaired.report.lostFrames} lost frames)` : ', not repaired'}`);
      if (!repaired) return;
      this.repaired = true;
      // the repair's type, a WebM's always: what is stored and sent goes by it
      this.audioFile = new File([repaired.blob], file.name, { type: repaired.blob.type });
      this.cb.onPlaybackFile?.(this.playbackFile);
    } catch (e) {
      // anything the reading of the file could not do, or a cancel: the file
      // goes on as it is (start() then sees the cancel)
      if (!this.cancelRequested) console.debug('[import] the holes could not be looked for or repaired, file kept as it is', e);
    }
  }

  private async audioOnly(): Promise<{ blob: Blob; extension: string } | null> {
    let announced = false;
    const announce = () => {
      // Only once it is known there IS something to try — the phase must not
      // flash by on the ordinary audio import, which answers immediately.
      if (!announced) { announced = true; this.setPhase('extracting'); }
    };
    /** Each attempt swallows its own failure: the copier THROWS on a container
     *  it cannot read (an AVI: UnsupportedInputFormatError), and that is not an
     *  error, it is the answer "not this way" — which the next attempt is there
     *  to take up. */
    const attempt = async (what: string, run: () => Promise<{ blob: Blob; extension: string } | null>) => {
      try {
        return await run();
      } catch (e) {
        console.debug(`[import] ${what} did not apply to this file`, e);
        return null;
      }
    };

    let stripped = await attempt('copying the audio out', async () => {
      const { extractAudioOnly } = await import('./audio/clipExtract');
      return extractAudioOnly(this.file, (ratio) => {
        announce();
        this.cb.onExtractProgress?.(ratio);
      });
    });

    // A container the copier cannot rewrite — an AVI, above all. Its audio may
    // still be raw PCM, and then it needs no muxer at all. Videos only: an
    // audio file is never rewritten, it is already what it should be.
    if (!stripped && this.file.type.startsWith('video/')) {
      announce();
      stripped = await attempt('writing the audio out as a WAV', async () => {
        const { extractPcmWav } = await import('./audio/streamingFileSource');
        return extractPcmWav(this.file);
      });
    }

    if (stripped) {
      console.debug(`[import] audio kept, picture dropped: ${(this.file.size / 1048576).toFixed(1)} MB → ${(stripped.blob.size / 1048576).toFixed(1)} MB`);
    } else if (this.file.type.startsWith('video/')) {
      console.warn('[import] the audio could not be separated from the picture — keeping the file whole', this.file.type);
    }
    return stripped;
  }

  /** Nothing saved: an edit never brings a deleted analysis back
   *  (mutateAnalysis), and neither does a re-analysis of it. */
  private deletedMeanwhile(): null {
    this.gone = true;
    this.discardOnCancel = true; // nothing to offer to keep
    this.setPhase('cancelled');
    return null;
  }

  private async save(): Promise<Analysis | null> {
    this.setPhase('saving');
    // Before the recording, which would otherwise be stored again for nothing.
    if (this.previous && !await loadSessionMeta(this.sessionId)) return this.deletedMeanwhile();
    // A video's picture is dropped before anything is stored — see
    // extractAudioOnly for what is and is not allowed to happen to the file.
    // Everything else is stored untouched: no webm duration bug, native
    // seeking, and the exact bytes that were analysed.
    //
    // A re-analysis that had to repair the recording replaces it everywhere
    // (2026-12-13, the user: « si l'audio a dû être réparé, il faut sauvegarder
    // l'audio et l'écraser »): kept here, even when it was only brought down
    // from Drive for the occasion, and its copy on Drive replaced — the
    // analysis now times the repaired one, which another device must play. A
    // new import keeps to "Keep the recordings", repaired or not.
    // Here first, then Drive's copy replaced — the new file up before the old
    // one goes: whatever fails, the recording is still somewhere, the repaired
    // one here and the old one on Drive until the new one is there.
    // Not on Drive yet: saved as any other, the user's standing choice deciding.
    if (this.repaired && this.sourceOverride !== null) {
      const onDrive = await isSessionAudioSynced(this.sessionId);
      await saveSessionAudio(this.sessionId, this.playbackFile, onDrive ? false : undefined);
      if (onDrive) await replaceSessionAudioCopy(this.sessionId).catch(() => { /* retried by the automatic copy */ });
    } else if (this.keepAudio) {
      await saveSessionAudio(this.sessionId, this.playbackFile);
    }
    // The recording written, which takes a while: only now is the analysis
    // read, the last thing before it is replaced.
    if (this.previous) {
      const now = await loadSessionMeta(this.sessionId);
      if (now) this.carryLatest(this.previous, now);
    }
    // this.getDetections() is now trustworthy as the FINAL result, not just
    // a live snapshot: viterbiSegmenter.ts only marks a segment `finalized`
    // once ViterbiResult.convergedThroughIndex (an exact, provable property
    // of the Viterbi decode — see its doc) shows no future window could ever
    // revise it, rather than the old finalizationLagSeconds time guess. A
    // finished import therefore already matches what a from-scratch
    // recomputeDetections() replay (still used by recovery.ts for crash
    // recovery, where the live detection map is gone) would produce — no
    // need to pay for that extra replay here too (2026-08-21).
    const session: Analysis = {
      id: this.sessionId,
      name: this.name || this.defaultName(),
      // No trustworthy t=0 for a file (mtime survives transfers erratically):
      // whatever the date field holds — the modification-time guess, or what
      // the user made of it.
      date: this.dateOverride,
      // Prefer the worker's own sample-accurate clock over source.duration
      // when the latter was only a pre-decode estimate that undershot it
      // (see analyzedDurationS) — never persist a session shorter than what
      // was actually analyzed.
      duration: Math.max(this.source!.duration!, this.analyzedDurationS),
      // Of what is STORED, which is not the file that was picked when it was a
      // video: the player reads this to decide how to open the recording.
      mimeType: this.playbackFile.type || 'application/octet-stream',
      source: this.sourceOverride ?? 'import',
      annotations: withTempo(this.getDetections(), this.novelty),
      ...withSets(this.tracker.finalSets(() => crypto.randomUUID(), knownPauses(this))),
      ...(this.previous ? carriedByReanalysis(this.previous) : {}),
      ...(this.pauses.length ? { pauses: [...this.pauses] } : {}),
      ...(this.pauseDurations.length ? { pauseDurations: [...this.pauseDurations] } : {}),
    };
    if (!this.previous) await saveSessionMeta(session);
    else if (!await saveReanalysis(session)) {
      // Deleted while its recording was being written: that copy goes too.
      await forgetSessionAudio(session.id).catch(() => { /* nothing names it any more: the local sweep takes it */ });
      return this.deletedMeanwhile();
    }
    // A re-analysis, saved: its ratings follow their detections now (held back
    // while it ran — afterChange), then the clips (clips.tsx's rekeyClips).
    // Best-effort, the analysis is saved.
    if (this.previous) {
      const previous = this.previous;
      const targets = this.tracker.carriedTargets();
      if (this.dateOverride !== null) {
        const ref = { id: this.sessionId, date: this.dateOverride, pauses: this.pauses, pauseDurations: this.pauseDurations };
        const settled = this.getDetections().filter(d => d.finalized && d.end !== null);
        const dominated = this.tracker.dominated();
        await import('./ratingFollow').then(async m => {
          await m.repinSettledRatings(ref, settled);
          await m.settleDominatedRatings(ref, dominated);
        }).catch(() => { /* best-effort */ });
      }
      await import('./ui/clips').then(m => m.rekeyClips(previous, session, targets)).catch(() => { /* best-effort */ });
    }
    this.setPhase('done');
    return session;
  }
}
