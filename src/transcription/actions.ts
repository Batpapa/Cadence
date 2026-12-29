import { appState, mutate } from '../store';
import { generateId } from '../utils';
import { editTranscriptionModule, editTranscriptionTree, retitled, transcriptionModuleOf, type TranscriptionRecord } from './model';
import { forgetSession, placeSession } from '../session/sessionTree';
import { putTranscriptionAudio, deleteTranscriptionAudio } from './audioDb';
import { transcriptionAudio } from './audioSync';
import { trashCompanionFile } from '../services/driveService';
import { refreshStorageEstimate } from '../services/storageService';
import { ownedCopy } from '../services/ownedBlob';

// ── What is done to a transcription ──────────────────────────────────────────
// Every write goes through mutate() on the stored copy, and never brings back
// a transcription deleted meanwhile — the analyser's rule (session/db.ts's
// mutateAnalysis): an edit landing after a deletion (another tab, Drive) is
// dropped, not resurrected.

/** The worker's ABC (its M:, L:, Q:, K: lines and the tune) made a whole tune. */
export function wholeTune(abc: string, title: string): string {
  return ['X: 1', `T: ${title}`, abc.trim()].join('\n');
}

/** A new transcription and its recording, stored: the recording FIRST, then
 *  the record that names it — a recording's rule everywhere in this app (a
 *  record never points at bytes that were not written). Filed in `folderId`
 *  when it still exists (the one on screen when the recording was chosen), at
 *  the root else. Its id. No recording (null) only for one brought from the
 *  standalone page whose recording was deleted there (transcriptionHandoff.ts). */
export async function addTranscription(record: Omit<TranscriptionRecord, 'id'>, audio: Blob | null, folderId: string | null = null): Promise<string> {
  const id = generateId();
  // A copy of its bytes, always: the recording may come out of IndexedDB — the
  // take kept while waiting (audioDb.ts), deleted by endSetup right after; one
  // brought from the standalone page, whose row is deleted right after — and
  // on an iPhone, read back while the page still held that Blob, it pointed at
  // the deleted row's file (services/ownedBlob.ts). A take is a few minutes:
  // the copy costs little.
  if (audio) await putTranscriptionAudio(id, await ownedCopy(audio));
  await mutate(s => {
    editTranscriptionModule(s, m => { m.transcriptions[id] = { ...record, id }; });
    // a folder only: the root needs no entry (an id in no folder is at the root)
    if (folderId) editTranscriptionTree(s, tree => { if (tree.folders[folderId]) placeSession(tree, id, folderId); });
  });
  // Then to Drive, as the module's settings say — once the record is written,
  // which the retries look for (companionAudio.ts). Never in the way: a copy
  // that fails is tried again, and the recording is here meanwhile.
  if (!audio) return id;
  void refreshStorageEstimate();
  void transcriptionAudio.queueUpload(id).catch(e => console.warn('[transcription] could not queue the copy to Drive', e));
  return id;
}

/** Edits a stored transcription — nothing when it is gone. Whether it was
 *  there. */
async function edit(id: string, fn: (r: TranscriptionRecord) => void): Promise<boolean> {
  let found = false;
  await mutate(s => editTranscriptionModule(s, m => {
    const r = m.transcriptions[id];
    if (r) { fn(r); found = true; }
  }));
  return found;
}

/** The ABC as corrected: the draft itself again is written as no correction.
 *  False when the transcription is gone: nothing was written — which the
 *  score viewer has to say rather than "saved". */
export function saveCorrection(id: string, abc: string): Promise<boolean> {
  return edit(id, r => { if (abc === r.draft) delete r.abc; else r.abc = abc; });
}

/** Back to the draft as the transcriber wrote it. */
export async function revertToDraft(id: string): Promise<void> {
  await edit(id, r => { delete r.abc; });
}

/** Its score's title along, where it is still the old name (retitled). */
export async function renameTranscription(id: string, name: string): Promise<void> {
  await edit(id, r => {
    r.draft = retitled(r.draft, r.name, name);
    if (r.abc !== undefined) r.abc = retitled(r.abc, r.name, name);
    r.name = name;
  });
}

