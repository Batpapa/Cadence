import type { Card, CardRef, FileEntry, FileAttachment, Attachment } from '../types';
import { generateId } from '../utils';
import { TuneUnavailableError, withTuneIdentity, skippableTune, type SkippedTune } from './tuneFetchError';
import { HttpError, fetchWithin, readJson, isNetworkError, throwIfStopped } from './networkRequest';
import { readOfflineTune } from './theSessionOffline';
import { CARD_TYPE_TUNE, CARD_TYPE_TUNESET } from './cardTypeService';
import { tunesetAbcPlaceholder, isAbcFile, decodeAbc, encodeAbc, splitAbcTunes } from './abcService';
import { hydratedEntry } from './attachmentStore';
import { sourceAliases, refreshedAliases, setCardAliases } from './aliasService';
import { keyTag, typeTag } from './tagGroups';

const BASE = 'https://thesession.org';

/** Past this, TheSession counts as not answering (2026-12-06): a request that
 *  stalled used to leave its spinner up for good. Generous — a busy hour or a
 *  big tunebook page — but an end. */
const THESESSION_TIMEOUT_MS = 30_000;

// ── API shapes ────────────────────────────────────────────────────────────────

/** Returned by /tunes/search — lightweight, no tunebooks or settings. */
export interface TuneSearchResult {
  id: number;
  name: string;
  type: string;
  url: string;
  /** The alias the query matched, when it was not the name — TheSession's
   *  search looks through aliases and says which one it used. */
  alias?: string;
}

export interface TuneSetting {
  id: number;
  url: string;
  key: string;
  abc: string;
  /** Its name only, from the offline copy (theSessionOffline.ts): the dump
   *  has no member id. Only the name is read (the `Z:` line). */
  member: { id?: number; name: string; url?: string };
  date: string;
}

/** Returned by /tunes/{id} — full data including tunebooks and settings. */
export interface TuneResult {
  id: number;
  name: string;
  type: string;
  url: string;
  tunebooks: number;
  topKey: string | null; // most represented key across settings
  settings: TuneSetting[];
  /** Normalised (sourceAliases), duplicates kept. */
  aliases: string[];
}

interface RawSearchResponse {
  tunes: TuneSearchResult[];
}

interface RawTuneResponse {
  id: number;
  name: string;
  type: string;
  url: string;
  tunebooks: number;
  settings?: TuneSetting[];
  aliases?: string[];
}

interface MemberTunesResponse {
  pages: number;
  // `name` is present on the real tunebook payload, and it is the only place a
  // batch import ever learns a tune's name *before* fetching it — which is what
  // lets a phase-2 failure be reported by name rather than by bare number.
  // Optional so a trimmed response still parses.
  tunes: Array<{ id: number; name?: string }>;
}

// ── API calls ─────────────────────────────────────────────────────────────────

export async function searchTunes(query: string): Promise<TuneSearchResult[]> {
  const res = await fetchWithin(`${BASE}/tunes/search?q=${encodeURIComponent(query)}&format=json`, THESESSION_TIMEOUT_MS);
  if (!res.ok) throw new HttpError(res.status, `TheSession search failed: ${res.status}`);
  const data = (await readJson(res)) as RawSearchResponse;
  return data.tunes ?? [];
}

/** A tune from TheSession, to make a card of: the API's answer, or — only when
 *  TheSession cannot be reached (offline, no answer, a server down or refusing
 *  for now) — the copy kept on the device (theSessionOffline.ts), which answers
 *  the same. Neither found: the API's own failure, as before.
 *
 *  And for a tune the API withholds for legal reasons (451): the copy too, when
 *  it has it — what TheSession itself publishes in its data is to be had (the
 *  user, 2026-12-21). TheSession answered, so that one is no reason to go on
 *  reading the copy for the next tunes.
 *
 *  For making NEW cards only. What rewrites a card already there — refreshing
 *  its fields, migrating it to TheSession — asks fetchLiveTuneById: the copy
 *  is up to a week old, and would take back a setting added online since. */
export async function fetchTuneById(id: number): Promise<TuneResult> {
  if (Date.now() < _copyUntil) {
    const copy = await readOfflineTune(id);
    if (copy) return tuneResultOf(copy);
  }
  try {
    return await fetchLiveTuneById(id);
  } catch (e) {
    const withheld = e instanceof TuneUnavailableError;
    if (!withheld && !theSessionUnreachable(e)) throw e;
    const copy = await readOfflineTune(id);
    if (!copy) throw e;
    if (!withheld) _copyUntil = Date.now() + COPY_AFTER_FAILURE_MS;
    return tuneResultOf(copy);
  }
}

/** Once the copy stood in for TheSession, it goes on doing so this long
 *  without asking TheSession first. A TheSession that takes connections and
 *  never answers costs THESESSION_TIMEOUT_MS a request: a batch of a hundred
 *  tunes would take fifty minutes, one wait per tune, where it used to stop at
 *  the first. A tune the copy does not have is still asked of TheSession.
 *  Ours to change: a minute covers a batch read from the copy (a few ms a
 *  tune) many times over, and brings TheSession back within a minute of its
 *  return. */
const COPY_AFTER_FAILURE_MS = 60_000;
let _copyUntil = 0;

/** TheSession out of reach, as opposed to an answer about the tune (a 404, a
 *  451). */
function theSessionUnreachable(e: unknown): boolean {
  return isNetworkError(e) || (e instanceof HttpError && (e.status >= 500 || e.status === 429));
}

