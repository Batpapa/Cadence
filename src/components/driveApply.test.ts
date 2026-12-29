// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AppState } from '../types';

// ── A copy from Drive put in the library's place ─────────────────────────────
// The real store, driveService, snapshots and conflict modal over a fake
// IndexedDB; only Drive itself is absent.

const U = 'user-1';
const kept = new Map<string, string>();
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

beforeEach(() => {
  kept.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => { kept.set(k, String(v)); },
    removeItem: (k: string) => { kept.delete(k); },
    key: (i: number) => [...kept.keys()][i] ?? null,
    get length() { return kept.size; },
  });
  kept.set('cadence_drive_file_id_' + U, 'file-1');
  kept.set('cadence_drive_connected_' + U, '1');
  kept.set('cadence_edit_seq_' + U, '4');
  kept.set('cadence_synced_seq_' + U, '4');
  kept.set('cadence_drive_synced_version_' + U, '1');
  document.body.innerHTML = '';
  vi.resetModules();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** A connected device, in sync, with one user open. */
async function device() {
  const db = await import('../db');
  const store = await import('../store');
  const drive = await import('../services/driveService');
  const mig = await import('../services/migration');
  const us = await import('../services/userService');
  const modal = await import('./driveConflictModal');
  const snap = await import('../services/snapshotService');
  const i18n = await import('../services/i18nService');
  await db.initDb();
  await snap.clearSnapshotsForUser(U);
  drive.initDriveForUser(U);
  const user = mig.emptyState();
  user.id = U;
  us.ensureCurrentUser(user);
  us.ensureCurrentProfile(user);
  store.commitState(user);
  await db.saveUser(user);
  /** What the other device wrote: this one's state, changed. */
  const remote = (change: (s: AppState & Record<string, unknown>) => void): AppState => {
    const s = clone(store.appState.value) as AppState & Record<string, unknown>;
    change(s);
    return s;
  };
  const copies = async () => { const out: AppState[] = []; for await (const c of snap.snapshotStates(U)) out.push(c); return out; };
  return { db, store, drive, mig, us, modal, snap, i18n, remote, copies };
}

const analyses = { 'tune-analyser': { sessions: { a: { id: 'a', name: 'A', source: 'live', date: null, duration: 1, mimeType: '', annotations: [] } } } };

describe('what the copy does not have goes', () => {
  it('a reset made on another device takes the analyses here too', async () => {
    const d = await device();
    await d.store.mutate(s => { s.modules = clone(analyses) as never; s.dateFormat = 'ymd'; });
    const reset = d.mig.emptyState();
    d.us.ensureCurrentUser(reset);
    d.us.ensureCurrentProfile(reset);
    await d.modal.applyDriveState(clone(reset), 5000, '2');
    const now = d.store.appState.value;
    expect(now.modules?.['tune-analyser']).toBeUndefined();
    expect(now.dateFormat).toBeUndefined();
    expect(now.id).toBe(U);
    const saved = (await d.db.loadUser(U))!;
    expect(saved.id).toBe(U);
    expect(saved.dateFormat).toBeUndefined();
    // Kept, all the same, in the copy made just before.
    expect((await d.copies())[0]!.modules).toBeDefined();
  });

  it('a copy that cannot be read replaces nothing', async () => {
    const d = await device();
    await d.store.mutate(s => { s.name = 'mine'; });
    const tooOld = d.remote(s => { s.schemaVersion = 1; });
    await expect(d.modal.applyDriveState(tooOld, 5000, '2')).rejects.toThrow();
    expect(d.store.appState.value.name).toBe('mine');
    expect((await d.db.loadUser(U))!.name).toBe('mine');
  });
});

describe('the language of the copy', () => {
  it('is on screen as soon as it is applied', async () => {
    const d = await device();
    expect(d.i18n.currentLanguage()).toBe('en');
    let drawnIn = '';
    d.store.appState.subscribe(s => { if (s.language === 'fr') drawnIn = d.i18n.currentLanguage(); });
    await d.modal.applyDriveState(d.remote(s => { s.language = 'fr'; }), 5000, '2');
    expect(drawnIn).toBe('fr');
  });

  it('a standalone page keeps the one chosen in its header', async () => {
    const d = await device();
    const user = clone(d.store.appState.value);
    user.language = 'en';
    d.store.openEphemeralUser(user, { view: 'folder', folderId: null });
    d.i18n.setLanguage('fr');
    await d.store.mutate(s => { s.name = 'x'; });
    expect(d.i18n.currentLanguage()).toBe('fr');
  });
});

