import { kvGet, kvSet } from '../db';
import { TUNE_INDEX_URL, TUNE_INDEX_META_URL, INDEX_MAX_AGE_DAYS } from '../sessionConfig';
import { cardVersionHashOf, isCardId } from './cardIndex';
import { theSessionId, theSessionNumberOf } from './indexedId';
import { HttpError, NetworkFailure, RequestTimeoutError } from '../../services/networkErrors';

// ── FolkFriend tune index: fetch + IndexedDB cache + ABC strip ────────────────
// Mirrors the official app's strategy: cache in IndexedDB, load cached copy
// immediately, refresh in the background when the remote version is much newer.
// ABC strings are stripped before the index goes to WASM (loading large strings
// into WASM memory is slow and matching only uses `contour`); they are kept in
// a JS-side map for display.

interface IndexSetting {
  tune_id: string;
  meter: string;
  mode: string;
  abc: string;
  dance: string;
  contour: string;
  /** The index it comes from, once merged (ffWorker.ts). */
  source?: string;
}

export interface TuneIndexData {
  /** Passed to FolkFriendWASM.load_index_from_json_obj (abc fields emptied). */
  indexData: { settings: Record<string, IndexSetting>; aliases: Record<string, string[]> };
  /** settingId → ABC string, kept JS-side. */
  abcStrings: Record<string, string>;
}

interface IndexMeta { v: number }

const KV_INDEX = 'tuneIndex';
const KV_META = 'tuneIndexMeta';
/** The cards' contours, by the hash of their ABC (cardIndex.ts): kept from one
 *  recognition to the next, so only versions added or edited since are
 *  converted again. */
export const KV_CARD_CONTOURS = 'cardContours';

/** What a recognition is doing before it can start, step by step — said rather
 *  than one "loading" line, which, once the cards came in (2026-11-16), could
 *  last long enough to look stuck (the user, 2026-11-16). */
export type IndexProgress =
  /** The engine itself (WASM), before any index. */
  | { phase: 'engine' }
  /** TheSession's index: downloaded the first time, then made ready. */
  | { phase: 'downloading'; loadedBytes: number }
  | { phase: 'processing' }
  /** TheSession's index, read off this device. */
  | { phase: 'loading' }
  /** The indexes searched, merged, going into the engine (ffWorker.ts). */
  | { phase: 'merging' }
  /** The tune cards' ABC, read (cardIndexSource.ts): `done` of `total` files
   *  and links. */
  | { phase: 'cards'; done: number; total: number }
  /** The cards' versions new since the last recognition, converted to
   *  contours (ffWorker.ts's mergeCardIndex). */
  | { phase: 'contours'; done: number; total: number };

/** How long the index may go without a byte — the first one included —
 *  before the download is given up (2026-12-06: a GitHub that never answered
 *  left « Index TheSession : chargement… » for good, and a live recording
 *  waiting on it). A pause, not a total: the file is ~8 MB on a slow line. */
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

async function fetchMeta(): Promise<IndexMeta | null> {
  const guard = stallGuard(INDEX_STALL_MS);
  try {
    const res = await fetch(TUNE_INDEX_META_URL, { signal: guard.signal });
    if (!res.ok) return null;
    return await res.json() as IndexMeta;
  } catch {
    return null;
  } finally {
    guard.stop();
  }
}

async function fetchIndex(onProgress?: (p: IndexProgress) => void): Promise<TuneIndexData> {
  const guard = stallGuard(INDEX_STALL_MS);
  try {
    return await readIndex(guard, onProgress);
  } catch (e) {
    // Given up for silence: a timeout, said as such — not the AbortError a
    // cancel would be.
    if (guard.signal.aborted) throw new RequestTimeoutError();
    throw e;
  } finally {
    guard.stop();
  }
}

