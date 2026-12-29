import { loadPopularityDb, savePopularityDb, type PopularityDb } from '../trending/db';
import { fetchPublishedHistory } from '../trending/publishedHistory';
import { HttpError, NetworkFailure, effectiveStatus, fetchWithin, readJson } from './networkRequest';
import { DATA_OWNER as OWNER, DATA_REPO as REPO, rawDataUrl, lfsDataUrl, isLfsPointer } from './theSessionData';

// ── TheSession popularity history sync ────────────────────────────────────────
// Ports Program.cs (TheSession_PopularityHistory) to the browser: both
// api.github.com and raw.githubusercontent.com send `Access-Control-Allow-Origin: *`,
// so the whole adactio/TheSession-data history is fetchable client-side with no
// server proxy. json/tune_popularity.json gets one commit a week — a full history
// crawl (first-ever sync on a device) is ~360 raw fetches (~740 KB each, ~267 MB
// total). To avoid holding all of that in memory at once, commits are processed in
// small batches: each batch is fetched, folded into the compact `PopularityDb`
// (numbers only), then dropped before the next batch starts. Later syncs on the
// same device just replay this exact same function on the handful of commits
// published since the last run (usually 0-1) — no separate "incremental" path.
//
// Only for the weeks the site itself does not have (2026-12-29): its own
// data/popularity.json is rebuilt every Monday, so GitHub — 60 anonymous calls
// an hour for a whole Wi-Fi network, about four per opening — is asked when
// that file has fallen behind, no more at every opening.

const FILE_PATH = 'json/tune_popularity.json';
const API_BASE = 'https://api.github.com';
const BATCH_SIZE = 10;
const CHECKPOINT_EVERY_N_BATCHES = 5;

const DAY_MS = 86_400_000;
/** Past this age, the last week on this device has a newer one after it. */
const WEEK_MS = 7 * DAY_MS;
/** Past this, the Monday rebuild has missed a week. */
const PUBLISHED_LATE_MS = 10 * DAY_MS;

/** How long ago the last week was taken; a date that cannot be read is an old one. */
function age(db: PopularityDb): number {
  const at = Date.parse(db.snapshots.at(-1) ?? '');
  return Number.isNaN(at) ? Infinity : Date.now() - at;
}

interface Commit {
  sha: string;
  date: string;
}

interface RawTuneEntry {
  name: string;
  tune_id: string;
  tunebooks: string | number;
}

/** `onPage` fires after each page lands, with the running commit count so
 *  far — the UI has SOMETHING to show ("N found so far, still counting")
 *  during this walk instead of a frozen 0/0, since the real total (how many
 *  are actually still PENDING) can't be known until this whole walk finishes
 *  and gets compared against what's already synced (see
 *  syncPopularityHistory). */
/** Past this, GitHub counts as not answering (2026-12-06): one snapshot is
 *  about 750 KB, so a minute is room enough, and a stalled one no longer
 *  holds « Synchronisation » on screen for ever. */
const GITHUB_TIMEOUT_MS = 60_000;

async function fetchAllCommits(onPage?: (foundSoFar: number) => void): Promise<Commit[]> {
  const commits: Commit[] = [];
  for (let page = 1; ; page++) {
    const url = `${API_BASE}/repos/${OWNER}/${REPO}/commits?path=${encodeURIComponent(FILE_PATH)}&per_page=100&page=${page}`;
    const res = await fetchWithin(url, GITHUB_TIMEOUT_MS);
    if (!res.ok) throw new HttpError(effectiveStatus(res), `GitHub commits fetch failed: ${res.status}`);
    const data = (await readJson(res)) as Array<{ sha: string; commit: { committer: { date: string } } }>;
    if (data.length === 0) break;
    for (const c of data) commits.push({ sha: c.sha, date: c.commit.committer.date });
    onPage?.(commits.length);
    if (data.length < 100) break;
  }
  commits.reverse(); // API returns newest-first; process oldest-first like Program.cs.
  return commits;
}

async function fetchSnapshot(sha: string): Promise<RawTuneEntry[]> {
  let text = await snapshotText(rawDataUrl(sha, FILE_PATH), sha);
  // a commit since the repository went to Git LFS (theSessionData.ts)
  if (isLfsPointer(text)) text = await snapshotText(lfsDataUrl(sha, FILE_PATH), sha);
  try { return JSON.parse(text) as RawTuneEntry[]; } catch { throw new NetworkFailure('not_json'); }
}

