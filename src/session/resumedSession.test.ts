import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { FakeMediaRecorder, packets, webmChunks } from './liveTestBench';
import type { Analysis, DetectionEvent, WindowResult } from './model';
import type { LiveSession } from './liveSession';

// An analysis taken up again (2026-12-29): the real sessions, recorder,
// database, library and recovery, over a clock the test moves.

vi.setConfig({ testTimeout: 30_000 });   // the first launch compiles the whole library

interface Heard { onKeptWindow(w: WindowResult, i: number): void; onDetections(e: DetectionEvent[]): void }
interface Segmenter { feedAll(w: unknown[]): DetectionEvent[]; finalize(): DetectionEvent[] }
const h = vi.hoisted(() => ({ cb: null as unknown, segmenter: null as unknown, fed: 0, tFinal: 0, pauses: [] as unknown[] }));
vi.mock('./recognitionClient', () => ({
  RecognitionClient: class {
    ready = Promise.resolve('v');
    constructor(_rate: number, cb: unknown) { h.cb = cb; h.fed = 0; h.pauses = []; }
    async feedPcmWithAck(pcm: Float32Array) { h.fed += pcm.length; }
    notifyLiveResume() {}
    notifyLivePause(p: unknown) { h.pauses.push(p); }
    dispose() {}
    async stop() { return { events: (h.segmenter as Segmenter).finalize(), tFinal: h.tFinal }; }
  },
}));
const RATE = 1000;
vi.mock('./audio/sources', () => ({
  createLiveSource: () => ({
    sampleRate: 1000, recordingStream: {}, recordingChannels: 1, stalled: false,
    async open() {}, lend() {}, withdraw() {}, async start() {}, stop() {}, getLevel: () => 0,
  }),
}));
vi.mock('../services/wakeLock', () => ({ WakeLockManager: class { async start() {} stop() {} } }));
vi.mock('../native/liveForeground', () => ({ startLiveForeground: async () => {}, refreshLiveForeground: async () => {}, stopLiveForeground: async () => {} }));
vi.mock('./liveBackup', () => ({ startAutoBackup() {}, stopAutoBackup() {}, settleLiveBackup() {}, settleUploaded() {}, settleResumedBackup() {}, discardLiveBackup() {} }));
vi.mock('./boundSuggestClient', () => ({
  BoundAligner: class { offer() {} dispose() {} standing() { return null; } endedSoFar() { return 0; } async drain() {} },
}));
// No locks: the tab a test leaves behind would still hold its own.
vi.stubGlobal('navigator', { onLine: true });
/** Decodes nothing: as long as the clip it is given. */
vi.stubGlobal('OfflineAudioContext', class {
  constructor(_c: number, _l: number, private rate: number) {}
  async decodeAudioData(bytes: ArrayBuffer) {
    const mono = new Float32Array(Math.round(await packets(new Blob([bytes])) * 0.06 * this.rate));
    return { numberOfChannels: 1, getChannelData: () => mono };
  }
});

const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));
/** Within 1.6 s: a chunk of webmChunks is 4.98 s, not 5. */
const ROUGHLY = -0.5;
/** One of them. */
const CHUNK_PACKETS = 83;

/** The app as a launch finds it: everything of the last page's memory gone. */
async function launch(userId: string) {
  vi.resetModules();
  const [db, store, migration, users, sdb, recovery] = await Promise.all([
    import('../db'), import('../store'), import('../services/migration'), import('../services/userService'), import('./db'), import('./recovery'),
  ]);
  await db.initDb();
  const user = (await db.loadUser(userId)) ?? migration.emptyState();
  user.id = userId;
  users.ensureCurrentUser(user);
  users.ensureCurrentProfile(user);
  store.commitState(user);
  sdb.initSessionDbStandalone(userId);
  const nothingLeft = async (partId: string) => {
    expect(await sdb.listDraftSessions()).toEqual([]);
    expect(await sdb.collectChunks(partId)).toEqual([]);
    expect((await sdb.loadSessionWindows(partId)) ?? []).toEqual([]);
  };
  return { store, sdb, recovery, nothingLeft };
}
type App = Awaited<ReturnType<typeof launch>>;

