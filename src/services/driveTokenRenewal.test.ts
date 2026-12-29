import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── Token renewal, against the real driveService ─────────────────────────────
// Two mechanisms, one purpose: stop asking the user to reconnect every hour.
//
// Google's token model can only mint a token from a user activation. The
// background paths ask when no gesture exists, the browser blocks the window,
// and the cloud goes yellow — nothing failed, the request was just made at the
// wrong instant. So the token is renewed EARLY, from a pointerdown the user
// made anyway; and every path shares one in-flight request, because two
// concurrent asks used to open two windows (the second usually blocked) and
// clobber each other's GIS callback.
//
// And renewal is now conditional on there being something to push. Renewing on
// a timer alone meant someone who opened Cadence to PLAY, changing nothing, was
// asked once an hour for a token that was then never spent — which is what made
// the window feel gratuitous rather than occasional.
//
// Faked here: localStorage, the OAuth client, the DOM events. Not faked: the
// renewal's own conditions, which are what these tests are about.

const USER = 'user-1';

class MemoryStorage {
  map = new Map<string, string>();
  get length(): number { return this.map.size; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
  clear(): void { this.map.clear(); }
}

/** The OAuth client, with the two knobs these tests need: how many windows were
 *  opened, and whether the next one is granted or refused. */
class FakeOAuth {
  calls = 0;
  outcome: 'grant' | 'refuse' = 'grant';
  /** Held requests, released by hand — lets two callers overlap on purpose. */
  pending: Array<() => void> = [];
  hold = false;

  client = {
    callback: null as ((r: unknown) => void) | null,
    error_callback: null as ((e: unknown) => void) | null,
    requestAccessToken: () => {
      this.calls++;
      const settle = () => {
        if (this.outcome === 'grant') this.client.callback?.({ access_token: `tok-${this.calls}`, expires_in: 3600 });
        else this.client.error_callback?.({ type: 'popup_closed' });
      };
      if (this.hold) this.pending.push(settle); else settle();
    },
  };

  releaseAll(): void { const p = this.pending; this.pending = []; for (const f of p) f(); }
}

let storage: MemoryStorage;
let oauth: FakeOAuth;
type PointerHandler = (e: { pointerType: string }) => void;
let pointerHandlers: Record<'pointerdown' | 'pointerup', PointerHandler[]>;

function installBrowser(): void {
  storage = new MemoryStorage();
  oauth = new FakeOAuth();
  pointerHandlers = { pointerdown: [], pointerup: [] };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        // The real client keeps the callback handed to it at construction —
        // which is where the app now installs its permanent one, so a fake that
        // dropped the config would never deliver a single token.
        initTokenClient: (cfg: { callback?: (r: unknown) => void }) => {
          oauth.client.callback = cfg.callback ?? null;
          return oauth.client;
        },
        revoke: () => {},
      },
    },
  });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    getElementById: () => ({}),          // pretend the GIS script tag is already there
    createElement: () => ({}),
    head: { appendChild: () => {} },
    addEventListener: (type: string, fn: PointerHandler) => {
      if (type === 'pointerdown' || type === 'pointerup') pointerHandlers[type].push(fn);
    },
  });
  vi.stubGlobal('crypto', { randomUUID: () => 'device-1' });
}

/** A connected install whose token expires in `minutes`.
 *
 *  `unsynced` is the default because it is the case renewal exists for: edits
 *  made locally that still have to reach Drive. Pass false for the user who is
 *  only reading — whose clicks must not buy a token nothing will spend. */
async function openApp(minutes: number | null, unsynced = true): Promise<typeof import('./driveService')> {
  storage.setItem(`cadence_drive_connected_${USER}`, '1');
  storage.setItem(`cadence_drive_file_id_${USER}`, 'file-1');
  storage.setItem(`cadence_drive_owner_${USER}`, 'google-1');
  storage.setItem(`cadence_edit_seq_${USER}`, unsynced ? '1' : '0');
  storage.setItem(`cadence_synced_seq_${USER}`, '0');
  if (minutes !== null) {
    storage.setItem('cadence_access_token', 'tok-0');
    storage.setItem('cadence_token_expires_at', String(Date.now() + minutes * 60_000));
    storage.setItem('cadence_token_owner', 'google-1');
  }
  vi.resetModules();
  const mod = await import('./driveService');
  mod.initDriveForUser(USER);
  await mod.initDriveClient();
  mod.initDriveTokenRenewal();
  return mod;
}

