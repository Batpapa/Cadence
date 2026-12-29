import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AppState } from '../types';
import { statesEqual } from './stateDiff';

// ── A whole install, simulated ───────────────────────────────────────────────
// reconcilePolicy.test.ts already proves the decision TABLE is right, on pure
// inputs. This file asks what that table cannot answer: in a real install, what
// can actually put the conflict modal on screen saying the two copies hold the
// SAME content and the Drive one was written by THIS device?
//
// Users reported exactly that (2026-09-06): one device, nothing changed, no
// difference shown. The hypothesis is a lost upload acknowledgement — Drive
// committed our own write and the answer never came back. Every route to that
// screen is walked here through the REAL driveService, faking only the browser
// around it, so the hypothesis is either the only survivor or it is not.
//
// Faked: localStorage, fetch (a Drive with a version counter), the OAuth
// client, the clock. Not faked: every line of bookkeeping, precondition,
// reconciliation and upload logic under test.

// The device's user store, as connectDrive reads it (the users of this
// device, to refuse data that are already one of them): this one user.
vi.mock('../db', () => ({ getAllUserIds: async () => ['user-1'], loadUser: async () => undefined }));

const USER = 'user-1';
const FILE = 'file-1';

type Payload = AppState & { _lastModified?: number; _deviceId?: string };
type Drive = typeof import('./driveService');

// ── The browser ──────────────────────────────────────────────────────────────

class MemoryStorage {
  map = new Map<string, string>();
  get length(): number { return this.map.size; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
  clear(): void { this.map.clear(); }
}

/** Every upload gets one of these. The three that COMMIT before failing are the
 *  whole point: from the client's side they are indistinguishable from a write
 *  that never happened, and that is exactly the blind spot being probed. */
type Upload =
  | 'ok'
  | 'commit-then-network-error'   // bytes landed, connection died on the way back
  | 'commit-then-500'             // bytes landed, gateway answered an error
  | 'commit-then-hang'            // bytes landed, tab was killed before the answer
  | 'commit-then-wait'            // bytes landed, the answer is held back on purpose
  | 'land-later'                  // the bytes land only when the test says so; no answer ever
  | 'error-before-commit';        // genuinely nothing happened (offline)

class FakeDrive {
  version = 1;
  body: string | null = null;
  /** Writes that actually landed — the ground truth the client cannot see. */
  commits = 0;
  nextUpload: Upload = 'ok';
  /** Releases an upload answer held by 'commit-then-wait'. Lets two tabs write
   *  in one order and be acknowledged in the other. */
  release: (() => void) | null = null;
  /** Lands an upload held by 'land-later' — Drive committing a write after
   *  the page that sent it is gone (seen 2026-12-17: 13.6 s late). */
  landLate: (() => void) | null = null;

  write(payload: string): void { this.body = payload; this.version++; this.commits++; }
  /** Drive bumps `version` for server-side churn nobody asked for (indexing…). */
  phantomBump(): void { this.version++; }
  payload(): Payload | null { return this.body === null ? null : JSON.parse(this.body) as Payload; }

  /** A second writer: another device, or an older build of this one. */
  writeAs(s: AppState, deviceId: string, ts: number): void {
    const { id: _id, ...rest } = s;
    this.write(JSON.stringify({ ...rest, _lastModified: ts, _deviceId: deviceId }));
  }
}

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

function installFetch(drive: FakeDrive): void {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/drive/v3/about')) return response(200, { user: { permissionId: 'google-1', emailAddress: 'anne@example.com' } });
    if (u.startsWith('https://www.googleapis.com/upload/')) {
      const outcome = drive.nextUpload;
      drive.nextUpload = 'ok';
      if (outcome === 'error-before-commit') throw new TypeError('Failed to fetch');
      if (outcome === 'land-later') {
        const body = String(init!.body);
        drive.landLate = () => { drive.write(body); drive.landLate = null; };
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      drive.write(String(init!.body));
      if (outcome === 'commit-then-network-error') throw new TypeError('Failed to fetch');
      if (outcome === 'commit-then-500') return response(500, {});
      // Never answers — but gives up when the request is aborted, as a
      // browser's fetch does.
      if (outcome === 'commit-then-hang') {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      // The answer reports the version produced BY THIS WRITE, whenever it
      // finally arrives — which is the whole point of holding it back.
      const written = String(drive.version);
      if (outcome === 'commit-then-wait') {
        return new Promise(resolve => { drive.release = () => resolve(response(200, { version: written })); });
      }
      return response(200, { version: written });
    }
    if (u.includes('/drive/v3/files?q=')) return response(200, { files: [{ id: FILE }] });
    if (u.includes('fields=version')) return response(200, { version: String(drive.version) });
    if (u.includes('alt=media')) return media(drive);
    throw new Error('unexpected request: ' + u);
  });
}

/** The data file's content, as Drive serves it: read as text, then parsed. */
const media = (d: FakeDrive) => ({
  ok: true, status: 200,
  headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) },
  text: async () => d.body ?? '',
  json: async () => JSON.parse(d.body ?? 'null') as unknown,
});

function installOAuth(): void {
  const google = {
    accounts: {
      oauth2: {
        // Keeps the callback given at construction, as the real client does —
        // that is where the app installs its permanent one, so a fake that
        // dropped the config would simply never deliver a token.
        initTokenClient: (cfg: { callback?: (r: unknown) => void }) => {
          const client = {
            callback: cfg.callback ?? null as ((r: unknown) => void) | null,
            error_callback: null,
            requestAccessToken: () => client.callback?.({ access_token: 'tok', expires_in: 3600 }),
          };
          return client;
        },
        revoke: () => {},
      },
    },
  };
  vi.stubGlobal('google', google);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', {
    getElementById: () => null,
    createElement: () => ({}),
    head: { appendChild: () => {} },
    addEventListener: () => {},
  });
}

// ── The app around driveService ──────────────────────────────────────────────

interface Session {
  mod: Drive;
  /** The tab's own copy of the user's data — appState.value in the real app. */
  local: AppState;
  /** Every verdict this tab reached from INSIDE a flush, i.e. what a push
   *  blocked by the version precondition put on screen. */
  duringFlush: Verdict[];
}

/** What the user would SEE at the end of a reconciliation. `conflict` carries
 *  the two facts the reported screen showed: same content, same device. */
type Verdict =
  | { screen: 'none' }
  | { screen: 'apply' }
  | { screen: 'conflict'; identical: boolean; sameDevice: boolean };

const state = (over: Record<string, unknown> = {}): AppState =>
  ({ id: USER, cards: {}, decks: {}, folders: {}, profiles: {}, ...over }) as unknown as AppState;

let storage: MemoryStorage;
let drive: FakeDrive;

