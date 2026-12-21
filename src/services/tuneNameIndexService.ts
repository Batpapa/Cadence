import { loadTuneNameIndexDb, loadTuneAliasIndexDb, type LocalTune } from './tuneIndexDb';
import { rankByRelevance } from './nameSearch';
import { normalizeDisplayName } from './tuneDisplayName';
import { ensureTheSessionData, theSessionNamesReady } from './theSessionOfflineSync';

// ── Local TheSession tune-name search ─────────────────────────────────────────
// TheSession's names, searched on the device rather than with TheSession's own
// /tunes/search, whose matching the user found unreliable. Kept since
// 2026-12-21 by the sync of TheSession's data (theSessionOffline.ts), in a
// worker, from database.json — one file the deploy publishes beside the app,
// for this index, the aliases', the offline copy and the recognition index.
// Read here from IndexedDB (tuneIndexDb.ts), where it was downloaded by this
// module itself before, from tunes.json, and from TheSession-data's
// repository when the published copy could not be read: no more (the user,
// 2026-12-21).
//
// Stored as tunes.json writes the names ("Kesh, The"), one row per tune (the
// first setting's name, type, meter and mode), under the export it was made
// from. Kept as it is for a tab once read; brought up to date in the
// background, and read again once it is (refreshFromStore).

let _memoryIndex: LocalTune[] | null = null;
let _inFlight: Promise<LocalTune[]> | null = null;

/** TheSession-data's tunes.json carries raw library-catalog names ("Kesh,
 *  The") like tune_popularity.json does (see trendingService.ts) — normalized
 *  here, once, right before the index is memoized: `stored.tunes` is a
 *  straight mirror of upstream, keyed off the export it came from, and
 *  normalizing only at construction time would leave an already-stored
 *  device's names stuck in catalog order indefinitely. Once per tab lifetime
 *  (`_memoryIndex` is memoized), not once per keystroke in
 *  searchLocalTuneIndex. */
function normalizeTunes(tunes: LocalTune[]): LocalTune[] {
  return tunes.map(t => ({ ...t, name: normalizeDisplayName(t.name) }));
}

/** Once the sync stored the names, what it stored read again, when it is of
 *  another export than what this tab holds. */
function refreshFromStore(namesSha: string | null): void {
  void theSessionNamesReady().then(async () => {
    try {
      const names = await loadTuneNameIndexDb();
      if (names.tunes.length > 0 && names.commitSha !== namesSha) {
        _memoryIndex = normalizeTunes(names.tunes);
        buildLookup(_memoryIndex);
      }
      const aliases = await loadTuneAliasIndexDb();
      if (_aliasMemory && Object.keys(aliases.aliases).length > 0 && aliases.commitSha !== _aliasSha) {
        _aliasMemory = aliasMap(aliases.aliases);
        _aliasSha = aliases.commitSha;
      }
    } catch {
      // Storage refused: the names read before stand.
    }
  });
}

/** The names: those kept on the device, at once — the sync brings them up to
 *  date behind; waited for only when there are none (a first visit), and
 *  then a failure when it could not bring any. */
async function loadNames(): Promise<LocalTune[]> {
  let stored = await loadTuneNameIndexDb();
  if (stored.tunes.length === 0) {
    await theSessionNamesReady();
    stored = await loadTuneNameIndexDb();
    if (stored.tunes.length === 0) throw new Error('No TheSession tune names on this device, and none could be had');
  }
  refreshFromStore(stored.commitSha);
  return normalizeTunes(stored.tunes);
}

/** The local tune-name index, for where TheSession is a source of cards (the
 *  sync it may start brings TheSession's data up to date, the offline copy
 *  with it). Safe to call repeatedly/concurrently — in-flight and completed
 *  results are both cached in memory for the life of the tab. */
export function ensureTuneNameIndex(): Promise<LocalTune[]> {
  if (_memoryIndex) return Promise.resolve(_memoryIndex);
  if (!_inFlight) {
    // The by-id lookup is rebuilt on the way out, so a screen that asked for
    // the index because it had none gets the real names as soon as it lands.
    _inFlight = loadNames()
      .then(tunes => { _memoryIndex = tunes; buildLookup(tunes); return tunes; })
      .finally(() => { _inFlight = null; });
  }
  return _inFlight;
}

// ── Looking one name up, for the recogniser's sake ───────────────────────────
// FolkFriend's recognition index (folkfriend-non-user-data.json), which
// Cadence downloaded until 2026-12-18, held its names ENTIRELY in lower case —
// measured on the real file, 0 capitals across its 46 867 aliases — because
// it is a search index and matching ignores case. So a tune imported from
// TheSession reads "McGoldrick's" while the same tune recognised from a
// recording reads "mcgoldrick's": every detection written before keeps that
// title. The index built on the device since (theSessionIndex.ts) names tunes
// as TheSession writes them; the name looked up here stays the current one,
// whatever the detection was given when it was written.
//
// THIS index has the real names, keyed by the same TheSession tune id, so the
// answer is a lookup rather than a reconstruction. Guessing the capitals from
// the letters was tried and rejected (2026-09-10): the rules that get
// "McGoldrick's" right are the rules that get someone else's name wrong, and
// they would need revisiting forever.
//
// The lookup itself never downloads anything: this is a nicety on a screen
// nobody opened to search for a tune. It reads what is already stored, and
// where nothing is the recogniser's own name stands. The names are brought by
// the sync of TheSession's data (theSessionOfflineSync.ts) — when the app
// opens, from the search, and from the analyser when the device has none
// (tuneNames.ts) — only for a user who has TheSession as a source of cards.

