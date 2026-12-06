import { ownedCopy } from './ownedBlob';

// ── Moving a whole IndexedDB database to another name, item by item ─────────
// There is no rename in IndexedDB: a database is copied into one of the new
// name, then emptied. For identityRename.ts, which gives a user's per-user
// databases (named after the user's id) the id the Drive carries.
//
// ONE ITEM AT A TIME, written, checked, then deleted from the source: the
// audio these databases hold runs to gigabytes on a phone, and copying it
// all before deleting anything would ask the quota for twice that. Every step
// can be run again after the page dies at any point: an item found in both
// databases is copied over again from the source (the source is the truth
// until it is gone), then deleted.
//
// Generic on purpose — stores, key paths, auto-increment and indexes are read
// off the source — so that a store added to one of those databases later
// moves without anyone remembering to list it here. The destination is
// created at the SOURCE's version with the same stores: the module that owns
// it then opens it as it would have opened the source, its own upgrade path
// unchanged.

/** Raw IndexedDB, not `idb`: the version and the stores are only known once
 *  the source is open, and the destination must be made to match. */
function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

/** Whether `name` exists, without creating it: `indexedDB.open` creates what
 *  it cannot find, so where `databases()` is missing the open's creation is
 *  aborted in its upgrade — an aborted creation leaves nothing behind. */
export async function databaseExists(name: string): Promise<boolean> {
  if (typeof indexedDB.databases === 'function') {
    try { return (await indexedDB.databases()).some(d => d.name === name); } catch { /* fall back below */ }
  }
  return new Promise((resolve, reject) => {
    let created = false;
    const r = indexedDB.open(name);
    r.onupgradeneeded = (e) => {
      if ((e as IDBVersionChangeEvent).oldVersion === 0) { created = true; r.transaction!.abort(); }
    };
    r.onsuccess = () => { r.result.close(); resolve(true); };
    r.onerror = () => { if (created) resolve(false); else reject(r.error); };
    r.onblocked = () => reject(new Error('indexeddb_blocked'));
  });
}

function open(name: string, version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    if (upgrade) r.onupgradeneeded = () => upgrade(r.result);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    // Another connection at an older version refuses to yield: never wait on
    // it here (it may be a tab that will never close).
    r.onblocked = () => reject(new Error('indexeddb_blocked'));
  });
}

interface StoreShape {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: Array<{ name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }>;
}

function shapeOf(db: IDBDatabase): StoreShape[] {
  const names = Array.from(db.objectStoreNames);
  if (!names.length) return [];
  const tx = db.transaction(names, 'readonly');
  return names.map(name => {
    const s = tx.objectStore(name);
    return {
      name, keyPath: s.keyPath, autoIncrement: s.autoIncrement,
      indexes: Array.from(s.indexNames).map(i => {
        const ix = s.index(i);
        return { name: i, keyPath: ix.keyPath, unique: ix.unique, multiEntry: ix.multiEntry };
      }),
    };
  });
}

function createStores(db: IDBDatabase, shapes: StoreShape[]): void {
  for (const shape of shapes) {
    if (db.objectStoreNames.contains(shape.name)) continue;
    const store = db.createObjectStore(shape.name, { keyPath: shape.keyPath, autoIncrement: shape.autoIncrement });
    for (const ix of shape.indexes) store.createIndex(ix.name, ix.keyPath, { unique: ix.unique, multiEntry: ix.multiEntry });
  }
}

/** Chromium keeps a deleted row's file alive while a Blob read from it is in
 *  use; WebKit does not, and a row written from such a Blob then reads back
 *  as nothing IN THAT PAGE (ownedBlob.ts, the 2026-11-29 iPhone bug) — its
 *  own stored file is right, and a fresh page reads it. So everywhere but
 *  Chromium a Blob is copied into memory before it is written, up to
 *  OWNED_COPY_MAX; and the page is reloaded after the rename in any case
 *  (identityRenameScreen.tsx), before anything reads the moved rows. */
export function blobsNeedOwnedCopy(ua = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  const chromium = /Chrome\/|Chromium\//.test(ua) && !/CriOS\//.test(ua);
  return !chromium;
}

/** Past this, a Blob is written as it is rather than copied into memory: an
 *  hour of uncompressed audio would cost a phone its page (killed, and the
 *  rename counting it as a failed try each time). The reload after the rename
 *  is what makes such a row readable on WebKit. */
const OWNED_COPY_MAX = 64 * 1024 * 1024;

/** `value` with every Blob it holds, at any depth in plain objects and
 *  arrays, replaced by a copy holding its own bytes (a File stays a File, its
 *  name and date kept). Maps, Sets and class instances are left as they are:
 *  none of the stores moved holds Blobs in them. */
