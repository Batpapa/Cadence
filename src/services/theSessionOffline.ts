import { openDB, type IDBPDatabase } from 'idb';
import { parsedJson, readPublishedData, readPublishedFile } from './theSessionData';
import { HttpError, NetworkFailure, RequestTimeoutError, FETCH_FAILURE } from './networkErrors';
import { zendSort } from './zendSort';
import { loadTuneNameIndexDb, saveTuneNameIndexDb, loadTuneAliasIndexDb, saveTuneAliasIndexDb, tunesFromDump, aliasesFromDump } from './tuneIndexDb';
import { readDatabase, databaseTuneRows, databaseAliasRows, type DatabaseTune } from './theSessionDatabase';
import type { TuneSetting } from './theSessionService';

// ── TheSession's tunes, kept on the device for when TheSession is out of reach
// (2026-12-21) ────────────────────────────────────────────────────────────────
// The request (a user, 2026-12-19): importing from TheSession should work with
// no connection. Searching already did (tuneNameIndexService.ts); fetching the
// tune itself did not. The user's rule: a card made from this copy must be the
// card the API would have made — no mark, no difference, only the week's lag of
// TheSession-data. So this copy answers exactly what
// /tunes/{id}?format=json&orderby=popular answers, and theSessionService.ts
// turns either answer into a tune by the same code. Only when TheSession cannot
// be reached, or withholds the tune (see fetchTuneById there): otherwise, the
// API, as ever.
//
// Made from database.json (theSessionDatabase.ts), which the deploy builds from
// TheSession-data's weekly export. Measured against the live API on 150 tunes
// (2026-12-21), field by field, then on 650 others card by card:
//
//  - name, type, the settings, their key, date and ABC, the aliases: identical,
//    once the dump's ways are undone — the name in catalogue order ("Kesh, The",
//    apiName), the ABC's line breaks and control characters (apiAbc);
//  - the ORDER of the settings: identical (130 tunes of 131, and the first
//    setting of all 650 others; every difference left was a count that moved
//    since the export). Not by a stable sort: see settingsInApiOrder;
//  - `tunebooks`: tune_popularity.json lists only tunes in 10 tunebooks or more
//    (11 399 tunes of 23 231 are missing). A missing one counts as
//    TUNEBOOKS_WHEN_ABSENT — the user's call (2026-12-21) — where the API gives
//    its true 0 to 9;
//  - the author of a setting: its name only (the dump has no member id), and
//    without the trailing space the API keeps on a few names;
//  - a tune the API withholds for legal reasons (451, thesession:5175) is in
//    the dump like any other: it is imported from here, online too — what
//    TheSession publishes in its data is to be had (the user, 2026-12-21).
//
// Kept up to date with the tune-name and alias indexes the search reads
// (syncTheSessionData): one reading of database.json for all three. A device
// that never opened the import screen online had no names, and a tune could
// not be found to be imported (a browser, 2026-12-21).
//
// Its own database: what it holds is TheSession's, rebuilt whenever the export
// changes, and nothing in it is the user's. Not in the tune-name index's
// (tuneIndexDb.ts): adding stores to it means raising its version on every
// device, an upgrade an older tab left open would hold up — and the names with
// it. Nor one value for everything, as the names are kept: a tune is read
// alone, not ~20 MB to find it.
//
// Nothing here but fetch and IndexedDB: kept up to date in a worker
// (theSessionOfflineWorker.ts, started by theSessionOfflineSync.ts), read on
// the page (theSessionService.ts).

const DB_NAME = 'cadence-thesession-offline';
const DB_VERSION = 1;
const TUNE_STORE = 'tunes';
const META_STORE = 'meta';
const META_KEY = 'meta';

/** The shape of what is stored. Raised when it changes: a copy of another
 *  format reads as none, and is built again. 2: database.json's tunes as they
 *  are (2026-12-21; 1 never left a development build). */
const FORMAT = 2;

