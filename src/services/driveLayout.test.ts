import { describe, it, expect } from 'vitest';
import {
  classifyLocation, readAccount, migrateFile, createIdentity, convergeCompanionFolder,
  companionFolderIn, readUserName, DATA_FILE_NAME, EXT_FOLDER_NAME, type DriveIo,
} from './driveLayout';
import { mayMigrate } from './identityPolicy';

// ── A Drive, as far as Cadence can see it ────────────────────────────────────
// Folders, one parent per item (Drive refuses a second: "Increasing the number
// of parents is not allowed"), `properties`, and the `drive.file` scope: an
// item the app did not create cannot be read nor found — the root itself
// included. Only the requests driveLayout.ts makes are understood; anything
// else fails the test.

const FOLDER = 'application/vnd.google-apps.folder';
const ROOT = 'ROOT';
const A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface Item {
  id: string; name: string; mimeType: string; parents: string[];
  properties?: Record<string, string>; trashed: boolean; ours: boolean; content?: string; createdTime?: string;
}

class FakeDrive {
  items = new Map<string, Item>();
  next = 1;
  requests: string[] = [];

  add(item: Partial<Item> & { name: string }): string {
    const id = item.id ?? `i${this.next++}`;
    const createdTime = new Date(Date.UTC(2026, 0, 1) + this.next * 1000).toISOString();
    this.items.set(id, { mimeType: 'application/json', parents: [ROOT], trashed: false, ours: true, createdTime, ...item, id });
    return id;
  }
  folder(name: string, parent = ROOT, properties?: Record<string, string>, ours = true): string {
    return this.add({ name, mimeType: FOLDER, parents: [parent], properties, ours });
  }
  parentOf(id: string): string | undefined { return this.items.get(id)?.parents[0]; }
  childrenOf(id: string): Item[] { return [...this.items.values()].filter(i => !i.trashed && i.parents.includes(id)); }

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

  io(): DriveIo {
    return { request: (url, init) => this.handle(url, init) };
  }