/** The one field the scenarios move around, read back off the file itself. */
const driveNote = (): unknown => (drive.payload() as unknown as { note?: string } | null)?.note;

/** A tab: a fresh module instance over the SHARED localStorage — which is
 *  exactly what a second tab of the same browser is. */
async function openTab(local: AppState): Promise<Session> {
  return openIn(await loadPage(), local);
}

async function loadPage(): Promise<Drive> {
  vi.resetModules();
  return import('./driveService');
}

/** The user opened in a page loaded sooner: it was on the notice « open in
 *  another window » meanwhile (userWindow.ts). */
function openIn(mod: Drive, local: AppState): Session {
  mod.initDriveForUser(USER);
  const s: Session = { mod, local, duringFlush: [] };
  // Mirrors main.ts's reconcileWithDrive, which is what flushSync's precondition
  // calls: only 'none' lets a push proceed.
  mod.setReconcileHook(async () => {
    const v = await reconcile(s);
    s.duringFlush.push(v);
    return v.screen === 'none';
  });
  return s;
}

/** main.ts's boot reconciliation, verdict included. */
async function reconcile(s: Session): Promise<Verdict> {
  const file = await s.mod.readDriveFile(true);
  const result = s.mod.reconcileDriveData(file);
  if (result.action === 'none') { s.mod.resumePendingSync(s.local); return { screen: 'none' }; }
  if (result.action === 'apply') {
    // applyDriveState, minus the snapshot and the migration — neither touches
    // the bookkeeping this file is about.
    s.local = { ...result.state, id: USER };
    s.mod.markSyncedAfterApply(result.driveTs, result.version);
    return { screen: 'apply' };
  }
  // showDriveConflictModal's own two questions, asked the way it asks them.
  return {
    screen: 'conflict',
    identical: statesEqual(s.local, result.state),
    sameDevice: result.driveDeviceId !== null && result.driveDeviceId === s.mod.getDeviceId(),
  };
}

/** store.ts's mutate(): change something, then tell Drive. */
function edit(s: Session, fn: (u: Record<string, unknown>) => void): void {
  const next = structuredClone(s.local);
  fn(next as unknown as Record<string, unknown>);
  s.local = next;
  s.mod.syncToCloud(next);
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Let an in-flight flush run as far as it can. Used only where the upload is
 *  made to hang: the point is to reach the write and stop there. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const SAME_DEVICE_IDENTICAL = { screen: 'conflict', identical: true, sameDevice: true };

/** An install already connected and in sync: where most users are. */
async function connectedAndInSync(): Promise<Session> {
  storage.setItem('cadence_drive_file_id_' + USER, FILE);
  storage.setItem('cadence_drive_connected_' + USER, '1');
  storage.setItem('cadence_drive_owner_' + USER, 'google-1');
  const s = await openTab(state({ cards: { a: { id: 'a' } } }));
  edit(s, u => { u.note = 'first'; });
  await s.mod.manualSync();
  expect(drive.commits).toBe(1);
  expect(await reconcile(s)).toEqual({ screen: 'none' });
  return s;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-06T10:00:00Z'));
  storage = new MemoryStorage();
  drive = new FakeDrive();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('crypto', { randomUUID: () => 'device-here' });
  installFetch(drive);
  installOAuth();
  // A token that is already valid — otherwise every request would detour
  // through the consent flow, which is not what any of this is about.
  storage.setItem('cadence_access_token', 'tok');
  storage.setItem('cadence_token_expires_at', String(Date.now() + 3600_000));
  storage.setItem('cadence_token_owner', 'google-1');
  storage.setItem('cadence_device_id', 'device-here');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── 1. The hypothesis: an acknowledgement that never came back ───────────────
// Confirmed, and since 2026-10-12 recognised: the upload is noted before it
// leaves (recogniseOwnLandedWrite), so a read that finds exactly it on Drive
// records the sync point that was missed instead of asking. Until then each of
// these ended on the conflict screen — identical and same device at a reboot,
// a real difference as soon as anything was edited after the lost write.

describe('a write that landed on Drive without being recorded locally', () => {
  it('the connection dies on the way back: the next boot recognises it, nothing is asked', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-network-error';
    await s.mod.manualSync();

    // Drive holds our edit. The client believes it failed.
    expect(drive.commits).toBe(2);
    expect(driveNote()).toBe('second');

    advance(60_000);
    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'none' });
  });

  it('a 5xx after the bytes landed reads the same way', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-500';
    await s.mod.manualSync();
    expect(drive.commits).toBe(2);

    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'none' });
  });

  it('the tab is killed between the commit and recordSyncPoint', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-hang';
    void s.mod.manualSync();          // never settles: this tab is gone
    await flushMicrotasks();          // far enough to reach the upload, no further
    expect(drive.commits).toBe(2);

    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'none' });
  });

  it('settles at the first read for good, and nothing is pushed twice', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-network-error';
    await s.mod.manualSync();

    for (let i = 0; i < 3; i++) {
      const reboot = await openTab(s.local);
      expect(await reconcile(reboot)).toEqual({ screen: 'none' });
    }
    expect(drive.commits).toBe(2);
    expect(driveNote()).toBe('second');
  });

  it('an edit made after the lost write is kept and pushed, without a question', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-network-error';
    await s.mod.manualSync();
    advance(60_000);
    edit(s, u => { u.note = 'third'; });      // never reached Drive yet

    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'none' });
    await reboot.mod.manualSync();
    expect(driveNote()).toBe('third');
    expect(reboot.duringFlush).toEqual([]);
  });

  it('the same page, never reloaded: the next flush recognises it — an iPhone live evening', async () => {
    // A detection confirmed, off to the camera (the flush on hiding leaves and
    // its answer is lost), back, another one confirmed. Four times. Each cycle
    // used to put the conflict screen up mid-session (2026-10-12).
    const s = await connectedAndInSync();
    for (let i = 1; i <= 4; i++) {
      advance(5 * 60_000);
      edit(s, u => { u.note = `confirmed ${i}`; });
      drive.nextUpload = 'commit-then-network-error';
      await s.mod.manualSync();
      expect(driveNote()).toBe(`confirmed ${i}`);
      advance(2 * 60_000);
      edit(s, u => { u.note = `confirmed ${i} bis`; });
      await s.mod.manualSync();
      expect(driveNote()).toBe(`confirmed ${i} bis`);
    }
    expect(s.duringFlush.filter(v => v.screen === 'conflict')).toEqual([]);
  });

  it('an answer that never comes is given up, and the page goes on syncing (2026-10-19)', async () => {
    // Before the time limit, the hung flush held its lock for the life of the
    // page: every later edit stayed local until a reload.
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-hang';
    const hung = s.mod.manualSync();
    await flushMicrotasks();
    expect(drive.commits).toBe(2);           // landed, unanswered

    await vi.advanceTimersByTimeAsync(60_000);
    await hung;                              // given up, not hanging

    edit(s, u => { u.note = 'third'; });
    await s.mod.manualSync();
    expect(driveNote()).toBe('third');
    expect(drive.commits).toBe(3);
    // The write that landed unanswered is recognised as ours, not asked about.
    expect(s.duringFlush.filter(v => v.screen === 'conflict')).toEqual([]);
  });

  it('another device writing after our lost write is still a real conflict', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'mine'; });
    drive.nextUpload = 'commit-then-network-error';
    await s.mod.manualSync();
    advance(60_000);
    drive.writeAs(state({ note: 'theirs' }), 'other-device', Date.now());

    expect(await reconcile(await openTab(s.local)))
      .toEqual({ screen: 'conflict', identical: false, sameDevice: false });
  });

  it('a tab already open when another one\'s answer was lost still asks: its copy may differ', async () => {
    // The two tabs share the device id and the note of the upload. Adopting tab
    // A's write would let tab B push its own copy over it, silently dropping
    // what only A had.
    const s = await connectedAndInSync();
    const other = await openTab(structuredClone(s.local));
    advance(60_000);
    edit(s, u => { u.note = 'only in tab A'; });
    drive.nextUpload = 'commit-then-network-error';
    await s.mod.manualSync();
    edit(other, u => { u.note = 'only in tab B'; });
    await other.mod.manualSync();

    expect(other.duringFlush).toEqual([{ screen: 'conflict', identical: false, sameDevice: true }]);
    expect(driveNote()).toBe('only in tab A');   // B did not write over it
  });
});