/** The API's answer for tune `id`, nothing else. */
export async function fetchLiveTuneById(id: number): Promise<TuneResult> {
  // `orderby` (not `order`) is TheSession API's actual parameter name for
  // this — the previous `order=popular` was silently ignored (unrecognized
  // param), so settings always came back in default order (by date, 2026-12-21)
  // despite the request looking like it asked for popularity order. Verified
  // directly against the live API (2026-08-24): `order=popular` produces the
  // exact same ordering as no param at all; `orderby=popular` produces a
  // genuinely different one.
  const res = await fetchWithin(`${BASE}/tunes/${id}?format=json&orderby=popular`, THESESSION_TIMEOUT_MS);
  if (res.status === 451) throw new TuneUnavailableError(`thesession:${id}`);
  if (!res.ok) throw new HttpError(res.status, `TheSession fetch failed: ${res.status}`);
  return tuneResultOf((await readJson(res)) as RawTuneResponse);
}

/** The API's answer — or the offline copy's, the same — as a tune. */
function tuneResultOf(data: RawTuneResponse): TuneResult {
  return {
    id: data.id,
    name: data.name,
    type: data.type,
    url: data.url,
    tunebooks: data.tunebooks,
    topKey: mostCommonKey(data.settings ?? []),
    settings: data.settings ?? [],
    aliases: sourceAliases(data.aliases ?? []),
  };
}

/** fetchTuneById for the batch paths: a failure names the tune it happened on. */
function fetchTuneForBatch(id: number, name?: string): Promise<TuneResult> {
  return withTuneIdentity(`thesession:${id}`, name, () => fetchTuneById(id));
}

/** A member lookup that failed for a reason worth telling apart: TheSession
 *  answers 410 for an account that existed and was removed, and 404 for one
 *  that never did. "This member is gone" and "no such member" send the user to
 *  different next steps, so they must not collapse into one message. */
export class MemberUnavailableError extends Error {
  constructor(public readonly reason: 'gone' | 'notFound') {
    super(reason);
    this.name = 'MemberUnavailableError';
  }
}

/** The member's own page, which is the cheapest possible first request: it
 *  carries the name AND the size of both collections, so a caller knows before
 *  fetching anything whether there is a tunebook or a set list to page through
 *  at all — member 1 has 539 sets across 54 pages, and 54 requests fired on a
 *  mere selection would be indefensible. */
export async function fetchMemberInfo(memberId: number): Promise<{ name: string; tunebook: number; sets: number }> {
  const res = await fetchWithin(`${BASE}/members/${memberId}?format=json`, THESESSION_TIMEOUT_MS);
  if (res.status === 410) throw new MemberUnavailableError('gone');
  if (res.status === 404) throw new MemberUnavailableError('notFound');
  if (!res.ok) throw new HttpError(res.status, `TheSession member fetch failed: ${res.status}`);
  const data = (await readJson(res)) as { name?: string; tunebook?: number; sets?: number };
  return {
    name: data.name ?? `Member ${memberId}`,
    tunebook: data.tunebook ?? 0,
    sets: data.sets ?? 0,
  };
}

export async function fetchMemberTunes(
  memberId: number,
  onProgress: (loaded: number, total: number, phase: 'pages' | 'tunes') => void,
  skipId?: (id: number) => boolean,
  stop?: AbortSignal,
): Promise<{ tunes: TuneResult[]; skippedIds: number[]; blocked: SkippedTune[] }> {
  // Phase 1 — collect unique tune IDs by paginating tunebook
  const first = await fetchWithin(`${BASE}/members/${memberId}/tunebook?format=json`, THESESSION_TIMEOUT_MS);
  if (!first.ok) throw new HttpError(first.status, `TheSession member fetch failed: ${first.status}`);
  const firstData = (await readJson(first)) as MemberTunesResponse;
  const pages = firstData.pages ?? 1;

  // id → name from the listing, so a phase-2 failure can be named, not just numbered.
  const seen = new Map<number, string | undefined>();
  const addIds = (d: MemberTunesResponse) => {
    for (const t of d.tunes ?? []) if (!seen.has(t.id)) seen.set(t.id, t.name);
  };
  addIds(firstData);
  throwIfStopped(stop);
  onProgress(1, pages, 'pages');

  for (let page = 2; page <= pages; page++) {
    const res = await fetchWithin(`${BASE}/members/${memberId}/tunebook?format=json&page=${page}`, THESESSION_TIMEOUT_MS);
    if (!res.ok) throw new HttpError(res.status, `TheSession page ${page} failed: ${res.status}`);
    addIds((await readJson(res)) as MemberTunesResponse);
    throwIfStopped(stop);
    onProgress(page, pages, 'pages');
  }

  // Phase 2 — fetch only tunes not already in the library
  const allIds = [...seen.keys()];
  const ids = skipId ? allIds.filter(id => !skipId(id)) : allIds;
  const skippedIds = skipId ? allIds.filter(id => skipId(id)) : [];
  const tunes: TuneResult[] = [];
  const blocked: SkippedTune[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    try {
      tunes.push(await fetchTuneForBatch(id, seen.get(id)));
    } catch (e) {
      const skipped = skippableTune(e, id, seen.get(id));
      if (!skipped) throw e;
      blocked.push(skipped);
    }
    throwIfStopped(stop);
    onProgress(i + 1, ids.length, 'tunes');
  }
  return { tunes, skippedIds, blocked };
}

