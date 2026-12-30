import { describe, it, expect, vi } from 'vitest';
import type { CompanionAudioHost } from './companionAudio';

// A copy here smaller than the one on Drive is out of date (2026-12-13): a
// re-analysis on another device repaired the recording and replaced it there.
// Opening the analysis brings the new one down first (refreshIfStale); reading
// the recording never reaches for the network; Drive out of reach, the old one
// is what there is.

const { state, drive } = vi.hoisted(() => ({
  state: { synced: {} as Record<string, { fileId: string; mimeType: string; bytes: number }> },
  drive: { file: null as Blob | null, calls: 0, fail: false, events: [] as string[], uploadFails: false, during: null as (() => void) | null },
}));

vi.mock('../store', () => ({ appState: { value: {} }, mutate: async (f: (u: unknown) => void) => f({}) }));
vi.mock('../services/driveService', () => ({
  downloadCompanionFile: async () => {
    drive.calls++;
    if (drive.fail) throw new Error('offline');
    return drive.file;
  },
  isDriveConnected: () => true,
  uploadCompanionFile: async () => {
    if (drive.uploadFails) throw new Error('offline');
    drive.events.push('upload');
    drive.during?.();
    return 'new';
  },
  trashCompanionFile: async (fileId: string) => { drive.events.push(`trash ${fileId}`); return true; },
}));
vi.mock('../services/storageService', () => ({ refreshStorageEstimate: async () => {} }));

function host(local: Map<string, Blob>, uid: string | null = null): CompanionAudioHost {
  return {
    userId: () => uid,
    log: () => {},
    local: {
      get: async (id: string) => local.get(id),
      put: async (id: string, blob: Blob) => { local.set(id, blob); },
      delete: async (id: string) => { local.delete(id); },
      keys: async () => [...local.keys()],
    },
    synced: () => state.synced,
    record: (_u: unknown, id: string, entry: { fileId: string; mimeType: string; bytes: number }) => {
      drive.events.push(`record ${entry.fileId}`);
      state.synced = { ...state.synced, [id]: entry };
    },
    drop: (_u: unknown, ids: string[]) => { for (const id of ids) delete state.synced[id]; },
    ids: () => [],
    recency: () => '',
    mimeType: async () => 'audio/webm',
    syncByDefault: () => false,
    fileName: (id: string) => id,
    keys: { wanted: 'audioUploadsWanted', freed: 'audioFreed', wifiOnly: 'audioUploadWifiOnly', replace: 'audioCopiesToReplace' },
  } as unknown as CompanionAudioHost;
}

const bytes = (n: number) => new Blob([new Uint8Array(n)], { type: 'audio/webm' });

describe('a recording here, against its copy on Drive', () => {
  it('is read without the network, whatever Drive holds', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(10)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 12 } };
    drive.calls = 0;
    expect((await companionAudio(host(local)).load('a'))!.size).toBe(10);
    expect(drive.calls).toBe(0);
  });

  it('is left as it is when it is the size of the copy, larger, or there is none', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(10)], ['b', bytes(10)], ['c', bytes(14)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 10 }, c: { fileId: 'fc', mimeType: 'audio/webm', bytes: 12 } };
    drive.calls = 0;
    const audio = companionAudio(host(local));
    for (const id of ['a', 'b', 'c']) await audio.refreshIfStale(id);
    expect(drive.calls).toBe(0);
    expect(local.get('c')!.size).toBe(14);
  });

  it('is replaced by the copy on Drive when it is smaller (another device repaired it)', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(10)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 12 } };
    drive.calls = 0; drive.fail = false; drive.file = bytes(12);
    await companionAudio(host(local)).refreshIfStale('a');
    expect(local.get('a')!.size).toBe(12);
    expect(drive.calls).toBe(1);
  });

  it('is kept when Drive cannot be reached', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(10)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 12 } };
    drive.calls = 0; drive.fail = true;
    await companionAudio(host(local)).refreshIfStale('a');
    expect(local.get('a')!.size).toBe(10);
  });
});

// A re-analysis that repaired the recording here replaces Drive's copy
// (replaceCopy): the new file up BEFORE the record points at it, so that
// whatever fails, the record points at a file that is there; the old file
// left on Drive for the orphans' sweep (another device may still name it).
// Only a copy this device was told to replace: never inferred from sizes.
describe('a repaired recording, sent over its copy on Drive', () => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  const settle = () => new Promise(r => setTimeout(r, 20));

  it('goes up, then is recorded, the old file left where it is', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(12)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 10 } };
    drive.events = []; drive.uploadFails = false; store.clear();
    await companionAudio(host(local, 'u')).replaceCopy('a');
    await settle();
    expect(drive.events).toEqual(['upload', 'record new']);
    expect(state.synced.a).toEqual({ fileId: 'new', mimeType: 'audio/webm', bytes: 12 });
    expect([...store.values()]).toEqual([]);
  });

  it('leaves the record on the old file when the upload fails, and the replacement wanted', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(12)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 10 } };
    drive.events = []; drive.uploadFails = true; store.clear();
    await companionAudio(host(local, 'u')).replaceCopy('a');
    await settle();
    expect(drive.events).toEqual([]);
    expect(state.synced.a!.fileId).toBe('fa');
    expect([...store.values()].every(v => v === '["a"]')).toBe(true);
    expect(store.size).toBe(2);
  });

  it('sends nothing over a copy on Drive it was not told to replace, however large the one here', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(12)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 10 } };
    drive.events = []; drive.uploadFails = false; store.clear();
    await companionAudio(host(local, 'u')).upload('a', false);
    expect(drive.events).toEqual([]);
  });

  it('sends it again when it is replaced here while it goes up', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(10)]]);
    state.synced = {};
    drive.events = []; drive.uploadFails = false; store.clear();
    // Taken up again, and stopped, before its first upload is over.
    drive.during = () => { drive.during = null; local.set('a', bytes(15)); };
    await companionAudio(host(local, 'u')).upload('a', false);
    expect(drive.events.filter(e => e === 'upload')).toHaveLength(2);
    expect(state.synced.a!.bytes).toBe(15);
    expect([...store.values()].every(v => v === '[]')).toBe(true);
  });

  it('sends nothing when the copy on Drive is as large', async () => {
    const { companionAudio } = await import('./companionAudio');
    const local = new Map([['a', bytes(10)]]);
    state.synced = { a: { fileId: 'fa', mimeType: 'audio/webm', bytes: 10 } };
    drive.events = []; drive.uploadFails = false; store.clear();
    await companionAudio(host(local, 'u')).replaceCopy('a');
    await settle();
    expect(drive.events).toEqual([]);
  });
});
