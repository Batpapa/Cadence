// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { it, expect, vi } from 'vitest';
import type { AppState } from './types';

// ── A copy from Drive found while a window is open ───────────────────────────
// The real main.ts, connected to a Drive another device has written to. What
// is open on screen — a score, a form — was read before that copy: applied
// under it, its « Save » would put the old text back over the correction made
// elsewhere. So the copy waits for the window to close.

const g = globalThis as unknown as Record<string, unknown>;
g['ResizeObserver'] ??= class { observe() {} unobserve() {} disconnect() {} };
g['IntersectionObserver'] ??= class { observe() {} unobserve() {} disconnect() {} };
g['matchMedia'] ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
Element.prototype.scrollIntoView ??= () => {};
Range.prototype.getClientRects ??= () => [] as never;
Range.prototype.getBoundingClientRect ??= () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as never;
g['google'] = { accounts: { oauth2: { initTokenClient: () => ({ requestAccessToken() {} }), revoke() {} } } };

const kept = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => { kept.set(k, String(v)); },
  removeItem: (k: string) => { kept.delete(k); },
  key: (i: number) => [...kept.keys()][i] ?? null,
  get length() { return kept.size; },
});

vi.mock('./components/audioEngine', () => ({ AudioEngine: class {}, stopCurrentAudio() {} }));

it('waits for the window to close, at the start and before a send alike', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { initDb, saveUser, setLastUserId } = await import('./db');
  const { emptyState } = await import('./services/migration');
  await initDb();
  const user = emptyState();
  user.id = 'u-1';
  user.name = 'here';
  await saveUser(user);
  setLastUserId(user.id);
  for (const [k, v] of Object.entries({
    cadence_drive_file_id: 'f', cadence_drive_connected: '1', cadence_drive_synced_version: '1',
    cadence_drive_synced_ts: '1000', cadence_edit_seq: '3', cadence_synced_seq: '3',
  })) kept.set(`${k}_u-1`, v);
  kept.set('cadence_access_token', 'tok');
  kept.set('cadence_token_expires_at', String(Date.now() + 3600_000));

  // A Drive another device writes to, its answers held back until `answer`.
  const drive = { version: 2, name: 'elsewhere', reads: 0 };
  let answer!: () => void;
  const held = new Promise<void>(r => { answer = r; });
  vi.stubGlobal('fetch', async (url: string) => {
    if (!String(url).includes('/drive/v3/files/f?')) throw new TypeError('Failed to fetch');
    await held;
    if (!String(url).includes('alt=media')) return Response.json({ version: String(drive.version), parents: [] });
    drive.reads++;
    const { id: _id, ...rest } = { ...user, name: drive.name } as AppState;
    return Response.json({ ...rest, _lastModified: 1000 + drive.version, _deviceId: 'other' });
  });

  document.body.innerHTML = '<div id="app"></div>';
  await import('./main');
  const { appState } = await import('./store');
  const { registerOverlay } = await import('./components/overlayStack');
  const service = await import('./services/driveService');
  await vi.waitFor(() => expect(appState.value.name).toBe('here'), { timeout: 60_000, interval: 50 });

  // The user opened something before Drive answered.
  let close = registerOverlay(() => {});
  answer();
  await vi.waitFor(() => expect(drive.reads).toBe(1), { timeout: 20_000 });
  await new Promise(r => setTimeout(r, 100));
  expect(appState.value.name).toBe('here');
  close();
  await vi.waitFor(() => expect(appState.value.name).toBe('elsewhere'), { timeout: 5_000 });
  await vi.waitFor(() => expect(kept.get('cadence_drive_synced_version_u-1')).toBe('2'));

  // A send with nothing new of this device's (its counter already settled):
  // Drive has moved again, a window is open.
  drive.version = 3;
  drive.name = 'later';
  kept.set('cadence_edit_seq_u-1', '5');
  close = registerOverlay(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  service.resumePendingSync(appState.value);
  kept.set('cadence_synced_seq_u-1', '5');
  const before = drive.reads;
  await vi.advanceTimersByTimeAsync(5_000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(drive.reads).toBe(before + 1), { timeout: 5_000 });
  await new Promise(r => setTimeout(r, 100));
  expect(appState.value.name).toBe('elsewhere');
  expect(service.driveSyncScheduled()).toBe(false);
  expect(service.getDriveStatus()).toBe('connected');   // no timer: not gold
  close();
  await vi.waitFor(() => expect(appState.value.name).toBe('later'), { timeout: 5_000 });
}, 180_000);   // the whole app is built first
