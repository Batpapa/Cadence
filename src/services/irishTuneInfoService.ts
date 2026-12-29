import type { Attachment, Card, FileEntry } from '../types';
import { generateId } from '../utils';
import { arrayBufferToBase64 } from './fileTransfer';
import { normalizeDisplayName } from './tuneDisplayName';
import { sourceAliases } from './aliasService';
import { withTuneIdentity, skippableTune, TuneUnavailableError, TuneUnreadableError, type SkippedTune } from './tuneFetchError';
import { SCRAPER_BASE as BASE, SCRAPER_WAKE_MS, markScraperServerWarm } from './scraperServerStatus';
import { HttpError, NetworkFailure, fetchWithin, readJson, throwIfStopped } from './networkRequest';
import { CARD_TYPE_TUNE } from './cardTypeService';
import { keyTag, typeTag } from './tagGroups';
export { isScraperServerWarm as isServerWarm } from './scraperServerStatus';

// ── API shapes (normalized to `name`, matching theSessionService's convention) ──

export interface TuneSearchResult {
  id: number;
  name: string;
  rhythm: string;
  key: string;
}

export interface DiscographyEntry {
  year: string;
  track: string;
  album: string;
  audioUrl: string | null;
}

export interface TuneDetail {
  id: number;
  name: string;
  rhythm: string;
  bars: number;
  structure: string;
  mode: string;
  titles: string[];
  /** Every title but the main one, normalised (sourceAliases), duplicates kept.
   *  Empty when the scraper is too old to separate titles from notes. */
  aliases: string[];
  featuredAudioUrl: string | null;
  discography: DiscographyEntry[];
  sourceUrl: string;
}

export interface PlaylistTune {
  id: number;
  name: string;
}

interface RawSearchResult { id: number; title: string; rhythm: string; key: string }
interface RawSearchResponse { count: number; results: RawSearchResult[] }
interface RawTuneResponse {
  id: number; title: string; rhythm: string; bars: number; structure: string; mode: string;
  titles: string[]; featuredAudioUrl: string | null; discography: DiscographyEntry[]; sourceUrl: string;
  /** Sent only by a scraper that separates the editorial notes from the titles. */
  titleNotes?: string[];
}
interface RawPlaylistTune { id: number; title: string }
interface RawPlaylistResponse { username: string; tunes: RawPlaylistTune[] }

// ── API calls ─────────────────────────────────────────────────────────────────

/** Reads the scraper's `{ error, message }` JSON error body, falling back to a generic message + status code. */
async function errorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await readJson(res)) as { error?: string; message?: string };
    if (body?.message) return body.error ? `${body.error}: ${body.message}` : body.message;
  } catch { /* not JSON or empty body */ }
  return `${fallback}: ${res.status}`;
}

export async function searchTunes(term: string): Promise<TuneSearchResult[]> {
  const res = await fetchWithin(`${BASE}/search?term=${encodeURIComponent(term)}`, SCRAPER_WAKE_MS);
  if (!res.ok) throw new HttpError(res.status, await errorMessage(res, 'IrishTuneInfo search failed'));
  markScraperServerWarm();
  const data = (await readJson(res)) as RawSearchResponse;
  return (data.results ?? []).map(r => ({ id: r.id, name: r.title, rhythm: r.rhythm, key: r.key }));
}

/** A tune's name and aliases, from its list of titles.
 *
 *  The list is only read when the scraper sends `titleNotes`: that field is how
 *  a scraper says it has separated the site's editorial remarks from the
 *  titles. An older deployment splits the block on "/" and leaves "(composed
 *  by …) (compare … #1022)" glued to the last title — which would land in the
 *  card as an alias. So until the scraper is redeployed this falls back to what
 *  import always did: the page heading as name, and no aliases.
 *
 *  The first title is the main one as the site catalogues it ("Kesh Jig, The")
 *  and makes a better name than the page heading, which drops the article
 *  ("Kesh Jig") and can carry a bracketed correction ("O' Sullivan's John
 *  [O'Sullivan's John]") — measured on 70 pages, 2026-09-17. The other titles
 *  are the aliases, kept as listed, duplicates included (user's call). */
function namesOf(data: RawTuneResponse): { name: string; aliases: string[] } {
  const titles = Array.isArray(data.titleNotes) ? (data.titles ?? []) : [];
  const main = titles[0]?.trim();
  return {
    name: main ? normalizeDisplayName(main) : data.title,
    aliases: sourceAliases(titles.slice(1)),
  };
}