/** `tunebooks` for a tune tune_popularity.json does not list: fewer than 10
 *  tunebooks, its exact number unknown here. 1, the user's call (2026-12-21):
 *  the importance such a tune gets anyway when the API says 0. */
export const TUNEBOOKS_WHEN_ABSENT = 1;

/** How long the published copy may stay silent before it is given up. */
const STALL_MS = 30_000;

interface OfflineMeta {
  format: number;
  /** The export it was made from: the published database.json's sha. */
  sha: string;
}

// ── Read back as the API would answer ────────────────────────────────────────
// What is stored is database.json's tune as it is: everything the API does to
// it is done on reading, so that a rule found wrong later is a change of code,
// not a copy to rebuild on every device.

/** The API's answer for a tune: what theSessionService.ts reads from
 *  /tunes/{id}?format=json&orderby=popular, the fields it uses. */
export interface TheSessionTuneAnswer {
  id: number;
  name: string;
  type: string;
  url: string;
  tunebooks: number;
  settings: TuneSetting[];
  aliases: string[];
}

/** PHP's trim(): the characters it takes off, and no others. */
const PHP_TRIM = /^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g;
const phpTrim = (s: string): string => s.replace(PHP_TRIM, '');

/** ASCII's control characters but the line breaks: the API takes them out of
 *  the ABC, wherever they are — measured on every one the dump has (tabs in 6
 *  settings, U+0014 in 19, U+007F in 1; 2026-12-21). U+2028 and U+009D, not
 *  ASCII, it leaves. */
const CONTROL = /[\x00-\x09\x0B\x0C\x0E-\x1F\x7F]/g;

/** A setting's ABC as the API writes it: without control characters, one line
 *  per line of the original, each trimmed, joined by "! " (which
 *  theSessionService.ts turns back into line breaks). Measured: 818 settings
 *  of 818 identical, and the 33 with a control character or a bare line feed. */
export function apiAbc(abc: string): string {
  return phpTrim(abc.replace(CONTROL, '')).split(/\r\n|\n|\r/).map(phpTrim).join('! ');
}

/** What the order of the settings is decided on. */
export interface OrderedSetting { id: number; date: string; popularity: number }

/** The settings in the API's `orderby=popular` order. The API sorts them with
 *  an ORDER BY in SQL (Jeremy, 2026-12-22), which leaves settings with the
 *  same popularity in an order nothing specifies — and the most common case
 *  of all is no popularity at all: 1 865 tunes have only 0s. What gives that
 *  order here is PHP's sort (zendSort.ts), starting from the API's default
 *  order — by date, which keeps a setting merged in from another tune where
 *  its date puts it — with a comparison that answers "after" for two equal
 *  counts. Found and checked against the live API (2026-12-21): a stable sort
 *  by count gets the order of 93 tunes of 131 right, this 130, and the first
 *  setting of all 131. An imitation that matches, not the API's own code. */
export function settingsInApiOrder<S extends OrderedSetting>(settings: readonly S[]): S[] {
  const byDate = [...settings].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  return zendSort(byDate, (a, b) => (a.popularity > b.popularity ? -1 : 1));
}

/** A tune's name as the API writes it: the dump's catalogue order turned round
 *  for ", The" only — the API leaves ", A" and ", An" where they are ("Clare
 *  Jig, A", checked on the live API, 2026-12-21), where normalizeDisplayName
 *  would move them too. Nothing trimmed: "Aberdeen , The" is "The Aberdeen "
 *  for the API, and "Father Kelly's Farewell " keeps its space (36 names of
 *  the dump, four checked). */
export function apiName(name: string): string {
  const m = /^(.+),\s*(the)$/i.exec(name);
  return m ? `${m[2]} ${m[1]}` : name;
}

/** An alias as the API writes it: turned round as a name is, but trimmed —
 *  "Capybara , The" is "The Capybara" there. */
export function apiAlias(alias: string): string {
  return apiName(alias.trim()).trim();
}