// ── 2. Everything that does NOT produce that screen ──────────────────────────

describe('what cannot produce it', () => {
  it('a push that never reached Drive: no conflict, and the edit is still pushed later', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'error-before-commit';
    await s.mod.manualSync();
    expect(drive.commits).toBe(1);   // Drive never moved

    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'none' });
    await reboot.mod.manualSync();
    expect(driveNote()).toBe('second');
  });

  it('an ordinary successful push', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    await s.mod.manualSync();
    expect(await reconcile(await openTab(s.local))).toEqual({ screen: 'none' });
  });

  it('a phantom version bump on a cleanly synced file', async () => {
    const s = await connectedAndInSync();
    drive.phantomBump();
    expect(await reconcile(await openTab(s.local))).toEqual({ screen: 'none' });
  });

  it('a phantom bump with unpushed local edits: still silent, and the push follows', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.phantomBump();
    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'none' });
    await reboot.mod.manualSync();
    expect(driveNote()).toBe('second');
  });

  // 2026-12: another device moves the data file into `cadence/{id}/`
  // (driveLayout.ts). Its id and content stay, its version moves — for this
  // tab, exactly a phantom bump, met by the precondition of its next push.
  it('the file moved into an identity folder by another device: nothing asked, the push goes through', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.phantomBump();
    await s.mod.manualSync();
    expect(s.duringFlush.at(-1)).toEqual({ screen: 'none' });
    expect(driveNote()).toBe('second');
  });

  it('an upload whose answer carried no usable version', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith('https://www.googleapis.com/upload/')) {
        drive.write(String(init!.body));
        return response(200, {});                 // no `version` field
      }
      if (u.includes('fields=version')) return response(200, { version: String(drive.version) });
      if (u.includes('alt=media')) return media(drive);
      throw new Error('unexpected request: ' + u);
    });
    await s.mod.manualSync();
    expect(drive.commits).toBe(2);
    // The base was dropped rather than left stale, so the next read re-anchors
    // on the content stamp instead of asking the user anything.
    expect(await reconcile(await openTab(s.local))).toEqual({ screen: 'none' });
  });

  it('Drive moved and local did not: applied silently, no question asked', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'from the other device' }), 'other-device', Date.now());
    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual({ screen: 'apply' });
    expect((reboot.local as unknown as { note: string }).note).toBe('from the other device');
  });

  it('a genuine two-sided divergence shows a real difference, not an identical one', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'their edit' }), 'other-device', Date.now());
    edit(s, u => { u.note = 'my edit'; });
    expect(await reconcile(await openTab(s.local)))
      .toEqual({ screen: 'conflict', identical: false, sameDevice: false });
  });

  it('a second LOCAL user sharing one Google account: same device, but a real difference', async () => {
    // The device id is per browser profile, not per local user, so two local
    // users who insisted on sharing one Google account both write the same file
    // AND stamp the same device id. It still cannot masquerade as the reported
    // screen: what they hold is somebody else's data, and the diff says so.
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'the other local user' }), 'device-here', Date.now());
    edit(s, () => {});
    expect(await reconcile(await openTab(s.local)))
      .toEqual({ screen: 'conflict', identical: false, sameDevice: true });
  });

  it('a no-op edit alone never raises anything, however many times it happens', async () => {
    // Local "moved" is a counter, so re-saving identical content still counts.
    // It is a necessary ingredient of the reported screen — never a sufficient
    // one: without a Drive write nobody recorded, nothing is ever asked.
    const s = await connectedAndInSync();
    for (let i = 0; i < 5; i++) { advance(1_000); edit(s, () => {}); }
    expect(await reconcile(await openTab(s.local))).toEqual({ screen: 'none' });
  });
});

// ── 3. The other ways to that exact screen ──────────────────────────────────