/** `live` started, and played to: `leadS` of it heard before the microphone. */
async function playTo(live: LiveSession, leadS = 0) {
  const { IncrementalViterbiSegmenter } = await import('./recognition/viterbiSegmenter');
  const { ANALYSIS_HOP_S } = await import('./sessionConfig');
  const segmenter = new IncrementalViterbiSegmenter(ANALYSIS_HOP_S);
  h.segmenter = segmenter;
  const starting = live.start();
  await starting;
  await tick();
  let n = 0;
  const pieces = webmChunks(60);
  /** A tune for `s` seconds; `again`: the lead's, nothing recorded. */
  const hear = async (tune: string, s: number, again = false) => {
    for (let i = 0; i < s / 5; i++, n++) {
      if (!again) {
        vi.setSystemTime(Date.now() + 5000);
        FakeMediaRecorder.last.ondataavailable!({ data: pieces.shift()! });
      }
      const w = {
        tWindowStart: n * 5, tWindowEnd: n * 5 + 5, empty: false,
        candidates: [{ tuneId: tune, settingId: `s${tune}`, title: tune, dance: 'reel', meter: '4/4', score: 0.93 }],
      } as unknown as WindowResult;
      (h.cb as Heard).onKeptWindow(w, n);
      (h.cb as Heard).onDetections(segmenter.feedAll([w]));
      h.tFinal = (n + 1) * 5;
      await tick(1);
    }
    await tick();
  };
  expect(h.fed / RATE).toBeCloseTo(leadS, ROUGHLY);
  return { hear };
}

/** An analysis of A for 60 s then B for 60 s, recorded and stopped. */
async function record(app: App): Promise<Analysis> {
  const { LiveSession } = await import('./liveSession');
  const live = new LiveSession({}, 'mic');
  const { hear } = await playTo(live);
  await hear('A', 60);
  await hear('B', 60);
  const { id } = await live.stop();
  await tick();
  return (await app.sdb.listSessions()).find(s => s.id === id)!;
}

/** Taken up again `afterS` later. */
async function resume(analysis: Analysis, afterS: number, leadS: number, hasAudio = true) {
  const { ResumedSession } = await import('./resumedSession');
  vi.setSystemTime(Date.now() + afterS * 1000);
  const live = new ResumedSession(analysis, hasAudio);
  return { live, ...await playTo(live, leadS) };
}