/** Fetches a user-supplied list of tune IDs (e.g. pasted "1;5;97"), skipping
 *  IDs already in the library — same shape as fetchMemberTunes' phase 2. */
export async function fetchTunesByIds(
  ids: number[],
  onProgress: (loaded: number, total: number) => void,
  skipId?: (id: number) => boolean,
  /** Names the caller already knows (an IrishTuneInfo→TheSession mapping), so
   *  a failure here can be reported by name rather than by bare id. */
  names?: Map<number, string>,
  stop?: AbortSignal,
): Promise<{ tunes: TuneResult[]; skippedIds: number[]; blocked: SkippedTune[] }> {
  const unique = [...new Set(ids)];
  const toFetch = skipId ? unique.filter(id => !skipId(id)) : unique;
  const skippedIds = skipId ? unique.filter(id => skipId(id)) : [];
  const tunes: TuneResult[] = [];
  const blocked: SkippedTune[] = [];
  for (let i = 0; i < toFetch.length; i++) {
    const id = toFetch[i]!;
    try {
      tunes.push(await fetchTuneForBatch(id, names?.get(id)));
    } catch (e) {
      const skipped = skippableTune(e, id, names?.get(id));
      if (!skipped) throw e;
      blocked.push(skipped);
    }
    throwIfStopped(stop);
    onProgress(i + 1, toFetch.length);
  }
  return { tunes, skippedIds, blocked };
}

// ── ABC generation ────────────────────────────────────────────────────────────

/** "Dmajor" → "D", "Edorian" → "Edor", "Aminor" → "Am" — TheSession/FolkFriend mode names to ABC keys. */
export function theSessionKeyToAbc(key: string): string {
  const modes: Record<string, string> = {
    major: '', minor: 'm', dorian: 'dor', mixolydian: 'mix',
    lydian: 'lyd', phrygian: 'phr', locrian: 'loc',
  };
  for (const [full, abbr] of Object.entries(modes)) {
    if (key.toLowerCase().endsWith(full)) {
      return key.slice(0, key.length - full.length) + abbr;
    }
  }
  return key;
}

/** Checked against both data sets (2026-09-13): for all twelve types, this is
 *  exactly the meter TheSession-data and the recognition index give every one
 *  of their 55k settings — which is what lets a tune picked by hand in the
 *  analyser carry a meter without a second lookup. */
export function tuneTypeToMeter(type: string): string {
  const map: Record<string, string> = {
    reel: '4/4', jig: '6/8', 'slip jig': '9/8', hornpipe: '4/4',
    polka: '2/4', waltz: '3/4', mazurka: '3/4', barndance: '4/4',
    slide: '12/8', strathspey: '4/4', 'three-two': '3/2', march: '4/4',
  };
  return map[type.toLowerCase()] ?? '4/4';
}

function settingToAbcBlock(setting: TuneSetting, tune: TuneResult, index: number): string {
  const key = theSessionKeyToAbc(setting.key);
  return [
    `X: ${index}`,
    `T: ${tune.name}`,
    `Z: ${setting.member.name}`,
    `S: ${setting.url}`,
    `R: ${tune.type}`,
    `M: ${tuneTypeToMeter(tune.type)}`,
    `L: 1/8`,
    `K: ${key}`,
    setting.abc.replace(/!/g, '\n'),
  ].join('\n');
}

/** The `S:` line settingToAbcBlock writes, read back: which block of this
 *  score is the given setting, or null if it is not in there at all.
 *
 *  The pair belongs together — this is the only reader of a convention the
 *  function above is the only writer of (and abcPreview.tsx deliberately
 *  mirrors, with a comment saying so).
 *
 *  Resolving against the FILE, rather than re-fetching the tune and counting
 *  positions in `tune.settings`, is what makes this exact: the index is a
 *  position in the very score the viewer is going to open, so it cannot drift
 *  if TheSession reorders or adds settings. It also costs no request, which is
 *  what lets the control be live on a card while offline. */
export function settingIndexInScore(entry: FileEntry, settingId: number): number | null {
  let blocks: string[];
  try { blocks = splitAbcTunes(decodeAbc(entry)); } catch { return null; }
  // Anchored on the fragment so setting 3 never matches setting 31.
  const index = blocks.findIndex(b => new RegExp(`#setting${settingId}(?!\\d)`).test(b));
  return index === -1 ? null : index;
}

function settingToAbcFile(setting: TuneSetting, tune: TuneResult): FileEntry {
  const key = theSessionKeyToAbc(setting.key);
  return {
    name: `${tune.name} - Setting ${setting.id} (${key}).abc`,
    mimeType: 'text/plain',
    data: encodeAbc(settingToAbcBlock(setting, tune, setting.id)),
  };
}

