import { idbConnection } from './idbConnection';
import type { AppState } from '../types';

// ── Safety-net snapshots ─────────────────────────────────────────────────────
// Before ANY operation that wholesale-replaces a copy of the user's data (the
// boot fast-forward, either button of the conflict modal, a backup imported),
// the side about to be destroyed is stashed here. This is the floor under
// every sync bug, found or not: nothing the sync layer does can be an
// irreversible loss any more.
//
// Deliberately its OWN IndexedDB database, not a new store in the main one:
// adding a store there means a version bump and an upgrade transaction across
// every deployed client — this must be a pure addition with zero migration
// risk. Also best-effort by construction: a failure to snapshot must never
// block or break the sync operation itself (a user with a full quota still
// gets to sync), so every entry point swallows its errors — and saveSnapshot
// says whether it wrote one, for the operations someone chose and can still
// call off.

const DB_NAME  = 'cadence-snapshots';
const STORE    = 'snapshots';
const KEEP_PER_USER = 5;
/** Asked for on 2026-09-29, for the space: a snapshot is a whole copy of the
 *  library, and a sync mistake shows itself within days, not months. */
const MAX_AGE_DAYS = 30;
const MAX_AGE_MS = MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

export type SnapshotReason = 'apply-drive' | 'conflict-keep-local' | 'conflict-use-drive' | 'import';

export interface SnapshotMeta {
  key: string;
  userId: string;
  ts: number;
  reason: SnapshotReason;
  cards: number;
  reviews: number;
  /** Approximate weight, measured like the Storage panel's data line (the
   *  state as JSON). Null only when it could not be measured. */
  bytes: number | null;
}

interface SnapshotRecord extends Omit<SnapshotMeta, 'key' | 'bytes'> {
  /** Written since 2026-09-29. Older records lack it and are measured when
   *  listed — see metaOf. */
  bytes?: number;
  state: AppState;
}

const db = idbConnection(DB_NAME, 1, {
  upgrade(d) { d.createObjectStore(STORE); },
});

export function countReviews(state: AppState): number {
  let n = 0;
  for (const w of Object.values(state.cardWorks ?? {})) n += w.history?.length ?? 0;
  return n;
}

function measure(state: AppState): number | null {
  try { return new Blob([JSON.stringify(state)]).size; } catch { return null; }
}

/** A record at a given key never changes (keys carry their timestamp and
 *  nothing rewrites a snapshot), so a size measured once stays true for the
 *  life of the page. Measured rather than written back into the record: a
 *  display figure is not worth touching the safety net for. */
const _measured = new Map<string, number | null>();

function metaOf(key: string, rec: SnapshotRecord): SnapshotMeta {
  let bytes = rec.bytes ?? null;
  if (rec.bytes === undefined) {
    if (!_measured.has(key)) _measured.set(key, measure(rec.state));
    bytes = _measured.get(key) ?? null;
  }
  return { key, userId: rec.userId, ts: rec.ts, reason: rec.reason, cards: rec.cards, reviews: rec.reviews, bytes };
}

/** Stash `state` as the about-to-be-lost side. Never throws — but callers
 *  should still `await` it, so the copy exists BEFORE the destruction runs.
 *  False when it could not be written: where a person is choosing, they are
 *  asked again. The older copies are not deleted to make room for it: on a
 *  device that is full, they could go without this one fitting all the same. */
export async function saveSnapshot(userId: string, reason: SnapshotReason, state: AppState): Promise<boolean> {
  let saved = false;
  try {
    const ts = Date.now();
    const rec: SnapshotRecord = {
      userId, ts, reason,
      cards: Object.keys(state.cards ?? {}).length,
      reviews: countReviews(state),
      bytes: measure(state) ?? undefined,
      // structuredClone: the live appState object must not end up shared with
      // a stored record that outlives it.
      state: structuredClone(state),
    };
    await db.put(STORE, rec, `${userId}:${ts}`);
    saved = true;
    // Prune beyond the ring size — oldest first (keys sort by ts within a user).
    const keys = (await db.getAllKeys(STORE) as string[])
      .filter(k => k.startsWith(`${userId}:`))
      .sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_PER_USER))) {
      await db.delete(STORE, k);
    }
    for (const k of expiredSnapshotKeys(keys, userId, ts)) await db.delete(STORE, k);
  } catch (e) {
    console.warn('[snapshots] failed to save (continuing — snapshots are best-effort)', e);
  }
  return saved;
}

/** The keys of `userId`'s snapshots older than MAX_AGE_DAYS at `now`. Read off
 *  the key, which carries the timestamp, so expiring costs no record reads.
 *
 *  A key whose date cannot be read is never expired: not knowing a snapshot's
 *  age is no reason to delete it. One dated in the future (a clock put back
 *  since) is not expired either — it will be, in its own time. */
export function expiredSnapshotKeys(keys: string[], userId: string, now: number): string[] {
  const prefix = `${userId}:`;
  return keys.filter(k => {
    if (!k.startsWith(prefix)) return false;
    // Digits only: Number('') is 0, which would date an empty suffix to 1970.
    const rest = k.slice(prefix.length);
    return /^\d+$/.test(rest) && now - Number(rest) > MAX_AGE_MS;
  });
}