describe('the other routes to identical + same device', () => {
  it('reconnecting Drive by hand forces it, by design and with no lost write', async () => {
    const s = await connectedAndInSync();
    s.mod.disconnectDrive();
    advance(60_000);

    const result = await s.mod.connectDrive();
    expect(result.action).toBe('conflict');
    if (result.action !== 'conflict') return;
    expect(statesEqual(s.local, result.state)).toBe(true);
    expect(result.driveDeviceId).toBe(s.mod.getDeviceId());
    // Nothing went wrong here: a reconnect deliberately voids every merge base
    // (the file may have been reverted or replaced while detached), so the two
    // copies are always the user's call. It takes a click on "Connect".
    expect(drive.commits).toBe(1);
  });

  it('a reconnect conflict closed by killing the tab comes back at the next boot', async () => {
    // The connect flow voids both merge bases before asking. The modal cannot
    // be dismissed, but the tab can be closed — and then the install is
    // connected with no base at all, which is a conflict by definition.
    const s = await connectedAndInSync();
    s.mod.disconnectDrive();
    advance(60_000);
    expect((await s.mod.connectDrive()).action).toBe('conflict');

    const reboot = await openTab(s.local);
    expect(await reconcile(reboot)).toEqual(SAME_DEVICE_IDENTICAL);
  });

  it('a Drive file restored by hand to an older revision of our own', async () => {
    // Google Drive keeps its own version history, and restoring a revision is a
    // new write: a version we never recorded, carrying a `_deviceId` that is
    // still ours. Identical only if local happens to hold that same content
    // again — which is exactly what undoing the edit locally does.
    const s = await connectedAndInSync();
    const restorePoint = drive.body!;
    advance(60_000);
    edit(s, u => { u.note = 'a change'; });
    await s.mod.manualSync();
    advance(60_000);
    edit(s, u => { u.note = 'first'; });        // back to what the file used to hold
    drive.write(restorePoint);                  // the user restores that revision

    expect(await reconcile(await openTab(s.local))).toEqual(SAME_DEVICE_IDENTICAL);
  });

  it('another device holding the very same content: identical, but NOT this device', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    // The other device re-pushes byte-identical content (e.g. it just answered
    // "keep local" on the same divergence).
    drive.writeAs(s.local, 'other-device', Date.now());
    edit(s, () => {});
    expect(await reconcile(await openTab(s.local)))
      .toEqual({ screen: 'conflict', identical: true, sameDevice: false });
  });

  it('an older build of this app, still running in another tab, writes without version tracking', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    // Same device id (same browser), content unchanged — an old bundle pushing
    // what it had. Indistinguishable from a lost acknowledgement, and the same
    // family of cause: a write by this device that our bookkeeping never saw.
    drive.writeAs(s.local, 'device-here', Date.now());
    edit(s, () => {});
    expect(await reconcile(await openTab(s.local))).toEqual(SAME_DEVICE_IDENTICAL);
  });

  it('"keep local" whose follow-up push never happened, then a phantom bump', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    // A same-device write nothing recorded — an older build in another tab; a
    // lost answer of our own no longer gets this far (section 1).
    drive.writeAs(s.local, 'device-here', Date.now());
    edit(s, () => {});

    const reboot = await openTab(s.local);
    const file = await reboot.mod.readDriveFile(true);
    const result = reboot.mod.reconcileDriveData(file);
    expect(result.action).toBe('conflict');
    if (result.action !== 'conflict') return;

    // The user answers "keep local"; the push it triggers dies offline. A
    // second later: under the frozen test clock, its stamp would otherwise be
    // that very write's, which no real clock produces.
    advance(1_000);
    reboot.mod.adoptDriveVersionAsBase(result.version, result.driveTs);
    drive.nextUpload = 'error-before-commit';
    reboot.mod.syncToCloud(reboot.local);
    await reboot.mod.manualSync();

    // The answer stands: the content stamp was recorded with the version, so
    // server-side churn is told from a write. Until 2026-12-29 only the version
    // was, and the same question came back.
    drive.phantomBump();
    expect(await reconcile(await openTab(reboot.local))).toEqual({ screen: 'none' });
  });

  // 2026-12-29, on a real test account: the version read for the dialog was
  // 127, Drive had moved it to 128 by itself before the answer.
  it('"keep local" while Drive moved the version by itself: pushed, not asked again', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'from the other device' }), 'other-device', Date.now());
    edit(s, u => { u.note = 'kept'; });
    const result = s.mod.reconcileDriveData(await s.mod.readDriveFile(true));
    expect(result.action).toBe('conflict');
    if (result.action !== 'conflict') return;

    drive.phantomBump();
    advance(1_000);
    s.mod.adoptDriveVersionAsBase(result.version, result.driveTs);
    s.mod.syncToCloud(s.local);
    await s.mod.manualSync();
    expect(s.duringFlush.at(-1)).toEqual({ screen: 'none' });
    expect(driveNote()).toBe('kept');
  });

  it('"keep local" while the other device wrote again: asked again, nothing overwritten', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'from the other device' }), 'other-device', Date.now());
    edit(s, u => { u.note = 'kept'; });
    const result = s.mod.reconcileDriveData(await s.mod.readDriveFile(true));
    if (result.action !== 'conflict') throw new Error(result.action);

    advance(1_000);
    drive.writeAs(state({ note: 'a third write' }), 'other-device', Date.now());
    s.mod.adoptDriveVersionAsBase(result.version, result.driveTs);
    s.mod.syncToCloud(s.local);
    await s.mod.manualSync();
    expect(s.duringFlush.at(-1)?.screen).not.toBe('none');
    expect(driveNote()).toBe('a third write');
  });

  it('a second tab flushing WHILE the first upload is in flight sees the same screen', async () => {
    // The one route that needs nothing to go wrong at all. Two tabs, both with
    // something to push: tab A's write has landed but its acknowledgement is
    // still on the wire, so nothing has recorded it yet. Tab B's flush reads a
    // Drive that moved with no record of why — the exact signature of a lost
    // acknowledgement, except that this one is merely late.
    const s = await connectedAndInSync();
    const other = await openTab(structuredClone(s.local));
    advance(60_000);
    edit(s, u => { u.note = 'same edit'; });
    edit(other, u => { u.note = 'same edit'; });

    drive.nextUpload = 'commit-then-wait';
    const aDone = s.mod.manualSync();
    await flushMicrotasks();               // A has written; its answer is held
    expect(drive.commits).toBe(2);

    await other.mod.manualSync();
    expect(other.duringFlush).toEqual([SAME_DEVICE_IDENTICAL]);
    // The precondition did its job: B never wrote over a file it had not
    // reconciled with.
    expect(drive.commits).toBe(2);

    // And it is transient — once A's answer lands, everything settles.
    drive.release!();
    await aDone;
    advance(60_000);
    expect(await reconcile(await openTab(s.local))).toEqual({ screen: 'none' });
  });

  it('two tabs one after the other: the second replaces the first, and no conflict says so', async () => {
    // The bookkeeping lives in localStorage, which both tabs share, so a second
    // tab pushing after the first simply reads the base the first recorded —
    // and takes a copy it has never seen for its own. Nothing here can tell:
    // it is why a user is open in one window at a time (userWindow.ts).
    // Until 2026-12-29 this test counted the pushes and called it fine.
    const s = await connectedAndInSync();
    const other = await openTab(structuredClone(s.local));
    advance(60_000);
    edit(s, u => { u.note = 'from tab A'; u['onlyInA'] = true; });
    await s.mod.manualSync();
    edit(other, u => { u.note = 'from tab B'; });
    await other.mod.manualSync();
    expect(drive.commits).toBe(3);
    expect(drive.payload()).not.toHaveProperty('onlyInA');
    expect(other.duringFlush).toEqual([]);
    expect(await reconcile(await openTab(other.local))).toEqual({ screen: 'none' });
  });

  it('a tab whose user another window has taken sends nothing more', async () => {
    const s = await connectedAndInSync();
    vi.stubGlobal('navigator', { onLine: true, locks: { request: (_n: string, _o: unknown, cb: (l: object) => unknown) => Promise.resolve(cb({})) } });
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const mine = await import('./userWindow');   // the instance this tab's driveService reads
    expect(await mine.claimUserWindow(USER)).toBe(true);
    advance(60_000);
    storage.setItem('cadence_active_window:' + USER, 'the other window');
    edit(s, u => { u.note = 'too late'; });
    void s.mod.manualSync();
    await flushMicrotasks();
    expect(drive.commits).toBe(1);
    expect(reload).toHaveBeenCalled();
  });
});

