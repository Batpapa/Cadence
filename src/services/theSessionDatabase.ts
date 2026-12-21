// ── database.json, read on the device (2026-12-21) ───────────────────────────
// The one file of TheSession's tunes the deploy publishes beside the app
// (scripts/thesession-database.mjs, which says what is in it and why). Read
// here, for everything a device keeps of TheSession: the offline copy
// (theSessionOffline.ts), the tune-name and alias indexes (tuneIndexDb.ts),
// the recognition index (session/recognition/theSessionIndex.ts). The two
// indexes were built from tunes.json's and aliases.json's rows, and still are:
// the rows are given back from this file (databaseTuneRows, databaseAliasRows)
// so that what they keep does not change by one byte.
//
// Nothing here but plain data: read in workers.

/** The format this code reads (scripts/thesession-database.mjs's
 *  DATABASE_FORMAT). Another one is refused: what was kept stays. */
const DATABASE_FORMAT = 1;

/** [id, mode, abc, username, date, popularity, composer, meter] — as
 *  tunes.json writes each (the ABC with its line breaks), popularity counted
 *  for this tune only. */
export type DatabaseSetting = [id: number, mode: string, abc: string, username: string, date: string, popularity: number, composer: string, meter: string];

export interface DatabaseTune {
  id: number;
  /** As tunes.json writes it, in catalogue order ("Kesh, The"). */
  name: string;
  type: string;
  /** tune_popularity.json's count; null when it does not list the tune
   *  (fewer than 10 tunebooks). */
  tunebooks: number | null;
  /** aliases.json's, in its order, as written ("Tulla, The"). */
  aliases: string[];
  settings: DatabaseSetting[];
}

export interface TheSessionDatabase {
  format: number;
  tunes: DatabaseTune[];
}

const isSetting = (s: unknown): s is DatabaseSetting =>
  Array.isArray(s) && s.length >= 8 && typeof s[0] === 'number'
  && [1, 2, 3, 4, 6, 7].every(i => typeof s[i] === 'string') && typeof s[5] === 'number';

const isTune = (t: unknown): t is DatabaseTune => {
  if (typeof t !== 'object' || t === null) return false;
  const r = t as Record<string, unknown>;
  return typeof r['id'] === 'number' && typeof r['name'] === 'string' && typeof r['type'] === 'string'
    && (r['tunebooks'] === null || typeof r['tunebooks'] === 'number')
    && Array.isArray(r['aliases']) && r['aliases'].every(a => typeof a === 'string')
    && Array.isArray(r['settings']) && r['settings'].every(isSetting);
};

/** database.json, parsed, checked whole before anything is made of it: a file
 *  of another format, or not this file at all, throws — and replaces nothing. */
export function readDatabase(json: unknown): DatabaseTune[] {
  const db = json as Partial<TheSessionDatabase> | null;
  if (typeof db !== 'object' || db === null || !Array.isArray(db.tunes)) throw new Error('Not Cadence\'s database.json');
  if (db.format !== DATABASE_FORMAT) throw new Error(`database.json of format ${String(db.format)}, not ${DATABASE_FORMAT}`);
  if (db.tunes.length === 0 || !db.tunes.every(isTune)) throw new Error('database.json: not the tunes it should hold');
  return db.tunes;
}

/** A row of tunes.json, as the file was made from: every field a reader of it
 *  read. */
export interface DumpTuneRow {
  tune_id: string; setting_id: string; name: string; type: string; meter: string;
  mode: string; abc: string; date: string; username: string; composer: string;
}

/** The rows of tunes.json the file was made from, each once, in their order —
 *  the fields the indexes read. */
export function databaseTuneRows(tunes: readonly DatabaseTune[]): DumpTuneRow[] {
  const out: DumpTuneRow[] = [];
  for (const t of tunes) {
    const tune_id = String(t.id);
    for (const [id, mode, abc, username, date, , composer, meter] of t.settings) {
      out.push({ tune_id, setting_id: String(id), name: t.name, type: t.type, meter, mode, abc, date, username, composer });
    }
  }
  return out;
}

/** The rows of aliases.json, those of the tunes the file holds, in their order. */
export function databaseAliasRows(tunes: readonly DatabaseTune[]): Array<{ tune_id: string; alias: string }> {
  const out: Array<{ tune_id: string; alias: string }> = [];
  for (const t of tunes) for (const alias of t.aliases) out.push({ tune_id: String(t.id), alias });
  return out;
}
