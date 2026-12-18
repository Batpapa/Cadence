import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexProgress } from './recognition/indexStore';

// ── Which recognition waits for TheSession's index to be fresh (2026-12-18) ──
// A file's (an import, a re-analysis) waits for a build under way or due; a
// live recording never does, and has the index looked at once it has ended.

let finishFresh: () => void = () => {};
let freshProgress: ((p: IndexProgress) => void) | undefined;
const fresh = vi.fn((_d: unknown, onProgress?: (p: IndexProgress) => void) => {
  freshProgress = onProgress;
  return new Promise<'built'>(resolve => { finishFresh = () => resolve('built'); });
});
vi.mock('./recognition/theSessionRebuild', () => ({ freshTheSessionIndex: (d: unknown, p?: (p: IndexProgress) => void) => fresh(d, p) }));

class FakeWorker {
  static last: FakeWorker | null = null;
  posted: Array<{ type: string }> = [];
  onmessage: unknown = null; onerror: unknown = null; onmessageerror: unknown = null;
  constructor() { FakeWorker.last = this; }
  postMessage(msg: { type: string }) { this.posted.push(msg); }
  terminate() {}
}

const tick = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => {
  fresh.mockClear();
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => vi.unstubAllGlobals());

describe('a recognition starting', () => {
  it('of a file waits for TheSession\'s index to be fresh, its steps on the loading line', async () => {
    const { RecognitionClient } = await import('./recognitionClient');
    const said: IndexProgress[][] = [];
    const client = new RecognitionClient(48000, { onIndexProgress: steps => said.push(steps) }, { file: true });
    await tick();
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(FakeWorker.last!.posted).toEqual([]);
    freshProgress?.({ phase: 'processing', index: 'TheSession' });
    expect(said.at(-1)).toEqual([{ phase: 'processing', index: 'TheSession' }]);
    finishFresh();
    await tick();
    expect(FakeWorker.last!.posted.map(m => m.type)).toEqual(['init']);
    client.dispose();
    // nothing more looked at after a file
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('live starts at once on the copy kept, and has it looked at once it has ended', async () => {
    const { RecognitionClient } = await import('./recognitionClient');
    const client = new RecognitionClient(48000, {}, {});
    await tick();
    expect(FakeWorker.last!.posted.map(m => m.type)).toEqual(['init']);
    expect(fresh).not.toHaveBeenCalled();
    client.dispose();
    expect(fresh).toHaveBeenCalledTimes(1);
  });
});