// ── 4. Is the silent resolution safe? ───────────────────────────────────────

// The same-device write nothing recorded is an older build's here (another tab
// still running it): a lost answer of our own is recognised before any of this
// (section 1), but that one never left a note to recognise.

describe('flipping RESOLVE_IDENTICAL_SILENTLY would not hide a real difference', () => {
  it('an edit made AFTER the unrecorded write keeps the copies different, so the user is still asked', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.writeAs(s.local, 'device-here', Date.now());
    advance(60_000);
    edit(s, u => { u.note = 'third'; });      // never reached Drive

    const reboot = await openTab(s.local);
    const verdict = await reconcile(reboot);
    expect(verdict).toEqual({ screen: 'conflict', identical: false, sameDevice: true });
  });

  it('adopting silently keeps every local edit, then pushes the next one normally', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.writeAs(s.local, 'device-here', Date.now());

    const reboot = await openTab(s.local);
    const file = await reboot.mod.readDriveFile(true);
    const result = reboot.mod.reconcileDriveData(file);
    if (result.action !== 'conflict') throw new Error('expected a conflict');
    reboot.mod.markSyncedAfterApply(result.driveTs, result.version);

    expect((reboot.local as unknown as { note: string }).note).toBe('second');
    advance(60_000);
    edit(reboot, u => { u.note = 'third'; });
    await reboot.mod.manualSync();
    expect(driveNote()).toBe('third');
    expect(await reconcile(await openTab(reboot.local))).toEqual({ screen: 'none' });
  });
});

// ── 5. Picking up another device's edits without a restart ──────────────────
// refreshFromDrive (2026-10-06): the Android app and an installed PWA are
// resumed rather than restarted, and a live recording made on the phone while
// the computer edited met those edits as a conflict at save time.

describe('refreshFromDrive', () => {
  beforeEach(() => { vi.stubGlobal('navigator', { onLine: true }); });

  /** In sync, with the setup's own first push left out of the verdicts. */
  async function inSyncFresh(): Promise<Session> {
    const s = await connectedAndInSync();
    s.duringFlush.length = 0;
    return s;
  }

  it('applies another device\'s write silently when nothing local is waiting', async () => {
    const s = await inSyncFresh();
    advance(60_000);
    drive.writeAs(state({ note: 'from the computer' }), 'computer', Date.now());
    await s.mod.refreshFromDrive();
    expect(s.duringFlush).toEqual([{ screen: 'apply' }]);
    expect((s.local as unknown as { note?: string }).note).toBe('from the computer');
  });

  it('reads nothing more than the version when Drive has not moved', async () => {
    const s = await inSyncFresh();
    await s.mod.refreshFromDrive();
    expect(s.duringFlush).toEqual([]);
  });

  it('asks rather than applies when an edit made here has not gone up yet', async () => {
    const s = await inSyncFresh();
    edit(s, u => { u.note = 'made on the phone'; });
    advance(60_000);
    drive.writeAs(state({ note: 'from the computer' }), 'computer', Date.now());
    const commits = drive.commits;
    await s.mod.refreshFromDrive();
    expect(s.duringFlush).toEqual([{ screen: 'conflict', identical: false, sameDevice: false }]);
    // Nothing was pushed over the other device's write.
    expect(drive.commits).toBe(commits);
    expect(driveNote()).toBe('from the computer');
  });

  it('does nothing offline', async () => {
    const s = await inSyncFresh();
    advance(60_000);
    drive.writeAs(state({ note: 'from the computer' }), 'computer', Date.now());
    vi.stubGlobal('navigator', { onLine: false });
    await s.mod.refreshFromDrive();
    expect(s.duringFlush).toEqual([]);
  });

  it('keeps both: the computer\'s edit, then a recording saved on top of it', async () => {
    const s = await inSyncFresh();
    advance(60_000);
    drive.writeAs(state({ cards: { a: { id: 'a' } }, note: 'renamed on the computer' }), 'computer', Date.now());
    // LiveSession.stop(): read Drive first, then save the session.
    await s.mod.refreshFromDrive();
    edit(s, u => { u.modules = { 'tune-analyser': { sessions: { live1: { id: 'live1' } } } }; });
    await s.mod.manualSync();
    expect(s.duringFlush).toEqual([{ screen: 'apply' }]);
    const onDrive = drive.payload() as unknown as { note?: string; modules?: Record<string, { sessions: Record<string, unknown> }> };
    expect(onDrive.note).toBe('renamed on the computer');
    expect(Object.keys(onDrive.modules?.['tune-analyser']?.sessions ?? {})).toEqual(['live1']);
  });
});

describe('driveAnswerBudgetMs', () => {
  it('waits longer for what carries more: a long live goes up in one request', async () => {
    const { driveAnswerBudgetMs } = await import('./driveService');
    const bare = driveAnswerBudgetMs(undefined);
    expect(bare).toBe(45_000);
    expect(driveAnswerBudgetMs('{}')).toBeGreaterThan(bare);
    // Three hours of recording, about 100 MB: more than half an hour allowed.
    expect(driveAnswerBudgetMs(new Blob([new Uint8Array(100_000_000)]))).toBeGreaterThan(30 * 60_000);
  });
});

describe('the cloud during a flush (2026-10-19)', () => {
  /** Statuses shown and requests made, in the order they happened. */
  const trace = (s: Session): string[] => {
    const events: string[] = [];
    s.mod.onStatusChange(st => events.push(`status ${st}`));
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      events.push(String(url).includes('/upload/') ? 'upload' : 'request');
      return realFetch(url, init);
    });
    return events;
  };

  it('turns blue before the first request, not at the upload', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    const events = trace(s);
    await s.mod.manualSync();
    expect(events[0]).toBe('status syncing');
    expect(events.indexOf('request')).toBeGreaterThan(0);
    expect(events.at(-1)).toBe('status connected');
  });

  it('a flush that stops at a conflict does not stay blue', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'theirs' }), 'other-device', Date.now());
    edit(s, u => { u.note = 'mine'; });
    await s.mod.manualSync();
    expect(s.duringFlush.at(-1)).toMatchObject({ screen: 'conflict' });
    expect(s.mod.getDriveStatus()).toBe('pending');
  });
});

