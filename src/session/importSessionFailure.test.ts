import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RecognitionCallbacks } from './recognitionClient';

// An import whose recognition worker fails mid-file (2026-12-08 review): the
// worker used to post no ack for the chunk that threw, and the file's source,
// awaiting it, hung the import for good — Cancel included. The worker now acks
// anyway; the import must then stop and fail, saving nothing, rather than run
// on or save what the decoder heard before it threw as the whole file (a
// re-analysis would have replaced a complete analysis with it).

const saved = vi.hoisted(() => ({ meta: 0, audio: 0, stops: 0 }));
const client = vi.hoisted(() => ({ cb: null as RecognitionCallbacks | null, failAt: -1 }));

vi.mock('./db', () => ({
  saveSessionMeta: async () => { saved.meta++; },
  saveSessionAudio: async () => { saved.audio++; },
}));
vi.mock('../services/wakeLock', () => ({
  WakeLockManager: class { async start() {} stop() {} },
}));
vi.mock('./keepRecordings', () => ({ keepRecordings: { peek: () => true } }));
vi.mock('./audio/clipExtract', () => ({ extractAudioOnly: async () => null }));
vi.mock('./boundSuggestClient', () => ({
  BoundAligner: class { offer() {} dispose() {} pending() { return 0; } endedSoFar() { return 0; } standing() { return null; } async drain() {} },
}));
vi.mock('./recognitionClient', () => ({
  RecognitionClient: class {
    readonly ready = Promise.resolve('test');
    constructor(_rate: number, cb: RecognitionCallbacks) { client.cb = cb; }
    async feedPcmWithAck() {}
    async stop() { saved.stops++; return { events: [], tFinal: 30 }; }
    dispose() {}
  },
}));
vi.mock('./audio/sources', () => ({
  createFileSource: async () => {
    let stopped = false;
    return {
      duration: 60,
      sampleRate: 48000,
      stop: () => { stopped = true; },
      async start(sink: { feedPcmWithAck(c: Float32Array): Promise<void> }) {
        for (let i = 0; i < 60 && !stopped; i++) {
          await sink.feedPcmWithAck(new Float32Array(48000));
          // the worker's decoder throws there
          if (i === client.failAt) client.cb?.onError?.('RuntimeError: unreachable');
        }
      },
    };
  },
}));

const { ImportSession } = await import('./importSession');

describe('an import whose recognition fails', () => {
  beforeEach(() => { saved.meta = 0; saved.audio = 0; saved.stops = 0; client.cb = null; client.failAt = -1; });

  it('stops, fails and saves nothing', async () => {
    client.failAt = 4;
    const errors: string[] = [];
    const imp = new ImportSession(new File([new Uint8Array(8)], 'tune.wav', { type: 'audio/wav' }), { onError: m => errors.push(m) });
    await expect(imp.start()).rejects.toThrow('unreachable');
    expect(imp.getPhase()).toBe('error');
    expect(errors[0]).toBe('RuntimeError: unreachable');
    expect(saved.meta).toBe(0);
    expect(saved.audio).toBe(0);
    // a dead worker is not waited for
    expect(saved.stops).toBe(0);
  });

  it('a clean import still saves', async () => {
    const imp = new ImportSession(new File([new Uint8Array(8)], 'tune.wav', { type: 'audio/wav' }), {});
    await expect(imp.start()).resolves.not.toBeNull();
    expect(saved.meta).toBe(1);
  });
});