export function settingsToMergedAbcFile(settings: TuneSetting[], tune: TuneResult): FileEntry {
  const abc = settings.map((s, i) => settingToAbcBlock(s, tune, i + 1)).join('\n\n');
  return {
    name: `${tune.name}.abc`,
    mimeType: 'text/plain',
    data: encodeAbc(abc),
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function mostCommonKey(settings: Array<{ key: string }>): string | null {
  if (settings.length === 0) return null;
  const counts = new Map<string, number>();
  for (const s of settings) counts.set(s.key, (counts.get(s.key) ?? 0) + 1);
  let best = ''; let bestCount = 0;
  for (const [key, count] of counts) { if (count > bestCount) { bestCount = count; best = key; } }
  return best || null;
}

export function tuneResultToCard(tune: TuneResult): Card {
  // No source tag: the externalId says it (cardSourceService.ts). Type and key
  // in their groups, "type::reel", "key::Aminor" (tagGroups.ts).
  const tags: string[] = [];
  if (tune.type) tags.push(typeTag(tune.type));
  if (tune.topKey) tags.push(keyTag(tune.topKey));
  const settings = tune.settings;
  // Always merged (2026-08-24) — was previously a togglable option, but the
  // only place that ever turned it off was theSessionImport.tsx's checkbox;
  // every other import path (trending, IrishTuneInfo, card refresh, session
  // analyzer "add to library") always called this with merge on already.
  // Merging is now unconditional, everywhere a TheSession tune becomes a
  // card.
  const merge = settings.length > 1;
  const attachments: Attachment[] = merge
    ? [{ type: 'file' as const, ...settingsToMergedAbcFile(settings, tune), generatedBy: 'thesession' as const }]
    : settings.map(s => ({ type: 'file' as const, ...settingToAbcFile(s, tune), generatedBy: 'thesession' as const })) as Attachment[];
  return {
    id: generateId(),
    name: tune.name,
    defaultImportance: theSessionImportance(tune),
    tags,
    // Anything fetched from a tune database is a tune, by construction. Set at
    // the source so every path that creates one — the import screens, the
    // trending module, the session analyser's "add to library", the card
    // page's migrate action — agrees without each having to remember.
    type: CARD_TYPE_TUNE,
    externalId: `thesession:${tune.id}`,
    // Absent rather than empty when the tune has none — the two mean the same.
    ...(tune.aliases.length > 0 ? { aliases: [...tune.aliases] } : {}),
    content: {
      // No source link here: the card page shows a clickable pin from `externalId` (see utils.ts externalSourceLink).
      notes: '',
      attachments,
    },
  };
}

// ── Refreshing an already-imported card ──────────────────────────────────────
// A card's TheSession-derived fields are frozen at import time, but upstream
// they keep moving: tunes get renamed, settings are added, popularity drifts.
// These apply one freshly fetched tune onto an existing card, each touching a
// single field so a refresh never clobbers anything the user has since edited.
// Shared by the card page's source-pin menu and the library's bulk refresh, so
// both stay one rule rather than two drifting copies.

/** Popularity, as importance: a tune in 400 tunebooks matters more than one in 3. */
export function theSessionImportance(tune: TuneResult): number {
  return tune.tunebooks > 0 ? tune.tunebooks : 1;
}

/** Replaces only `name` — tags/notes/attachments untouched. */
export function applyTheSessionName(card: Card, tune: TuneResult): void {
  card.name = tune.name;
}

/** Replaces the aliases with TheSession's — the user's own included, as every
 *  refreshed field overwrites what was edited. Keeps TheSession's name among
 *  them when the card goes by another (see refreshedAliases). Listed AFTER the
 *  name wherever both can be ticked together: the name written first is what
 *  tells this one there is nothing to keep. */
export function applyTheSessionAliases(card: Card, tune: TuneResult): void {
  setCardAliases(card, refreshedAliases(card, tune.name, tune.aliases));
}

/** Replaces only `defaultImportance`. Per-deck overrides are left alone: those
 *  are the user's own judgement about a deck, not TheSession's about the world. */
export function applyTheSessionImportance(card: Card, tune: TuneResult): void {
  card.defaultImportance = theSessionImportance(tune);
}

/** The TheSession score a refresh is about to replace, with its bytes, when it
 *  is starred and kept outside the state (attachmentStore.ts): which version
 *  the star is on is only written in the file. Undefined when there is nothing
 *  to read ahead, or when it cannot be read — the star then goes
 *  (carriedStar). */
export async function starredScore(card: Card): Promise<FileEntry | undefined> {
  const score = card.content.attachments.find(a => a.type === 'file' && a.generatedBy === 'thesession');
  if (score?.type !== 'file' || !score.external || score.preferredIndex === undefined) return undefined;
  try { return await hydratedEntry(score); } catch { return undefined; }
}

/** Where the star of `old` goes in the freshly fetched score: on the same
 *  VERSION, found by its `S:` line, never on the same position (2026-12-28).
 *  The settings come by popularity, an order that moves — and that only
 *  applies since 2026-08-24 (fetchLiveTuneById), so a card starred before then
 *  had its star slide on the first refresh. A version TheSession no longer
 *  has, or a score that cannot be read, leaves no star rather than one on a
 *  version nobody chose. Only a readable block without its `S:` line keeps its
 *  position: nothing better is known of it. */
function carriedStar(old: FileAttachment, tune: TuneResult, bytes: FileEntry = old): number | undefined {
  if (old.preferredIndex === undefined) return undefined;
  let blocks: string[];
  try { blocks = splitAbcTunes(decodeAbc(bytes)); } catch { return undefined; }
  // Past the end, the readers show the last block (abcService's blockForTune).
  const block = blocks[Math.min(old.preferredIndex, blocks.length - 1)];
  if (block === undefined) return undefined;
  const settingId = /#setting(\d+)/.exec(block)?.[1];
  if (settingId === undefined) return old.preferredIndex < tune.settings.length ? old.preferredIndex : undefined;
  const index = tune.settings.findIndex(s => s.id === Number(settingId));
  return index === -1 ? undefined : index;
}

/** Replaces only the ABC attachment(s) this card got from a previous
 *  TheSession fetch (found via `generatedBy`), IN THE PLACE the first of them
 *  held. It used to go to the end of the list, which quietly changed which
 *  score the incipit reads (the first ABC) and pulled the original away from
 *  the user's copies of it, inserted just before it (2026-09-15).
 *
 *  If none are tagged (a card imported before that field existed, or whose ABC
 *  was removed manually), the fresh one is appended instead — never blocked on
 *  finding an original.
 *
 *  `starred`: the old score's bytes when they live outside the state
 *  (starredScore), read before the write since a write cannot wait. */
export function applyTheSessionAbc(card: Card, tune: TuneResult, starred?: FileEntry): void {
  const fresh = settingsToMergedAbcFile(tune.settings, tune);
  const attachments = card.content.attachments;
  const at = attachments.findIndex(a => a.type === 'file' && a.generatedBy === 'thesession');
  const old = attachments[at];
  const preferredIndex = old?.type === 'file' ? carriedStar(old, tune, starred) : undefined;
  // Its identity carried over (attachmentIds.ts): the same score, refreshed.
  const replacement: Attachment = {
    type: 'file', ...fresh, generatedBy: 'thesession',
    ...(preferredIndex !== undefined ? { preferredIndex } : {}),
    ...(old?.itemId ? { itemId: old.itemId } : {}),
  };
  if (at === -1) {
    card.content.attachments = [...attachments, replacement];
    return;
  }
  // A card imported one file per setting, before merging became the rule,
  // carries several tagged files: the merged score takes the first one's place
  // and the others go.
  card.content.attachments = attachments.flatMap((a, i) =>
    i === at ? [replacement] : a.type === 'file' && a.generatedBy === 'thesession' ? [] : [a],
  );
}

/** Turns an already-imported card into the TheSession version of the same
 *  tune, in place: everything the source owns — name, tags, notes, score,
 *  importance, type and `externalId` — comes from `tune`, while `id` stays,
 *  so decks, review history and every reference to this card survive the
 *  change of source.
 *
 *  In place rather than by replacement (`s.cards[id] = …`) because the bulk
 *  runner hands fields a card, not the map it lives in; the wipe-then-assign
 *  is what makes it equivalent — an IrishTuneInfo-only field left behind would
 *  be a leftover of a source this card no longer has. */
export function applyTheSessionMigration(card: Card, tune: TuneResult): void {
  const fetched = tuneResultToCard(tune);
  const { id } = card;
  for (const key of Object.keys(card)) delete (card as unknown as Record<string, unknown>)[key];
  Object.assign(card, fetched, { id });
}

export interface MemberSearchResult {
  id: number;
  name: string;
  url: string;
  bio: string;
}

export async function searchMembers(query: string): Promise<MemberSearchResult[]> {
  const res = await fetchWithin(`${BASE}/members/search?q=${encodeURIComponent(query)}&format=json`, THESESSION_TIMEOUT_MS);
  if (!res.ok) throw new HttpError(res.status, `Member search failed: ${res.status}`);
  const data = (await readJson(res)) as { members?: MemberSearchResult[] };
  return data.members ?? [];
}

/** Returns the existing card with this externalId, or undefined. */
export function findByExternalId(externalId: string, cards: Record<string, import('../types').Card>): import('../types').Card | undefined {
  return Object.values(cards).find(c => c.externalId === externalId);
}

// ── Sets ──────────────────────────────────────────────────────────────────────
// A TheSession "set" is a member's ordered list of SETTINGS — specific versions
// of tunes, not tunes — and it is not addressable on its own: /sets/{id} is a
// 404, only /members/{memberId}/sets/{id} resolves. There is no global search
// either, so sets are always discovered through the member who wrote them,
// exactly like a tunebook.

export interface SetSetting {
  /** TheSession setting id — which VERSION of the tune this set plays. */
  id: number;
  /** The tune's id. Carried nowhere but inside `url`, hence the parse. */
  tuneId: number;
  name: string;
  type: string;
  key: string;
}

export interface SetResult {
  id: number;
  memberId: number;
  name: string;
  tags: string[];
  settings: SetSetting[];
}

interface RawSetSetting { id: number; name: string; url: string; type?: string; key?: string }
interface RawSet { id: number; name: string; tags?: string[]; member?: { id: number }; settings?: RawSetSetting[] }
interface RawMemberSetsResponse { pages?: number; total?: number; sets?: RawSet[] }

/** "https://thesession.org/tunes/1633#setting46304" → 1633. The tune id appears
 *  in no field of its own, so a set is unusable without this. */
function tuneIdFromSettingUrl(url: string): number | null {
  const m = /\/tunes\/(\d+)/.exec(url ?? '');
  return m ? parseInt(m[1]!, 10) : null;
}

function toSetResult(raw: RawSet, memberId: number): SetResult {
  const settings: SetSetting[] = [];
  for (const s of raw.settings ?? []) {
    const tuneId = tuneIdFromSettingUrl(s.url);
    // A setting we cannot trace back to a tune is dropped rather than faked:
    // the set is still usable, just shorter, and nothing points at a wrong tune.
    if (tuneId === null) continue;
    settings.push({ id: s.id, tuneId, name: s.name, type: s.type ?? '', key: s.key ?? '' });
  }
  return {
    id: raw.id,
    memberId: raw.member?.id ?? memberId,
    name: raw.name,
    tags: raw.tags ?? [],
    settings,
  };
}

/** Every set a member has published, paginated the same way their tunebook is. */
export async function fetchMemberSets(
  memberId: number,
  onProgress?: (loaded: number, total: number) => void,
  stop?: AbortSignal,
): Promise<SetResult[]> {
  const first = await fetchWithin(`${BASE}/members/${memberId}/sets?format=json`, THESESSION_TIMEOUT_MS);
  if (!first.ok) throw new HttpError(first.status, `TheSession sets fetch failed: ${first.status}`);
  const firstData = (await readJson(first)) as RawMemberSetsResponse;
  const pages = firstData.pages ?? 1;
  const out = (firstData.sets ?? []).map(s => toSetResult(s, memberId));
  throwIfStopped(stop);
  onProgress?.(1, pages);

  for (let page = 2; page <= pages; page++) {
    const res = await fetchWithin(`${BASE}/members/${memberId}/sets?format=json&page=${page}`, THESESSION_TIMEOUT_MS);
    if (!res.ok) throw new HttpError(res.status, `TheSession sets page ${page} failed: ${res.status}`);
    const data = (await readJson(res)) as RawMemberSetsResponse;
    out.push(...(data.sets ?? []).map(s => toSetResult(s, memberId)));
    throwIfStopped(stop);
    onProgress?.(page, pages);
  }
  return out;
}

/** The identity of a set, and the only externalId shape sets ever take.
 *
 *  The member is part of it because the set id alone cannot rebuild the URL —
 *  /sets/{id} is a 404. A dash, not a second colon: `externalSourceLink` splits
 *  on the FIRST colon, and several places test `startsWith('thesession:')` and
 *  then parseInt the rest, which `thesession:set:…` would pass and then fail on.
 *  The dash form is correctly excluded from those tune-only paths. */
export function setExternalId(memberId: number, setId: number): string {
  return `thesession-set:${memberId}-${setId}`;
}

/** Records which setting of a tune this card should open on, by TheSession
 *  setting id rather than by position.
 *
 *  `preferredIndex` is a position in the merged ABC file, whose blocks follow
 *  `tune.settings` — an order TheSession can change under us — so the id has to
 *  be resolved against the settings we just fetched, never assumed. A single
 *  setting produces one un-merged attachment per setting, where the notion of
 *  a preferred index has nothing to choose between. */
/** Where a given setting sits on a card's own score: which attachment, which
 *  block within it, and which block that attachment currently prefers.
 *
 *  It answers a question of the form "can I show this card's score opened on
 *  the version that was just played" — hence the three numbers rather than a
 *  yes/no: the viewer opens at `blockIndex` while the ★ stays on
 *  `preferredIndex`, and those are only the same when the card already prefers
 *  what was played. Deriving "already the favourite" here as well would be a
 *  second copy of a comparison the caller can make in one line.
 *
 *  Null means there is nothing to open: no score on the card, a score that is
 *  not ABC, or an ABC that simply does not carry this setting — the caller then
 *  shows the index's own rendition, which is exactly what was played.
 *
 *  Which score, when several carry the setting: the TheSession score itself
 *  first (`generatedBy: 'thesession'`). A user's copy of it carries every `S:`
 *  line too (theSessionCopy.ts), but its music may no longer be what was
 *  played: only TheSession's file is the setting the recogniser heard (the
 *  user, 2026-11-22 — tried the other way round and turned back the same
 *  day). A corrected copy is reached otherwise: its versions are in the cards'
 *  index (recognition/cardIndex.ts), and a recognition that finds one closer
 *  names it. Otherwise the first ABC attachment that carries the setting, as
 *  the score reader does (abcService's blockForTune) — the marker only breaks
 *  ties, never excludes: it is younger than the data, and plenty of real
 *  libraries hold TheSession scores predating it (365 of them on one measured
 *  backup). */
export function findSettingInScore(
  card: Card,
  settingId: number,
): { attachmentIndex: number; blockIndex: number; preferredIndex: number | undefined } | null {
  const attachments = card.content?.attachments ?? [];
  let firstFound: { attachmentIndex: number; blockIndex: number; preferredIndex: number | undefined } | null = null;
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i];
    if (!a || a.type !== 'file' || !isAbcFile(a)) continue;
    const blockIndex = settingIndexInScore(a, settingId);
    if (blockIndex === null) continue;
    // Forwarded raw: absent is not the same as an explicit 0 to the control
    // that offers to clear it, even though every READER of the field treats
    // the two alike.
    const found = { attachmentIndex: i, blockIndex, preferredIndex: a.preferredIndex };
    if (a.generatedBy === 'thesession') return found;
    firstFound ??= found;
  }
  return firstFound;
}

