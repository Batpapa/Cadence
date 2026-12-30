import { analyserAudio, deleteSessions, discardSessionAudio, finishedSessionMeta, saveSessionAudio, type SessionLeftover } from './db';
import { writeMerge, type Merged, type MergedSound } from './mergeAnalyses';

/** One of the analyses was deleted while their recordings were being joined. */
export class MergePartGone extends Error {
  constructor() { super('merge_part_gone'); }
}

/** Analyses made one (mergeAnalyses.ts) under `id`, `audio` its recording: the
 *  recording first, then ONE write that adds it and takes away the ones it is
 *  made of. `audio` null: none is kept, and theirs go with them. Whatever fails leaves those as they were. What they leave behind is
 *  handed back, to be cleared in view (db.ts's deleteSessions).
 *
 *  Out of db.ts, which the recognition workers import. */
export async function saveMergedAnalysis(
  partIds: readonly string[], id: string, audio: Blob | null, sound: MergedSound,
): Promise<{ merged: Merged; leftovers: SessionLeftover[] }> {
  const onDrive = (await Promise.all(partIds.map(p => analyserAudio.isSynced(p)))).some(Boolean);
  if (audio) await saveSessionAudio(id, audio, false);
  let merged: Merged | null = null as Merged | null;
  let leftovers: SessionLeftover[];
  try {
    leftovers = await deleteSessions([...partIds], undefined, user => {
      merged = writeMerge(user, partIds, sound, id, () => crypto.randomUUID());
      if (!merged) throw new MergePartGone();
    });
  } catch (e) {
    // Refused, but written later all the same when something else changed
    // meanwhile (mutateOrNothing): the recording is then its own.
    if (audio && !await finishedSessionMeta(id)) await discardSessionAudio(id).catch(() => {});
    throw e;
  }
  // Only once it exists. One of them was on Drive: it goes there too, whatever
  // the setting says of new recordings.
  if (audio) void analyserAudio.queueUpload(id, onDrive || undefined).catch(e => console.warn('[sessions] could not queue the copy to Drive', e));
  return { merged: merged!, leftovers };
}
