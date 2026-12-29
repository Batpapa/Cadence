import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── The Play-along on a live's sound (2026-12-27) ────────────────────────────
// Borrowed (liveTap.ts), the Play-along plugs its own nodes into the live's
// input and takes them out again: nothing of the live's — its tracks, its
// context, its capture, the device's learned level — is its to end. Web
// Audio, the worker and the recorder faked as plain objects: what matters is
// which node feeds which, and what is stopped or closed.

vi.mock('./micLevel', () => ({ learnedSoundLevel: () => ({}), recordSoundLevel: vi.fn() }));
vi.mock('../services/audioSession', () => ({ beginCaptureSession: vi.fn(), endCaptureSession: vi.fn() }));
/** Screen locks held (WakeLockManager, faked). */
const wake = vi.hoisted(() => ({ held: 0 }));
vi.mock('../services/wakeLock', () => ({
  WakeLockManager: class {
    start(): Promise<void> { wake.held++; return Promise.resolve(); }
    stop(): void { wake.held = 0; }
  },
}));

const { borrowPlayAlong, startPlayAlong } = await import('./playAlongClient');
const { lendLiveTap, liveTap } = await import('./audio/liveTap');
const { recordSoundLevel } = await import('./micLevel');
const { beginCaptureSession, endCaptureSession } = await import('../services/audioSession');

class FakeNode {
  outs = new Set<FakeNode>();
  /** Times disconnect() was called with no node: everything unplugged. */
  cleared = 0;
  messages: unknown[] = [];
  port = { postMessage: (m: unknown) => { this.messages.push(m); } };
  fftSize = 0;
  constructor(readonly kind: string) {}
  connect(n: FakeNode): void { this.outs.add(n); }
  disconnect(n?: FakeNode): void {
    if (!n) { this.cleared++; this.outs.clear(); return; }
    if (!this.outs.delete(n)) throw new Error('InvalidAccessError: not connected');
  }
  getByteTimeDomainData(a: Uint8Array): void { a.fill(128); }
}

class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: unknown = null;
  terminated = false;
  constructor() { FakeWorker.made.push(this); }
  postMessage(): void { /* the follower is not under test */ }
  terminate(): void { this.terminated = true; }
}

class FakeRecorder {
  static streams: unknown[] = [];
  static isTypeSupported(): boolean { return true; }
  state = 'inactive';
  ondataavailable: unknown = null;
  constructor(stream: unknown) { FakeRecorder.streams.push(stream); }
  start(): void { this.state = 'recording'; }
}

interface FakeContext {
  sampleRate: number;
  state: string;
  currentTime: number;
  outputLatency: number;
  audioWorklet: { addModule: () => Promise<void> };
  createAnalyser: () => FakeNode;
  createMediaStreamSource: () => FakeNode;
  close: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
}

let ctx: FakeContext;
let input: FakeNode;
/** Something else on the live's input, which must stay plugged in. */
let other: FakeNode;
let track: { stopped: boolean; stop(): void };
let recordingStream: { getTracks(): unknown[] };
let worklets: FakeNode[];
/** Set: the worklet's module loads only once it resolves. */
let moduleGate: Promise<void> | null;

/** A live lending its sound, as sources.ts does at its open. */
function lend(): { withdraw(): void } {
  return lendLiveTap({
    kind: 'mic',
    context: ctx as unknown as AudioContext,
    input: input as unknown as AudioNode,
    recordingStream: recordingStream as unknown as MediaStream,
    recordingChannels: 1,
    inputLatency: () => 0.01,
  });
}

