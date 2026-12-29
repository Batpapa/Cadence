import { openDB, type IDBPDatabase } from 'idb';
import type { AppContext } from '../types';
import type { Analysis } from '../session/model';
import { loadSessionMeta } from '../session/db';
import { importAnalysis } from './sessionShareService';
import { tuneAnalyserOffered } from './extensions';
import { ownedCopy } from './ownedBlob';
import { reportSaveFailure } from './saveHealth';
import { generateId } from '../utils';

// ── Analyses carried from the standalone analyser into an account ────────────
// (2026-10-26) TuneAnalyser/ keeps nothing; its "Sign in to Cadence to keep
// them" link hands what it analysed to the app. The two are the same site,
// so nothing goes through a server: the page puts its finished analyses —
// what they found and their sound — in this database, and opens the app's
// sign-in. The next user opened there (signed in, picked, or just created)
// gets them in their analyser, at the root of its list. The app stays where
// it opens: finding them is left to the user (the author's call — a reason to
// look around).
//
// The database IS the pending state: anything in it is waiting for the next
// user, and leaves it once imported. No flag beside it to fall out of step.

const DB_NAME = 'cadence-standalone-handoff';
const STORE = 'analyses';

interface Staged {
  session: Analysis;
  audio: Blob | null;
}

/** As it waits: with the id it will have in the app, drawn once, so that an
 *  import cut half-way is done over rather than done twice. Absent from what
 *  was left before 2026-12-29. */
interface Waiting extends Staged {
  id?: string;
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

/** The standalone page's side. ADDED to whatever an earlier click left there
 *  unclaimed, never in place of it: the page gives its analyses up when it
 *  stages them (analyser.tsx's handOver), so those are found nowhere else. */
export async function stageAnalyses(items: ReadonlyArray<Staged>): Promise<void> {
  // A copy of the bytes, not the Blob read from the analyser's own database:
  // WebKit can store a blob that came out of IndexedDB wrongly when it goes
  // back in (2026-10-18, a slice stored without its offset; 2026-11-29, one
  // read back through rows since deleted — services/ownedBlob.ts). Made BEFORE
  // the transaction opens: one that waits on anything but its own requests
  // (arrayBuffer here) is closed by the browser — "The transaction has
  // finished" (2026-10-26).
  const copies: Waiting[] = await Promise.all(items.map(async item => ({
    id: generateId(),
    session: item.session,
    audio: item.audio ? await ownedCopy(item.audio) : null,
  })));
  const tx = (await db()).transaction(STORE, 'readwrite');
  for (const copy of copies) await tx.store.add(copy);
  await tx.done;
}

/** Whether analyses are waiting for the next user opened. */
export async function hasStagedAnalyses(): Promise<boolean> {
  return (await (await db()).count(STORE)) > 0;
}

/** The app's side, once a user is open. Each analysis is removed as soon as
 *  it is in. One that fails stays, tried again with the next user opened, and
 *  the others go on; the failure is told once, by the "Not saved" pill. */
export async function importStagedAnalyses(ctx: AppContext): Promise<void> {
  const d = await db();
  const keys = await d.getAllKeys(STORE);
  if (keys.length === 0) return;

  // They were brought here to be kept in the analyser: a user who has it
  // switched off (a new user starts so) gets it switched on, or they would
  // be in a module nowhere to be seen.
  if (!tuneAnalyserOffered()) {
    await ctx.mutate(s => {
      s.extensions = { ...s.extensions, music: true, irishTrad: true };
      s.extensionOptions = { ...s.extensionOptions, irishTrad: { ...s.extensionOptions?.irishTrad, tuneAnalyser: true } };
    });
  }

  for (const key of keys) try {
    const item = await d.get(STORE, key) as Waiting | undefined;
    // A copy of its bytes, not the Blob read here: this row is deleted right
    // after, and on an iPhone the recording, read back from the analyser
    // before the page let go of that Blob, pointed at the deleted row's file
    // (services/ownedBlob.ts). One at a time, so one recording in memory.
    // Already in: the last import was cut between the two.
    const there = item?.id !== undefined && await loadSessionMeta(item.id) !== undefined;
    if (item && !there) await importAnalysis(item.session, item.audio && await ownedCopy(item.audio), item.id ?? generateId());
    await d.delete(STORE, key);
  } catch (e) {
    reportSaveFailure('handoff', e);
  }
}