describe('disconnecting while something is under way', () => {
  /** Holds the first request `which` matches: answered or cut by the test. */
  const hold = (which: string): { answer: () => void; cut: () => void } => {
    const held = { answer: () => {}, cut: () => {} };
    const real = globalThis.fetch;
    let taken = false;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (taken || !String(url).includes(which)) return real(url, init);
      taken = true;
      return new Promise((resolve, reject) => {
        held.answer = () => resolve(real(url, init));
        held.cut = () => reject(new TypeError('Failed to fetch'));
      });
    });
    return held;
  };
  const LEFT = ['cadence_drive_synced_version_', 'cadence_drive_synced_ts_', 'cadence_drive_sync_failed_'].map(k => k + USER);
  const expectDisconnected = (s: Session) => {
    expect(s.mod.getDriveStatus()).toBe('disconnected');
    expect(s.mod.driveSyncScheduled()).toBe(false);
    expect(LEFT.map(k => storage.getItem(k))).toEqual([null, null, null]);
  };

  it.each(['answer', 'cut'] as const)('an upload that ends afterwards changes nothing (%s)', async (end) => {
    const s = await connectedAndInSync();
    expect(LEFT.map(k => storage.getItem(k) !== null)).toEqual([true, true, false]);
    edit(s, u => { u.note = 'second'; });
    const held = hold('/upload/');
    const click = s.mod.manualSync();
    await flushMicrotasks();
    s.mod.disconnectDrive();
    held[end]();
    await click;
    expectDisconnected(s);
  });

  it.each(['fields=version', 'alt=media'])('a Drive read that ends afterwards is not applied (%s)', async (which) => {
    const s = await connectedAndInSync();
    drive.writeAs(state({ note: 'theirs' }), 'other-device', Date.now());
    const held = hold(which);
    const read = s.mod.refreshFromDrive();
    await flushMicrotasks();
    s.mod.disconnectDrive();
    held.answer();
    await read;
    expectDisconnected(s);
    expect((s.local as unknown as { note: string }).note).toBe('first');
  });

  it('a copy still being written here when it is disconnected leaves no sync point', async () => {
    const s = await connectedAndInSync();
    s.mod.disconnectDrive();
    s.mod.markSyncedAfterApply(Date.now(), '9');
    expectDisconnected(s);
  });

  it('reconnected meanwhile, the next upload waits for the old one to end', async () => {
    const s = await connectedAndInSync();
    edit(s, u => { u.note = 'second'; });
    const held = hold('/upload/');
    const click = s.mod.manualSync();
    await flushMicrotasks();
    s.mod.disconnectDrive();
    const r = await s.mod.connectDrive();
    expect(r.action).toBe('conflict');
    if (r.action === 'conflict') s.mod.adoptDriveVersionAsBase(r.version, r.driveTs);
    edit(s, u => { u.note = 'third'; });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(driveNote()).toBe('first');
    held.cut();
    await click;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(driveNote()).toBe('third');
    expect(s.mod.getDriveStatus()).toBe('connected');
  });
});

// ── Connecting reads before it binds (2026-12-06) ────────────────────────────
// A search for the data file that Drive answered with an error used to read as
// "no file": a SECOND cadence-data.json was created and this device synced it
// alone, never having read the user's data. Unknown is not empty — the connect
// must abort, bind nothing, and say so.

describe('connecting reads before it binds (2026-12-06)', () => {
  /** A Drive with no data file yet, whose search, create and about.get answer
   *  as told. Records whether anything was created. */
  function connectDrive(answers: { search?: number; create?: number; about?: number; aboutBody?: unknown }) {
    const seen = { created: 0 };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/drive/v3/about')) {
        return response(answers.about ?? 200, answers.aboutBody ?? { user: { permissionId: 'google-1', emailAddress: 'anne@example.com' } });
      }
      if (u.includes('/drive/v3/files?q=')) return response(answers.search ?? 200, answers.search && answers.search >= 400 ? { error: {} } : { files: [] });
      if (u.split('?')[0] === 'https://www.googleapis.com/drive/v3/files' && init?.method === 'POST') {
        seen.created++;
        return response(answers.create ?? 200, (answers.create ?? 200) >= 400 ? { error: {} } : { id: 'new-file' });
      }
      throw new Error('unexpected request: ' + u);
    });
    return seen;
  }

  const bound = () => storage.getItem('cadence_drive_file_id_' + USER);

  for (const status of [403, 429, 500]) {
    it(`a search answered ${status} aborts the connect, creates nothing and binds nothing`, async () => {
      const s = await openTab(state());
      const seen = connectDrive({ search: status });
      await expect(s.mod.connectDrive()).rejects.toThrow(/drive_unreadable/);
      expect(seen.created).toBe(0);
      expect(bound()).toBeNull();
      expect(s.mod.getDriveStatus()).toBe('disconnected');
      // Nor the account: a retry with another one is no « mauvais compte ».
      expect(storage.getItem('cadence_drive_owner_' + USER)).toBeNull();
      expect(storage.getItem('cadence_drive_hint_' + USER)).toBeNull();
    });
  }

  it('a failed create binds nothing, never the string "undefined"', async () => {
    const s = await openTab(state());
    connectDrive({ create: 500 });
    await expect(s.mod.connectDrive()).rejects.toThrow(/drive_create_failed/);
    expect(bound()).toBeNull();
    expect(storage.getItem('cadence_drive_owner_' + USER)).toBeNull();
  });

  it('a failed connect keeps the owner recorded before it', async () => {
    const s = await openTab(state());
    storage.setItem('cadence_drive_owner_' + USER, 'google-1');
    storage.setItem('cadence_drive_hint_' + USER, 'anne@example.com');
    connectDrive({ search: 500 });
    await expect(s.mod.connectDrive()).rejects.toThrow(/drive_unreadable/);
    expect(storage.getItem('cadence_drive_owner_' + USER)).toBe('google-1');
    expect(storage.getItem('cadence_drive_hint_' + USER)).toBe('anne@example.com');
  });

  it('an account that cannot be identified aborts the connect instead of skipping its guards', async () => {
    const s = await openTab(state());
    const seen = connectDrive({ about: 500 });
    await expect(s.mod.connectDrive()).rejects.toThrow(/drive_identity/);
    expect(seen.created).toBe(0);
    expect(bound()).toBeNull();
  });

  it('an identity without the account id aborts too', async () => {
    const s = await openTab(state());
    connectDrive({ aboutBody: { user: { emailAddress: 'anne@example.com' } } });
    await expect(s.mod.connectDrive()).rejects.toThrow(/no account id/);
    expect(bound()).toBeNull();
  });

  it('offline, it says so at once, before touching anything', async () => {
    const s = await openTab(state());
    storage.setItem('cadence_drive_synced_ts_' + USER, '123');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('navigator', { onLine: false });
    await expect(s.mod.connectDrive()).rejects.toMatchObject({ name: 'NetworkFailure' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storage.getItem('cadence_drive_synced_ts_' + USER)).toBe('123');
  });

  it('a Drive with no file yet still gets one, the one time it is truly empty', async () => {
    const s = await openTab(state());
    const seen = connectDrive({});
    expect((await s.mod.connectDrive()).action).toBe('none');
    // Since 2026-12: the `cadence` folder, this user's identity folder, and
    // the data file in it (driveLayout.createIdentity).
    expect(seen.created).toBe(3);
    expect(bound()).toBe('new-file');
  });
});

