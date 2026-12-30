import { openDB } from 'idb';
import { idbConnection, type IdbConnection } from '../services/idbConnection';
import { companionAudio, audioExtensionFor, type AppStateLike, type SyncedAudioProbe } from './companionAudio';
import {
  analyserModuleOf, editAnalyserModule,
  type Analysis, type TuneAnalyserModuleData, type WindowResult,
} from './model';
import { generatedSessionName } from './sessionNaming';
import { convertAnalysis, convertWindow } from './analysisIds';
import { compareByDateThenName, deleteFolderTree, editSessionTree, forgetSession, type SessionTree } from './sessionTree';
import { strippedReviewIds } from '../services/reviewEntries';
import type { AppState } from '../types';
import { ownedCopy } from '../services/ownedBlob';
import { isAnalysisReviewId } from './reviewLink';

// store.ts and driveService are imported lazily, and have to be: the
// recognition workers import this module (the tune index lives in its shared
// database), and an ordinary import would put the app's store and the Drive
// sync in each of their bundles. Only what touches the
// synced state or Drive asks for them, which no worker does.
function storeModule(): Promise<typeof import('../store')> {
  return import('../store');
}

function driveModule(): Promise<typeof import('../services/driveService')> {
  return import('../services/driveService');
}

// ── Session-feature storage ───────────────────────────────────────────────────
// Three places (2026-08-26):
//  - `AppState.modules['tune-analyser']` (types.ts/model.ts): session METADATA
//    + annotations — small, meaningful to back up, so it lives on the synced
//    user blob (Drive, same as cards/decks) instead of its own database.
//  - `cadence-tune-analyser-local-user-{userId}` (one per local user): audio
//    blobs + crash-recovery scratch data (raw per-window results for an
//    in-progress live recording, MediaRecorder chunks) — genuinely local-only
//    (a crash can only be recovered on the device it happened on) and/or too
//    large to want synced, so this never touches AppState.
//  - `cadence-sessions` (one shared instance per device): just the KV store —
//    the (large) downloaded FolkFriend/TheSession tune index. Not personal
//    data, so it's kept shared across every local user rather than
//    re-downloaded per user.
//
// ── Why the storage says "session" and the rest of the app says "analysis" ────
// Deliberate, decided 2026-09-09. Read this before "fixing" any name below.
//
// The product vocabulary was settled that day and the UI and types follow it
// everywhere: an ANALYSIS is the persistent object; its AUDIO is the sound,
// optional and detachable; its DETECTIONS are the recognition results;
// ANALYSING is the process, RECORDING the act of acquiring sound. The word
// "session" was dropped outright — it names a real event in Irish music
// (players in a pub), and asserting that was false for an album, a concert or
// an imported file, which are exactly the same object here.
//
// The STORAGE KEYS were deliberately left behind: the databases and stores
// named just above, `TUNE_ANALYSER_MODULE_KEY`, `TuneAnalyserModuleData.
// sessions` and `Analysis.annotations`. Not an oversight, and not laziness —
// the two storage kinds each have their own reason.
//
// IndexedDB (local): a migration would be honest — versioned, transactional,
// one device, the `upgrade` hook already exists. The cost is the COPY. There is
// no rename API for a database or a store: you open the new one, copy every
// record, then delete the old. The per-user database holds the AUDIO, which
// runs to gigabytes, so the migration transiently doubles the footprint on a
// phone, against a quota that is entitled to refuse — and a refusal midway has
// to leave the original untouched. Real work, real failure mode, for a name.
//
// The synced blob (`sessions`, `annotations`): structurally worse, and this is
// the part that settles it. That blob is a SHARED MUTABLE DOCUMENT on Drive,
// and there is no instant at which every reader is upgraded — the service
// worker keeps its bundle, a device can sit on an old one for days. Device A,
// updated, migrates and writes `detections`; device B, not yet updated, reads
// the same file, finds no `annotations`, shows zero results — and writes back.
// The version/counter machinery from 2026-08-31 guards against two concurrent
// WRITERS, not against a reader that cannot understand the shape; it would
// reconcile the two happily. That is the exact silhouette of the data loss
// that machinery was built after.
//
// Doing it safely means the three-phase dance: ship "read both, write old",
// wait for the fleet, ship "read both, write new", then months later drop the
// old read. Three deploys during which the code carries BOTH names — less
// legible than the single frozen name it was meant to improve. (The project
// paid that toll once, with decideReconcile's clock comparisons for installs
// from before the redesign, carried from 2026-08-31 to 2026-11-26.) A cosmetic
// gain does not buy that.
//
// So: the boundary is the disk. Above it the code says analysis/detection;
// at it and below, the keys say what they have always said. Do not "finish
// the job" — see the frozen-name comments in model.ts.
//
// Works in both window and worker contexts — kvGet/kvSet run inside the
// recognition worker (ffWorker.ts → indexStore.ts), everything else runs on
// the main thread (liveSession.ts, importSession.ts, recovery.ts, …), which
// is required for the AppState-backed functions below (they read/write
// store.ts's appState signal, which only exists on the main thread).

const SHARED_DB_NAME    = 'cadence-sessions';
const SHARED_DB_VERSION = 1;
const KV_STORE = 'kv'; // tune index + metadata

const LOCAL_DB_VERSION = 1;
const DRAFT_STORE   = 'draft';   // session id → Analysis (status:'recording' only — see saveSessionMeta)
const AUDIO_STORE   = 'audio';   // session id → Blob
const WINDOWS_STORE = 'windows'; // `<session id>#<index>` → WindowResult (in-progress live recordings only — see appendSessionWindow)
const CHUNKS_STORE  = 'chunks';  // in-flight recording chunks (crash recovery)

// Object store names used by the two now-obsolete legacy shapes this module
// migrates away from — see migrateToFinalShape()'s doc.
const LEGACY_SESSIONS_STORE = 'sessions'; // meta (+ `:audio`/`:windows` suffixed keys) in one store

function localDbName(userId: string): string {
  return `cadence-tune-analyser-local-user-${userId}`;
}

function legacyPerUserDbName(userId: string): string {
  return `cadence-sessions-user-${userId}`;
}

/** Exported so callers that need to check for a user's local database without
 *  going through this module's own routing (main.ts's Recovery screen) can
 *  name it exactly the same way. */
export const userDbName = localDbName;

/** The analyses database of the old shape, by its name: identityRename.ts
 *  moves it with the others, for migrateToFinalShape to convert under the new id. */
export const legacySessionDbName = legacyPerUserDbName;

let _userId: string | null = null;
let _localDb: IdbConnection | null = null;

/** Must be called once the active local user is known (main.ts, alongside
 *  initDriveForUser) before anything in this module touches per-user data —
 *  everything below routes through whichever user was set here. Awaits the
 *  one-time legacy migration (see migrateToFinalShape()) so callers that
 *  await this are guaranteed session data is already in its final home
 *  before they do anything else — critical here, unlike most other init*
 *  calls in main.ts, because this one can involve genuinely irreplaceable
 *  user data (past recordings).
 *
 *  Never rejects because of the migration itself: migrateToFinalShape()
 *  already only deletes legacy data after successfully applying it
 *  elsewhere (so a failure never loses anything), but if it fails for some
 *  OTHER reason (a transient IndexedDB error, one genuinely corrupt legacy
 *  record, …) the right behavior is "skip migrating this time, let the user
 *  keep using the app" — not "block boot forever" (main.ts's caller awaits
 *  this before finishBoot, so a rejection here would dump every affected
 *  user onto the Recovery screen, every single time, until a developer
 *  intervenes). _userId is already set above by this point, so normal
 *  session usage (recording NEW sessions from here on) is unaffected either
 *  way — only the one-time backfill of old data is skipped. */