export async function fetchTuneById(id: number): Promise<TuneDetail> {
  const res = await fetchWithin(`${BASE}/tune/${id}`, SCRAPER_WAKE_MS);
  // Legal unavailability, as TheSession's (the user, 2026-12-06).
  if (res.status === 451) throw new TuneUnavailableError(`irishtuneinfo:${id}`);
  if (!res.ok) {
    const message = await errorMessage(res, 'IrishTuneInfo fetch failed');
    if (message.startsWith('ParseError')) throw new TuneUnreadableError(`irishtuneinfo:${id}`, message);
    throw new HttpError(res.status, message);
  }
  markScraperServerWarm();
  const data = (await readJson(res)) as RawTuneResponse;
  const { name, aliases } = namesOf(data);
  return {
    id: data.id,
    name,
    rhythm: data.rhythm,
    bars: data.bars,
    structure: data.structure,
    mode: data.mode,
    titles: data.titles ?? [],
    aliases,
    featuredAudioUrl: data.featuredAudioUrl,
    discography: data.discography ?? [],
    sourceUrl: data.sourceUrl,
  };
}

export async function fetchPlaylist(username: string): Promise<{ username: string; tunes: PlaylistTune[] }> {
  const res = await fetchWithin(`${BASE}/playlist/${encodeURIComponent(username)}`, SCRAPER_WAKE_MS);
  if (res.status === 404) throw new HttpError(404, 'PlaylistNotFound');
  if (!res.ok) throw new HttpError(res.status, await errorMessage(res, 'IrishTuneInfo playlist fetch failed'));
  markScraperServerWarm();
  const data = (await readJson(res)) as RawPlaylistResponse;
  return { username: data.username, tunes: (data.tunes ?? []).map(t => ({ id: t.id, name: t.title })) };
}

export interface PlaylistTuneResult {
  tune: TuneDetail;
  audioFile: FileEntry | null;
  /** The audio was asked for, exists, and could not be had (2026-12-06):
   *  what went wrong, for the summary — the card is made without it. */
  audioFailed?: unknown;
}

/** Fetches a user-supplied list of tune IDs (e.g. pasted "1;5;97", or a
 *  playlist's tune IDs already resolved by the caller via fetchPlaylist). */
export async function fetchTunesByIds(
  ids: number[],
  onProgress: (loaded: number, total: number) => void,
  skipId?: (id: number) => boolean,
  includeAudio = false,
  /** Names the caller already knows (a playlist listing), so a failure here can
   *  be reported by name rather than by bare id. */
  names?: Map<number, string>,
  stop?: AbortSignal,
): Promise<{ tunes: PlaylistTuneResult[]; skippedIds: number[]; blocked: SkippedTune[] }> {
  const unique = [...new Set(ids)];
  const toFetch = skipId ? unique.filter(id => !skipId(id)) : unique;
  const skippedIds = skipId ? unique.filter(id => skipId(id)) : [];
  const tunes: PlaylistTuneResult[] = [];
  const blocked: SkippedTune[] = [];
  for (let i = 0; i < toFetch.length; i++) {
    const id = toFetch[i]!;
    let tune: TuneDetail;
    try {
      tune = await withTuneIdentity(`irishtuneinfo:${id}`, names?.get(id), () => fetchTuneById(id));
    } catch (e) {
      // Not to be had (404, 451, a page that cannot be read): gone past, as TheSession's batches do
      // (2026-12-06); the network still ends the batch.
      const skipped = skippableTune(e, id, names?.get(id));
      if (!skipped) throw e;
      blocked.push({ ...skipped, source: 'irishtune.info' });
      throwIfStopped(stop);
      onProgress(i + 1, toFetch.length);
      continue;
    }
    // Audio is optional, so deliberately outside the identity wrapper: one
    // that could not be had is noted for the summary, never an abort.
    let audioFile: FileEntry | null = null;
    let audioFailed: unknown;
    if (includeAudio && tune.featuredAudioUrl && !stop?.aborted) {
      try { audioFile = await fetchAudioFile(tune.featuredAudioUrl, `${tune.name}.mp3`); } catch (e) { audioFailed = e; }
    }
    tunes.push(audioFailed === undefined ? { tune, audioFile } : { tune, audioFile, audioFailed });
    throwIfStopped(stop);
    onProgress(i + 1, toFetch.length);
  }
  return { tunes, skippedIds, blocked };
}

