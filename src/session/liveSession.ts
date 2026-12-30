import { signal } from '@preact/signals';
import { WakeLockManager } from '../services/wakeLock';
import { capturing } from '../services/audioSession';
import { startLiveForeground, refreshLiveForeground, stopLiveForeground } from '../native/liveForeground';
import { createLiveSource, type LiveStreamSource, type LiveSourceKind } from './audio/sources';
import { SessionFileRecorder } from './audio/recorder';
import { keepRecordings } from './keepRecordings';
import { RecognitionClient } from './recognitionClient';
import { describeFailure } from '../services/networkRequest';
import { t } from '../services/i18nService';
import {
  saveSessionMeta, saveFinishedMeta, deleteDraft, saveSessionAudio, appendSessionWindow, deleteSessionWindows, deleteSession, collectChunks, clearChunks,
} from './db';
import { isReportedSaveError } from '../services/saveHealth';
import { holdAnalysisLock } from './recovery';
import type { Analysis, Detection, WindowResult, DetectionEvent, DetectionAlternate, TunesetRecord } from './model';
import { withSets } from './tunesets';
import { knownPauses } from './pauses';
import { DetectionTracker } from './detectionState';
import { generatedSessionName } from './sessionNaming';
import type { IndexProgress } from './recognition/indexStore';
import type { LiveLook } from './recognition/screenDetections';
import { ANALYSIS_SAMPLE_RATE, DEBUG_LIVE_AUDIO } from './sessionConfig';
import { FOLLOW_HOP } from '../../transcriptor/src/unified/recipe.ts';
import { recordSoundLevel, type LevelSource } from './micLevel';
import type { BoundAligner } from './boundSuggestClient';
import { FinishingSteps, type FinishingState } from './finishingSteps';
import type { SessionClock } from './reviewLink';
import { NoveltyStore, type TempoReading } from './liveTempo';
import { withTempo, DetectionTempoCache, insideTempo } from './tempoSummary';
import { ResumeRefused } from './audio/resumeAudio';
import { withoutLead } from './resume';

// ── Live session orchestrator ─────────────────────────────────────────────────
// One MediaStream, two parallel consumers:
//   MediaRecorder → IndexedDB chunks → session file
//   LiveStreamSource (worklet → MessagePort) → recognition worker → annotations
// Time source of truth is the worker's sample counter; recorder and worklet
// start in the same frame (residual offset < 300 ms, accepted).
//
// Where the stream comes from — the microphone or a captured browser tab — is
// decided once, at construction, and never appears again below: both are the
// same LiveStreamSource, and everything downstream of it is identical.

/** How long stop() waits for another device's edits before saving anyway. */
const REFRESH_BEFORE_SAVE_MAX_MS = 15_000;

export type LiveSessionPhase = 'idle' | 'initializing' | 'recording' | 'paused' | 'stopping' | 'done' | 'error';

export interface LiveSessionCallbacks {
  onPhase?: (phase: LiveSessionPhase) => void;
  onIndexProgress?: (steps: IndexProgress[]) => void;
  /** RecognitionClient's, passed on — also kept in `cardsUnreachable`. */
  onCardsUnreachable?: (count: number) => void;
  onWindow?: (result: WindowResult, abc: string | null) => void;
  onDetections?: (events: DetectionEvent[], all: Detection[]) => void;
  /** Stopping, past the recorder: the tunes still being put on their
   *  passes, then the saving — null once over (finishingModal). */
  onFinishing?: (state: FinishingState | null) => void;
  onError?: (message: string) => void;
  /** #17: forwarded straight from RecognitionClient — see its onLiveGap doc. */
  onLiveGap?: (seconds: number) => void;
  /** The audio source died on its own while recording — the user pressed the
   *  browser's own "Stop sharing" button, closed the captured tab, or unplugged
   *  the microphone. There is nothing left to record, so the UI should stop the
   *  session and KEEP what was captured up to here: everything already
   *  recognised is real, and the recorded audio is intact in IndexedDB. */
  onSourceEnded?: () => void;
  /** The microphone was taken by another app and is being taken back (true),
   *  or is back (false). The recording does not stop meanwhile: it records
   *  silence (LiveStreamSource.recoverLostTrack). */
  onMicLost?: (lost: boolean) => void;
  /** Stop asked from outside the screen — the Android notification's button.
   *  Handed to the UI so it takes the very path of the screen's own Stop:
   *  saving is only half of stopping, the screen then opens the summary. */
  onStopRequested?: () => void;
  /** The recording was paused because the system cut the sound (true), or
   *  that pause is over (false) — see LiveSession.autoPaused. */
  onAutoPause?: (on: boolean) => void;
}

/** A failed start in words: the microphone's own refusals (Safari says
 *  SecurityError where the others say NotAllowedError), the network's, and
 *  anything else as the browser gives it. */
function startFailureMessage(err: unknown): string {
  if (err instanceof ResumeRefused) {
    return t(err.why === 'format' ? 'sessions.resumeAnalysis.format' : err.why === 'short' ? 'sessions.resumeAnalysis.short' : 'sessions.resumeAnalysis.gone');
  }
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return t('fileViewer.record.error.denied');
  if (name === 'NotFoundError') return t('sessions.micMissing');
  // Held by another app (common on Windows and Android), or not usable here:
  // the browser's English (« Could not start audio source ») never shown.
  if (name === 'NotReadableError') return t('sessions.micBusy');
  if (name === 'NotSupportedError' || name === 'OverconstrainedError') return t('sessions.micUnavailable');
  return describeFailure(err, message => t('sessions.startFailed', { message }));
}

/** How long after the microphone came back from another app the hole it left
 *  may still be measured (onLiveGap). */
const MIC_BACK_GAP_MS = 5000;

/** What a live card is told of the tune trackers (LiveSession.lookFor). */
export interface LiveCardLook {
  /** The card is the provisional name, not confirmed by the user. */
  provisional: boolean;
  /** The tunes the trackers follow, best evidence first. */
  followed: LiveLook['followed'];
}