export async function initSessionDbForUser(userId: string): Promise<void> {
  if (_userId === userId) return;
  _userId = userId;
  // CLOSED, not merely dropped (2026-09-08). Letting the reference go left the
  // previous user's IndexedDB connection open for the life of the tab, and an
  // open connection makes `indexedDB.deleteDatabase` fire `onblocked` instead of
  // deleting — which is why removing a local user appeared to leave its
  // recordings behind even once deleteLocalSessionData was being called.
  void _localDb?.close();
  _localDb = null; // force the next localDb() call to open the new user's database
  try {
    await migrateToFinalShape(userId);
  } catch (err) {
    console.error('session/db.ts: legacy session migration failed — skipping for this device/session, nothing was deleted:', err);
  }
}

/** A standalone page's user (TuneAnalyser/, 2026-10-26): its own local
 *  database, and NO migration. migrateToFinalShape moves the device's legacy
 *  analyses into whichever user it runs for; run for a user who lives in
 *  memory, it would take them from their owners and lose them. */
export function initSessionDbStandalone(userId: string): void {
  if (_userId === userId) return;
  _userId = userId;
  void _localDb?.close();
  _localDb = null;
}

/** The shared DB's schema version stays 1 forever, deliberately never
 *  bumped: this database is also opened from the recognition worker thread (a
 *  separate JS context with its own copy of this module's state), and a
 *  version bump triggers a versionchange transaction that could race against
 *  the main thread's migration below — whichever side's upgrade transaction
 *  runs first would delete the legacy stores before the other side got a
 *  chance to read them. Never touching the schema at all sidesteps that race
 *  entirely: KV_STORE is created (existence-checked, not oldVersion-gated,
 *  so this is safe however/whenever the DB first came to exist) once and
 *  never altered again, and the legacy sessions store — on devices that
 *  still have it — is drained of its ROWS by migrateToFinalShape() below via
 *  a plain readwrite transaction (no schema change), never deleted as an
 *  object store. */
const sharedDb = idbConnection(SHARED_DB_NAME, SHARED_DB_VERSION, {
  upgrade(d) {
    if (!d.objectStoreNames.contains(KV_STORE)) d.createObjectStore(KV_STORE);
  },
});

function localDb(): IdbConnection {
  if (!_userId) throw new Error('session/db.ts: initSessionDbForUser() not called yet');
  _localDb ??= idbConnection(localDbName(_userId), LOCAL_DB_VERSION, {
    upgrade(db) {
      db.createObjectStore(DRAFT_STORE);
      db.createObjectStore(AUDIO_STORE);
      db.createObjectStore(WINDOWS_STORE);
      db.createObjectStore(CHUNKS_STORE, { autoIncrement: true });
    },
  });
  return _localDb;
}

/** Sessions saved before the `source` field existed were all mic recordings.
 *
 *  The name is backfilled here too, for sessions recorded when it was derived at
 *  display time and so could legitimately be empty. Doing it at the single point
 *  every read passes through is what lets everything downstream simply print
 *  `session.name` — see sessionNaming.ts. Recovery-finalized drafts arrive here
 *  the same way. */
function migrateSession(s: Analysis | undefined): Analysis | undefined {
  if (!s) return s;
  if (s.source === undefined) s.source = 'live';
  if (!s.name) s.name = generatedSessionName(s.source, s.date);
  return s;
}

/** `s` with migrateSession's defaults, for a reader of the state — which must
 *  not write into it outside mutate(): `s` itself when it has them, a copy that
 *  does otherwise. They are stored by the next edit (mutateAnalysis). */
export function analysisWithDefaults(s: Analysis): Analysis {
  if (s.source !== undefined && s.name) return s;
  return migrateSession({ ...s })!;
}

/** One-time migration onto the current (2026-08-26) storage shape, run once
 *  per user on this device. Two earlier shapes are recognized and merged in:
 *   1. The very first version of this feature: ALL users' sessions mixed
 *      together, unscoped, in the shared `cadence-sessions` database's
 *      LEGACY_SESSIONS_STORE/CHUNKS_STORE (2026-08-26 bug fix). Whichever
 *      local user's Cadence loads first after that fix claims everything
 *      still sitting there — old sessions carry no owner information at all,
 *      so per-session attribution isn't recoverable; this mirrors the
 *      "first to load wins" migration that fix already established.
 *   2. The immediate predecessor of the current shape: a per-user database
 *      (`cadence-sessions-user-{userId}`) holding metadata AND audio
 *      together — correctly scoped per user already, just not yet split
 *      into "small, synced" vs "large, local-only".
 *
 *  Ordering is deliberately READ everything → APPLY everything → only THEN
 *  delete the legacy sources. An earlier version of this deleted each legacy
 *  source as soon as it had been read into memory, before the apply step
 *  (writing to AppState.modules / the new local DB) had actually run — so
 *  any failure during apply (a mutate() error, a quota-exceeded write, …)
 *  would permanently lose whatever had already been read out and deleted,
 *  since it only ever existed in a local variable that was about to be
 *  discarded by the very exception it was ever going to be caught by. With
 *  deletion moved to the very end, a failure anywhere before it leaves BOTH
 *  legacy sources completely untouched — worst case, migration is simply
 *  retried (safely — every apply below is idempotent) on the next boot,
 *  never data loss.
 *
 *  The whole function is also wrapped in a top-level try/catch (see
 *  initSessionDbForUser) so that a migration failure degrades to "skip
 *  migration this time, boot normally" rather than blocking the user out of
 *  their whole app — critical for e.g. one genuinely corrupt legacy record
 *  that would otherwise fail on every single retry forever.
 *
 *  A device with neither legacy shape (a genuinely new user, or one already
 *  migrated) resolves almost instantly — a couple of existence checks and
 *  nothing more to do.
 *
 *  Kept with no deadline: a migration of data stored for the long term (an
 *  analyser untouched since 2026-08-26 still holds its recordings), the rule
 *  for those since 2026-11-26. */
