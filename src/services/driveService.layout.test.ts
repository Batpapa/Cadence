import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AppState } from '../types';

// ── The identity layout, through the REAL driveService ───────────────────────
// driveLayout.test.ts proves the moves on their own, identityPolicy.test.ts the
// decisions. This file runs them where they actually run: after a push, a boot
// reconciliation, a first connection — driveService's own requests answered by
// one Drive that knows folders, parents, properties, versions and the
// `drive.file` scope. Faked: localStorage, fetch, the OAuth client, the clock,
// the device's user store. Not faked: everything in driveService and below.

const USER = '33333333-cccc-4ccc-8ccc-cccccccccccc';
const X    = '44444444-dddd-4ddd-8ddd-dddddddddddd';
const FOLDER = 'application/vnd.google-apps.folder';
const DATA = 'cadence-data.json';
const EXT = 'cadence-data-ext';
const ROOT = 'ROOT';

// The device's user store (db.ts): which users live on this device, and their
// names — mutable per test.
const local = vi.hoisted(() => ({ ids: [] as string[], names: {} as Record<string, string> }));
vi.mock('../db', () => ({
  getAllUserIds: async () => [...local.ids],
  loadUser: async (id: string) => (local.names[id] ? { id, name: local.names[id] } : undefined),
}));

type Drive = typeof import('./driveService');

class MemoryStorage {
  map = new Map<string, string>();
  get length(): number { return this.map.size; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
  clear(): void { this.map.clear(); }
}

// ── A Drive with folders ─────────────────────────────────────────────────────
// One parent per item (Drive refuses a second), `properties`, a `version` that
// moves on EVERY change — content or metadata: a move bumps it, as on the real
// Drive — and `drive.file`: what the app did not create is neither found nor
// readable, the root included. Only the requests driveService and
// driveLayout make are understood; anything else fails the test.

interface Item {
  id: string; name: string; mimeType: string; parents: string[];
  properties?: Record<string, string>; trashed: boolean; ours: boolean;
  content: string; version: number; createdTime: string;
}

class FakeDrive {
  items = new Map<string, Item>();
  next = 1;
  requests: string[] = [];
  uploads = 0;
  /** The global `name='cadence-data.json'` search (no parent clause) answers
   *  nothing this many more times — an index that has not caught up yet. */
  missGlobalDataSearch = 0;
  /** `prefix`: item ids distinct from another FakeDrive's, so that an id
   *  remembered from another account cannot pass for one of this account. */
  constructor(readonly prefix = 'i', readonly account = 'google-1') {}

  add(item: Partial<Item> & { name: string }): string {
    const id = item.id ?? `${this.prefix}${this.next++}`;
    const createdTime = new Date(Date.UTC(2026, 0, 1) + this.next * 1000).toISOString();
    this.items.set(id, {
      mimeType: 'application/json', parents: [ROOT], trashed: false, ours: true, content: '', version: 1, createdTime,
      ...item, id,
    });
    return id;
  }
  folder(name: string, parent = ROOT, properties?: Record<string, string>): string {
    return this.add({ name, mimeType: FOLDER, parents: [parent], properties });
  }
  /** cadence/{id}/ — the identity layout, as a device made it. */
  identity(id: string, root?: string): string {
    const r = root ?? this.folder('cadence', ROOT, { cadenceRole: 'root' });
    return this.folder(id, r, { cadenceRole: 'identity', cadenceUserId: id });
  }
  get(id: string): Item { return this.items.get(id)!; }
  parentOf(id: string): string | undefined { return this.items.get(id)?.parents[0]; }
  moves(): string[] { return this.requests.filter(r => r.startsWith('PATCH') && r.includes('addParents')); }
  writes(): string[] { return this.requests.filter(r => !r.startsWith('GET')); }