describe('Drive chosen in a conflict', () => {
  it('takes the files deleted here back out of the trash, with what they belong to', async () => {
    kept.set('cadence_access_token', 'tok');
    kept.set('cadence_token_expires_at', String(Date.now() + 3600_000));
    const trash = new Set(['score', 'recording']);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const id = /files\/([^?]+)\?/.exec(String(url))?.[1] ?? '';
      if (init?.method === 'PATCH' && String(init.body).includes('"trashed":false')) trash.delete(id);
      return Response.json({ size: '3', trashed: trash.has(id) });
    });
    const d = await device();
    const { initSessionDbForUser } = await import('../session/db');
    await initSessionDbForUser(U);
    (await import('../services/attachmentDb')).initAttachmentDbForUser(U);
    const remote = d.remote(s => {
      s.cards['c'] = {
        id: 'c', guid: 'c', name: 'C', defaultImportance: 1, tags: [],
        content: { notes: '', attachments: [{ type: 'file', name: 's.abc', mimeType: 'text/plain', data: '', external: { id: 'e', bytes: 3, driveFileId: 'score' } }] },
      } as never;
      s.modules = clone(analyses) as never;
      (s.modules['tune-analyser'] as Record<string, unknown>)['syncedAudio'] = { a: { fileId: 'recording', bytes: 3 } };
    });
    const { h, render } = await import('preact');
    const { ModalHost } = await import('./modal');
    render(h(ModalHost, {}), document.body.appendChild(document.createElement('div')));
    d.modal.showDriveConflictModal(remote, 5000, '2');
    await new Promise(r => setTimeout(r, 20));
    const click = async (el: Element | undefined) => { (el as HTMLElement).click(); await new Promise(r => setTimeout(r, 20)); };
    await click(document.querySelectorAll('[role=radio]')[1]);
    await click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === d.i18n.t('common.confirm')));
    await vi.waitFor(() => expect([...trash]).toEqual([]), { timeout: 10_000 });
    expect(d.store.appState.value.cards['c']).toBeDefined();
  }, 60_000);
});

describe('a change made while the copy is being applied', () => {
  /** Runs `change` once the snapshot is under way — the screen is usable all
   *  through it, half a second for a large library. */
  const duringSnapshot = (change: () => void) => {
    const put = IDBObjectStore.prototype.put;
    let done = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
      if (!done && this.transaction.db.name === 'cadence-snapshots') { done = true; queueMicrotask(change); }
      return put.call(this, v, k);
    });
  };
  const folder = (s: AppState) => { s.folders['mine'] = { id: 'mine', name: 'Mine', folderIds: [], deckIds: [] }; s.rootFolderIds.push('mine'); };
  const read = (state: AppState) => ({ status: 'ok' as const, data: clone(state) as AppState & { _lastModified?: number }, version: '2' });

  it('stops it: the change stays, and the two copies are then a question', async () => {
    const d = await device();
    const remote = { ...d.remote(s => { s.name = 'computer'; }), _lastModified: 5000 };
    expect(d.drive.reconcileDriveData(read(remote)).action).toBe('apply');
    let edit!: Promise<void>;
    duringSnapshot(() => { edit = d.store.mutate(folder); });
    expect(await d.modal.applyDriveState(remote, 5000, '2')).toBe(false);
    // Asked again at once, before the change is even on the disk.
    expect(d.drive.reconcileDriveData(read(remote)).action).toBe('conflict');
    await edit;
    expect(d.store.appState.value.folders['mine']).toBeDefined();
    expect(d.store.appState.value.name).not.toBe('computer');
    expect((await d.db.loadUser(U))!.folders['mine']).toBeDefined();
    expect(d.drive.hasUnpushedChanges()).toBe(true);
  });

  it('a slow read of Drive overtaken by an upload takes nothing back', async () => {
    const d = await device();
    const old = { status: 'ok' as const, data: { ...d.remote(() => {}), _lastModified: 5000 }, version: '7' };
    // Meanwhile a change left for Drive, which answered with a newer version.
    await d.store.mutate(folder);
    d.drive.markSyncedAfterApply(6000, '8');
    expect(d.drive.reconcileDriveData(old).action).toBe('none');
  });

  it('once Drive was chosen: Drive it is, and the change is in a snapshot', async () => {
    const d = await device();
    const remote = d.remote(s => { s.name = 'computer'; });
    let edit!: Promise<void>;
    duringSnapshot(() => { edit = d.store.mutate(folder); });
    expect(await d.modal.applyDriveState(remote, 5000, '2', 'conflict-use-drive')).toBe(true);
    await edit;
    expect(d.store.appState.value.name).toBe('computer');
    expect((await d.db.loadUser(U))!.name).toBe('computer');
    expect((await d.copies()).some(x => !!x.folders['mine'])).toBe(true);
  });

  it('on top of it, once it is on screen: kept, and still to be sent', async () => {
    const d = await device();
    let edit: Promise<void> | null = null;
    d.store.stateEpoch.subscribe(n => { if (n === 1) queueMicrotask(() => { edit = d.store.mutate(folder); }); });
    await d.modal.applyDriveState(d.remote(s => { s.name = 'computer'; }), 5000, '2');
    await vi.waitFor(() => expect(edit).not.toBeNull());
    await edit;
    const saved = (await d.db.loadUser(U))!;
    expect(saved.name).toBe('computer');
    expect(saved.folders['mine']).toBeDefined();
    expect(d.drive.hasUnpushedChanges()).toBe(true);
  });
});