let _nameById: Map<number, string> | null = null;
let _cacheLoad: Promise<boolean> | null = null;

function buildLookup(tunes: LocalTune[]): void {
  _nameById = new Map(tunes.map(t => [t.id, t.name]));
}

/** Reads the already-stored index into a lookup, once, WITHOUT downloading.
 *  Resolves to whether this device actually had one — the caller decides
 *  whether an absent index is worth fetching. */
export function primeCachedTuneNames(): Promise<boolean> {
  if (_nameById) return Promise.resolve(_nameById.size > 0);
  if (!_cacheLoad) {
    _cacheLoad = (async () => {
      try {
        buildLookup(_memoryIndex ?? normalizeTunes((await loadTuneNameIndexDb()).tunes));
      } catch {
        // Storage refused: the lookup simply never answers.
        buildLookup([]);
      }
      return _nameById!.size > 0;
    })();
  }
  return _cacheLoad;
}

/** TheSession's own name for its tune number, or undefined when this device
 *  has no index cached (or the id is not in it — a tune added upstream since
 *  the last sync). Synchronous by design: it is called per rendered row. */
export function cachedTuneName(tuneId: number): string | undefined {
  return _nameById?.get(tuneId);
}

// ── Aliases, for searching ───────────────────────────────────────────────────
// TheSession's own /tunes/search matches aliases — "put the cake in the
// dresser" finds Cooley's. The local index that replaced it knew only main
// names, so that search had quietly stopped working here. Measured on the dump
// (2026-09-16): 94 % of the aliases of the 500 most popular tunes do not
// contain the tune's name, so no name search can reach them.
//
// Kept with the names by the sync (theSessionOffline.ts), from the same
// database.json; read apart from them, since the analyser, which only shows
// names, has no use for them.
//
// Aliases that cannot be had are not an error the search reports: names alone
// still search.

let _aliasMemory: Map<number, string[]> | null = null;
let _aliasSha: string | null = null;
let _aliasInFlight: Promise<Map<number, string[]>> | null = null;

function aliasMap(raw: Record<string, string[]>): Map<number, string[]> {
  const map = new Map<number, string[]>();
  for (const [id, list] of Object.entries(raw)) map.set(parseInt(id, 10), list.map(normalizeDisplayName));
  return map;
}

/** The aliases kept on the device (the sync keeps them with the names); when
 *  there are none, once the sync is over. */
async function loadAliases(): Promise<Map<number, string[]>> {
  let stored = await loadTuneAliasIndexDb();
  if (Object.keys(stored.aliases).length === 0) {
    await theSessionNamesReady();
    stored = await loadTuneAliasIndexDb();
    if (Object.keys(stored.aliases).length === 0) throw new Error('No TheSession aliases on this device');
  }
  _aliasSha = stored.commitSha;
  return aliasMap(stored.aliases);
}

function ensureTuneAliasIndex(): Promise<Map<number, string[]>> {
  if (_aliasMemory) return Promise.resolve(_aliasMemory);
  if (!_aliasInFlight) {
    _aliasInFlight = loadAliases()
      .then(map => { _aliasMemory = map; return map; })
      .finally(() => { _aliasInFlight = null; });
  }
  return _aliasInFlight;
}

export interface SearchableTune extends LocalTune {
  aliases?: string[];
}

let _searchable: { tunes: LocalTune[]; aliases: Map<number, string[]>; list: SearchableTune[] } | null = null;

/** The last search ran on names alone: the aliases could not be had (never
 *  stored here, and not downloadable now). A stale stored copy does not count
 *  — it is used in silence, as decided. */
let _aliasesUnavailable = false;

/** Whether an empty result might be an alias that could not be searched — so
 *  the search field says so rather than a bare « Aucun résultat » (2026-12-06). */
export function aliasesUnavailable(): boolean { return _aliasesUnavailable; }

/** The name index with each tune's aliases attached — what the tune search
 *  fields use. Resolves with names alone when the aliases cannot be had. */
export async function ensureTuneSearchIndex(): Promise<SearchableTune[]> {
  // Reset first: when the names themselves fail, the caller searches TheSession
  // instead, and an earlier search's answer must not speak for that one.
  _aliasesUnavailable = false;
  // Where TheSession is searched, its tunes are imported: a sync started here
  // brings the offline copy up to date with the names.
  const [tunes, aliases] = await Promise.all([
    ensureTuneNameIndex(),
    ensureTuneAliasIndex().catch(() => null),
  ]);
  void ensureTheSessionData();
  _aliasesUnavailable = !aliases;
  if (!aliases) return tunes;
  if (_searchable?.tunes !== tunes || _searchable.aliases !== aliases) {
    const list = tunes.map(t => {
      const a = aliases.get(t.id);
      return a ? { ...t, aliases: a } : t;
    });
    _searchable = { tunes, aliases, list };
  }
  return _searchable.list;
}

/** Local, offline-capable substring + relevance search over names and
 *  aliases — replaces hitting TheSession's own /tunes/search API, whose
 *  ranking/matching quality the user found unreliable in practice. `via` is
 *  the alias that found a tune, when its name did not.
 *
 *  Folds every name and alias on each search rather than once at load:
 *  measured at ~5 ms over 25 000 strings, behind a 300 ms debounce. */
export function searchLocalTuneIndex(tunes: SearchableTune[], query: string, limit = 30): Array<SearchableTune & { via?: string }> {
  if (!query.trim()) return [];
  return rankByRelevance(tunes, query)
    .slice(0, limit)
    .map(({ item, via }) => (via === undefined ? item : { ...item, via }));
}
