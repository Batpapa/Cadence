import { patchWebmDuration } from './audio/webmDuration';
import { repairLiveRecording, recordedMs } from './audio/webmGapRepair';
import {
  listDraftSessions, collectChunks, collectChunkCopies, clearChunks, saveSessionAudio, saveFinishedMeta, loadSessionAudio,
  loadSessionWindows, deleteSessionWindows, deleteSession, finishedSessionMeta, deleteDraft,
} from './db';
import { saveFailure, isReportedSaveError, isQuotaError } from '../services/saveHealth';
import { RECORDER_TIMESLICE_MS, ANALYSIS_HOP_S } from './sessionConfig';
import { IncrementalViterbiSegmenter } from './recognition/viterbiSegmenter';
import { knownPauses, type RecordingPause } from './pauses';
import type { Analysis, Detection, WindowResult } from './model';
import { DetectionTracker, type DetectionConfirmation } from './detectionState';
import { withoutLead } from './resume';

// ── Crash/refresh recovery ─────────────────────────────────────────────────────
// A live recording writes its audio chunks to IndexedDB continuously (see
// audio/recorder.ts) and its raw per-window recognition results progressively
// (see liveSession.ts's onWindow handler), tagged `status: 'recording'`. A
// refresh or crash mid-session leaves that draft row, its chunks, and its
// windows dump orphaned — there is no manual resume: the next time the
// library loads, any such session is silently finalized with whatever made
// it to IndexedDB before the interruption, exactly as if the user had
// pressed stop at that point. Only a recovery that FAILS reaches the user —
// see "When recovery fails" below.

/** Replays raw windows through a FRESH detector in one shot — never trusts a
 *  persisted detection snapshot (2026-08-15): a snapshot taken at an
 *  arbitrary instant (here, whatever made it to IndexedDB before a crash) can
 *  catch a short-lived, not-yet-confirmed guess (minSegmentWindows/'retract'
 *  in viterbiSegmenter.ts) that blanket-finalizing would wrongly resurrect as
 *  a real detection. The last one standing is kept since 2026-10-26, as a
 *  Stop keeps it (viterbiSegmenter.ts's recompute()).
 *
 *  A clean LiveSession.stop()/ImportSession.save() does NOT need this
 *  extra replay (2026-08-21): viterbiSegmenter.ts now only marks a segment
 *  `finalized` once ViterbiResult.convergedThroughIndex proves no future
 *  window could ever revise it (see its doc — this replaced an EMPIRICAL
 *  finalizationLagSeconds time guess that turned out not to be a real
 *  guarantee, per a 2026-08-21 bug report of two duplicate "Rolling Waves"
 *  results from one performance), so a clean finish's live-accumulated
 *  detection map is already provably identical to what this function would
 *  produce. This function stays needed only where there's no live map left
 *  to trust at all — a crash/refresh loses it entirely, leaving just the raw
 *  windows dump to replay.
 *
 *  The user's confirmations — and so the ratings given from them, which are
 *  filed under a confirmation's id — survive (2026-10-10): the draft carries
 *  them, and they are laid over the replay exactly as they were over the live
 *  detections (detectionState.ts). A confirmation is a range and a tune, not a
 *  pointer into the old detection map, which is what makes that possible.
 *  The like marker on an UNconfirmed detection is still lost — accepted
 *  tradeoff (explicit user call): correctness of the recognition result
 *  matters more than preserving every mid-session mark across a crash. */
export function recomputeDetections(
  windows: WindowResult[],
  hopS: number = ANALYSIS_HOP_S,
  confirmations: readonly DetectionConfirmation[] = [],
  pauses: readonly RecordingPause[] = [],
): Detection[] {
  const segmenter = new IncrementalViterbiSegmenter(hopS, undefined, pauses);
  const tracker = new DetectionTracker();
  tracker.restore(confirmations);
  tracker.apply(segmenter.feedAll(windows));
  tracker.finish(segmenter.finalize());
  return tracker.list();
}