async function migrateToFinalShape(userId: string): Promise<void> {
  const migratedMeta: Record<string, Analysis> = {};   // finalized → AppState.modules
  const migratedDrafts: Record<string, Analysis> = {}; // status:'recording' → local DRAFT_STORE, never AppState
  const migratedAudio: Array<[string, Blob]> = [];
  const migratedWindows: Array<[string, WindowResult[]]> = [];
  const migratedChunks: unknown[] = [];

  const sortMetaRow = (k: string, v: Analysis) => {
    if (v.status === 'recording') migratedDrafts[k] = v;
    else                           migratedMeta[k] = v;
  };

  // ── Read source 2: the per-user database, if this device has one ─────────
  const perUserName = legacyPerUserDbName(userId);
  const perUserExists = indexedDB.databases ? (await indexedDB.databases()).some(d => d.name === perUserName) : true;
  let perUserHadData = false;
  if (perUserExists) {
    const perUser = await openDB(perUserName);
    try {
      if (perUser.objectStoreNames.contains(LEGACY_SESSIONS_STORE)) {
        const keys   = (await perUser.getAllKeys(LEGACY_SESSIONS_STORE)) as string[];
        const values = await perUser.getAll(LEGACY_SESSIONS_STORE);
        if (keys.length > 0) perUserHadData = true;
        keys.forEach((k, i) => {
          if (k.endsWith(':audio'))        migratedAudio.push([k.slice(0, -':audio'.length), values[i] as Blob]);
          else if (k.endsWith(':windows')) migratedWindows.push([k.slice(0, -':windows'.length), values[i] as WindowResult[]]);
          else                              sortMetaRow(k, values[i] as Analysis);
        });
      }
      if (perUser.objectStoreNames.contains(CHUNKS_STORE)) {
        const chunks = await perUser.getAll(CHUNKS_STORE);
        if (chunks.length > 0) perUserHadData = true;
        migratedChunks.push(...chunks);
      }
    } finally {
      perUser.close();
    }
  }

  // ── Read source 1: the original shared-for-everyone store ────────────────
  const sharedStores = await sharedDb.run(async d => d.objectStoreNames);
  let sharedKeysToDelete: string[] = [];
  let sharedHadChunks = false;
  if (sharedStores.contains(LEGACY_SESSIONS_STORE)) {
    const keys   = (await sharedDb.getAllKeys(LEGACY_SESSIONS_STORE)) as string[];
    const values = await sharedDb.getAll(LEGACY_SESSIONS_STORE);
    sharedKeysToDelete = keys;
    keys.forEach((k, i) => {
      if (k.endsWith(':audio'))        migratedAudio.push([k.slice(0, -':audio'.length), values[i] as Blob]);
      else if (k.endsWith(':windows')) migratedWindows.push([k.slice(0, -':windows'.length), values[i] as WindowResult[]]);
      else                              sortMetaRow(k, values[i] as Analysis);
    });
  }
  if (sharedStores.contains(CHUNKS_STORE)) {
    const chunks = await sharedDb.getAll(CHUNKS_STORE);
    if (chunks.length > 0) { sharedHadChunks = true; migratedChunks.push(...chunks); }
  }

  if (Object.keys(migratedMeta).length === 0 && Object.keys(migratedDrafts).length === 0
      && migratedAudio.length === 0 && migratedWindows.length === 0 && migratedChunks.length === 0) {
    return; // nothing found in either legacy shape — already migrated, or never had sessions
  }

  // ── Apply: finalized metadata → AppState.modules (one write) ─────────────
  if (Object.keys(migratedMeta).length > 0) {
    const { mutate } = await storeModule();
    // The sessions merged into the module as it stands — its other fields
    // (folders, settings, Drive copies) kept: until 2026-11-26 the module was
    // rebuilt as `{ sessions }` alone, harmless only as long as nothing else
    // could be there yet, which a migration retried over several boots breaks.
    await mutate(user => editAnalyserModule(user, mod => {
      mod.sessions = {
        ...Object.fromEntries(Object.entries(migratedMeta).map(([k, v]) => [k, migrateSession(v)!])),
        ...(mod.sessions ?? {}), // already-live data (written through the new path) wins on any overlap
      };
    }));
  }
  // ── Apply: drafts + audio + windows + chunks → local DB only ─────────────
  // A migrated draft (status:'recording') left over from an old device state
  // is by definition an orphan from a crash/refresh that happened before this
  // migration ever ran — recoverOrphanedSessions() (recovery.ts) picks it up
  // from DRAFT_STORE via listDraftSessions() on the very next library load,
  // same as any other orphan, and promotes it into AppState once finalized.
  if (Object.keys(migratedDrafts).length + migratedAudio.length + migratedWindows.length + migratedChunks.length > 0) {
    await localDb().run(async d => {
      const tx = d.transaction([DRAFT_STORE, AUDIO_STORE, WINDOWS_STORE, CHUNKS_STORE], 'readwrite');
      for (const [k, v] of Object.entries(migratedDrafts)) void tx.objectStore(DRAFT_STORE).put(v, k);
      for (const [id, blob] of migratedAudio) void tx.objectStore(AUDIO_STORE).put(blob, id);
      for (const [id, w] of migratedWindows) w.forEach((win, i) => { void tx.objectStore(WINDOWS_STORE).put(win, sessionWindowKey(id, i)); });
      for (const c of migratedChunks) void tx.objectStore(CHUNKS_STORE).add(c);
      await tx.done;
    });
  }

  // ── Only now, with everything safely applied, clear the legacy sources ───
  // The trap of services/ownedBlob.ts is here too, left as it is: the audio and
  // chunks above were written as read from the legacy stores deleted below, so
  // on an iPhone they may read as gone until the page is reloaded (their
  // stored files are right). Only data from before the analyser's module
  // storage still comes this way (2026-11-29) — not worth copying for.
  if (sharedKeysToDelete.length > 0) {
    await sharedDb.run(async d => {
      const tx = d.transaction(LEGACY_SESSIONS_STORE, 'readwrite');
      for (const k of sharedKeysToDelete) void tx.store.delete(k);
      await tx.done;
    });
  }
  if (sharedHadChunks) await sharedDb.clear(CHUNKS_STORE);
  if (perUserExists && perUserHadData) {
    // Fully obsolete once migrated — nothing will ever read this name again
    // (unlike the shared DB above, which stays alive for the KV store).
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(perUserName);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve(); // best-effort cleanup — migration itself already succeeded above
      req.onblocked = () => resolve();
    });
  }
}

/** Every playable audio this user's local DB holds, for the recovery screen's
 *  zip download: finalized/imported audio (AUDIO_STORE) plus any orphaned
 *  in-flight recording reassembled from its chunks — the "app crashed
 *  mid-session and won't boot any more" case is exactly what recovery exists
 *  for. Same read-only raw-IDB discipline as dumpUserSessionDatabase: never
 *  goes through the idb layer (it may be what's broken), never creates a
 *  database that isn't there. Draft names ride along so the caller can name
 *  files without touching AppState. */
export async function collectUserSessionAudio(userId: string, alsoUnder: readonly string[] = []): Promise<{
  audio: Array<{ sessionId: string; blob: Blob }>;
  orphans: Array<{ recordingId: string; blob: Blob }>;
  draftNames: Record<string, string>;
  draftMimes: Record<string, string>;
} | null> {
  // `alsoUnder`: other ids whose database holds part of this user's audio —
  // halfway through a rename of its id (identityRename.ts), a recording's
  // chunks may sit in both. Read together, so that they are put back in order
  // as one recording, not two halves of which the second will not play.
  const parts = (await Promise.all([userId, ...alsoUnder].map(readLocalAudioParts))).filter(p => p !== null);
  if (!parts.length) return null;
  const audio: Array<{ sessionId: string; blob: Blob }> = [];
  for (const p of parts) for (const a of p.audio) if (!audio.some(x => x.sessionId === a.sessionId)) audio.push(a);
  const haveAudio = new Set(audio.map(a => a.sessionId));
  const bySession = new Map<string, Array<{ seq: number; blob: Blob }>>();
  for (const p of parts) {
    for (const c of p.chunks) {
      if (!bySession.has(c.recordingId)) bySession.set(c.recordingId, []);
      const list = bySession.get(c.recordingId)!;
      // In both databases (copied, not yet deleted from the source): once,
      // the first read — `userId`'s, the source, which is the truth.
      if (!list.some(x => x.seq === c.seq)) list.push({ seq: c.seq, blob: c.blob });
    }
  }
  const orphans: Array<{ recordingId: string; blob: Blob }> = [];
  for (const [recordingId, chunks] of bySession) {
    // A recording whose audio was already finalized doesn't need its chunks.
    if (haveAudio.has(recordingId)) continue;
    chunks.sort((a, b) => a.seq - b.seq);
    const blob = new Blob(chunks.map(c => c.blob), { type: chunks[0]!.blob.type });
    if (blob.size > 0) orphans.push({ recordingId, blob });
  }
  const draftNames: Record<string, string> = {};
  const draftMimes: Record<string, string> = {};
  for (const p of [...parts].reverse()) { Object.assign(draftNames, p.draftNames); Object.assign(draftMimes, p.draftMimes); }
  return { audio, orphans, draftNames, draftMimes };
}

/** The raw audio, chunks and draft labels of one local database; null when
 *  it does not exist. */