const names = (a: { annotations: Analysis['annotations'] }) => a.annotations.map(d => `${d.tuneId}${d.liked ? '♥' : ''}${d.notes ? ` ${d.notes}` : ''}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-20T20:00:00Z') });
  for (const m of ['debug', 'warn', 'error', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); });

describe('an analysis taken up again', () => {
  it('goes on as after a pause, the past still open to changes', async () => {
    const app = await launch('short');
    const before = await record(app);
    expect(names(before)).toEqual(['A', 'B']);
    // B starts near 60 s: heard again from 30 s before.
    const from = before.annotations[1]!.start - 30;
    const { live, hear } = await resume(before, 10, before.duration - from);
    // What it was hearing, again: the list does not change.
    await hear('A', 30, true);
    await hear('B', 60, true);
    expect(live.getDetections().map(d => [d.tuneId, d.id])).toEqual(before.annotations.map(d => [d.tuneId, d.id]));
    expect(h.pauses).toMatchObject([{ lengthS: expect.closeTo(10, ROUGHLY) }]);
    expect(live.getElapsedMs() / 1000).toBeCloseTo(120, ROUGHLY);

    const [a, b] = before.annotations;
    live.toggleLike(a!.id);
    live.setNotes(b!.id, 'past');
    live.rename('Named');
    await hear('B', 40);
    expect(names({ annotations: live.getDetections() })).toEqual(['A♥', 'B past']);
    expect(live.getDetections()[1]!.end ?? Infinity).toBeGreaterThan(125);
    await hear('C', 60);
    const c = live.getDetections()[2]!;
    expect([live.ratedIn(a!.id), live.ratedIn(c.id)]).toEqual([before.id, live.sessionId]);
    live.toggleLike(c.id);
    expect(live.getElapsedMs() / 1000).toBeCloseTo(220, ROUGHLY);
    // Written in the library as it goes, the part being elsewhere until the stop.
    expect((await app.sdb.listSessions()).map(names)).toEqual([['A♥', 'B past']]);

    const after = await live.stop();
    const all = await app.sdb.listSessions();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: before.id, name: 'Named', date: before.date, pauses: [expect.closeTo(120, ROUGHLY)], pauseDurations: [expect.closeTo(10, ROUGHLY)] });
    expect(after.id).toBe(before.id);
    expect(all[0]!.duration).toBeCloseTo(220, ROUGHLY);
    expect(names(all[0]!)).toEqual(['A♥', 'B past', 'C♥']);
    expect(all[0]!.annotations[1]!.end).toBeGreaterThan(150);
    expect(all[0]).not.toHaveProperty('resumes');
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(44 * CHUNK_PACKETS);
    expect(await app.sdb.loadSessionAudio(live.sessionId)).toBeUndefined();
    await app.nothingLeft(live.sessionId);
  });

  it('hears nothing again after a longer pause, and can be taken up once more', async () => {
    const app = await launch('long');
    const before = await record(app);
    const first = await resume(before, 3600, 0);
    await first.hear('B', 60);
    await first.live.stop();
    const [once] = await app.sdb.listSessions();
    expect(names(once!)).toEqual(['A', 'B', 'B']);
    expect(once!.pauseDurations).toEqual([expect.closeTo(3600, ROUGHLY)]);
    const second = await resume(once!, 600, 0);
    await second.hear('C', 60);
    await second.live.stop();
    const [twice] = await app.sdb.listSessions();
    expect(names(twice!)).toEqual(['A', 'B', 'B', 'C']);
    expect(twice!.pauses).toEqual([expect.closeTo(120, ROUGHLY), expect.closeTo(180, ROUGHLY)]);
    expect(twice!.pauseDurations).toEqual([expect.closeTo(3600, ROUGHLY), expect.closeTo(600, ROUGHLY)]);
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(48 * CHUNK_PACKETS);
  });

  it('is left as it was when the new part is thrown away', async () => {
    const app = await launch('bin');
    const before = await record(app);
    const { live, hear } = await resume(before, 100, 0);
    await hear('C', 60);
    await live.cancel();
    expect(await app.sdb.listSessions()).toEqual([before]);
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(24 * CHUNK_PACKETS);
    await app.nothingLeft(live.sessionId);
  });

  it('goes on without any recording when it has none', async () => {
    const app = await launch('soundless');
    const before = await record(app);
    await app.sdb.discardSessionAudio(before.id);
    const { live, hear } = await resume(before, 100, 0, false);
    await hear('C', 60);
    await live.stop();
    const all = await app.sdb.listSessions();
    expect(all.map(names)).toEqual([['A', 'B', 'C']]);
    expect(all[0]!.duration).toBeCloseTo(180, ROUGHLY);
    expect(await app.sdb.loadSessionAudio(before.id)).toBeUndefined();
    await app.nothingLeft(live.sessionId);
  });

  it('is refused when its recording is gone, nothing begun', async () => {
    const app = await launch('gone');
    const before = await record(app);
    await app.sdb.discardSessionAudio(before.id);
    const { ResumedSession } = await import('./resumedSession');
    const live = new ResumedSession(before, true);
    await expect(live.start()).rejects.toMatchObject({ name: 'ResumeRefused', why: 'gone' });
    expect(await app.sdb.listSessions()).toEqual([before]);
    await app.nothingLeft(live.sessionId);
  });

  it('deleted meanwhile, its next part is an analysis of its own', async () => {
    const app = await launch('deleted');
    const before = await record(app);
    const { live, hear } = await resume(before, 10, before.duration - before.annotations[1]!.start + 30);
    await hear('A', 30, true);
    await hear('B', 60, true);
    await hear('C', 60);
    await app.sdb.deleteSessions([before.id]);
    const part = await live.stop();
    expect(part.id).toBe(live.sessionId);
    const all = await app.sdb.listSessions();
    expect(all.map(names)).toEqual([['C']]);
    // Only what its own recording has.
    expect(all[0]!.duration).toBeCloseTo(60, ROUGHLY);
    expect(all[0]!.annotations[0]!.start).toBeLessThan(10);
    expect(await packets((await app.sdb.loadSessionAudio(part.id))!)).toBe(12 * CHUNK_PACKETS);
  });
});

/** The same sound in a larger file, as a repair elsewhere leaves it: the end
 *  of a WebM is a Void element. */
const larger = (blob: Blob) => new Blob([blob, new Uint8Array([0xec, 0x84, 0, 0, 0, 0])], { type: blob.type });

describe('an analysis that changed meanwhile', () => {
  const shapes = (all: Analysis[]) => all.map(names).sort((x, y) => y.length - x.length);

  it('went on elsewhere: the next part is kept apart, and nothing of it touched', async () => {
    const app = await launch('elsewhere');
    const before = await record(app);
    const { live, hear } = await resume(before, 100, 0);
    await hear('C', 60);
    // Another device's state, brought in at the stop.
    await app.sdb.mutateAnalysis(before.id, a => { a.duration = 240; a.annotations.push({ ...a.annotations[1]!, id: 'theirs', tuneId: 'Z', start: 150, end: 240 }); });
    await live.stop();
    const all = await app.sdb.listSessions();
    expect(shapes(all)).toEqual([['A', 'B', 'Z'], ['C']]);
    expect(all.find(a => a.id === before.id)!.annotations[2]).toMatchObject({ start: 150, end: 240 });
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(24 * CHUNK_PACKETS);
    expect(await packets((await app.sdb.loadSessionAudio(live.sessionId))!)).toBe(12 * CHUNK_PACKETS);
  });

  it('is refused at once when the recording here is not all of it', async () => {
    const app = await launch('behind');
    const before = await record(app);
    await app.sdb.mutateAnalysis(before.id, a => { a.duration = 240; a.pauses = [119.5]; a.pauseDurations = [60]; });
    const { ResumedSession } = await import('./resumedSession');
    const live = new ResumedSession(before, true);
    await expect(live.start()).rejects.toMatchObject({ name: 'ResumeRefused', why: 'short' });
    await app.nothingLeft(live.sessionId);
  });

  it('has a larger copy of the same recording: the part is joined to that one', async () => {
    const app = await launch('repaired');
    const before = await record(app);
    const { live, hear } = await resume(before, 100, 0);
    await hear('C', 60);
    await app.sdb.saveSessionAudio(before.id, larger((await app.sdb.loadSessionAudio(before.id))!), false);
    await live.stop();
    expect((await app.sdb.listSessions()).map(names)).toEqual([['A', 'B', 'C']]);
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(36 * CHUNK_PACKETS);
  });

  it('lost its date: the part is kept apart', async () => {
    const app = await launch('undated');
    const before = await record(app);
    const { live, hear } = await resume(before, 100, 0);
    await hear('C', 60);
    await app.sdb.mutateAnalysis(before.id, a => { a.date = null; });
    await live.stop();
    expect(shapes(await app.sdb.listSessions())).toEqual([['A', 'B'], ['C']]);
  });
});

describe('a tab that dies', () => {
  it('and the analysis taken up again at once: both parts, in order', async () => {
    let app = await launch('twice');
    const before = await record(app);
    const first = await resume(before, 100, 0);
    await first.hear('C', 60);
    await tick(50);
    app = await launch('twice');
    const [shown] = await app.sdb.listSessions();
    expect(names(shown!)).toEqual(['A', 'B']);
    const second = await resume(shown!, 100, 0);
    await second.hear('D', 60);
    await second.live.stop();
    expect(await app.recovery.recoverOrphanedSessions()).toEqual([]);
    const all = await app.sdb.listSessions();
    expect(all.map(names)).toEqual([['A', 'B', 'C', 'D']]);
    expect(all[0]!.duration).toBeCloseTo(240, ROUGHLY);
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(48 * CHUNK_PACKETS);
  });

  it('at each attempt to join: tried again, the part is an analysis of its own', async () => {
    let app = await launch('heavy');
    const before = await record(app);
    const { live, hear } = await resume(before, 100, 0);
    await hear('C', 60);
    await tick(50);
    localStorage.setItem(`cadence_recovery_attempt:${live.sessionId}`, 'x');
    app = await launch('heavy');
    const failures = await app.recovery.recoverOrphanedSessions();
    expect(failures).toMatchObject([{ kind: 'interrupted' }]);
    expect(await app.recovery.retryRecovery(failures[0]!.session)).toBeNull();
    expect((await app.sdb.listSessions()).map(names).sort((x, y) => y.length - x.length)).toEqual([['A', 'B'], ['C']]);
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(24 * CHUNK_PACKETS);
  });

  it('while it is resumed: the next launch puts the part at its end', async () => {
    let app = await launch('crash');
    const before = await record(app);
    const { live, hear } = await resume(before, 10, before.duration - before.annotations[1]!.start + 30);
    await hear('A', 30, true);
    await hear('B', 60, true);
    await hear('B', 40);
    await hear('C', 60);
    live.toggleLike(before.annotations[0]!.id);
    await tick(50);
    app = await launch('crash');
    expect(await app.recovery.recoverOrphanedSessions()).toEqual([]);
    const all = await app.sdb.listSessions();
    expect(all.map(names)).toEqual([['A♥', 'B', 'C']]);
    expect(all[0]).toMatchObject({ id: before.id, pauses: [expect.closeTo(120, ROUGHLY)], pauseDurations: [expect.closeTo(10, ROUGHLY)] });
    expect(all[0]!.duration).toBeCloseTo(220, ROUGHLY);
    expect(all[0]).not.toHaveProperty('resumes');
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(44 * CHUNK_PACKETS);
    await app.nothingLeft(live.sessionId);
  });

  it.each(['before the analysis is written', 'after it'])('during the stop, %s: the part is in it once', async when => {
    let app = await launch(`stop ${when}`);
    const before = await record(app);
    const { live, hear } = await resume(before, 100, 0);
    await hear('C', 60);
    await tick(50);
    const draft = (await app.sdb.listDraftSessions())[0]!;
    const chunks = await app.sdb.collectChunks(draft.id);
    const windows = [...live.windows];
    await live.stop();
    await tick(50);
    // The draft put back, as the tab dying between two writes leaves it.
    if (when !== 'after it') await app.sdb.mutateAnalysis(before.id, a => { for (const k of Object.keys(a)) delete (a as unknown as Record<string, unknown>)[k]; Object.assign(a, structuredClone(before)); });
    for (const [i, c] of chunks.entries()) await app.sdb.recordChunk(draft.id, i, c);
    for (const [i, w] of windows.entries()) await app.sdb.appendSessionWindow(draft.id, i, w);
    await app.sdb.saveSessionMeta(draft);
    await tick(50);
    app = await launch(`stop ${when}`);
    expect(await app.recovery.recoverOrphanedSessions()).toEqual([]);
    const all = await app.sdb.listSessions();
    expect(all.map(names)).toEqual([['A', 'B', 'C']]);
    expect(all[0]!.duration).toBeCloseTo(180, ROUGHLY);
    expect(await packets((await app.sdb.loadSessionAudio(before.id))!)).toBe(36 * CHUNK_PACKETS);
    await app.nothingLeft(draft.id);
  });
});
