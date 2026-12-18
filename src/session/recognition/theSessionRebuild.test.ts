import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexProgress } from './indexStore';

// ── TheSession's index kept up to date, page side (2026-12-18) ───────────────
// The build itself is theSessionIndex.test.ts's; here, when one is started,
// and that callers share it.

const due = vi.fn<() => Promise<boolean>>();
vi.mock('./theSessionIndex', () => ({ theSessionBuildDue: () => due() }));

/** The build workers started, answered by hand. */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  constructor() { FakeWorker.all.push(this); }
  postMessage(msg: unknown) { this.posted.push(msg); }
  terminate() { this.terminated = true; }
  say(data: unknown) { this.onmessage?.({ data }); }
}

const tick = () => new Promise(r => setTimeout(r, 0));

let mod: typeof import('./theSessionRebuild');
beforeEach(async () => {
  FakeWorker.all = [];
  due.mockReset();
  vi.stubGlobal('Worker', FakeWorker);
  vi.resetModules();
  mod = await import('./theSessionRebuild');
});
afterEach(() => vi.unstubAllGlobals());

const D = { id: 'thesession', name: 'TheSession', url: 'x', build: 'thesession-data' as const, maxAgeDays: 7 };

describe('freshTheSessionIndex', () => {
  it('starts nothing when the copy kept is not due', async () => {
    due.mockResolvedValue(false);
    expect(await mod.freshTheSessionIndex(D)).toBe('fresh');
    expect(FakeWorker.all).toHaveLength(0);
  });

  it('starts nothing offline: the copy kept will do', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    due.mockResolvedValue(true);
    expect(await mod.freshTheSessionIndex(D)).toBe('fresh');
    expect(due).not.toHaveBeenCalled();
    expect(FakeWorker.all).toHaveLength(0);
  });

  it('runs one build that every caller waits for, each told its steps', async () => {
    due.mockResolvedValue(true);
    const first: IndexProgress[] = [];
    const a = mod.freshTheSessionIndex(D, p => first.push(p));
    await tick();
    expect(FakeWorker.all).toHaveLength(1);
    const w = FakeWorker.all[0]!;
    expect(w.posted).toEqual([{ index: D }]);
    w.say({ type: 'progress', progress: { phase: 'downloading', index: 'TheSession', loadedBytes: 10 } });
    // an import arriving in the middle: told the last step at once
    const later: IndexProgress[] = [];
    const b = mod.freshTheSessionIndex(D, p => later.push(p));
    await tick();
    expect(FakeWorker.all).toHaveLength(1);
    expect(later).toEqual([{ phase: 'downloading', index: 'TheSession', loadedBytes: 10 }]);
    w.say({ type: 'progress', progress: { phase: 'processing', index: 'TheSession' } });
    w.say({ type: 'done', outcome: 'built' });
    expect(await a).toBe('built');
    expect(await b).toBe('built');
    expect(first.map(p => p.phase)).toEqual(['downloading', 'processing']);
    expect(w.terminated).toBe(true);
    // over: the next one starts its own
    due.mockResolvedValue(false);
    expect(await mod.freshTheSessionIndex(D)).toBe('fresh');
  });

  it('never rejects: a worker that fails leaves the copy kept to be used', async () => {
    due.mockResolvedValue(true);
    const a = mod.freshTheSessionIndex(D);
    await tick();
    FakeWorker.all[0]!.onerror?.({ preventDefault: () => {}, message: 'boom' });
    expect(await a).toBe('failed');
  });
});

describe('when the app opens', () => {
  const state = (thesession: boolean) => ({
    modules: { 'tune-analyser': { sessions: {}, recognitionIndexes: [{ id: 'card', on: true }, { id: 'thesession', on: thesession }] } },
  });

  it('looks at TheSession\'s index once the boot has settled — not when the user has it off', async () => {
    const { markBootSettled } = await import('../../bootSettled');
    due.mockResolvedValue(false);
    mod.initTheSessionRefresh(() => state(false));
    markBootSettled();
    await tick(); await tick();
    expect(due).not.toHaveBeenCalled();
    mod.initTheSessionRefresh(() => state(true));
    await tick(); await tick();
    expect(due).toHaveBeenCalledTimes(1);
  });
});
