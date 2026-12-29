import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveSession } from './liveSession';
import type { Analysis } from './model';

// The live backup when Drive does not answer, and what comes back from it
// (2026-12-29). Drive is a Map of files; the local database, plain arrays.

const drive = vi.hoisted(() => ({
  files: new Map<string, Blob>(),
  /** What every upload throws, when set. */
  refuses: null as Error | null,
  attempts: 0,
  /** Downloads answered before the network goes. */
  downloads: Infinity,
  deleted: [] as string[],
  pending: null as null | { resume: () => void },
}));
vi.mock('../services/driveService', () => ({
  isDriveConnected: () => true, hasDriveToken: () => true, getDeviceId: () => 'd',
  registerDrivePendingWork: (w: { resume: () => void }) => { drive.pending = w; },
  companionPathId: async () => 'folder', findCompanionPath: async () => 'folder', forgetCompanionPath: () => {},
  listCompanionChildren: async (id: string) => id === 'folder' && drive.files.size === 0
    ? ['running', 'lost'].map(name => ({ id: name, name, mimeType: 'application/vnd.google-apps.folder' }))
    : [...drive.files.keys()].map(name => ({ id: name, name })),
  uploadCompanionFileInto: async (_folder: string, name: string, blob: Blob) => {
    drive.attempts++;
    if (drive.refuses) throw drive.refuses;
    drive.files.set(name, blob);
    return name;
  },
  replaceCompanionFileContent: async (name: string, blob: Blob) => { drive.files.set(name, blob); },
  downloadCompanionFile: async (name: string) => {
    if (drive.downloads-- <= 0) throw new TypeError('Failed to fetch');
    return drive.files.get(name) ?? null;
  },
  deleteCompanionFile: async (id: string) => { drive.deleted.push(id); return true; },
}));

const local = vi.hoisted(() => ({
  chunks: [] as Array<{ id: string; seq: number }>,
  windows: [] as string[],
  drafts: [] as Array<{ id: string }>,
  finished: [] as string[],
}));
vi.mock('./db', () => ({
  collectChunkRecords: async () => [{ seq: 0, blob: new Blob(['a']) }, { seq: 1, blob: new Blob(['b']) }],
  appendChunk: async (id: string, seq: number) => { local.chunks.push({ id, seq }); },
  clearChunks: async (id: string) => { local.chunks = local.chunks.filter(c => c.id !== id); },
  putSessionWindows: async (id: string) => { local.windows.push(id); },
  deleteSessionWindows: async (id: string) => { local.windows = local.windows.filter(w => w !== id); },
  listDraftSessions: async () => local.drafts,
  saveSessionMeta: async (s: Analysis) => { local.drafts.push(s); },
  finishedSessionMeta: async (id: string) => (local.finished.includes(id) ? { id } : undefined),
  loadSessionAudio: async () => undefined,
  autoLiveBackupEnabled: () => true, syncAudioByDefault: async () => true,
}));
const recovered = vi.hoisted(() => ({ draft: null as Analysis | null }));
vi.mock('./recovery', () => ({ retryRecovery: async (d: Analysis) => { recovered.draft = d; return null; } }));
vi.mock('../store', () => ({ appState: { value: {} } }));

const kept = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } });

const MIN = 60_000;
const confirmation = { id: 'c1', start: 10, end: 60, seq: 1, liked: true, pick: { tuneId: 't1', settingId: 's1' }, last: { id: 'c1' } };

function live(over: Record<string, unknown> = {}): LiveSession {
  return {
    sessionId: 's', keepAudio: true, windows: [{ tWindowStart: 0 }], mimeType: 'audio/webm',
    getPhase: () => 'recording', getElapsedMs: () => 5000, draftName: () => 'Pub', startedAt: 1, sourceKind: 'mic',
    userWord: () => ({ pauses: [120], pauseDurations: [3600], confirmations: [confirmation] }),
    ...over,
  } as unknown as LiveSession;
}