export class LiveSession {
  protected cb: LiveSessionCallbacks;
  private phase: LiveSessionPhase = 'idle';

  protected source: LiveStreamSource;
  private recognition: RecognitionClient | null = null;
  private recorder: SessionFileRecorder | null = null;
  private wakeLock = new WakeLockManager();
  /** Lets go of this recording's analysis lock — see start(). A no-op until
   *  the lock is granted, and safe to call more than once. */
  private releaseLock: () => void = () => {};
  private readonly tracker = new DetectionTracker();
  private pauseStartedAt = 0;
  /** A pause pushed and not yet resumed — from the moment it is pushed, the
   *  phase only following once the source is suspended: a stop meanwhile
   *  still owes it its length. */
  private pauseOpen = false;
  private pausedAccumMs = 0;
  /** Where the recording was paused, in its own seconds (Analysis.pauses), and
   *  how long each pause lasted, wall clock (Analysis.pauseDurations). */
  readonly pauses: number[] = [];
  readonly pauseDurations: (number | null)[] = [];
  /** Raw per-window results with a wall-clock cross-reference — doubles as
   *  (a) a diagnostic dump for comparing the worker's sample-counted clock
   *  (tWindowStart/End) against real elapsed time during a LIVE recording,
   *  the way importSession already does for file analysis (its `windows`
   *  field, no wall clock needed there since import runs faster than real
   *  time), and (b) the crash-recovery source of truth (2026-08-15) — see
   *  persistDraft() and recovery.ts. `wallMs` is `Date.now()` minus
   *  `startedAt` MINUS accumulated paused time, so a pause/resume cycle
   *  doesn't masquerade as clock drift.
   *
   *  Since 2026-12-09 every window read is shown and kept alike (one reading,
   *  one segmenter: unifiedRecognition.ts) — the windows an import of the
   *  recording would query, so that a recovery replays what a clean stop
   *  would have saved. `wallMs` is the moment the window was read. */
  readonly windows: (WindowResult & { wallMs: number })[] = [];
  /** When each window was read, by index — the kept window's `wallMs`. */
  private readonly heardAtMs: number[] = [];
  /** Cards this recognition went without, their ABC on Drive out of reach
   *  (2026-12-06). Kept here for a screen reopened after it was said: the
   *  callback fires once, when the cards are read. */
  cardsUnreachable = 0;
  /** Why start() failed, in words, once it has: for a screen that registers
   *  its callbacks after the failure (a microphone refused at once). */
  lastError: string | null = null;

  readonly sessionId = crypto.randomUUID();
  startedAt = 0;
  /** What the recognition hears before the microphone, and the instant that
   *  sound was left at: a resumed analysis's (resumedSession.ts). The
   *  recording then counts its seconds from the start of it, as one paused at
   *  its end would — but its file, its chunks, only have what follows. */
  protected lead: { pcm: Float32Array; s: number; leftAtMs: number } | null = null;
  /** What dates this recording's seconds (reviewLink.ts): its start and the
   *  pauses so far. Undefined until it has started. */
  get clock(): SessionClock | undefined {
    return this.startedAt ? { startMs: this.startedAt, pauses: this.pauses, pauseDurations: this.pauseDurations } : undefined;
  }
  /** Editable during recording (renderLive title input) — same field `stop()` persists under. */
  name = '';
  /** The settings' name template, read when the recording starts with the
   *  folder it starts in already written into it (see startLiveSession), or
   *  null for the usual name — sessionNaming.ts. */
  nameTemplate: string | null = null;
  /** "Keep the recordings" as it was when this one began (keepRecordings.ts):
   *  off, the chunks are still written while it runs, then dropped at the stop
   *  — and no Drive backup is sent of it. Read once, so a recording is kept or
   *  not as a whole, whatever the switch does meanwhile. */
  readonly keepAudio: boolean;

  /** Every tempo reading since the start, about one a second — always
   *  followed, shown or not (the "BPM" switch, analysisView.ts). In memory
   *  only: what is saved is each detection's tempo, taken from these at the
   *  stop (Detection.quaverRate). A few hundred kilobytes for three hours. */
  readonly tempo: TempoReading[] = [];
  /** The tempo's novelty since the start, frame by frame: each detection's
   *  own tempo is read in it (tempoSummary.ts's insideTempo). A frame per
   *  1024 samples at 48 kHz, the decoder's, whatever the source's rate; its
   *  settled notes (unifiedRecognition.ts), a few seconds behind the sound,
   *  and the same curve an import of the recording reads. */
  novelty = new NoveltyStore(ANALYSIS_SAMPLE_RATE / FOLLOW_HOP);
  /** Each detection's tempo, worked out once per bounds (DetectionTempoCache). */
  readonly tempoCache = new DetectionTempoCache();
  private readonly tempoListeners = new Set<() => void>();

  /** What the tune trackers' look last said (screenDetections.ts's LiveLook),
   *  about once a second while recording, null otherwise. In memory only, and
   *  apart from the detections: the draft stores the list shown, and nothing
   *  of this may reach it. A signal, read by the open cards alone (lookFor). */
  readonly look = signal<LiveLook | null>(null);

  /** What the trackers say now of a detection shown, for its card: the
   *  tunes they follow, and whether it is the provisional name — the tune
   *  they named before the recognition did, which the card says is being
   *  confirmed. Its id may be shown under another (detectionState.ts), so it
   *  is compared through the tracker. Null on a closed detection, or with no
   *  look. Reads the signal: the card that asks is drawn again at each look. */
  lookFor(ann: Detection): LiveCardLook | null {
    const look = this.look.value;
    if (!look || ann.end !== null) return null;
    const provisional = !ann.userConfirmed && look.provisional !== null && this.tracker.rawIdOf(ann.id) === look.provisional;
    return { provisional, followed: look.followed };
  }

  /** Called on every new tempo reading, and on every change of phase — no
   *  reading comes during a pause, and the bar greys then; returns the way to
   *  stop. The bar and its chart both listen, so not one of the screen's
   *  callbacks. */
  listenTempo(fn: () => void): () => void {
    this.tempoListeners.add(fn);
    return () => { this.tempoListeners.delete(fn); };
  }

