import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  kvGet: async () => undefined,
  kvSet: async () => { throw new DOMException('full', 'QuotaExceededError'); },
  kvDelete: async () => {},
}));

import { loadExternalIndex } from './indexStore';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('gives the index downloaded, even when the device has no room to keep it', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async () => Response.json({
    settings: { 1: { tune_id: '1', meter: '4/4', mode: 'Dmajor', abc: 'DFA|', dance: 'reel', contour: 'abc' } },
    aliases: { 1: ['The Kesh'] },
  }));
  const index = await loadExternalIndex({ id: 'club', name: 'Club', url: 'https://example.org/index.json' });
  expect(index.indexData.settings['1']!.contour).toBe('abc');
});
