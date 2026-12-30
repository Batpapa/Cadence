import { it, expect, vi, beforeEach, describe } from 'vitest';
import 'fake-indexeddb/auto';
import { FakeMediaRecorder, packets, webmChunks } from './liveTestBench';
import type { WindowResult, DetectionEvent } from './model';

// A recording on a device that runs out of room (2026-12-29): the real
// LiveSession, recorder, database and library, with the writes refused that
// each case names. What was refused is held and written once there is room, a
// finished analysis is never lost with its sound, and a recovery never puts a
// replay in the place of a finished analysis.

vi.setConfig({ testTimeout: 30_000 });   // the first launch compiles the whole library

/** Which writes the database refuses: (store, value) => refused. */
let refuse: (store: string, value: { seq?: number }) => boolean = () => false;
for (const m of ['put', 'add'] as const) {
  const real = IDBObjectStore.prototype[m];
  IDBObjectStore.prototype[m] = function (this: IDBObjectStore, value: { seq?: number }, key?: IDBValidKey) {
    if (refuse(this.name, value)) throw new DOMException('Encountered full disk while opening backing store.', 'QuotaExceededError');
    return key === undefined ? real.call(this, value) : real.call(this, value, key);
  };
}

// ── A recording ──────────────────────────────────────────────────────────────
interface Heard { onKeptWindow(w: WindowResult, i: number): void; onDetections(e: DetectionEvent[]): void }
const h = vi.hoisted(() => ({ cb: null as unknown, segmenter: null as unknown as { feedAll(w: unknown[]): unknown[]; finalize(): unknown[] } }));
vi.mock('./recognitionClient', () => ({
  RecognitionClient: class {
    ready = Promise.resolve('v');
    constructor(_rate: number, cb: unknown) { h.cb = cb; }
    notifyLiveResume() {}
    notifyLivePause() {}
    dispose() {}
    async stop() { return { events: h.segmenter.finalize(), tFinal: 100 }; }
  },
}));
vi.mock('./audio/sources', () => ({
  createLiveSource: () => ({
    sampleRate: 48000, recordingStream: {}, recordingChannels: 1, stalled: false,
    async open() {}, lend() {}, withdraw() {}, async start() {}, stop() {}, getLevel: () => 0,
  }),
}));
vi.mock('../services/wakeLock', () => ({ WakeLockManager: class { async start() {} stop() {} } }));
vi.mock('../native/liveForeground', () => ({ startLiveForeground: async () => {}, refreshLiveForeground: async () => {}, stopLiveForeground: async () => {} }));
vi.mock('./liveBackup', () => ({ startAutoBackup() {}, stopAutoBackup() {}, settleLiveBackup() {}, settleUploaded() {}, settleResumedBackup() {}, discardLiveBackup() {} }));
vi.mock('./boundSuggestClient', () => ({
  BoundAligner: class { offer() {} dispose() {} standing() { return null; } endedSoFar() { return 0; } async drain() {} },
}));

const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

/** The app as a launch finds it: everything of the last page's memory gone. */
async function launch(userId: string) {
  vi.resetModules();
  const [db, store, migration, users, sdb, recovery, health] = await Promise.all([
    import('../db'), import('../store'), import('../services/migration'), import('../services/userService'),
    import('./db'), import('./recovery'), import('../services/saveHealth'),
  ]);
  await db.initDb();
  const user = (await db.loadUser(userId)) ?? migration.emptyState();
  user.id = userId;
  users.ensureCurrentUser(user);
  users.ensureCurrentProfile(user);
  store.commitState(user);
  sdb.initSessionDbStandalone(userId);
  const shown = async () => (await sdb.listSessions()).map(s => s.annotations.map(d => `${d.tuneId}${d.liked ? ' liked' : ''}${d.notes ? ` ${d.notes}` : ''}`));
  return { store, sdb, recovery, health, shown };
}

