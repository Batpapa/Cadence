// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { it, expect, vi } from 'vitest';

// ── The app opens on a device that takes no more writes ──────────────────────
// The real main.ts, over a library already on the device. Every write refused
// from there on — IndexedDB and localStorage alike — it opens on the library
// it has just read, and says that nothing is being saved.

const g = globalThis as unknown as Record<string, unknown>;
g['ResizeObserver'] ??= class { observe() {} unobserve() {} disconnect() {} };
g['IntersectionObserver'] ??= class { observe() {} unobserve() {} disconnect() {} };
g['matchMedia'] ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
Element.prototype.scrollIntoView ??= () => {};
Range.prototype.getClientRects ??= () => [] as never;
Range.prototype.getBoundingClientRect ??= () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as never;

const kept = new Map<string, string>();
let refuse = false;
vi.stubGlobal('localStorage', {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => { if (refuse) throw new DOMException('full', 'QuotaExceededError'); kept.set(k, String(v)); },
  removeItem: (k: string) => { kept.delete(k); },
  key: (i: number) => [...kept.keys()][i] ?? null,
  get length() { return kept.size; },
});

vi.mock('./components/audioEngine', () => ({ AudioEngine: class {}, stopCurrentAudio() {} }));

it('opens the library, and says it cannot be saved', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
  const { initDb, saveUser, setLastUserId } = await import('./db');
  const { emptyState } = await import('./services/migration');
  await initDb();
  const user = emptyState();
  user.id = 'u-1';
  user.name = 'Anne';
  user.folders['f'] = { id: 'f', name: 'Reels from Clare', folderIds: [], deckIds: [] };
  user.rootFolderIds.push('f');
  await saveUser(user);
  setLastUserId(user.id);

  const full = () => { throw new DOMException('full', 'QuotaExceededError'); };
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(full);
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(full);
  refuse = true;

  document.body.innerHTML = '<div id="app"></div>';
  await import('./main');
  const { saveFailure } = await import('./services/saveHealth');
  await vi.waitFor(() => { expect(document.getElementById('app')!.textContent).toContain('Reels from Clare'); }, { timeout: 20_000, interval: 50 });
  expect(document.getElementById('recovery-retry')).toBeNull();
  expect(saveFailure.value).toMatchObject({ kinds: ['library'], quota: true });
}, 180_000);   // the whole app is built first, a minute when nothing of it is cached