async function readLocalAudioParts(userId: string): Promise<{
  audio: Array<{ sessionId: string; blob: Blob }>;
  chunks: Array<{ recordingId: string; seq: number; blob: Blob }>;
  draftNames: Record<string, string>;
  draftMimes: Record<string, string>;
} | null> {
  const name = localDbName(userId);
  if (indexedDB.databases) {
    const all = await indexedDB.databases();
    if (!all.some(d => d.name === name)) return null;
  }
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexeddb_blocked'));
  });
  try {
    const stores = new Set(Array.from(raw.objectStoreNames));
    const audio: Array<{ sessionId: string; blob: Blob }> = [];
    if (stores.has(AUDIO_STORE)) {
      for (const { key, value } of await dumpRawStore(raw, AUDIO_STORE)) {
        if (value instanceof Blob && value.size > 0) audio.push({ sessionId: String(key), blob: value });
      }
    }
    const chunks: Array<{ recordingId: string; seq: number; blob: Blob }> = [];
    if (stores.has(CHUNKS_STORE)) {
      for (const { value } of await dumpRawStore(raw, CHUNKS_STORE)) {
        const c = value as { recordingId?: string; seq?: number; blob?: Blob };
        if (!c?.recordingId || !(c.blob instanceof Blob)) continue;
        chunks.push({ recordingId: c.recordingId, seq: c.seq ?? 0, blob: c.blob });
      }
    }
    const draftNames: Record<string, string> = {};
    const draftMimes: Record<string, string> = {};
    if (stores.has(DRAFT_STORE)) {
      for (const { key, value } of await dumpRawStore(raw, DRAFT_STORE)) {
        const d = value as { name?: string; mimeType?: string };
        if (d?.name) draftNames[String(key)] = d.name;
        if (d?.mimeType) draftMimes[String(key)] = d.mimeType;
      }
    }
    return { audio, chunks, draftNames, draftMimes };
  } finally {
    raw.close();
  }
}

