import { appState } from '../store';
import { analysisWithDefaults, loadSessionAudio, mutateAnalysis } from './db';
import { decodedEnd, recordingToResume, ResumeRefused } from './audio/resumeAudio';
import { recordedSample } from './audio/recorder';
import type { FinishingSteps } from './finishingSteps';
import { LiveSession, type LiveCardLook } from './liveSession';
import { recoverResumesOf } from './recovery';
import { leftAtMs } from './mergeAnalyses';
import {
  alternatePickFields, analyserModuleOf, manualAlternateRemovalFields, withManualAlternate,
  type Analysis, type Detection, type DetectionAlternate, type TunesetRecord,
} from './model';
import { leadStart, wholeSoFar, type Resumes } from './resume';
import { clockOf, type SessionClock } from './reviewLink';

// ── A live recording that goes on from a finished analysis (2026-12-29) ──────
// Its screen is the live screen, over the whole: the analysis's detections and
// this recording's are one list, one clock, one set of pauses (resume.ts), and
// everything on it can still be changed. What was there before is changed where
// it is, in the library, as on the analysis's own page: a crash, or the bin,
// takes nothing of it. The recording itself is an ordinary one (liveSession.ts),
// under an id of its own until the stop puts it in the analysis.

/** The analysis was deleted while it was being resumed: what is shown of it
 *  stays as it was. */
function inLibrary(id: string): Analysis | undefined {
  const stored = analyserModuleOf(appState.value)?.sessions[id];
  return stored && analysisWithDefaults(stored);
}

export class ResumedSession extends LiveSession {
  private resumes: Resumes;
  private last: Analysis;

  /** `hasAudio`: the analysis's recording is on this device — the next part
   *  is then recorded too, and joined to it; otherwise none is kept of it. */
  constructor(analysis: Analysis, hasAudio: boolean) {
    super({}, analysis.source === 'device' ? 'device' : 'mic', hasAudio);
    this.last = analysis;
    this.resumes = { id: analysis.id, at: analysis.duration, leadS: 0, durationS: analysis.duration };
    this.name = analysis.name;
  }

  private get before(): Analysis {
    return this.last = inLibrary(this.resumes.id) ?? this.last;
  }

  protected override async prepare(): Promise<void> {
    const { id } = this.resumes;
    // A resume that died with its tab is put at the end first: this one goes
    // on from there.
    await recoverResumesOf(id);
    const analysis = this.before, { duration: durationS } = analysis;
    this.resumes = { id, at: durationS, leadS: 0, durationS };
    if (!this.keepAudio) return;
    const recording = await loadSessionAudio(id);
    if (!recording?.size) throw new ResumeRefused('gone');
    const at = await recordingToResume(recording, analysis, await recordedSample(this.source.recordingStream, this.source.recordingChannels));
    const left = leftAtMs(analysis, at);
    const from = leadStart(analysis, at, (Date.now() - left) / 1000);
    if (from < at) {
      // Without it, the recognition starts cold, as after any longer pause.
      const pcm = await decodedEnd(recording, from, at, this.source.sampleRate).catch(e => { console.warn('[live] the end of the recording could not be read again', e); return null; });
      if (pcm) this.lead = { pcm, s: Math.min(at, pcm.length / this.source.sampleRate), leftAtMs: left };
    }
    this.resumes = { id, at, leadS: this.lead?.s ?? 0, durationS, bytes: recording.size };
  }

  protected override draft(): Analysis {
    return { ...super.draft(), resumes: this.resumes };
  }

  override userWord() {
    return { ...super.userWord(), resumes: this.resumes };
  }

  protected override async keep(part: Analysis, file: Blob | null, steps: FinishingSteps, beforeWrite: () => Promise<void>): Promise<Analysis | null> {
    // What Drive has of the analysis, before it is looked at.
    await beforeWrite();
    if (file) steps.begin('join');
    const { saveResumed, settleResumed } = await import('./saveResume');
    const whole = await saveResumed(this.resumes, part, file, r => steps.progress(r));
    if (whole) {
      steps.begin('save');
      await settleResumed(part.id, this.resumes.id);
    }
    return whole;
  }

  // ── The whole, for the screen ──

  /** What has been heard so far, once the recording has begun. */
  private soFar(sets?: TunesetRecord[]): { analysis: Analysis; own: Map<string, Detection> } {
    const { before } = this;
    if (!this.startedAt) return { analysis: before, own: new Map() };
    const { tunesets, ...rest } = before;
    return wholeSoFar(
      sets ? before : rest,
      { ...super.draft(), ...(sets ? { tunesets: sets } : {}) },
      this.resumes, () => crypto.randomUUID(),
    );
  }

