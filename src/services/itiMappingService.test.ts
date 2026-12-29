import { afterEach, expect, it, vi } from 'vitest';
import type { ItiMappingDb } from './itiMappingDb';

const stored = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('./itiMappingDb', () => ({
  loadItiMappingDb: async () => stored.db,
  saveItiMappingDb: async (db: unknown) => { stored.db = db; },
}));

import { ensureItiMapping } from './itiMappingService';

afterEach(() => { vi.unstubAllGlobals(); });

it('leaves the mapping as it was when a sync is cut short', async () => {
  const whole: ItiMappingDb = { total: 500, byItiId: { 1: { sessionId: 1, name: 'The Kesh' }, 2: { sessionId: 2, name: 'Cooley’s' } } };
  stored.db = whole;
  let reachable = 15;
  vi.stubGlobal('fetch', async (url: string) => {
    const page = Number(new URL(url).searchParams.get('page'));
    if (page > reachable) throw new TypeError('Failed to fetch');
    return Response.json({ total: 1000, pages: 20, tunes: [{ id: page, name: 'x', identifier: `https://www.irishtune.info/tune/${page}/` }] });
  });
  await expect(ensureItiMapping()).rejects.toThrow();
  expect(stored.db).toBe(whole);

  reachable = 20;
  expect(Object.keys((await ensureItiMapping()).byItiId)).toHaveLength(20);
  expect((stored.db as ItiMappingDb).total).toBe(1000);
});
