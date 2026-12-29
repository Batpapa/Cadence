import { kvDelete, kvGet, kvSet } from '../db';
import { cardVersionHashOf, isCardId } from './cardIndex';
import { indexOfId, indexedId, localIdOf } from './indexedId';
import { carriedSettingOf, externalIndexOf, indexStorageKey, type ExternalIndexDescriptor } from './externalIndex';
import { aliasesFileData, indexFileData, withAliases, type IndexFileSetting } from './indexFile';
import { readableUrl } from '../../services/driveLink';
import { HttpError, NetworkFailure, RequestTimeoutError } from '../../services/networkErrors';

// ── A downloaded index: fetch + IndexedDB cache + ABC strip ──────────────────
// Every index in FolkFriend's format (externalIndex.ts) but TheSession's, which
// is built on the device (theSessionIndex.ts, since 2026-12-18) and kept the
// same way, the way FolkFriend's own app keeps TheSession's: downloaded once,
// kept in IndexedDB, used from there at once, and downloaded again in the
// background when its version (if it says one) is far enough behind. ABC
// strings are stripped before the index goes to WASM (loading large strings
// into WASM memory is slow and matching only uses `contour`); they are kept in
// a JS-side map for display.

interface IndexSetting extends IndexFileSetting {
  /** The index it comes from, once merged (ffWorker.ts). */
  source?: string;
}

/** A setting's contour made from its ABC (abcContour.ts's settingContour),
 *  null when nothing can be played of it. */
export type ContourOf = (s: IndexFileSetting) => string | null;
/** What makes them, got ready only when a file needs it — the recognition
 *  worker's, which fetches the reader's WebAssembly then; without one, a
 *  setting the file gave no contour stays without. */
export type ContourMaker = () => Promise<ContourOf>;

export interface TuneIndexData {
  /** Passed to FolkFriendWASM.load_index_from_json_obj (abc fields emptied). */
  indexData: { settings: Record<string, IndexSetting>; aliases: Record<string, string[]> };
  /** settingId → ABC string, kept JS-side. */
  abcStrings: Record<string, string>;
}

interface IndexMeta { v: number }

/** What is kept beside an index built on the device (theSessionIndex.ts),
 *  under its meta key. */
export interface BuiltIndexMeta {
  /** What the copy kept was built from — absent while none has been:
   *  TheSession-data's commit of each file (empty when it could not be
   *  told; since 2026-12-21, those database.json was made of), the reader's
   *  version (abcContour.ts's ABC_READER_VERSION), and when (ms), which tells
   *  one build from the next. */
  built?: { tunes: string; aliases: string; reader: number; at: number };
  /** The day (a day number, as `today`) from which a newer copy is looked
   *  for again. */
  nextCheck: number;
  /** The reader version `nextCheck` was set under: another one looks again
   *  at once (its contours are to be made again). */
  checkedBy?: number;
}

/** Where an index's version is kept, beside it (BuiltIndexMeta for one built
 *  on the device). */
export const indexMetaKey = (d: ExternalIndexDescriptor) => `${indexStorageKey(d)}Meta`;
const metaKey = indexMetaKey;

/** This device's copy of an index: under its key, or, while none is there
 *  yet, under the key one was kept under before (legacyStorageKey). */
async function keptIndex(d: ExternalIndexDescriptor): Promise<TuneIndexData | undefined> {
  return (await kvGet<TuneIndexData>(indexStorageKey(d)))
    ?? (d.legacyStorageKey ? await kvGet<TuneIndexData>(d.legacyStorageKey) : undefined);
}

/** The cards' contours, by the hash of their ABC (cardIndex.ts): kept from one
 *  recognition to the next, so only versions added or edited since are
 *  converted again. A new key whenever the reading changes, every version
 *  converted again once: 'cardContours' (abc2midi, ornaments kept),
 *  'cardContours2' (abc2midi, ornaments out, 2026-12-17), 'cardContours3'
 *  (Cadence's reader, abcContour.ts, 2026-12-18: an `R: hornpipe` read with
 *  one note in two, `G>F` without its F, nothing of a tune without its X: or
 *  K:), this one since 2026-12-29. */