async function owned(value: unknown): Promise<unknown> {
  if (value instanceof Blob) {
    if (value.size > OWNED_COPY_MAX) return value;
    if (typeof File !== 'undefined' && value instanceof File) {
      return new File([await value.arrayBuffer()], value.name, { type: value.type, lastModified: value.lastModified });
    }
    return ownedCopy(value);
  }
  if (Array.isArray(value)) return Promise.all(value.map(owned));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = await owned(v);
    return out;
  }
  return value;
}

/** Every Blob `value` holds, at any depth in plain objects and arrays. */
function blobsIn(value: unknown, out: Blob[] = []): Blob[] {
  if (value instanceof Blob) out.push(value);
  else if (Array.isArray(value)) for (const v of value) blobsIn(v, out);
  else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const v of Object.values(value)) blobsIn(v, out);
  }
  return out;
}

/** `value` holds a Blob whose bytes the browser no longer has: read through
 *  to its end, it is refused or comes up short of its size. Read as a stream,
 *  so that an hour of audio is never held in memory at once. */
export async function deadBlobIn(value: unknown): Promise<boolean> {
  for (const blob of blobsIn(value)) {
    try {
      const reader = blob.stream().getReader();
      let read = 0;
      for (;;) {
        const { done: end, value: chunk } = await reader.read();
        if (end) break;
        read += chunk.byteLength;
      }
      if (read !== blob.size) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Bytes a value carries in Blobs, for the quota check. */
export function blobBytes(value: unknown): number {
  if (value instanceof Blob) return value.size;
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + blobBytes(v), 0);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.values(value).reduce((n: number, v) => n + blobBytes(v), 0);
  }
  return 0;
}

/** The written copy is there, and every Blob in it is the size of the
 *  original's. Not the bytes: on WebKit, reading them back in this page would
 *  give the Blob still in memory and prove nothing (ownedBlob.ts). */
function sameShape(a: unknown, b: unknown, present: boolean): boolean {
  if (!present) return false;
  return blobBytes(a) === blobBytes(b);
}

export interface MoveHooks {
  /** Before an item is touched, with a stable label for it: counts the
   *  attempt (and may throw to stop everything). 'drop' deletes the item from
   *  the source without copying it (a dead one, identityRename.ts). */
  beforeItem(label: string, value: unknown): Promise<void | 'drop'> | void | 'drop';
  /** The item is gone from the source: in the destination, or dropped. */
  afterItem(label: string): void;
  /** Overridable for tests; defaults to blobsNeedOwnedCopy(). */
  ownBlobs?: boolean;
}

/** Moves every item of database `src` into database `dst`. Nothing to do when
 *  `src` does not exist. Throws on the first item that cannot be moved, with
 *  that item still in `src` — nothing is ever deleted from `src` before its
 *  copy is in `dst` — or the hooks drop it. */
export async function moveDatabase(src: string, dst: string, hooks: MoveHooks): Promise<void> {
  if (!(await databaseExists(src))) return;
  const from = await open(src);
  let to: IDBDatabase | null = null;
  try {
    const shapes = shapeOf(from);
    if (!shapes.length) return;
    to = await openDestination(dst, from.version, shapes);
    const copyBlobs = hooks.ownBlobs ?? blobsNeedOwnedCopy();
    for (const shape of shapes) {
      const keys = await req(from.transaction(shape.name, 'readonly').objectStore(shape.name).getAllKeys());
      for (const key of keys) {
        const label = `${src}/${shape.name}/${JSON.stringify(key)}`;
        const readTx = from.transaction(shape.name, 'readonly').objectStore(shape.name);
        const value = await req(readTx.get(key));
        // `undefined` is also what a stored undefined reads as: only a key
        // that is gone (another window, between the listing and now) is skipped.
        if (value === undefined && (await req(from.transaction(shape.name, 'readonly').objectStore(shape.name).count(key))) === 0) continue;
        if ((await hooks.beforeItem(label, value)) === 'drop') {
          const xtx = from.transaction(shape.name, 'readwrite');
          xtx.objectStore(shape.name).delete(key);
          await done(xtx);
          hooks.afterItem(label);
          continue;
        }
        const copy = copyBlobs ? await owned(value) : value;
        const wtx = to.transaction(shape.name, 'readwrite');
        const store = wtx.objectStore(shape.name);
        // Same key: in-line key paths carry it in the value, out-of-line ones
        // are given (an auto-increment generator moves past it by itself).
        if (shape.keyPath === null) store.put(copy, key); else store.put(copy);
        await done(wtx);
        const check = to.transaction(shape.name, 'readonly').objectStore(shape.name);
        const back = await req(check.get(key));
        const present = back !== undefined || (await req(to.transaction(shape.name, 'readonly').objectStore(shape.name).count(key))) > 0;
        if (!sameShape(value, back, present)) throw new Error(`idb_move_check_failed: ${label}`);
        const dtx = from.transaction(shape.name, 'readwrite');
        dtx.objectStore(shape.name).delete(key);
        await done(dtx);
        hooks.afterItem(label);
      }
    }
  } finally {
    from.close();
    to?.close();
  }
}

/** `dst` with every store of `src`: made at the source's version, or opened
 *  as it is when it exists (a database of that name left by an earlier,
 *  wiped install, which keeps what it holds — the attachments' `graveyard`
 *  rows included: the purge they drive checks live references first,
 *  attachmentStore.ts). One that is older is brought to
 *  the source's version; one that lacks a store at the same version cannot be
 *  completed without going past the version its module expects: an error. */
async function openDestination(dst: string, version: number, shapes: StoreShape[]): Promise<IDBDatabase> {
  if (!(await databaseExists(dst))) return open(dst, version, db => createStores(db, shapes));
  const existing = await open(dst);
  const missing = shapes.some(s => !existing.objectStoreNames.contains(s.name));
  if (!missing) return existing;
  const at = existing.version;
  existing.close();
  if (at >= version) throw new Error(`idb_move_destination_incompatible: ${dst}`);
  return open(dst, version, db => createStores(db, shapes));
}

/** How many items `name` holds, all stores together; 0 when it does not exist. */
export async function countItems(name: string): Promise<number> {
  if (!(await databaseExists(name))) return 0;
  const db = await open(name);
  try { return await countOpen(db); } finally { db.close(); }
}

async function countOpen(db: IDBDatabase): Promise<number> {
  let n = 0;
  for (const store of Array.from(db.objectStoreNames)) n += await req(db.transaction(store, 'readonly').objectStore(store).count());
  return n;
}

export type DeleteOutcome = 'deleted' | 'absent' | 'not-empty' | 'busy';

/** Deletes `name` only if it is empty AND nobody else has it open. Never a
 *  blind `deleteDatabase`: one that another tab holds open does not fail — it
 *  waits, and goes through the moment that tab closes, taking with it what
 *  that tab wrote meanwhile (the reviewer, 2026-12-06). So: open it one
 *  version up, which another connection must yield to; if it does not
 *  ('busy'), leave it for a later try. */
export async function deleteIfEmptyAndFree(name: string): Promise<DeleteOutcome> {
  if (!(await databaseExists(name))) return 'absent';
  // One connection, the exclusive one: a probe opened and closed just before
  // was itself still closing when the version up was asked for, and blocked
  // it — the tester saw every cleanup answer 'busy' for that reason (Chrome,
  // 2026-12-06). The version is read off databases() where it exists.
  const version = await currentVersion(name);
  const exclusive = await new Promise<IDBDatabase | null>((resolve, reject) => {
    let gaveUp = false;
    const r = indexedDB.open(name, version + 1);
    // Blocked: a connection being closed yields within moments; a window that
    // holds it does not. Waited for briefly, then left for a later try.
    r.onblocked = () => { setTimeout(() => { if (r.readyState !== 'done') { gaveUp = true; resolve(null); } }, BLOCKED_WAIT_MS); };
    r.onsuccess = () => { if (gaveUp) r.result.close(); else resolve(r.result); };
    r.onerror = () => { if (!gaveUp) reject(r.error); };
  });
  if (!exclusive) return 'busy';
  // Alone with it now: empty?
  const items = await countOpen(exclusive);
  if (items > 0) { exclusive.close(); return 'not-empty'; }
  // Deleted while that connection is still open, and closed by the deletion's
  // own version change: no gap for another window to open it in between (a
  // deletion blocked by one would wait, and go through when it closes).
  exclusive.onversionchange = () => exclusive.close();
  return new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = () => resolve('deleted');
    r.onerror = () => reject(r.error);
    r.onblocked = () => resolve('busy');
  });
}

/** How long a version change blocked by another connection is waited for. */
const BLOCKED_WAIT_MS = 1500;

/** `name`'s version: from databases() without opening it, else by an open. */
async function currentVersion(name: string): Promise<number> {
  if (typeof indexedDB.databases === 'function') {
    try {
      const found = (await indexedDB.databases()).find(d => d.name === name);
      if (found?.version) return found.version;
    } catch { /* opened below */ }
  }
  const db = await open(name);
  const v = db.version;
  db.close();
  return v;
}
