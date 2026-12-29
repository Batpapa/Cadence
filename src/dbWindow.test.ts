import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { emptyState } from './services/migration';

// ── A window another has taken the user from saves nothing ───────────────────

const ID = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  vi.stubGlobal('navigator', { locks: { request: (_n: string, _o: unknown, cb: (l: object) => unknown) => Promise.resolve(cb({})) } });
});
afterEach(() => vi.unstubAllGlobals());

describe('saveUser', () => {
  it('writes for the window that has the user, and not once another has taken it', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const { initDb, saveUser, loadUser } = await import('./db');
    const { claimUserWindow } = await import('./services/userWindow');
    await initDb();
    expect(await claimUserWindow(ID)).toBe(true);
    await saveUser({ ...emptyState(), id: ID, name: 'Here' });
    expect((await loadUser(ID))!.name).toBe('Here');

    store.set('cadence_active_window:' + ID, 'the other window');
    let settled = false;
    void saveUser({ ...emptyState(), id: ID, name: 'Older copy' }).then(() => { settled = true; }, () => { settled = true; });
    await new Promise(r => setTimeout(r, 50));
    expect((await loadUser(ID))!.name).toBe('Here');
    expect(reload).toHaveBeenCalled();
    // Neither done nor failed: the page is on its way out, and a caller told
    // of a failure would report it.
    expect(settled).toBe(false);

    // Another user of the device is none of its business.
    await saveUser({ ...emptyState(), id: 'someone-else', name: 'Other' });
    expect((await loadUser('someone-else'))!.name).toBe('Other');
  });
});
