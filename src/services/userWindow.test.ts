import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── One window per user ──────────────────────────────────────────────────────
// Each "window" is the module loaded afresh over one lock manager and one
// localStorage. The lock manager is a stand-in for the browser's, for the one
// thing a test cannot do with a real one: end a page, which frees its locks.

type Win = typeof import('./userWindow');
type Callback = (lock: object | null) => unknown;
interface Entry { page: Win | null; done: (() => void) | null; reject: (e: Error) => void }

class FakeLocks {
  page: Win | null = null;
  held: Entry | null = null;
  queue: Array<{ entry: Entry; cb: Callback }> = [];

  request(_name: string, options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal }, cb: Callback): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const entry: Entry = { page: this.page, done: () => resolve(undefined), reject };
      if (options.steal && this.held) {
        const old = this.held;
        this.held = null;
        old.reject(new DOMException('stolen', 'AbortError'));
      }
      if (options.ifAvailable && this.held) { resolve(cb(null)); return; }
      if (!this.held) { this.grant(entry, cb); return; }
      const waiting = { entry, cb };
      this.queue.push(waiting);
      options.signal?.addEventListener('abort', () => {
        if (!this.queue.includes(waiting)) return;
        this.queue = this.queue.filter(w => w !== waiting);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  }

  private grant(entry: Entry, cb: Callback): void {
    this.held = entry;
    void Promise.resolve(cb({})).then(() => { if (this.held === entry) this.free(); entry.done?.(); });
  }

  /** The page holding it is gone. */
  free(): void {
    this.held = null;
    const next = this.queue.shift();
    if (next) this.grant(next.entry, next.cb);
  }
}

/** One per test: the windows of the test before are still listening. */
let U = '';
let tests = 0;
let manager: FakeLocks;
let reload: ReturnType<typeof vi.fn>;
const store = new Map<string, string>();

async function openWindow(): Promise<Win> {
  vi.resetModules();
  return import('./userWindow');
}

beforeEach(() => {
  store.clear();
  U = `user-${++tests}`;
  manager = new FakeLocks();
  vi.stubGlobal('navigator', { locks: manager });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  reload = vi.fn();
  vi.stubGlobal('location', { reload });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Runs `p` to its end, the clock moved on as it waits. A turn of the real
 *  event loop each time: messages between windows are not on the fake clock. */
async function settle<T>(p: Promise<T>, stepMs = 250): Promise<T> {
  let done = false;
  void p.finally(() => { done = true; });
  for (let i = 0; i < 200 && !done; i++) {
    await new Promise(r => setImmediate(r));
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return p;
}
/** Time for messages to be delivered and answered, without the clock moving. */
const messages = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

describe('one window per user', () => {
  it('opens the first window and not the second', async () => {
    const a = await openWindow();
    expect(await settle(a.claimUserWindow(U))).toBe(true);
    const b = await openWindow();
    expect(await settle(b.claimUserWindow(U))).toBe(false);
    expect(a.userWindowLost(U)).toBe(false);
  });

  it('leaves another user alone', async () => {
    // One fake manager per name would be the same: the names differ.
    const names: string[] = [];
    const real = manager.request.bind(manager);
    manager.request = (name, o, cb) => { names.push(name); return real(name, o, cb); };
    const a = await openWindow();
    await settle(a.claimUserWindow(U));
    manager.held = null;
    const b = await openWindow();
    await settle(b.claimUserWindow('someone-else'));
    expect(new Set(names).size).toBe(2);
    expect(a.userWindowLost(U)).toBe(false);
    expect(b.userWindowLost(U)).toBe(false);
  });

  it('gives a page being reloaded its user back: the old one frees it a moment later', async () => {
    const a = await openWindow();
    await settle(a.claimUserWindow(U));
    const again = await openWindow();
    const claim = again.claimUserWindow(U);
    await vi.advanceTimersByTimeAsync(300);
    manager.free();
    expect(await settle(claim)).toBe(true);
  });

  it('« use here »: the other window saves first, then reloads, and only then is the user taken', async () => {
    const steps: string[] = [];
    const a = await openWindow();
    a.setWindowHandover({ busy: () => false, save: async (id) => { await Promise.resolve(); steps.push('saved ' + id); } });
    await settle(a.claimUserWindow(U));
    reload.mockImplementation(() => { steps.push('reload'); manager.free(); });

    const b = await openWindow();
    const taken = b.takeUserWindow(U).then(ok => { steps.push('taken'); return ok; });
    expect(await settle(taken, 0)).toBe(true);
    expect(steps).toEqual(['saved ' + U, 'reload', 'taken']);
    expect(a.userWindowLost(U)).toBe(true);
    expect(b.userWindowLost(U)).toBe(false);
  });

  it.each([
    ['is recording', { busy: () => true, save: () => Promise.resolve() }],
    ['cannot save', { busy: () => false, save: () => Promise.reject(new Error('full')) }],
  ])('is refused while the other window %s, which keeps its user', async (_what, handover) => {
    const a = await openWindow();
    a.setWindowHandover(handover);
    await settle(a.claimUserWindow(U));
    const b = await openWindow();
    expect(await settle(b.takeUserWindow(U), 0)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(a.userWindowLost(U)).toBe(false);
    // Asked again once it is over.
    a.setWindowHandover({ busy: () => false, save: () => Promise.resolve() });
    reload.mockImplementation(() => manager.free());
    expect(await settle(b.takeUserWindow(U), 0)).toBe(true);
  });

  it('takes the user from a window that does not answer, which writes nothing on waking', async () => {
    const a = await openWindow();
    a.setWindowHandover({ busy: () => false, save: () => new Promise(() => { /* frozen */ }) });
    await settle(a.claimUserWindow(U));
    const b = await openWindow();
    const taking = b.takeUserWindow(U);
    await messages();
    expect(a.userWindowLost(U)).toBe(false);
    expect(await settle(taking)).toBe(true);
    expect(a.userWindowLost(U)).toBe(true);
    expect(b.userWindowLost(U)).toBe(false);
    await messages();
    expect(reload).toHaveBeenCalled();
  });

  it('knows its user is gone from the token alone, before the lock says so', async () => {
    const a = await openWindow();
    await settle(a.claimUserWindow(U));
    const [key] = [...store.keys()];
    store.set(key!, 'another window');
    expect(a.userWindowLost(U)).toBe(true);
    // Cleared — the user is being removed from the device — is no other window.
    store.delete(key!);
    expect(a.userWindowLost(U)).toBe(false);
  });

  it('opens by itself once the other window is closed, and not before', async () => {
    const a = await openWindow();
    await settle(a.claimUserWindow(U));
    const b = await openWindow();
    expect(await b.claimIfFree(U)).toBe(false);
    manager.free();
    expect(await b.claimIfFree(U)).toBe(true);
  });

  it('opens every window where the browser has no locks, or refuses them', async () => {
    vi.stubGlobal('navigator', {});
    const a = await openWindow();
    expect(await a.claimUserWindow(U)).toBe(true);
    const b = await openWindow();
    expect(await b.claimUserWindow(U)).toBe(true);
    expect(a.userWindowLost(U)).toBe(false);
    vi.stubGlobal('navigator', { locks: { request: () => Promise.reject(new DOMException('no', 'SecurityError')) } });
    const c = await openWindow();
    expect(await c.claimUserWindow(U)).toBe(true);
  });
});