/** How long the interrupted recording surely ran, pauses excluded, in ms —
 *  for the hole repair's guard (webmGapRepair.ts), which must not fill a
 *  pause: the elapsed time its draft was last written with, or the moment its
 *  last window was read (liveSession.ts's `wallMs`, the same clock), whichever
 *  is later. Null when neither is known — a draft from before either was
 *  written: the recording is then not repaired, as there is nothing to hold
 *  its timeline to.
 *
 *  Not the chunk count × timeslice: a page hidden flushes a short chunk
 *  (recorder.ts, flushWhenHidden), so that count runs ahead of the recording,
 *  and a guard set too far would let a pause through. */
function surelyRecordedMs(session: Analysis, windows: readonly WindowResult[] | undefined): number | null {
  // Its windows count from the start of its lead, which is not in its chunks.
  const leadMs = (session.resumes?.leadS ?? 0) * 1000;
  let ms = Number.isFinite(session.duration) && session.duration > 0 ? session.duration * 1000 : 0;
  for (const w of windows ?? []) {
    const wallMs = (w as { wallMs?: unknown }).wallMs;
    if (typeof wallMs === 'number' && Number.isFinite(wallMs)) ms = Math.max(ms, wallMs - leadMs);
  }
  return ms > 0 ? ms : null;
}

/** The recording put together from its chunks AS STORED, its holes filled,
 *  or null — not a WebM, no holes, nothing to hold its timeline to, the
 *  repair not sure of itself — for the usual path. The chunks are read a
 *  slice at a time by the repair, never copied: what it returns is bytes of
 *  its own (the iPhone rule, collectChunkCopies), so it may be kept once they
 *  are cleared. */
async function repairedOrphanAudio(
  session: Analysis, mimeType: string, windows: readonly WindowResult[] | undefined,
): Promise<Blob | null> {
  if (!mimeType.includes('webm')) return null;
  const recordedMs = surelyRecordedMs(session, windows);
  if (recordedMs === null) return null;
  const stored = await collectChunks(session.id);
  if (stored.length === 0) return null;
  // The recording ran on past that moment, up to the crash, but no more than
  // about a window's hop while its windows kept being read: the next would
  // have been. Chunks running further — the recognition had fallen behind —
  // fail the guard, and the recording goes the usual path.
  return repairLiveRecording(new Blob(stored, { type: mimeType }), recordedMs + ANALYSIS_HOP_S * 1000);
}

/** The recording's length in ms: what its file says, its last packet's end.
 *  Else an estimate, the larger of the chunk count and the elapsed time its
 *  draft was last written with: the count runs ahead (a page hidden flushes a
 *  short chunk, recorder.ts — minutes over an evening, 2026-12-29), and holds
 *  only while one chunk is one timeslice, which the few parts of a Drive
 *  backup (liveBackup.ts) are not. */
async function orphanLengthMs(session: Analysis, chunks: readonly Blob[], type: string): Promise<number> {
  const measured = chunks.length ? await recordedMs(new Blob(chunks as Blob[], { type })).catch(() => null) : null;
  return measured ?? Math.max(chunks.length * RECORDER_TIMESLICE_MS, session.duration * 1000);
}

/** The recording put together from its chunks — null when there is none to
 *  keep; its length, as the chunks tell it. `session.duration`: its own, any
 *  lead apart (resume.ts). */
async function orphanFile(session: Analysis, windows: readonly WindowResult[] | undefined): Promise<{ file: Blob | null; durationMs: number }> {
  const mimeType = session.mimeType || 'audio/webm';
  // Its holes filled first, as a stop would have (recorder.ts) — before any
  // copy is made, so the two are never in memory together. The bounds are
  // not put on the passes again here: a recovery puts none on them at all
  // (it replays the windows only), so none were read in the unrepaired
  // chunks.
  const repaired = session.discardAudio ? null : await repairedOrphanAudio(session, mimeType, windows);
  // Copies: the file is saved and the chunks cleared below (collectChunkCopies).
  const chunks = repaired ? [] : await collectChunkCopies(session.id);
  const durationMs = await orphanLengthMs(session, repaired ? [repaired] : chunks, mimeType);

  // No chunks at all — the tab died inside the first timeslice, or they were
  // already consumed. Until 2026-09-23 the empty Blob was saved anyway, which
  // is worse than saving nothing: the analysis then claims to HAVE a recording
  // (the summary shows a player for a file that plays nothing, the clip
  // extractor has bytes to work from) and saveSessionAudio would upload the
  // empty file to Drive. A MISSING recording, by contrast, is a case the whole
  // app already handles — it is what a recording freed or recorded elsewhere
  // looks like. So leave it missing.
  //
  // Missing too when it was started not to be kept (keepRecordings.ts): the
  // chunks go below with the rest of the draft.
  if (repaired) return { file: repaired, durationMs };
  if (chunks.length === 0 || session.discardAudio) return { file: null, durationMs };
  let blob = new Blob(chunks, { type: mimeType });
  if (mimeType.includes('webm')) {
    try {
      blob = await patchWebmDuration(chunks, mimeType, durationMs);
    } catch { /* seeking degraded but audio intact */ }
  }
  return { file: blob, durationMs };
}

