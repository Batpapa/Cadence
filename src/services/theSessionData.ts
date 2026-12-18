// ── adactio/TheSession-data's files, wherever GitHub keeps them ───────────────
// Since 2026-12-13 the repository keeps its .json (and .csv, .db) in Git LFS
// (its .gitattributes). For a commit made since, raw.githubusercontent.com
// answers with the LFS pointer — three lines of text, not the file — and the
// file itself is at media.githubusercontent.com (which also sends
// `Access-Control-Allow-Origin: *`). For a commit made before, it is the other
// way round: media answers 404, raw has the file. So raw first, as ever, and a
// pointer sends the read on to media. Measured on the day: the deploy's
// popularity build died on JSON.parse("version https://git-lfs…").
//
// scripts/build-popularity.mjs does the same in plain Node: keep the two in
// step.
//
// Nothing here but fetch: the recognition worker reads these files too
// (theSessionIndex.ts).

import { HttpError, NetworkFailure, RequestTimeoutError } from './networkErrors';

export const DATA_OWNER = 'adactio';
export const DATA_REPO = 'TheSession-data';

/** `path` at `ref` (a commit's sha, or a branch), as raw.githubusercontent.com serves it. */
export function rawDataUrl(ref: string, path: string): string {
  return `https://raw.githubusercontent.com/${DATA_OWNER}/${DATA_REPO}/${ref}/${path}`;
}

/** The same file when raw gave its LFS pointer. */
export function lfsDataUrl(ref: string, path: string): string {
  return `https://media.githubusercontent.com/media/${DATA_OWNER}/${DATA_REPO}/${ref}/${path}`;
}

const POINTER_HEAD = 'version https://git-lfs.github.com/spec/';

/** Whether what was read is an LFS pointer rather than the file. A pointer
 *  is ~130 bytes: only a small answer is looked at. */
export function isLfsPointer(content: string | Uint8Array): boolean {
  if (content.length > 1024) return false;
  const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
  return text.startsWith(POINTER_HEAD);
}

// ── The copy published beside the app (2026-12-18) ──────────────────────────
// The deploy (scripts/publish-thesession-data.mjs) copies json/tunes.json and
// json/aliases.json into the site's data/thesession/, with a meta.json saying
// which commit of TheSession-data each one is:
//   { "files": { "tunes": { "sha", "date", "rows" }, "aliases": { … } } }
// Devices read that copy — GitHub Pages sends it compressed, ~6 MB and
// ~0.35 MB — and not the repository, whose Git LFS bandwidth is adactio's own,
// spent by every device that pulls ~25 MB uncompressed from it. The
// repository is read only as a last resort (theSessionIndex.ts,
// tuneNameIndexService.ts): when the copy cannot be read and the device keeps
// nothing of its own.
//
// Tried where the code is served from first — the deployed site, or the dev
// server once the script has made a copy there — then on the deployed site,
// which GitHub Pages serves to any origin: the Android app's pages come off
// the device and the standalone pages sit a folder down, with no copy beside
// them. As trending/publishedHistory.ts does for the popularity history.

export const PUBLISHED_DATA = 'https://batpapa.github.io/Cadence/data/thesession/';

interface PublishedFile {
  /** TheSession-data's last commit of the file: the same sha its commits API
   *  gives, which the tune-name index was stored under before. */
  sha: string;
  date: string;
  rows: number;
}

/** What a copy's meta.json says, and where that copy is. */
export interface PublishedData {
  /** The folder it was read from: its files are read from the same copy. */
  base: string;
  tunes: PublishedFile;
  aliases: PublishedFile;
}

export type PublishedName = 'tunes' | 'aliases';

/** The copy beside this code, null when there is no telling where that is:
 *  against the page, or, in a worker (which has no document), against the
 *  worker's own script — at the root of the site, as the page's bundle. */
function ownCopy(): string | null {
  const here = typeof document !== 'undefined' ? document.baseURI
    : typeof location !== 'undefined' ? location.href : null;
  if (!here) return null;
  try { return new URL('data/thesession/', here).href; } catch { return null; }
}

/** `url`'s bytes, streamed: `onBytes` with the count so far, given up after
 *  `stallMs` without a byte (the first one included) as a RequestTimeoutError.
 *  A status other than 2xx throws an HttpError. */