export const KV_CARD_CONTOURS = 'cardContours4';
/** The caches before, deleted when a recognition starts (ffWorker.ts).
 *  LEGACY until 2027-06-17 — the cards' contours kept under 'cardContours', not written since 2026-12-17 (535ec86): this key and its delete in ffWorker.ts. */
export const KV_CARD_CONTOURS_ABC2MIDI_ORNAMENTS = 'cardContours';
/** LEGACY until 2027-06-18 — the cards' contours made by abc2midi under 'cardContours2', not written since 2026-12-18 (535ec86): this key and its delete in ffWorker.ts. */
export const KV_CARD_CONTOURS_ABC2MIDI = 'cardContours2';
/** LEGACY until 2027-06-29 — the cards' contours under 'cardContours3', their hornpipes swung, not written since 2026-12-29 (after b140dfa): this key and its delete in ffWorker.ts. */
export const KV_CARD_CONTOURS_SWUNG = 'cardContours3';

/** What a recognition is doing before it can start, step by step — said rather
 *  than one "loading" line, which, once the cards came in (2026-11-16), could
 *  last long enough to look stuck (the user, 2026-11-16). `index`: the name of
 *  the downloaded index it is about (ExternalIndexDescriptor.name). */
export type IndexProgress =
  /** The engine itself (WASM), before any index. */
  | { phase: 'engine' }
  /** A downloaded index: downloaded the first time, then made ready. */
  | { phase: 'downloading'; index: string; loadedBytes: number }
  | { phase: 'processing'; index: string }
  /** A downloaded index, read off this device. */
  | { phase: 'loading'; index: string }
  /** The indexes searched, merged, going into the engine (ffWorker.ts). */
  | { phase: 'merging' }
  /** The tune cards' ABC, read (cardIndexSource.ts): `done` of `total` files
   *  and links. */
  | { phase: 'cards'; done: number; total: number }
  /** Versions converted to contours: the cards' new since the last
   *  recognition (ffWorker.ts's mergeCardIndex), or, with `index`, those a
   *  downloaded index gave without (indexFile.ts) — for TheSession's, built
   *  here, those new or changed since its last build (theSessionIndex.ts). */
  | { phase: 'contours'; index?: string; done: number; total: number };

/** How long the index may go without a byte — the first one included —
 *  before the download is given up (2026-12-06: a GitHub that never answered
 *  left « Index TheSession : chargement… » for good, and a live recording
 *  waiting on it). A pause, not a total: TheSession's is ~8 MB on a slow line. */
const INDEX_STALL_MS = 30_000;

/** A fetch given up after `ms` without progress; `touch` pushes it back. */
function stallGuard(ms: number): { signal: AbortSignal; touch: () => void; stop: () => void } {
  const ctrl = new AbortController();
  let timer = setTimeout(() => ctrl.abort(), ms);
  return {
    signal: ctrl.signal,
    touch: () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), ms); },
    stop: () => clearTimeout(timer),
  };
}

async function fetchMeta(d: ExternalIndexDescriptor): Promise<IndexMeta | null> {
  if (!d.metaUrl) return null;
  const guard = stallGuard(INDEX_STALL_MS);
  try {
    const res = await fetch(readableUrl(d.metaUrl), { signal: guard.signal });
    if (!res.ok) return null;
    return await res.json() as IndexMeta;
  } catch {
    return null;
  } finally {
    guard.stop();
  }
}

/** An index's file of names (aliasesUrl). Its failure is the index's: a copy
 *  kept without its names would keep them missing until its next refresh. */
async function fetchAliases(url: string, guard: ReturnType<typeof stallGuard>): Promise<Record<string, string[]>> {
  guard.touch();
  // A Drive link read through Drive's API (driveLink.ts), as the index's.
  const res = await fetch(readableUrl(url), { signal: guard.signal });
  if (!res.ok) throw new HttpError(res.status, `Tune names download failed: ${res.status}`);
  let json: unknown;
  try { json = await res.json(); } catch { throw new NetworkFailure('not_json'); }
  return aliasesFileData(json);
}