function applyPreferredSetting(card: Card, tune: TuneResult, settingId: number): void {
  if (tune.settings.length < 2) return;
  const index = tune.settings.findIndex(s => s.id === settingId);
  if (index === -1) return;
  const abc = card.content.attachments.find(a => a.type === 'file');
  if (abc && abc.type === 'file') abc.preferredIndex = index;
}

/** Turns one TheSession set into the cards Cadence needs for it, WITHOUT
 *  touching app state — the caller decides how to apply the result, which is
 *  what lets the import screen and the card page's "refresh" action share this.
 *
 *  Missing tunes are fetched and created with the set's own setting starred:
 *  the set names a specific version, and dropping that would show the reader
 *  the most popular setting instead of the one this set actually plays. A tune
 *  already in the library is reused untouched — its starred setting is the
 *  user's own choice and no import gets to overwrite it.
 *
 *  `existing` should be the live cards map; when it already holds this set, its
 *  id is kept so decks, review history and references stay attached.
 *
 *  `defaultRepeat` is required rather than defaulted here: TheSession records
 *  no repeats at all, so the number is entirely the reader's convention, and a
 *  silent fallback in this file is exactly how one import path would end up
 *  disagreeing with the others. Callers read it from the user
 *  (abcService's defaultTuneRepeat). */
