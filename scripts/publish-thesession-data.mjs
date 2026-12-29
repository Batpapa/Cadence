// ── TheSession's tunes, republished next to the app (2026-12-18) ─────────────
// Devices keep a good deal of TheSession on themselves: the recognition index
// (contours made by Cadence's own ABC reader), the tune-name and alias indexes
// the search reads, the copy that imports a tune when TheSession cannot be
// reached. All of it comes from adactio/TheSession-data's weekly export, which
// has been in Git LFS since 2026-12-13: media.githubusercontent.com serves it
// uncompressed (tunes.json ~24.6 MB) and every download counts against the
// data repository's own LFS bandwidth. So the weekly deploy reads it once, and
// devices read what the deploy publishes in data/thesession/, never the
// repository.
//
// Since 2026-12-21 that is ONE file, database.json, made here from four of the
// export's (scripts/thesession-database.mjs says what is in it): json/tunes.json,
// json/aliases.json, json/setting_popularity.json, json/tune_popularity.json.
// meta.json says which export it is: its `sha`, the four files' commit when
// they share one, as every week — the sha the devices' indexes were stored
// under when built from tunes.json, so that they are not built again for the
// change of file.
//
// The export is read from TheSession-data only when one of the four files'
// latest commit differs from what the published database.json was made from:
// an unchanged week copies our own published file back. If GitHub cannot be
// reached, or its LFS storage does not give the files (its quota is not ours),
// the published one is kept as it is, under its own sha, so that the next run
// tries again (a week late beats no index, and beats a deploy that fails);
// with neither, the step fails.
//
// tunes.json and aliases.json are published as well, as they are, for the
// bundles of before database.json, until 2027-06-21 (the LEGACY marker in
// src/services/theSessionData.ts): then LEGACY_FILES goes, and with it the
// copies below.
//
//   node scripts/publish-thesession-data.mjs [--out dist/data/thesession] [--from <url|none>]
//
// GITHUB_TOKEN, when set (the deploy workflow), lifts the API's anonymous rate
// limit. Same raw-then-media rule as scripts/build-popularity.mjs: keep the two
// in step.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDatabase, DATABASE_FORMAT } from './thesession-database.mjs';

const OWNER = 'adactio';
const REPO = 'TheSession-data';
/** The export's files database.json is made from, in buildDatabase's order. */
const SOURCES = {
  tunes: 'json/tunes.json',
  aliases: 'json/aliases.json',
  setting_popularity: 'json/setting_popularity.json',
  tune_popularity: 'json/tune_popularity.json',
};
/** Published as they are for the bundles of before database.json, until 2027-06-21. */
const LEGACY_FILES = ['tunes', 'aliases'];
const PUBLISHED = 'https://batpapa.github.io/Cadence/data/thesession';

/** A server that takes the request and says nothing must not hold the deploy. */
const TIMEOUT_MS = 120_000;

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const out = arg('--out', 'dist/data/thesession');
const from = arg('--from', PUBLISHED);

const apiHeaders = process.env.GITHUB_TOKEN
  ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' }
  : { Accept: 'application/vnd.github+json' };

const POINTER_HEAD = 'version https://git-lfs.github.com/spec/';

/** The latest commit touching `path`: { sha, date }. */
async function latestCommit(path) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/commits?path=${encodeURIComponent(path)}&per_page=1`;
  const res = await fetch(url, { headers: apiHeaders, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GitHub commits fetch failed for ${path}: ${res.status}`);
  const [c] = await res.json();
  if (!c) throw new Error(`no commit for ${path}`);
  return { sha: c.sha, date: c.commit.committer.date };
}

async function text(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

/** `path` at `sha`: raw first, media when raw gives the LFS pointer. */
async function fromRepository(path, sha) {
  let t = await text(`https://raw.githubusercontent.com/${OWNER}/${REPO}/${sha}/${path}`);
  if (t.length <= 1024 && t.startsWith(POINTER_HEAD)) {
    t = await text(`https://media.githubusercontent.com/media/${OWNER}/${REPO}/${sha}/${path}`);
  }
  return t;
}

/** A dump worth publishing: a JSON array of rows, not empty. */
function checkedRows(name, t) {
  const rows = JSON.parse(t);
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`${name}: not a non-empty array`);
  return rows;
}