/** A draft whose analysis is finished and in the library (2026-12-29): a stop
 *  that could not write the recording, or whose library was refused, or a tab
 *  killed between the two writes. That analysis is the whole one — its hearts,
 *  its notes, its tempo — and a replay of the windows would take them away:
 *  only the sound is put together, if it is missing. */
async function completeFinished(draft: Analysis, finished: Analysis): Promise<void> {
  const audio = await loadSessionAudio(draft.id);
  if (!audio || audio.size === 0) {
    const { file } = await orphanFile({ ...draft, duration: finished.duration }, await loadSessionWindows(draft.id));
    if (file) await saveSessionAudio(draft.id, file);
  }
  // The library not written yet (store.ts tries again): on disk, the draft is
  // still all there is of the analysis.
  if (saveFailure.value?.kinds.includes('library')) return;
  await dropLeftovers(draft.id).catch(() => { /* the next pass */ });
}

/** What the recording left once the analysis and its sound are written. The
 *  draft last: it is what leads here to the rest. */
async function dropLeftovers(sessionId: string): Promise<void> {
  await clearChunks(sessionId);
  await deleteSessionWindows(sessionId);
  await deleteDraft(sessionId);
}

/** `apart`: not put at the end of the analysis it goes on from. */
async function finalizeOrphan(session: Analysis, apart = false): Promise<void> {
  const windows = await loadSessionWindows(session.id);
  const leadS = session.resumes?.leadS ?? 0;
  const { file, durationMs } = await orphanFile({ ...session, duration: session.duration - leadS }, windows);

  const annotations = windows
    ? recomputeDetections(windows, ANALYSIS_HOP_S, session.confirmations, knownPauses(session))
    // Fallback for a draft persisted before this replay mechanism existed
    // (no windows dump to replay) — same as before: trust the snapshot,
    // just stamp it final so it doesn't reach the summary screen looking
    // like it's still live.
    : session.annotations.map(a => ({ ...a, finalized: true }));

  const { confirmations: _draftOnly, discardAudio: _draftOnlyToo, resumes, ...saved } = session;
  const recovered: Analysis = {
    ...saved,
    duration: Math.max(session.duration, leadS + durationMs / 1000),
    status: 'done',
    annotations,
  };
  // It goes on from an analysis: put at its end, as its stop would have —
  // or, when that cannot be, one of its own.
  if (resumes && !apart) {
    const { saveResumed, settleResumed } = await import('./saveResume');
    if (await saveResumed(resumes, recovered, file)) { await settleResumed(session.id, resumes.id); return; }
  }
  if (file) await saveSessionAudio(session.id, file);
  try {
    await saveFinishedMeta(withoutLead(recovered, leadS));
  } catch (e) {
    // The library refused, and the user told (store.ts): as completeFinished.
    if (isReportedSaveError(e)) return;
    throw e;
  }
  await dropLeftovers(session.id).catch(() => { /* the next pass */ });
}

// ── When recovery fails (2026-09-17) ───────────────────────────────────────────
// Recovery used to be all or nothing and silent: one orphan that threw stopped
// the loop, and the library — which only lists once recovery resolves — stayed
// empty, on every visit, with nothing on screen to say why. It now fails ONE
// recording at a time and reports it, and the UI makes the user decide
// (RecoveryFailureModal.tsx): retry, or abandon after being offered the audio.
//
// Two ways to fail, and only one of them reaches a catch. A thrown error (a
// full disk, a corrupt row) does. The tab being killed mid-recovery — out of
// memory on a phone, the likeliest way a multi-hour recording fails — runs no
// code at all. That one is caught at the NEXT attempt: a marker is written
// before the work and removed after it, whatever the outcome, so a marker still
// present means the previous attempt died with the tab. Retrying blindly there
// would kill the tab again on every visit.