// ── Audio ─────────────────────────────────────────────────────────────────────

const ALBUM_PREFIX = 'https://www.irishtune.info/album/';

/** "https://www.irishtune.info/album/MC/2_19_2.mp3" → "MC/2_19_2", or null if the URL doesn't match the expected shape. */
function audioPathFromUrl(url: string): string | null {
  if (!url.startsWith(ALBUM_PREFIX) || !url.endsWith('.mp3')) return null;
  return url.slice(ALBUM_PREFIX.length, -'.mp3'.length);
}

/** Downloads the tune's featured audio via the scraper's /audio/* proxy. Null
 *  when there is none to have (no usable link, or a 404). Any other failure —
 *  the network, a busy or rate-limited server — THROWS since 2026-12-06: it
 *  used to read as null too, and the card was made without its audio under a
 *  success message. Callers note it and go on: audio is optional. */
export async function fetchAudioFile(featuredAudioUrl: string, fileName: string): Promise<FileEntry | null> {
  const path = audioPathFromUrl(featuredAudioUrl);
  if (!path) return null;
  // Twice the budget: the proxy throttles these mp3s, so a slow answer is
  // still a normal one.
  const res = await fetchWithin(`${BASE}/audio/${path}`, 2 * SCRAPER_WAKE_MS);
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(res.status, `IrishTuneInfo audio failed: ${res.status}`);
  const mimeType = res.headers.get('content-type') ?? 'audio/mpeg';
  // Anything but sound is not the extract: a Wi-Fi login page answering for
  // the proxy became the card's « .mp3 » (the tester, 2026-12-06).
  if (/^(text|application\/json)/.test(mimeType)) throw new NetworkFailure('not_audio');
  const bytes = await res.arrayBuffer();
  // A page that says it is audio: its first character gives it away (an mp3
  // starts « ID3 » or with a frame sync byte, never « < »).
  if (/^\s*</.test(new TextDecoder().decode(bytes.slice(0, 64)))) throw new NetworkFailure('not_audio');
  markScraperServerWarm();
  const data = arrayBufferToBase64(bytes);
  return { name: fileName, data, mimeType };
}

// ── Card builder ──────────────────────────────────────────────────────────────

/** "G Major" → "Gmajor" — matches TheSession's concatenated, lowercase-mode key format. */
function toTheSessionKeyFormat(mode: string): string {
  const words = mode.trim().split(/\s+/);
  return words.map((w, i) => i === words.length - 1 ? w.toLowerCase() : w).join('');
}

// IrishTuneInfo rhythm name → TheSession tune type.
const RHYTHM_TO_THESESSION_TYPE: Record<string, string> = {
  'reel':        'reel',
  'hornpipe':    'hornpipe',
  'double jig':  'jig',
  'slip jig':    'slip jig',
  'single jig':  'jig',
  'slide':       'slide',
  'polka':       'polka',
  'barn dance':  'barndance',
  'strathspey':  'strathspey',
  'mazurka':     'mazurka',
  'waltz':       'waltz',
  'march':       'march',
};
function toTheSessionType(rhythm: string): string {
  return RHYTHM_TO_THESESSION_TYPE[rhythm.toLowerCase()] ?? rhythm.toLowerCase();
}

export function tuneToCard(tune: TuneDetail, audioFile?: FileEntry | null): Card {
  // No source tag: the externalId says it (cardSourceService.ts). Type and key
  // in their groups, as TheSession's (tagGroups.ts).
  const tags: string[] = [];
  if (tune.rhythm) tags.push(typeTag(toTheSessionType(tune.rhythm)));
  if (tune.mode) tags.push(keyTag(toTheSessionKeyFormat(tune.mode)));
  const attachments: Attachment[] = audioFile ? [{ type: 'file', ...audioFile }] : [];
  return {
    id: generateId(),
    name: tune.name,
    defaultImportance: 1,
    tags,
    // Same rule as tuneResultToCard's: a card fetched from a tune database is
    // a tune, decided here rather than at each call site.
    type: CARD_TYPE_TUNE,
    externalId: `irishtuneinfo:${tune.id}`,
    // Absent rather than empty when there are none — the two mean the same.
    ...(tune.aliases.length > 0 ? { aliases: [...tune.aliases] } : {}),
    content: {
      // No source link here: the card page shows a clickable pin from `externalId` (see utils.ts externalSourceLink).
      notes: '',
      attachments,
    },
  };
}
