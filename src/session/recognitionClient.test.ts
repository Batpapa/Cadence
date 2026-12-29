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

// The twins' own search (twinsClient.ts): the copies as they are kept, no
// recording, and not counted among the recognitions running.
describe('a search for the twins alone', () => {
  it('reads the copies kept, nothing built first, and is not a recognition running', async () => {
    const { RecognitionClient, runningRecognitions } = await import('./recognitionClient');
    const client = new RecognitionClient(48000, {}, { searchOnly: true });
    await tick();
    expect(fresh).not.toHaveBeenCalled();
    expect(FakeWorker.last!.posted).toMatchObject([{ type: 'init', searchOnly: true }]);
    expect(runningRecognitions().has(client)).toBe(false);
    client.dispose();
    expect(fresh).not.toHaveBeenCalled();
  });

  it('answers twins by request, and a question left unanswered fails once disposed', async () => {
    const { RecognitionClient } = await import('./recognitionClient');
    const client = new RecognitionClient(48000, {}, { searchOnly: true });
    await tick();
    const worker = FakeWorker.last! as unknown as { posted: Array<{ type: string; id?: number }>; onmessage: (e: { data: unknown }) => void };
    const first = client.twins('thesession:1', 'thesession:11');
    const second = client.twins('thesession:2', 'thesession:22');
    const [a, b] = worker.posted.filter(m => m.type === 'twins');
    expect(a).toMatchObject({ tuneId: 'thesession:1', settingId: 'thesession:11' });
    worker.onmessage({ data: { type: 'twins', id: a!.id, twins: [] } });
    expect(await first).toEqual([]);
    client.dispose();
    await expect(second).rejects.toThrow();
    expect(b).toBeDefined();
  });
});

describe('the recognitions running', () => {
  it('are told when one starts and when it ends', async () => {
    const { RecognitionClient, runningRecognitions, onRunningRecognitions } = await import('./recognitionClient');
    let told = 0;
    const off = onRunningRecognitions(() => { told++; });
    const client = new RecognitionClient(48000, {}, {});
    expect(runningRecognitions().has(client)).toBe(true);
    client.dispose();
    expect(runningRecognitions().has(client)).toBe(false);
    expect(told).toBe(2);
    off();
  });
});

// ── A worker that answers no more (2026-12-29) ──
// Its stop used to be waited for without end, a live's closing window with it.
describe('the stop of a recognition', () => {
  const speak = (data: unknown) => (FakeWorker.last!.onmessage as (e: { data: unknown }) => void)({ data });
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for a slow worker as long as it speaks', async () => {
    const { RecognitionClient } = await import('./recognitionClient');
    const client = new RecognitionClient(48000, {}, {});
    const stopped = client.stop();
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(25_000);
      speak({ type: 'pcm-ack' });
    }
    speak({ type: 'stopped', events: [], tFinal: 12 });
    expect(await stopped).toEqual({ events: [], tFinal: 12 });
    client.dispose();
  });

  it('fails once a dead worker has said nothing for a while', async () => {
    const { RecognitionClient } = await import('./recognitionClient');
    const client = new RecognitionClient(48000, {}, {});
    const stopped = client.stop();
    const failed = expect(stopped).rejects.toThrow('no answer');
    vi.advanceTimersByTime(31_000);
    await failed;
    client.dispose();
  });

  it('fails at once when it is disposed of', async () => {
    const { RecognitionClient } = await import('./recognitionClient');
    const client = new RecognitionClient(48000, {}, {});
    const failed = expect(client.stop()).rejects.toThrow('disposed');
    client.dispose();
    await failed;
  });
});
