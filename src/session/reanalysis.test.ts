import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RecognitionCallbacks } from './recognitionClient';
import type { Analysis, Detection } from './model';

// A re-analysis from end to end — the real ImportSession and db.ts, the
// decoder, the audio and the store simulated (2026-12-29). It replaced the
// whole analysis with what it had read of it when it started: whatever was
// done to it meanwhile was lost, a deleted one came back, and what a received
// analysis brings with it went.

const stores = vi.hoisted(() => new Map<string, Map<string, unknown>>());
vi.stubGlobal('indexedDB', { databases: async () => [], deleteDatabase: () => ({}) });
vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
vi.stubGlobal('IDBKeyRange', { bound: () => null });
vi.mock('idb', () => {
  const store = (n: string) => { if (!stores.has(n)) stores.set(n, new Map()); return stores.get(n)!; };
  const db = {
    get: async (s: string, k: string) => store(s).get(k),
    put: async (s: string, v: unknown, k: string) => { store(s).set(k, v); },
    delete: async (s: string, k: string) => { store(s).delete(k); },
    transaction: () => ({ store: { delete: async () => {}, getAllKeys: async () => [], getAll: async () => [] }, done: Promise.resolve() }), close: () => {},
  };
  return { openDB: async () => db };
});
vi.mock('../services/driveService', () => ({ isDriveConnected: () => false, hasDriveToken: () => false, registerDrivePendingWork: () => {} }));
interface State { id: string; currentProfileId: string; modules: Record<string, unknown>; cards: Record<string, unknown>; cardWorks: Record<string, { history: unknown[] }> }
const st = vi.hoisted(() => ({ state: null as unknown as State }));
const mutate = vi.hoisted(() => async (fn: (s: State) => void) => { const next = structuredClone(st.state); fn(next); st.state = next; });
vi.mock('../store', () => ({
  appState: { get value() { return st.state; } }, mutate, mutateOrNothing: mutate,
  getContext: () => ({ user: st.state, mutate }),
}));
vi.mock('../services/storageService', () => ({ refreshStorageEstimate: async () => {} }));
vi.mock('./liveBackup', () => ({ settleLiveBackup: async () => {} }));
vi.mock('../services/wakeLock', () => ({ WakeLockManager: class { async start() {} stop() {} } }));
vi.mock('./keepRecordings', () => ({ keepRecordings: { peek: () => false } }));
vi.mock('./audio/clipExtract', () => ({ extractAudioOnly: async () => null }));
vi.mock('./ui/clips', () => ({ rekeyClips: async () => {} }));
vi.mock('./boundSuggestClient', () => ({
  BoundAligner: class { offer() {} dispose() {} pending() { return 0; } endedSoFar() { return 0; } standing() { return null; } async drain() {} },
}));
/** What happens to the analysis while the decoder works. */
const run = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }));
vi.mock('./recognitionClient', () => ({
  RecognitionClient: class {
    readonly ready = Promise.resolve('test');
    constructor(_r: number, _cb: RecognitionCallbacks) {}
    async feedPcmWithAck() {}
    async stop() { await run.during?.(); return { events: [], tFinal: 60 }; }
    dispose() {}
  },
}));
vi.mock('./audio/sources', () => ({ createFileSource: async () => ({ duration: 60, sampleRate: 48000, stop() {}, async start() {} }) }));

const { ImportSession } = await import('./importSession');
const db = await import('./db');

const SETTING = 'card:far:h1';
const pick = { tuneId: 'card:far', settingId: SETTING, title: 'Mine', dance: 'jig', meter: '6/8', meanScore: .9 };
const ann = (over: Partial<Detection> = {}): Detection => ({
  id: 'd1', ...pick, start: 0, end: 50, confidence: .9, bucket: 'high',
  evidence: [], alternates: [], viterbiPick: pick, userConfirmed: true, liked: false, finalized: true, ...over,
});
const sessions = () => (st.state.modules['tune-analyser'] as { sessions: Record<string, Analysis> }).sessions;
const audioKept = () => [...stores.values()].some(s => s.get('s') instanceof Blob);

/** Set up as sessionModule.tsx's reanalysisOf does it. */
function reanalysis(s: Analysis) {
  const imp = new ImportSession(new File([new Uint8Array(8)], 'x.wav', { type: 'audio/wav' }), {}, s.id);
  imp.name = s.name;
  imp.dateOverride = s.date;
  imp.sourceOverride = s.source;
  imp.carryOver(s, () => false);
  imp.keepAudio = true;
  return imp;
}

beforeEach(async () => {
  run.during = null;
  stores.clear();
  st.state = {
    id: 'u', currentProfileId: 'flute', cards: {}, cardWorks: {},
    modules: { 'tune-analyser': { sessions: { s: {
      id: 's', name: 'Soiree', date: '2026-12-01T20:00:00.000Z', duration: 60, mimeType: 'audio/wav', source: 'import',
      annotations: [ann()], notes: 'avant',
    } } } },
  };
  await db.initSessionDbForUser('u');
});

describe('a re-analysis', () => {
  it('keeps the versions a received analysis brought with it', async () => {
    const indexes = [{ id: 'far', name: 'Far', url: 'https://example.org/far.json' }];
    const indexVersions = { 'far:1': { tune_id: 'far:1', abc: 'DEF', meter: '6/8', mode: 'Dmajor', dance: 'jig' } };
    await db.mutateAnalysis('s', a => { a.cardVersions = { [SETTING]: 'X:1\nK:D\nDEF|' }; a.indexVersions = indexVersions; a.indexes = indexes; });
    await reanalysis(sessions()['s']!).start();
    expect(sessions()['s']!.annotations.map(d => d.settingId)).toEqual([SETTING]);
    expect(sessions()['s']).toMatchObject({ cardVersions: { [SETTING]: 'X:1\nK:D\nDEF|' }, indexVersions, indexes, notes: 'avant' });
  });

  it('keeps what was done to the analysis while it ran', async () => {
    run.during = () => db.mutateAnalysis('s', a => {
      a.name = 'Nouveau nom';
      a.date = '2026-12-02T20:00:00.000Z';
      a.notes = 'ma note';
      a.annotations[0]!.liked = true;
    });
    await expect(reanalysis(sessions()['s']!).start()).resolves.not.toBeNull();
    expect(sessions()['s']).toMatchObject({ name: 'Nouveau nom', date: '2026-12-02T20:00:00.000Z', notes: 'ma note' });
    expect(sessions()['s']!.annotations[0]!.liked).toBe(true);
  });

  it('a note cleared meanwhile stays cleared, and the name given on the import screen wins', async () => {
    const imp = reanalysis(sessions()['s']!);
    run.during = async () => {
      imp.name = 'Ici';
      await db.mutateAnalysis('s', a => { a.name = 'La-bas'; delete a.notes; });
    };
    await imp.start();
    expect(sessions()['s']!.name).toBe('Ici');
    expect(sessions()['s']).not.toHaveProperty('notes');
  });

  it('does not bring back an analysis deleted while it ran, nor its recording', async () => {
    run.during = async () => { for (const left of await db.deleteSessions(['s'])) await left.clear(); };
    const imp = reanalysis(sessions()['s']!);
    await expect(imp.start()).resolves.toBeNull();
    expect(imp.gone).toBe(true);
    expect(sessions()).toEqual({});
    expect(audioKept()).toBe(false);
  });

  it('stores the recording and the analysis otherwise', async () => {
    await reanalysis(sessions()['s']!).start();
    expect(audioKept()).toBe(true);
  });
});