async function readIndex(guard: ReturnType<typeof stallGuard>, onProgress?: (p: IndexProgress) => void): Promise<TuneIndexData> {
  const res = await fetch(TUNE_INDEX_URL, { signal: guard.signal });
  if (!res.ok) throw new HttpError(res.status, `Tune index download failed: ${res.status}`);
  if (!res.body) throw new NetworkFailure('Tune index download failed: no body');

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
    onProgress?.({ phase: 'downloading', loadedBytes });
  }
  onProgress?.({ phase: 'processing' });

  const buf = new Uint8Array(loadedBytes);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  // No JSON: a Wi-Fi login page answered in GitHub's place — the network.
  let indexData: TuneIndexData['indexData'];
  try { indexData = JSON.parse(new TextDecoder().decode(buf)) as TuneIndexData['indexData']; }
  catch { throw new NetworkFailure('not_json'); }

  // Strip ABC out of the payload destined for WASM; keep a JS-side map.
  const abcStrings: Record<string, string> = {};
  for (const settingId in indexData.settings) {
    abcStrings[settingId] = indexData.settings[settingId]!.abc;
    indexData.settings[settingId]!.abc = '';
  }
  return { indexData, abcStrings };
}

/**
 * Returns the tune index, downloading it on first use (progress reported),
 * from cache afterwards. When the cached copy is INDEX_MAX_AGE_DAYS behind the
 * remote version, a refresh is kicked off in the background for next time.
 */
export async function loadTuneIndex(onProgress?: (p: IndexProgress) => void): Promise<TuneIndexData> {
  onProgress?.({ phase: 'loading' });
  const cached = await kvGet<TuneIndexData>(KV_INDEX);

  if (cached) {
    void refreshIfStale();
    return cached;
  }

  const downloaded = await fetchIndex(onProgress);
  await kvSet(KV_INDEX, downloaded);
  const meta = await fetchMeta();
  if (meta) await kvSet(KV_META, meta);
  return downloaded;
}

/** TheSession's index as the merged index names it (indexedId.ts): every
 *  setting and tune id prefixed "thesession:", each setting tagged with
 *  `source` when one is given. A new object — the cached index keeps
 *  TheSession's own ids, which the page's lookups below read. */
export function prefixedTheSessionIndex(data: TuneIndexData['indexData'], source?: string): TuneIndexData['indexData'] {
  const settings: Record<string, IndexSetting> = {};
  for (const id in data.settings) {
    const s = data.settings[id]!;
    settings[theSessionId(id)] = { ...s, tune_id: theSessionId(s.tune_id), ...(source ? { source } : {}) };
  }
  const aliases: Record<string, string[]> = {};
  for (const id in data.aliases) aliases[theSessionId(id)] = data.aliases[id]!;
  return { settings, aliases };
}

async function refreshIfStale(): Promise<void> {
  try {
    const remote = await fetchMeta();
    if (!remote) return;
    const local = await kvGet<IndexMeta>(KV_META) ?? { v: 0 };
    // Versions are day numbers upstream: the difference is an age in days.
    if (remote.v - local.v < INDEX_MAX_AGE_DAYS) return;
    const downloaded = await fetchIndex();
    await kvSet(KV_INDEX, downloaded);
    await kvSet(KV_META, remote);
  } catch {
    // Offline or transient failure — cached copy stays in use.
  }
}

// ── Setting ABC lookup (main thread) ──────────────────────────────────────────
// The cached index holds the ABC of every FolkFriend setting. Loaded lazily on
// first request (a few seconds for ~55k settings), then kept as a compact map —
// the full index object is released for GC.

export interface SettingAbcMeta {
  abc: string;
  meter: string;
  mode: string;  // e.g. "Dmajor", "Edorian"
  dance: string; // reel, jig, …
  /** The tune, as the merged index names it (indexedId.ts): "thesession:55"
   *  — FolkFriend's ids are TheSession's own, not remapped (verified: index
   *  setting ids and tune_ids match TheSession's /tunes/{id} API 1:1), so its
   *  number and the setting's build the exact-setting URL,
   *  /tunes/{tune}#setting{setting}. For a card's version (cardIndex.ts, `card:`
   *  setting id): the TheSession tune the card is, or `card:<guid>`. */
  tune_id: string;
}

let abcMetaPromise: Promise<Map<string, SettingAbcMeta> | null> | null = null;
let abcMetaMap: Map<string, SettingAbcMeta> | null = null;
let abcMetaLooks = 0;