/** `tune` as the API would answer for it. */
export function offlineTuneAnswer(tune: DatabaseTune): TheSessionTuneAnswer {
  const url = `https://thesession.org/tunes/${tune.id}`;
  const settings = tune.settings.map(([id, mode, abc, username, date, popularity]) => ({ id, mode, abc, username, date, popularity }));
  return {
    id: tune.id,
    name: apiName(tune.name),
    type: tune.type,
    url,
    tunebooks: tune.tunebooks ?? TUNEBOOKS_WHEN_ABSENT,
    settings: settingsInApiOrder(settings).map(s => ({
      id: s.id,
      url: `${url}#setting${s.id}`,
      key: s.mode,
      abc: apiAbc(s.abc),
      member: { name: s.username },
      date: s.date,
    })),
    aliases: tune.aliases.map(apiAlias),
  };
}

// ── The database ─────────────────────────────────────────────────────────────

/** How long the copy may take to open or answer before an import gives up on
 *  it and reports TheSession's own failure: a database that never opens (a
 *  newer tab's upgrade waiting on this one) must not leave an import turning
 *  for good. Long enough for a read to wait out the copy being replaced — one
 *  transaction of ~23 000 records, a read held behind it until it commits:
 *  15 s, by precaution, for a slow phone (the user, 2026-12-21). */
const READ_TIMEOUT_MS = 15_000;

let _db: Promise<IDBPDatabase> | null = null;

function db(): Promise<IDBPDatabase> {
  _db ??= openDB(DB_NAME, DB_VERSION, {
    upgrade(d) {
      d.createObjectStore(TUNE_STORE);
      d.createObjectStore(META_STORE);
    },
    // A newer bundle in another tab wants to upgrade it: let go, the next
    // read opens it afresh (as db.ts does for the user's database).
    blocking() { void _db?.then(d => d.close()); _db = null; },
    // Closed under us (WebKit does): opened afresh next time.
    terminated() { _db = null; },
  }).catch((e: unknown) => { _db = null; throw e; });
  return _db;
}

async function storedMeta(): Promise<OfflineMeta | null> {
  const meta = await (await db()).get(META_STORE, META_KEY) as OfflineMeta | undefined;
  return meta?.format === FORMAT ? meta : null;
}

/** Records written before the next slice is queued: between two slices the
 *  thread gets the hand back — 23 231 records in one go held it ~130 ms on a
 *  desktop (2026-12-21), a phone several times that. A worker does not need
 *  it; the page, when no worker could be had, does. */
const PUT_SLICE = 1000;

/** A request's failure is the transaction's: said once, by `tx.done`, rather
 *  than once per record left unawaited. */
function quiet<T>(p: Promise<T>): Promise<T> { p.catch(() => {}); return p; }

/** Replaces the whole copy in one transaction: a copy is all of one export or
 *  the one before, never half of each — an abort (a full disk) keeps the old
 *  one whole. Awaiting a request of its own keeps the transaction alive
 *  across the slices. */
async function storeCopy(tunes: readonly DatabaseTune[], meta: OfflineMeta): Promise<void> {
  const tx = (await db()).transaction([TUNE_STORE, META_STORE], 'readwrite');
  try {
    const store = tx.objectStore(TUNE_STORE);
    let last: Promise<unknown> = quiet(store.clear());
    let n = 0;
    for (const tune of tunes) {
      last = quiet(store.put(tune, tune.id));
      if (++n % PUT_SLICE === 0) await last;
    }
    quiet(tx.objectStore(META_STORE).put(meta, META_KEY));
  } catch (e) {
    try { tx.abort(); } catch { /* already over */ }
    quiet(tx.done);
    throw e;
  }
  await tx.done;
}

async function readStoredTune(id: number): Promise<TheSessionTuneAnswer | null> {
  const tx = (await db()).transaction([TUNE_STORE, META_STORE], 'readonly');
  const [meta, tune] = await Promise.all([
    tx.objectStore(META_STORE).get(META_KEY) as Promise<OfflineMeta | undefined>,
    tx.objectStore(TUNE_STORE).get(id) as Promise<DatabaseTune | undefined>,
  ]);
  if (meta?.format !== FORMAT || !tune) return null;
  return offlineTuneAnswer(tune);
}

