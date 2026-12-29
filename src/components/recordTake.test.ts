// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A recorded take (recordMicModal.tsx), on the page's real code down to the
// browser and to the Capacitor bridge — which keeps an event nobody listens to
// and gives it to the next listener, as Capacitor does.

const bridge = vi.hoisted(() => ({
  calls: [] as string[],
  kept: new Map<string, unknown[]>(),
  listeners: new Map<string, Set<(e: unknown) => void>>(),
  /** Set: the capture's consent is only given once called. */
  holdConsent: false,
  consent: null as (() => void) | null,
}));
vi.mock('@capacitor/core', () => ({
  registerPlugin: (plugin: string) => new Proxy({}, {
    get: (_target, method: string) => (method === 'then' ? undefined : async (event: string, fn: (e: unknown) => void) => {
      if (method === 'addListener') {
        const key = `${plugin}:${event}`;
        if (!bridge.listeners.has(key)) bridge.listeners.set(key, new Set());
        bridge.listeners.get(key)!.add(fn);
        for (const e of bridge.kept.get(key)?.splice(0) ?? []) setTimeout(() => fn(e), 0);
        return { remove: async () => { bridge.listeners.get(key)!.delete(fn); } };
      }
      bridge.calls.push(`${plugin}.${method}`);
      if (method === 'checkPermissions') return { display: 'granted' };
      if (plugin === 'SystemAudioCapture' && method === 'start' && bridge.holdConsent) {
        await new Promise<void>(resolve => { bridge.consent = resolve; });
      }
      return { sampleRate: 48000 };
    }),
  }),
}));
function pressOnNotification(action: string): void {
  const key = 'LiveNotification:action';
  const listening = bridge.listeners.get(key);
  if (listening?.size) listening.forEach(fn => fn({ action }));
  else bridge.kept.set(key, [...(bridge.kept.get(key) ?? []), { action }]);
}

class FakeTrack {
  stopped = false;
  label = 'x';
  addEventListener() {}
  dispatchEvent() {}
  getSettings() { return {}; }
  stop() { this.stopped = true; }
}
class FakeStream {
  readonly track = new FakeTrack();
  getAudioTracks() { return [this.track]; }
  getTracks() { return [this.track]; }
}
class FakeContext {
  static made: FakeContext[] = [];
  state = 'running';
  sampleRate = 48000;
  audioWorklet = { addModule: async () => {} };
  constructor() { FakeContext.made.push(this); }
  private node(extra = {}) { return { connect() {}, disconnect() {}, ...extra }; }
  createMediaStreamSource() { return this.node(); }
  createAnalyser() { return this.node(); }
  createGain() { return this.node(); }
  createMediaStreamDestination() { return this.node({ stream: new FakeStream() }); }
  addEventListener() {}
  async resume() {}
  async suspend() {}
  async close() { this.state = 'closed'; }
}
class FakeRecorder {
  static refuses = false;
  static isTypeSupported() { return true; }
  state = 'inactive';
  mimeType = 'audio/ogg';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() { if (FakeRecorder.refuses) throw new DOMException('no such format', 'NotSupportedError'); }
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable!({ data: new Blob(['sound']) });
    this.onstop?.();
  }
}

let microphones: FakeStream[];
/** Answers the microphone's permission. */
let allow: () => void;
const settle = (ms = 40) => new Promise(r => setTimeout(r, ms));
/** For what must come, however busy the machine: `settle` is for what must not. */
const comes = (check: () => void) => vi.waitFor(check, 5000);

beforeEach(() => {
  bridge.calls.length = 0;
  bridge.kept.clear();
  bridge.listeners.clear();
  bridge.holdConsent = false;
  bridge.consent = null;
  FakeContext.made = [];
  FakeRecorder.refuses = false;
  microphones = [];
  vi.stubGlobal('AudioContext', FakeContext);
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('AudioWorkletNode', class { port = { postMessage() {} }; connect() {} disconnect() {} });
  vi.stubGlobal('navigator', {
    userAgent: 'Android', maxTouchPoints: 5,
    mediaDevices: { getUserMedia: () => new Promise(resolve => { allow = () => { const s = new FakeStream(); microphones.push(s); resolve(s); }; }) },
  });
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const { Take } = await import('./recordMicModal');
const { startLiveForeground, stopLiveForeground } = await import('../native/liveForeground');
const { capturing } = await import('../services/audioSession');

describe('a take of the phone\'s sound, in the Android app', () => {
  beforeEach(() => { vi.stubGlobal('Capacitor', { isNativePlatform: () => true, isPluginAvailable: () => true }); });

  async function recording() {
    const take = new Take('device');
    take.start();
    await comes(() => {
      expect(take.phase.value).toBe('recording');
      expect(bridge.calls).toContain('LiveNotification.show');
    });
    await settle();
    return take;
  }

  it('ends the service it started, and leaves no press for the next live', async () => {
    const take = await recording();
    expect(await take.settle()).not.toBeNull();
    take.release();
    await comes(() => { expect(bridge.calls).toContain('LiveNotification.stop'); });
    await settle();
    expect(bridge.calls.lastIndexOf('LiveNotification.stop')).toBeGreaterThan(bridge.calls.lastIndexOf('LiveNotification.show'));
  });

  it('stops on the notification\'s Stop, which the next live does not hear', async () => {
    const take = await recording();
    pressOnNotification('stop');
    await comes(() => { expect(take.phase.value).toBe('stopped'); });
    take.release();

    const onStop = vi.fn();
    await startLiveForeground(() => ({ elapsedMs: 0, paused: false, detections: [] }), { onPause() {}, onResume() {}, onStop });
    await settle();
    expect(onStop).not.toHaveBeenCalled();
    await stopLiveForeground();
  });

  it('dropped while it records, ends the service too', async () => {
    const take = await recording();
    take.release();
    await comes(() => { expect(bridge.calls.at(-1)).toBe('LiveNotification.stop'); });
  });

  it('closed at the consent, ends the capture and the service once it is given', async () => {
    bridge.holdConsent = true;
    const take = new Take('device');
    take.start();
    await vi.waitFor(() => { expect(bridge.consent).not.toBeNull(); });
    take.release();
    await settle();
    bridge.calls.length = 0;
    bridge.consent!();
    await comes(() => { expect(bridge.calls).toEqual(['SystemAudioCapture.stop', 'LiveRenderer.release', 'LiveNotification.stop']); });
    expect(FakeContext.made.every(c => c.state === 'closed')).toBe(true);
    expect(capturing()).toBe(false);
  });
});

describe('a take of the microphone', () => {
  it('closed at the permission prompt, gives back the microphone it is then given', async () => {
    const take = new Take('mic');
    take.start();
    take.release();
    allow();
    await comes(() => { expect(microphones[0]?.track.stopped).toBe(true); });
    expect(microphones).toHaveLength(1);
    expect(FakeContext.made.every(c => c.state === 'closed')).toBe(true);
    expect(take.phase.value).toBe('idle');
    expect(capturing()).toBe(false);
  });

  it('whose recorder will not start says so and gives the microphone back', async () => {
    FakeRecorder.refuses = true;
    const take = new Take('mic');
    take.start();
    allow();
    await comes(() => { expect(take.error.value).toBeTruthy(); });
    expect(take.phase.value).toBe('idle');
    expect(microphones[0]!.track.stopped).toBe(true);
    expect(capturing()).toBe(false);
  });
});
