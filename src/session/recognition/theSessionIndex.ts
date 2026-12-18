import { kvDelete, kvGet, kvSet } from '../db';
import { ABC_READER_VERSION } from './abcContour';
import { indexMetaKey, type BuiltIndexMeta, type ContourMaker, type IndexProgress, type TuneIndexData } from './indexStore';
import { indexStorageKey, type ExternalIndexDescriptor } from './externalIndex';
import { aliasesFileData, type IndexFileSetting } from './indexFile';
import { poolContours, poolSize } from './contourPool';
import { parsedJson, readPublishedData, readPublishedFile, readRepositoryFile, repositoryCommit, type PublishedData } from '../../services/theSessionData';

// ── TheSession's index, built on the device (2026-12-18) ─────────────────────
// Until 2026-12-18 Cadence downloaded FolkFriend's build of TheSession's tunes
// (Tom Wyllie's folkfriend-non-user-data.json, ~34 MB): its contours made by
// abc2midi with the ornaments, each setting's contour kept from its first ABC
// for good, its names in lower case. It is now built on the device, from
// TheSession-data's json/tunes.json and json/aliases.json, read
// from the copy the deploy publishes beside the app (theSessionData.ts):
//   - settings: every row of tunes.json — the same fields as FolkFriend's
//     index (tune_id, meter, mode, abc, composer, dance = the row's type) —
//     once each: tunes.json repeats a few rows word for word (17 on
//     2026-12-13), the first one kept; the contour made by Cadence's reader
//     (abcContour.ts) from the CURRENT ABC, as the cards' are;
//   - aliases: per tune, its name then its aliases, as TheSession writes them
//     (case and all, "Kesh, The"), each once. The external base's name is the
//     authority: it is put in natural order only where it is shown
//     (tuneDisplayName.ts), never here (the user, 2026-12-17).
// Built incrementally: a setting's contour is taken from the copy kept when
// its ABC, meter and mode are the same and the same reader made it
// (ABC_READER_VERSION) — a whole build, measured on a PC, is ~1.4 s of
// contours for 56 000 settings, plus reading ~25 MB of JSON; a phone may take
// ten times that.
//
// When (the user, 2026-12-18). A recognition starts at once on the copy kept
// — ours, or FolkFriend's build a device downloaded before (externalIndex.ts's
// legacyStorageKey) — and keeps it to its end: the index is never swapped
// under a running recognition, and nothing already analysed is analysed again
// (re-analysing stays the user's own act). Only a device with no copy at all
// builds one before its first recognition can start, in the recognition
// worker before `ready` (loadTheSessionIndex), its contours shared among the
// device's cores (contourPool.ts), the loading line saying each step
// (downloading, preparing, contours). Every other build is made in the
// background (rebuildTheSessionIndex), in a worker of its own
// (theSessionBuildWorker.ts), stored when whole and used from the next
// recognition on — started when the app opens, before an import or a
// re-analysis (which waits for it), after a live recording
// (theSessionRebuild.ts). A newer copy is looked for
// `maxAgeDays` (7) after the last look — TheSession-data exports once a week,
// and the deploy copies it every Monday — a look that failed the next day; a
// build is also due when the one kept is by another reader version, or is
// FolkFriend's.
//
// Failure. Nothing is stored before a build is whole: a build that fails (the
// network, a file that is no JSON) leaves the copy kept as it was, and is
// tried again the next day; one cut short (the page closed) at the next
// recognition. FolkFriend's build is deleted once ours is stored. Only a
// device with no copy reads TheSession-data's own repository (raw, then LFS
// media), the last resort: every download from it counts against its owner's
// LFS bandwidth, and it is ~25 MB uncompressed.

/** How long the published copy may go without a byte before it is given up:
 *  its meta.json, a few hundred bytes; and each file. */
const META_STALL_MS = 10_000;
const FILE_STALL_MS = 30_000;

/** A posted step's count, at most this often. */
const PROGRESS_EVERY_MS = 150;

/** Today, as a number of days. */
const today = () => Math.floor(Date.now() / 86_400_000);

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** An index built from tunes.json's and aliases.json's rows. `prev`: the copy
 *  kept, its contours made by this same reader — taken for every setting
 *  whose ABC, meter and mode did not change; the others made by `contours`
 *  (null: nothing can be played of it, kept empty, never matched) — shared
 *  among several workers with `pool`, when there are enough of them
 *  (contourPool.ts). Throws on a file that is not TheSession-data's. */