const press = (type: 'pointerdown' | 'pointerup', pointerType: string) => {
  for (const h of pointerHandlers[type]) h({ pointerType });
};
/** A mouse click, as far as the renewal can tell: the press. */
const click = () => press('pointerdown', 'mouse');
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(installBrowser);
afterEach(() => vi.unstubAllGlobals());

describe('renewing from a gesture', () => {
  it('leaves a comfortably valid token alone', async () => {
    await openApp(50);
    click();
    await settle();
    expect(oauth.calls).toBe(0);
  });

  it('renews when the token is close to expiry', async () => {
    await openApp(5);
    click();
    await settle();
    expect(oauth.calls).toBe(1);
    // The renewal is the point, not the ceremony: the stored token is replaced.
    expect(storage.getItem('cadence_access_token')).toBe('tok-1');
  });

  it('renews from a finger on release, not on touch-down', async () => {
    // HTML counts a touch as a gesture at pointerup: a window opened at the
    // pointerdown of a finger is blocked (Safari on iOS, Chrome on Android).
    await openApp(5);
    press('pointerdown', 'touch');
    await settle();
    expect(oauth.calls).toBe(0);
    press('pointerup', 'touch');
    await settle();
    expect(oauth.calls).toBe(1);
  });

  it('renews from a mouse on press, not again on release', async () => {
    await openApp(5);
    press('pointerdown', 'mouse');
    press('pointerup', 'mouse');
    await settle();
    expect(oauth.calls).toBe(1);
  });

  it('renews when there is no token at all', async () => {
    await openApp(null);
    click();
    await settle();
    expect(oauth.calls).toBe(1);
  });

  it('asks nothing when there is nothing to synchronise', async () => {
    // The three-hour practice session: connected, token long expired, and not a
    // single edit to push. Every click used to open a window here.
    await openApp(5, false);
    click(); await settle();
    click(); await settle();
    expect(oauth.calls).toBe(0);
  });

  it('asks as soon as an edit is actually waiting', async () => {
    const mod = await openApp(5, false);
    click(); await settle();
    expect(oauth.calls).toBe(0);

    // An edit lands — now the token has a purpose, and the next gesture buys it.
    mod.syncToCloud({ version: 1 } as unknown as Parameters<typeof mod.syncToCloud>[0]);
    click(); await settle();
    expect(oauth.calls).toBe(1);
  });

  it('asks nothing when Drive is not connected', async () => {
    storage.clear();
    vi.resetModules();
    const mod = await import('./driveService');
    mod.initDriveForUser(USER);
    await mod.initDriveClient();
    mod.initDriveTokenRenewal();
    click();
    await settle();
    expect(oauth.calls).toBe(0);
  });

  it('stops after a refusal instead of popping a window on every click', async () => {
    await openApp(5);
    oauth.outcome = 'refuse';
    click();
    await settle();
    expect(oauth.calls).toBe(1);
    // This is the original complaint ("la fenêtre s'affiche très souvent"), and
    // a gesture path could reproduce it at every single click.
    click(); await settle();
    click(); await settle();
    expect(oauth.calls).toBe(1);
  });

  it('opens no window offline, and asks once the network is back', async () => {
    await openApp(5);
    vi.stubGlobal('navigator', { onLine: false });
    oauth.outcome = 'refuse';
    click(); await settle();
    expect(oauth.calls).toBe(0);
    vi.stubGlobal('navigator', { onLine: true });
    oauth.outcome = 'grant';
    click(); await settle();
    expect(oauth.calls).toBe(1);
  });

  it('a window the network cut short is not a refusal', async () => {
    await openApp(5);
    oauth.hold = true;
    oauth.outcome = 'refuse';
    click(); await settle();
    vi.stubGlobal('navigator', { onLine: false });
    oauth.releaseAll(); await settle();
    vi.stubGlobal('navigator', { onLine: true });
    oauth.hold = false;
    oauth.outcome = 'grant';
    click(); await settle();
    expect(oauth.calls).toBe(2);
  });

  it('a click on the cloud lifts a refusal', async () => {
    const mod = await openApp(5);
    oauth.outcome = 'refuse';
    click(); await settle();
    expect(oauth.calls).toBe(1);
    await mod.manualSync();   // nothing to push here: the request itself counts
    oauth.outcome = 'grant';
    click(); await settle();
    expect(oauth.calls).toBe(2);
  });

  it('does not renew while the tab is hidden', async () => {
    await openApp(5);
    (globalThis as unknown as { document: { visibilityState: string } }).document.visibilityState = 'hidden';
    click();
    await settle();
    expect(oauth.calls).toBe(0);
  });
});