  override getDetections(): Detection[] { return this.soFar().analysis.annotations; }

  override ownOf(shown: Detection): Detection | undefined { return this.soFar().own.get(shown.id); }

  override get analysisId(): string { return this.resumes.id; }

  override ratedIn(id: string): string {
    const { annotations, tunesets = [] } = this.before;
    return annotations.some(d => d.id === id) || tunesets.some(s => s.id === id) ? this.resumes.id : this.sessionId;
  }

  override get beganAt(): number { return clockOf(this.before)!.startMs; }

  override shownPauses(): Pick<Analysis, 'pauses' | 'pauseDurations'> { return this.soFar().analysis; }

  override get clock(): SessionClock | undefined { return clockOf(this.soFar().analysis) ?? undefined; }

  override getElapsedMs(): number {
    const { at, leadS } = this.resumes;
    return at * 1000 + (this.startedAt ? this.ownElapsedMs() - leadS * 1000 : 0);
  }

  override lookFor(shown: Detection): LiveCardLook | null {
    const own = this.ownOf(shown);
    return own ? super.lookFor(own) : null;
  }

  override unrefinedBounds(id: string): { start: boolean; end: boolean } | null {
    const own = this.soFar().own.get(id);
    return own ? super.unrefinedBounds(own.id) : null;
  }

  override getTunesets(): TunesetRecord[] {
    return this.soFar(super.getTunesets()).analysis.tunesets ?? [];
  }

  // ── What the user changes ──

  /** Written in the library, the screen following. */
  private edit(change: (a: Analysis) => void): void {
    void mutateAnalysis(this.resumes.id, change).catch(() => { /* said by the store */ }).then(() => {
      this.cb.onDetections?.([], this.getDetections());
      this.userChanged();
    });
  }

  /** On a detection of the analysis there; else `own`, on this recording's. */
  private onDetection(id: string, change: (d: Detection) => void, own: (id: string) => void): void {
    if (this.before.annotations.some(d => d.id === id)) {
      this.edit(a => { const d = a.annotations.find(x => x.id === id); if (d) change(d); });
    } else {
      own(this.soFar().own.get(id)?.id ?? id);
    }
  }

  /** On a set of the analysis's; else on this recording's. */
  private onSet(id: string, change: (s: TunesetRecord) => void, own: () => void): void {
    if (this.before.tunesets?.some(s => s.id === id)) {
      this.edit(a => { const s = a.tunesets?.find(x => x.id === id); if (s) change(s); });
    } else own();
  }

  override rename(name: string): void {
    super.rename(name);
    this.edit(a => { a.name = name; });
  }

  override toggleLike(id: string): void {
    this.onDetection(id, d => { d.liked = !d.liked; }, own => super.toggleLike(own));
  }

  override setNotes(id: string, notes: string): void {
    this.onDetection(id, d => { if (notes.trim()) d.notes = notes; else delete d.notes; }, own => super.setNotes(own, notes));
  }

  override setOpensSet(id: string, opens: boolean | undefined): void {
    this.onDetection(id, d => { if (opens === undefined) delete d.opensSet; else d.opensSet = opens; }, own => super.setOpensSet(own, opens));
  }

  override selectAlternate(id: string, pick: DetectionAlternate | null): void {
    this.onDetection(id, d => { Object.assign(d, alternatePickFields(d, pick)); }, own => super.selectAlternate(own, pick));
  }

  override addManualAlternate(id: string, tune: DetectionAlternate): void {
    this.onDetection(id, d => { d.manualAlternates = withManualAlternate(d, tune); }, own => super.addManualAlternate(own, tune));
  }

  override removeManualAlternate(id: string, tuneId: string): void {
    this.onDetection(id, d => { Object.assign(d, manualAlternateRemovalFields(d, tuneId)); }, own => super.removeManualAlternate(own, tuneId));
  }

  override toggleSetLike(id: string): void {
    this.onSet(id, s => { if (s.liked) delete s.liked; else s.liked = true; }, () => super.toggleSetLike(id));
  }

  override setSetNotes(id: string, notes: string): void {
    this.onSet(id, s => { if (notes.trim()) s.notes = notes; else delete s.notes; }, () => super.setSetNotes(id, notes));
  }
}
