import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadTuneNameIndexDb, saveTuneNameIndexDb, emptyTuneNameIndexDb } from './tuneIndexDb';
import { PUBLISHED_DATA, rawDataUrl } from './theSessionData';

// ── The tune-name index, read from the copy published beside the app ────────
// (2026-12-18) — the same copy the recognition index is built from; the
// repository only when that copy cannot be read and nothing is stored.

const TUNES = [
  { tune_id: '55', setting_id: '55', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor', abc: '' },
  { tune_id: '55', setting_id: '12', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Amixolydian', abc: '' },
];
const META = { files: { tunes: { sha: 't1', date: '', rows: 2 }, aliases: { sha: 'a1', date: '', rows: 0 } } };
const API = 'https://api.github.com/repos/adactio/TheSession-data/commits?path=json%2Ftunes.json&per_page=1';

function serve(answers: Record<string, unknown>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    if (!(url in answers)) return new Response('', { status: 404 });
    const a = answers[url];
    if (a === 'network') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(a));
  });
  return asked;
}

/** The service afresh: it keeps what it read for the life of the tab. */
const service = async () => { vi.resetModules(); return import('./tuneNameIndexService'); };

beforeEach(async () => { await saveTuneNameIndexDb(emptyTuneNameIndexDb()); });
afterEach(() => vi.unstubAllGlobals());

describe('the tune-name index', () => {
  it('is read from the published copy, stored as written under its commit, shown in natural order', async () => {
    const asked = serve({ [`${PUBLISHED_DATA}meta.json`]: META, [`${PUBLISHED_DATA}tunes.json`]: TUNES });
    const tunes = await (await service()).ensureTuneNameIndex();
    expect(tunes).toEqual([{ id: 55, name: 'The Kesh', type: 'jig', meter: '6/8', mode: 'Gmajor' }]);
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`, `${PUBLISHED_DATA}tunes.json`]);
    expect(await loadTuneNameIndexDb()).toEqual({ commitSha: 't1', tunes: [{ id: 55, name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor' }] });
  });

  it('is not downloaded again while the published copy is the commit it was stored under', async () => {
    await saveTuneNameIndexDb({ commitSha: 't1', tunes: [{ id: 55, name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor' }] });
    const asked = serve({ [`${PUBLISHED_DATA}meta.json`]: META });
    expect((await (await service()).ensureTuneNameIndex())[0]!.name).toBe('The Kesh');
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
  });

  it('keeps what is stored when the published copy cannot be read, asking nothing of GitHub', async () => {
    await saveTuneNameIndexDb({ commitSha: 'old', tunes: [{ id: 55, name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor' }] });
    const asked = serve({ [`${PUBLISHED_DATA}meta.json`]: 'network' });
    expect(await (await service()).ensureTuneNameIndex()).toHaveLength(1);
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`]);
  });

  it('reads TheSession-data itself only with no published copy and nothing stored', async () => {
    const asked = serve({ [API]: [{ sha: 'r1' }], [rawDataUrl('main', 'json/tunes.json')]: TUNES });
    expect(await (await service()).ensureTuneNameIndex()).toHaveLength(1);
    expect(asked).toEqual([`${PUBLISHED_DATA}meta.json`, API, rawDataUrl('main', 'json/tunes.json')]);
    expect((await loadTuneNameIndexDb()).commitSha).toBe('r1');
  });
});