export async function buildSetCards(
  set: SetResult,
  existing: Record<string, Card>,
  defaultRepeat: number,
  onProgress?: (loaded: number, total: number) => void,
  stop?: AbortSignal,
): Promise<{ setCard: Card; newTunes: Card[] }> {
  const newTunes: Card[] = [];
  const byTuneId = new Map<number, Card>();

  for (let i = 0; i < set.settings.length; i++) {
    const setting = set.settings[i]!;
    onProgress?.(i, set.settings.length);
    // A tune listed twice in one set is fetched once.
    if (byTuneId.has(setting.tuneId)) continue;
    const already = findByExternalId(`thesession:${setting.tuneId}`, existing);
    if (already) { byTuneId.set(setting.tuneId, already); continue; }
    throwIfStopped(stop);
    const tune = await fetchTuneForBatch(setting.tuneId, setting.name);
    const card = tuneResultToCard(tune);
    applyPreferredSetting(card, tune, setting.id);
    newTunes.push(card);
    byTuneId.set(setting.tuneId, card);
  }
  onProgress?.(set.settings.length, set.settings.length);

  const externalId = setExternalId(set.memberId, set.id);
  const previous = findByExternalId(externalId, existing);

  // What a refresh must NOT trample: how many times the user decided each tune
  // goes round. TheSession says which tunes are in the set; how they are played
  // is the user's own reading of it. Place by place: a tune listed twice keeps
  // each place's own number, first for first. A place there before keeps what
  // it says even when it says nothing, which is once (CardRef.repeat); only a
  // place the set has gained gets the reader's convention.
  const keptPlaces = new Map<string, CardRef[]>();
  for (const ref of previous?.tunes ?? []) keptPlaces.set(ref.id, [...(keptPlaces.get(ref.id) ?? []), ref]);

  const tunes = set.settings
    .map(s => byTuneId.get(s.tuneId))
    .filter((c): c is Card => !!c)
    .map((c): CardRef => {
      const kept = keptPlaces.get(c.id)?.shift();
      const repeat = kept ? kept.repeat : defaultRepeat;
      return { id: c.id, externalId: c.externalId, title: c.name, ...(repeat !== undefined ? { repeat } : {}) };
    });

  const setCard: Card = {
    id: previous?.id ?? generateId(),
    // Replaced on the first normalisation by the tunes joined with " / " —
    // computedName is on, so this is only what it is called until then.
    name: set.name,
    defaultImportance: previous?.defaultImportance ?? 1,
    // No "TheSession" tag: the externalId says where the set comes from
    // (cardSourceService.ts).
    tags: [...new Set([...set.tags, ...(previous?.tags ?? [])])],
    type: CARD_TYPE_TUNESET,
    computedName: previous ? previous.computedName : true,
    // TheSession gives a set no aliases, so any a set has are the user's own —
    // kept, since importing an owned set again writes this card over it.
    ...(previous?.aliases?.length ? { aliases: [...previous.aliases] } : {}),
    tunes,
    externalId,
    // A refresh keeps whatever the user has attached or written; only the tune
    // list is TheSession's to dictate. A NEW set comes with its fused score
    // already attached — it is the point of importing a set, and nobody should
    // have to go and ask for it. Deliberately not re-added on a refresh:
    // removing it is a choice, and a refresh has no business undoing it.
    content: previous?.content ?? {
      notes: '',
      attachments: [tunesetAbcPlaceholder()],
    },
  };
  return { setCard, newTunes };
}