function dumpRawStore(db: IDBDatabase, storeName: string): Promise<Array<{ key: unknown; value: unknown }>> {
  return new Promise((resolve, reject) => {
    const entries: Array<{ key: unknown; value: unknown }> = [];
    const store = db.transaction(storeName, 'readonly').objectStore(storeName);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(entries); return; }
      entries.push({ key: cursor.key, value: cursor.value });
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

// ── KV (tune index cache) ─────────────────────────────────────────────────────

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return sharedDb.get(KV_STORE, key);
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await sharedDb.put(KV_STORE, value, key);
}

/** Whether a key holds anything, its value left unread: an index is tens of
 *  MB (twinsKey.ts). */
export async function kvHas(key: string): Promise<boolean> {
  return (await sharedDb.getKey(KV_STORE, key)) !== undefined;
}

export async function kvDelete(key: string): Promise<void> {
  await sharedDb.delete(KV_STORE, key);
}

// ── Recorded sessions (metadata — lives on AppState, see module doc) ──────────

async function moduleData(): Promise<TuneAnalyserModuleData> {
  const { appState } = await storeModule();
  return analyserModuleOf(appState.value) ?? { sessions: {} };
}

/** A draft (status:'recording') is written locally ONLY, never to AppState:
 *  liveSession.ts's persistDraft() calls this on every analysis window while
 *  a tune is being actively tracked (~every ANALYSIS_HOP_S seconds, see
 *  sessionConfig.ts) — routing that through AppState (structuredClone +
 *  IndexedDB write of the WHOLE user blob + a Drive-sync schedule) on every
 *  single window would be a real performance cost for anyone with a
 *  non-trivial card library, for data that isn't even final yet. Only once a
 *  session is actually finalized (status absent/'done' — a clean stop() or a
 *  recovery.ts crash-recovery finalize) does it get "promoted" into the
 *  synced AppState.modules, and any local draft row for it is cleared. */
export async function saveSessionMeta(session: Analysis): Promise<void> {
  if (session.status === 'recording') {
    // Kept in memory until it is written (2026-12-29): on a full device, the
    // draft is what names the chunks a recovery has to put together.
    _unwrittenDrafts.set(session.id, session);
    await localDb().put(DRAFT_STORE, session, session.id);
    if (_unwrittenDrafts.get(session.id) === session) _unwrittenDrafts.delete(session.id);
    return;
  }
  await saveFinishedMeta(session);
  await deleteDraft(session.id); // superseded by the finalized copy above
}

/** The finished analysis into the library, its draft LEFT: what a stop does
 *  whose recording could not be written. The draft then says that the sound is
 *  still to be put together from the chunks (recovery.ts). */
export async function saveFinishedMeta(session: Analysis): Promise<void> {
  const { mutate } = await storeModule();
  await mutate(user => editAnalyserModule(user, mod => { mod.sessions[session.id] = session; }));
}

/** The analysis as the library holds it, or undefined while it is only a draft. */
export async function finishedSessionMeta(sessionId: string): Promise<Analysis | undefined> {
  const finished = (await moduleData()).sessions[sessionId];
  return finished && analysisWithDefaults(finished);
}

/** Drafts the database refused, for this page's life. */
const _unwrittenDrafts = new Map<string, Analysis>();

export async function deleteDraft(sessionId: string): Promise<void> {
  _unwrittenDrafts.delete(sessionId);
  await localDb().delete(DRAFT_STORE, sessionId);
}

/** Imported analyses (sessionShareService.ts), finished ones, into the library
 *  and arranged in its tree, in ONE write: a package of thirty evenings would
 *  otherwise be thirty, each copying every other analysis (see deleteSessions),
 *  and there would be moments where some had arrived and their folders not.
 *  Refused, it leaves nothing: the import is said to have failed. */
export async function saveImportedAnalyses(sessions: Analysis[], arrange: (tree: SessionTree) => void): Promise<void> {
  const { mutateOrNothing } = await storeModule();
  await mutateOrNothing(user => {
    editAnalyserModule(user, mod => { for (const s of sessions) mod.sessions[s.id] = s; });
    editSessionTree(user, arrange);
  });
}

/** An import taken back out, its recordings kept so far included: the
 *  analyses as deleteSessions deletes them, cleared at once (none had any time
 *  to reach Drive worth waiting for), and the folders it made, in the same
 *  write. That write refused, they are gone from the screen and will be from
 *  the disk as soon as it takes one (mutate): their recordings go all the
 *  same — they are what fills it, and nothing names them any more. */
export async function undoImportedAnalyses(sessionIds: string[], folderIds: string[]): Promise<void> {
  try {
    const leftovers = await deleteSessions(sessionIds, tree => { for (const id of folderIds) deleteFolderTree(tree, id); });
    for (const leftover of leftovers) await leftover.clear().catch(() => {});
  } catch (e) {
    const d = localDb();
    for (const id of sessionIds) { await d.delete(AUDIO_STORE, id).catch(() => {}); analyserAudio.forgetMarks(id); }
    throw e;
  }
}

/** Edits one finished analysis where it is stored — the copy inside mutate(),
 *  never an object a screen holds — with migrateSession's defaults written on
 *  the way. Nothing happens to an analysis that is no longer there (deleted
 *  meanwhile, on this device or another): an edit never brings one back. */
export async function mutateAnalysis(sessionId: string, fn: (a: Analysis) => void): Promise<void> {
  const { mutate } = await storeModule();
  await mutate(user => editAnalyserModule(user, mod => {
    const a = mod.sessions[sessionId];
    if (!a) return;
    migrateSession(a);
    fn(a);
  }));
}

/** A finished re-analysis in place of the analysis it re-ran, unless that one
 *  is no longer there (mutateAnalysis's rule). Whether it was written. Refused
 *  by the device, the re-analysis is said to have failed and the analysis stays
 *  what it was: written later, it would come without what follows it here (the
 *  ratings and the clips moved to its detections, importSession.ts's save). */
export async function saveReanalysis(session: Analysis): Promise<boolean> {
  const { mutateOrNothing } = await storeModule();
  let written = false;
  await mutateOrNothing(user => editAnalyserModule(user, mod => {
    if (!mod.sessions[session.id]) return;
    mod.sessions[session.id] = session;
    written = true;
  }));
  return written;
}

export async function loadSessionMeta(sessionId: string): Promise<Analysis | undefined> {
  const finalized = (await moduleData()).sessions[sessionId];
  // A copy where defaults are filled: the stored one is the state's own.
  if (finalized) return analysisWithDefaults(finalized);
  const draft = await localDb().get(DRAFT_STORE, sessionId) as Analysis | undefined;
  // LEGACY until 2027-02-06 — a recording in progress kept from before 2026-12-06, ids without their index (2254aa6): this call (session/analysisIds.ts).
  convertAnalysis(draft);
  return migrateSession(draft);
}

export async function deleteSession(sessionId: string): Promise<void> {
  for (const leftover of await deleteSessions([sessionId])) await leftover.clear();
}

/** What a deleted analysis leaves behind once the library no longer names it:
 *  its recording on this device, its Drive copy. */
export interface SessionLeftover { sessionId: string; clear: () => Promise<void> }

/** Deletes several analyses in ONE write of the library — a folder of thirty
 *  evenings used to be thirty writes, each copying every other analysis.
 *
 *  Resolves once they are gone from the library, which is all at once: there
 *  is no moment where half of them are. What each leaves behind is handed
 *  back, to be cleared by the caller IN VIEW — under a progress dialog that
 *  stays until it is done (folderBrowser.tsx's removeFolder). Cleared out of
 *  sight, it let the user believe the tab could be closed while Drive round
 *  trips were still under way (user's call, 2026-11-07).
 *
 *  The Drive file ids are read BEFORE the write and kept in hand, so the
 *  record pointing at a file can go in the same write. (Until 2026-11-06 the
 *  Drive copy was trashed first, one round trip per analysis, before anything
 *  else could happen.) A tab closed anyway before the clearing is done leaves
 *  the file in Drive with no record, which is exactly what the companion-file
 *  sweep is for (services/driveOrphans.ts) — and its name still says which
 *  analysis it was (companionName). Best-effort by design: a delete that
 *  cannot reach Drive right now must not stop the analyses from going.
 *
 *  `first`: written in that same write, before they go (saveMerge.ts) —
 *  which then happens whole or not at all (mutateOrNothing).
 */
export async function deleteSessions(
  sessionIds: string[], alsoInTree?: (tree: SessionTree) => void, first?: (user: AppState) => void,
): Promise<SessionLeftover[]> {
  const doomed = new Set(sessionIds);
  const { sessions, syncedAudio: synced = {} } = await moduleData();
  /** Recorded here or elsewhere, not imported: one may still have its live
   *  backup on Drive, waiting for the recording's own copy. */
  const recorded = new Set(sessionIds.filter(id => sessions[id] && sessions[id].source !== 'import'));
  const driveFiles = new Map(sessionIds.flatMap(id => synced[id] ? [[id, synced[id]!.fileId] as const] : []));
  const store = await storeModule();
  analyserAudio.recordsDeleted(sessionIds);
  await (first ? store.mutateOrNothing : store.mutate)(user => {
    first?.(user);
    const mod = analyserModuleOf(user);
    if (mod) {
      for (const id of sessionIds) delete mod.sessions[id];
      if (mod.syncedAudio) {
        for (const id of sessionIds) delete mod.syncedAudio[id];
        if (Object.keys(mod.syncedAudio).length === 0) delete mod.syncedAudio;
      }
    }
    // Their ratings STAY — those tunes were played, and deleting the recording
    // of an evening does not unplay them (user's rule, 2026-09-23). What goes
    // is the origin they point at: from here on they are what a rating typed
    // on the card page has always been. Deleting a single DETECTION is the
    // opposite case, and takes its rating with it.
    for (const work of Object.values(user.cardWorks ?? {})) {
      const history = work && strippedReviewIds(work.history, rid => sessionIds.some(id => isAnalysisReviewId(rid, id)));
      if (history) work.history = history;
    }
    // Tidiness only — every read of the tree already filters against the real
    // list of analyses (sessionTree.ts), so a stale id breaks nothing. It is
    // dropped here simply so the synced blob does not collect them.
    editSessionTree(user, tree => { for (const id of doomed) forgetSession(tree, id); alsoInTree?.(tree); });
  });
  return sessionIds.map(sessionId => ({
    sessionId,
    clear: async () => {
      await deleteDraft(sessionId);
      await localDb().delete(AUDIO_STORE, sessionId);
      await deleteSessionWindows(sessionId);
      // Left by a stop whose recording could not be written.
      await clearChunks(sessionId);
      analyserAudio.forgetMarks(sessionId);
      // To the trash, not deleted: a snapshot, here or on another device, may
      // still hold the analysis, and for thirty days its recording stays
      // within reach of it (see dropSyncedAudio).
      const fileId = driveFiles.get(sessionId);
      if (fileId) await (await driveModule()).trashCompanionFile(fileId);
      // Left there, it would be offered back as an interrupted recording.
      // Remembered when Drive is out of reach, for a later sweep.
      if (recorded.has(sessionId)) await (await import('./liveBackup')).discardLiveBackup(sessionId);
    },
  }));
}

/** A recording saved here for an analysis that never came to be (saveMerge.ts). */
export async function discardSessionAudio(sessionId: string): Promise<void> {
  await localDb().delete(AUDIO_STORE, sessionId);
  analyserAudio.forgetMarks(sessionId);
}

/** Finalized sessions only (what the library shows) — see saveSessionMeta's
 *  doc for why an in-progress draft never shows up here. */
export async function listSessions(): Promise<Analysis[]> {
  const sessions = Object.values((await moduleData()).sessions).map(analysisWithDefaults);
  return sessions.sort(compareSessionsForLibrary);
}

/** Library order: dated sessions first, most recent first; undated ones (imports
 *  whose date the user never set) after them, alphabetically.
 *
 *  Undated used to sort FIRST, on the grounds that a fresh import is the current
 *  work. Reversed on request (2026-09-08), and the old argument no longer holds
 *  anyway: finishing an import navigates straight to that session's summary, so
 *  it is never something that has to be found in this list. Chronological order
 *  is what a library of thirty recordings needs.
 *
 *  Exported for its test — it is the one piece of listSessions that has a rule
 *  worth stating, and the rest of that function needs a store to run at all.
 *  The rule itself lives in sessionTree.ts since 2026-10-15, because folders
 *  sort by it too, mixed with the analyses. */
export function compareSessionsForLibrary(a: Analysis, b: Analysis): number {
  return compareByDateThenName(a, b);
}

/** In-progress recording drafts (status:'recording') — used exclusively by
 *  recovery.ts to find orphans left behind by a crash/refresh; never shown
 *  directly in the library (see saveSessionMeta's doc). */
export async function listDraftSessions(): Promise<Analysis[]> {
  const written = await localDb().getAll(DRAFT_STORE) as Analysis[];
  const sessions = [
    ...written.filter(s => !_unwrittenDrafts.has(s.id)),
    ...[..._unwrittenDrafts.values()].map(s => structuredClone(s)),
  ];
  // LEGACY until 2027-02-06 — recordings in progress kept from before 2026-12-06, ids without their index (2254aa6): this call (session/analysisIds.ts).
  sessions.forEach(convertAnalysis);
  return sessions.map(s => migrateSession(s)!);
}

// ── Session audio ─────────────────────────────────────────────────────────────
// The recording always lives in this device's local database. It may ALSO have
// been copied to the user's Drive as a file of its own (model.ts's SyncedAudio),
// which is what makes it playable on their other devices. The rules — a cache
// and a durable copy, never a download as a side effect of reading, the
// uploads remembered and tried again — are in companionAudio.ts since
// 2026-11-28, common to the analyser and the Transcription module; what is
// below is the analyser's own: where its records and recordings are, and the
// names everything else in the app has always imported.

/** The analyser's recordings (companionAudio.ts). */
export const analyserAudio = companionAudio({
  log: '[sessions]',
  userId: () => _userId,
  local: {
    get: async (id) => localDb().get(AUDIO_STORE, id) as Promise<Blob | undefined>,
    put: async (id, blob) => { await localDb().put(AUDIO_STORE, blob, id); },
    delete: async (id) => { await localDb().delete(AUDIO_STORE, id); },
    keys: async () => localDb().getAllKeys(AUDIO_STORE) as Promise<string[]>,
  },
  synced: (user) => analyserModuleOf(user)?.syncedAudio,
  record: (user, id, entry) => editAnalyserModule(user, mod => {
    mod.syncedAudio ??= {};
    mod.syncedAudio[id] = entry;
  }),
  drop: (user, ids) => {
    const mod = analyserModuleOf(user);
    if (!mod?.syncedAudio) return;
    for (const id of ids) delete mod.syncedAudio[id];
    if (Object.keys(mod.syncedAudio).length === 0) delete mod.syncedAudio;
  },
  ids: (user) => Object.keys(analyserModuleOf(user)?.sessions ?? {}),
  recency: (user, id) => analyserModuleOf(user)?.sessions[id]?.date ?? '',
  mimeType: async (id) => (await loadSessionMeta(id))?.mimeType,
  syncByDefault: (user) => analyserModuleOf(user)?.syncAudioByDefault ?? SYNC_AUDIO_BY_DEFAULT,
  fileName: companionName,
  keys: { wanted: 'audioUploadsWanted', freed: 'audioFreed', wifiOnly: 'audioUploadWifiOnly', replace: 'audioCopiesToReplace' },
  // The recording is now safe off this device, which is what its live backup
  // was waiting for (liveBackup.ts). Lazy for the same reason as storeModule.
  onUploaded: (id) => { void import('./liveBackup').then(m => m.settleUploaded(id)); },
});

/** Whether this session's recording is on Drive as well as on this device. */
export function isSessionAudioSynced(sessionId: string): Promise<boolean> {
  return analyserAudio.isSynced(sessionId);
}

/** Whether newly saved sessions get copied to Drive. Defaults to ON since
 *  2026-09-09.
 *
 *  It defaulted to off until a user lost every recording on their phone: the
 *  browser is entitled to evict a site's storage wholesale, and the local copy
 *  is the ONLY copy of a recording — the synced blob carries the analysis, never
 *  the sound. Off by default meant the app quietly held the sole copy of the
 *  thing it exists to produce. Costs nothing when Drive is not connected: the
 *  upload simply fails and is logged, the recording stays on the device. */
/** The value an absent flag means. Exported because the settings checkbox
 *  reads the stored field directly — it renders from the module data it
 *  already has rather than awaiting this accessor — and the two disagreeing
 *  would show an unchecked box while every recording uploaded. */
export const SYNC_AUDIO_BY_DEFAULT = true;

export function syncAudioByDefault(): Promise<boolean> {
  return analyserAudio.syncByDefault();
}

/** Same "absent means yes" discipline as SYNC_AUDIO_BY_DEFAULT, and the same
 *  reason for stating it here: the settings checkbox reads the stored field
 *  directly, so the default has to be one value both sides read. */
export const AUTO_LIVE_BACKUP_BY_DEFAULT = true;

/** Read synchronously off the state the caller already holds: the backup
 *  scheduler consults this on every tick, and an await per tick to read a flag
 *  would be silly. */
export function autoLiveBackupEnabled(user: AppStateLike): boolean {
  const mod = analyserModuleOf(user);
  return mod?.autoLiveBackup ?? AUTO_LIVE_BACKUP_BY_DEFAULT;
}

export async function setAutoLiveBackup(on: boolean): Promise<void> {
  const { mutate } = await storeModule();
  await mutate(user => editAnalyserModule(user, mod => {
    mod.autoLiveBackup = on;   // both values written — see the constant above
  }));
}

export async function setSyncAudioByDefault(on: boolean): Promise<void> {
  const { mutate } = await storeModule();
  await mutate(user => editAnalyserModule(user, mod => {
    // Both values are written, unlike everywhere else in this codebase where
    // absence is the default. It has to be: the default is now ON, so deleting
    // the key on "off" would store the opposite of what the user just asked
    // for, and their choice would be undone at the next read.
    mod.syncAudioByDefault = on;
  }));
}

/** Name a recording carries on Drive. The session id is in it so that someone
 *  browsing their own Drive can tell two recordings apart, and so an orphan left
 *  behind by a delete that failed offline can still be traced back. */
function companionName(sessionId: string, mimeType: string): string {
  return `cadence-session-${sessionId}.${audioExtensionFor(mimeType)}`;
}

/** Writes the recording to this device. `sync` additionally copies it to Drive;
 *  omitted, the user's standing preference decides (companionAudio.ts's save). */
export function saveSessionAudio(sessionId: string, audio: Blob, sync?: boolean): Promise<void> {
  return analyserAudio.save(sessionId, audio, sync);
}

/** This device's copy brought up to date with Drive's when a re-analysis
 *  elsewhere repaired it (companionAudio's refreshIfStale). */
export function refreshSessionAudioIfStale(sessionId: string): Promise<void> {
  return analyserAudio.refreshIfStale(sessionId);
}

/** The recording's copy on Drive replaced by the one saved here, in the
 *  background and with the automatic copy's retries (companionAudio's
 *  replaceCopy). Nothing when it is not on Drive. */
export function replaceSessionAudioCopy(sessionId: string): Promise<void> {
  return analyserAudio.replaceCopy(sessionId);
}

/** Wi-Fi only, for the automatic copy (2026-10-09): this device's. */
export const uploadOnWifiOnly = analyserAudio.uploadOnWifiOnly;

export function setUploadOnWifiOnly(wifiOnly: boolean): void {
  analyserAudio.setUploadOnWifiOnly(wifiOnly);
}

export type { AutoUploadState, SyncedAudioProbe } from './companionAudio';
export const autoUploadState = analyserAudio.autoUploadState;

/** Called once a user is open (main.ts's finishBoot). */
export function initAudioUploadRetry(): void {
  analyserAudio.initUploadRetry();
}

/** Copies this session's recording to Drive. Resolves once the file is there and
 *  recorded; rejects on any failure, having changed nothing. `interactive` may
 *  raise a consent window, so it is true only when a click led here. */
export function uploadSessionAudio(sessionId: string, interactive = true): Promise<void> {
  return analyserAudio.upload(sessionId, interactive);
}

/** Drops the "copied to Drive" records whose file is gone from the folder. */
export function reconcileSyncedAudio(): Promise<number> {
  return analyserAudio.reconcile();
}

/** The recordings this device holds whose copy on Drive is PROVEN. */
export function freeableSessionAudio(): Promise<{ ids: string[]; bytes: number }> {
  return analyserAudio.freeable();
}

/** Frees them — those Drive confirms; `kept`, the others. */
export function freeSyncedSessionAudio(): Promise<{ count: number; bytes: number; kept: number }> {
  return analyserAudio.freeSynced();
}

/** Which of these recordings' Drive copies are really there, asked of Drive
 *  before this device's copy is deleted (companionAudio's verifyCopies). */
export function verifySessionAudioCopies(ids: string[]): Promise<{ proven: Set<string>; gone: string[]; outdated: string[]; checked: boolean }> {
  return analyserAudio.verifyCopies(ids, true);
}

/** Deletes the Drive copy, leaving this device's untouched. */
export function unsyncSessionAudio(sessionId: string): Promise<void> {
  return analyserAudio.unsync(sessionId);
}

/** After a conflict settled in THIS device's favour: the recordings that
 *  decision resurrected, back out of the trash. */
export function untrashResurrectedAudio(discarded: AppStateLike): Promise<number> {
  return analyserAudio.untrashResurrected(discarded);
}

/** The same, unless the one on Drive is newer (companionAudio.ts, refreshIfStale):
 *  nothing then, as if it were not here. For what is made from it and kept. */
export async function loadLatestSessionAudio(sessionId: string): Promise<Blob | undefined> {
  const blob = await analyserAudio.load(sessionId);
  return blob && ((await analyserAudio.syncedOf(sessionId))?.bytes ?? 0) > blob.size ? undefined : blob;
}

/** The recording as held on THIS device. Never reaches for the network. */
export function loadSessionAudio(sessionId: string): Promise<Blob | undefined> {
  return analyserAudio.load(sessionId);
}

/** What Drive says about this recording's copy, asked without fetching it.
 *  Null when no copy was ever recorded. */
export function probeSyncedAudio(sessionId: string, interactive = false): Promise<SyncedAudioProbe | null> {
  return analyserAudio.probe(sessionId, interactive);
}

/** The Drive copy's bytes for one use — sending it along with a shared
 *  analysis — and deliberately NOT kept. */
export function downloadSyncedAudioOnce(
  sessionId: string, onProgress?: (fraction: number) => void, signal?: AbortSignal,
): Promise<Blob | null> {
  return analyserAudio.downloadOnce(sessionId, onProgress, signal);
}

/** Keeps on this device a recording already brought down for one visit. */
export function keepSyncedAudioHere(sessionId: string, blob: Blob): Promise<void> {
  return analyserAudio.keepHere(sessionId, blob);
}

/** Downloads a recording this device does not have, and keeps it here. Null
 *  when the Drive file is gone (its record then dropped). */
export function fetchSyncedAudio(sessionId: string, interactive = true): Promise<Blob | null> {
  return analyserAudio.fetch(sessionId, interactive);
}

/** How far each download in flight has got, 0 to 1, by session id. */
export const audioDownloadProgress = analyserAudio.downloadProgress;

/** Recordings that arrived on this device during this page's life. */
export const audioArrivals = analyserAudio.arrivals;

/** Recordings whose audio was freed from THIS device on purpose. */
export function freedAudioIds(): ReadonlySet<string> {
  return analyserAudio.freedIds();
}

/** The recordings that are on Drive and not on this device, most recent first. */
export function driveOnlyAudio(): Promise<Array<{ id: string; bytes: number }>> {
  return analyserAudio.driveOnly();
}

/** The user id this module is working for: the per-device settings next door
 *  (audioDownloads.ts) are kept per user, like everything here. */
export function sessionDbUserId(): string | null {
  return _userId;
}

/** Storage-saving: frees THIS device's copy, keeping metadata + annotations. */
export function forgetSessionAudio(sessionId: string): Promise<void> {
  return analyserAudio.forget(sessionId);
}

// ── In-progress crash-recovery scratch data (local-only) ───────────────────────

/** Raw per-window recognition results for an in-progress LIVE recording
 *  (2026-08-15) — recovery.ts replays these through a fresh
 *  IncrementalViterbiSegmenter instead of trusting a persisted detection
 *  snapshot, so a crash mid-session can never resurrect a short-lived,
 *  never-confirmed guess (which the live snapshot could contain at any given
 *  instant) as a "real" finalized detection. Local-only, never synced — a
 *  crash can only be recovered on the device it happened on.
 *
 *  ONE ROW PER WINDOW since 2026-09-17, keyed `<sessionId>#<index>`. Until
 *  then the whole array was rewritten under `<sessionId>` at every window, and
 *  that is quadratic: measured with V8's serializer (the one IndexedDB uses in
 *  Chrome) on a real 5 h 26 session, a single write weighed 2.5 MB at 3 h and
 *  the recording had written 2.7 GB to the phone's storage by then, 7.5 GB by
 *  5 h — with nothing waiting for the previous write to land. Reported the same
 *  day by a user whose phone died past 3 h of recording.
 *
 *  Same store, new key shape, deliberately: a new store would mean bumping the
 *  database version, and a tab still open on the previous bundle holds a
 *  connection that blocks the upgrade — the analyser would hang on load. */
const WINDOW_INDEX_DIGITS = 8; // 10^8 windows × 5 s ≈ 15 years of recording

/** Exported for its test: the zero padding is what makes string order equal
 *  window order, and the range below relies on it. */
export function sessionWindowKey(sessionId: string, index: number): string {
  return `${sessionId}#${String(index).padStart(WINDOW_INDEX_DIGITS, '0')}`;
}

/** Every row of one session, and nothing of another: ids are UUIDs of fixed
 *  length, so no id is a prefix of another followed by `#`. */
function sessionWindowRange(sessionId: string): IDBKeyRange {
  return IDBKeyRange.bound(`${sessionId}#`, `${sessionId}#\uffff`);
}

export async function appendSessionWindow(sessionId: string, index: number, result: WindowResult): Promise<void> {
  await localDb().put(WINDOWS_STORE, result, sessionWindowKey(sessionId, index));
}

/** Every window of a recording at once, in one transaction, from index 0 —
 *  for putting a recording back from its Drive backup (liveBackup.ts), where
 *  thousands of single-row transactions would only be slower. */
export async function putSessionWindows(sessionId: string, windows: WindowResult[]): Promise<void> {
  await localDb().run(async d => {
    const tx = d.transaction(WINDOWS_STORE, 'readwrite');
    windows.forEach((w, i) => { void tx.store.put(w, sessionWindowKey(sessionId, i)); });
    await tx.done;
  });
}

export async function loadSessionWindows(sessionId: string): Promise<WindowResult[] | undefined> {
  const rows = await localDb().getAll(WINDOWS_STORE, sessionWindowRange(sessionId)) as WindowResult[];
  // LEGACY until 2027-02-06 — windows of a recording in progress kept from before 2026-12-06, ids without their index (2254aa6): this call (session/analysisIds.ts).
  rows.forEach(convertWindow);
  return rows.length > 0 ? rows : undefined;
}

/** Dead weight once a live recording is done (normally or via recovery) —
 *  only ever needed for crash-recovery replay of a still-in-progress session. */
export async function deleteSessionWindows(sessionId: string): Promise<void> {
  await localDb().delete(WINDOWS_STORE, sessionWindowRange(sessionId));
}

// ── Recording chunks (crash recovery, local-only) ───────────────────────────────

export async function appendChunk(recordingId: string, seq: number, blob: Blob): Promise<void> {
  await localDb().add(CHUNKS_STORE, { recordingId, seq, blob });
}

/** Chunks the database does not hold yet, by recording then number: every one
 *  from its arrival to its write, and those it refused (a full device) until
 *  it takes them. In memory only, and part of everything read below — the
 *  file, the Drive backup and a recovery see the recording whole (2026-12-29:
 *  the first chunk refused, dropped until then, made the whole file
 *  unreadable: it alone carries the header). */
const _held = new Map<string, Map<number, { blob: Blob; refused: boolean }>>();
/** Recordings some refused chunks of which were dropped (HELD_MAX_BYTES). */
const _dropped = new Set<string>();

/** What is held of refused chunks, at most: over it, the oldest go — never
 *  the first, whose loss is the whole recording's. About 40 minutes of the
 *  microphone. */
const HELD_MAX_BYTES = 20 * 1024 * 1024;

/** Writes a recorder's chunk, held in memory until the database has it.
 *  Rejects when it is refused — it stays held, for retryHeldChunks. */
export async function recordChunk(recordingId: string, seq: number, blob: Blob): Promise<void> {
  let held = _held.get(recordingId);
  if (!held) _held.set(recordingId, held = new Map());
  held.set(seq, { blob, refused: false });
  try {
    await appendChunk(recordingId, seq, blob);
    held.delete(seq);
  } catch (e) {
    held.set(seq, { blob, refused: true });
    let bytes = 0;
    for (const [n, c] of [...held].sort(([a], [b]) => b - a)) {
      if (n === 0 || !c.refused) continue;
      bytes += c.blob.size;
      if (bytes > HELD_MAX_BYTES) { held.delete(n); _dropped.add(recordingId); }
    }
    throw e;
  }
}

/** Writes the refused chunks again, in order, up to the first refused once
 *  more. True once the database holds every chunk: never again when some were
 *  dropped. */
export async function retryHeldChunks(recordingId: string): Promise<boolean> {
  const held = _held.get(recordingId);
  if (!held) return true;
  for (const [seq, c] of [...held].sort(([a], [b]) => a - b)) {
    if (!c.refused) continue;
    c.refused = false;   // under way: another call must not write it twice
    try {
      await appendChunk(recordingId, seq, c.blob);
      held.delete(seq);
    } catch {
      c.refused = true;
      return false;
    }
  }
  return !_dropped.has(recordingId);
}

/** Whether part of this recording is in memory only: closing the app loses it. */
export function hasHeldChunks(recordingId: string): boolean {
  return (_held.get(recordingId)?.size ?? 0) > 0;
}

export async function collectChunks(recordingId: string): Promise<Blob[]> {
  return (await collectChunkRecords(recordingId)).map(c => c.blob);
}

/** The recording's chunks as bytes of their own, in order — for the file that
 *  goes back into this database just before the chunks are cleared.
 *
 *  Never the chunks as read (collectChunks): on an iPhone, the file built from
 *  them died one stop in four — 0:00 / 0:00, no upload, no download, "The
 *  object can not be found here" (tester, 2026-11-29). Written as
 *  `new Blob(chunks)`, the file was a list of the chunks' own files, which
 *  clearChunks deletes right after, and WebKit read it back through that list
 *  — services/ownedBlob.ts says why, and how it was confirmed.
 *
 *  The cost: the recording held once in memory, for the moment the stop takes
 *  (29 MB an hour at 64 kbit/s). Chunk by chunk, each its own Blob, so that no
 *  second whole copy is ever built: the last Blob only lists them. Everywhere,
 *  Android too — where it only frees the chunks' files sooner — for one path. */
export async function collectChunkCopies(recordingId: string, ratio?: (r: number) => void): Promise<Blob[]> {
  const copies: Blob[] = [];
  const chunks = await collectChunks(recordingId);
  for (const chunk of chunks) {
    copies.push(await ownedCopy(chunk));
    ratio?.(copies.length / chunks.length);
  }
  return copies;
}

/** The recording's chunks WITH their sequence numbers, in order, optionally
 *  only those after `afterSeq`. The numbers are what an incremental copy
 *  (liveBackup.ts) needs to know what it has already sent. They may have gaps:
 *  the recorder numbers a chunk before writing it, and one refused for want of
 *  space may end up dropped (HELD_MAX_BYTES). */
export async function collectChunkRecords(recordingId: string, afterSeq = -1): Promise<Array<{ seq: number; blob: Blob }>> {
  // Read before the database: one written meanwhile is then in both, never in
  // neither.
  const held = [...(_held.get(recordingId) ?? [])].map(([seq, c]) => ({ seq, blob: c.blob }));
  const all = await localDb().getAll(CHUNKS_STORE) as { recordingId: string; seq: number; blob: Blob }[];
  const stored = all.filter(c => c.recordingId === recordingId);
  const written = new Set(stored.map(c => c.seq));
  return [...stored, ...held.filter(c => !written.has(c.seq))]
    .filter(c => c.seq > afterSeq)
    .sort((a, b) => a.seq - b.seq)
    .map(({ seq, blob }) => ({ seq, blob }));
}

export async function clearChunks(recordingId: string): Promise<void> {
  _held.delete(recordingId);
  _dropped.delete(recordingId);
  await localDb().run(async d => {
    const tx = d.transaction(CHUNKS_STORE, 'readwrite');
    // The keys and the records in two reads (both in key order), the deletes
    // queued at once: a cursor waiting on each of the ~2900 chunks of 4 hours
    // took seconds on a desktop (2026-12-13, stop-bench).
    const [keys, records] = await Promise.all([tx.store.getAllKeys(), tx.store.getAll()]);
    records.forEach((r, i) => {
      // (a delete that fails aborts the transaction: tx.done says so, once)
      if ((r as { recordingId: string }).recordingId === recordingId) tx.store.delete(keys[i]!).catch(() => {});
    });
    await tx.done;
  });
}

/** Drops everything this user's local session database holds: finalized audio,
 *  interrupted drafts, their in-flight chunks, and the per-session window
 *  results. For "reset my data", which otherwise leaves two things behind.
 *
 *  Orphan audio is the obvious one — blobs no metadata points at any more, and
 *  recordings are the largest thing this app stores. The other is worse: a
 *  draft interrupted before the reset is, by construction, what
 *  recoverOrphanedSessions promotes into AppState the next time the sessions
 *  library is opened. Left here, a session deleted by a reset would come back
 *  by itself.
 *
 *  The whole database goes rather than each store being cleared: it is named
 *  after the user and holds nothing else, so there is nothing to preserve, and
 *  a dropped database cannot leave a store behind that a later version adds.
 *  Best-effort like the migration's own cleanup — a blocked delete must not
 *  make a reset fail, having already done the part that matters. */
export async function deleteLocalSessionData(userId: string): Promise<void> {
  if (_localDb && _userId === userId) { _localDb.close(); _localDb = null; }
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(localDbName(userId));
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => {
      // Only reachable if some connection to this database is still open — the
      // bug initSessionDbForUser's `_localDb?.close()` fixed. Logged rather
      // than swallowed: silently not deleting is exactly what made that one
      // hard to see.
      console.warn(`[sessions] deleting ${localDbName(userId)} was blocked by an open connection`);
      resolve();
    };
  });
}

