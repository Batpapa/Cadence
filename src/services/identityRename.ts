import { getAllUserIds, renameUserRecord, renameUserInOrder } from '../db';
import { forgetUserKeys, moveUserKeys } from '../userLocalKeys';
import { moveSnapshots, listSnapshots } from './snapshotService';
import { moveDatabase, countItems, deleteIfEmptyAndFree, blobBytes, deadBlobIn } from './idbMove';
import { userDbName, legacySessionDbName } from '../session/db';
import { attachmentDbName } from './attachmentDb';
import { transcriptionDbName } from '../transcription/audioDb';
import { isValidUserId } from './identityPolicy';

// ── A local user takes the id the Drive carries ──────────────────────────────
// Since 2026-12 a user's id is the same on all their devices (identityPolicy.ts).
// A device whose user has another id — every device but the first to migrate
// the Drive — renames it: the user record, the databases named after the id,
// the snapshots, the localStorage keys. Decided while the app runs
// (`requestRename`), done at the NEXT cold start, before the user is opened
// (main.ts): nothing is in progress then that a rename could lose — a text
// being typed, an import, a recording being written.
//
// Behind a blocking screen, by the user's decision: never skipped, never put
// off, never undone ("trop grave"). The JOURNAL, in localStorage, is what lets
// it resume after the page dies anywhere: it names the rename, its phase, and
// how many times each item has been tried.
//
// A DEAD item is dropped, not moved: one holding a Blob whose bytes the
// browser no longer has (the 2026-11-29 iPhone class, on data from before its
// fix) cannot be moved, ever, and was dead already — no screen played it. The
// user's decision (2026-12-06): "échouer n'est pas une option", the rename
// cleans them up on its way. Dead means read through to the end and short of
// its size, or refused — and seen so in TWO pages: the first sighting reloads
// the page (RenameItemFailed), since what a page cannot read on WebKit a fresh
// one may (ownedBlob.ts), and only a second one in a fresh page drops it.
//
// Every try of an item is made from a fresh page too. An item that still
// fails three times — the device refusing to write, not a dead recording —
// stops the rename on a screen that says so, with the data downloadable and
// the developer's address; a new version of the app tries again from zero.
//
// Order, and why:
//   1. 'pending' → 'moving': the target id's stray localStorage keys (a wiped
//      install can leave keys behind) are cleared, once.
//   2. Every per-user database, item by item (idbMove.ts), then the snapshots.
//      The user record still has the OLD id throughout: the data are complete
//      under one name or the other, and the journal says which.
//   3. The commit: the user record renamed in one transaction (db.ts), then at
//      once, synchronously, the localStorage keys, the last-used id and the
//      order; the old id goes on the cleanup list and the journal is dropped.
//   4. The emptied old databases deleted — only empty, and only when no other
//      tab holds them (idbMove.deleteIfEmptyAndFree). Retried at each start
//      until done, from the cleanup list (so that a database left behind never
//      stands in the way of a later rename); nothing waits on it.
//
// The page is reloaded after a commit, before the user is opened (main.ts):
// on WebKit a row written from a Blob read out of another database reads back
// as nothing in the same page once the source row is gone, while its stored
// file is right (ownedBlob.ts). A fresh page reads the stored files.
//
// An old tab of the previous version left open on this device during a rename
// is a risk the user accepted (2026-12-06: it takes a secondary device, several
// tabs, one of them out of date): it would recreate the old user, disconnected
// from Drive, with whatever it changed since. It is never deleted blindly.

const JOURNAL_KEY = 'cadence_identity_rename';
/** Old ids whose emptied databases are still to be deleted. */
const CLEANUP_KEY = 'cadence_identity_cleanup';
/** Tries of one item, within one version of the app, before stopping. */
export const MAX_ATTEMPTS = 3;
/** Blobs this size and up are checked against the space left first. */
const QUOTA_CHECK_FROM = 1024 * 1024;
/** Kept free on top of the item itself: Chromium's estimate is a share of
 *  the disk, not what is really free, and a little room keeps the rest of the
 *  device working. */
const QUOTA_MARGIN = 32 * 1024 * 1024;

export interface RenameJournal {
  /** Format of this record: a newer app may meet one an older one wrote. */
  v: 1;
  from: string;
  to: string;
  phase: 'pending' | 'moving';
  /** Tries by item label, and the version of the app they were counted in. */
  attempts: Record<string, number>;
  attemptsBuild: string;
  lastError?: string;
  /** Items to move, counted once at the start: the progress shown after a
   *  reload goes on from where it was, rather than back to 0 % over what is
   *  left. */
  total?: number;
  /** Items found dead once, in an earlier page: dropped if still so. */
  dead?: string[];
}

