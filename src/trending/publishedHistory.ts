import type { PopularityDb } from './db';
import { fetchWithin, networkTrouble, HttpError } from '../services/networkRequest';

// ── The popularity history as published with the site (2026-10-26) ──────────
// scripts/build-popularity.mjs builds it at every deploy and every Monday:
// data/popularity.json, next to the app. The standalone Trending page reads
// nothing else; the app starts its first sync from it instead of replaying
// ~360 weekly snapshots from GitHub.
//
// Tried where the page is served from first — the deployed site, or the dev
// server with a file built by the script — then on the deployed site itself,
// which GitHub Pages serves to any origin.

const PUBLISHED = 'https://batpapa.github.io/Cadence/data/popularity.json';

const isDb = (d: unknown): d is PopularityDb =>
  typeof d === 'object' && d !== null
  && Array.isArray((d as PopularityDb).snapshots)
  && typeof (d as PopularityDb).tunes === 'object'
  && typeof (d as PopularityDb).names === 'object';

/** Null when the file is not there (not deployed yet, a dev server without
 *  it) or not usable. A failure of the network itself THROWS since 2026-12-06:
 *  read as "not there", it sent the first sync replaying ~360 snapshots from
 *  GitHub (about 267 MB) in silence, over the very connection that had just
 *  failed. Now the module says it could not load, and the user retries. */
async function tryFetch(url: string): Promise<PopularityDb | null> {
  let res: Response;
  try {
    res = await fetchWithin(url, 60_000, { cache: 'no-cache' });
  } catch (e) {
    if (networkTrouble(e)) throw e;
    return null;
  }
  // A server down or refusing for now (5xx, 429) is the network's kind of
  // failure, not a file that is not there: same answer.
  if (res.status >= 500 || res.status === 429) throw new HttpError(res.status, `HTTP ${res.status}`);
  if (!res.ok) return null;
  try {
    const data: unknown = await res.json();
    return isDb(data) && data.snapshots.length > 0 ? data : null;
  } catch {
    return null;
  }
}

/** `local`: the file's URL relative to the page — `data/popularity.json` from
 *  the app, `../data/popularity.json` from a page one folder down. Null when
 *  neither copy is there (not deployed yet); throws when the network or the
 *  server failed. */
export async function fetchPublishedHistory(local: string): Promise<PopularityDb | null> {
  const own = new URL(local, document.baseURI).href;
  // The deployed copy is still asked when this one failed: it may answer. When
  // neither gives the file, this one's failure stands over the other's "not
  // there" — a failure must never pass for an absence.
  let failed: unknown = null;
  const mine = await tryFetch(own).catch((e: unknown) => { failed = e; return null; });
  if (mine) return mine;
  const theirs = own === PUBLISHED ? null : await tryFetch(PUBLISHED);
  if (theirs) return theirs;
  if (failed) throw failed;
  return null;
}
