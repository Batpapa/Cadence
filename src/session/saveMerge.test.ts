import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergedSound } from './mergeAnalyses';

const log = vi.hoisted(() => ({ steps: [] as string[], exists: false, fails: null as Error | null, synced: new Set<string>() }));
vi.mock('./db', () => ({
  analyserAudio: {
    isSynced: (id: string) => Promise.resolve(log.synced.has(id)),
    queueUpload: (id: string, sync?: boolean) => { log.steps.push(`upload ${id} ${sync}`); return Promise.resolve(); },
  },
  saveSessionAudio: (id: string, _: Blob, sync?: boolean) => { log.steps.push(`audio ${id} ${sync}`); return Promise.resolve(); },
  deleteSessions: (ids: string[], _: unknown, first: (u: unknown) => void) => {
    if (log.fails) return Promise.reject(log.fails);
    try { first({ modules: { 'tune-analyser': { sessions: log.exists ? Object.fromEntries(ids.map((id, i) => [id, { id, name: id, date: new Date(i * 1e6).toISOString(), duration: 10, annotations: [] }])) : {} } }, cards: {}, cardWorks: {} }); }
    catch (e) { return Promise.reject(e as Error); }
    log.steps.push(`write ${ids}`);
    return Promise.resolve([]);
  },
  finishedSessionMeta: () => Promise.resolve(undefined),
  discardSessionAudio: (id: string) => { log.steps.push(`discard ${id}`); return Promise.resolve(); },
}));

const { MergePartGone, saveMergedAnalysis } = await import('./saveMerge');
const sound: MergedSound = { starts: [0, 10], durationS: 20, mimeType: 'audio/webm' };
const run = (audio: Blob | null = new Blob(['x'])) => saveMergedAnalysis(['a', 'b'], 'm', audio, sound);

beforeEach(() => { log.steps = []; log.exists = true; log.fails = null; log.synced.clear(); });

describe('saveMergedAnalysis', () => {
  it('stores the recording, then writes, then sends it to Drive if one of them was there', async () => {
    log.synced.add('b');
    expect((await run()).merged.analysis.id).toBe('m');
    expect(log.steps).toEqual(['audio m false', 'write a,b', 'upload m true']);
  });

  it('leaves the choice to the setting when none was', async () => {
    await run();
    expect(log.steps.at(-1)).toBe('upload m undefined');
  });

  it('without a recording, only writes', async () => {
    log.synced.add('b');
    await run(null);
    expect(log.steps).toEqual(['write a,b']);
  });

  it('takes the recording back out when the write is refused, or one is gone', async () => {
    log.fails = new Error('full');
    await expect(run()).rejects.toThrow('full');
    expect(log.steps).toEqual(['audio m false', 'discard m']);
    log.steps = []; log.fails = null; log.exists = false;
    await expect(run()).rejects.toBeInstanceOf(MergePartGone);
    expect(log.steps).toEqual(['audio m false', 'discard m']);
  });
});