  /** `sourceKind` is fixed for the life of the session: switching source
   *  mid-recording would break the worker's single sample clock, which is the
   *  session's only notion of time. */
  constructor(callbacks: LiveSessionCallbacks = {}, readonly sourceKind: LiveSourceKind = 'mic', keepAudio = keepRecordings.peek()) {
    this.cb = callbacks;
    this.keepAudio = keepAudio;
    this.source = createLiveSource(sourceKind);
  }

  /** Rebind UI callbacks (the modal can close and reopen while recording). */
  setCallbacks(callbacks: LiveSessionCallbacks): void {
    this.cb = callbacks;
  }

  private setPhase(phase: LiveSessionPhase): void {
    this.phase = phase;
    // Paused, the last look stays (nothing moves); stopped, the cards are
    // being finalized and nothing is heard any more.
    if (phase !== 'recording' && phase !== 'paused') this.look.value = null;
    this.cb.onPhase?.(phase);
    for (const fn of this.tempoListeners) fn();
  }

  getPhase(): LiveSessionPhase { return this.phase; }

  // ── What the screen shows ──
  // This recording's own, here. A resumed one's screen shows the analysis it
  // goes on from with it, as one list on one clock (resumedSession.ts): what
  // is asked for the screen goes through these, what is saved and measured
  // through the `own` ones.

  getDetections(): Detection[] {
    return this.ownDetections();
  }

  /** This recording's detections, in its own seconds. */
  ownDetections(): Detection[] {
    return this.tracker.list();
  }

  /** The detection of this recording behind one shown, if any. */
  ownOf(shown: Detection): Detection | undefined {
    return shown;
  }

  /** The analysis on screen. */
  get analysisId(): string { return this.sessionId; }

  /** The analysis a shown detection's, or set's, rating is filed under. */
  ratedIn(_id: string): string { return this.sessionId; }

  /** When it began. */
  get beganAt(): number { return this.startedAt || Date.now(); }

  /** Its pauses, where the list has them. */
  shownPauses(): Pick<Analysis, 'pauses' | 'pauseDurations'> { return this; }

  rename(name: string): void { this.name = name; }

  /** The MediaRecorder mime type once recording has actually started, '' before
   *  then — the type of the parts liveBackup.ts sends to Drive mid-recording. */
  get mimeType(): string {
    return this.recorder?.mimeType ?? '';
  }

  /** Signal level 0–1 for the VU meter (poll from UI). */
  getLevel(): number {
    return this.source.getLevel();
  }

  /** Elapsed recording time, excluding time spent paused. */
  getElapsedMs(): number {
    return this.ownElapsedMs();
  }

  ownElapsedMs(): number {
    if (!this.startedAt) return 0;
    const pausedSoFar = this.phase === 'paused'
      ? this.pausedAccumMs + (Date.now() - this.pauseStartedAt)
      : this.pausedAccumMs;
    return Date.now() - this.startedAt - pausedSoFar;
  }

  /** The name a crash recovery should save this recording under — on this
   *  device from the draft, elsewhere from the Drive backup (liveBackup.ts).
   *  Neither recovery reads the settings, so a template's name is written in
   *  here; it cannot change during the recording (the template is read at the
   *  start, the date is the start's). Without a template it stays what it
   *  always was, the typed name or nothing — and nothing is filled with the
   *  usual name when the recovered analysis is read (db.ts's migrateSession). */
  draftName(): string {
    if (this.name || !this.nameTemplate || !this.startedAt) return this.name;
    const source: Analysis['source'] = this.sourceKind === 'device' ? 'device' : 'live';
    return generatedSessionName(source, new Date(this.startedAt).toISOString(), this.nameTemplate);
  }

  /** Writes the in-progress session so a crash/refresh can be recovered
   *  later. `annotations` here is only ever a best-effort live snapshot —
   *  recovery.ts does NOT trust it; it replays the separately-persisted raw
   *  `windows` (see the onWindow handler below) through a fresh detector
   *  instead. Reason (2026-08-15): a snapshot taken at an arbitrary instant
   *  can catch a short-lived, not-yet-confirmed guess (see
   *  minSegmentWindows/'retract' in viterbiSegmenter.ts) that a crash would
   *  otherwise resurrect as if it were a real, finalized detection. */
  private persistDraft(): void {
    void saveSessionMeta(this.draft()).catch(() => { /* best-effort — stop() still writes the final copy */ });
  }

  /** The recording as an analysis, in progress. */
  protected draft(): Analysis {
    return {
      id: this.sessionId,
      name: this.draftName(),
      date: new Date(this.startedAt).toISOString(),
      duration: this.ownElapsedMs() / 1000,
      mimeType: this.recorder?.mimeType ?? '',
      source: this.sourceKind === 'device' ? 'device' : 'live',
      status: 'recording',
      annotations: this.ownDetections(),
      ...this.userWord(),
      ...(this.keepAudio ? {} : { discardAudio: true as const }),
    };
  }

  /** What a recovery cannot find again in the chunks and the windows — kept
   *  with the draft, and with the Drive backup (liveBackup.ts). */
  userWord(): Pick<Analysis, 'confirmations' | 'pauses' | 'pauseDurations' | 'resumes'> {
    return {
      // Unlike the detections' snapshot, these ARE trusted by a recovery: they
      // are the user's word, applied again to the replayed detections.
      confirmations: this.tracker.snapshot(),
      ...(this.pauses.length ? { pauses: [...this.pauses] } : {}),
      ...(this.pauseDurations.length ? { pauseDurations: Array.from(this.pauseDurations, d => d ?? null) } : {}),
    };
  }

  /** stop() or cancel() was called: whatever start() still waits for is not
   *  to go on. */
  private ended = false;

  /** The source opened, before anything is loaded: what goes before the
   *  microphone (`lead`). */
  protected async prepare(): Promise<void> { /* nothing */ }

