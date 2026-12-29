// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';

// ── What Settings does to the library: import, log out ───────────────────────
// The real settings window, store and databases over a fake IndexedDB.

const g = globalThis as unknown as Record<string, unknown>;
g['Blob'] = NodeBlob;
g['File'] = NodeFile;
g['matchMedia'] ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
g['ResizeObserver'] ??= class { observe() {} disconnect() {} unobserve() {} };
g['IntersectionObserver'] ??= class { observe() {} disconnect() {} unobserve() {} };

const kept = new Map<string, string>();
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

beforeEach(() => {
  kept.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => { kept.set(k, String(v)); },
    removeItem: (k: string) => { kept.delete(k); },
    key: (i: number) => [...kept.keys()][i] ?? null,
    get length() { return kept.size; },
  });
  document.body.innerHTML = '';
});
afterEach(() => { vi.restoreAllMocks(); });

async function open(id: string) {
  const db = await import('../db');
  const store = await import('../store');
  const mig = await import('../services/migration');
  const us = await import('../services/userService');
  const settings = await import('./settingsModal');
  const modal = await import('./modal');
  const drive = await import('../services/driveService');
  await db.initDb();
  const user = mig.emptyState();
  user.id = id;
  us.ensureCurrentUser(user);
  us.ensureCurrentProfile(user);
  await db.saveUser(user);
  db.setLastUserId(id);
  drive.initDriveForUser(id);
  store.commitState(user);
  (await import('../session/db')).initSessionDbStandalone(id);
  (await import('../services/attachmentDb')).initAttachmentDbForUser(id);
  (await import('../transcription/audioDb')).initTranscriptionDbForUser(id);
  const host = document.createElement('div');
  document.body.appendChild(host);
  await act(async () => { render(<modal.ModalHost />, host); });
  return { db, store, settings, drive };
}

const { t } = await import('../services/i18nService');
const button = (key: string) => Array.from(document.querySelectorAll('button')).filter(b => (b.textContent ?? '').trim() === t(key)).pop()!;

it('a backup made before the first analysis replaces them, and leaves a copy of what it replaced', async () => {
  const a = await open('import-1');
  const { buildBackup } = await import('../services/fullBackup');
  const { snapshotStates } = await import('../services/snapshotService');
  const before = structuredClone(a.store.appState.value);
  const backup = await buildBackup(before, async () => true, true);
  await a.store.mutate(s => {
    s.modules = { 'tune-analyser': { sessions: { x: { id: 'x', name: 'x', source: 'import', date: null, duration: 1, mimeType: 'audio/webm', annotations: [] } } } } as never;
  });

  await act(async () => { a.settings.showSettingsModal(a.store.getContext(), 'storage'); await tick(100); });
  const input = document.querySelector('input[type=file]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([backup!], 'b.cdbf')] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); await tick(100); });
  await act(async () => { button('settings.import.confirm').click(); await tick(50); });
  await vi.waitFor(() => expect(a.store.appState.value.modules?.['tune-analyser']).toBeUndefined());
  const snaps = [];
  for await (const s of snapshotStates('import-1')) snaps.push(s);
  expect(snaps).toHaveLength(1);
  expect((snaps[0]!.modules as Record<string, { sessions: object }>)['tune-analyser']!.sessions).toHaveProperty('x');
}, 60_000);

it('a user is not removed while a recording runs, nor when one starts before the answer', async () => {
  const a = await open('remove-1');
  const { sessionRecordingSignal } = await import('../session/sessionStore');
  const press = (key: string) => act(async () => { button(key).click(); await tick(100); });
  await act(async () => { a.settings.showSettingsModal(a.store.getContext(), 'user'); await tick(100); });
  try {
    sessionRecordingSignal.value = true;
    await press('settings.removeUser');
    expect(document.body.textContent).toContain(t('settings.busy'));
    expect(button('settings.removeUser.confirm')).toBeUndefined();
    await press('common.close');

    sessionRecordingSignal.value = false;
    await press('settings.removeUser');
    sessionRecordingSignal.value = true;
    await press('settings.removeUser.confirm');
    expect(document.body.textContent).toContain(t('settings.busy'));
    expect(await a.db.getAllUserIds()).toContain('remove-1');
  } finally { sessionRecordingSignal.value = false; }
}, 60_000);

/** Logs out, confirmed; the page going is seen as the last user forgotten. */
async function logOut(a: Awaited<ReturnType<typeof open>>) {
  await act(async () => { a.settings.confirmLogout(); await tick(20); });
  await act(async () => { button('settings.logout.confirm').click(); await tick(50); });
}
const refuseWrites = () => vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
const isGone = (a: Awaited<ReturnType<typeof open>>) => a.db.getLastUserId() === null;
const quiet = () => { vi.spyOn(console, 'error').mockImplementation(() => {}); };

it('logging out after a save that failed: tried once more, and what was on screen is on the device', async () => {
  quiet();
  const a = await open('logout-1');
  const full = refuseWrites();
  await a.store.mutate(s => { s.name = 'after'; }).catch(() => {});
  full.mockRestore();
  await logOut(a);
  expect(isGone(a)).toBe(true);
  expect((await a.db.loadUser('logout-1'))!.name).toBe('after');
}, 60_000);

it('logging out while nothing can be saved: says that the changes would be lost, and stays', async () => {
  quiet();
  const a = await open('logout-2');
  refuseWrites();
  await a.store.mutate(s => { s.name = 'after'; }).catch(() => {});
  await logOut(a);
  expect(isGone(a)).toBe(false);
  expect(document.body.textContent).toContain(t('saveFailure.leave.message'));
  await act(async () => { button('settings.logout.anyway').click(); await tick(20); });
  expect(isGone(a)).toBe(true);
}, 60_000);