async function fetchIndex(d: ExternalIndexDescriptor, onProgress?: (p: IndexProgress) => void, contours?: ContourMaker): Promise<TuneIndexData> {
  const guard = stallGuard(INDEX_STALL_MS);
  try {
    return await readIndex(d, guard, onProgress, contours);
  } catch (e) {
    // Given up for silence: a timeout, said as such — not the AbortError a
    // cancel would be.
    if (guard.signal.aborted) throw new RequestTimeoutError();
    throw e;
  } finally {
    guard.stop();
  }
}

async function readIndex(d: ExternalIndexDescriptor, guard: ReturnType<typeof stallGuard>, onProgress?: (p: IndexProgress) => void, contours?: ContourMaker): Promise<TuneIndexData> {
  // A public Google Drive link read through Drive's API (driveLink.ts): Drive's
  // own addresses cannot be read by a page.
  const res = await fetch(readableUrl(d.url), { signal: guard.signal });
  if (!res.ok) throw new HttpError(res.status, `Tune index download failed (${d.id}): ${res.status}`);
  if (!res.body) throw new NetworkFailure(`Tune index download failed (${d.id}): no body`);

  // No total shown: `Content-Length` here is the gzip-COMPRESSED transfer
  // size (raw.githubusercontent.com compresses this response), while
  // `loadedBytes` below accumulates DECOMPRESSED bytes off the auto-inflated
  // fetch stream — the two are on different scales (measured 2026-08-24:
  // ~8MB compressed header vs ~33MB actual decompressed payload). Showing
  // that header as "of N MB" is actively misleading, not just imprecise, so
  // only the live downloaded count is displayed (see indexProgressText).
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    guard.touch();
    chunks.push(value);
    loadedBytes += value.length;
    onProgress?.({ phase: 'downloading', index: d.name, loadedBytes });
  }
  onProgress?.({ phase: 'processing', index: d.name });

  const buf = new Uint8Array(loadedBytes);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  // No JSON: a Wi-Fi login page answered in the server's place — the network.
  let json: unknown;
  try { json = JSON.parse(new TextDecoder().decode(buf)); }
  catch { throw new NetworkFailure('not_json'); }
  // Every field filled; a file holding no setting is not an index.
  const indexData: TuneIndexData['indexData'] | null = indexFileData(json);
  if (!indexData) throw new Error(`Not a tune index (${d.id}): no settings`);
  // The names apart, when the index keeps them in a file of their own.
  if (d.aliasesUrl) indexData.aliases = withAliases(indexData.aliases, await fetchAliases(d.aliasesUrl, guard));
  if (contours && Object.values(indexData.settings).some(s => !s.contour && s.abc)) {
    makeContours(d, indexData.settings, await contours(), onProgress);
  }

  // Strip ABC out of the payload destined for WASM; keep a JS-side map.
  const abcStrings: Record<string, string> = {};
  for (const settingId in indexData.settings) {
    abcStrings[settingId] = indexData.settings[settingId]!.abc;
    indexData.settings[settingId]!.abc = '';
  }
  return { indexData, abcStrings };
}

/** The contours a file left out (indexFile.ts), made from the ABC once, when
 *  the index is downloaded, and kept with it. One left empty when nothing can
 *  be played of its ABC: the engine then never matches it. */
function makeContours(d: ExternalIndexDescriptor, settings: Record<string, IndexSetting>, contourOf: ContourOf, onProgress?: (p: IndexProgress) => void): void {
  const missing = Object.values(settings).filter(s => !s.contour && s.abc);
  let done = 0, saidAt = 0;
  for (const s of missing) {
    s.contour = contourOf(s) ?? '';
    done++;
    if (Date.now() - saidAt >= 150 || done === missing.length) {
      saidAt = Date.now();
      onProgress?.({ phase: 'contours', index: d.name, done, total: missing.length });
    }
  }
}

/** Today, as a number of days: the version of a copy an index says none for. */
const today = () => Math.floor(Date.now() / 86_400_000);

