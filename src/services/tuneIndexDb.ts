import { openDB, type IDBPDatabase } from 'idb';

// ── TheSession tune-name index IndexedDB ──────────────────────────────────────
// Separate database from the main Cadence user DB, the sessions DB, and the
// trending DB — holds a compact, tune-level (deduped from per-setting rows)
// index of adactio/TheSession-data's json/tunes.json, used to search by name
// locally instead of hitting TheSession's own (much lower quality)
// /tunes/search API. Single KV store, same minimal shape as the other
// feature-specific DBs (trending/db.ts, session/db.ts). Written since
// 2026-12-21 by the sync of TheSession's data (theSessionOffline.ts), from
// database.json's rows (theSessionDatabase.ts), as it was from tunes.json's.

const DB_NAME = 'cadence-tune-name-index';
const DB_VERSION = 1;
const KV_STORE = 'kv';
const DB_KEY = 'tuneNameIndex';

export interface LocalTune {
  id: number;
  name: string;
  type: string;
  meter: string;
  mode: string;
}

export interface TuneNameIndexDb {
  /** The export it was made from: the published database.json's sha (the
   *  commit of json/tunes.json when built from it, the same sha) — the sync
   *  compares against this (theSessionOffline.ts). Null until the first sync. */
  commitSha: string | null;
  tunes: LocalTune[];
}

let _db: IDBPDatabase | null = null;

async function db(): Promise<IDBPDatabase> {
  if (_db) return _db;
  _db = await openDB(DB_NAME, DB_VERSION, {
    upgrade(d) {
      d.createObjectStore(KV_STORE);
    },
  });
  return _db;
}

/** A row of json/tunes.json, the fields this index keeps. */
export interface RawSettingEntry {
  tune_id: string;
  name: string;
  type: string;
  meter: string;
  mode: string;
}

/** One row per tune_id — first setting encountered wins (name/type/meter
 *  virtually never disagree between settings of the same tune; `mode`/key
 *  can differ, but this index isn't used for key-accurate lookups). Here, not
 *  in tuneNameIndexService.ts, since 2026-12-21: the offline copy's worker
 *  (theSessionOffline.ts) writes this index too, from the same rows. */
export function tunesFromDump(entries: RawSettingEntry[]): LocalTune[] {
  const byId = new Map<number, LocalTune>();
  for (const e of entries) {
    const id = parseInt(e.tune_id, 10);
    if (Number.isNaN(id) || byId.has(id)) continue;
    byId.set(id, { id, name: e.name, type: e.type, meter: e.meter, mode: e.mode });
  }
  return [...byId.values()];
}

export function emptyTuneNameIndexDb(): TuneNameIndexDb {
  return { commitSha: null, tunes: [] };
}

export async function loadTuneNameIndexDb(): Promise<TuneNameIndexDb> {
  const stored = await (await db()).get(KV_STORE, DB_KEY) as TuneNameIndexDb | undefined;
  return stored ?? emptyTuneNameIndexDb();
}

export async function saveTuneNameIndexDb(value: TuneNameIndexDb): Promise<void> {
  await (await db()).put(KV_STORE, value, DB_KEY);
}

// ── Aliases ──────────────────────────────────────────────────────────────────
// Same database and store, its own key, its own SHA: json/aliases.json was a
// separate file upstream, fetched apart. Written with the names since
// 2026-12-21, from the same database.json, under the same SHA.

const ALIAS_KEY = 'tuneAliasIndex';

export interface TuneAliasIndexDb {
  commitSha: string | null;
  /** tune id → its aliases, as fetched (catalogue order, "Tulla, The"). */
  aliases: Record<string, string[]>;
}

/** A row of json/aliases.json. */
export interface RawAliasEntry { tune_id: string; alias: string }

/** Every row kept, in upstream order: duplicates and spelling variants are
 *  what a misspelled query lands on. */
export function aliasesFromDump(rows: RawAliasEntry[]): Record<string, string[]> {
  const aliases: Record<string, string[]> = {};
  for (const r of rows) {
    if (!r.tune_id || !r.alias) continue;
    (aliases[r.tune_id] ??= []).push(r.alias);
  }
  return aliases;
}

export async function loadTuneAliasIndexDb(): Promise<TuneAliasIndexDb> {
  const stored = await (await db()).get(KV_STORE, ALIAS_KEY) as TuneAliasIndexDb | undefined;
  return stored ?? { commitSha: null, aliases: {} };
}

export async function saveTuneAliasIndexDb(value: TuneAliasIndexDb): Promise<void> {
  await (await db()).put(KV_STORE, value, ALIAS_KEY);
}