  async handle(url: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? 'GET';
    this.requests.push(`${method} ${url}`);
    const u = new URL(url);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const fail = (status: number) => new Response(JSON.stringify({ error: { code: status } }), { status });
    const path = u.pathname.replace('/drive/v3/files', '');
    if (method === 'GET' && path === '') {
      const query = u.searchParams.get('q')!;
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
    if (method === 'GET' && u.searchParams.get('alt') === 'media') return new Response(item.content ?? '', { status: 200 });
    if (method === 'GET') return ok({ id, name: item.name, mimeType: item.mimeType, parents: item.parents, properties: item.properties, trashed: item.trashed });
    if (method === 'PATCH') {
      const body = JSON.parse(String(init.body ?? '{}')) as { trashed?: boolean };
      if (body.trashed) { item.trashed = true; return ok({ id }); }
      const add = u.searchParams.get('addParents');
      const remove = (u.searchParams.get('removeParents') ?? '').split(',').filter(Boolean);
      const parents = item.parents.filter(p => !remove.includes(p));
      if (add && !parents.includes(add)) parents.push(add);
      if (parents.length > 1) return fail(403);
      item.parents = parents;
      return ok({ id });
    }
    throw new Error(`fake drive: ${method} ${url}`);
  }
}

/** The Drive as it is before any migration: a data file and its companion
 *  folder at the root, with an attachment in it. */
function legacyDrive() {
  const d = new FakeDrive();
  const file = d.add({ name: DATA_FILE_NAME, content: JSON.stringify({ name: 'Anne' }) });
  const ext = d.folder(EXT_FOLDER_NAME);
  const attachments = d.folder('attachments', ext);
  const pdf = d.add({ name: 'tune.pdf', mimeType: 'application/pdf', parents: [attachments] });
  return { d, file, ext, attachments, pdf };
}

describe('classifyLocation', () => {
  it('a file at the root', async () => {
    const { d, file } = legacyDrive();
    expect(await classifyLocation(d.io(), file, [ROOT])).toEqual({ kind: 'root' });
  });

  it('a file in an identity folder: its identity, read from the metadata', async () => {
    const d = new FakeDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const folder = d.folder('renamed by hand', root, { cadenceRole: 'identity', cadenceUserId: A });
    const file = d.add({ name: DATA_FILE_NAME, parents: [folder] });
    expect(await classifyLocation(d.io(), file, [folder])).toEqual({ kind: 'identity', id: A, folderId: folder });
  });

  it('a file moved into a folder of the person\'s own: elsewhere', async () => {
    const d = new FakeDrive();
    const mine = d.folder('Backups', ROOT, undefined, false);
    const file = d.add({ name: DATA_FILE_NAME, parents: [mine] });
    expect(await classifyLocation(d.io(), file, [mine])).toEqual({ kind: 'elsewhere' });
  });

  it('a folder named like an id but without our metadata is no identity', async () => {
    const d = new FakeDrive();
    const folder = d.folder(A);
    const file = d.add({ name: DATA_FILE_NAME, parents: [folder] });
    expect(await classifyLocation(d.io(), file, [folder])).toEqual({ kind: 'elsewhere' });
  });

  it('metadata whose id is malformed is no identity', async () => {
    const d = new FakeDrive();
    const folder = d.folder('x', ROOT, { cadenceRole: 'identity', cadenceUserId: "bad' id" });
    const file = d.add({ name: DATA_FILE_NAME, parents: [folder] });
    expect(await classifyLocation(d.io(), file, [folder])).toEqual({ kind: 'elsewhere' });
  });

  it('a Drive that fails is an error, never a location', async () => {
    const { d, file } = legacyDrive();
    const io: DriveIo = { request: async (url, init) => url.includes('?q=') ? new Response('', { status: 503 }) : d.handle(url, init) };
    await expect(classifyLocation(io, file, [ROOT])).rejects.toThrow();
  });
});

describe('migrateFile — taking the data file into cadence/{id}/', () => {
  it('moves it, its id unchanged, under a folder carrying the identity', async () => {
    const { d, file } = legacyDrive();
    const out = await migrateFile(d.io(), file, [ROOT], A, mayMigrate);
    expect(out.outcome).toBe('done');
    const folder = d.parentOf(file)!;
    expect(d.items.get(folder)).toMatchObject({ name: A, properties: { cadenceRole: 'identity', cadenceUserId: A } });
    const root = d.parentOf(folder)!;
    expect(d.items.get(root)).toMatchObject({ name: 'cadence', properties: { cadenceRole: 'root' } });
    expect(d.parentOf(root)).toBe(ROOT);
    expect(await classifyLocation(d.io(), file, [folder])).toEqual({ kind: 'identity', id: A, folderId: folder });
  });

  it('run again after an interruption, finds what exists rather than making it twice', async () => {
    const { d, file } = legacyDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const folder = d.folder(A, root, { cadenceRole: 'identity', cadenceUserId: A });
    const out = await migrateFile(d.io(), file, [ROOT], A, mayMigrate);
    expect(out).toEqual({ outcome: 'done', folderId: folder });
    expect([...d.items.values()].filter(i => i.mimeType === FOLDER && !i.trashed)).toHaveLength(4); // ext, attachments, root, identity
  });

  it('blocked beside another identity that holds data: nothing touched', async () => {
    const { d, file } = legacyDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const other = d.folder(B, root, { cadenceRole: 'identity', cadenceUserId: B });
    d.add({ name: DATA_FILE_NAME, parents: [other] });
    const before = d.requests.length;
    expect(await migrateFile(d.io(), file, [ROOT], A, mayMigrate)).toEqual({ outcome: 'blocked' });
    expect(d.parentOf(file)).toBe(ROOT);
    expect(d.requests.slice(before).every(r => r.startsWith('GET'))).toBe(true);
  });

  it('blocked beside a second data file at the root (the old duplicate bug)', async () => {
    const { d, file } = legacyDrive();
    d.add({ name: DATA_FILE_NAME });
    expect(await migrateFile(d.io(), file, [ROOT], A, mayMigrate)).toEqual({ outcome: 'blocked' });
    expect(d.parentOf(file)).toBe(ROOT);
  });

  it('an empty identity folder (a lost race left it) does not block', async () => {
    const { d, file } = legacyDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    d.folder(B, root, { cadenceRole: 'identity', cadenceUserId: B });
    expect((await migrateFile(d.io(), file, [ROOT], A, mayMigrate)).outcome).toBe('done');
  });

  it('two devices at once: the second one\'s move fails, it says so and takes its folder back', async () => {
    const { d, file } = legacyDrive();
    // Device B has checked the account and is about to create its folders
    // when device A migrates the file under its own id.
    let interleaved = false;
    const ioB: DriveIo = {
      request: async (url, init) => {
        if (!interleaved && init?.method === 'POST') {
          interleaved = true;
          expect((await migrateFile(d.io(), file, [ROOT], A, mayMigrate)).outcome).toBe('done');
        }
        return d.handle(url, init);
      },
    };
    expect(await migrateFile(ioB, file, [ROOT], B, mayMigrate)).toEqual({ outcome: 'lost' });
    const folder = d.parentOf(file)!;
    expect(d.items.get(folder)!.properties!.cadenceUserId).toBe(A);
    // B's identity folder went to the bin; the shared root folder did not.
    const bFolder = [...d.items.values()].find(i => i.properties?.cadenceUserId === B)!;
    expect(bFolder.trashed).toBe(true);
    expect(d.items.get(d.parentOf(folder)!)!.trashed).toBe(false);
  });
});

async function created(d: FakeDrive, id: string) {
  const out = await createIdentity(d.io(), id);
  if (out === 'lost') throw new Error('unexpected lost');
  return out;
}

describe('createIdentity — a first connection on an empty account', () => {
  it('makes cadence/{id}/ and an empty data file in it', async () => {
    const d = new FakeDrive();
    const { fileId, folderId } = await created(d, A);
    expect(d.items.get(fileId)).toMatchObject({ name: DATA_FILE_NAME, parents: [folderId] });
    expect(await classifyLocation(d.io(), fileId, [folderId])).toEqual({ kind: 'identity', id: A, folderId });
  });

  it('reuses the root folder already there', async () => {
    const d = new FakeDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const { folderId } = await created(d, A);
    expect(d.parentOf(folderId)).toBe(root);
  });
});

describe('readAccount', () => {
  it('identities with their data file, and the files left at the root', async () => {
    const d = new FakeDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const fa = d.folder(A, root, { cadenceRole: 'identity', cadenceUserId: A });
    const fileA = d.add({ name: DATA_FILE_NAME, parents: [fa] });
    d.folder(B, root, { cadenceRole: 'identity', cadenceUserId: B });
    const loose = d.add({ name: DATA_FILE_NAME });
    const account = await readAccount(d.io());
    expect(account.identities).toEqual(expect.arrayContaining([{ id: A, fileId: fileA }, { id: B, fileId: null }]));
    expect(account.rootFiles).toEqual([loose]);
    expect(account.allDataFiles.sort()).toEqual([fileA, loose].sort());
  });
});

describe('convergeCompanionFolder', () => {
  async function migrated() {
    const legacy = legacyDrive();
    const out = await migrateFile(legacy.d.io(), legacy.file, [ROOT], A, mayMigrate);
    if (out.outcome !== 'done') throw new Error('setup');
    return { ...legacy, folder: out.folderId };
  }

  it('brings the companion folder from the root beside the data file, ids unchanged', async () => {
    const { d, ext, pdf, folder } = await migrated();
    expect(await convergeCompanionFolder(d.io(), folder, ext)).toBe(ext);
    expect(d.parentOf(ext)).toBe(folder);
    expect(d.items.get(pdf)!.trashed).toBe(false);
  });

  it('merges the extra ones left at the root, subfolders by name, and leaves them in place', async () => {
    const { d, ext, attachments, pdf, folder } = await migrated();
    const ext2 = d.folder(EXT_FOLDER_NAME);
    const att2 = d.folder('attachments', ext2);
    const png = d.add({ name: 'score.png', parents: [att2] });
    const rec = d.add({ name: 'cadence-session-1.webm', parents: [ext2] });
    expect(await convergeCompanionFolder(d.io(), folder, ext)).toBe(ext);
    expect(d.parentOf(png)).toBe(attachments);
    expect(d.parentOf(rec)).toBe(ext);
    expect(d.parentOf(pdf)).toBe(attachments);
    expect(d.items.get(ext2)!.trashed).toBe(false);
    expect(d.childrenOf(ext2).filter(c => c.mimeType !== FOLDER)).toHaveLength(0);
  });

  it('never touches the companion folder of another identity', async () => {
    const { d, ext, folder } = await migrated();
    const root = d.parentOf(folder)!;
    const fb = d.folder(B, root, { cadenceRole: 'identity', cadenceUserId: B });
    const extB = d.folder(EXT_FOLDER_NAME, fb);
    const mine = d.add({ name: 'b.pdf', parents: [extB] });
    expect(await convergeCompanionFolder(d.io(), folder, extB)).toBe(ext);
    expect(d.parentOf(extB)).toBe(fb);
    expect(d.parentOf(mine)).toBe(extB);
  });

  it('none anywhere: null, nothing made', async () => {
    const d = new FakeDrive();
    const { folderId } = await created(d, A);
    expect(await convergeCompanionFolder(d.io(), folderId, null)).toBeNull();
    expect(await companionFolderIn(d.io(), folderId, false)).toBeNull();
    const made = await companionFolderIn(d.io(), folderId, true);
    expect(d.parentOf(made!)).toBe(folderId);
  });
});

describe('after the first review — races, failures, duplicates', () => {
  const failing = (d: FakeDrive, when: (url: string, init?: RequestInit) => boolean, status: number, body = '{}'): DriveIo => ({
    request: async (url, init) => when(url, init) ? new Response(body, { status }) : d.handle(url, init),
  });

  it('the winner finished before the loser read the account: lost, nothing made, nothing moved', async () => {
    const { d, file } = legacyDrive();
    expect((await migrateFile(d.io(), file, [ROOT], A, mayMigrate)).outcome).toBe('done');
    const winner = d.parentOf(file);
    const before = d.items.size;
    // B still believes the file is at the root.
    expect(await migrateFile(d.io(), file, [ROOT], B, mayMigrate)).toEqual({ outcome: 'lost' });
    expect(d.parentOf(file)).toBe(winner);
    expect(d.items.size).toBe(before);
  });

  for (const status of [401, 429, 500]) {
    it(`a move answered ${status} is a failure, never « lost »`, async () => {
      const { d, file } = legacyDrive();
      const io = failing(d, (url, init) => init?.method === 'PATCH' && url.includes('addParents'), status);
      await expect(migrateFile(io, file, [ROOT], A, mayMigrate)).rejects.toThrow();
      expect(d.parentOf(file)).toBe(ROOT);
    });
  }

  it('a move refused while the file stayed where it was: a failure, not a lost race', async () => {
    const { d, file } = legacyDrive();
    const io = failing(d, (url, init) => init?.method === 'PATCH' && url.includes('addParents'), 403);
    await expect(migrateFile(io, file, [ROOT], A, mayMigrate)).rejects.toThrow('move refused');
  });

  it('a 403 that is not « not authorised » (a quota, a refusal) during convergence leaves another identity alone', async () => {
    const legacy = legacyDrive();
    const out = await migrateFile(legacy.d.io(), legacy.file, [ROOT], A, mayMigrate);
    if (out.outcome !== 'done') throw new Error('setup');
    const { d } = legacy;
    const fb = d.folder(B, d.parentOf(out.folderId)!, { cadenceRole: 'identity', cadenceUserId: B });
    const extB = d.folder(EXT_FOLDER_NAME, fb);
    const io = failing(d, url => url.includes(`/files/${fb}?`), 403, '{"error":{"errors":[{"reason":"storageQuotaExceeded"}]}}');
    await expect(convergeCompanionFolder(io, out.folderId, extB)).rejects.toThrow();
    expect(d.parentOf(extB)).toBe(fb);
  });

  it('a known id that is not a companion folder is never taken for one', async () => {
    const legacy = legacyDrive();
    const out = await migrateFile(legacy.d.io(), legacy.file, [ROOT], A, mayMigrate);
    if (out.outcome !== 'done') throw new Error('setup');
    const other = legacy.d.folder('Photos');
    await convergeCompanionFolder(legacy.d.io(), out.folderId, other);
    expect(legacy.d.parentOf(other)).toBe(ROOT);
    // Nor the identity folder itself.
    await convergeCompanionFolder(legacy.d.io(), out.folderId, out.folderId);
    expect(legacy.d.parentOf(out.folderId)).not.toBe(out.folderId);
  });

  it('createIdentity retried after its answer was lost: the file it made, not a second one', async () => {
    const d = new FakeDrive();
    const first = await created(d, A);
    const again = await created(d, A);
    expect(again.fileId).toBe(first.fileId);
    // Found, not made: the connect reads it before pushing anything over it.
    expect([first.made, again.made]).toEqual([true, false]);
    expect((await readAccount(d.io())).identities).toEqual([{ id: A, fileId: first.fileId }]);
  });

  it('two devices restoring onto an empty account at once: the one that finds the other gives way', async () => {
    const d = new FakeDrive();
    const a = await created(d, A);
    expect(await createIdentity(d.io(), B)).toBe('lost');
    const account = await readAccount(d.io());
    expect(account.identities.filter(i => i.fileId)).toEqual([{ id: A, fileId: a.fileId }]);
  });

  it('two devices that each made an identity and see each other: only the younger gives way', async () => {
    const d = new FakeDrive();
    // Both made their folder and file before either checked.
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const fa = d.folder(A, root, { cadenceRole: 'identity', cadenceUserId: A });
    const fileA = d.add({ name: DATA_FILE_NAME, parents: [fa] });
    const fb = d.folder(B, root, { cadenceRole: 'identity', cadenceUserId: B });
    d.add({ name: DATA_FILE_NAME, parents: [fb] });
    expect(await createIdentity(d.io(), B)).toBe('lost');
    expect(await created(d, A)).toEqual({ fileId: fileA, folderId: fa, made: false });
  });

  it('two cadence folders, this identity in the second: found there, not made again', async () => {
    const d = new FakeDrive();
    d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const root2 = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const mine = d.folder(A, root2, { cadenceRole: 'identity', cadenceUserId: A });
    expect((await created(d, A)).folderId).toBe(mine);
  });

  it('two data files in one identity folder are two candidates', async () => {
    const d = new FakeDrive();
    const root = d.folder('cadence', ROOT, { cadenceRole: 'root' });
    const fa = d.folder(A, root, { cadenceRole: 'identity', cadenceUserId: A });
    const f1 = d.add({ name: DATA_FILE_NAME, parents: [fa] });
    const f2 = d.add({ name: DATA_FILE_NAME, parents: [fa] });
    expect((await readAccount(d.io())).identities).toEqual([{ id: A, fileId: f1 }, { id: A, fileId: f2 }]);
  });

  it('a merge interrupted halfway, run again, finishes it', async () => {
    const legacy = legacyDrive();
    const out = await migrateFile(legacy.d.io(), legacy.file, [ROOT], A, mayMigrate);
    if (out.outcome !== 'done') throw new Error('setup');
    const { d, ext } = legacy;
    const ext2 = d.folder(EXT_FOLDER_NAME);
    const r1 = d.add({ name: 'r1.webm', parents: [ext2] });
    const r2 = d.add({ name: 'r2.webm', parents: [ext2] });
    let moves = 0;
    const io: DriveIo = {
      request: async (url, init) => {
        if (init?.method === 'PATCH' && url.includes('addParents') && ++moves === 3) throw new TypeError('Failed to fetch');
        return d.handle(url, init);
      },
    };
    await expect(convergeCompanionFolder(io, out.folderId, ext)).rejects.toThrow();
    await convergeCompanionFolder(d.io(), out.folderId, ext);
    expect([d.parentOf(r1), d.parentOf(r2)]).toEqual([ext, ext]);
  });
});

describe('readUserName', () => {
  it('the name in the data file', async () => {
    const { d, file } = legacyDrive();
    expect(await readUserName(d.io(), file)).toBe('Anne');
  });
  it('null when unreadable', async () => {
    const d = new FakeDrive();
    const empty = d.add({ name: DATA_FILE_NAME, content: '' });
    expect(await readUserName(d.io(), empty)).toBeNull();
  });
});