async function snapshotText(url: string, sha: string): Promise<string> {
  const res = await fetchWithin(url, GITHUB_TIMEOUT_MS);
  if (!res.ok) throw new HttpError(effectiveStatus(res), `Snapshot fetch failed (${sha}): ${res.status}`);
  return res.text();
}

/** Appends this snapshot's values to every known tuneId (null if absent this week),
 *  backfills brand-new tuneIds with leading nulls — same logic as Program.cs's ApplySnapshot. */
function applySnapshot(dbState: PopularityDb, date: string, entries: RawTuneEntry[]): void {
  const prevCount = dbState.snapshots.length;
  const seen = new Map<string, number>();
  for (const e of entries) {
    const count = typeof e.tunebooks === 'string' ? parseInt(e.tunebooks, 10) : e.tunebooks;
    seen.set(e.tune_id, count);
    dbState.names[e.tune_id] = e.name;
  }

  dbState.snapshots.push(date);
  for (const [id, values] of Object.entries(dbState.tunes)) {
    values.push(seen.has(id) ? seen.get(id)! : null);
  }
  for (const id of seen.keys()) {
    if (!(id in dbState.tunes)) {
      dbState.tunes[id] = [...new Array<null>(prevCount).fill(null), seen.get(id)!];
    }
  }
}

export type SyncProgress =
  // Still walking the commit-history pages — the eventual pending TOTAL
  // isn't known yet (it depends on comparing against what's already synced,
  // only possible once the full list is in), so this phase reports a running
  // count instead of a done/total fraction.
  | { phase: 'checking'; found: number }
  | { phase: 'syncing'; done: number; total: number };

/** Loads the local history, fetches+applies any commit published since the last
 *  sync (all of them, batched, on a device's very first run), persists after every
 *  few batches so an interrupted first sync doesn't lose all progress, and returns
 *  the up-to-date PopularityDb. Safe to call on every module open — nothing is
 *  asked of anyone while the last week known is less than a week old. */
export async function syncPopularityHistory(onProgress?: (p: SyncProgress) => void): Promise<PopularityDb> {
  let dbState = await loadPopularityDb();
  // A first sync on this device starts from the history published with the
  // site (2026-10-26) rather than from week one: under a megabyte to download
  // instead of ~267. Whatever it lacks — a week published since the last
  // deploy — the walk below adds as usual.
  //
  // Later syncs read it too, and keep it when it holds no less than this
  // device. It cannot be read, there is history to show: GitHub is asked.
  const local = dbState;
  if (age(local) > WEEK_MS) {
    const published = await fetchPublishedHistory('data/popularity.json').catch((e: unknown) => {
      if (local.snapshots.length === 0) throw e;
      return null;
    });
    if (published && published.snapshots.length >= local.snapshots.length && age(published) < age(local)) {
      dbState = published;
      await savePopularityDb(dbState);
    }
  }
  if (age(dbState) <= PUBLISHED_LATE_MS) return dbState;

  const weeksKept = dbState.snapshots.length;
  const known = new Set(dbState.snapshots);

  try {
    const allCommits = await fetchAllCommits(found => onProgress?.({ phase: 'checking', found }));
    const pending = allCommits.filter(c => !known.has(c.date));
    if (pending.length === 0) return dbState;

    const total = pending.length;
    let done = 0;
    onProgress?.({ phase: 'syncing', done, total });

    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      const snapshots = await Promise.all(batch.map(c => fetchSnapshot(c.sha)));
      for (let j = 0; j < batch.length; j++) {
        applySnapshot(dbState, batch[j]!.date, snapshots[j]!);
      }
      done += batch.length;
      onProgress?.({ phase: 'syncing', done, total });

      const batchIndex = Math.floor(i / BATCH_SIZE);
      if ((batchIndex + 1) % CHECKPOINT_EVERY_N_BATCHES === 0) {
        await savePopularityDb(dbState);
      }
    }
  } catch (e) {
    // GitHub failing (its limit is per Wi-Fi network) hid the history this
    // device already had (the user, 2026-12-06: show it, with a warning). What
    // was walked so far is kept too: every week applied is a whole week.
    if (dbState.snapshots.length === 0) throw e;
    if (dbState.snapshots.length > weeksKept) {
      await savePopularityDb(dbState).catch(() => { /* kept in memory for this visit */ });
    }
    throw new TrendingUpdateFailed(dbState, e);
  }

  await savePopularityDb(dbState);
  return dbState;
}

/** The update failed, but there is history to show: `db`, as far as it goes. */
export class TrendingUpdateFailed extends Error {
  constructor(readonly db: PopularityDb, cause: unknown) {
    super('trending_update_failed', { cause });
    this.name = 'TrendingUpdateFailed';
  }
}
