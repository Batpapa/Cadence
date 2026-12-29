import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A live stopped, dropped or resumed while something is still being waited
// for — the microphone's permission, an iPhone's audio coming back
// (2026-12-29): one microphone at a time, none left open, and a clock that
// counts a pause once. The live and its source are the real ones; Web Audio
// is plain objects, its `statechange` fired after resume()'s promise as the
// specification has it.

const log = vi.hoisted(() => ({
  recorders: 0, drafts: 0, backups: 0, audio: 0,
  /** What the recognition's stop answers; null: it fails. */
  last: { events: [], tFinal: 0 } as { events: unknown[]; tFinal: number } | null,
  detections: null as null | ((events: unknown[]) => void),
  saved: null as null | { annotations: Array<{ end: number | null; finalized: boolean }>; pauses?: number[]; pauseDurations?: (number | null)[] },
  /** The pauses told to the recognition. */
  paused: [] as Array<{ at: number; lengthS: number }>,
}));

vi.mock('./recognitionClient', () => ({
  RecognitionClient: class {
    ready = Promise.resolve('v');
    constructor(_rate: number, cb: { onDetections: (e: unknown[]) => void }) { log.detections = cb.onDetections; }
    connectWorkletPort() {}
    notifyLiveResume() {}
    notifyLivePause(p: { at: number; lengthS: number }) { log.paused.push(p); }
    stop() { return log.last ? Promise.resolve(log.last) : Promise.reject(new Error('no answer')); }
    dispose() {}
  },
}));
vi.mock('./audio/recorder', () => ({
  SessionFileRecorder: class {
    mimeType = 'audio/webm';
    start() { log.recorders++; }
    pause() {}
    resume() {}
    async stop() { return { mimeType: 'audio/webm', durationMs: 60_000 }; }
    async file() { return new Blob(['sound']); }
  },
}));
vi.mock('./db', () => ({
  saveSessionMeta: async () => { log.drafts++; },
  saveFinishedMeta: async (s: typeof log.saved) => { log.saved = s; },
  saveSessionAudio: async () => { log.audio++; },
  deleteDraft: async () => {}, appendSessionWindow: async () => {}, deleteSessionWindows: async () => {},
  deleteSession: async () => {}, collectChunks: async () => [], clearChunks: async () => {},
}));
vi.mock('./recovery', () => ({ holdAnalysisLock: async () => () => {} }));
vi.mock('../services/driveService', () => ({ isDriveConnected: () => false, refreshFromDrive: async () => {}, registerDrivePendingWork: () => {} }));
vi.mock('../services/wakeLock', () => ({ WakeLockManager: class { async start() {} stop() {} } }));
vi.mock('../native/liveForeground', () => ({ startLiveForeground: async () => {}, refreshLiveForeground: async () => {}, stopLiveForeground: async () => {} }));
vi.mock('./liveBackup', () => ({ startAutoBackup: () => { log.backups++; }, stopAutoBackup: () => {}, settleLiveBackup: () => {}, discardLiveBackup: () => {} }));
vi.mock('./ratingFollow', () => ({ repinSettledRatings: async () => {}, settleDominatedRatings: async () => {} }));
vi.mock('./boundSuggestClient', () => ({
  BoundAligner: class { offer() {} dispose() {} standing() { return null; } endedSoFar() { return 0; } async drain() {} },
}));

class FakeTrack { stopped = false; label = 'mic'; addEventListener() {} getSettings() { return {}; } stop() { this.stopped = true; } }
class FakeStream { track = new FakeTrack(); getAudioTracks() { return [this.track]; } getTracks() { return [this.track]; } }
class FakeContext {
  state = 'running';
  sampleRate = 48000;
  audioWorklet = { addModule: async () => {} };
  private listeners: Array<() => void> = [];
  private node(extra = {}) { return { connect() {}, disconnect() {}, ...extra }; }
  createMediaStreamSource() { return this.node(); }
  createAnalyser() { return this.node(); }
  createMediaStreamDestination() { return this.node({ stream: {} }); }
  createGain() { return this.node(); }
  addEventListener(_: string, fn: () => void) { this.listeners.push(fn); }
  become(state: string) { this.state = state; this.listeners.forEach(fn => fn()); }
  async suspend() { this.become('suspended'); }
  async resume() { this.state = 'running'; setTimeout(() => this.listeners.forEach(fn => fn()), 0); }
  async close() { this.become('closed'); }
}

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Mobile/15E148 Safari/604.1';
const START = Date.parse('2026-12-28T20:00:00Z');
const at = (s: number) => vi.setSystemTime(START + s * 1000);
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

