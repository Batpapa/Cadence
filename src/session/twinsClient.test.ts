import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Twin } from './recognition/twins';

// Where a version's twins are worked out: kept, an import's worker, or a search
// of their own — never a live recording's, and none beside one. The workers
// and the store stood in for.

const twin = (tuneId: string): Twin => ({ tuneId, settingId: tuneId, dance: 'reel', meter: '4/4', score: 0.8 });

class FakeClient {
  static made: FakeClient[] = [];
  readonly asked: string[] = [];
  disposed = false;
  isReady = true;
  ready: Promise<string> = Promise.resolve('v');
  searchKey: Promise<string | null> = Promise.resolve('k');
  constructor(readonly sampleRate = 48000, readonly cb: unknown = {}, readonly options: { file?: boolean; searchOnly?: boolean } = {}) {
    if (options.searchOnly) FakeClient.made.push(this);
  }
  get file() { return this.options.file === true; }
  twins(tuneId: string, settingId: string): Promise<Twin[]> {
    this.asked.push(`${tuneId}|${settingId}`);
    return this.disposed ? Promise.reject(new Error('disposed')) : Promise.resolve([twin(`of:${tuneId}`)]);
  }
  dispose() { this.disposed = true; }
}

const running = new Set<FakeClient>();
const listeners = new Set<() => void>();
const changed = () => { for (const l of [...listeners]) l(); };
vi.mock('./recognitionClient', () => ({
  RecognitionClient: FakeClient,
  runningRecognitions: () => running,
  onRunningRecognitions: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  recognitionSourcesNow: () => ({ cards: false, indexes: [], sourceOrder: [] }),
}));

let key: string | null = 'k';
const kept = new Map<string, { key: string; twins: Twin[] }>();
vi.mock('./recognition/twinsKey', () => ({
  twinsSearchKey: async () => key,
  keptTwins: async (settingId: string, k: string) => (kept.get(settingId)?.key === k ? kept.get(settingId)!.twins : undefined),
  keepTwins: async (settingId: string, k: string, twins: Twin[]) => { kept.set(settingId, { key: k, twins }); },
}));

const { twinsOf } = await import('./twinsClient');
const tick = () => new Promise(r => setTimeout(r, 0));
const signal = () => new AbortController().signal;

beforeEach(() => {
  key = 'k';
  kept.clear();
  running.clear();
  FakeClient.made = [];
});

describe('a version\'s twins', () => {
  it('come from what is kept under the key, nothing asked', async () => {
    kept.set('t1#0', { key: 'k', twins: [twin('x')] });
    expect(await twinsOf('t1', 't1#0', signal())).toEqual([twin('x')]);
    expect(FakeClient.made).toEqual([]);
  });

  it('are none, nothing asked, when an index has no copy here', async () => {
    key = null;
    expect(await twinsOf('t2', 't2#0', signal())).toEqual([]);
    expect(FakeClient.made).toEqual([]);
  });

  it('are worked out by a search of their own when no recognition runs, kept, and that search used again', async () => {
    expect(await twinsOf('t3', 't3#0', signal())).toEqual([twin('of:t3')]);
    expect(kept.get('t3#0')).toEqual({ key: 'k', twins: [twin('of:t3')] });
    expect(await twinsOf('t4', 't4#0', signal())).toEqual([twin('of:t4')]);
    expect(FakeClient.made.length).toBe(1);
    expect(FakeClient.made[0]!.options.searchOnly).toBe(true);
  });

  it('are asked of an import running with the same indexes, and no search is made', async () => {
    const file = new FakeClient(48000, {}, { file: true });
    running.add(file);
    expect(await twinsOf('t5', 't5#0', signal())).toEqual([twin('of:t5')]);
    expect(file.asked).toEqual(['t5|t5#0']);
    expect(FakeClient.made).toEqual([]);
  });

  it('wait for a live recording to end, never asking it, then come', async () => {
    const live = new FakeClient(48000, {}, {});
    running.add(live);
    let got: Twin[] | null = null;
    void twinsOf('t6', 't6#0', signal()).then(t => { got = t; });
    await tick();
    expect(got).toBeNull();
    expect(live.asked).toEqual([]);
    expect(FakeClient.made).toEqual([]);
    running.delete(live);
    changed();
    await tick();
    expect(got).toEqual([twin('of:t6')]);
  });

  it('are given up, with none, when the modal closes while they wait', async () => {
    running.add(new FakeClient(48000, {}, {}));
    const closing = new AbortController();
    const asked = twinsOf('t7', 't7#0', closing.signal);
    await tick();
    closing.abort();
    expect(await asked).toEqual([]);
    expect(FakeClient.made).toEqual([]);
  });

  it('let their own search go when a recognition starts', async () => {
    // another key: a search made for it
    key = 'k2';
    await twinsOf('t8', 't8#0', signal());
    const mine = FakeClient.made.at(-1)!;
    running.add(new FakeClient(48000, {}, {}));
    changed();
    expect(mine.disposed).toBe(true);
  });
});