/** An absent index is NOT kept: only the recognition worker downloads it, and
 *  a device that received its analyses through Drive has never run one. Kept,
 *  that absence greyed every score button until the app restarted, even after
 *  a recognition had brought the index in (seen 2026-10-29 after a reinstall).
 *  So the next call looks again — a missing key costs IndexedDB next to
 *  nothing. */
export function getSettingAbcMeta(settingId: string): Promise<SettingAbcMeta | null> {
  if (isCardId(settingId)) return cardSettingResolver ? cardSettingResolver.load(settingId) : Promise.resolve(null);
  const local = theSessionNumberOf(settingId);
  if (local === null) return Promise.resolve(null);
  if (!abcMetaPromise) {
    const look = ++abcMetaLooks;
    abcMetaPromise = (async () => {
      const cached = await kvGet<TuneIndexData>(KV_INDEX);
      if (!cached) {
        // Unless a newer look has started meanwhile (noteTuneIndexCached).
        if (look === abcMetaLooks) abcMetaPromise = null;
        return null;
      }
      const map = new Map<string, SettingAbcMeta>();
      for (const id in cached.indexData.settings) {
        const s = cached.indexData.settings[id]!;
        // Keyed as the cached index (TheSession's bare numbers), named as the
        // merged index names them.
        map.set(id, { abc: cached.abcStrings[id] ?? '', meter: s.meter, mode: s.mode, dance: s.dance, tune_id: theSessionId(s.tune_id) });
      }
      abcMetaMap = map;
      return map;
    })();
  }
  return abcMetaPromise.then(map => map?.get(String(local)) ?? null);
}

const indexCachedListeners = new Set<() => void>();

/** Main thread, from recognitionClient.ts: the worker is ready, so the index
 *  is in IndexedDB now. Whatever found it missing is told to look again. */
export function noteTuneIndexCached(): void {
  if (abcMetaMap) return;
  abcMetaPromise = null;
  for (const listener of indexCachedListeners) listener();
}

/** Called back by noteTuneIndexCached; returns the unsubscribe, effect-style. */
export function onTuneIndexCached(listener: () => void): () => void {
  indexCachedListeners.add(listener);
  return () => { indexCachedListeners.delete(listener); };
}

/** The contour of one setting — one symbol per quaver, repeats unfolded — for
 *  score following (scoreFollow.ts, in its worker), where it competes with
 *  the drawn score. Not kept with the ABC map: ~55k contours would add ~11 MB
 *  to a map every score preview loads, for a feature that needs one at a
 *  time. Read from the cached index the first time — the whole 34 MB has to
 *  come out of IndexedDB for it, most of a second, several on a phone — then
 *  kept under a key of its own, a few hundred bytes, so a tune followed again
 *  starts at once. A contour belongs to its setting for good: the index's
 *  refresh does not touch it. Null when the index is not cached or does not
 *  hold the setting. */
const KV_CONTOUR = (local: number) => `tuneContour:${local}`;
export async function getSettingContour(settingId: string): Promise<string | null> {
  // A card's version: its contour is in the cards' cache, under its ABC's hash.
  const hash = cardVersionHashOf(settingId);
  if (hash) return (await kvGet<Record<string, string>>(KV_CARD_CONTOURS))?.[hash] || null;
  // TheSession's, kept under its number (as before the ids had a prefix).
  const local = theSessionNumberOf(settingId);
  if (local === null) return null;
  const kept = await kvGet<string>(KV_CONTOUR(local));
  if (kept) return kept;
  const cached = await kvGet<TuneIndexData>(KV_INDEX);
  const contour = cached?.indexData.settings[String(local)]?.contour || null;
  if (contour) await kvSet(KV_CONTOUR(local), contour).catch(() => { /* a cache, nothing lost */ });
  return contour;
}

/** Synchronous lookup once the map is loaded — undefined while still loading.
 *  Lets UI that re-renders often draw the final state immediately (no flash). */
export function getSettingAbcMetaSync(settingId: string): SettingAbcMeta | null | undefined {
  if (isCardId(settingId)) return cardSettingResolver ? cardSettingResolver.now(settingId) : null;
  const local = theSessionNumberOf(settingId);
  if (local === null) return null;
  if (!abcMetaMap) return undefined;
  return abcMetaMap.get(String(local)) ?? null;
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