/**
 * Returns an index, downloading it on first use (progress reported), from this
 * device's copy afterwards. A refresh is kicked off in the background, for
 * next time, when the copy is `maxAgeDays` behind the version the index says
 * — or, for an index that says none, `maxAgeDays` old. `contours`: what makes
 * the contours a file leaves out (the worker's).
 */
export async function loadExternalIndex(d: ExternalIndexDescriptor, onProgress?: (p: IndexProgress) => void, contours?: ContourMaker): Promise<TuneIndexData> {
  onProgress?.({ phase: 'loading', index: d.name });
  const cached = await kvGet<TuneIndexData>(indexStorageKey(d));

  if (cached) {
    void refreshIfStale(d, contours);
    return cached;
  }

  const downloaded = await fetchIndex(d, onProgress, contours);
  try {
    await kvSet(indexStorageKey(d), downloaded);
    const meta = d.metaUrl ? await fetchMeta(d) : { v: today() };
    if (meta) await kvSet(metaKey(d), meta);
  } catch (e) {
    // Not stored (the device's storage full, refused): used for this
    // recognition all the same, as TheSession's is (theSessionIndex.ts) —
    // thrown, it stopped the recognition whole, every other index included.
    console.warn(`[index] ${d.id} could not be kept on this device`, e);
  }
  return downloaded;
}

/** An index as the merged index names it (indexedId.ts): every setting and
 *  tune id prefixed with the index's, each setting tagged with `source` when
 *  one is given. A new object — the copy kept keeps the index's own ids, which
 *  the page's lookups below read. */
export function prefixedIndex(data: TuneIndexData['indexData'], index: string, source?: string): TuneIndexData['indexData'] {
  const settings: Record<string, IndexSetting> = {};
  for (const id in data.settings) {
    const s = data.settings[id]!;
    settings[indexedId(index, id)] = { ...s, tune_id: indexedId(index, s.tune_id), ...(source ? { source } : {}) };
  }
  const aliases: Record<string, string[]> = {};
  for (const id in data.aliases) aliases[indexedId(index, id)] = data.aliases[id]!;
  return { settings, aliases };
}

/** This device's copy of an index, gone — the user removed the index. Its
 *  scores no longer show (a detection keeps its title). */
export async function forgetExternalIndex(d: ExternalIndexDescriptor): Promise<void> {
  await kvDelete(indexStorageKey(d));
  await kvDelete(metaKey(d));
  lookups.delete(d.id);
  tuneLists.delete(d.id);
}

// ── Tunes by name (main thread) ──────────────────────────────────────────────
// An index added from a link searched by name when a tune is named by hand
// (ManualTunePick.tsx, 2026-12-07): its tunes off the copy this device keeps —
// none before a recognition has downloaded it.

export interface IndexTune {
  /** As the merged index names it ("bede:1"). */
  tuneId: string;
  /** Its first name in the index; the others, searched too. */
  name: string;
  aliases: string[];
  /** The setting a tune named by hand points at: its first, in the index's
   *  order (numbers in order, then the others). */
  settingId: string;
  dance: string;
  meter: string;
  mode: string;
}

const tuneLists = new Map<string, Promise<IndexTune[]>>();

const numberFirst = (a: string, b: string): number => {
  const x = Number(a), y = Number(b);
  if (Number.isFinite(x) && Number.isFinite(y)) return x - y;
  if (Number.isFinite(x) !== Number.isFinite(y)) return Number.isFinite(x) ? -1 : 1;
  return a.localeCompare(b);
};

/** The named tunes of a downloaded index, read once a page; empty while this
 *  device keeps no copy of it. A tune without a name cannot be searched for. */