  /** The recording's first second, now — or, after a lead, the first after the
   *  pause that followed it. */
  private begin(): void {
    const now = Date.now(), { lead } = this;
    if (!lead) { this.startedAt = now; return; }
    const lengthS = Math.max(0, now - lead.leftAtMs) / 1000;
    this.startedAt = now - (lead.s + lengthS) * 1000;
    this.pausedAccumMs = lengthS * 1000;
    this.pauses.push(lead.s);
    this.pauseDurations.push(lengthS);
    this.recognition?.notifyLivePause({ at: lead.s, lengthS });
  }

  async start(): Promise<void> {
    const goOn = () => { if (this.ended) throw new DOMException('Stopped while starting', 'AbortError'); };
    try {
      this.setPhase('initializing');

      // FIRST, and with nothing awaited before it: tab capture needs transient
      // user activation, which an await between the click and the picker would
      // spend. setPhase above is synchronous, so the gesture is still live.
      this.source.onEnded = () => {
        // Only meaningful while there is something to interrupt: stop() and
        // cancel() clear the handler through source.stop() anyway, this guards
        // the window before recording actually begins.
        if (this.phase === 'recording' || this.phase === 'paused') this.cb.onSourceEnded?.();
      };
      // Lost to another app (a camera filming) and being taken back: the
      // recording goes on in silence meanwhile (sources.ts, recoverLostTrack).
      this.source.onMicLost = lost => {
        this._micLost = lost;
        if (!lost) this.micBackAtMs = Date.now();
        this.cb.onMicLost?.(lost);
      };
      this.source.onStall = stalled => {
        if (stalled && this.phase === 'recording') void this.pause(true);
        else if (!stalled && this.autoPaused && this.phase === 'paused') void this.resume();
      };
      await this.source.open();
      goOn();
      // Lent from here on: a Play-along opened meanwhile hears this live
      // rather than a second microphone (2026-12-27, the user; liveTap.ts).
      this.source.lend();
      await this.prepare();
      goOn();

      // Recognition worker: WASM + index (may trigger the big first download).
      // The novelty comes a frame per 1024 samples at 48 kHz, whatever the
      // source's rate: the decoder hears at 48 kHz.
      this.novelty = new NoveltyStore(ANALYSIS_SAMPLE_RATE / FOLLOW_HOP);
      const levelSource: LevelSource = this.sourceKind === 'device' ? 'device' : 'mic';
      this.recognition = new RecognitionClient(this.source.sampleRate, {
        onIndexProgress: p => this.cb.onIndexProgress?.(p),
        onCardsUnreachable: count => { this.cardsUnreachable = count; this.cb.onCardsUnreachable?.(count); },
        // A window read, for the screen.
        onWindow: (result, abc) => {
          // A window firing implies phase === 'recording' (analysis is fed by
          // the worklet, which pause() suspends) — no "currently paused" branch needed.
          // (a lead's may be read before the recording starts)
          this.heardAtMs.push(this.startedAt ? Date.now() - this.startedAt - this.pausedAccumMs : result.tWindowEnd * 1000);
          this.cb.onWindow?.(result, abc);
        },
        // The same window: what is kept.
        onKeptWindow: (result, index) => {
          const row = { ...result, wallMs: this.heardAtMs[index] ?? Date.now() - this.startedAt - this.pausedAccumMs };
          this.windows[index] = row;
          // Crash-recovery source of truth — kept in step with every kept
          // window, not just detection-changing ones, so a crash loses at most
          // the window not read yet (and the last seconds the stop would have
          // closed). Only the
          // new window is written: see appendSessionWindow's doc for what
          // rewriting the whole array cost.
          void appendSessionWindow(this.sessionId, index, row).catch(() => { /* best-effort */ });
        },
        onDetections: events => this.applyEvents(events),
        onLook: look => { if (this.phase === 'recording' || this.phase === 'paused') this.look.value = look; },
        onError: message => this.cb.onError?.(message),
        // Not a microphone taken by another app, which the screen has told.
        onLiveGap: seconds => {
          if (!this._micLost && Date.now() - this.micBackAtMs > MIC_BACK_GAP_MS) this.cb.onLiveGap?.(seconds);
        },
        onTempo: reading => {
          this.tempo.push(reading);
          for (const fn of this.tempoListeners) fn();
        },
        onNovelty: (values, at) => { this.novelty.write(at, values); },
        // The device's sound level, learned from its recordings (micLevel.ts).
        onLevel: take => recordSoundLevel(levelSource, this.sessionId, take),
      }, { tempo: true });
      await this.recognition.ready;
      goOn();

      // Held from before the first draft write until the recording is saved or
      // discarded. Without it, another tab opening the analyser saw this
      // draft as a crash orphan: it finalized it and cleared the chunks this
      // recorder was still appending to — and since 2026-09-17 it could offer
      // to delete it. Awaited because a request is not yet a grant — and HERE,
      // not next to the recorder: nothing may be awaited between the worklet
      // going live and the recorder starting.
      this.releaseLock = await holdAnalysisLock(this.sessionId);
      goOn();

      // Before the worklet is told of the worker, which so hears it first,
      // whatever it takes: the recording does not wait for it.
      if (this.lead) {
        const { pcm } = this.lead, second = Math.round(this.source.sampleRate);
        for (let i = 0; i < pcm.length; i += second) void this.recognition.feedPcmWithAck(pcm.slice(i, i + second));
        this.lead.pcm = new Float32Array();
      }

      // Hot path: worklet → worker via dedicated MessageChannel.
      await this.source.start(this.recognition);
      goOn();

      // Recorder starts in the same frame as the worklet is now live.
      // recordingStream: graph-routed, NOT the raw track (silent-recording bug).
      this.recorder = new SessionFileRecorder(this.source.recordingStream, this.sessionId, this.source.recordingChannels);
      this.recorder.start();
      this.begin();
      this.startAligner();
      this.persistDraft();

      await this.wakeLock.start();
      goOn();
      // Android app only: what lets the recording outlive the screen, and its
      // lock-screen notification.
      void startLiveForeground(
        () => ({ elapsedMs: this.getElapsedMs(), paused: this.phase === 'paused', detections: this.getDetections() }),
        { onPause: () => void this.pause(), onResume: () => void this.resume(), onStop: () => this.requestStop() },
      );
      // The automatic copy to Drive, from here until stop/cancel. It lives with
      // the session rather than with its screen: a recording keeps running while
      // the user is off looking at a card, and so must its backup.
      void import('./liveBackup').then(m => m.startAutoBackup(this));
      this.setPhase('recording');
      // Cut before it even started — a context that never ran, or the system
      // prompt for the microphone interrupting it: paused from the first
      // second rather than recording nothing.
      if (this.source.stalled) void this.pause(true);
    } catch (err) {
      this.cleanup();
      // The windows of a lead already read, which no draft names.
      if (this.lead && !this.startedAt) void deleteSessionWindows(this.sessionId).catch(() => { /* a few rows */ });
      this.releaseLock();
      // Dropped while it started, by the user: nothing failed.
      if (this.ended) return;
      // Kept for the screen: a microphone refused fails before the live screen
      // has registered its callbacks, so onError alone reached nobody and the
      // screen said no why (the tester, 2026-12-06).
      this.lastError = startFailureMessage(err);
      this.setPhase('error');
      this.cb.onError?.(this.lastError);
      throw err;
    }
  }