/** A database.json worth publishing: this format, tunes in it. */
function checkedDatabase(t) {
  const db = JSON.parse(t);
  if (db?.format !== DATABASE_FORMAT || !Array.isArray(db.tunes) || db.tunes.length === 0) throw new Error('database.json: not one of this format, or empty');
  return t;
}

/** The legacy files of the published copy, checked, copied as they are. */
async function keepLegacy() {
  for (const name of LEGACY_FILES) {
    const kept = published?.files?.[name];
    if (!kept) continue;
    const body = await text(`${from}/${name}.json`);
    checkedRows(name, body);
    writeFileSync(join(out, `${name}.json`), body);
    meta.files[name] = kept;
  }
}

/** database.json made from the export's four files, with those files; null,
 *  said in the log, when one of them cannot be had. */
async function makeDatabase() {
  try {
    const bodies = {};
    for (const [name, path] of Object.entries(SOURCES)) {
      bodies[name] = await fromRepository(path, latest[name].sha);
      console.log(`[thesession-data] ${name}: fetched ${latest[name].sha.slice(0, 7)} (${latest[name].date})`);
    }
    const rows = Object.fromEntries(Object.entries(bodies).map(([name, body]) => [name, checkedRows(name, body)]));
    return { bodies, rows, database: buildDatabase(rows.tunes, rows.aliases, rows.setting_popularity, rows.tune_popularity) };
  } catch (e) {
    console.log(`::warning::[thesession-data] the new export could not be read (${e.message})`);
    return null;
  }
}

/** One name for an export: its files' commit, the one they share every week —
 *  all of them when they do not. */
const exportSha = commits => [...new Set(commits.map(c => c.sha))].join('+');

const published = from === 'none' ? null : await text(`${from}/meta.json`).then(JSON.parse).catch(() => null);
const old = published?.files?.database;
/** `source` and `license`: for whoever comes across these files on their own. */
const meta = {
  source: `https://github.com/${OWNER}/${REPO}`,
  license: 'https://opendatacommons.org/licenses/odbl/1-0/',
  files: {},
};
mkdirSync(out, { recursive: true });

const latest = {};
for (const [name, path] of Object.entries(SOURCES)) {
  try {
    latest[name] = await latestCommit(path);
  } catch (e) {
    console.log(`::warning::[thesession-data] ${e.message}`);
  }
}
const known = Object.keys(SOURCES).every(name => latest[name]);
const sha = known ? exportSha(Object.values(latest)) : null;

// A new export: read, checked and made into one before anything is written.
const upToDate = known && old?.sha === sha;
let made = known && !upToDate ? await makeDatabase() : null;

// Unchanged upstream, or not to be had: our own published copy — when it reads
// as one of this format: one of another (DATABASE_FORMAT raised since) is made
// again.
let kept = null;
if (old && !made) {
  try {
    kept = checkedDatabase(await text(`${from}/database.json`));
  } catch (e) {
    console.warn(`[thesession-data] database: published copy not kept (${e.message})`);
    if (upToDate) made = await makeDatabase();
  }
}

if (kept) {
  console.log(`[thesession-data] database: published copy kept (${old.sha.slice(0, 7)}, ${old.date})`);
  writeFileSync(join(out, 'database.json'), kept);
  meta.files.database = old;
  await keepLegacy();
} else if (made) {
  const { bodies, rows, database } = made;
  writeFileSync(join(out, 'database.json'), JSON.stringify(database));
  meta.files.database = {
    sha,
    date: latest.tunes.date,
    rows: database.tunes.length,
    sources: Object.fromEntries(Object.entries(latest).map(([name, c]) => [name, c.sha])),
  };
  for (const name of LEGACY_FILES) {
    writeFileSync(join(out, `${name}.json`), bodies[name]);
    meta.files[name] = { ...latest[name], rows: rows[name].length };
  }
} else if (published?.files?.tunes && published?.files?.aliases) {
  // The export not to be had, and no database.json of this format to keep (the
  // first run since it, or one of another format): the legacy files kept,
  // without it — devices keep what they have, and the next run makes it. A
  // deploy is not failed for that week.
  console.log('::warning::[thesession-data] database: not to be had, and none to keep — left out this run');
  await keepLegacy();
} else {
  throw new Error('[thesession-data] database: neither TheSession-data nor a published copy');
}

writeFileSync(join(out, 'meta.json'), JSON.stringify(meta));
console.log(`[thesession-data] ${out}: ${Object.entries(meta.files).map(([n, f]) => `${n} ${f.rows} rows`).join(', ')}`);