export async function buildTheSessionIndex(
  tunes: unknown, aliases: unknown, prev: TuneIndexData | undefined, contours: ContourMaker,
  onContours?: (done: number, total: number) => void, pool = false,
): Promise<{ data: TuneIndexData; made: number; kept: number }> {
  if (!Array.isArray(tunes) || tunes.length === 0) throw new Error('Not TheSession-data\'s tunes.json');
  if (!Array.isArray(aliases)) throw new Error('Not TheSession-data\'s aliases.json');
  const settings: Record<string, IndexFileSetting> = {};
  const abcStrings: Record<string, string> = {};
  const names = new Map<string, string>();
  const toMake: string[] = [];
  let kept = 0;
  for (const row of tunes) {
    if (typeof row !== 'object' || row === null) continue;
    const r = row as Record<string, unknown>;
    const id = str(r['setting_id']), tune = str(r['tune_id']);
    // the first of rows repeated word for word
    if (!id || !tune || Object.hasOwn(settings, id)) continue;
    const abc = str(r['abc']), meter = str(r['meter']), mode = str(r['mode']), composer = str(r['composer']);
    const name = str(r['name']);
    if (name && !names.has(tune)) names.set(tune, name);
    // ABC kept apart, as every index kept here (indexStore.ts): the engine
    // matches contours only.
    const s: IndexFileSetting = { tune_id: tune, meter, mode, abc: '', dance: str(r['type']), contour: '', ...(composer ? { composer } : {}) };
    abcStrings[id] = abc;
    const before = prev?.indexData.settings[id];
    if (before && prev!.abcStrings[id] === abc && before.meter === meter && before.mode === mode) {
      s.contour = before.contour;
      kept++;
    } else {
      toMake.push(id);
    }
    settings[id] = s;
  }
  if (Object.keys(settings).length === 0) throw new Error('Not TheSession-data\'s tunes.json: no settings');

  // The name, then the aliases as the file gives them, each once.
  const more = aliasesFileData(aliases);
  const tuneNames: Record<string, string[]> = {};
  for (const [tune, name] of names) {
    const list = [name];
    for (const alias of more[tune] ?? []) if (!list.includes(alias)) list.push(alias);
    tuneNames[tune] = list;
  }

  const finish = (): { data: TuneIndexData; made: number; kept: number } =>
    ({ data: { indexData: { settings, aliases: tuneNames }, abcStrings }, made: toMake.length, kept });
  // The reader's WebAssembly is not even fetched when every contour is kept.
  if (toMake.length === 0) return finish();
  let saidAt = 0;
  const say = (done: number) => {
    if (Date.now() - saidAt < PROGRESS_EVERY_MS && done !== toMake.length) return;
    saidAt = Date.now();
    onContours?.(done, toMake.length);
  };
  const size = pool ? poolSize(toMake.length) : 0;
  if (size > 0) {
    try {
      const made = await poolContours(toMake.map(id => ({ abc: abcStrings[id]!, meter: settings[id]!.meter, mode: settings[id]!.mode })), size, say);
      toMake.forEach((id, i) => { settings[id]!.contour = made[i] ?? ''; });
      return finish();
    } catch (e) {
      console.warn('[recognition] contours not shared among workers, made one after the other', e);
    }
  }
  const contourOf = await contours();
  let done = 0;
  for (const id of toMake) {
    const s = settings[id]!;
    s.contour = contourOf({ ...s, abc: abcStrings[id]! }) ?? '';
    // Posted from inside a synchronous loop: delivered all the same, the page
    // is not the one busy.
    say(++done);
  }
  return finish();
}

/** Where a build reads its two files, and what it is built from then. */
interface Source {
  tunes: (onBytes: (loaded: number) => void) => Promise<Uint8Array>;
  aliases: (onBytes: (loaded: number) => void) => Promise<Uint8Array>;
  /** TheSession-data's commits of the two files; empty when not known. */
  shas: () => Promise<{ tunes: string; aliases: string }>;
}

const publishedSource = (data: PublishedData): Source => ({
  tunes: onBytes => readPublishedFile(data, 'tunes', FILE_STALL_MS, onBytes),
  aliases: onBytes => readPublishedFile(data, 'aliases', FILE_STALL_MS, onBytes),
  shas: () => Promise.resolve({ tunes: data.tunes.sha, aliases: data.aliases.sha }),
});