  /** `final` for the decoder's last events, at stop. */
  private applyEvents(events: DetectionEvent[], final = false): void {
    if (final) this.tracker.finish(events); else this.tracker.apply(events);
    this.afterChange(events);
  }

  /** The list moved — the decoder's events, or a detection's bounds put on
   *  its passes: the draft, the ratings and the screen follow, and what is
   *  newly finalized goes to the aligner. */
  private afterChange(events: DetectionEvent[]): void {
    this.persistDraft();
    this.followRatings();
    this.cb.onDetections?.(events, this.getDetections());
    void refreshLiveForeground();
    this.aligner?.offer(this.tracker.toAlign());
  }

  /** A rating given while its tune played gets its definitive instant once
   *  the decoder finalizes the detection — see ratingFollow.ts. */
  private followRatings(): void {
    const settled = this.tracker.takeSettled();
    if (settled.length === 0 || !this.startedAt) return;
    const session = { id: this.sessionId, date: new Date(this.startedAt).toISOString(), pauses: this.pauses, pauseDurations: this.pauseDurations };
    void import('./ratingFollow').then(m => m.repinSettledRatings(session, settled)).catch(() => { /* best-effort */ });
  }

  /** Something the user did to a detection: the list changed under the screen
   *  too, and the draft must carry it. */
  protected userChanged(): void {
    this.persistDraft();
    void refreshLiveForeground();
  }

  /** See LiveSessionCallbacks.onStopRequested. */
  private requestStop(): void {
    if (this.phase !== 'recording' && this.phase !== 'paused') return;
    if (this.cb.onStopRequested) this.cb.onStopRequested();
    else void this.stop();
  }

  /** Toggle the "I liked this tune" marker — no bearing on recognition. */
  toggleLike(annotationId: string): void {
    this.tracker.toggleLike(annotationId);
    this.userChanged();
  }

  /** The note on a detection, whole text — blank clears it. */
  setNotes(annotationId: string, notes: string): void {
    this.tracker.setNotes(annotationId, notes);
    this.userChanged();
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
    this.userChanged();
  }

  /** The set's note, whole text — blank clears it. */
  setSetNotes(tunesetId: string, notes: string): void {
    this.tracker.setSetNotes(tunesetId, notes);
    this.userChanged();
  }

  /** A cut (`true`) or a link (`false`) before this detection, or the rule
   *  again (`undefined`) — see model.ts's opensSet. */
  setOpensSet(annotationId: string, opens: boolean | undefined): void {
    this.tracker.setOpensSet(annotationId, opens);
    this.userChanged();
  }

  /** Records the user's verdict on this detection's identity, finalized or
   *  still playing: any tune — the decoder's own current pick included —
   *  confirms it, `null` hands it back to the decoder. What a confirmation
   *  then holds to is detectionState.ts's business. */
  selectAlternate(annotationId: string, pick: DetectionAlternate | null): void {
    this.tracker.confirm(annotationId, pick);
    this.userChanged();
  }

  /** Adds a tune named by hand to this detection's variants, choosing nothing
   *  — see model.ts's withManualAlternate. */
  addManualAlternate(annotationId: string, tune: DetectionAlternate): void {
    this.tracker.addManualAlternate(annotationId, tune);
    this.userChanged();
  }

  /** Removes a hand-named variant — see model.ts's manualAlternateRemovalFields. */
  removeManualAlternate(annotationId: string, tuneId: string): void {
    this.tracker.removeManualAlternate(annotationId, tuneId);
    this.userChanged();
  }

  /** Paused with the microphone given back to the system (iPhone): the
   *  camera can film until Resume. */
  get micReleased(): boolean {
    return this.source.micReleased;
  }

  /** The microphone taken by another app, being taken back — recording
   *  silence meanwhile (onMicLost). */
  private _micLost = false;
  private micBackAtMs = 0;
  get micLost(): boolean {
    return this._micLost;
  }

  /** Paused by the system rather than by the user: the sound stopped reaching
   *  the recording — iOS took the audio over (a call, Siri, a system prompt)
   *  or the context never ran. Recording on would only have stretched the
   *  session over a hole: nothing goes into the file, while the recognition,
   *  which pads a missing stretch with silence, would have timed every later
   *  detection that much late against the audio. A pause keeps the three in
   *  step (see resume()'s notifyLiveResume).
   *
   *  The microphone is kept (source.suspend's keepMic): the end of the
   *  interruption shows as the context running again, and the recording
   *  resumes on its own then. Resume does it by hand meanwhile — from a tap,
   *  which is what iOS wants to give the audio back. */
  private _autoPaused = false;
  get autoPaused(): boolean { return this._autoPaused; }
  private setAutoPaused(on: boolean): void {
    if (on === this._autoPaused) return;
    this._autoPaused = on;
    this.cb.onAutoPause?.(on);
  }

