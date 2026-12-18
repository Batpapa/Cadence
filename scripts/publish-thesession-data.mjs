// ── TheSession's tunes and aliases, republished next to the app (2026-12-18) ──
// The app builds its TheSession recognition index ON THE DEVICE (contours by
// Cadence's own ABC reader) from adactio/TheSession-data's json/tunes.json and
// json/aliases.json; the tune-name index reads the same tunes.json. Since
// 2026-12-13 those files are in Git LFS: media.githubusercontent.com serves
// them uncompressed (tunes.json ~24.6 MB) and every download counts against the
// data repository's own LFS bandwidth. So the weekly deploy copies them once
// into data/thesession/ (GitHub Pages sends them compressed: ~6 MB and
// ~0.35 MB, measured 2026-12-18) and devices read that copy, never the
// repository itself.
//
// A file is fetched from TheSession-data only when its latest commit differs
// from the one the published copy says (meta.json): an unchanged week copies
// our own published file back. If GitHub cannot be reached, the published copy
// is kept as it is (a week late beats no index); with neither, the step fails.
//
//   node scripts/publish-thesession-data.mjs [--out dist/data/thesession] [--from <url|none>]
//
// GITHUB_TOKEN, when set (the deploy workflow), lifts the API's anonymous rate
// limit. Same raw-then-media rule as src/services/theSessionData.ts and
// scripts/build-popularity.mjs: keep the three in step.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OWNER = 'adactio';
const REPO = 'TheSession-data';
const FILES = { tunes: 'json/tunes.json', aliases: 'json/aliases.json' };
const PUBLISHED = 'https://batpapa.github.io/Cadence/data/thesession';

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
  const res = await fetch(url, { headers: apiHeaders });
  if (!res.ok) throw new Error(`GitHub commits fetch failed for ${path}: ${res.status}`);
  const [c] = await res.json();
  if (!c) throw new Error(`no commit for ${path}`);
  return { sha: c.sha, date: c.commit.committer.date };
}

async function text(url) {
  const res = await fetch(url);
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
function checked(name, t) {
  const rows = JSON.parse(t);
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`${name}: not a non-empty array`);
  return rows.length;
}

const published = from === 'none' ? null : await text(`${from}/meta.json`).then(JSON.parse).catch(() => null);
const meta = { files: {} };
mkdirSync(out, { recursive: true });

for (const [name, path] of Object.entries(FILES)) {
  const old = published?.files?.[name];
  let latest = null;
  try {
    latest = await latestCommit(path);
  } catch (e) {
    console.warn(`[thesession-data] ${e.message}`);
  }
  let body, version;
  if (old && (!latest || latest.sha === old.sha)) {
    // unchanged upstream (or GitHub unreachable): our own published copy
    body = await text(`${from}/${name}.json`);
    version = old;
    console.log(`[thesession-data] ${name}: published copy kept (${old.sha.slice(0, 7)}, ${old.date})${latest ? '' : ' — GitHub unreachable'}`);
  } else if (latest) {
    body = await fromRepository(path, latest.sha);
    version = latest;
    console.log(`[thesession-data] ${name}: fetched ${latest.sha.slice(0, 7)} (${latest.date})`);
  } else {
    throw new Error(`[thesession-data] ${name}: neither TheSession-data nor a published copy`);
  }
  const rows = checked(name, body);
  writeFileSync(join(out, `${name}.json`), body);
  meta.files[name] = { ...version, rows };
}

writeFileSync(join(out, 'meta.json'), JSON.stringify(meta));
console.log(`[thesession-data] ${out}: ${Object.entries(meta.files).map(([n, f]) => `${n} ${f.rows} rows`).join(', ')}`);