/** How much local session audio a user has, for a confirmation that is about to
 *  destroy it (removing a local user, resetting). A recording kept in the local
 *  database exists nowhere else, so "your data stays on your other devices" is
 *  true of everything EXCEPT this, and a prompt that does not say so is
 *  promising something it cannot keep.
 *
 *  Counts the local database only, which is the right scope: a recording the
 *  user copied to Drive (model.ts's SyncedAudio) is a file of its own out
 *  there, so it really does survive this and is not what the warning is about.
 *
 *  Reads `Blob.size` only, which is metadata: no audio bytes are copied.
 *
 *  Returns null whenever the answer cannot be established cheaply and safely —
 *  no local database, an unreadable one, or no `indexedDB.databases()` to check
 *  existence with (Safari). That last case is why existence is not probed by
 *  simply opening: `indexedDB.open` CREATES the database it cannot find, and
 *  leaving an empty one behind as a side effect of drawing a warning — for a
 *  user who may well then cancel — is worse than showing the generic wording.
 *  Callers must treat null as "unknown", never as "nothing to lose". */
export async function localSessionAudioStats(
  userId: string,
): Promise<{ count: number; bytes: number } | null> {
  const name = localDbName(userId);
  if (!indexedDB.databases) return null;
  try {
    const all = await indexedDB.databases();
    if (!all.some(d => d.name === name)) return null;
    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('indexeddb_blocked'));
    });
    try {
      if (!raw.objectStoreNames.contains(AUDIO_STORE)) return null;
      let count = 0, bytes = 0;
      for (const { value } of await dumpRawStore(raw, AUDIO_STORE)) {
        if (value instanceof Blob && value.size > 0) { count++; bytes += value.size; }
      }
      return count > 0 ? { count, bytes } : null;
    } finally {
      raw.close();
    }
  } catch {
    return null;
  }
}
