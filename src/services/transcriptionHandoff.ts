import { openDB, type IDBPDatabase } from 'idb';
import type { AppContext } from '../types';
import type { TranscriptionRecord } from '../transcription/model';
import { addTranscription } from '../transcription/actions';
import { transcriptionOffered } from './extensions';
import { ownedCopy } from './ownedBlob';

// ── Transcriptions carried from the standalone page into an account ──────────
// (2026-11-28) Transcription/ keeps nothing, as TuneAnalyser/ does; its "Sign
// in to Cadence to keep them" link hands what it transcribed to the app, the
// same way (standaloneHandoff.ts, which says why nothing goes through a
// server): the page puts its transcriptions — the draft, the corrections, the
// recording — in this database and opens the app, and the next user opened
// there gets them at the root of their Transcription module.
//
// A database of its own, NOT a second store in the analyses' one: adding a
// store takes a version upgrade, and a tab left open on an older bundle
// blocks an upgrade (transcription/audioDb.ts's rule). Version 1, and it stays 1.
//
// The database IS the pending state, as the analyses' is.

const DB_NAME = 'cadence-standalone-handoff-transcriptions';
const STORE = 'transcriptions';

interface Staged {
  record: TranscriptionRecord;
  /** Null when the page's user deleted it from the device. */
  audio: Blob | null;
}

let _db: IDBPDatabase | null = null;

async function db(): Promise<IDBPDatabase> {
  if (_db) return _db;
  _db = await openDB(DB_NAME, 1, {
    upgrade(d) {
      d.createObjectStore(STORE, { autoIncrement: true });
    },
  });
  return _db;
}

/** The standalone page's side: ADDED to whatever an earlier click left there
 *  unclaimed (standaloneHandoff.ts's stageAnalyses, and its reasons: a copy of
 *  the bytes, made before the transaction opens). */
export async function stageTranscriptions(items: ReadonlyArray<Staged>): Promise<void> {
  const copies: Staged[] = await Promise.all(items.map(async item => ({
    record: item.record,
    audio: item.audio ? await ownedCopy(item.audio) : null,
  })));
  const tx = (await db()).transaction(STORE, 'readwrite');
  for (const copy of copies) await tx.store.add(copy);
  await tx.done;
}

/** Whether transcriptions are waiting for the next user opened. */
export async function hasStagedTranscriptions(): Promise<boolean> {
  return (await (await db()).count(STORE)) > 0;
}

/** The app's side, once a user is open: each one removed as soon as it is in
 *  (importStagedAnalyses's rule — none twice). New ids: the page's are
 *  generateId's too, but nothing says this user has none of them. */
export async function importStagedTranscriptions(ctx: AppContext): Promise<void> {
  const d = await db();
  const keys = await d.getAllKeys(STORE);
  if (keys.length === 0) return;

  // Brought here to be kept in the module: switched on when it is off (a new
  // user starts with every extension off), or they would be nowhere to be seen.
  if (!transcriptionOffered()) {
    await ctx.mutate(s => {
      s.extensions = { ...s.extensions, music: true };
      s.extensionOptions = { ...s.extensionOptions, music: { ...s.extensionOptions?.music, transcription: true } };
    });
  }

  for (const key of keys) {
    const item = await d.get(STORE, key) as Staged | undefined;
    if (item?.record) {
      const { id: _pageId, ...record } = item.record;
      // Its bytes are copied by addTranscription before this row is deleted
      // (services/ownedBlob.ts says why it matters on an iPhone).
      await addTranscription(record, item.audio);
    }
    await d.delete(STORE, key);
  }
}
