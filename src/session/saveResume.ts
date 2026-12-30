import { analyserAudio, clearChunks, deleteDraft, deleteSessionWindows, finishedSessionMeta, loadSessionAudio, replaceSessionAudioCopy, saveSessionAudio } from './db';
import { openAudioInput } from './audio/clipExtract';
import { joinRecordings, largerThan } from './audio/joinAudio';
import { followMerge, type MergedSound } from './mergeAnalyses';
import { editAnalyserModule, type Analysis } from './model';
import { alreadyIn, sameLength, wholeOf, type Resumes } from './resume';
import { isReportedSaveError, saveFailure } from '../services/saveHealth';

/** Lengths told apart: the part is timed as it is recorded, or from its chunks. */
const LENGTH_OFF_S = 10;

async function lengthOf(recording: Blob): Promise<number> {
  const { input } = await openAudioInput(recording);
  try { return await input.computeDuration(); } finally { input.dispose(); }
}

/** `part` is in `recording` already — a tab that died before the analysis was
 *  written — or it is still to be joined to it, or, null, it is neither: not
 *  the recording it goes on from. By the lengths, the size alone saying only
 *  that it is another file: it may be the same one, repaired elsewhere. */
async function hasPart(recording: Blob, resumes: Resumes, partS: number): Promise<boolean | null> {
  if (recording.size === resumes.bytes) return false;
  const past = await lengthOf(recording) - resumes.at;
  const joined = Math.abs(past - partS) < Math.abs(past);
  return Math.abs(joined ? past - partS : past) < LENGTH_OFF_S ? joined : null;
}

/** What the recording leaves once it is in the analysis: its chunks, its
 *  windows, its draft — last, it leads to the rest. Its Drive backup goes once
 *  the analysis's recording is there with the part in it (liveBackup.ts). */
export async function settleResumed(partId: string, analysisId: string): Promise<void> {
  try {
    // The library not written yet (store.ts tries again): on disk, the draft
    // is still all there is of the part.
    if (saveFailure.value?.kinds.includes('library')) return;
    await clearChunks(partId);
    await deleteSessionWindows(partId);
    await deleteDraft(partId);
    void import('./liveBackup').then(m => m.settleResumedBackup(partId, analysisId));
  } catch { /* the next pass of recovery.ts */ }
}

/** On Drive already: the copy there is replaced. Else as a new recording. */
async function sendToDrive(id: string): Promise<void> {
  try {
    await (await analyserAudio.isSynced(id) ? replaceSessionAudioCopy(id) : analyserAudio.queueUpload(id));
  } catch (e) {
    console.warn('[sessions] could not queue the copy to Drive', e);
  }
}

/** A recording that took an analysis up again (resume.ts) put at its end:
 *  `part`, in its own seconds, and `file`, its recording — null when none is
 *  kept. The analysis as it is now; null when that cannot be done — it is gone
 *  or went on elsewhere, its recording too, or the two cannot be joined — and
 *  then nothing has changed: the part is an analysis of its own. Throws once
 *  the recording is written and the analysis is not: tried again (recovery.ts),
 *  it goes on from there. */
export async function saveResumed(
  resumes: Resumes, part: Analysis, file: Blob | null, onProgress?: (ratio: number) => void,
): Promise<Analysis | null> {
  const before = await finishedSessionMeta(resumes.id);
  if (!before) return null;
  if (alreadyIn(before, part, resumes)) {
    if (resumes.bytes !== undefined) void sendToDrive(resumes.id);
    return before;
  }
  if (!sameLength(before, resumes)) return null;
  const partS = part.duration - resumes.leadS;
  let sound: MergedSound | undefined;
  if (resumes.bytes !== undefined) {
    const recording = await loadSessionAudio(resumes.id).catch(() => undefined);
    if (!recording || !file) return null;
    const joinedAlready = await hasPart(recording, resumes, partS).catch(() => null);
    if (joinedAlready === null) return null;
    if (joinedAlready) {
      sound = { starts: [0, resumes.at], durationS: resumes.at + partS, mimeType: before.mimeType };
    } else {
      try {
        const joined = await joinRecordings([{ blob: recording, durationS: resumes.at }, { blob: file, durationS: partS }], onProgress);
        const onDrive = (await analyserAudio.syncedOf(resumes.id))?.bytes ?? 0;
        await saveSessionAudio(resumes.id, largerThan(joined.blob, Math.max(recording.size, onDrive)), false);
        sound = { starts: joined.starts, durationS: joined.durationS, mimeType: joined.blob.type || before.mimeType };
      } catch (e) {
        console.warn('[sessions] the resumed recording could not be joined', e);
        return null;
      }
    }
  }
  let after: Analysis | null = null as Analysis | null;
  const { mutate } = await import('../store');
  await mutate(user => {
    let whole;
    editAnalyserModule(user, mod => {
      const old = mod.sessions[resumes.id];
      if (!old || !sameLength(old, resumes)) return;
      // Out of the draft, as a merge (writeMerge).
      whole = wholeOf(structuredClone(old), part, resumes, () => crypto.randomUUID(), sound);
      after = mod.sessions[resumes.id] = whole.analysis;
    });
    if (whole) followMerge(user, whole);
  }).catch((e: unknown) => {
    // Refused, and the user told: held in memory, written as soon as it can be.
    if (!isReportedSaveError(e)) throw e;
  });
  if (after && sound) void sendToDrive(resumes.id);
  return after;
}
