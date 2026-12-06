import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchPublishedHistory } from './publishedHistory';

// A failure must never pass for an absence (2026-12-06): read as "not there",
// it sent the first sync replaying ~267 MB from GitHub. Only a 404 (or a file
// that is no history) lets that fallback run.

const DB = { snapshots: [{ date: '2026-11-30' }], tunes: {}, names: {} };
const OWN = 'https://example.org/app/data/popularity.json';

type Answer = number | 'network' | 'db';
function answers(own: Answer, published: Answer): void {
  const reply = (a: Answer) => {
    if (a === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    if (a === 'db') return Promise.resolve(new Response(JSON.stringify(DB), { status: 200 }));
    return Promise.resolve(new Response('', { status: a }));
  };
  vi.stubGlobal('fetch', (url: string) => reply(String(url) === OWN ? own : published));
}

beforeEach(() => {
  vi.stubGlobal('document', { baseURI: 'https://example.org/app/' });
  vi.stubGlobal('navigator', { onLine: true });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('fetchPublishedHistory', () => {
  it('reads the copy beside the page', async () => {
    answers('db', 404);
    expect((await fetchPublishedHistory('data/popularity.json'))?.snapshots).toHaveLength(1);
  });

  it('falls back to the deployed copy when this one failed', async () => {
    answers(503, 'db');
    expect(await fetchPublishedHistory('data/popularity.json')).not.toBeNull();
  });

  it('is null only when neither copy is there', async () => {
    answers(404, 404);
    expect(await fetchPublishedHistory('data/popularity.json')).toBeNull();
  });

  it.each([
    ['a server error', 404, 500],
    ['a refusal for now', 429, 404],
    ['the network', 'network', 404],
  ] as const)('throws on %s, never null', async (_, own, published) => {
    answers(own, published);
    await expect(fetchPublishedHistory('data/popularity.json')).rejects.toBeTruthy();
  });
});