const TUNES_PATH = 'json/tunes.json';
const ALIASES_PATH = 'json/aliases.json';

/** The last resort (see above). */
const repositorySource: Source = {
  tunes: onBytes => readRepositoryFile(TUNES_PATH, FILE_STALL_MS, onBytes),
  aliases: onBytes => readRepositoryFile(ALIASES_PATH, FILE_STALL_MS, onBytes),
  shas: async () => ({
    tunes: (await repositoryCommit(TUNES_PATH, META_STALL_MS)) ?? '',
    aliases: (await repositoryCommit(ALIASES_PATH, META_STALL_MS)) ?? '',
  }),
};

/** The copy of before, gone once one is built here, or whenever one is — a
 *  tab still on an older bundle may have downloaded it again. Resolves once
 *  both deletions are over, and never rejects: the build worker is ended as
 *  soon as it says it is done (theSessionRebuild.ts), and with it any
 *  transaction still open — left unawaited, 'tuneIndex' went and
 *  'tuneIndexMeta' stayed (seen on the user's device, 2026-12-18). */
async function dropLegacyCopy(d: ExternalIndexDescriptor): Promise<void> {
  if (!d.legacyStorageKey) return;
  await Promise.all([d.legacyStorageKey, `${d.legacyStorageKey}Meta`]
    .map(key => kvDelete(key).catch(() => { /* gone next time */ })));
}

/** A build from `source`, stored as a whole (the index, then what it was built
 *  from), the copy of before deleted. */
async function buildAndKeep(d: ExternalIndexDescriptor, source: Source, prev: TuneIndexData | undefined, nextCheck: number,
  contours: ContourMaker, onProgress?: (p: IndexProgress) => void, pool = false): Promise<TuneIndexData> {
  let tunesBytes = 0;
  let tunesFile: Uint8Array | null = await source.tunes(n => { tunesBytes = n; onProgress?.({ phase: 'downloading', index: d.name, loadedBytes: n }); });
  let aliasesFile: Uint8Array | null = await source.aliases(n => onProgress?.({ phase: 'downloading', index: d.name, loadedBytes: tunesBytes + n }));
  const built = await source.shas();
  onProgress?.({ phase: 'processing', index: d.name });
  // Each file's bytes let go once read: ~25 MB, on a phone.
  const tunes = parsedJson(tunesFile);
  tunesFile = null;
  const aliases = parsedJson(aliasesFile);
  aliasesFile = null;
  const { data } = await buildTheSessionIndex(tunes, aliases, prev, contours,
    (done, total) => onProgress?.({ phase: 'contours', index: d.name, done, total }), pool);
  try {
    await kvSet(indexStorageKey(d), data);
    const meta: BuiltIndexMeta = { built: { ...built, reader: ABC_READER_VERSION, at: Date.now() }, nextCheck, checkedBy: ABC_READER_VERSION };
    await kvSet(indexMetaKey(d), meta);
    await dropLegacyCopy(d);
  } catch {
    // Not stored (the device's storage full, refused): used for this
    // recognition all the same when it is the first, and built again tomorrow.
    const kept = await kvGet<BuiltIndexMeta>(indexMetaKey(d)).catch(() => undefined);
    await lookAgain(d, kept?.built, today() + 1);
  }
  return data;
}

/** Whether TheSession's copy kept wants a build: none of ours, or no look at
 *  the published copy yet by this reader version, or its next look come. */
function due(meta: BuiltIndexMeta | undefined, day: number): boolean {
  return !meta || meta.checkedBy !== ABC_READER_VERSION || day >= meta.nextCheck;
}

/** The same, read cheaply off the small keys alone (the page's, before it
 *  starts a build: theSessionRebuild.ts) — never for a device with no copy at
 *  all, whose first build is its first recognition's (loadTheSessionIndex):
 *  ours always has its meta beside it, FolkFriend's had its own. */
export async function theSessionBuildDue(d: ExternalIndexDescriptor): Promise<boolean> {
  const meta = await kvGet<BuiltIndexMeta>(indexMetaKey(d));
  if (meta) return due(meta, today());
  return d.legacyStorageKey !== undefined && (await kvGet(`${d.legacyStorageKey}Meta`)) !== undefined;
}

/** The next look at the published copy, kept with what the copy kept was
 *  built from. */
