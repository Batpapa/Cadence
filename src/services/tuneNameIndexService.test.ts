import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUBLISHED_DATA } from './theSessionData';
import { buildDatabase } from '../../scripts/thesession-database.mjs';

// ── The tune-name index, kept by the sync of TheSession's data ──────────────
// (2026-12-21) — from database.json, in a worker in the app, here on the page
// (no Worker in Node). This module reads what it stored, and waits for the
// sync only when nothing is.

const TUNES = [
  { tune_id: '55', setting_id: '55', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor', abc: 'GAG', date: '2001-01-01 00:00:00', username: 'x', composer: '' },
  { tune_id: '55', setting_id: '12', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Amixolydian', abc: 'ABA', date: '2002-01-01 00:00:00', username: 'x', composer: '' },
];
const ALIASES = [{ tune_id: '55', alias: 'Kesh Jig, The' }];
const database = (tunes = TUNES) => buildDatabase(tunes, ALIASES, [{ tune_id: '55', setting_id: '55', popularity: '1' }], [{ tune_id: '55', tunebooks: '10' }]);
const META = `${PUBLISHED_DATA}meta.json`, DB = `${PUBLISHED_DATA}database.json`;
const meta = (sha: string) => ({ files: { database: { sha, date: '', rows: 1 } } });

function serve(answers: Record<string, unknown>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    asked.push(url);
    if (!(url in answers)) return new Response('', { status: 404 });
    const a = answers[url];
    if (a === 'network') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(a));
  });
  return asked;
}

/** A new tab: the modules afresh (each keeps what it read for the tab's life). */
const tab = async () => {
  vi.resetModules();
  return { names: await import('./tuneNameIndexService'), db: await import('./tuneIndexDb'), sync: await import('./theSessionOfflineSync') };
};

beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the tune-name index', () => {
  it('waits, on a first visit, for the sync to bring the names, stored as written under their export, shown in natural order', async () => {
    const asked = serve({ [META]: meta('x1'), [DB]: database() });
    const { names, db } = await tab();
    expect(await names.ensureTuneNameIndex()).toEqual([{ id: 55, name: 'The Kesh', type: 'jig', meter: '6/8', mode: 'Gmajor' }]);
    expect(asked).toEqual([META, DB]);
    expect(await db.loadTuneNameIndexDb()).toEqual({ commitSha: 'x1', tunes: [{ id: 55, name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor' }] });
  });

  it('gives the names kept at once, the sync looking at the published copy behind', async () => {
    serve({ [META]: meta('x1'), [DB]: database() });
    await (await tab()).sync.ensureTheSessionData();
    const asked = serve({ [META]: meta('x1') });
    const { names } = await tab();
    expect((await names.ensureTuneNameIndex())[0]!.name).toBe('The Kesh');
    await names.ensureTuneNameIndex();
    expect(asked).toEqual([META]);
  });

  it('keeps the names kept when the published copy cannot be read, asking nothing of GitHub', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    serve({ [META]: meta('x1'), [DB]: database() });
    await (await tab()).sync.ensureTheSessionData();
    const asked = serve({ [META]: 'network' });
    const { names } = await tab();
    expect(await names.ensureTuneNameIndex()).toHaveLength(1);
    expect(asked.every(u => u.startsWith(PUBLISHED_DATA))).toBe(true);
  });

  it('fails when there are none and none can be had — the caller searches TheSession then — never reading the repository', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const asked = serve({ [META]: 'network' });
    const { names } = await tab();
    await expect(names.ensureTuneNameIndex()).rejects.toThrow();
    expect(asked.some(u => /githubusercontent|api\.github\.com/.test(u))).toBe(false);
  });

  it('reads the names again in the same tab once the sync brought another export', async () => {
    serve({ [META]: meta('x1'), [DB]: database() });
    await (await tab()).sync.ensureTheSessionData();
    const renamed = TUNES.map(r => ({ ...r, name: 'Kesh Jig, The' }));
    serve({ [META]: meta('x2'), [DB]: database(renamed) });
    const { names, sync } = await tab();
    expect((await names.ensureTuneNameIndex())[0]!.name).toBe('The Kesh');
    await sync.ensureTheSessionData();
    await new Promise(r => setTimeout(r, 20));
    expect((await names.ensureTuneNameIndex())[0]!.name).toBe('The Kesh Jig');
    expect(names.cachedTuneName(55)).toBe('The Kesh Jig');
  });
});