  /** Pauses the whole capture graph (recognition feed + recorder) in one shot —
   *  the worker's sample clock simply stops advancing, no offset bookkeeping needed. */
  pause(auto = false): Promise<void> {
    return this.pausing ??= this.doPause(auto).finally(() => { this.pausing = null; });
  }

  /** The pause and the resume under way: the phase only follows at their end,
   *  and a second call meanwhile — another tap, or the context coming back as
   *  the resume restarts it (onStall) — joins the first. Two resumes opened
   *  two microphones on an iPhone, one of which nothing ended, and counted
   *  the pause twice (2026-12-29). */
  private pausing: Promise<void> | null = null;
  private resuming: Promise<void> | null = null;

  private async doPause(auto: boolean): Promise<void> {
    if (this.phase !== 'recording') {
      if (DEBUG_LIVE_AUDIO) console.log(`[live] pause IGNOREE, phase=${this.phase}`);
      return;
    }
    if (DEBUG_LIVE_AUDIO) console.log(`[live] --- PAUSE demandee${auto ? ' (systeme)' : ''} ---`);
    this.recorder?.pause();
    // Where, in the recording: what comes before and after will be joined
    // end to end in the file (Analysis.pauses). Pauses excluded, as the
    // recorder counts — read while still 'recording'.
    this.pauses.push(this.ownElapsedMs() / 1000);
    // Stamped before the await: a system cut is dated from when it was seen.
    this.pauseStartedAt = Date.now();
    this.pauseOpen = true;
    try {
      await this.source.suspend(auto);
    } catch (e) {
      // not paused after all: its length is never read (Analysis.pauseDurations)
      this.pauseOpen = false;
      throw e;
    }
    if (this.getPhase() !== 'recording') return;   // stopped meanwhile
    this.setAutoPaused(auto);
    this.setPhase('paused');
    void refreshLiveForeground();
    if (DEBUG_LIVE_AUDIO) console.log('[live] pause effective');
  }

  resume(): Promise<void> {
    return this.resuming ??= this.doResume().finally(() => { this.resuming = null; });
  }

  private async doResume(): Promise<void> {
    if (this.phase !== 'paused') {
      if (DEBUG_LIVE_AUDIO) console.log(`[live] reprise IGNOREE, phase=${this.phase}`);
      return;
    }
    if (DEBUG_LIVE_AUDIO) console.log(`[live] --- REPRISE demandee apres ${((Date.now() - this.pauseStartedAt) / 1000).toFixed(1)}s de pause ---`);

    // BEFORE the audio restarts, never after. The worker pads its ring with
    // silence whenever the sample counter falls behind the wall clock (#16,
    // padToWallClock) — and a pause looks exactly like that: totalSamples has
    // not moved while real time has. notifyLiveResume is what tells it the gap
    // was deliberate, so it must arrive before the first post-resume chunk.
    //
    // It was a race, not a theoretical one. The worklet processor accumulates
    // 16384 samples before posting and `suspend()` does NOT reset that partial
    // fill, so a pause caught at 16000/16384 needs only 384 more samples — 8 ms
    // — to post, while resume()'s promise resolves through the audio thread and
    // back. When the chunk won, the worker padded the ENTIRE pause duration as
    // silence: the 15 s ring filled with nothing, and totalSamples — the
    // session's only clock — jumped forward by the whole pause, so every
    // detection after it was timestamped that far late.
    //
    // Sending it first costs nothing: the clock starts again on the first chunk
    // captured after it (captureClock.ts).
    this.recognition?.notifyLiveResume();

    // On an iPhone this reopens the microphone the pause gave back, and may
    // throw (refused, unreadable). Nothing below has run then: still paused,
    // recorder included, and Resume can be pressed again — the anchor above
    // is simply set again by that next attempt.
    try {
      await this.source.resume();
    } catch (err) {
      if (this.getPhase() !== 'paused') return;   // stopped meanwhile
      throw err;
    }
    if (this.getPhase() !== 'paused') return;
    // A resume the system did not let through — the context would not start
    // (sources.ts, startContext; it used to throw): still paused, by the
    // system now, resumed by itself when the context comes back or by ▶
    // again. Kept paused rather than resumed and paused again, which left a
    // second, empty pause in Analysis.pauses.
    if (this.source.stalled) {
      await this.source.suspend(true);
      if (this.getPhase() !== 'paused') return;
      this.setAutoPaused(true);
      if (DEBUG_LIVE_AUDIO) console.log('[live] reprise refusee par le systeme, toujours en pause');
      return;
    }
    this.recorder?.resume();
    this.pausedAccumMs += Date.now() - this.pauseStartedAt;
    // at its own pause's index: a pause that never got its length (a suspend
    // that threw) leaves a hole, never shifts the later ones
    const lengthS = (Date.now() - this.pauseStartedAt) / 1000;
    this.pauseDurations[this.pauses.length - 1] = lengthS;
    // No window of what follows can have been read yet: the first takes seconds.
    this.recognition?.notifyLivePause({ at: this.pauses[this.pauses.length - 1]!, lengthS });
    this.pauseOpen = false;
    this.setAutoPaused(false);
    this.setPhase('recording');
    void refreshLiveForeground();
    if (DEBUG_LIVE_AUDIO) console.log('[live] reprise effective — la suite doit montrer des chunks worker');
  }

  /** The recording finished, kept somewhere else than as an analysis of its
   *  own (resumedSession.ts): that analysis, or null. `file`: its sound, when
   *  it is kept. `beforeWrite`: Drive's state brought in, to be awaited first. */
  protected async keep(_session: Analysis, _file: Blob | null, _steps: FinishingSteps, _beforeWrite: () => Promise<void>): Promise<Analysis | null> {
    return null;
  }