export interface RecoveryFailure {
  session: Analysis;
  /** 'error': the attempt threw, and `message` says what. 'interrupted': an
   *  earlier attempt never finished — the tab died during it. */
  kind: 'error' | 'interrupted';
  message: string;
  /** The device had no room left for it. */
  quota?: boolean;
  /** The analysis itself is finished and in the library: only its sound could
   *  not be put together, and only that is abandoned. */
  soundOnly?: boolean;
}

/** localStorage, not IndexedDB: it has to be on disk BEFORE the work that may
 *  kill the tab starts, and a synchronous write is the only one that is. Keyed
 *  by session id, which is a UUID, so no per-user scoping is needed. */
const ATTEMPT_KEY_PREFIX = 'cadence_recovery_attempt:';

function attemptMarked(sessionId: string): boolean {
  try { return localStorage.getItem(ATTEMPT_KEY_PREFIX + sessionId) !== null; } catch { return false; }
}

function markAttempt(sessionId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(ATTEMPT_KEY_PREFIX + sessionId, new Date().toISOString());
    else localStorage.removeItem(ATTEMPT_KEY_PREFIX + sessionId);
  } catch { /* storage refused — recovery still runs, it just cannot detect a crash */ }
}

/** Name of the lock anyone working on a draft holds: the live recording that
 *  writes it (liveSession.ts), and whoever recovers or abandons it. Web Locks
 *  are shared by every tab of the origin and released when a tab dies, which
 *  is exactly "someone alive is on this" — the thing a draft alone cannot say.
 *  Before them, a second tab opening the analyser took another tab's recording
 *  in progress for a crash orphan. */
function analysisLockName(sessionId: string): string {
  return `cadence-analysis-${sessionId}`;
}

/** Takes the analysis lock and keeps it until the returned function is called.
 *  Resolves once GRANTED — waiting behind whoever holds it. Where the browser
 *  has no Web Locks, resolves at once with a no-op: the behaviour before locks
 *  existed, not a refusal to record. */
export function holdAnalysisLock(sessionId: string): Promise<() => void> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return Promise.resolve(() => {});
  return new Promise(granted => {
    void locks.request(analysisLockName(sessionId), () => new Promise<void>(release => {
      let released = false;
      granted(() => { if (!released) { released = true; release(); } });
    }));
  });
}

/** Runs `work` holding the lock, or returns `busy` straight away when another
 *  holder — a tab still recording it, or recovering it — has it. */
async function withAnalysisLockIfFree<T>(sessionId: string, busy: T, work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return work();
  return locks.request(analysisLockName(sessionId), { ifAvailable: true }, lock => (lock ? work() : busy));
}

/** Recovers one orphan. Null when it is done — or no longer anyone's to do:
 *  held by another tab, or already finalized by one (the draft is re-read under
 *  the lock, the list it came from may be stale). */
async function recoverOrphan(session: Analysis, retry: boolean): Promise<RecoveryFailure | null> {
  return withAnalysisLockIfFree<RecoveryFailure | null>(session.id, null, async () => {
    const current = (await listDraftSessions()).find(s => s.id === session.id);
    if (!current) return null;
    const finished = await finishedSessionMeta(current.id);
    const shown = finished ? { ...current, name: finished.name } : current;
    const soundOnly = !!finished;
    const died = attemptMarked(current.id);
    if (!retry && died) return { session: shown, kind: 'interrupted', message: '', soundOnly };
    markAttempt(current.id, true);
    try {
      if (finished) await completeFinished(current, finished);
      // The last attempt killed the tab: joining a long recording may be what did.
      else await finalizeOrphan(current, died);
      return null;
    } catch (err) {
      console.error('[sessions] recovery failed for ' + current.id, err);
      return {
        session: shown, kind: 'error', soundOnly, quota: isQuotaError(err),
        message: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      };
    } finally {
      markAttempt(current.id, false);
    }
  });
}

/** Orphans currently in front of the user. Skipped by later passes — the
 *  library runs one on every visit, and without this a second visit would
 *  retry behind an open dialog, or stack a second dialog for the same one. */
const awaitingDecision = new Set<string>();
let inFlight: Promise<RecoveryFailure[]> | null = null;