/** The per-user databases, by name. Every one, the old shape of the
 *  analyses included (migrateToFinalShape converts it under the new id). */
function databasesOf(id: string): string[] {
  return [userDbName(id), legacySessionDbName(id), attachmentDbName(id), transcriptionDbName(id)];
}

export function readRenameJournal(): RenameJournal | null {
  try {
    const j = JSON.parse(localStorage.getItem(JOURNAL_KEY) ?? 'null') as RenameJournal | null;
    if (!j || j.v !== 1 || !isValidUserId(j.from) || !isValidUserId(j.to) || j.from === j.to) return null;
    return j;
  } catch {
    return null;
  }
}

/** A journal that cannot be written (localStorage full) stops the rename on
 *  the stuck screen: freeing space on the device does not fix that, and
 *  without its journal the rename could not resume. */
function save(j: RenameJournal): void {
  try {
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(j));
  } catch (e) {
    throw new RenameStuck('journal', e instanceof Error ? e.message : String(e));
  }
}

function drop(): void {
  localStorage.removeItem(JOURNAL_KEY);
}

/** Asks for `from` to become `to` at the next cold start. Ignored while
 *  another rename is under way (one at a time; the next layout check asks
 *  again once it is done). The caller has just saved the user. */
export function requestRename(from: string, to: string): boolean {
  if (!isValidUserId(from) || !isValidUserId(to) || from === to) return false;
  if (readRenameJournal()) return false;
  save({ v: 1, from, to, phase: 'pending', attempts: {}, attemptsBuild: '' });
  return true;
}

/** « Réessayer » on the stuck screen: the person asks for another round. */
export function resetRenameAttempts(): void {
  const j = readRenameJournal();
  if (!j) return;
  j.attempts = {};
  delete j.lastError;
  save(j);
}

/** An item tried too often: the rename stops here, for a person to see. */
export class RenameStuck extends Error {
  constructor(readonly label: string, readonly lastError: string | undefined) {
    super(`identity_rename_stuck: ${label}${lastError ? ` (${lastError})` : ''}`);
  }
}

/** Not enough space for the next item: waits for the person, counts no try. */
export class RenameNoSpace extends Error {
  constructor(readonly needed: number, readonly free: number) {
    super(`identity_rename_no_space: ${needed} > ${free}`);
  }
}

/** An item failed (the try counted against it, not against the run), or was
 *  found dead for the first time: the screen tries again from a FRESH PAGE —
 *  what fails in one page on WebKit (a Blob read back as nothing,
 *  ownedBlob.ts) or under memory pressure may pass in the next. Same message
 *  as the error it stands for. */
export class RenameItemFailed extends Error {
  constructor(readonly label: string, message: string) { super(message); }
}

/** Something that cannot be settled by trying again: two users hold the
 *  same data on this device. */
export class RenameConflict extends Error {
  constructor() { super('identity_rename_conflict'); }
}

export interface RenameRun {
  /** The version of the app running (updateService's APP_BUILD.build). */
  build: string;
  onProgress?: (done: number, total: number) => void;
  /** Another window of Cadence holds this user: asked to close it. */
  onWaitingForOtherWindows?: () => void;
  /** Overridable for tests. */
  freeSpace?: () => Promise<number | null>;
  /** Tests only: whether an item's value is dead (default: idbMove.deadBlobIn). */
  isDead?: (value: unknown) => Promise<boolean>;
  /** Tests only: called as each item is about to be moved, to simulate the page dying there. */
  faultAt?: (label: string) => void;
}

export type RenameOutcome = 'none' | 'done' | 'abandoned';

async function defaultFreeSpace(): Promise<number | null> {
  try {
    const e = await navigator.storage?.estimate?.();
    return e?.quota != null && e.usage != null ? e.quota - e.usage : null;
  } catch {
    return null;
  }
}

/** Runs, or resumes, the rename the journal names. Resolves 'none' with no
 *  journal, 'abandoned' when there is nothing left to rename (neither user
 *  exists any more, or the target appeared before anything moved), 'done'
 *  once committed — the old databases' deletion may still be pending
 *  (`finishRenameCleanup`). Throws RenameStuck, RenameNoSpace or
 *  RenameConflict for the screen to show; any other error was counted
 *  against the item or the run, and running again is the answer. */
export async function runRename(run: RenameRun): Promise<RenameOutcome> {
  const first = readRenameJournal();
  if (!first) return 'none';
  return withUserLock(first.from, run.onWaitingForOtherWindows, () => renameLocked(run));
}

const isQuotaError = (e: unknown) =>
  e instanceof DOMException && (e.name === 'QuotaExceededError' || /quota/i.test(e.message));