describe('a Drive that keeps refusing', () => {
  /** Every upload refused by `answer`; the times they left, in seconds. */
  const refuse = (answer: () => unknown): number[] => {
    const at: number[] = [];
    const t0 = Date.now();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith('https://www.googleapis.com/upload/')) return real(url, init);
      at.push(Math.round((Date.now() - t0) / 1000));
      return answer();
    });
    return at;
  };
  const full = () => new Response(JSON.stringify({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }), { status: 403 });
  const down = () => response(500, {});

  it('without room, the library is sent once, and the click is told why', async () => {
    const s = await connectedAndInSync();
    edit(s, u => { u.note = 'second'; });
    const at = refuse(full);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(at).toEqual([30]);
    expect(s.mod.getDriveStatus()).toBe('error');
    expect(s.mod.driveSyncScheduled()).toBe(false);
    await s.mod.manualSync();
    expect(at).toHaveLength(2);
    expect(s.mod.lastDriveSyncError()).toMatchObject({ name: 'DriveFullError' });
    // Going on working does not send it again every 30 s; much later, a change
    // finds out whether room was made.
    for (let i = 0; i < 20; i++) { edit(s, u => { u.n = i; }); await vi.advanceTimersByTimeAsync(30_000); }
    expect(at).toHaveLength(2);
    expect(s.mod.getDriveStatus()).toBe('error');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    vi.unstubAllGlobals();
    vi.stubGlobal('localStorage', storage);
    installFetch(drive);
    edit(s, u => { u.note = 'third'; });
    expect(s.mod.getDriveStatus()).toBe('pending');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(driveNote()).toBe('third');
    expect(s.mod.getDriveStatus()).toBe('connected');
  });

  it('any other failure is tried again less and less often, whatever is edited meanwhile', async () => {
    const s = await connectedAndInSync();
    edit(s, u => { u.note = 'second'; });
    const at = refuse(down);
    for (let i = 0; i < 100; i++) { await vi.advanceTimersByTimeAsync(20_000); if (i > 2) edit(s, u => { u.n = i; }); }
    const waits = at.map((x, i) => x - (at[i - 1] ?? 0));
    expect(waits).toEqual([30, 30, 60, 120, 300, 900]);
    // A click tries at once, and the waits start over.
    await s.mod.manualSync();
    expect(at).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(at).toHaveLength(8);
  });

  it('a big recording refused for want of room is not taken up again by itself', async () => {
    const s = await connectedAndInSync();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
      String(url).includes('uploadType=multipart') ? (sent.push(init), full()) : real(url, init));
    const sent: unknown[] = [];
    const send = (bytes: number, asked = false) => s.mod.uploadCompanionFileInto('folder', 'x', new Blob([new Uint8Array(bytes)]), asked);
    await expect(send(1000)).rejects.toThrow('drive_full');
    await expect(send(2000)).rejects.toThrow('drive_full');
    expect(sent).toHaveLength(1);
    await expect(send(10)).rejects.toThrow('drive_full');     // might have fitted
    expect(sent).toHaveLength(2);
    await expect(send(1000, true)).rejects.toThrow('drive_full');
    expect(sent).toHaveLength(3);
  });
});

describe('a click on the red cloud is answered (2026-12-06)', () => {
  it("after the boot's read of Drive failed, it reads again and turns green", async () => {
    const s = await connectedAndInSync();
    s.mod.markReconcileFailed();
    expect(s.mod.getDriveStatus()).toBe('error');
    await s.mod.manualSync();
    expect(s.mod.getDriveStatus()).toBe('connected');
  });

  it('a read that fails again stays red, said as a read, and the next click reads again', async () => {
    const s = await connectedAndInSync();
    s.mod.markReconcileFailed();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('fields=version') || String(url).includes('alt=media')) throw new TypeError('Failed to fetch');
      return real(url, init);
    });
    await s.mod.manualSync();
    expect(s.mod.getDriveStatus()).toBe('error');
    expect(s.mod.lastDriveSyncError()).toBeInstanceOf(TypeError);
    expect(s.mod.lastDriveFailureWasRead()).toBe(true);
    vi.stubGlobal('fetch', real);
    await s.mod.manualSync();
    expect(s.mod.getDriveStatus()).toBe('connected');
    expect(s.mod.lastDriveSyncError()).toBeNull();
  });

  // A download cut halfway is a failed read, never an empty Drive that local
  // could be pushed over (2026-12-06).
  it('a body cut while downloading throws, and nothing is pushed over Drive', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    drive.writeAs(state({ note: 'from the computer' }), 'computer', Date.now());
    edit(s, u => { u.note = 'made here'; });
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('alt=media')) {
        return { ...media(drive), text: () => Promise.reject(new TypeError('Failed to fetch')) };
      }
      return real(url, init);
    });
    await expect(s.mod.readDriveFile()).rejects.toThrow(/Failed to fetch/);
    const commits = drive.commits;
    await s.mod.manualSync();
    expect(drive.commits).toBe(commits);
    expect(driveNote()).toBe('from the computer');
    vi.stubGlobal('fetch', real);
  });

  it('a push that failed keeps its reason for the click, and counts as unpushed', async () => {
    const s = await connectedAndInSync();
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    drive.nextUpload = 'error-before-commit';
    await s.mod.manualSync();
    expect(s.mod.getDriveStatus()).toBe('error');
    expect(s.mod.lastDriveSyncError()).toBeInstanceOf(TypeError);
    expect(s.mod.hasUnpushedChanges()).toBe(true);
    await s.mod.manualSync();
    expect(s.mod.getDriveStatus()).toBe('connected');
    expect(s.mod.lastDriveSyncError()).toBeNull();
    expect(s.mod.hasUnpushedChanges()).toBe(false);
  });
});

// ── An upload that lands LATE, after a newer one (2026-12-17) ────────────────
// Seen on a test Drive: a page's upload landed 13.6 s after it was sent, after
// the reloaded page had pushed newer data. Drive then held an OLDER state of
// this device's data, and the next read applied it — the newer edits silently
// taken back (a conflict instead, with edits made since). Now recognised by
// the note of that upload, kept when the next upload overwrote it
// (driveService's ownLateWrite): local kept, and pushed again.