/** One set, by the pair that addresses it. Same payload as a listing entry,
 *  plus each setting's ABC — which Cadence does not use, taking each tune's own
 *  card as the source of notation instead. */
export async function fetchSet(memberId: number, setId: number): Promise<SetResult> {
  const res = await fetchWithin(`${BASE}/members/${memberId}/sets/${setId}?format=json`, THESESSION_TIMEOUT_MS);
  if (!res.ok) throw new HttpError(res.status, `TheSession set fetch failed: ${res.status}`);
  return toSetResult((await readJson(res)) as RawSet, memberId);
}

/** "thesession-set:1-147730" → { memberId: 1, setId: 147730 }, or null. */
export function parseSetExternalId(externalId: string | undefined): { memberId: number; setId: number } | null {
  const prefix = 'thesession-set:';
  if (!externalId?.startsWith(prefix)) return null;
  const [member, set] = externalId.slice(prefix.length).split('-');
  const memberId = parseInt(member ?? '', 10);
  const setId = parseInt(set ?? '', 10);
  return isNaN(memberId) || isNaN(setId) ? null : { memberId, setId };
}

// ── Bookmarks ─────────────────────────────────────────────────────────────────
// A bookmark can point at several kinds of thing — a setting, a recording, a
// discussion, a comment. Only "setting" concerns us: it names a specific
// version of a tune, which is exactly what a tune card can star.
//
// TheSession has an undocumented endpoint that does that filtering server-side:
//
//     /members/{id}/bookmarks/settings?format=json&perpage=50&page=N
//
// It replaces the activity stream this code used to read, and answers three
// things the stream could not — all re-measured against member 1 on 2026-09-05:
//
//   • `total` and `pages`. The stream carried neither, so paging could only
//     stop on a short page and the size existed only once everything was read.
//   • settings ONLY, already counted as such. The member payload now carries a
//     `bookmarks` field (added by TheSession's admin at our request), but it
//     counts every kind: member 1 reads 362 = 358 settings + 2 recordings + 1
//     discussion + 1 comment. It is therefore NOT the figure to preview — this
//     endpoint's `total` is, and it is the only one that matches what an import
//     will actually go and fetch.
//   • the tune and the setting as plain fields, instead of an activity item to
//     be taken apart by `objectType` and URL fragment.
//
// Same order as the stream (newest bookmark first), same 404 and 410 for a
// member that never existed or is gone.