async function renameLocked(run: RenameRun): Promise<RenameOutcome> {
  // Read again under the lock: another window may have moved it on while this
  // one waited.
  const j = readRenameJournal();
  if (!j) return 'none';
  if (j.attemptsBuild !== run.build) { j.attempts = {}; j.attemptsBuild = run.build; }
  let current: string | null = null;
  /** `current` is an item of a database, being moved. */
  let currentIsItem = false;
  /** The item being dropped as dead, until its deletion is done. */
  let dropping: string | null = null;
  const bump = (label: string) => {
    currentIsItem = false;
    const n = (j.attempts[label] ?? 0) + 1;
    if (n > MAX_ATTEMPTS) throw new RenameStuck(label, j.lastError);
    j.attempts[label] = n;
    current = label;
    save(j);
  };
  const settle = (label: string) => {
    currentIsItem = false;
    delete j.attempts[label];
    // Progress made: the run as a whole is not stuck.
    delete j.attempts.run;
    current = null;
    save(j);
  };

  try {
    const users = await getAllUserIds();
    const hasFrom = users.includes(j.from);
    const hasTo = users.includes(j.to);
    if (!hasFrom) {
      // The record was renamed and the page died before the keys followed:
      // finish the commit. Neither: nothing left to rename.
      if (hasTo && j.phase === 'moving') { bump('commit'); commitKeys(j); return 'done'; }
      drop();
      return 'abandoned';
    }
    if (hasTo) {
      // The target became a user of this device in the meantime (a restore in
      // another tab). While nothing of this user is under its id, simply give
      // up: this user stays bound as it is (identityPolicy's 'duplicate').
      // Otherwise the two users' data are mixed in the target's databases:
      // not for a program to sort.
      if (j.phase === 'pending' || !(await anythingUnder(j.to))) { drop(); return 'abandoned'; }
      throw new RenameConflict();
    }

    bump('run');
    if (j.phase === 'pending') {
      // The target's keys, from an install wiped without its localStorage:
      // they would pass for this user's own sync bookkeeping.
      forgetUserKeys(j.to);
      j.phase = 'moving';
      save(j);
    }

    let left = 0;
    for (const name of databasesOf(j.from)) left += await countItems(name);
    if (j.total === undefined || j.total < left) { j.total = left; save(j); }
    const total = j.total;
    let moved = total - left;
    run.onProgress?.(moved, total);
    const freeSpace = run.freeSpace ?? defaultFreeSpace;

    const fromDbs = databasesOf(j.from);
    const toDbs = databasesOf(j.to);
    for (let i = 0; i < fromDbs.length; i++) {
      await moveDatabase(fromDbs[i]!, toDbs[i]!, {
        beforeItem: async (label, value) => {
          const bytes = blobBytes(value);
          if (bytes >= QUOTA_CHECK_FROM) {
            const free = await freeSpace();
            if (free !== null && free < bytes + QUOTA_MARGIN) throw new RenameNoSpace(bytes + QUOTA_MARGIN, free);
          }
          const isDead = run.isDead ?? deadBlobIn;
          if (j.dead?.includes(label)) {
            // Seen dead in an earlier page, and still: dropped (the header says
            // why), whatever tries it has spent — never the stuck screen. The
            // journal says so once the deletion is done (afterItem).
            if (await isDead(value)) { currentIsItem = false; dropping = label; return 'drop'; }
            j.dead = j.dead.filter(l => l !== label);
            save(j);
          }
          // Counted before anything is read: a page killed while reading an
          // hour of audio has spent a try, and three end on the stuck screen
          // rather than repeat at every start.
          bump(label);
          currentIsItem = true;
          run.faultAt?.(label);
          if (await isDead(value)) {
            (j.dead ??= []).push(label);
            save(j);
            throw new RenameItemFailed(label, `identity_rename_unreadable: ${label}`);
          }
        },
        afterItem: (label) => {
          if (label === dropping) {
            dropping = null;
            j.dead = j.dead?.filter(l => l !== label);
            console.warn(`[identity] dropped a dead item: ${label}`);
          }
          settle(label);   // saves
          run.onProgress?.(++moved, total);
        },
      });
    }
    await moveSnapshots(j.from, j.to,
      // Items too: each try from a fresh page, three and the stuck screen.
      label => { bump(label); currentIsItem = true; run.faultAt?.(label); },
      label => settle(label));

    // The commit.
    bump('commit');
    if (!(await renameUserRecord(j.from, j.to))) throw new Error('identity_rename_record_missing');
    commitKeys(j);
    return 'done';
  } catch (e) {
    const noSpace = e instanceof RenameNoSpace || isQuotaError(e);
    try {
      if (noSpace) {
        // Waiting for space is not a failed try, of the run or of the item
        // the browser refused room for.
        if (j.attempts.run) j.attempts.run--;
        if (current && current !== 'run' && j.attempts[current]) j.attempts[current]!--;
        save(j);
      } else if (!(e instanceof RenameStuck)) {
        j.lastError = e instanceof Error ? e.message : String(e);
        // Counted against its item: not against the run as well, or a
        // failing item met before any other moved in the round would stop the
        // run as « stuck » under the wrong name, before its own tries.
        if (currentIsItem) delete j.attempts.run;
        save(j);
      }
    } catch { /* the journal could not be written either: the error below is the one to tell */ }
    if (noSpace && !(e instanceof RenameNoSpace)) throw new RenameNoSpace(0, 0);
    if (currentIsItem && current && !noSpace && !(e instanceof RenameStuck)) {
      throw new RenameItemFailed(current, e instanceof Error ? e.message : String(e));
    }
    throw e;
  }
}