describe('an upload that lands after a newer one', () => {
  const localNote = (s: Session) => (s.local as unknown as { note?: string }).note;

  /** The page `s` sends `value`; Drive will commit it only on landLate(). The
   *  page is then gone (reloaded): its upload is never answered. */
  async function sendLate(s: Session, value: string): Promise<void> {
    advance(60_000);
    edit(s, u => { u.note = value; });
    drive.nextUpload = 'land-later';
    void s.mod.manualSync();
    await flushMicrotasks();
    expect(drive.landLate).not.toBeNull();
  }

  it('landing before the reloaded page pushes: recognised as before, nothing asked', async () => {
    const s1 = await connectedAndInSync();
    await sendLate(s1, 'second');
    advance(3_000);
    const s2 = await openTab(s1.local);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    drive.landLate!();
    await s2.mod.manualSync();
    expect(s2.duringFlush).toEqual([{ screen: 'none' }]);
    expect(driveNote()).toBe('second');
  });

  it('landing after the reloaded page pushed the same data: kept, and Drive put back', async () => {
    const s1 = await connectedAndInSync();
    await sendLate(s1, 'second');
    advance(3_000);
    const s2 = await openTab(s1.local);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    await s2.mod.manualSync();
    const pushed = drive.payload()!._lastModified;
    advance(2_000);
    drive.landLate!();
    expect(drive.payload()!._lastModified).toBeLessThan(pushed!);   // Drive went back

    advance(60_000);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    await s2.mod.manualSync();
    expect(drive.payload()!._lastModified).toBeGreaterThan(pushed!); // and forward again
    expect(driveNote()).toBe('second');
  });

  it('landing after the reloaded page pushed NEWER data: never taken back (was: applied silently)', async () => {
    const s1 = await connectedAndInSync();
    await sendLate(s1, 'second');
    advance(3_000);
    const s2 = await openTab(s1.local);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    advance(1_000);
    edit(s2, u => { u.note = 'third'; });
    await s2.mod.manualSync();
    advance(2_000);
    drive.landLate!();
    expect(driveNote()).toBe('second');

    advance(60_000);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    expect(localNote(s2)).toBe('third');
    await s2.mod.manualSync();
    expect(driveNote()).toBe('third');
    // Settled: the next read finds nothing to say.
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
  });

  it('seen only a day later — the app closed meanwhile: still recognised (the review of 2026-12-17)', async () => {
    const s1 = await connectedAndInSync();
    await sendLate(s1, 'second');
    advance(3_000);
    const s2 = await openTab(s1.local);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    edit(s2, u => { u.note = 'third'; });
    await s2.mod.manualSync();
    drive.landLate!();
    advance(25 * 60 * 60_000);
    const s3 = await openTab(s2.local);           // reopened the next day
    expect(await reconcile(s3)).toEqual({ screen: 'none' });
    await s3.mod.manualSync();
    expect(driveNote()).toBe('third');
  });

  it('a read finding Drive where we left it, 10 minutes on, lets the note go: that content later is a revert, taken', async () => {
    const s1 = await connectedAndInSync();
    await sendLate(s1, 'second');                 // never landed
    advance(3_000);
    const s2 = await openTab(s1.local);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    await s2.mod.manualSync();                    // the note kept
    advance(15 * 60_000);
    edit(s2, u => { u.note = 'third'; });
    await s2.mod.manualSync();                    // Drive found at our base: let go
    advance(60_000);
    drive.landLate!();                            // stands for the user restoring that revision
    expect(await reconcile(s2)).toEqual({ screen: 'apply' });
  });

  it('edited again before reading it: no question either (was: the conflict screen)', async () => {
    const s1 = await connectedAndInSync();
    await sendLate(s1, 'second');
    advance(3_000);
    const s2 = await openTab(s1.local);
    expect(await reconcile(s2)).toEqual({ screen: 'none' });
    edit(s2, u => { u.note = 'third'; });
    await s2.mod.manualSync();
    drive.landLate!();
    advance(60_000);
    edit(s2, u => { u.note = 'fourth'; });
    await s2.mod.manualSync();
    expect(s2.duringFlush).toEqual([{ screen: 'none' }]);
    expect(driveNote()).toBe('fourth');
  });

  it('a tab opened alongside, whose upload left after this page started, is still taken from Drive', async () => {
    // Its data may hold what this page never saw: applied, as before — never
    // pushed over.
    const s = await connectedAndInSync();
    advance(1_000);
    const here = await openTab(structuredClone(s.local));
    await sendLate(s, 'only in the other tab');   // sent after `here` started
    advance(1_000);
    edit(here, u => { u.extra = 1; });
    await here.mod.manualSync();                  // keeps the other's note
    drive.landLate!();
    advance(60_000);
    expect(await reconcile(here)).toEqual({ screen: 'apply' });
    expect(localNote(here)).toBe('only in the other tab');
  });

  it('a deliberate revert of the file to an earlier version of ours is still taken (the 2026-08-31 incident)', async () => {
    const s = await connectedAndInSync();
    const earlier = drive.body!;
    advance(60_000);
    edit(s, u => { u.note = 'second'; });
    await s.mod.manualSync();
    expect(driveNote()).toBe('second');
    advance(60_000);
    drive.write(earlier);                         // restored from Drive's history
    expect(await reconcile(s)).toEqual({ screen: 'apply' });
    expect(localNote(s)).toBe('first');
  });
});

describe('a page left on the notice « open in another window », then used', () => {
  it('knows for its own device\'s the upload the other window was cut in', async () => {
    const other = await connectedAndInSync();
    const page = await loadPage();
    advance(60_000);
    edit(other, u => { u.note = 'second'; });
    drive.nextUpload = 'commit-then-hang';
    void other.mod.manualSync();
    await flushMicrotasks();
    edit(other, u => { u.note = 'third'; });
    advance(1_000);
    const here = openIn(page, other.local);
    expect(await reconcile(here)).toEqual({ screen: 'none' });
    expect((here.local as unknown as { note: string }).note).toBe('third');
  });

  it('does not go back to an upload of the other window that lands late', async () => {
    const other = await connectedAndInSync();
    const page = await loadPage();
    advance(60_000);
    edit(other, u => { u.note = 'second'; });
    drive.nextUpload = 'land-later';
    void other.mod.manualSync();
    await flushMicrotasks();
    const land = drive.landLate!;
    await vi.advanceTimersByTimeAsync(120_000);   // no answer: given up
    edit(other, u => { u.note = 'third'; });
    await other.mod.manualSync();
    expect(driveNote()).toBe('third');
    advance(1_000);
    const here = openIn(page, other.local);
    expect(await reconcile(here)).toEqual({ screen: 'none' });
    land();
    await reconcile(here);
    expect((here.local as unknown as { note: string }).note).toBe('third');
  });
});