/** A new draft in place of the old — transcribed again, with other settings
 *  or another passage — the corrections of the old one dropped (the user is
 *  asked first, setup.tsx startRedo). */
export async function replaceDraft(id: string, next: Pick<TranscriptionRecord, 'name' | 'draft' | 'from' | 'to' | 'settings'>): Promise<void> {
  await edit(id, r => {
    r.name = next.name;
    r.draft = next.draft;
    r.from = next.from;
    r.to = next.to;
    r.settings = next.settings;
    r.createdAt = Date.now();
    delete r.abc;
  });
}

/** The instant the bars were last aligned on (seconds of the recording) in
 *  `settings` — or none: bars aligned without timing them on the recording
 *  (realign.tsx) no longer go through the instant of an earlier alignment. */
function withDownbeat(settings: TranscriptionRecord['settings'], downbeat: number | undefined): TranscriptionRecord['settings'] {
  const { downbeat: _old, ...rest } = settings;
  return downbeat === undefined ? rest : { ...rest, downbeat };
}

/** The bars aligned on a note (2026-11-28): the draft with its bars laid out
 *  again through `downbeat` (seconds of the recording), kept in its settings so
 *  that transcribing it again keeps them so. The same transcription still —
 *  its date stays. False when it is gone. */
export function realignDraft(id: string, draft: string, downbeat: number | undefined): Promise<boolean> {
  return edit(id, r => {
    r.draft = draft;
    r.settings = withDownbeat(r.settings, downbeat);
    delete r.abc;
  });
}

/** The bars of a correction aligned on a note (2026-12-08: any ABC on screen,
 *  realign.tsx): written as the correction, the draft untouched, the instant
 *  kept as realignDraft keeps it. False when it is gone. */
export function realignCorrection(id: string, abc: string, downbeat: number | undefined): Promise<boolean> {
  return edit(id, r => {
    if (abc === r.draft) delete r.abc; else r.abc = abc;
    r.settings = withDownbeat(r.settings, downbeat);
  });
}

/** What a deleted transcription leaves behind once its record is gone: its
 *  recording, on this device and (`onDrive`) on Drive. */
export interface TranscriptionLeftover { id: string; onDrive: boolean; clear: () => Promise<void> }

/** Deletes transcriptions — one, or a folder's, all at once: the records,
 *  their places in the tree and their Drive records in one write. Cards made
 *  of them keep what they were given: their files are their own (cards.ts).
 *  Their recordings are handed back, to be cleared by the caller in view, as
 *  the analyser's (deleteSessions says why). The Drive file ids are read BEFORE the write, as the
 *  analyser's deleteSessions does, and the files go to the Drive trash, not
 *  away: a snapshot may still hold the transcription. Best-effort up there —
 *  a Drive out of reach must not stop the deletion; a file left behind is the
 *  orphans' sweep's (services/driveOrphans.ts), its name saying whose it was. */
export async function deleteTranscriptions(ids: string[]): Promise<TranscriptionLeftover[]> {
  const synced = transcriptionModuleOf(appState.value)?.syncedAudio ?? {};
  const driveFiles = new Map(ids.flatMap(id => (synced[id] ? [[id, synced[id]!.fileId] as const] : [])));
  transcriptionAudio.recordsDeleted(ids);
  await mutate(s => {
    editTranscriptionModule(s, m => {
      for (const id of ids) delete m.transcriptions[id];
      if (m.syncedAudio) {
        for (const id of ids) delete m.syncedAudio[id];
        if (Object.keys(m.syncedAudio).length === 0) delete m.syncedAudio;
      }
    });
    editTranscriptionTree(s, tree => { for (const id of ids) forgetSession(tree, id); });
  });
  return ids.map(id => ({
    id,
    onDrive: driveFiles.has(id),
    clear: async () => {
      // One refused here must not keep the one on Drive from going.
      await deleteTranscriptionAudio(id).catch(e => console.warn('[transcription] could not delete a recording here', e));
      transcriptionAudio.forgetMarks(id);
      const fileId = driveFiles.get(id);
      if (fileId) await trashCompanionFile(fileId).catch(e => console.warn('[transcription] could not trash a recording on Drive', e));
    },
  }));
}