export function indexTunes(d: ExternalIndexDescriptor): Promise<IndexTune[]> {
  let list = tuneLists.get(d.id);
  if (!list) {
    list = (async () => {
      const cached = await keptIndex(d).catch(() => undefined);
      if (!cached) return [];
      const first = new Map<string, string>();
      for (const id of Object.keys(cached.indexData.settings).sort(numberFirst)) {
        const tune = cached.indexData.settings[id]!.tune_id;
        if (!first.has(tune)) first.set(tune, id);
      }
      const out: IndexTune[] = [];
      for (const [tune, setting] of first) {
        const [name, ...aliases] = cached.indexData.aliases[tune] ?? [];
        if (!name) continue;
        const s = cached.indexData.settings[setting]!;
        out.push({ tuneId: indexedId(d.id, tune), name, aliases, settingId: indexedId(d.id, setting), dance: s.dance, meter: s.meter, mode: s.mode });
      }
      return out;
    })();
    tuneLists.set(d.id, list);
  }
  return list;
}

async function refreshIfStale(d: ExternalIndexDescriptor, contours?: ContourMaker): Promise<void> {
  if (d.maxAgeDays === undefined) return;
  try {
    const local = await kvGet<IndexMeta>(metaKey(d)) ?? { v: 0 };
    // Versions are day numbers (TheSession's upstream, or the day the copy was
    // made): the difference is an age in days.
    const remote = d.metaUrl ? await fetchMeta(d) : { v: today() };
    if (!remote) return;
    if (remote.v - local.v < d.maxAgeDays) return;
    const downloaded = await fetchIndex(d, undefined, contours);
    await kvSet(indexStorageKey(d), downloaded);
    await kvSet(metaKey(d), remote);
  } catch {
    // Offline or transient failure — cached copy stays in use.
  }
}

// ── Setting ABC lookup (main thread) ──────────────────────────────────────────
// A downloaded index holds the ABC of every setting. Loaded lazily on first
// request (a few seconds for TheSession's ~55k settings), then kept as a
// compact map — the full index object is released for GC. One per index.

export interface SettingAbcMeta {
  abc: string;
  meter: string;
  mode: string;  // e.g. "Dmajor", "Edorian"
  dance: string; // reel, jig, …
  /** The ABC's `L:`, when the index says one other than 1/8 (indexFile.ts). */
  unit?: string;
  /** The tune, as the merged index names it (indexedId.ts): "thesession:55".
   *  FolkFriend's ids are TheSession's own, not remapped (verified: index
   *  setting ids and tune_ids match TheSession's /tunes/{id} API 1:1). For a
   *  card's version (cardIndex.ts, `card:` setting id): the tune the card is,
   *  or `card:<id>`. */
  tune_id: string;
}

interface AbcLookup {
  promise: Promise<Map<string, SettingAbcMeta> | null> | null;
  map: Map<string, SettingAbcMeta> | null;
  /** Which copy `map` was read off (copyStamp). */
  stamp: string;
  looks: number;
  rereading: boolean;
}
const lookups = new Map<string, AbcLookup>();
const lookupOf = (index: string): AbcLookup => {
  let l = lookups.get(index);
  if (!l) lookups.set(index, l = { promise: null, map: null, stamp: '', looks: 0, rereading: false });
  return l;
};

/** Which copy of an index this device keeps, off its small meta alone: the
 *  build it is, or its version. Not the whole meta, whose `nextCheck` moves
 *  with the copy unchanged. */
async function copyStamp(d: ExternalIndexDescriptor): Promise<string> {
  const meta = await kvGet<Partial<BuiltIndexMeta & IndexMeta>>(metaKey(d));
  return String(meta?.built?.at ?? meta?.v ?? '');
}

async function readAbcMap(d: ExternalIndexDescriptor): Promise<{ map: Map<string, SettingAbcMeta>; stamp: string } | null> {
  // Read before the copy, as it is written after it: a copy replaced in
  // between is read once more, never taken for the new one.
  const stamp = await copyStamp(d);
  const cached = await keptIndex(d);
  if (!cached) return null;
  const map = new Map<string, SettingAbcMeta>();
  for (const id in cached.indexData.settings) {
    const s = cached.indexData.settings[id]!;
    // Keyed as the copy kept (the index's own ids), named as the merged
    // index names them.
    map.set(id, { abc: cached.abcStrings[id] ?? '', meter: s.meter, mode: s.mode, dance: s.dance, ...(s.unit ? { unit: s.unit } : {}), tune_id: indexedId(d.id, s.tune_id) });
  }
  return { map, stamp };
}