  private matches(i: Item, query: string): boolean {
    let rest = query;
    const props = [...rest.matchAll(/properties has \{ key='([^']*)' and value='([^']*)' \}/g)];
    rest = rest.replace(/properties has \{[^}]*\}/g, 'TRUE');
    if (!props.every(([, k, v]) => i.properties?.[k!] === v)) return false;
    return rest.split(' and ').every(clause => {
      clause = clause.trim();
      if (clause === 'TRUE') return true;
      if (clause === 'trashed=false') return !i.trashed;
      let m = /^'([^']*)' in parents$/.exec(clause);
      if (m) return i.parents.includes(m[1] === 'root' ? ROOT : m[1]!);
      m = /^name='([^']*)'$/.exec(clause);
      if (m) return i.name === m[1];
      m = /^mimeType='([^']*)'$/.exec(clause);
      if (m) return i.mimeType === m[1];
      throw new Error('fake drive: clause not understood: ' + clause);
    });
  }

  async handle(url: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? 'GET';
    this.requests.push(`${method} ${url}`);
    const u = new URL(url);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const fail = (status: number) => new Response(JSON.stringify({ error: { code: status } }), { status });
    if (u.pathname === '/drive/v3/about') return ok({ user: { permissionId: this.account, emailAddress: `${this.account}@example.com` } });
    if (u.pathname.startsWith('/upload/drive/v3/files/')) {
      const item = this.items.get(decodeURIComponent(u.pathname.slice('/upload/drive/v3/files/'.length)));
      if (method !== 'PATCH') throw new Error(`fake drive: ${method} ${url}`);
      if (!item || !item.ours || item.trashed) return fail(404);
      item.content = String(init.body);
      item.version++;
      this.uploads++;
      return ok({ version: String(item.version) });
    }
    if (!u.pathname.startsWith('/drive/v3/files')) throw new Error(`fake drive: ${method} ${url}`);
    const path = u.pathname.replace('/drive/v3/files', '');
    if (method === 'GET' && path === '') {
      const query = u.searchParams.get('q')!;
      if (query === `name='${DATA}' and trashed=false` && this.missGlobalDataSearch > 0) {
        this.missGlobalDataSearch--;
        return ok({ files: [] });
      }
      const files = [...this.items.values()].filter(i => i.ours && this.matches(i, query))
        .map(({ id, name, mimeType, parents, properties, createdTime }) => ({ id, name, mimeType, parents, properties, createdTime }));
      return ok({ files });
    }
    if (method === 'POST' && path === '') {
      const meta = JSON.parse(String(init.body)) as Partial<Item>;
      return ok({ id: this.add({ ...meta, name: meta.name!, parents: meta.parents ?? [ROOT] }) });
    }
    const id = decodeURIComponent(path.slice(1));
    const item = this.items.get(id);
    if (!item || !item.ours) return fail(404);
    if (method === 'GET' && u.searchParams.get('alt') === 'media') {
      return new Response(item.content, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET') {
      return ok({ id, name: item.name, mimeType: item.mimeType, parents: item.parents, properties: item.properties,
        trashed: item.trashed, version: String(item.version) });
    }
    if (method === 'PATCH') {
      const body = JSON.parse(String(init.body ?? '{}')) as { trashed?: boolean };
      if (body.trashed) { item.trashed = true; item.version++; return ok({ id }); }
      const add = u.searchParams.get('addParents');
      const remove = (u.searchParams.get('removeParents') ?? '').split(',').filter(Boolean);
      const parents = item.parents.filter(p => !remove.includes(p));
      if (add && !parents.includes(add)) parents.push(add);
      if (parents.length > 1) return fail(403);
      item.parents = parents;
      item.version++;
      return ok({ id });
    }
    throw new Error(`fake drive: ${method} ${url}`);
  }
}

function installOAuth(): void {
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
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
  });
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
  local: AppState;
  /** What every reconciliation decided — a 'conflict' is the modal on screen. */
  verdicts: string[];
  renames: string[];
}

const state = (over: Record<string, unknown> = {}): AppState =>
  ({ id: USER, cards: {}, decks: {}, folders: {}, profiles: {}, ...over }) as unknown as AppState;

let storage: MemoryStorage;
let drive: FakeDrive;

async function openTab(localState: AppState, userId = USER): Promise<Session> {
  vi.resetModules();
  const mod = await import('./driveService');
  mod.initDriveForUser(userId);
  const s: Session = { mod, local: localState, verdicts: [], renames: [] };
  mod.setReconcileHook(async () => {
    const file = await s.mod.readDriveFile(true);
    const result = s.mod.reconcileDriveData(file);
    s.verdicts.push(result.action);
    if (result.action === 'none') { s.mod.resumePendingSync(s.local); return true; }
    if (result.action === 'apply') { s.local = { ...result.state, id: userId }; s.mod.markSyncedAfterApply(result.driveTs, result.version); }
    return false;
  });
  mod.setRenameHook(id => { s.renames.push(id); });
  return s;
}

