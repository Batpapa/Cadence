import type { User } from './types';
import { withTimeout } from './utils';
import { idbConnection } from './services/idbConnection';
import { userWindowLost, leaveToOtherWindow } from './services/userWindow';

const DB_NAME    = 'cadence';
const DB_VERSION = 3;
const USER_STORE   = 'user';
/** The single-blob store of before 2026-06-01. Its migration went on
 *  2026-11-26: every user from before then is known and long migrated. The
 *  upgrade below drops it on a database met at v2; one still at v1 would keep
 *  it, unread — no such device exists. */
const LEGACY_STORE = 'state';
const LS_LAST_USER  = 'cadence_last_user_id';
const LS_USER_ORDER = 'cadence_user_order';

/** 2026-08-18: a stale tab (or one left over from a previous deploy) holding
 *  an older connection open can block this open indefinitely with no error
 *  ever surfaced — the whole app boot then hangs forever on `await initDb()`
 *  with nothing visibly wrong. Cap it so that failure mode always resolves
 *  into the boot error screen (main.ts) instead. */
const DB_OPEN_TIMEOUT_MS = 8000;

const _db = idbConnection(DB_NAME, DB_VERSION, {
  timeoutMs: DB_OPEN_TIMEOUT_MS,
  upgrade(db, oldVersion) {
    if (oldVersion < 2) db.createObjectStore(USER_STORE);
    // v2→v3: drop empty legacy store if still present (migration already cleared its data)
    if (oldVersion === 2 && db.objectStoreNames.contains(LEGACY_STORE)) {
      db.deleteObjectStore(LEGACY_STORE);
    }
  },
});

/** Opens the database at once, so that one that will not open is said by the
 *  boot error screen and not by whatever reads it first. */
export async function initDb(): Promise<void> {
  await _db.run(() => Promise.resolve());
}

/** Best-effort raw dump of every object store, keyed by store name — used
 *  only from the boot error screen (main.ts) to let a user download their
 *  data for a bug report. Must not depend on `_db` (initDb() is exactly what
 *  may have failed) and must not trigger a version upgrade that could
 *  deadlock the same way initDb() did, so it opens at the current on-disk
 *  version via the raw IndexedDB API instead of going through `idb`. */
export async function dumpRawDatabase(): Promise<Record<string, Array<{ key: unknown; value: unknown }>>> {
  const openPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexeddb_blocked'));
  });
  const raw = await withTimeout(openPromise, DB_OPEN_TIMEOUT_MS, 'indexeddb_timeout');
  try {
    const dump: Record<string, Array<{ key: unknown; value: unknown }>> = {};
    for (const storeName of Array.from(raw.objectStoreNames)) {
      dump[storeName] = await dumpStore(raw, storeName);
    }
    return dump;
  } finally {
    raw.close();
  }
}

function dumpStore(db: IDBDatabase, storeName: string): Promise<Array<{ key: unknown; value: unknown }>> {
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

export async function loadUser(id: string): Promise<User | undefined> {
  return _db.get(USER_STORE, id);
}

export async function saveUser(user: User): Promise<void> {
  await _db.run<unknown>(db => {
    // The whole library is written at once: from a window another has taken this
    // user from, it would put an older one back over the newer. Asked right
    // before each write, the second try on a reopened database included.
    if (userWindowLost(user.id)) return leaveToOtherWindow();
    return db.put(USER_STORE, user, user.id);
  });
}

export async function getAllUserIds(): Promise<string[]> {
  return _db.getAllKeys(USER_STORE) as Promise<string[]>;
}

export async function deleteUser(id: string): Promise<void> {
  await _db.delete(USER_STORE, id);
}

/** The user `from` becomes the user `to` (identityRename.ts): written under
 *  the new id and gone from the old one in ONE transaction, so that no crash
 *  can leave both, or neither. False when there is no `from` to rename. */
export async function renameUserRecord(from: string, to: string): Promise<boolean> {
  return _db.run(async db => {
    const tx = db.transaction(USER_STORE, 'readwrite');
    const user = await tx.store.get(from) as User | undefined;
    if (!user) { await tx.done; return false; }
    await tx.store.put({ ...user, id: to }, to);
    await tx.store.delete(from);
    await tx.done;
    return true;
  });
}

/** `from` replaced by `to` in the last-used id and the welcome screen's order. */
export function renameUserInOrder(from: string, to: string): void {
  if (getLastUserId() === from) setLastUserId(to);
  const order = readUserOrder().map(x => (x === from ? to : x));
  localStorage.setItem(LS_USER_ORDER, JSON.stringify(order.filter((x, i) => order.indexOf(x) === i)));
}

export function getLastUserId(): string | null {
  return localStorage.getItem(LS_LAST_USER);
}

/** Which user to open and the order of the welcome screen: conveniences. A
 *  browser refusing to keep them must not stop a user from opening. */
function remember(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch (e) { console.warn('[db] could not remember ' + key, e); }
}

export function setLastUserId(id: string): void {
  remember(LS_LAST_USER, id);
}

export function clearLastUserId(): void {
  localStorage.removeItem(LS_LAST_USER);
}

function readUserOrder(): string[] {
  try { return JSON.parse(localStorage.getItem(LS_USER_ORDER) ?? '[]') as string[]; } catch { return []; }
}

/** Move userId to front of the usage-order list. */
export function touchUserOrder(id: string): void {
  const order = readUserOrder().filter(x => x !== id);
  order.unshift(id);
  remember(LS_USER_ORDER, JSON.stringify(order));
}

/** Remove userId from the usage-order list (on delete). */
export function removeUserFromOrder(id: string): void {
  const order = readUserOrder().filter(x => x !== id);
  localStorage.setItem(LS_USER_ORDER, JSON.stringify(order));
}

export async function loadAllUsers(): Promise<User[]> {
  const ids = await getAllUserIds();
  const users = (await Promise.all(ids.map(id => loadUser(id)))).filter((u): u is User => u !== undefined);
  const order = readUserOrder();
  return users.sort((a, b) => {
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    if (ai === -1 && bi === -1) return 0;
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
}