/** Finalizes every orphaned draft it can, and returns the ones it could not.
 *  A failing orphan never stops the others. Every failure returned is marked
 *  as awaiting a decision until `settleRecoveryFailure` is called for it.
 *  Concurrent calls share one pass. */
export function recoverOrphanedSessions(excludeId?: string): Promise<RecoveryFailure[]> {
  inFlight ??= (async () => {
    // Every row in the local draft store is by construction an orphan — a
    // still-in-progress recording never makes it into AppState (see
    // saveSessionMeta's doc in db.ts), so anything left here at library-load
    // time is one a crash/refresh interrupted before it could finish — or one
    // another tab is recording, which the lock tells apart.
    const drafts = await listDraftSessions();
    const failures: RecoveryFailure[] = [];
    for (const session of drafts) {
      if (session.id === excludeId || awaitingDecision.has(session.id)) continue;
      const failure = await recoverOrphan(session, false);
      if (failure) { awaitingDecision.add(session.id); failures.push(failure); }
    }
    return failures;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/** Those that went on from this analysis, before it is taken up again. One that
 *  fails is left to the library's pass, which puts it before the user. */
export async function recoverResumesOf(analysisId: string): Promise<void> {
  for (const d of await listDraftSessions()) {
    if (d.resumes?.id === analysisId && !awaitingDecision.has(d.id)) await recoverOrphan(d, false);
  }
}

/** The user asked to try again. Ignores the crash marker — that is the point
 *  of asking. Null on success. */
export async function retryRecovery(session: Analysis): Promise<RecoveryFailure | null> {
  const failure = await recoverOrphan(session, true);
  // In front of the user from here on, whoever called: the failure dialog, or
  // the Drive backup offer handing over to it. Settled when that dialog closes.
  if (failure) awaitingDecision.add(session.id);
  return failure;
}

/** The dialog for this orphan is closed, whatever was decided. */
export function settleRecoveryFailure(sessionId: string): void {
  awaitingDecision.delete(sessionId);
}

/** The recording as it stands, for the user to keep before abandoning —
 *  assembled from its chunks, with its duration written in so the file seeks.
 *  This used to skip that step: fix-webm-duration loaded the whole file into
 *  memory several times over, the likeliest thing to have killed the tab in the
 *  first place. Its replacement (audio/webmDuration, 2026-10-01) reads only the
 *  head and copies at most one chunk, so the download gets it too — with the same
 *  duration estimate finalizeOrphan uses, and the plain chunks if the patch
 *  cannot apply. Falls back to an audio blob saved by an attempt that failed
 *  later on. Null when there is no audio at all. */
export async function orphanAudio(session: Analysis): Promise<Blob | null> {
  const chunks = await collectChunks(session.id);
  if (chunks.length > 0) {
    const blob = new Blob(chunks, { type: session.mimeType || chunks[0]!.type || 'audio/webm' });
    if (!blob.type.includes('webm')) return blob;
    const durationMs = await orphanLengthMs(session, chunks, blob.type);
    try { return await patchWebmDuration(chunks, blob.type, durationMs); } catch { return blob; }
  }
  const saved = await loadSessionAudio(session.id);
  return saved && saved.size > 0 ? saved : null;
}

/** Deletes the orphan for good: draft, chunks, window rows, and any audio a
 *  failed attempt had already saved. Under the lock, and only if the draft is
 *  still there — another tab may have recovered it meanwhile, and deleting a
 *  finalized analysis is not what the user was asked about. An analysis
 *  already finished stays too: only its sound was waiting. */
export async function abandonRecovery(sessionId: string): Promise<void> {
  const release = await holdAnalysisLock(sessionId);
  try {
    const stillDraft = (await listDraftSessions()).some(s => s.id === sessionId);
    if (!stillDraft) return;
    if (await finishedSessionMeta(sessionId)) {
      await dropLeftovers(sessionId);
    } else {
      await clearChunks(sessionId);
      await deleteSession(sessionId);
    }
    // And its Drive backup, if any: abandoning is the end of the recording, and
    // a copy left there would be offered back at the next visit.
    void import('./liveBackup').then(m => m.discardLiveBackup(sessionId));
  } finally {
    release();
    markAttempt(sessionId, false);
  }
}
