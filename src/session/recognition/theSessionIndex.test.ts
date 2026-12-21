import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTheSessionIndex, loadTheSessionIndex, rebuildTheSessionIndex, theSessionBuildDue } from './theSessionIndex';
import { THESESSION_INDEX_DESCRIPTOR } from './externalIndex';
import { ABC_READER_VERSION } from './abcContour';
import type { BuiltIndexMeta, ContourMaker, TuneIndexData } from './indexStore';
import { kvDelete, kvGet, kvSet } from '../db';
import { PUBLISHED_DATA } from '../../services/theSessionData';
import { buildDatabase } from '../../../scripts/thesession-database.mjs';

/** The keys whose deletion is over, as it ends: a read would not tell, as
 *  IndexedDB holds a read back behind a deletion started before it. */
const deleted = vi.hoisted(() => new Set<string>());
vi.mock('../db', async importOriginal => {
  const db = await importOriginal<typeof import('../db')>();
  return { ...db, kvDelete: async (key: string) => { await db.kvDelete(key); deleted.add(key); } };
});

// ── TheSession's index, built on the device (2026-12-18) ─────────────────────

const row = (setting: string, tune: string, name: string, abc: string, extra: Record<string, string> = {}) =>
  ({ tune_id: tune, setting_id: setting, name, type: 'jig', meter: '6/8', mode: 'Gmajor', abc, date: '2026-01-01', username: 'x', composer: '', ...extra });

const TUNES = [
  row('1', '1', 'Kesh, The', 'GAG GAB'),
  row('5', '1', 'Kesh, The', 'gag gab', { composer: 'Trad' }),
  // tunes.json repeats a few rows word for word
  row('5', '1', 'Kesh, The', 'gag gab', { composer: 'Trad' }),
  row('2', '2', "Cooley's", 'EBBA', { type: 'reel', meter: '4/4', mode: 'Edorian' }),
];
const ALIASES = [
  { tune_id: '1', alias: 'Kesh Jig', name: 'Kesh, The' },
  // the name itself among the aliases, and an alias twice: each once
  { tune_id: '1', alias: 'Kesh, The', name: 'Kesh, The' },
  { tune_id: '1', alias: 'Kesh Jig', name: 'Kesh, The' },
  { tune_id: '2', alias: 'Cooleys', name: "Cooley's" },
  // a tune with no setting
  { tune_id: '9', alias: 'Nobody', name: 'Nobody' },
];

/** A reader that says what it read: "c:<abc>", nothing for "x". */
function reader(): { made: string[]; contours: ContourMaker } {
  const made: string[] = [];
  return { made, contours: async () => s => { made.push(s.abc); return s.abc === 'x' ? null : `c:${s.abc}`; } };
}