async function record() {
  const { LiveSession } = await import('./liveSession');
  const { IncrementalViterbiSegmenter } = await import('./recognition/viterbiSegmenter');
  const { ANALYSIS_HOP_S } = await import('./sessionConfig');
  const segmenter = new IncrementalViterbiSegmenter(ANALYSIS_HOP_S);
  h.segmenter = segmenter as unknown as typeof h.segmenter;
  const live = new LiveSession({}, 'mic');
  await live.start();
  await tick();
  let n = 0;
  const hear = async (tune: string) => {
    for (let i = 0; i < 6; i++, n++) {
      const t = n * ANALYSIS_HOP_S;
      const w = {
        tWindowStart: t, tWindowEnd: t + 15, empty: false,
        candidates: [{ tuneId: tune, settingId: `s${tune}`, title: tune, dance: 'reel', meter: '4/4', score: 0.93 }],
      } as unknown as WindowResult;
      (h.cb as Heard).onKeptWindow(w, n);
      (h.cb as Heard).onDetections(segmenter.feedAll([w]));
    }
    await tick();
  };
  const pieces = webmChunks(12);
  const sound = async (count = 3) => {
    for (const data of pieces.splice(0, count)) { FakeMediaRecorder.last.ondataavailable!({ data }); await tick(1); }
    await tick();
  };
  /** Tune A, liked and noted, then B. */
  const play = async () => {
    await sound();
    await hear('A');
    const a = live.getDetections()[0]!.id;
    live.toggleLike(a);
    live.setNotes(a, 'noted');
    await hear('B');
  };
  return { live, hear, sound, play };
}

const BOTH = [['A liked noted', 'B']];