  /** Stops everything and persists the session (audio + annotations). */
  async stop(): Promise<Analysis> {
    this.ended = true;
    // The Play-along on this live ends now, not once the end is saved: what
    // it follows was stopped, and its take is finished while the context
    // still runs (sources.ts, withdraw).
    this.source.withdraw();
    this.finishingFrom = this.aligner?.endedSoFar() ?? 0;
    // stopped while paused, or while pausing: that pause lasted until now
    if (this.pauseOpen) {
      this.pauseDurations[this.pauses.length - 1] = (Date.now() - this.pauseStartedAt) / 1000;
      this.pauseOpen = false;
    }
    // Each step shown as it goes (finishingSteps.ts): the repair, Drive's step
    // and a step that does not happen are put in or taken out as they come.
    // The recognition finished first, its last bounds with it, then the file
    // (2026-12-13, the user's order).
    const steps = this.steps = new FinishingSteps(
      ['last', ...(this.keepAudio ? ['check' as const, 'write' as const] : []), 'save'],
      () => this.reportFinishing(),
    );
    this.setPhase('stopping');
    steps.begin('last');
    try {
      const recorded = await this.recorder!.stop();
      const leadS = this.lead?.s ?? 0, recordedS = leadS + recorded.durationMs / 1000;
      const last = await this.recognition!.stop().catch((err: unknown) => {
        console.error('[live] the recognition did not answer at the stop:', err);
        return null;
      });
      // Its worker died: what it had recognised is kept, the tune it was on
      // closed where the recording ends.
      if (last) this.applyEvents(last.events, true);
      else { this.tracker.finishWithout(recordedS); this.afterChange([]); }
      const tFinal = last?.tFinal ?? 0;
      // The last tunes, finalized only now: a second or two each. Waited for
      // to the last (2026-12-11, the user): the modal shows how it goes.
      // Nothing to skip since 2026-12-13 (the user: the bounds are put on
      // their passes fast enough now). Read in the chunks, as all along the
      // recording: decoded with silence where packets were lost (timedJoin.ts),
      // their bounds are on the recognition's timeline, holes or not — the
      // file's repair, below, moves none of them.
      await this.aligner?.drain();
      this.reportFinishing();
      const dominated = this.tracker.dominated();
      if (dominated.length > 0) {
        const ref = { id: this.sessionId, date: new Date(this.startedAt).toISOString(), pauses: this.pauses, pauseDurations: this.pauseDurations };
        void import('./ratingFollow').then(m => m.settleDominatedRatings(ref, dominated)).catch(() => { /* best-effort */ });
      }

      // this.getDetections() is now trustworthy as the FINAL result, not
      // just a live snapshot: viterbiSegmenter.ts only marks a segment
      // `finalized` once ViterbiResult.convergedThroughIndex (an exact,
      // provable property of the Viterbi decode — see its doc) shows no
      // future window could ever revise it, rather than the old
      // finalizationLagSeconds time guess. A clean stop() therefore already
      // matches what a from-scratch recomputeDetections() replay (still
      // used by recovery.ts for crash recovery, where the live detection
      // map is gone) would produce — no need to pay for that extra replay
      // here too (2026-08-21).
      const date = new Date(this.startedAt).toISOString();
      const source: Analysis['source'] = this.sourceKind === 'device' ? 'device' : 'live';
      const heard: Analysis = {
        id: this.sessionId,
        // Named here, once, rather than derived at display time — see
        // sessionNaming.ts. `this.name` is whatever the user typed during the
        // recording, and it wins.
        name: this.name || generatedSessionName(source, date, this.nameTemplate),
        date,
        duration: Math.max(tFinal, recordedS),
        mimeType: recorded.mimeType,
        source,
        // Each tune's tempo. A crash recovery has no readings, and saves none.
        annotations: withTempo(this.ownDetections(), this.novelty),
        ...withSets(this.tracker.finalSets(() => crypto.randomUUID(), knownPauses(this))),
        ...(this.pauses.length ? { pauses: [...this.pauses] } : {}),
        ...(this.pauseDurations.length ? { pauseDurations: Array.from(this.pauseDurations, d => d ?? null) } : {}),
      };
      // Not kept: no file is made at all (the bounds were put on the passes
      // from the chunks), and the chunks go below.
      //
      // A recording that cannot be written (a full device: it takes its size
      // again, on top of its chunks) no longer takes the finished analysis
      // with it (2026-12-29): that one is saved below all the same, and the
      // draft and the chunks stay, for recovery.ts to put the sound together.
      let audioFailure: { error: unknown } | null = null;
      let file: Blob | null = null;
      if (this.keepAudio) {
        try {
          // the file made only now, kept: its holes filled, or its chunks copied
          steps.begin('check');
          file = await this.recorder!.file({ step: key => steps.begin(key), ratio: r => steps.progress(r) });
          // Every chunk refused: no recording, rather than an empty one.
          if (file.size === 0) file = null;
        } catch (error) {
          audioFailure = { error };
        }
      }
      // Another device may have written to Drive during the recording — the
      // computer, while the phone recorded. Taken in first, it is applied
      // silently and the session lands on top of it; saved first, the two
      // diverged and the conflict modal made the user give up one or the other
      // (2026-10-06). Bounded: the session is saved regardless.
      let brought = false;
      const upToDate = async () => {
        if (brought) return;
        brought = true;
        let saving = false;
        await Promise.race([
          import('../services/driveService').then(m => {
            // (the module in after the time allowed: the save has begun)
            if (m.isDriveConnected() && !saving) steps.begin('drive');
            return m.refreshFromDrive();
          }),
          new Promise(resolve => setTimeout(resolve, REFRESH_BEFORE_SAVE_MAX_MS)),
        ]).catch(() => { /* best-effort */ });
        saving = true;
      };
      const kept = audioFailure ? null : await this.keep(heard, file, steps, upToDate);
      if (kept) {
        steps.end();
        this.setPhase('done');
        return kept;
      }
      const session = withoutLead(heard, leadS);
      if (file) {
        try {
          steps.begin('write');
          await saveSessionAudio(session.id, file);
        } catch (error) {
          audioFailure = { error };
        }
      }
      // Only now, the recording written: anything that failed before — the
      // write refused, the tab killed after hours — left the draft AND its
      // chunks, and recovery rebuilds the sound from them. Cleared earlier, it
      // saved the analysis without it (2026-11-15, iPhone). Cleared before the
      // analysis is saved, not after: a tab dying in between leaves a draft
      // whose recording is already in place, which recovery keeps, rather
      // than chunks no draft names, which nothing would ever clear.
      if (!audioFailure) await clearChunks(session.id).catch(() => { /* leftover chunks, nothing lost */ });
      await upToDate();
      steps.begin('save');
      // Written again: it may have been refused all along, and nothing else
      // names the chunks left.
      if (audioFailure) await saveSessionMeta({ ...this.draft(), duration: heard.duration }).catch(() => { /* held in memory (db.ts) */ });
      let inLibrary = true;
      try {
        await saveFinishedMeta(session);
      } catch (e) {
        // The library refused, and the user told: it holds the analysis in
        // memory and writes it as soon as it can (store.ts). The draft and the
        // windows stay until it has, for the next pass of recovery.ts to drop.
        if (!isReportedSaveError(e)) throw audioFailure?.error ?? e;
        inLibrary = false;
      }
      if (audioFailure) throw audioFailure.error;
      if (inLibrary) {
        // A cleanly-stopped session no longer needs its crash-recovery replay
        // source — drop it rather than keeping a growing raw-windows dump
        // around forever for every past session. The windows first: the draft
        // is what leads recovery.ts to them.
        await deleteSessionWindows(session.id).then(() => deleteDraft(session.id)).catch(() => { /* recovery.ts drops them */ });
        // Its Drive backup, if one was sent, goes once the recording is safe —
        // possibly not yet, while the audio upload is still on its way.
        void import('./liveBackup').then(m => m.settleLiveBackup(session.id));
      }
      steps.end();

      this.setPhase('done');
      return session;
    } finally {
      this.cleanup();
      this.releaseLock();
    }
  }