describe('building it', () => {
  it('keeps each setting once, with the fields of FolkFriend\'s index, the ABC apart', async () => {
    const { made, contours } = reader();
    const { data } = await buildTheSessionIndex(TUNES, ALIASES, undefined, contours);
    expect(Object.keys(data.indexData.settings)).toEqual(['1', '2', '5']);
    expect(made).toEqual(['GAG GAB', 'gag gab', 'EBBA']);
    expect(data.indexData.settings['5']).toEqual({ tune_id: '1', meter: '6/8', mode: 'Gmajor', abc: '', dance: 'jig', contour: 'c:gag gab', composer: 'Trad' });
    expect(data.indexData.settings['2']).toMatchObject({ dance: 'reel', meter: '4/4', mode: 'Edorian' });
    expect(data.indexData.settings['2']).not.toHaveProperty('composer');
    expect(data.abcStrings).toEqual({ '1': 'GAG GAB', '5': 'gag gab', '2': 'EBBA' });
  });

  it('names a tune as TheSession writes it, then its aliases as written, each once', async () => {
    const { data } = await buildTheSessionIndex(TUNES, ALIASES, undefined, reader().contours);
    expect(data.indexData.aliases).toEqual({ '1': ['Kesh, The', 'Kesh Jig'], '2': ["Cooley's", 'Cooleys'] });
  });

  it('keeps a contour nothing can be played of empty', async () => {
    const { data } = await buildTheSessionIndex([row('3', '3', 'Empty', 'x')], [], undefined, reader().contours);
    expect(data.indexData.settings['3']!.contour).toBe('');
  });

  it('makes again only the contours of settings whose ABC, meter or mode changed', async () => {
    const first = await buildTheSessionIndex(TUNES, ALIASES, undefined, reader().contours);
    const { made, contours } = reader();
    const changed = [
      row('1', '1', 'Kesh, The', 'GAG GAB', { mode: 'Gmixolydian' }),
      row('5', '1', 'Kesh, The', 'gag gab'),
      row('2', '2', "Cooley's", 'EBBB', { type: 'reel', meter: '4/4', mode: 'Edorian' }),
      row('7', '2', "Cooley's", 'new'),
    ];
    const again = await buildTheSessionIndex(changed, ALIASES, first.data, contours);
    expect(made).toEqual(['GAG GAB', 'EBBB', 'new']);
    expect(again).toMatchObject({ made: 3, kept: 1 });
    expect(again.data.indexData.settings['5']!.contour).toBe('c:gag gab');
    expect(again.data.indexData.settings['2']!.contour).toBe('c:EBBB');
  });

  it('does not even ready the reader when every contour is kept', async () => {
    const first = await buildTheSessionIndex(TUNES, ALIASES, undefined, reader().contours);
    const again = await buildTheSessionIndex(TUNES, ALIASES, first.data, () => { throw new Error('reader readied'); });
    expect(again).toMatchObject({ made: 0, kept: 3 });
  });

  it('refuses what is not TheSession-data\'s', async () => {
    await expect(buildTheSessionIndex({ settings: {} }, ALIASES, undefined, reader().contours)).rejects.toThrow();
    await expect(buildTheSessionIndex([], ALIASES, undefined, reader().contours)).rejects.toThrow();
    await expect(buildTheSessionIndex(TUNES, {}, undefined, reader().contours)).rejects.toThrow();
  });
});

// ── Where it is built from, and when ─────────────────────────────────────────

const d = THESESSION_INDEX_DESCRIPTOR;
const KEY = 'theSessionIndex';
const META_KEY = 'theSessionIndexMeta';
const TOM = 'tuneIndex';
const today = () => Math.floor(Date.now() / 86_400_000);

const meta = (sha: string) => ({ files: { database: { sha, date: '2026-12-14', rows: 2 } } });

/** database.json as the deploy makes it from these rows (the popularity files
 *  play no part in this index). */
const database = (tunes: unknown, aliases: unknown = ALIASES) => buildDatabase(tunes, aliases,
  [{ tune_id: '1', setting_id: '1', popularity: '1' }], [{ tune_id: '1', tunebooks: '10' }]);

type Answer = unknown | number | 'network';
/** fetch answering each URL from `answers` (a body as JSON, a status, or a
 *  network failure), 404 for any other; the URLs asked, in order. */
function serve(answers: Record<string, Answer>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    if (!(url in answers)) return new Response('', { status: 404 });
    const a = answers[url];
    if (a === 'network') throw new TypeError('Failed to fetch');
    if (typeof a === 'number') return new Response('', { status: a });
    return new Response(typeof a === 'string' ? a : JSON.stringify(a));
  });
  return asked;
}

const published = (sha = 't1', tunes: unknown = TUNES): Record<string, Answer> => ({
  [`${PUBLISHED_DATA}meta.json`]: meta(sha),
  [`${PUBLISHED_DATA}database.json`]: database(tunes),
});