/** Drops `userId`'s expired snapshots. Only ever called for a user who has just
 *  been opened — never from the recovery screen, and never for a snapshot whose
 *  owner is gone from this device: those are what the recovery screen is for,
 *  and the one place age must not decide. Best-effort. */
export async function pruneExpiredSnapshots(userId: string): Promise<number> {
  try {
    const expired = expiredSnapshotKeys(await db.getAllKeys(STORE) as string[], userId, Date.now());
    for (const k of expired) { await db.delete(STORE, k); _measured.delete(k); }
    return expired.length;
  } catch (e) {
    console.warn('[snapshots] could not expire old snapshots', e);
    return 0;
  }
}

/** Every stored state of `userId`'s snapshots — and, unlike the rest of this
 *  file, it THROWS when it cannot read them. For the callers that delete
 *  things a snapshot might still need: to them "no snapshot" and "could not
 *  look" call for opposite answers, and the lenient readers above return an
 *  empty list for both.
 *
 *  One at a time, and to be read that way: each is a whole copy of the
 *  library, and five of them held together is what a phone cannot afford. */
export async function* snapshotStates(userId: string): AsyncGenerator<AppState> {
  const keys = (await db.getAllKeys(STORE) as string[]).filter(k => k.startsWith(`${userId}:`));
  for (const key of keys) {
    const rec = await db.get(STORE, key) as SnapshotRecord | undefined;
    if (rec?.state) yield rec.state;
  }
}

/** Newest first. Metadata only — the full state is fetched on demand. */
export async function listSnapshots(userId: string): Promise<SnapshotMeta[]> {
  try {
    const keys = (await db.getAllKeys(STORE) as string[]).filter(k => k.startsWith(`${userId}:`)).sort().reverse();
    const out: SnapshotMeta[] = [];
    for (const key of keys) {
      const rec = await db.get(STORE, key) as SnapshotRecord | undefined;
      if (rec) out.push(metaOf(key, rec));
    }
    return out;
  } catch {
    return [];
  }
}

/** Every snapshot on this device, newest first, regardless of whether the
 *  user it belongs to still exists.
 *
 *  That last part is the point (added 2026-09-09). `listSnapshots` filters by
 *  a user id, which is fine in Settings — you are logged in, so the user is
 *  there by definition. The recovery screen is the opposite case: it exists
 *  for the device where the user store came back EMPTY, and a snapshot keyed
 *  to a user who no longer appears anywhere would then be invisible in the
 *  one place it could still save someone. */
export async function listAllSnapshots(): Promise<SnapshotMeta[]> {
  try {
    const keys = (await db.getAllKeys(STORE) as string[]).slice().sort().reverse();
    const out: SnapshotMeta[] = [];
    for (const key of keys) {
      const rec = await db.get(STORE, key) as SnapshotRecord | undefined;
      if (rec) out.push(metaOf(key, rec));
    }
    return out;
  } catch {
    return [];
  }
}

export async function getSnapshotState(key: string): Promise<AppState | null> {
  try {
    const rec = await db.get(STORE, key) as SnapshotRecord | undefined;
    return rec?.state ?? null;
  } catch {
    return null;
  }
}

/** One snapshot, by hand, from Settings. Unlike everything else in this file it
 *  reports failure: the person asked for the space back and has to know when
 *  they did not get it. */
export async function deleteSnapshot(key: string): Promise<void> {
  await db.delete(STORE, key);
  _measured.delete(key);
}

export async function clearSnapshotsForUser(userId: string): Promise<void> {
  try {
    const keys = (await db.getAllKeys(STORE) as string[]).filter(k => k.startsWith(`${userId}:`));
    for (const k of keys) await db.delete(STORE, k);
  } catch { /* best-effort */ }
}

/** `from`'s snapshots given to `to` (identityRename.ts), one at a time: each
 *  is written under its new key before its old one goes, so an interruption
 *  anywhere leaves every snapshot under one key or the other. Unlike the rest
 *  of this file it THROWS: the rename must not report done over a snapshot it
 *  could not move. `beforeItem` counts the attempt, `afterItem` the progress. */
export async function moveSnapshots(
  from: string, to: string, beforeItem: (label: string) => void, afterItem: (label: string) => void,
): Promise<void> {
  const keys = (await db.getAllKeys(STORE) as string[]).filter(k => k.startsWith(`${from}:`));
  for (const key of keys) {
    beforeItem(`snapshot/${key}`);
    const rec = await db.get(STORE, key) as SnapshotRecord | undefined;
    if (!rec) continue;
    // `rec.state.id` keeps the old id, deliberately: a restore goes through
    // applyExternalData, which puts the current user's id in its place.
    await db.put(STORE, { ...rec, userId: to }, `${to}:${key.slice(from.length + 1)}`);
    await db.delete(STORE, key);
    _measured.delete(key);
    afterItem(`snapshot/${key}`);
  }
}
