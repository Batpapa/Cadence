import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AppState } from './types';

// ── What the store does with a library that cannot be written ────────────────

const disk = vi.hoisted(() => ({ refuse: false, saved: [] as unknown[], wait: undefined as Promise<void> | undefined }));
vi.mock('./db', () => ({
  saveUser: async (u: unknown) => {
    await disk.wait;
    if (disk.refuse) throw new DOMException('full', 'QuotaExceededError');
    disk.saved.push(u);
  },
  getAllUserIds: async () => [],
  loadUser: async () => undefined,
}));

const kept = new Map<string, string>();
let refuseLocal = false;
let store: typeof import('./store');
let drive: typeof import('./services/driveService');
let health: typeof import('./services/saveHealth');

beforeEach(async () => {
  disk.refuse = false;
  disk.wait = undefined;
  disk.saved.length = 0;
  kept.clear();
  refuseLocal = false;
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => { if (refuseLocal) throw new DOMException('full', 'QuotaExceededError'); kept.set(k, String(v)); },
    removeItem: (k: string) => { kept.delete(k); },
  });
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', documentElement: {}, querySelectorAll: () => [] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers();
  vi.resetModules();
  store = await import('./store');
  health = await import('./services/saveHealth');
  drive = await import('./services/driveService');
  const { emptyState } = await import('./services/migration');
  store.commitState({ ...emptyState(), id: 'u', name: 'Anne' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('the user just opened, on a device that takes no more writes', () => {
  it('is opened all the same: said, and tried again until it goes through', async () => {
    disk.refuse = true;
    expect(store.saveOpenedUser()).toBeUndefined();   // nothing to wait for
    await settle();
    expect(health.saveFailure.value).toMatchObject({ kinds: ['library'], quota: true });
    disk.refuse = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(health.saveFailure.value).toBeNull();
    expect((disk.saved.at(-1) as AppState).name).toBe('Anne');
  });
});

describe('Drive, while the library cannot be written here', () => {
  const connect = () => {
    kept.set('cadence_drive_file_id_u', 'f');
    kept.set('cadence_drive_connected_u', '1');
    kept.set('cadence_edit_seq_u', '3');
    kept.set('cadence_synced_seq_u', '3');
    kept.set('cadence_drive_synced_version_u', '1');
    kept.set('cadence_access_token', 'tok');
    kept.set('cadence_token_expires_at', String(Date.now() + 3600_000));
    drive.initDriveForUser('u');
  };
  const edit = (name: string) => store.mutate(s => { s.name = name; });

  it('is neither read nor written, and is asked about it all once a write goes through', async () => {
    connect();
    vi.stubGlobal('navigator', { onLine: true });
    const fetched = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    vi.stubGlobal('fetch', fetched);
    const reconcile = vi.fn(async () => false);
    drive.setReconcileHook(reconcile);

    await edit('sent before');            // waiting for its 30 s
    disk.refuse = true;
    await expect(edit('mine')).rejects.toThrow();
    expect(drive.hasUnpushedChanges()).toBe(true);
    await vi.advanceTimersByTimeAsync(29_999 + 30_000);
    expect(drive.getDriveStatus()).toBe('error');   // no timer runs: not gold
    await drive.refreshFromDrive();
    await drive.manualSync();
    expect(fetched).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();

    disk.refuse = false;
    expect(await store.retrySave()).toBe(true);
    expect(drive.getDriveStatus()).toBe('pending');
    expect(drive.driveSyncScheduled()).toBe(true);
  });

  it('a change that never reached this device is not counted: the next start would believe itself ahead', async () => {
    connect();
    disk.refuse = true;
    await expect(edit('mine')).rejects.toThrow();
    expect(kept.get('cadence_edit_seq_u')).toBe('3');
  });

  it('a write that failed at the start alone sends nothing', async () => {
    connect();
    disk.refuse = true;
    store.saveOpenedUser();
    await settle();
    disk.refuse = false;
    expect(await store.retrySave()).toBe(true);
    expect(kept.get('cadence_edit_seq_u')).toBe('3');
    expect(drive.getDriveStatus()).toBe('connected');
  });
});

describe('the count of what Drive does not have', () => {
  it('is ahead of the write: a page killed right after it still knows', async () => {
    kept.set('cadence_edit_seq_', '3');
    let write!: () => void;
    disk.wait = new Promise(r => { write = r; });
    const p = store.mutate(s => { s.name = 'x'; });
    await settle();
    expect(kept.get('cadence_edit_seq_')).toBe('4');
    write();
    await p;
    expect(Number(kept.get('cadence_edit_seq_'))).toBeGreaterThan(4);
  });

  it('goes on in this page when localStorage refuses it', async () => {
    kept.set('cadence_drive_file_id_u', 'f');
    kept.set('cadence_drive_connected_u', '1');
    drive.initDriveForUser('u');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    refuseLocal = true;
    await store.mutate(s => { s.name = 'x'; });
    expect((disk.saved.at(-1) as AppState).name).toBe('x');
    expect(drive.hasUnpushedChanges()).toBe(true);
    expect(drive.driveSyncScheduled()).toBe(true);
  });
});

describe('before leaving the page', () => {
  it('waits for the write under way', async () => {
    let write!: () => void;
    disk.wait = new Promise(r => { write = r; });
    void store.mutate(s => { s.name = 'x'; });
    let answer: boolean | null = null;
    void store.settleLocalSaves().then(ok => { answer = ok; });
    await settle();
    expect(answer).toBeNull();
    write();
    await settle();
    await settle();
    expect(answer).toBe(true);
    expect((disk.saved.at(-1) as AppState).name).toBe('x');
  });

  it('tries once more, and says when it still cannot', async () => {
    disk.refuse = true;
    void store.mutate(s => { s.name = 'x'; }).catch(() => {});
    expect(await store.settleLocalSaves()).toBe(false);
    disk.refuse = false;
    expect(await store.settleLocalSaves()).toBe(true);
    expect((disk.saved.at(-1) as AppState).name).toBe('x');
  });

  it('does not wait for ever for a device that does not answer', async () => {
    disk.wait = new Promise(() => {});
    void store.mutate(s => { s.name = 'x'; });
    let answer: boolean | null = null;
    void store.settleLocalSaves().then(ok => { answer = ok; });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answer).toBe(false);
  });
});
