// ── TheSession popularity history, precomputed (2026-10-26) ───────────────────
// The trending module's history, built once here instead of on every device:
// a first sync in the browser replays ~360 weekly snapshots, ~267 MB, which is
// minutes of waiting — fine once in the app, absurd for the standalone
// Trending page, which has nothing to keep it in. Served as
// data/popularity.json next to the app (~14 MB, ~0.7 MB as GitHub Pages sends
// it compressed); both the page and the app's first sync start from it.
//
// Read by src/trending/publishedHistory.ts. Same walk as
// services/trendingSyncService.ts, in plain JS for Node — keep
// the two in step (the file format is trending/db.ts's PopularityDb). It
// starts from the file already published, so a weekly run fetches one or two
// snapshots; only when that file cannot be had (first deploy) does it replay
// the whole history.
//
// GitHub or its LFS storage failing does not hold a deploy back (2026-12-29):
// what is published already goes out again with the weeks that could be read,
// and the next run adds the others. Only a run with nothing to start from fails.
//
//   node scripts/build-popularity.mjs [--out dist/data/popularity.json] [--from <url|path|none>]
//
// GITHUB_TOKEN, when set (the deploy workflow), lifts the API's 60 requests an
// hour: the commit list alone is four of them.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const OWNER = 'adactio';
const REPO = 'TheSession-data';
const FILE_PATH = 'json/tune_popularity.json';
const PUBLISHED = 'https://batpapa.github.io/Cadence/data/popularity.json';
const BATCH_SIZE = 10;
/** A server that takes the request and says nothing must not hold the deploy either. */
const TIMEOUT_MS = 120_000;

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const out = arg('--out', 'dist/data/popularity.json');
const from = arg('--from', PUBLISHED);

const apiHeaders = process.env.GITHUB_TOKEN
  ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' }
  : { Accept: 'application/vnd.github+json' };

async function fetchAllCommits() {
  const commits = [];
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/repos/${OWNER}/${REPO}/commits?path=${encodeURIComponent(FILE_PATH)}&per_page=100&page=${page}`;
    const res = await fetch(url, { headers: apiHeaders, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`GitHub commits fetch failed: ${res.status}`);
    const data = await res.json();
    if (data.length === 0) break;
    for (const c of data) commits.push({ sha: c.sha, date: c.commit.committer.date });
    if (data.length < 100) break;
  }
  return commits.reverse(); // newest-first from the API; applied oldest-first
}

async function snapshotText(url, sha) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Snapshot fetch failed (${sha}): ${res.status}`);
  return res.text();
}

/** Since 2026-12-13 the repository keeps its JSON in Git LFS: for a commit
 *  made since, raw.githubusercontent.com gives the LFS pointer and
 *  media.githubusercontent.com the file (404 there for an older commit).
 *  src/services/theSessionData.ts's rule — keep the two in step. */
async function fetchSnapshot(sha) {
  let text = await snapshotText(`https://raw.githubusercontent.com/${OWNER}/${REPO}/${sha}/${FILE_PATH}`, sha);
  if (text.length <= 1024 && text.startsWith('version https://git-lfs.github.com/spec/')) {
    text = await snapshotText(`https://media.githubusercontent.com/media/${OWNER}/${REPO}/${sha}/${FILE_PATH}`, sha);
  }
  return JSON.parse(text);
}

/** trendingSyncService.ts's applySnapshot, line for line. */
function applySnapshot(db, date, entries) {
  const prevCount = db.snapshots.length;
  const seen = new Map();
  for (const e of entries) {
    const count = typeof e.tunebooks === 'string' ? parseInt(e.tunebooks, 10) : e.tunebooks;
    seen.set(e.tune_id, count);
    db.names[e.tune_id] = e.name;
  }
  db.snapshots.push(date);
  for (const [id, values] of Object.entries(db.tunes)) values.push(seen.has(id) ? seen.get(id) : null);
  for (const id of seen.keys()) {
    if (!(id in db.tunes)) db.tunes[id] = [...new Array(prevCount).fill(null), seen.get(id)];
  }
}

const isDb = (d) => d && Array.isArray(d.snapshots) && d.tunes && d.names;

async function loadStart() {
  if (from === 'none') return null;
  try {
    const text = /^https?:/.test(from)
      ? await (async () => { const r = await fetch(from); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })()
      : existsSync(from) ? readFileSync(from, 'utf8') : null;
    const db = text && JSON.parse(text);
    if (isDb(db)) return db;
  } catch (e) {
    console.warn(`[popularity] no usable starting file at ${from} (${e.message}): full history`);
  }
  return null;
}

const start = await loadStart();
const db = start ?? { snapshots: [], tunes: {}, names: {} };

try {
  const known = new Set(db.snapshots);
  const pending = (await fetchAllCommits()).filter(c => !known.has(c.date));
  console.log(`[popularity] ${db.snapshots.length} snapshots to start from, ${pending.length} to add`);

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const batch = pending.slice(i, i + BATCH_SIZE);
    const snapshots = await Promise.allSettled(batch.map(c => fetchSnapshot(c.sha)));
    // In order, and no further than the first one missing: a week can only be
    // added at the end.
    batch.forEach((c, j) => {
      if (snapshots[j].status === 'rejected') throw snapshots[j].reason;
      applySnapshot(db, c.date, snapshots[j].value);
    });
    console.log(`[popularity] ${Math.min(i + BATCH_SIZE, pending.length)}/${pending.length}`);
  }
} catch (e) {
  if (!start) throw e;
  console.log(`::warning::[popularity] TheSession-data could not be read to the end (${e.message}): history published up to ${db.snapshots.at(-1)}`);
}

mkdirSync(dirname(out), { recursive: true });
// Where the figures come from, and their licence, for whoever comes across the
// file on its own — as publish-thesession-data.mjs's meta.json says of the others.
writeFileSync(out, JSON.stringify({
  source: `https://github.com/${OWNER}/${REPO}`,
  license: 'https://opendatacommons.org/licenses/odbl/1-0/',
  snapshots: db.snapshots, tunes: db.tunes, names: db.names,
}));
console.log(`[popularity] ${out}: ${db.snapshots.length} snapshots, ${Object.keys(db.tunes).length} tunes, last ${db.snapshots.at(-1)}`);