describe('the Play-along on a live\'s sound', () => {
  beforeEach(() => {
    FakeWorker.made = [];
    FakeRecorder.streams = [];
    worklets = [];
    moduleGate = null;
    ctx = {
      sampleRate: 48000, state: 'running', currentTime: 0, outputLatency: 0,
      audioWorklet: { addModule: () => moduleGate ?? Promise.resolve() },
      createAnalyser: () => new FakeNode('analyser'),
      createMediaStreamSource: () => input,
      close: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
    };
    input = new FakeNode('tap');
    other = new FakeNode('other');
    input.connect(other);
    track = { stopped: false, stop() { this.stopped = true; } };
    recordingStream = { getTracks: () => [track] };
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('AudioWorkletNode', function () { const n = new FakeNode('worklet'); worklets.push(n); return n; });
    vi.mocked(recordSoundLevel).mockClear();
    vi.mocked(beginCaptureSession).mockClear();
    vi.mocked(endCaptureSession).mockClear();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('plugs its own nodes into the live\'s input, asking for no microphone', async () => {
    const lent = lend();
    const client = await borrowPlayAlong(liveTap()!, vi.fn());
    expect(client.borrowed).toBe(true);
    expect([...input.outs].map(n => n.kind).sort()).toEqual(['analyser', 'other', 'worklet']);
    expect(beginCaptureSession).not.toHaveBeenCalled();
    client.stop();
    lent.withdraw();
  });

  it('stopped, it takes out its own nodes and nothing else: no track stopped, no context closed, no capture ended', async () => {
    const lent = lend();
    const onEnded = vi.fn();
    const client = await borrowPlayAlong(liveTap()!, onEnded);
    client.stop();
    expect([...input.outs]).toEqual([other]);
    expect(input.cleared).toBe(0);
    expect(worklets[0]!.messages).toContainEqual({ stop: true });
    expect(FakeWorker.made[0]!.terminated).toBe(true);
    expect(track.stopped).toBe(false);
    expect(ctx.close).not.toHaveBeenCalled();
    expect(endCaptureSession).not.toHaveBeenCalled();
    // And it hears no more of the live's end.
    lent.withdraw();
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('records its take on the live\'s recorded stream', async () => {
    const lent = lend();
    const client = await borrowPlayAlong(liveTap()!, vi.fn());
    client.recordTake();
    expect(FakeRecorder.streams).toEqual([recordingStream]);
    client.stop();
    lent.withdraw();
  });

  it('keeps nothing of the live\'s sound for the device\'s level: the live does', async () => {
    const lent = lend();
    const client = await borrowPlayAlong(liveTap()!, vi.fn());
    FakeWorker.made[0]!.onmessage!({ data: { type: 'level', take: { seconds: 60 } } });
    expect(recordSoundLevel).not.toHaveBeenCalled();
    client.stop();
    lent.withdraw();
  });

  it('the live stopping ends it once, before the context closes — its nodes out, the view told', async () => {
    const lent = lend();
    const onEnded = vi.fn();
    const client = await borrowPlayAlong(liveTap()!, onEnded);
    lent.withdraw();
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect([...input.outs]).toEqual([other]);
    expect(FakeWorker.made[0]!.terminated).toBe(true);
    client.stop();   // the view's own stop afterwards: nothing more
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('held while the live\'s context stands still: no cursor, and said so', async () => {
    const lent = lend();
    const client = await borrowPlayAlong(liveTap()!, vi.fn());
    expect(client.status().held).toBe(false);
    ctx.state = 'suspended';                 // an iPhone's pause
    expect(client.status().held).toBe(true);
    expect(client.position()).toBeNull();
    // Never resumed from here: the pause is the live's, which suspended its
    // context so the camera can film (sources.ts, releaseMic).
    expect(ctx.resume).not.toHaveBeenCalled();
    ctx.state = 'running';
    expect(client.status().held).toBe(false);
    expect(client.status().inputLatency).toBe(0.01);
    client.stop();
    lent.withdraw();
  });

  it('the live stopping while it opens: the view told, the opening refused, nothing left plugged in', async () => {
    const lent = lend();
    let load: () => void = () => {};
    moduleGate = new Promise<void>(resolve => { load = resolve; });
    const onEnded = vi.fn();
    const opening = borrowPlayAlong(liveTap()!, onEnded);
    lent.withdraw();
    expect(onEnded).toHaveBeenCalledTimes(1);
    load();
    await expect(opening).rejects.toThrow();
    expect([...input.outs]).toEqual([other]);
    expect(FakeWorker.made[0]!.terminated).toBe(true);
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  // ── Outside a live: its own microphone, as before 2026-12-27 ───────────────

  describe('on a microphone of its own', () => {
    let ended: Array<() => void>;
    let micTrack: { stopped: boolean; stop(): void; getSettings(): object; addEventListener(t: string, fn: () => void): void };
    beforeEach(() => {
      ended = [];
      micTrack = {
        stopped: false,
        stop() { this.stopped = true; },
        getSettings: () => ({ latency: 0.02 }),
        addEventListener: (_t, fn) => { ended.push(fn); },
      };
      const stream = { getAudioTracks: () => [micTrack], getTracks: () => [micTrack] };
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream }, userAgent: 'test' });
      vi.stubGlobal('AudioContext', function () { return ctx; });
      wake.held = 0;
    });

    it('stopped, gives everything back: the microphone, the context, the capture, the screen lock', async () => {
      const client = await startPlayAlong(vi.fn());
      expect(client.borrowed).toBe(false);
      expect(beginCaptureSession).toHaveBeenCalledTimes(1);
      expect(wake.held).toBe(1);
      expect(client.status().inputLatency).toBe(0.02);
      client.stop();
      expect(micTrack.stopped).toBe(true);
      expect(ctx.close).toHaveBeenCalled();
      expect(endCaptureSession).toHaveBeenCalledTimes(1);
      expect(wake.held).toBe(0);
      expect(input.outs.size).toBe(0);
      expect(FakeWorker.made[0]!.terminated).toBe(true);
    });

    it('a worklet refused gives everything back the same way, and says why', async () => {
      ctx.audioWorklet.addModule = () => Promise.reject(new Error('refused'));
      await expect(startPlayAlong(vi.fn())).rejects.toThrow('refused');
      expect(micTrack.stopped).toBe(true);
      expect(ctx.close).toHaveBeenCalled();
      expect(endCaptureSession).toHaveBeenCalledTimes(1);
      expect(FakeWorker.made[0]!.terminated).toBe(true);
    });

    // Whatever fails between the microphone and the follower (2026-12-29): it
    // stayed open, and every other recording was refused for the page.
    it.each([
      ['a context that will not take the microphone', () => { ctx.createMediaStreamSource = () => { throw new DOMException('no', 'NotSupportedError'); }; }],
      ['a context the system never starts', () => { ctx.state = 'suspended'; ctx.resume = vi.fn(() => Promise.reject(new Error('refused'))); }],
    ])('%s gives everything back, and says so', async (_name, breakIt) => {
      vi.useFakeTimers();
      try {
        breakIt();
        const failed = expect(startPlayAlong(vi.fn())).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(10_000);
        await failed;
      } finally {
        vi.useRealTimers();
      }
      expect(micTrack.stopped).toBe(true);
      expect(ctx.close).toHaveBeenCalled();
      expect(endCaptureSession).toHaveBeenCalledTimes(1);
      expect(wake.held).toBe(0);
    });

    it('closed while the context is waited for, gives the microphone back at once', async () => {
      ctx.state = 'interrupted';
      ctx.resume = vi.fn(() => new Promise(() => {}));
      const closed = new AbortController();
      vi.useFakeTimers();
      try {
        const failed = expect(startPlayAlong(vi.fn(), closed.signal)).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(100);
        closed.abort();
        expect(micTrack.stopped).toBe(true);
        expect(endCaptureSession).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(10_000);
        await failed;
      } finally {
        vi.useRealTimers();
      }
      expect(endCaptureSession).toHaveBeenCalledTimes(1);
      expect(FakeWorker.made).toHaveLength(0);
    });

    it('the microphone ending ends it once, and tells the view', async () => {
      const onEnded = vi.fn();
      const client = await startPlayAlong(onEnded);
      ended.forEach(fn => fn());
      ended.forEach(fn => fn());
      expect(onEnded).toHaveBeenCalledTimes(1);
      expect(endCaptureSession).toHaveBeenCalledTimes(1);
      client.stop();
      expect(endCaptureSession).toHaveBeenCalledTimes(1);
    });

    it('keeps the device\'s level of what it heard, its own microphone\'s', async () => {
      const client = await startPlayAlong(vi.fn());
      FakeWorker.made[0]!.onmessage!({ data: { type: 'level', take: { seconds: 60 } } });
      expect(recordSoundLevel).toHaveBeenCalledTimes(1);
      client.stop();
    });
  });
});