async function downloadBytes(url: string, stallMs: number, onBytes?: (loaded: number) => void, init?: RequestInit): Promise<Uint8Array> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new NetworkFailure('offline');
  const ctrl = new AbortController();
  let timer = setTimeout(() => ctrl.abort(), stallMs);
  const touch = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), stallMs); };
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) throw new HttpError(res.status, `${url}: ${res.status}`);
    if (!res.body) return new Uint8Array(await res.arrayBuffer());
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      touch();
      chunks.push(value);
      loaded += value.length;
      onBytes?.(loaded);
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  } catch (e) {
    // Given up for silence: a timeout, said as such — not the AbortError a
    // cancel would be.
    if (ctrl.signal.aborted) throw new RequestTimeoutError();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** JSON, or a failure of the network when it is none: a Wi-Fi login page
 *  answered in the server's place. */
export function parsedJson(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new NetworkFailure('not_json'); }
}

function publishedFile(v: unknown): PublishedFile | null {
  if (typeof v !== 'object' || v === null) return null;
  const f = v as Record<string, unknown>;
  if (typeof f['sha'] !== 'string' || !f['sha']) return null;
  return { sha: f['sha'], date: typeof f['date'] === 'string' ? f['date'] : '', rows: typeof f['rows'] === 'number' ? f['rows'] : 0 };
}

/** The meta.json at `base`; null when it is not there or not one — a 404, a
 *  page that is no JSON (a server answering its index page for any path).
 *  The network's failures, and a server down or refusing for now (5xx, 429),
 *  throw. */
async function metaAt(base: string, stallMs: number): Promise<PublishedData | null> {
  let bytes: Uint8Array;
  try {
    // Asked of the server every time: it changes every week under one name.
    bytes = await downloadBytes(`${base}meta.json`, stallMs, undefined, { cache: 'no-cache' });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500 && e.status !== 429) return null;
    throw e;
  }
  let json: unknown;
  try { json = JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
  const files = (json as { files?: Record<string, unknown> } | null)?.files;
  const tunes = publishedFile(files?.['tunes']), aliases = publishedFile(files?.['aliases']);
  return tunes && aliases ? { base, tunes, aliases } : null;
}

/** The published copy: the one beside this code, else the deployed site's.
 *  Null when neither is there (not deployed yet); throws when the network or
 *  the server failed — the copy beside's failure standing over the other's
 *  "not there", so that a failure never passes for an absence. */
export async function readPublishedData(stallMs: number): Promise<PublishedData | null> {
  const own = ownCopy();
  let failed: unknown = null;
  const mine = own ? await metaAt(own, stallMs).catch((e: unknown) => { failed = e; return null; }) : null;
  if (mine) return mine;
  const theirs = own === PUBLISHED_DATA ? null : await metaAt(PUBLISHED_DATA, stallMs);
  if (theirs) return theirs;
  if (failed) throw failed;
  return null;
}

/** One of the published copy's files (parsedJson reads it), from the copy its
 *  meta came from. Revalidated rather than taken from the HTTP cache unasked:
 *  the meta was, and a file a week older than it would be stored as the new
 *  one. */
export function readPublishedFile(data: PublishedData, name: PublishedName, stallMs: number, onBytes?: (loaded: number) => void): Promise<Uint8Array> {
  return downloadBytes(`${data.base}${name}.json`, stallMs, onBytes, { cache: 'no-cache' });
}

/** The repository's own file at `main` (raw, then media for an LFS pointer):
 *  the last resort, see above. */
export async function readRepositoryFile(path: string, stallMs: number, onBytes?: (loaded: number) => void): Promise<Uint8Array> {
  let bytes = await downloadBytes(rawDataUrl('main', path), stallMs, onBytes);
  if (isLfsPointer(bytes)) bytes = await downloadBytes(lfsDataUrl('main', path), stallMs, onBytes);
  return bytes;
}

/** The repository's last commit of `path`, null when GitHub cannot say. */
export async function repositoryCommit(path: string, stallMs: number): Promise<string | null> {
  try {
    const url = `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}/commits?path=${encodeURIComponent(path)}&per_page=1`;
    const list = parsedJson(await downloadBytes(url, stallMs)) as Array<{ sha?: unknown }>;
    return typeof list[0]?.sha === 'string' ? list[0].sha : null;
  } catch {
    return null;
  }
}