beforeEach(() => {
  vi.resetModules();
  kept.clear();
  Object.assign(drive, { files: new Map(), refuses: null, attempts: 0, downloads: Infinity, deleted: [] });
  Object.assign(local, { chunks: [], windows: [], drafts: [], finished: [] });
});
afterEach(() => { vi.useRealTimers(); });

describe('the automatic backup, Drive refusing', () => {
  it('tries again after 1, 2, 5, then every 10 minutes', async () => {
    vi.useFakeTimers();
    const { startAutoBackup, stopAutoBackup } = await import('./liveBackup');
    drive.refuses = new TypeError('Failed to fetch');
    startAutoBackup(live());
    const tries: number[] = [];
    for (let min = 1; min <= 40; min++) {
      const before = drive.attempts;
      await vi.advanceTimersByTimeAsync(MIN);
      if (drive.attempts > before) tries.push(min);
      expect(drive.attempts - before).toBeLessThan(2);
    }
    expect(tries).toEqual([10, 11, 13, 18, 28, 38]);
    // Through at last: the usual ten minutes again.
    drive.refuses = null;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(drive.files.size).toBeGreaterThan(0);
    stopAutoBackup('s');
  });

  it('says when only the authorisation is missing, and goes on as soon as it comes', async () => {
    vi.useFakeTimers();
    const { startAutoBackup, stopAutoBackup, liveBackupStatus } = await import('./liveBackup');
    drive.refuses = new Error('needs_auth');
    startAutoBackup(live());
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(liveBackupStatus.value.s).toMatchObject({ error: null, needsAuth: true });
    drive.refuses = null;
    drive.pending!.resume();
    await vi.advanceTimersByTimeAsync(10);
    expect(liveBackupStatus.value.s).toMatchObject({ error: null, needsAuth: false });
    expect(liveBackupStatus.value.s!.lastAt).not.toBeNull();
    stopAutoBackup('s');
  });
});

describe('a recording got back from Drive', () => {
  async function backedUp() {
    const { backupLiveSession, restoreLiveBackup } = await import('./liveBackup');
    const { parseBackupMeta } = await import('./liveBackupPlan');
    await backupLiveSession(live(), true);
    const meta = parseBackupMeta(JSON.parse(await drive.files.get('meta.json')!.text()))!;
    return () => restoreLiveBackup({ sessionId: 's', folderId: 'folder', meta });
  }

  it('has its pauses and what the user confirmed', async () => {
    await (await backedUp())();
    expect(recovered.draft).toMatchObject({ id: 's', pauses: [120], pauseDurations: [3600], confirmations: [confirmation] });
  });

  it('leaves nothing on the device when the download is cut', async () => {
    const restore = await backedUp();
    drive.downloads = 1;
    await expect(restore()).rejects.toThrow('Failed to fetch');
    expect(local).toMatchObject({ chunks: [], windows: [], drafts: [] });
    expect(drive.deleted).toEqual([]);
  });
});

describe('throwing a backup away', () => {
  it('clears what a restore killed halfway left here', async () => {
    const { discardLiveBackup } = await import('./liveBackup');
    local.chunks = [{ id: 's', seq: 0 }, { id: 'other', seq: 0 }];
    await discardLiveBackup('s');
    expect(local.chunks).toEqual([{ id: 'other', seq: 0 }]);
  });

  it('never touches a recording still held here, nor a finished analysis', async () => {
    const { discardLiveBackup } = await import('./liveBackup');
    local.chunks = [{ id: 's', seq: 0 }];
    local.windows = ['s', 'done'];
    local.drafts = [{ id: 's' }];
    local.finished = ['done'];
    await discardLiveBackup('s');
    await discardLiveBackup('done');
    expect(local.chunks).toHaveLength(1);
    expect(local.windows).toEqual(['s', 'done']);
  });

  it('is not offered in the settings while the recording is held here', async () => {
    const { listLiveBackups } = await import('./liveBackup');
    local.drafts = [{ id: 'running' }];
    expect((await listLiveBackups()).map(b => b.sessionId)).toEqual(['lost']);
  });
});
