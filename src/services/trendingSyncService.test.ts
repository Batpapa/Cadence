import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { PopularityDb } from '../trending/db';

const kept = vi.hoisted(() => ({ db: null as unknown, saves: 0 }));
vi.mock('../trending/db', () => ({
  loadPopularityDb: async () => kept.db,
  savePopularityDb: async (db: unknown) => { kept.db = db; kept.saves++; },
}));

import { syncPopularityHistory, TrendingUpdateFailed } from './trendingSyncService';

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
const history = (...ages: number[]): PopularityDb => ({
  snapshots: ages.map(daysAgo), tunes: { '1': ages.map((_, i) => i) }, names: { '1': 'The Kesh' },
});

let asked: string[];
/** `published`: data/popularity.json, null when it is not there. GitHub is down. */
function serve(published: PopularityDb | null): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(new URL(url).hostname);
    if (url.endsWith('/data/popularity.json') && published) return new Response(JSON.stringify(published));
    return new Response('', { status: url.includes('api.github.com') ? 503 : 404 });
  }));
}

beforeEach(() => {
  asked = [];
  kept.saves = 0;
  vi.stubGlobal('document', { baseURI: 'https://example.org/app/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('syncPopularityHistory', () => {
  it('asks nobody while the last week is recent', async () => {
    kept.db = history(10, 3);
    serve(null);
    await syncPopularityHistory();
    expect(asked).toEqual([]);
  });

  it('takes the missing weeks from the published file, not from GitHub', async () => {
    kept.db = history(23, 16);
    serve(history(23, 16, 9, 2));
    expect((await syncPopularityHistory()).snapshots).toHaveLength(4);
    expect(asked).not.toContain('api.github.com');
  });

  it('keeps its own history when the published one is shorter', async () => {
    kept.db = history(30, 23, 16);
    serve(history(9));
    await expect(syncPopularityHistory()).rejects.toBeInstanceOf(TrendingUpdateFailed);
    expect((kept.db as PopularityDb).snapshots).toHaveLength(3);
  });

  it('writes nothing when a failure brought nothing', async () => {
    kept.db = history(23, 16);
    serve(null);
    await expect(syncPopularityHistory()).rejects.toBeInstanceOf(TrendingUpdateFailed);
    expect(asked).toContain('api.github.com');
    expect(kept.saves).toBe(0);
  });
});