describe('one token request at a time', () => {
  it('collapses two concurrent renewals into a single window', async () => {
    await openApp(5);
    oauth.hold = true;

    click();          // first gesture starts the request
    await settle();
    click();          // second lands while the window is still open
    click();
    await settle();

    expect(oauth.calls).toBe(1);
    oauth.releaseAll();
    await settle();
    expect(storage.getItem('cadence_access_token')).toBe('tok-1');
  });

  it('lets a later gesture ask again once the first request has settled', async () => {
    await openApp(5);
    click();
    await settle();
    expect(oauth.calls).toBe(1);

    // Fresh token now, so a click asks for nothing…
    click(); await settle();
    expect(oauth.calls).toBe(1);

    // …until it nears expiry again, proving the in-flight slot was released.
    storage.setItem('cadence_token_expires_at', String(Date.now() + 60_000));
    vi.resetModules();
    const mod = await import('./driveService');
    mod.initDriveForUser(USER);
    await mod.initDriveClient();
    mod.initDriveTokenRenewal();
    click();
    await settle();
    expect(oauth.calls).toBe(2);
  });
});

describe('one token for every window of the device', () => {
  const answer = (status: number) => new Response(status === 200 ? '{"size":"3"}' : '{}', { status });
  const page = async () => {
    vi.resetModules();
    const mod = await import('./driveService');
    mod.initDriveForUser(USER);
    await mod.initDriveClient();
    return mod;
  };

  it('takes the one another window has renewed, without a window of its own', async () => {
    const b = await openApp(0);
    const a = await page();   // the last one made is the one the fake answers
    vi.stubGlobal('fetch', async () => answer(200));
    await a.companionFileSize('x', true);
    expect(oauth.calls).toBe(1);
    await b.companionFileSize('x', true);
    expect(oauth.calls).toBe(1);
  });

  it('but not the one of another account', async () => {
    const mod = await openApp(0);
    storage.setItem('cadence_access_token', 'theirs');
    storage.setItem('cadence_token_expires_at', String(Date.now() + 3600_000));
    storage.setItem('cadence_token_owner', 'google-2');
    expect(mod.hasDriveToken()).toBe(false);
    vi.stubGlobal('fetch', async () => answer(200));
    await expect(mod.companionFileSize('x', false)).rejects.toThrow('needs_auth');
    expect(storage.getItem('cadence_access_token')).toBe('theirs');
  });

  it('a refusal that comes late does not throw away the token got since', async () => {
    const mod = await openApp(50);
    const refusals: Array<() => void> = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if ((init.headers as Record<string, string>)['Authorization'] !== 'Bearer tok-0') return answer(200);
      await new Promise<void>(r => { refusals.push(r); });
      return answer(401);
    });
    const first = mod.companionFileSize('x', true);
    const second = mod.companionFileSize('y', true);
    await settle();
    refusals[0]!();
    expect(await first).toBe(3);
    refusals[1]!();
    expect(await second).toBe(3);
    expect(oauth.calls).toBe(1);
  });
});

// 2026-12-29, a real test account: the address, the password and the second
// factor took more than the minute given to a renewal. Google said yes, the
// token was kept, and nothing was bound: Connect had to be pressed again.
describe('the explicit Connect waits for the person', () => {
  afterEach(() => vi.useRealTimers());
  /** Whether the connect went on to ask Drive whose account it is. */
  const connectAnsweredAfter = async (ms: number, meanwhile = (_mod: typeof import('./driveService')) => {}) => {
    const mod = await openApp(null);
    vi.useFakeTimers();
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => { asked.push(url); throw new TypeError('Failed to fetch'); });
    oauth.hold = true;
    meanwhile(mod);
    const done = mod.connectDrive().then(() => 'ok', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(ms);
    oauth.releaseAll();
    await vi.advanceTimersByTimeAsync(60_000);
    return { asked: asked.some(u => u.includes('/drive/v3/about')), message: await done };
  };

  it('three minutes to sign in are not too long', async () => {
    expect((await connectAnsweredAfter(3 * 60_000)).asked).toBe(true);
  });

  it('a window that never answers still ends', async () => {
    const r = await connectAnsweredAfter(6 * 60_000);
    expect(r).toEqual({ asked: false, message: 'oauth_timeout' });
  });

  it('a renewal giving up does not end the wait of the Connect pressed since', async () => {
    const r = await connectAnsweredAfter(2 * 60_000, () => click());
    expect(oauth.calls).toBe(2);
    expect(r.asked).toBe(true);
  });
});

it('is imported where there is no localStorage, and asks for it once used', async () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no storage'); } });
  vi.resetModules();
  const mod = await import('./driveService');
  await import('../store');
  expect(() => mod.hasDriveToken()).toThrow('no storage');
});