let context: FakeContext;
let microphones: FakeStream[];
/** When set, the microphone is given only once this settles. */
let gate: Promise<void> | null;
const openMicrophones = () => microphones.filter(m => !m.track.stopped).length;

beforeEach(() => {
  Object.assign(log, { recorders: 0, drafts: 0, backups: 0, audio: 0, last: { events: [], tFinal: 0 }, saved: null, paused: [] });
  context = new FakeContext();
  microphones = [];
  gate = null;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  at(0);
  vi.stubGlobal('navigator', {
    userAgent: IPHONE, maxTouchPoints: 5, audioSession: { type: 'auto' },
    mediaDevices: { getUserMedia: async () => { if (gate) await gate; const s = new FakeStream(); microphones.push(s); return s; } },
  });
  vi.stubGlobal('AudioContext', function () { return context; });
  vi.stubGlobal('AudioWorkletNode', function () { return { connect() {}, disconnect() {}, port: { postMessage() {} } }; });
  for (const m of ['debug', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(async () => {
  // Nothing of a live may still be loading once its test has ended.
  await vi.dynamicImportSettled();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function recording() {
  // Read once beforehand: several imports of a mocked module under way at once
  // can bring the real one in (vitest), which then loads the whole store.
  await import('./liveBackup');
  const { LiveSession } = await import('./liveSession');
  const live = new LiveSession({}, 'mic');
  await live.start();
  await vi.dynamicImportSettled();
  return live;
}
/** Holds the microphone's answer back; gives it once called. */
function holdMicrophone(): () => void {
  let give!: () => void;
  gate = new Promise(resolve => { give = resolve; });
  return give;
}

describe('resuming', () => {
  it('counts once a pause the system made, and the resume restarting the audio', async () => {
    const live = await recording();
    at(600);
    context.become('interrupted');
    await flush();
    expect(live.autoPaused).toBe(true);
    at(900);
    await live.resume();
    await vi.advanceTimersByTimeAsync(5);
    at(960);
    expect(live.getElapsedMs() / 1000).toBeCloseTo(660, 0);
    await live.cancel();
  });

  it('twice at once is one: one microphone, one pause', async () => {
    const live = await recording();
    at(600);
    await live.pause();
    at(900);
    const give = holdMicrophone();
    const both = [live.resume(), live.resume()];
    await flush();
    give();
    await Promise.all(both);
    at(960);
    expect(live.getElapsedMs() / 1000).toBeCloseTo(660, 0);
    expect(microphones).toHaveLength(2);
    expect(openMicrophones()).toBe(1);
    await live.cancel();
    expect(openMicrophones()).toBe(0);
    const { capturing } = await import('../services/audioSession');
    expect(capturing()).toBe(false);
  });

  it('tells the recognition the very pause the analysis keeps', async () => {
    const live = await recording();
    at(600);
    await live.pause();
    at(900);
    await live.resume();
    at(960);
    expect(log.paused).toHaveLength(1);
    await live.stop();
    expect(log.saved!.pauses).toEqual(log.paused.map(p => p.at));
    expect(log.saved!.pauseDurations).toEqual(log.paused.map(p => p.lengthS));
    expect(log.paused[0]!.lengthS).toBeCloseTo(300, 0);
  });

  it('dropped meanwhile, records no more and leaves no microphone open', async () => {
    const live = await recording();
    await live.pause();
    const give = holdMicrophone();
    const resumed = live.resume();
    await flush();
    await live.cancel();
    give();
    await resumed;
    expect(live.getPhase()).toBe('idle');
    expect(openMicrophones()).toBe(0);
    const { capturing } = await import('../services/audioSession');
    expect(capturing()).toBe(false);
  });
});

it('dropped at the microphone\'s prompt, never starts once it is given', async () => {
  const { LiveSession } = await import('./liveSession');
  const live = new LiveSession({}, 'mic');
  const give = holdMicrophone();
  const started = live.start();
  await flush();
  await live.cancel();
  give();
  await started;
  await flush();
  await vi.dynamicImportSettled();
  expect(live.getPhase()).toBe('idle');
  expect(live.lastError).toBeNull();
  expect(openMicrophones()).toBe(0);
  expect(log).toMatchObject({ recorders: 0, drafts: 0, backups: 0 });
});

it('stopped with the recognition\'s worker gone, keeps what was heard and the sound', async () => {
  const live = await recording();
  log.detections!([{ type: 'open', detection: { id: 'd1', tuneId: 't', start: 10, end: null, finalized: false, liked: false, evidence: [], alternates: [] } }]);
  log.last = null;
  await live.stop();
  expect(live.getPhase()).toBe('done');
  expect(log.audio).toBe(1);
  expect(log.saved!.annotations).toMatchObject([{ tuneId: 't', end: 60, finalized: true }]);
});