beforeEach(() => {
  refuse = () => false;
  for (const m of ['debug', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

describe('a chunk the device refuses', () => {
  it('is written once there is room, the first one included', async () => {
    const app = await launch('chunk0');
    refuse = (s, v) => s === 'chunks' && v.seq === 0;
    const { live, sound } = await record();
    await sound();
    expect(app.health.saveFailure.value?.kinds).toEqual(['recording']);
    // Read whole meanwhile: the Drive backup must not go without it.
    expect((await app.sdb.collectChunkRecords(live.sessionId)).map(c => c.seq)).toEqual([0, 1, 2]);
    refuse = () => false;
    await sound();
    expect(app.health.saveFailure.value).toBeNull();
    expect((await app.sdb.collectChunkRecords(live.sessionId)).map(c => c.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    await live.stop();
    expect(await packets((await app.sdb.loadSessionAudio(live.sessionId))!)).toBe(6 * 83);
    expect(await app.sdb.collectChunks(live.sessionId)).toEqual([]);
  });

  it('is in the file all the same when it is still refused at the stop', async () => {
    const app = await launch('chunk0stop');
    refuse = (s, v) => s === 'chunks' && v.seq === 0;
    const { live, sound } = await record();
    await sound();
    await live.stop();
    expect(await packets((await app.sdb.loadSessionAudio(live.sessionId))!)).toBe(3 * 83);
  });

  it('is dropped past a limit, never the first', async () => {
    const app = await launch('chunkcap');
    refuse = s => s === 'chunks';
    const big = () => new Blob([new Uint8Array(6 * 1024 * 1024)]);
    for (let seq = 0; seq < 6; seq++) await app.sdb.recordChunk('r', seq, big()).catch(() => {});
    expect((await app.sdb.collectChunkRecords('r')).map(c => c.seq)).toEqual([0, 3, 4, 5]);
    refuse = () => false;
    // All it holds is written, and it still says something is missing.
    expect(await app.sdb.retryHeldChunks('r')).toBe(false);
    expect(app.sdb.hasHeldChunks('r')).toBe(false);
    await app.sdb.clearChunks('r');
  });
});

describe('a stop on a full device', () => {
  it.each([
    ['the recording alone', (s: string) => s === 'audio'],
    ['the draft, the windows and the recording', (s: string) => s !== 'chunks' && s !== 'user'],
    ['everything', () => true],
  ])('keeps the whole analysis, and its sound to come: %s refused', async (name, rule) => {
    const app = await launch(`stop ${name}`);
    if (name !== 'the recording alone') refuse = rule;
    const { live, play } = await record();
    await play();
    refuse = rule;
    await expect(live.stop()).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await app.shown()).toEqual(BOTH);

    // The library's pass: no room for the sound yet, and it says so.
    const failures = await app.recovery.recoverOrphanedSessions();
    expect(failures).toMatchObject([{ kind: 'error', quota: true, soundOnly: true }]);
    expect(await app.shown()).toEqual(BOTH);

    // Room made, Retry pressed.
    refuse = () => false;
    expect(await app.store.retrySave()).toBe(true);
    expect(await app.recovery.retryRecovery(failures[0]!.session)).toBeNull();
    expect(await app.sdb.listDraftSessions()).toEqual([]);
    expect(await app.sdb.collectChunks(live.sessionId)).toEqual([]);

    const again = await launch(`stop ${name}`);
    expect(await again.recovery.recoverOrphanedSessions()).toEqual([]);
    expect(await again.shown()).toEqual(BOTH);
    expect(await packets((await again.sdb.loadSessionAudio(live.sessionId))!)).toBe(3 * 83);
  });

  it('abandoning the sound keeps the analysis', async () => {
    const app = await launch('abandon');
    const { live, play } = await record();
    await play();
    refuse = s => s === 'audio';
    await expect(live.stop()).rejects.toThrow();
    await app.recovery.abandonRecovery(live.sessionId);
    expect(await app.shown()).toEqual(BOTH);
    expect(await app.sdb.listDraftSessions()).toEqual([]);
    expect(await app.sdb.collectChunks(live.sessionId)).toEqual([]);
  });

  it('gives no recording rather than an empty one when there was no sound', async () => {
    const app = await launch('empty');
    const { live, hear } = await record();
    await hear('A');
    await live.stop();
    expect(await app.shown()).toEqual([['A']]);
    expect(await app.sdb.loadSessionAudio(live.sessionId)).toBeUndefined();
  });
});

describe('a finished analysis whose draft is still there', () => {
  it('is not replaced by a replay when the library was refused at the stop', async () => {
    const app = await launch('library');
    const { live, play } = await record();
    await play();
    refuse = s => s === 'user';
    await live.stop();
    expect(await app.shown()).toEqual(BOTH);
    expect(await app.recovery.recoverOrphanedSessions()).toEqual([]);
    expect(await app.shown()).toEqual(BOTH);
    // On disk, the draft is still all there is of it.
    expect(await app.sdb.listDraftSessions()).toHaveLength(1);

    refuse = () => false;
    await app.store.retrySave();
    const again = await launch('library');
    await again.recovery.recoverOrphanedSessions();
    expect(await again.shown()).toEqual(BOTH);
    expect(await again.sdb.listDraftSessions()).toEqual([]);
    expect(await packets((await again.sdb.loadSessionAudio(live.sessionId))!)).toBe(3 * 83);
  });

  it('is not replaced by a replay when the tab died between the two writes', async () => {
    const app = await launch('killed');
    const { live, play } = await record();
    await play();
    const draft = (await app.sdb.listDraftSessions())[0]!;
    const windows = [...live.windows];
    await live.stop();
    for (const [i, w] of windows.entries()) await app.sdb.appendSessionWindow(draft.id, i, w);
    await app.sdb.saveSessionMeta(draft);
    const again = await launch('killed');
    expect(await again.recovery.recoverOrphanedSessions()).toEqual([]);
    expect(await again.shown()).toEqual(BOTH);
    expect(await again.sdb.listDraftSessions()).toEqual([]);
  });
});