/** An absent index is NOT kept: only the recognition worker downloads it, and
 *  a device that received its analyses through Drive has never run one. Kept,
 *  that absence greyed every score button until the app restarted, even after
 *  a recognition had brought the index in (seen 2026-10-29 after a reinstall).
 *  So the next call looks again — a missing key costs IndexedDB next to
 *  nothing. */
export function getSettingAbcMeta(settingId: string): Promise<SettingAbcMeta | null> {
  if (isCardId(settingId)) return cardSettingResolver ? cardSettingResolver.load(settingId) : Promise.resolve(null);
  const d = externalIndexOf(indexOfId(settingId));
  if (!d) return Promise.resolve(carriedMeta(settingId));
  const l = lookupOf(d.id);
  if (!l.promise) {
    const look = ++l.looks;
    // Neither an absence nor a failed read is kept — unless a newer look has
    // started meanwhile (noteTuneIndexCached).
    const letGo = () => { if (look === l.looks) l.promise = null; };
    l.promise = readAbcMap(d).then(read => {
      if (!read) { letGo(); return null; }
      l.map = read.map;
      l.stamp = read.stamp;
      return read.map;
    }, (e: unknown) => { letGo(); throw e; });
  }
  return l.promise.then(map => map?.get(localIdOf(settingId)) ?? carriedMeta(settingId));
}

/** A setting as a received analysis carries it (externalIndex.ts's
 *  carriedSettingOf): what stands in for an index this device has no copy of. */
function carriedMeta(settingId: string): SettingAbcMeta | null {
  const s = carriedSettingOf(settingId);
  return s ? { abc: s.abc, meter: s.meter, mode: s.mode, dance: s.dance, ...(s.unit ? { unit: s.unit } : {}), tune_id: s.tune_id } : null;
}

const indexCachedListeners = new Set<() => void>();

/** A table already loaded, read again if its copy has been replaced since: a
 *  build of TheSession's index, the refresh of an added one. The old table
 *  answers until the new one is read — and stays if it cannot be. */
async function rereadIfReplaced(d: ExternalIndexDescriptor, l: AbcLookup): Promise<void> {
  if (l.rereading) return;
  l.rereading = true;
  try {
    if (await copyStamp(d) === l.stamp) return;
    const read = await readAbcMap(d);
    if (!read) return;
    l.map = read.map;
    l.stamp = read.stamp;
    l.promise = Promise.resolve(read.map);
    for (const listener of indexCachedListeners) listener();
  } catch { /* looked at again next time */ } finally {
    l.rereading = false;
  }
}

/** Main thread, from recognitionClient.ts: the worker is ready, so the indexes
 *  it searched are in IndexedDB now; and from theSessionRebuild.ts, once a new
 *  build is. Whatever found one missing is told to look again, and a table
 *  whose copy was replaced is read again. */
export function noteTuneIndexCached(): void {
  // The lists of tunes are read again (indexTunes): a copy may have come, or
  // been refreshed, since.
  tuneLists.clear();
  let again = false;
  for (const [id, l] of lookups) {
    if (l.map) {
      const d = externalIndexOf(id);
      if (d) void rereadIfReplaced(d, l);
      continue;
    }
    l.promise = null;
    again = true;
  }
  if (!again && lookups.size > 0) return;
  for (const listener of indexCachedListeners) listener();
}

/** Called back by noteTuneIndexCached; returns the unsubscribe, effect-style. */
export function onTuneIndexCached(listener: () => void): () => void {
  indexCachedListeners.add(listener);
  return () => { indexCachedListeners.delete(listener); };
}