/** The API's answer for tune `id` from the copy kept here, or null when there
 *  is no copy (never built, of another format), the tune is not in it, or the
 *  copy cannot be read within READ_TIMEOUT_MS. Never rejects. */
export function readOfflineTune(id: number): Promise<TheSessionTuneAnswer | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
    readStoredTune(id).then(
      answer => { clearTimeout(timer); resolve(answer); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

// ── Keeping it up to date ────────────────────────────────────────────────────

/** Room the origin must have left for the copy to be built: ~20 MB once stored
 *  (measured 2026-12-21), and a wide margin — this is TheSession's data, in
 *  the origin that also holds the user's own (their recordings among it), and
 *  a disk filled by it would make THEIR writes fail. Unknown room: built. */
const ROOM_NEEDED_BYTES = 200 * 1024 * 1024;

async function roomForCopy(): Promise<boolean> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  const estimate = await storage?.estimate?.().catch(() => null);
  if (!estimate?.quota || estimate.usage === undefined) return true;
  return estimate.quota - estimate.usage >= ROOM_NEEDED_BYTES;
}

/** The thread's hand back, between two long steps — on the page when no
 *  worker could be had (theSessionOfflineSync.ts). */
const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

export type SyncOutcome = 'fresh' | 'built' | 'none';

/** Brings up to date, from the published database.json, the tune-name and
 *  alias indexes the search reads (tuneIndexDb.ts, in the format
 *  tuneNameIndexService.ts reads) and the copy: a look at meta.json, and the
 *  file only when something kept is of another export.
 *  'none': no published copy (or one of before database.json). The copy is
 *  left out when the origin has too little room; the names are not. Throws
 *  when the network, the server or the file failed; what was kept stays.
 *  `onNames`: once the names and aliases are as up to date as they will be —
 *  before the copy, ~23 000 records, is written: a first search waits for
 *  the names, not for the copy. */
export async function syncTheSessionData(onNames?: () => void): Promise<SyncOutcome> {
  const published = await readPublishedData(STALL_MS);
  if (!published) return 'none';
  const { sha, sources } = published.database;
  const [stored, names, aliases] = await Promise.all([
    storedMeta(),
    loadTuneNameIndexDb(),
    loadTuneAliasIndexDb(),
  ]);
  const copyDue = stored?.sha !== sha && await roomForCopy();
  // Each kept under the commit of the file it is made of (theSessionData.ts).
  const namesDue = names.tunes.length === 0 || names.commitSha !== sources.tunes;
  const aliasesDue = Object.keys(aliases.aliases).length === 0 || aliases.commitSha !== sources.aliases;
  if (!copyDue && !namesDue && !aliasesDue) { onNames?.(); return 'fresh'; }

  // Checked whole before anything is written: a broken file replaces nothing.
  const tunes = readDatabase(parsedJson(await readPublishedFile(published, 'database', STALL_MS)));
  await nextTask();
  if (namesDue) {
    await saveTuneNameIndexDb({ commitSha: sources.tunes, tunes: tunesFromDump(databaseTuneRows(tunes)) });
  }
  if (aliasesDue) {
    await saveTuneAliasIndexDb({ commitSha: sources.aliases, aliases: aliasesFromDump(databaseAliasRows(tunes)) });
  }
  onNames?.();
  if (copyDue) {
    await nextTask();
    await storeCopy(tunes, { format: FORMAT, sha });
  }
  return 'built';
}

/** Whether a failed sync is worth trying again soon: the network, or a server
 *  down or refusing for now. A file that does not read is not — it would be
 *  downloaded again for nothing. */
export function syncRetryable(e: unknown): boolean {
  if (e instanceof RequestTimeoutError || e instanceof NetworkFailure) return true;
  if (e instanceof HttpError) return e.status >= 500 || e.status === 429;
  return e instanceof TypeError && FETCH_FAILURE.test(e.message);
}