async function lookAgain(d: ExternalIndexDescriptor, built: BuiltIndexMeta['built'], nextCheck: number): Promise<void> {
  const meta: BuiltIndexMeta = { ...(built ? { built } : {}), nextCheck, checkedBy: ABC_READER_VERSION };
  await kvSet(indexMetaKey(d), meta).catch(() => { /* looked at again sooner */ });
}

/**
 * TheSession's index for a recognition about to start, in the recognition
 * worker: the copy kept, at once, whatever its age, or FolkFriend's build of
 * before while there is none of ours (a newer one is the background's:
 * theSessionRebuild.ts). Built here, the recognition waiting, only on a
 * device with neither; throws when that build fails.
 */
export async function loadTheSessionIndex(d: ExternalIndexDescriptor, onProgress?: (p: IndexProgress) => void, contours?: ContourMaker): Promise<TuneIndexData> {
  onProgress?.({ phase: 'loading', index: d.name });
  const [stored, meta] = await Promise.all([
    kvGet<TuneIndexData>(indexStorageKey(d)),
    kvGet<BuiltIndexMeta>(indexMetaKey(d)),
  ]);
  const day = today();
  if (stored) {
    // FolkFriend's build, if a tab still on an older bundle downloaded it again
    // (not waited for: the recognition worker outlives it, and the
    // recognition need not wait)
    if (meta?.built) void dropLegacyCopy(d);
    return stored;
  }
  const legacy = d.legacyStorageKey ? await kvGet<TuneIndexData>(d.legacyStorageKey) : undefined;
  if (legacy) return legacy;

  // Nothing on this device: built now, the published copy first.
  if (!contours) throw new Error('No TheSession index on this device, and nothing to build one with');
  let published: PublishedData | null = null;
  try {
    published = await readPublishedData(META_STALL_MS);
  } catch {
    // the network, or the server: the repository then
  }
  if (published) {
    try {
      return await buildAndKeep(d, publishedSource(published), undefined, day + (d.maxAgeDays ?? 1), contours, onProgress, true);
    } catch (e) {
      console.warn('[recognition] TheSession index not built from the published copy', e);
    }
  }
  // The repository itself, the last resort; the published copy looked at
  // again tomorrow, in the background, which may then be there.
  return buildAndKeep(d, repositorySource, undefined, day + 1, contours, onProgress, true);
}

/** What a build in the background came to. */
export type RebuildOutcome =
  /** Not due (another tab has just looked). */
  | 'fresh'
  /** The published copy is what the copy kept was built from. */
  | 'unchanged'
  | 'built'
  /** The published copy could not be read, or the build failed: the copy
   *  kept stands, looked at again tomorrow. */
  | 'failed';

/**
 * A newer TheSession index, built in the background (theSessionBuildWorker.ts)
 * from the published copy when it says another commit than the copy kept was
 * built from — or when the copy kept is by another reader version, or is
 * FolkFriend's. Stored only when whole, used from the next recognition on;
 * never from the repository (a device that reaches here has a copy).
 */
export async function rebuildTheSessionIndex(d: ExternalIndexDescriptor, contours: ContourMaker, onProgress?: (p: IndexProgress) => void): Promise<RebuildOutcome> {
  const [stored, meta] = await Promise.all([
    kvGet<TuneIndexData>(indexStorageKey(d)),
    kvGet<BuiltIndexMeta>(indexMetaKey(d)),
  ]);
  const day = today();
  if (!due(meta, day)) return 'fresh';
  const built = stored ? meta?.built : undefined;
  const sameReader = built?.reader === ABC_READER_VERSION;
  let published: PublishedData | null = null;
  try {
    published = await readPublishedData(META_STALL_MS);
  } catch {
    // the network, or the server: as if not there
  }
  if (!published) {
    await lookAgain(d, built, day + 1);
    return 'failed';
  }
  if (built && sameReader && built.tunes === published.tunes.sha && built.aliases === published.aliases.sha) {
    await lookAgain(d, built, day + (d.maxAgeDays ?? 1));
    await dropLegacyCopy(d);
    return 'unchanged';
  }
  try {
    await buildAndKeep(d, publishedSource(published), sameReader ? stored : undefined, day + (d.maxAgeDays ?? 1), contours, onProgress);
    return 'built';
  } catch (e) {
    console.warn('[recognition] TheSession index not built in the background', e);
    await lookAgain(d, built, day + 1);
    return 'failed';
  }
}