/** The contour of one setting — one symbol per quaver, repeats unfolded — for
 *  score following (scoreFollow.ts, in its worker), where it competes with
 *  the drawn score. Not kept with the ABC map: TheSession's ~55k contours
 *  would add ~11 MB to a map every score preview loads, for a feature that
 *  needs one at a time. Read from the copy kept the first time — TheSession's
 *  whole 34 MB has to come out of IndexedDB for it, most of a second, several
 *  on a phone — then kept under a key of its own, a few hundred bytes, so a
 *  tune followed again starts at once. Of an index downloaded, a contour
 *  belongs to its setting for good: the index's refresh does not touch it; of
 *  TheSession's, built here, until its next build (BuiltContour). Null when
 *  the index is not kept here or does not hold the setting.
 *
 *  Keyed by the merged index's setting id since 2026-12-07 ("thesession:…"):
 *  the few kept before under TheSession's bare number are left, unread. */
const KV_CONTOUR = (settingId: string) => `tuneContour:${settingId}`;
/** For an index built on the device (theSessionIndex.ts), a contour kept
 *  with the build it was read off (BuiltIndexMeta's `at`): a build makes
 *  contours again — a new reader, an ABC edited on TheSession — so one kept
 *  from another build is read again. */
interface BuiltContour { contour: string; of: string }
/** The build a built index's contours are kept with now: its `at`, or, while
 *  none has been built, the copy of before (keptIndex's legacy key), whose
 *  contours were kept as bare strings. */
const LEGACY_BUILD = 'legacy';
async function currentBuild(d: ExternalIndexDescriptor): Promise<string> {
  const built = (await kvGet<BuiltIndexMeta>(metaKey(d)))?.built;
  return built ? String(built.at) : LEGACY_BUILD;
}
export async function getSettingContour(settingId: string): Promise<string | null> {
  // A card's version: its contour is in the cards' cache, under its ABC's hash.
  const hash = cardVersionHashOf(settingId);
  if (hash) return (await kvGet<Record<string, string>>(KV_CARD_CONTOURS))?.[hash] || null;
  const d = externalIndexOf(indexOfId(settingId));
  if (!d) return null;
  const build = d.build ? await currentBuild(d) : null;
  const kept = await kvGet<string | BuiltContour>(KV_CONTOUR(settingId));
  // LEGACY until 2027-06-18 — TheSession's contours kept as bare strings (FolkFriend's, off its build of the index), not written since 2026-12-18 (535ec86): their reading while that copy is the one kept (LEGACY_BUILD).
  if (typeof kept === 'string' && kept && (build === null || build === LEGACY_BUILD)) return kept;
  if (typeof kept === 'object' && kept.of === build && kept.contour) return kept.contour;
  const cached = await keptIndex(d);
  const contour = cached?.indexData.settings[localIdOf(settingId)]?.contour || null;
  const value: string | BuiltContour | null = !contour ? null
    : build === null || build === LEGACY_BUILD ? contour : { contour, of: build };
  if (value) await kvSet(KV_CONTOUR(settingId), value).catch(() => { /* a cache, nothing lost */ });
  return contour;
}

/** Synchronous lookup once the map is loaded — undefined while still loading.
 *  Lets UI that re-renders often draw the final state immediately (no flash). */
export function getSettingAbcMetaSync(settingId: string): SettingAbcMeta | null | undefined {
  if (isCardId(settingId)) return cardSettingResolver ? cardSettingResolver.now(settingId) : null;
  const d = externalIndexOf(indexOfId(settingId));
  if (!d) return carriedMeta(settingId);
  const map = lookups.get(d.id)?.map;
  if (!map) return undefined;
  return map.get(localIdOf(settingId)) ?? carriedMeta(settingId);
}

// ── A card's version (cardIndex.ts) ──────────────────────────────────────────
// Its ABC is on the card, not in the index. Read by the page, which has the
// cards: it installs the reader here (cardIndexSource.ts) rather than this file
// importing the app's state, since the recognition worker loads this file too.
// Without one — the worker, the standalone pages — a card's version is unknown.

interface CardSettingResolver {
  /** From what the page already holds; null when it would have to fetch. */
  now(settingId: string): SettingAbcMeta | null;
  /** Fetching the card's file if it must (an attachment kept out of the state). */
  load(settingId: string): Promise<SettingAbcMeta | null>;
}

let cardSettingResolver: CardSettingResolver | null = null;

export function setCardSettingResolver(resolver: CardSettingResolver): void {
  cardSettingResolver = resolver;
}