/** FolkFriend's build, as a device downloaded it before. */
const TOM_COPY: TuneIndexData = {
  indexData: { settings: { '1': { tune_id: '1', meter: '6/8', mode: 'Gmajor', abc: '', dance: 'jig', contour: 'tom' } }, aliases: { '1': ['kesh, the'] } },
  abcStrings: { '1': 'GAG GAB' },
};

beforeEach(async () => {
  for (const k of [KEY, META_KEY, TOM, `${TOM}Meta`]) await kvDelete(k);
});
afterEach(() => vi.unstubAllGlobals());

/** Lets the deletions started without waiting land. */
const settle = () => new Promise(r => setTimeout(r, 20));

/** The meta a successful look last week left, due for a look again. */
async function makeDue(): Promise<void> {
  await kvSet(META_KEY, { ...(await kvGet<BuiltIndexMeta>(META_KEY)), nextCheck: 0 });
}

describe('a recognition starting', () => {
  it('waits for a first build only on a device with no copy at all, kept with what it was built from', async () => {
    const asked = serve(published());
    const steps: string[] = [];
    const loaded = await loadTheSessionIndex(d, p => steps.push(p.phase), reader().contours);
    expect(Object.keys(loaded.indexData.settings)).toEqual(['1', '2', '5']);
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`, `${PUBLISHED_DATA}database.json`]);
    expect((await kvGet<TuneIndexData>(KEY))?.abcStrings['5']).toBe('gag gab');
    const kept = await kvGet<BuiltIndexMeta>(META_KEY);
    // built from the export database.json was made of — under both names the
    // meta kept when it was built from two files
    expect(kept).toMatchObject({ built: { tunes: 't1', aliases: 't1', reader: ABC_READER_VERSION }, checkedBy: ABC_READER_VERSION });
    // looked at again in a week: TheSession-data exports weekly
    expect(d.maxAgeDays).toBe(7);
    expect(kept?.nextCheck).toBe(today() + 7);
    expect(steps).toEqual(expect.arrayContaining(['loading', 'downloading', 'processing', 'contours']));
  });

  it('starts at once on the copy kept, even when a newer one is due — never building it', async () => {
    serve(published());
    const first = await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    const asked = serve(published('t2'));
    const { made, contours } = reader();
    expect(await loadTheSessionIndex(d, undefined, contours)).toEqual(first);
    expect(asked).toEqual([]);
    expect(made).toEqual([]);
  });

  it('starts at once on FolkFriend\'s build while there is none of ours', async () => {
    await kvSet(TOM, TOM_COPY);
    const asked = serve(published());
    expect(await loadTheSessionIndex(d, undefined, reader().contours)).toEqual(TOM_COPY);
    expect(asked).toEqual([]);
  });

  // No last resort in TheSession-data's repository any more (the user,
  // 2026-12-21): its LFS bandwidth is adactio's own.
  it('never reads TheSession-data itself, even with no published copy and nothing kept', async () => {
    const asked = serve({});
    await expect(loadTheSessionIndex(d, undefined, reader().contours)).rejects.toThrow();
    expect(asked.some(u => /githubusercontent|api\.github\.com/.test(u))).toBe(false);
  });

  // A device that built its copy from tunes.json and aliases.json is not built
  // again for the change of file: database.json is of the same export.
  it('takes a copy built from tunes.json and aliases.json as built from the same export', async () => {
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    const before = (await kvGet<BuiltIndexMeta>(META_KEY))!;
    await kvSet(META_KEY, { ...before, built: { ...before.built!, tunes: 't1', aliases: 't1' }, nextCheck: 0 });
    const asked = serve(published('t1'));
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('unchanged');
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
  });

  it('is not built again for a commit of the popularity files alone', async () => {
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    const asked = serve({
      [`${PUBLISHED_DATA}meta.json`]: { files: { database: { sha: 't1+p2', date: '', sources: { tunes: 't1', aliases: 't1' } } } },
      [`${PUBLISHED_DATA}database.json`]: database(TUNES),
    });
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('unchanged');
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
  });

  it('refuses a database.json of another format, keeping nothing of it', async () => {
    serve({ [`${PUBLISHED_DATA}meta.json`]: meta('t1'), [`${PUBLISHED_DATA}database.json`]: { ...database(TUNES), format: 2 } });
    await expect(loadTheSessionIndex(d, undefined, reader().contours)).rejects.toThrow(/format 2/);
    expect(await kvGet(KEY)).toBeUndefined();
  });

  it('fails only when nothing can be read and nothing is kept', async () => {
    serve({});
    await expect(loadTheSessionIndex(d, undefined, reader().contours)).rejects.toThrow();
    expect(await kvGet(KEY)).toBeUndefined();
  });
});

describe('a build in the background', () => {
  it('is not due before its weekly look, nor on a device that never had a copy', async () => {
    expect(await theSessionBuildDue(d)).toBe(false);
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    expect(await theSessionBuildDue(d)).toBe(false);
    const asked = serve(published('t2'));
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('fresh');
    expect(asked).toEqual([]);
    await makeDue();
    expect(await theSessionBuildDue(d)).toBe(true);
  });

  it('is due on a device that kept FolkFriend\'s build, or for another reader version', async () => {
    await kvSet(`${TOM}Meta`, { v: 20000 });
    expect(await theSessionBuildDue(d)).toBe(true);
    await kvSet(META_KEY, { nextCheck: today() + 7, checkedBy: ABC_READER_VERSION - 1 });
    expect(await theSessionBuildDue(d)).toBe(true);
  });

  it('downloads nothing when the published copy is the one the copy kept was built from', async () => {
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    const asked = serve(published());
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('unchanged');
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
    expect((await kvGet<BuiltIndexMeta>(META_KEY))?.nextCheck).toBe(today() + 7);
  });

  it('builds again when TheSession-data changed, reusing the contours of what did not — used from the next recognition on', async () => {
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    serve(published('t2', [...TUNES, row('8', '2', "Cooley's", 'added')]));
    const { made, contours } = reader();
    expect(await rebuildTheSessionIndex(d, contours)).toBe('built');
    expect(made).toEqual(['added']);
    expect((await kvGet<BuiltIndexMeta>(META_KEY))?.built?.tunes).toBe('t2');
    // the next recognition
    serve({});
    const next = await loadTheSessionIndex(d, undefined, reader().contours);
    expect(next.indexData.settings['8']!.contour).toBe('c:added');
  });

  it('makes every contour again under a new reader version, whatever the data', async () => {
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    const before = (await kvGet<BuiltIndexMeta>(META_KEY))!;
    await kvSet(META_KEY, { ...before, built: { ...before.built!, reader: ABC_READER_VERSION - 1 }, checkedBy: ABC_READER_VERSION - 1 });
    serve(published());
    const { made, contours } = reader();
    expect(await rebuildTheSessionIndex(d, contours)).toBe('built');
    expect(made).toEqual(['GAG GAB', 'gag gab', 'EBBA']);
    expect((await kvGet<BuiltIndexMeta>(META_KEY))?.built?.reader).toBe(ABC_READER_VERSION);
  });

  it('keeps the copy kept when the download fails, and looks again the next day', async () => {
    serve(published());
    const first = await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    const built = (await kvGet<BuiltIndexMeta>(META_KEY))!.built;
    serve({ ...published('t2'), [`${PUBLISHED_DATA}database.json`]: 500 });
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('failed');
    expect(await kvGet(KEY)).toEqual(first);
    expect(await kvGet<BuiltIndexMeta>(META_KEY)).toEqual({ built, nextCheck: today() + 1, checkedBy: ABC_READER_VERSION });
  });

  it('keeps the copy kept when the build is cut short', async () => {
    serve(published());
    const first = await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    const before = await kvGet<BuiltIndexMeta>(META_KEY);
    // the page closed during the download: nothing after it ever runs
    const answers = published('t2');
    vi.stubGlobal('fetch', (url: string) => (url.endsWith('meta.json')
      ? Promise.resolve(new Response(JSON.stringify(answers[url])))
      : new Promise<Response>(() => {})));
    void rebuildTheSessionIndex(d, reader().contours);
    await settle();
    expect(await kvGet(KEY)).toEqual(first);
    expect(await kvGet<BuiltIndexMeta>(META_KEY)).toEqual(before);
    // …and when it throws
    serve(published('t2', [...TUNES, row('8', '2', "Cooley's", 'added')]));
    expect(await rebuildTheSessionIndex(d, async () => () => { throw new Error('a bug'); })).toBe('failed');
    expect(await kvGet(KEY)).toEqual(first);
  });

  it('keeps the copy kept when the published copy cannot be read, never reading the repository', async () => {
    serve(published());
    const first = await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    const asked = serve({ [`${PUBLISHED_DATA}meta.json`]: 'network' });
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('failed');
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
    expect(await kvGet(KEY)).toEqual(first);
    expect((await kvGet<BuiltIndexMeta>(META_KEY))?.nextCheck).toBe(today() + 1);
  });

  // Deleted by the time it says it is done: its worker is ended then, and any
  // deletion still under way with it ('tuneIndexMeta' was left so, 2026-12-18).
  it('replaces FolkFriend\'s build, having deleted it when it is done', async () => {
    await kvSet(TOM, TOM_COPY);
    await kvSet(`${TOM}Meta`, { v: 20000 });
    serve(published());
    deleted.clear();
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('built');
    expect([...deleted]).toEqual(expect.arrayContaining([TOM, `${TOM}Meta`]));
    expect((await kvGet<TuneIndexData>(KEY))?.indexData.aliases['1']).toEqual(['Kesh, The', 'Kesh Jig']);
    expect(await kvGet(TOM)).toBeUndefined();
    expect(await kvGet(`${TOM}Meta`)).toBeUndefined();
  });

  it('deletes what is left of FolkFriend\'s build on a weekly look, when it is done', async () => {
    serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    await makeDue();
    await kvSet(`${TOM}Meta`, { v: 20000 });
    serve(published());
    deleted.clear();
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('unchanged');
    expect([...deleted]).toEqual(expect.arrayContaining([TOM, `${TOM}Meta`]));
    expect(await kvGet(`${TOM}Meta`)).toBeUndefined();
  });

  it('leaves FolkFriend\'s build in use when the published copy cannot be read, without the repository', async () => {
    await kvSet(TOM, TOM_COPY);
    await kvSet(`${TOM}Meta`, { v: 20000 });
    const asked = serve({ [`${PUBLISHED_DATA}meta.json`]: 'network' });
    expect(await rebuildTheSessionIndex(d, reader().contours)).toBe('failed');
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
    expect(await kvGet(TOM)).toEqual(TOM_COPY);
    expect(await theSessionBuildDue(d)).toBe(false);
  });
});

describe('where it is read from', () => {
  it('reads the copy beside the code first, and its files from that same copy', async () => {
    vi.stubGlobal('location', { href: 'https://example.org/app/worker.js' });
    const own = 'https://example.org/app/data/thesession/';
    const asked = serve({
      [`${own}meta.json`]: meta('t1'), [`${own}database.json`]: database(TUNES),
      ...published('other'),
    });
    await loadTheSessionIndex(d, undefined, reader().contours);
    expect(asked).toEqual([`${own}meta.json`, `${own}database.json`]);
  });

  it('reads the deployed copy when there is none beside the code', async () => {
    vi.stubGlobal('location', { href: 'https://localhost/index.html' });
    const asked = serve(published());
    await loadTheSessionIndex(d, undefined, reader().contours);
    expect(asked[0]).toBe('https://localhost/data/thesession/meta.json');
    expect(asked.slice(1)).toEqual([`${PUBLISHED_DATA}meta.json`, `${PUBLISHED_DATA}database.json`]);
  });
});