  /** Discards an in-progress recording entirely: stops all resources and
   *  deletes whatever draft/chunks were already persisted. Unlike stop(),
   *  nothing is saved. */
  async cancel(): Promise<void> {
    this.ended = true;
    this.source.withdraw();   // as stop() does
    this.setPhase('stopping');
    try {
      await this.recorder?.stop(); // flushes pending writes
    } finally {
      this.cleanup();
    }
    try {
      // The recorder leaves its chunks for whoever saves the file; nothing
      // will here.
      await clearChunks(this.sessionId);
      await deleteSession(this.sessionId); // remove the progressively-persisted draft
      // Deleted here means deleted: a backup left on Drive would come back
      // offered for recovery.
      void import('./liveBackup').then(m => m.discardLiveBackup(this.sessionId));
    } finally {
      // After the delete, not with cleanup(): released earlier, another tab
      // could take the half-deleted draft for a crash orphan.
      this.releaseLock();
    }
    this.setPhase('idle');
  }

  private cleanup(): void {
    void import('./liveBackup').then(m => m.stopAutoBackup(this.sessionId));
    this.wakeLock.stop();
    this.recognition?.dispose();
    this.recognition = null;
    this.source.stop();
    // Once its own capture is over: a live dropped while it started may end
    // after another has begun, whose service this is then.
    if (!capturing()) void stopLiveForeground();
    this.alignerOff = true;
    // Whatever the way out — saved, cancelled, failed — the end is over: the
    // aligner's last word, once its loop has let go, must not open the modal
    // again (a failed stop is still 'stopping').
    this.finishingOver = true;
    this.aligner?.dispose();
    this.cb.onFinishing?.(null);
  }

  /** The bounds put on the tunes' passes as the recording
   *  goes (boundSuggest.ts) — about a second of work for each tune
   *  finalized, every few minutes. Read from the chunks already in the
   *  database: the recording as it stands. Loaded only then: it brings the
   *  score's drawing with it. */
  private aligner: BoundAligner | null = null;
  private alignerOff = false;
  /** The aligner was asked for: bounds not yet put on the passes are marked. */
  private refining = false;

  /** Which bounds of a detection are yet to be put on the passes — the ~ of
   *  the feed. Null when the analysis does not refine its bounds. */
  unrefinedBounds(id: string): { start: boolean; end: boolean } | null {
    return this.refining ? this.tracker.unrefined(id) : null;
  }

  /** The aligner's count of jobs done when the stop began: the tunes of the
   *  end are counted from there (finishingModal's "tune i of n"). */
  private finishingFrom = 0;
  /** Cleaned up: nothing more to say of the end (cleanup). */
  private finishingOver = false;
  /** The steps of the stop (stop()). */
  private steps: FinishingSteps | null = null;

  /** While stopping, so the screen hears of it (finishingModal). */
  private reportFinishing(): void {
    if (this.phase !== 'stopping' || this.finishingOver || !this.steps) return;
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

  private startAligner(): void {
    this.refining = true;
    void import('./boundSuggestClient').then(({ BoundAligner }) => {
      if (this.alignerOff) return;
      this.aligner = new BoundAligner(
        async () => {
          const chunks = await collectChunks(this.sessionId);
          return chunks.length ? new Blob(chunks, { type: this.recorder?.mimeType || 'audio/webm' }) : undefined;
        },
        // No end yet while it is being made: a tune heard up to now has not
        // run into the end of the recording.
        () => (this.phase === 'recording' || this.phase === 'paused' ? Infinity : this.ownElapsedMs() / 1000),
        () => this.pauses,
        (key, suggestion) => {
          this.tracker.setSuggestion(key, suggestion);
          this.afterChange([]);
        },
        () => this.reportFinishing(),
        // each tune's tempo, measured on the novelty heard so far: the
        // alignment's tempo search starts from it (boundSuggestClient.ts)
        span => insideTempo(span, this.novelty)?.rate ?? null,
        // its chunks hold the holes the detections, on the wall clock, count
        true,
        this.lead?.s ?? 0,
      );
      this.aligner.offer(this.tracker.toAlign());
    }).catch(() => { /* not loaded: the bounds stay the recogniser's */ });
  }
}
