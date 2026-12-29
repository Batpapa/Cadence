import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Twin } from './twins';

// This device's key-value store, stood in for: what is tested is which copy
// of each index the key names, and that twins come back only under their key.
const kv = new Map<string, unknown>();
vi.mock('../db', () => ({
  kvGet: async (key: string) => kv.get(key),
  kvSet: async (key: string, value: unknown) => { kv.set(key, value); },
  kvHas: async (key: string) => kv.has(key),
}));

const { twinsSearchKey, keptTwins, keepTwins } = await import('./twinsKey');
const { THESESSION_INDEX_DESCRIPTOR } = await import('./externalIndex');

const bede = { id: 'bede', name: 'Bede', url: 'https://x.org/bede.json', maxAgeDays: 1 };
const plan = (over: Partial<{ cards: boolean; sourceOrder: string[] }> = {}) =>
  ({ cards: true, indexes: [THESESSION_INDEX_DESCRIPTOR, bede], sourceOrder: ['card', 'thesession', 'bede'], ...over });
const twin = (tuneId: string): Twin => ({ tuneId, settingId: tuneId, dance: 'reel', meter: '4/4', score: 0.8 });

beforeEach(() => {
  kv.clear();
  kv.set('theSessionIndex', {});
  kv.set('theSessionIndexMeta', { built: { tunes: 'a', aliases: 'b', reader: 1, at: 1000 }, nextCheck: 0 });
  kv.set('externalIndex:bede', {});
  kv.set('externalIndex:bedeMeta', { v: 20000 });
});

describe('the key of the twins\' search', () => {
  it('names each index\'s copy, the order and the cards', async () => {
    const key = await twinsSearchKey(plan(), () => 'cards-1');
    expect(key).toContain('thesession@');
    expect(key).toContain('built:1000');
    expect(key).toContain('v:20000');
    expect(key).toContain('cardContours4@cards-1');
    expect(await twinsSearchKey(plan(), () => 'cards-1')).toBe(key);
  });

  it('changes with a TheSession build, an index refreshed, the order, the cards, the cards switched off', async () => {
    const key = await twinsSearchKey(plan(), () => 'cards-1');
    const others: (string | null)[] = [];
    others.push(await twinsSearchKey(plan(), () => 'cards-2'));
    others.push(await twinsSearchKey(plan({ cards: false }), () => 'cards-1'));
    others.push(await twinsSearchKey(plan({ sourceOrder: ['thesession', 'card', 'bede'] }), () => 'cards-1'));
    kv.set('externalIndex:bedeMeta', { v: 20001 });
    others.push(await twinsSearchKey(plan(), () => 'cards-1'));
    kv.set('theSessionIndexMeta', { built: { tunes: 'a', aliases: 'b', reader: 1, at: 2000 }, nextCheck: 0 });
    others.push(await twinsSearchKey(plan(), () => 'cards-1'));
    expect(new Set([key, ...others]).size).toBe(6);
  });

  it('is none when an index has no copy on this device: nothing is fetched for twins', async () => {
    kv.delete('externalIndex:bede');
    expect(await twinsSearchKey(plan(), () => '')).toBeNull();
    kv.delete('theSessionIndex');
    expect(await twinsSearchKey({ cards: false, indexes: [THESESSION_INDEX_DESCRIPTOR], sourceOrder: [] }, undefined)).toBeNull();
  });

  it('names FolkFriend\'s copy of before while there is none of ours', async () => {
    kv.delete('theSessionIndex');
    kv.delete('theSessionIndexMeta');
    kv.set('tuneIndex', {});
    expect(await twinsSearchKey({ cards: false, indexes: [THESESSION_INDEX_DESCRIPTOR], sourceOrder: [] }, undefined)).toContain('legacy');
  });
});

describe('twins kept', () => {
  it('come back under the same key only', async () => {
    await keepTwins('thesession:1', 'k1', [twin('thesession:2')]);
    expect(await keptTwins('thesession:1', 'k1')).toEqual([twin('thesession:2')]);
    expect(await keptTwins('thesession:1', 'k2')).toBeUndefined();
    expect(await keptTwins('thesession:3', 'k1')).toBeUndefined();
  });

  it('are kept on the device, an empty answer included, and replaced under a new key', async () => {
    await keepTwins('thesession:4', 'k1', []);
    expect(kv.get('twins:thesession:4')).toEqual({ key: 'k1', twins: [] });
    expect(await keptTwins('thesession:4', 'k1')).toEqual([]);
    await keepTwins('thesession:4', 'k2', [twin('card:x')]);
    expect(await keptTwins('thesession:4', 'k1')).toBeUndefined();
    expect(await keptTwins('thesession:4', 'k2')).toEqual([twin('card:x')]);
  });

  it('are read back from the device by another page', async () => {
    kv.set('twins:thesession:5', { key: 'k1', twins: [twin('bede:1')] });
    expect(await keptTwins('thesession:5', 'k1')).toEqual([twin('bede:1')]);
  });
});