function edit(s: Session, fn: (u: Record<string, unknown>) => void): void {
  const next = structuredClone(s.local);
  fn(next as unknown as Record<string, unknown>);
  s.local = next;
  s.mod.syncToCloud(next);
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** This user bound to `fileId`, as a device connected before 2026-12 is. */
function boundTo(fileId: string, userId = USER): void {
  storage.setItem('cadence_drive_file_id_' + userId, fileId);
  storage.setItem('cadence_drive_connected_' + userId, '1');
  storage.setItem('cadence_drive_owner_' + userId, 'google-1');
}

/** An edit, pushed — and the layout check that follows the push, awaited. */
async function pushNote(s: Session, note: string): Promise<void> {
  advance(60_000);
  edit(s, u => { u.note = note; });
  await s.mod.manualSync();
  await s.mod.checkDriveLayout(false);
}

const noteOn = (fileId: string): unknown => {
  const c = drive.get(fileId).content;
  return c ? (JSON.parse(c) as { note?: unknown }).note : undefined;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T10:00:00Z'));
  storage = new MemoryStorage();
  drive = new FakeDrive();
  local.ids = [USER];
  local.names = {};
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('crypto', { randomUUID: () => 'device-here' });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => drive.handle(String(url), init));
  installOAuth();
  storage.setItem('cadence_access_token', 'tok');
  storage.setItem('cadence_token_expires_at', String(Date.now() + 3600_000));
  storage.setItem('cadence_token_owner', 'google-1');
  storage.setItem('cadence_device_id', 'device-here');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── 1. The migration, after a push ───────────────────────────────────────────

describe('a connected user whose data file is still at the root', () => {
  it('the push moves it into cadence/{id}/, same id; the next pushes go on, nothing is asked', async () => {
    const file = drive.add({ name: DATA });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');

    expect(noteOn(file)).toBe('first');
    const folder = drive.parentOf(file)!;
    expect(drive.get(folder)).toMatchObject({ name: USER, mimeType: FOLDER, properties: { cadenceRole: 'identity', cadenceUserId: USER } });
    const root = drive.parentOf(folder)!;
    expect(drive.get(root)).toMatchObject({ name: 'cadence', properties: { cadenceRole: 'root' } });
    expect(drive.parentOf(root)).toBe(ROOT);
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBe(file);
    expect(s.renames).toEqual([]);
    expect(s.mod.driveLayoutNotice.value).toBeNull();
    expect(drive.moves()).toHaveLength(1);

    // The move bumped the file's version: the next push's precondition meets
    // it as a phantom bump — silent, never the conflict modal.
    await pushNote(s, 'second');
    await pushNote(s, 'third');
    expect(noteOn(file)).toBe('third');
    expect(s.verdicts).not.toContain('conflict');
    expect(s.verdicts).not.toContain('apply');
    expect(drive.moves()).toHaveLength(1);
    expect(drive.parentOf(file)).toBe(folder);
    expect(s.mod.getDriveStatus()).toBe('connected');
  });

  it('a fresh boot after the migration: the reconciliation is silent and the layout already right', async () => {
    const file = drive.add({ name: DATA });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');
    const folder = drive.parentOf(file)!;

    const reboot = await openTab(s.local);
    const read = await reboot.mod.readDriveFile(true);
    expect(reboot.mod.reconcileDriveData(read).action).toBe('none');
    const before = drive.writes().length;
    await reboot.mod.checkDriveLayout(false);
    expect(drive.writes().length).toBe(before);
    expect(drive.parentOf(file)).toBe(folder);
    await pushNote(reboot, 'after reboot');
    expect(noteOn(file)).toBe('after reboot');
    expect(reboot.verdicts).not.toContain('conflict');
  });
});

// ── 2. Already in another identity's folder ──────────────────────────────────

describe('the data file already in another identity\'s folder', () => {
  it('the rename hook is called with that identity, once; nothing moves', async () => {
    const xFolder = drive.identity(X);
    const file = drive.add({ name: DATA, parents: [xFolder] });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');
    expect(s.renames).toEqual([X]);
    await pushNote(s, 'second');
    await pushNote(s, 'third');
    expect(s.renames).toEqual([X]);
    expect(drive.moves()).toEqual([]);
    expect(drive.parentOf(file)).toBe(xFolder);
    expect(noteOn(file)).toBe('third');
    expect(s.mod.driveLayoutNotice.value).toBeNull();
    // Nothing made either: no folder of this user's id.
    expect([...drive.items.values()].some(i => i.properties?.cadenceUserId === USER)).toBe(false);
  });
});

// ── 3. Another local user's identity ─────────────────────────────────────────

describe('the data file in the identity of ANOTHER local user', () => {
  it('notice « duplicate »; no rename, nothing moved; it keeps syncing by id', async () => {
    local.ids = [USER, X];
    const xFolder = drive.identity(X);
    const file = drive.add({ name: DATA, parents: [xFolder] });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');
    expect(s.mod.driveLayoutNotice.value).toBe('duplicate');
    expect(s.renames).toEqual([]);
    expect(drive.moves()).toEqual([]);
    expect(noteOn(file)).toBe('first');
  });
});

// ── 4. Blocked ───────────────────────────────────────────────────────────────

describe('a migration that has to wait for a person', () => {
  it('a second data file at the root: notice « blocked », both files untouched', async () => {
    const file = drive.add({ name: DATA });
    const other = drive.add({ name: DATA, content: '{"name":"other"}' });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');
    expect(s.mod.driveLayoutNotice.value).toBe('blocked');
    expect(drive.parentOf(file)).toBe(ROOT);
    expect(drive.parentOf(other)).toBe(ROOT);
    expect(drive.get(other)).toMatchObject({ content: '{"name":"other"}', version: 1, trashed: false });
    expect(drive.moves()).toEqual([]);
    expect([...drive.items.values()].filter(i => i.mimeType === FOLDER)).toEqual([]);
    // The sync itself goes on.
    await pushNote(s, 'second');
    expect(noteOn(file)).toBe('second');
    expect(s.mod.driveLayoutNotice.value).toBe('blocked');
  });

  it('another identity holding data on the account: « blocked » too', async () => {
    const yFolder = drive.identity(X);
    drive.add({ name: DATA, parents: [yFolder] });
    const file = drive.add({ name: DATA });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');
    expect(s.mod.driveLayoutNotice.value).toBe('blocked');
    expect(drive.parentOf(file)).toBe(ROOT);
  });
});

// ── 5–6. First connection ────────────────────────────────────────────────────

describe('a first connection', () => {
  it('on an empty account: cadence/{USER}/cadence-data.json made, answer « none », identity USER', async () => {
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(result).toEqual({ action: 'none' });
    expect(s.mod.connectedIdentity()).toBe(USER);
    const fileId = storage.getItem('cadence_drive_file_id_' + USER)!;
    const file = drive.get(fileId);
    expect(file.name).toBe(DATA);
    expect(drive.get(file.parents[0]!)).toMatchObject({ name: USER, properties: { cadenceRole: 'identity', cadenceUserId: USER } });
    expect(drive.get(drive.parentOf(file.parents[0]!)!)).toMatchObject({ name: 'cadence', properties: { cadenceRole: 'root' } });
    // The connect flow pushes local next: it goes into that file, nothing asked.
    await pushNote(s, 'first');
    expect(noteOn(fileId)).toBe('first');
    expect(s.verdicts).not.toContain('conflict');
    expect(s.renames).toEqual([]);
    expect([...drive.items.values()].filter(i => i.name === DATA)).toHaveLength(1);
  });

  it('on an account holding identity X, unknown here: bound to X\'s file, identity X', async () => {
    const xFolder = drive.identity(X);
    const file = drive.add({ name: DATA, parents: [xFolder],
      content: JSON.stringify({ name: 'Anne', cards: { a: { id: 'a' } }, decks: {}, folders: {}, profiles: {}, _lastModified: 1, _deviceId: 'other' }) });
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(result.action).toBe('apply');
    expect(s.mod.connectedIdentity()).toBe(X);
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBe(file);
    // Its layout check then asks this device to take X.
    await s.mod.checkDriveLayout(false, true);
    expect(s.renames).toEqual([X]);
    expect(drive.moves()).toEqual([]);
  });

  it('on an account holding the file at the root (old layout): bound, identity null, migrated after', async () => {
    const file = drive.add({ name: DATA, content: '' });
    const s = await openTab(state());
    expect((await s.mod.connectDrive()).action).toBe('none');
    expect(s.mod.connectedIdentity()).toBeNull();
    await pushNote(s, 'first');
    expect(drive.get(drive.parentOf(file)!).properties).toEqual({ cadenceRole: 'identity', cadenceUserId: USER });
  });

  it('on an identity that is another local user: « identity_on_device », nothing bound', async () => {
    local.ids = [USER, X];
    local.names[X] = 'Bob';
    const xFolder = drive.identity(X);
    drive.add({ name: DATA, parents: [xFolder], content: '{"name":"Bob"}' });
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(result).toEqual({ action: 'identity_on_device', userId: X, name: 'Bob' });
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBeNull();
    expect(storage.getItem('cadence_drive_connected_' + USER)).toBeNull();
    expect(s.mod.isDriveConnected()).toBe(false);
    expect(s.mod.getDriveStatus()).toBe('disconnected');
    expect(drive.writes()).toEqual([]);
  });
});

// ── 7. The companion folder ──────────────────────────────────────────────────

describe('the companion folder after the migration', () => {
  const insideIdentity = (folderId: string) => {
    const ext = drive.parentOf(folderId)!;
    expect(drive.get(ext).name).toBe(EXT);
    const identity = drive.parentOf(ext)!;
    expect(drive.get(identity).properties).toEqual({ cadenceRole: 'identity', cadenceUserId: USER });
    return { ext, identity };
  };

  it('one at the root from before: moved beside the data file, ids kept, the path resolves inside', async () => {
    const file = drive.add({ name: DATA });
    const oldExt = drive.folder(EXT);
    const attachments = drive.folder('attachments', oldExt);
    const pdf = drive.add({ name: 'tune.pdf', mimeType: 'application/pdf', parents: [attachments] });
    boundTo(file);
    storage.setItem('cadence_drive_folder_id_' + USER, oldExt);
    const s = await openTab(state());
    await pushNote(s, 'first');
    const id = await s.mod.companionPathId(['attachments']);
    expect(id).toBe(attachments);
    const { ext, identity } = insideIdentity(id);
    expect(ext).toBe(oldExt);
    expect(identity).toBe(drive.parentOf(file));
    expect(drive.parentOf(pdf)).toBe(attachments);
  });

  it('none yet: made inside cadence/{USER}/cadence-data-ext', async () => {
    const file = drive.add({ name: DATA });
    boundTo(file);
    const s = await openTab(state());
    await pushNote(s, 'first');
    const id = await s.mod.companionPathId(['attachments']);
    const { identity } = insideIdentity(id);
    expect(identity).toBe(drive.parentOf(file));
  });

  it('asked for before any push (layout not known yet): the layout is settled first, then inside', async () => {
    const file = drive.add({ name: DATA });
    boundTo(file);
    const s = await openTab(state());
    const id = await s.mod.companionPathId(['attachments']);
    const { identity } = insideIdentity(id);
    expect(identity).toBe(drive.parentOf(file));
    expect([...drive.items.values()].filter(i => i.name === EXT)).toHaveLength(1);
  });
});

// ── 8. Too old for the Drive ─────────────────────────────────────────────────

describe('blockDriveForUpdate', () => {
  it('the next flush fails with drive_update_required, nothing written', async () => {
    const file = drive.add({ name: DATA });
    boundTo(file);
    const s = await openTab(state());
    s.mod.blockDriveForUpdate();
    const before = drive.requests.length;
    advance(60_000);
    edit(s, u => { u.note = 'blocked'; });
    await s.mod.manualSync();
    expect(drive.requests.length).toBe(before);
    expect((s.mod.lastDriveSyncError() as Error).message).toBe('drive_update_required');
    expect(s.mod.getDriveStatus()).toBe('error');
    expect(drive.get(file).content).toBe('');
    expect(drive.parentOf(file)).toBe(ROOT);
  });
});

// ── 9. The welcome screen's restore on an empty account (deferCreate) ────────

describe('connectDrive with deferCreate', () => {
  it('on an empty account: « empty_account », nothing made, nothing bound; createDriveIdentity then makes and binds', async () => {
    const s = await openTab(state());
    const result = await s.mod.connectDrive(undefined, { deferCreate: true });
    expect(result).toEqual({ action: 'empty_account' });
    expect(drive.items.size).toBe(0);
    expect(drive.writes()).toEqual([]);
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBeNull();
    expect(storage.getItem('cadence_drive_connected_' + USER)).toBeNull();
    expect(s.mod.isDriveConnected()).toBe(false);
    expect(s.mod.getDriveStatus()).toBe('disconnected');
    expect(s.mod.connectedIdentity()).toBeNull();

    // The name is confirmed.
    await s.mod.createDriveIdentity();
    expect(s.mod.connectedIdentity()).toBe(USER);
    expect(s.mod.isDriveConnected()).toBe(true);
    expect(s.mod.getDriveStatus()).toBe('connected');
    const fileId = storage.getItem('cadence_drive_file_id_' + USER)!;
    const file = drive.get(fileId);
    expect(file.name).toBe(DATA);
    expect(drive.get(file.parents[0]!)).toMatchObject({ name: USER, properties: { cadenceRole: 'identity', cadenceUserId: USER } });
    expect(drive.get(drive.parentOf(file.parents[0]!)!)).toMatchObject({ name: 'cadence', properties: { cadenceRole: 'root' } });
    await pushNote(s, 'first');
    expect(noteOn(fileId)).toBe('first');
    expect(s.verdicts).not.toContain('conflict');
    expect(s.renames).toEqual([]);
    expect([...drive.items.values()].filter(i => i.name === DATA)).toHaveLength(1);
    expect([...drive.items.values()].filter(i => i.mimeType === FOLDER)).toHaveLength(2);
  });
});

// ── 10. This user's own identity, missed by the global search ────────────────

describe('this user\'s own data file, not seen by the name search', () => {
  const remote = { name: 'Anne', cards: { a: { id: 'a' } }, decks: {}, folders: {}, profiles: {}, _lastModified: 5, _deviceId: 'other' };

  it('blank local: connectDrive READS it (« apply »), nothing written over it', async () => {
    const folder = drive.identity(USER);
    const file = drive.add({ name: DATA, parents: [folder], content: JSON.stringify(remote) });
    drive.missGlobalDataSearch = 1;
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(drive.missGlobalDataSearch).toBe(0); // the miss did happen
    expect(result.action).toBe('apply');
    expect((result as { state: { cards: Record<string, unknown> } }).state.cards).toHaveProperty('a');
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBe(file);
    expect(drive.get(file)).toMatchObject({ content: JSON.stringify(remote), version: 1, trashed: false });
    expect(drive.uploads).toBe(0);
    expect([...drive.items.values()].filter(i => i.name === DATA)).toHaveLength(1);
  });

  it('local with edits: « conflict » — the person decides, the file untouched until then', async () => {
    const folder = drive.identity(USER);
    const file = drive.add({ name: DATA, parents: [folder], content: JSON.stringify(remote) });
    drive.missGlobalDataSearch = 1;
    storage.setItem('cadence_edit_seq_' + USER, '3');
    storage.setItem('cadence_synced_seq_' + USER, '0');
    const s = await openTab(state({ note: 'local' }));
    const result = await s.mod.connectDrive();
    expect(drive.missGlobalDataSearch).toBe(0);
    expect(result.action).toBe('conflict');
    expect(drive.get(file)).toMatchObject({ content: JSON.stringify(remote), version: 1 });
    expect(drive.uploads).toBe(0);
  });
});

// ── 11. Another local user, disconnected from this same account ──────────────

describe('another local user who was on this account and disconnected', () => {
  const OTHER = '55555555-eeee-4eee-8eee-eeeeeeeeeeee';

  it('same account id: « identity_on_device » with OTHER, nothing bound, nothing written', async () => {
    local.ids = [USER, OTHER];
    local.names[OTHER] = 'Olive';
    storage.setItem('cadence_drive_owner_' + OTHER, drive.account);
    const xFolder = drive.identity(X);
    drive.add({ name: DATA, parents: [xFolder], content: '{"name":"Olive"}' });
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(result).toEqual({ action: 'identity_on_device', userId: OTHER, name: 'Olive' });
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBeNull();
    expect(storage.getItem('cadence_drive_connected_' + USER)).toBeNull();
    expect(s.mod.isDriveConnected()).toBe(false);
    expect(drive.writes()).toEqual([]);
  });

  it('same account, but the account\'s one identity is THIS user\'s: bound normally', async () => {
    local.ids = [USER, OTHER];
    storage.setItem('cadence_drive_owner_' + OTHER, drive.account);
    const folder = drive.identity(USER);
    const file = drive.add({ name: DATA, parents: [folder], content: '' });
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(result.action).toBe('none');
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBe(file);
  });

  it('OTHER was on a DIFFERENT account: bound to X as usual', async () => {
    local.ids = [USER, OTHER];
    storage.setItem('cadence_drive_owner_' + OTHER, 'google-9');
    const xFolder = drive.identity(X);
    const file = drive.add({ name: DATA, parents: [xFolder],
      content: JSON.stringify({ name: 'Anne', cards: {}, decks: {}, folders: {}, profiles: {}, _lastModified: 1, _deviceId: 'other' }) });
    const s = await openTab(state());
    const result = await s.mod.connectDrive();
    expect(result.action).toBe('apply');
    expect(s.mod.connectedIdentity()).toBe(X);
    expect(storage.getItem('cadence_drive_file_id_' + USER)).toBe(file);
  });
});

// ── 12. Disconnect, then another account, same page ──────────────────────────

describe('disconnect, then connect to another account in the same page', () => {
  it('the companion path resolves inside the NEW account\'s identity folder', async () => {
    const s = await openTab(state());
    expect((await s.mod.connectDrive()).action).toBe('none');
    const firstAttachments = await s.mod.companionPathId(['attachments']);
    expect(drive.get(drive.parentOf(drive.parentOf(firstAttachments)!)!).properties).toEqual({ cadenceRole: 'identity', cadenceUserId: USER });
    await pushNote(s, 'on account one');
    const first = drive;

    s.mod.disconnectDrive();
    expect(s.mod.isDriveConnected()).toBe(false);

    // Another Google account: its own Drive, its own ids.
    drive = new FakeDrive('j', 'google-2');
    // The owner of the first connection stays: the app asks, the person
    // switches anyway (settingsModal: clearDriveOwner, then connect again).
    let result = await s.mod.connectDrive();
    if (result.action === 'wrong_account') { s.mod.clearDriveOwner(); result = await s.mod.connectDrive(); }
    expect(result.action).toBe('none');
    expect(storage.getItem('cadence_drive_owner_' + USER)).toBe('google-2');
    const fileId = storage.getItem('cadence_drive_file_id_' + USER)!;
    expect(fileId.startsWith('j')).toBe(true);
    const firstRequests = first.requests.length;

    const attachments = await s.mod.companionPathId(['attachments']);
    expect(attachments.startsWith('j')).toBe(true);
    expect(drive.items.has(attachments)).toBe(true);
    const ext = drive.parentOf(attachments)!;
    expect(drive.get(ext).name).toBe(EXT);
    expect(drive.parentOf(ext)).toBe(drive.parentOf(fileId));
    expect(drive.get(drive.parentOf(ext)!).properties).toEqual({ cadenceRole: 'identity', cadenceUserId: USER });
    expect(storage.getItem('cadence_drive_folder_id_' + USER)).toBe(ext);
    expect(s.mod.driveLayoutNotice.value).toBeNull();
    await pushNote(s, 'on account two');
    expect(noteOn(fileId)).toBe('on account two');
    expect(first.requests.length).toBe(firstRequests);
  });

  it('same, with the path resolved AFTER the first account\'s layout check (cached for the page)', async () => {
    const s = await openTab(state());
    expect((await s.mod.connectDrive()).action).toBe('none');
    await pushNote(s, 'on account one');
    const firstAttachments = await s.mod.companionPathId(['attachments']);
    expect(firstAttachments.startsWith('i')).toBe(true);

    s.mod.disconnectDrive();
    drive = new FakeDrive('j', 'google-2');
    let result = await s.mod.connectDrive();
    if (result.action === 'wrong_account') { s.mod.clearDriveOwner(); result = await s.mod.connectDrive(); }
    expect(result.action).toBe('none');
    const fileId = storage.getItem('cadence_drive_file_id_' + USER)!;

    const attachments = await s.mod.companionPathId(['attachments']);
    expect(attachments).not.toBe(firstAttachments);
    expect(drive.items.has(attachments)).toBe(true);
    const ext = drive.parentOf(attachments)!;
    expect(drive.get(ext).name).toBe(EXT);
    expect(drive.parentOf(ext)).toBe(drive.parentOf(fileId));
  });
});