/** Anything of a user under id `id`: an item in one of its databases, or a
 *  snapshot. */
async function anythingUnder(id: string): Promise<boolean> {
  for (const name of databasesOf(id)) if (await countItems(name) > 0) return true;
  return (await listSnapshots(id)).length > 0;
}

/** Right after the record's transaction, in one synchronous block: the keys,
 *  the last-used id, the order; the old id on the cleanup list, the journal
 *  dropped. */
function commitKeys(j: RenameJournal): void {
  moveUserKeys(j.from, j.to);
  renameUserInOrder(j.from, j.to);
  const pending = readCleanup();
  if (!pending.includes(j.from)) pending.push(j.from);
  localStorage.setItem(CLEANUP_KEY, JSON.stringify(pending));
  drop();
}

/** The other ids under which user `id` has data on this device: the target
 *  of its rename under way. For the recovery screen, which reads them with
 *  the user's own. */
export function companionIds(id: string): string[] {
  const j = readRenameJournal();
  return j?.from === id ? [j.to] : [];
}

function readCleanup(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(CLEANUP_KEY) ?? '[]') as unknown;
    return Array.isArray(list) ? list.filter(isValidUserId) : [];
  } catch {
    return [];
  }
}

/** The old, emptied databases of committed renames deleted. Best-effort, at
 *  each start until done; never blocks anything. An old id that is a user
 *  again (it cannot be, but if it were) is left alone. */
export async function finishRenameCleanup(): Promise<void> {
  const pending = readCleanup();
  if (!pending.length) return;
  const users = new Set(await getAllUserIds().catch(() => [] as string[]));
  const left: string[] = [];
  for (const id of pending) {
    if (users.has(id)) continue;
    let all = true;
    for (const name of databasesOf(id)) {
      try {
        const outcome = await deleteIfEmptyAndFree(name);
        if (outcome === 'busy' || outcome === 'not-empty') all = false;
      } catch {
        all = false;
      }
    }
    if (!all) left.push(id);
  }
  if (left.length) localStorage.setItem(CLEANUP_KEY, JSON.stringify(left));
  else localStorage.removeItem(CLEANUP_KEY);
}

/** The two ids of a rename under way, for the recovery screen and for
 *  opening a user (main.ts): data may sit under either. */
export function renameInProgress(): { from: string; to: string } | null {
  const j = readRenameJournal();
  return j ? { from: j.from, to: j.to } : null;
}

// ── One window at a time ─────────────────────────────────────────────────────
// Every window that has a user open holds a SHARED lock named after them
// (`holdUserLock`, main.ts). The rename takes it EXCLUSIVELY: while another
// window of this version has the user open, it waits, and the screen asks for
// that window to be closed. Without Web Locks (old browsers), it goes ahead.

const lockName = (id: string) => `cadence-user-${id}`;

/** Takes this window's shared lock on user `id`, for the life of the page.
 *  False when it is not available — a rename of that user holds it, in
 *  another window of this version: the user must not be opened (its data are
 *  being moved). True without Web Locks, or when the request fails. */
export async function holdUserLock(id: string): Promise<boolean> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return true;
  return new Promise<boolean>(resolve => {
    locks.request(lockName(id), { mode: 'shared', ifAvailable: true }, lock => {
      resolve(lock !== null);
      // Held for the life of the page; released at once when not granted.
      return lock ? new Promise<void>(() => {}) : undefined;
    }).catch(() => resolve(true));
  });
}

async function withUserLock<T>(id: string, onWaiting: (() => void) | undefined, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return fn();
  let ran = false;
  let result: T | undefined;
  await locks.request(lockName(id), { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (!lock) return;
    ran = true;
    result = await fn();
  });
  if (ran) return result as T;
  onWaiting?.();
  return locks.request(lockName(id), { mode: 'exclusive' }, fn);
}