export interface BookmarkedSetting {
  tuneId: number;
  settingId: number;
  name: string;
}

interface RawBookmarkedSetting { id?: number; tune?: { id?: number; name?: string } }
interface RawBookmarksResponse { pages?: number; total?: number; settings?: RawBookmarkedSetting[] }

function toBookmarkedSetting(raw: RawBookmarkedSetting): BookmarkedSetting | null {
  if (typeof raw.id !== 'number' || typeof raw.tune?.id !== 'number') return null;
  return { tuneId: raw.tune.id, settingId: raw.id, name: raw.tune.name ?? '' };
}

/** How many bookmarks to ask for per request.
 *
 *  50 is the endpoint's ceiling, and it is a CLIFF rather than a clamp: 51 and
 *  above are not reduced to 50, they fall back to the default of 10 — five
 *  times the requests, for asking for more. Swept over 1, 5, 25, 50, 51, 60,
 *  75, 100 and 200 (2026-09-05). Do not raise this. */
const BOOKMARKS_PER_PAGE = 50;

async function fetchBookmarksPage(memberId: number, perPage: number, page: number): Promise<RawBookmarksResponse> {
  const res = await fetchWithin(`${BASE}/members/${memberId}/bookmarks/settings?format=json&perpage=${perPage}&page=${page}`, THESESSION_TIMEOUT_MS);
  if (res.status === 410) throw new MemberUnavailableError('gone');
  if (res.status === 404) throw new MemberUnavailableError('notFound');
  if (!res.ok) throw new HttpError(res.status, `TheSession bookmarks fetch failed: ${res.status}`);
  return (await readJson(res)) as RawBookmarksResponse;
}

/** How many settings this member has bookmarked — one request cheap enough to
 *  spend on a preview, `perpage=1` bringing back a single row for the sake of
 *  the count that travels with it.
 *
 *  This counts BOOKMARKS, and an import creates one card per TUNE: a member who
 *  starred two settings of one tune counts twice here and imports once (member
 *  1: 358 bookmarks, 351 tunes). The preview line therefore says "bookmarks",
 *  and the summary at the end — which counts cards — stays the honest total. */
export async function fetchMemberBookmarkCount(memberId: number): Promise<number> {
  return (await fetchBookmarksPage(memberId, 1, 1)).total ?? 0;
}

/** Every setting a member has bookmarked, newest first.
 *
 *  `total` from the first response is what `onProgress` reports against, so the
 *  wait is a fraction rather than a number climbing towards nothing in
 *  particular. It counts bookmarks READ, not cards kept, so it can actually
 *  reach its total — the de-duplication below is not progress lost.
 *
 *  A short page still ends the loop. `pages` and "the server ran out of rows"
 *  can only disagree if something upstream changed mid-read, and the page in
 *  hand is the more recent of the two answers. */
export async function fetchMemberBookmarks(
  memberId: number,
  onProgress?: (loaded: number, total: number) => void,
  stop?: AbortSignal,
): Promise<BookmarkedSetting[]> {
  const out: BookmarkedSetting[] = [];
  const seen = new Set<number>();
  let read = 0;
  let pages = 1;
  for (let page = 1; page <= pages; page++) {
    const data = await fetchBookmarksPage(memberId, BOOKMARKS_PER_PAGE, page);
    if (page === 1) pages = Math.max(1, data.pages ?? 1);
    const items = data.settings ?? [];
    for (const item of items) {
      read++;
      const bookmark = toBookmarkedSetting(item);
      if (!bookmark) continue;
      // One card per tune: a member who bookmarked two settings of the same
      // tune gets the first, the card having only one starred version.
      if (seen.has(bookmark.tuneId)) continue;
      seen.add(bookmark.tuneId);
      out.push(bookmark);
    }
    throwIfStopped(stop);
    onProgress?.(read, Math.max(read, data.total ?? read));
    if (items.length < BOOKMARKS_PER_PAGE) break;
  }
  return out;
}

/** Fetches a tune and builds its card with one specific setting starred —
 *  the rule shared by set import, set refresh and bookmark import. */
export async function buildTuneCardWithSetting(bookmark: BookmarkedSetting): Promise<Card> {
  const tune = await fetchTuneForBatch(bookmark.tuneId, bookmark.name || undefined);
  const card = tuneResultToCard(tune);
  applyPreferredSetting(card, tune, bookmark.settingId);
  return card;
}
