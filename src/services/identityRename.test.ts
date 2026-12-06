import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ── Renaming a local user, interrupted anywhere ──────────────────────────────
// The real modules (db.ts, the per-user databases, the snapshots, the keys)
// over fake-indexeddb and an in-memory localStorage. An interruption is an
// exception thrown as an item is about to move — the state a killed page
// leaves, every write being its own committed transaction.

class MemoryStorage {
  map = new Map<string, string>();
  get length(): number { return this.map.size; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
  clear(): void { this.map.clear(); }
}

const A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const X = '33333333-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = '44444444-dddd-4ddd-8ddd-dddddddddddd';

type Mods = {
  db: typeof import('../db');
  rename: typeof import('./identityRename');
  keys: typeof import('../userLocalKeys');
  snaps: typeof import('./snapshotService');
  session: typeof import('../session/db');
  att: typeof import('./attachmentDb');
  tr: typeof import('../transcription/audioDb');
};

let m: Mods;
let storage: MemoryStorage;

function rawOpen(name: string, version: number, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, version);
    r.onupgradeneeded = () => upgrade(r.result);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function dumpDb(name: string): Promise<Record<string, unknown>> {
  const exists = (await indexedDB.databases()).some(d => d.name === name);
  if (!exists) return {};
  const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); });
  const out: Record<string, unknown> = {};
  for (const s of Array.from(db.objectStoreNames)) {
    const keys = await req(db.transaction(s).objectStore(s).getAllKeys());
    const values = await req(db.transaction(s).objectStore(s).getAll());
    out[s] = await Promise.all(keys.map(async (k, i) => [k, values[i] instanceof Blob ? await (values[i] as Blob).text() : values[i]]));
  }
  db.close();
  return out;
}

/** Everything of user `id` on this "device", comparable across ids. */
async function everything(id: string) {
  return {
    user: await m.db.loadUser(id),
    session: await dumpDb(m.session.userDbName(id)),
    legacy: await dumpDb(m.session.legacySessionDbName(id)),
    attachments: await dumpDb(m.att.attachmentDbName(id)),
    transcription: await dumpDb(m.tr.transcriptionDbName(id)),
    snapshots: (await m.snaps.listSnapshots(id)).map(s => s.reason),
    fileKey: storage.getItem(m.keys.userKey('driveFileId', id)),
    seq: storage.getItem(m.keys.userKey('driveEditSeq', id)),
  };
}

async function seedUser(): Promise<void> {
  await m.db.saveUser({ id: A, name: 'Anne', language: 'fr', cards: { c1: { id: 'c1' } } } as never);
  const s = await rawOpen(m.session.userDbName(A), 1, d => {
    d.createObjectStore('draft'); d.createObjectStore('audio'); d.createObjectStore('windows'); d.createObjectStore('chunks', { autoIncrement: true });
  });
  await req(s.transaction('audio', 'readwrite').objectStore('audio').put(new Blob(['live one']), 's1'));
  await req(s.transaction('audio', 'readwrite').objectStore('audio').put(new Blob(['import two']), 's2'));
  await req(s.transaction('chunks', 'readwrite').objectStore('chunks').put({ session: 's3', blob: new Blob(['c']) }));
  s.close();
  const legacy = await rawOpen(m.session.legacySessionDbName(A), 1, d => { d.createObjectStore('sessions'); });
  await req(legacy.transaction('sessions', 'readwrite').objectStore('sessions').put({ id: 'old' }, 'old'));
  legacy.close();
  const att = await rawOpen(m.att.attachmentDbName(A), 2, d => { d.createObjectStore('blobs'); d.createObjectStore('graveyard'); });
  await req(att.transaction('blobs', 'readwrite').objectStore('blobs').put(new Blob(['pdf']), 'e1'));
  att.close();
  const tr = await rawOpen(m.tr.transcriptionDbName(A), 1, d => { d.createObjectStore('audio'); });
  await req(tr.transaction('audio', 'readwrite').objectStore('audio').put(new Blob(['tune']), 't1'));
  tr.close();
  await m.snaps.saveSnapshot(A, 'apply-drive', { id: A, cards: {} } as never);
  storage.setItem(m.keys.userKey('driveFileId', A), 'file-1');
  storage.setItem(m.keys.userKey('driveEditSeq', A), '7');
  // A stray key of the target, left by an install wiped without its storage.
  storage.setItem(m.keys.userKey('driveSyncedVersion', X), '999');
  m.db.setLastUserId(A);
  m.db.touchUserOrder(OTHER);
  m.db.touchUserOrder(A);
}

const RUN = { build: 'b1', freeSpace: async () => null };

beforeEach(async () => {
  // A fresh device each time: new IndexedDB, new storage, new modules.
  const { IDBFactory } = await import('fake-indexeddb');
  vi.stubGlobal('indexedDB', new IDBFactory());
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.resetModules();
  m = {
    db: await import('../db'),
    rename: await import('./identityRename'),
    keys: await import('../userLocalKeys'),
    snaps: await import('./snapshotService'),
    session: await import('../session/db'),
    att: await import('./attachmentDb'),
    tr: await import('../transcription/audioDb'),
  };
  await m.db.initDb();
});

describe('identityRename', () => {
  it('renames everything, and the old id is gone from the device', async () => {
    await seedUser();
    const before = await everything(A);
    expect(m.rename.requestRename(A, X)).toBe(true);
    expect(await m.rename.runRename(RUN)).toBe('done');
    const after = await everything(X);
    expect(after).toEqual({ ...before, user: { ...before.user, id: X } });
    expect(await m.db.loadUser(A)).toBeUndefined();
    expect(storage.getItem(m.keys.userKey('driveFileId', A))).toBeNull();
    // The target's stray key did not survive as this user's bookkeeping.
    expect(storage.getItem(m.keys.userKey('driveSyncedVersion', X))).toBeNull();
    expect(m.db.getLastUserId()).toBe(X);
    expect(JSON.parse(storage.getItem('cadence_user_order')!)).toEqual([X, OTHER]);
    // The old databases go, then the journal.
    await m.rename.finishRenameCleanup();
    expect(m.rename.readRenameJournal()).toBeNull();
    const names = (await indexedDB.databases()).map(d => d.name);
    expect(names.some(n => n!.includes(A))).toBe(false);
  });

  it('interrupted at every item in turn, then run again: the same result', async () => {
    // Count the items once.
    await seedUser();
    const expected = await everything(A);
    const labels: string[] = [];
    m.rename.requestRename(A, X);
    await m.rename.runRename({ ...RUN, faultAt: l => { labels.push(l); } });
    expect(labels.length).toBeGreaterThanOrEqual(7);

    for (let stopAt = 0; stopAt < labels.length; stopAt++) {
      const { IDBFactory } = await import('fake-indexeddb');
      vi.stubGlobal('indexedDB', new IDBFactory());
      storage.clear();
      vi.resetModules();
      m = { db: await import('../db'), rename: await import('./identityRename'), keys: await import('../userLocalKeys'),
        snaps: await import('./snapshotService'), session: await import('../session/db'), att: await import('./attachmentDb'), tr: await import('../transcription/audioDb') };
      await m.db.initDb();
      await seedUser();
      m.rename.requestRename(A, X);
      let seen = 0;
      await expect(m.rename.runRename({ ...RUN, faultAt: () => { if (seen++ === stopAt) throw new Error('killed'); } })).rejects.toThrow('killed');
      expect(await m.rename.runRename(RUN)).toBe('done');
      expect(await everything(X)).toEqual({ ...expected, user: { ...expected.user, id: X } });
    }
  });

  it('an item that keeps failing: each try from a fresh page, then stopped after three, for a person to see', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    const bad = (l: string) => { if (l.includes('"s2"')) throw new Error('object can not be found here'); };
    for (let i = 0; i < 3; i++) await expect(m.rename.runRename({ ...RUN, faultAt: bad })).rejects.toBeInstanceOf(m.rename.RenameItemFailed);
    await expect(m.rename.runRename({ ...RUN, faultAt: bad })).rejects.toBeInstanceOf(m.rename.RenameStuck);
    // Nothing lost meanwhile: the item is still under the old id, the user too.
    expect(await m.db.loadUser(A)).toBeDefined();
    expect(JSON.stringify(await dumpDb(m.session.userDbName(A)))).toContain('import two');
  });

  it('the very first item failing: stopped under its own name, not « run »', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    const bad = (l: string) => { if (l.includes('"s1"')) throw new Error('broken'); };
    for (let i = 0; i < 3; i++) await expect(m.rename.runRename({ ...RUN, faultAt: bad })).rejects.toBeInstanceOf(m.rename.RenameItemFailed);
    const stuck = await m.rename.runRename({ ...RUN, faultAt: bad }).catch(e => e);
    expect(stuck).toBeInstanceOf(m.rename.RenameStuck);
    expect((stuck as InstanceType<typeof m.rename.RenameStuck>).label).toContain('"s1"');
  });

  it('a dead recording is dropped at its second sighting, from a fresh page, and the rename finishes', async () => {
    await seedUser();
    const before = await everything(A);
    m.rename.requestRename(A, X);
    const isDead = async (v: unknown) => v instanceof Blob && (await v.text()) === 'import two';
    // First sighting: a fresh page is asked for, nothing dropped yet.
    await expect(m.rename.runRename({ ...RUN, isDead })).rejects.toBeInstanceOf(m.rename.RenameItemFailed);
    expect(JSON.stringify(await dumpDb(m.session.userDbName(A)))).toContain('import two');
    // Second, in the "next page": dropped, and everything else moved.
    expect(await m.rename.runRename({ ...RUN, isDead })).toBe('done');
    const after = await everything(X);
    expect(JSON.stringify(after.session)).not.toContain('import two');
    expect(after.session).toEqual({ ...before.session as object, audio: (before.session as { audio: unknown[] }).audio.filter(r => JSON.stringify(r) !== JSON.stringify(['s2', 'import two'])) });
    expect(after.attachments).toEqual(before.attachments);
    await m.rename.finishRenameCleanup();
    expect((await indexedDB.databases()).some(d => d.name!.includes(A))).toBe(false);
  });

  it('a dead item whose tries were spent before it was found dead is still dropped, never « stuck »', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    let page = 0;
    // Two pages killed on it, then found dead in the third.
    const bad = (l: string) => { if (page < 2 && l.includes('"s2"')) throw new Error('killed'); };
    const isDead = async (v: unknown) => page >= 2 && v instanceof Blob && (await v.text()) === 'import two';
    for (; page < 3; page++) await expect(m.rename.runRename({ ...RUN, faultAt: bad, isDead })).rejects.toBeInstanceOf(m.rename.RenameItemFailed);
    expect(await m.rename.runRename({ ...RUN, faultAt: bad, isDead })).toBe('done');
    expect(JSON.stringify(await dumpDb(m.session.userDbName(X)))).not.toContain('import two');
  });

  it('the recovery download: a chunk in both databases (copied, not yet deleted) comes out once', async () => {
    const mk = async (id: string, chunks: Array<[number, string]>) => {
      const d = await rawOpen(m.session.userDbName(id), 1, db => {
        db.createObjectStore('draft'); db.createObjectStore('audio'); db.createObjectStore('windows'); db.createObjectStore('chunks', { autoIncrement: true });
      });
      for (const [seq, text] of chunks) await req(d.transaction('chunks', 'readwrite').objectStore('chunks').put({ recordingId: 'r1', seq, blob: new Blob([text]) }));
      d.close();
    };
    await mk(A, [[1, 'two '], [2, 'three']]);
    await mk(X, [[0, 'one '], [1, 'two ']]);
    const got = await m.session.collectUserSessionAudio(A, [X]);
    expect(await got!.orphans[0]!.blob.text()).toBe('one two three');
  });

  it('found dead once, readable in the next page: moved like any other', async () => {
    await seedUser();
    const before = await everything(A);
    m.rename.requestRename(A, X);
    let page = 0;
    const isDead = async (v: unknown) => page === 0 && v instanceof Blob && (await v.text()) === 'import two';
    await expect(m.rename.runRename({ ...RUN, isDead })).rejects.toBeInstanceOf(m.rename.RenameItemFailed);
    page = 1;
    expect(await m.rename.runRename({ ...RUN, isDead })).toBe('done');
    expect(await everything(X)).toEqual({ ...before, user: { ...before.user, id: X } });
  });

  it('a new version of the app tries again from zero, and a fixed one gets through', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    const bad = (l: string) => { if (l.includes('"s2"')) throw new Error('broken'); };
    for (let i = 0; i < 3; i++) await expect(m.rename.runRename({ ...RUN, faultAt: bad })).rejects.toThrow();
    await expect(m.rename.runRename({ ...RUN, faultAt: bad })).rejects.toBeInstanceOf(m.rename.RenameStuck);
    expect(await m.rename.runRename({ ...RUN, build: 'b2' })).toBe('done');
  });

  it('the recovery download halfway through: a recording split between the two databases comes out whole', async () => {
    const mk = async (id: string, chunks: Array<[number, string]>) => {
      const d = await rawOpen(m.session.userDbName(id), 1, db => {
        db.createObjectStore('draft'); db.createObjectStore('audio'); db.createObjectStore('windows'); db.createObjectStore('chunks', { autoIncrement: true });
      });
      for (const [seq, text] of chunks) await req(d.transaction('chunks', 'readwrite').objectStore('chunks').put({ recordingId: 'r1', seq, blob: new Blob([text]) }));
      d.close();
    };
    await mk(A, [[0, 'one '], [2, 'three']]);
    await mk(X, [[1, 'two ']]);
    const got = await m.session.collectUserSessionAudio(A, [X]);
    expect(got!.orphans.length).toBe(1);
    expect(await got!.orphans[0]!.blob.text()).toBe('one two three');
  });

  it('after a reload, the progress goes on from where it was, never back to 0 %', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    const first: Array<[number, number]> = [];
    let n = 0;
    await expect(m.rename.runRename({ ...RUN, onProgress: (d, t) => first.push([d, t]), faultAt: () => { if (++n === 4) throw new Error('killed'); } })).rejects.toThrow();
    const second: Array<[number, number]> = [];
    expect(await m.rename.runRename({ ...RUN, onProgress: (d, t) => second.push([d, t]) })).toBe('done');
    const total = first[0]![1];
    expect(second[0]).toEqual([first.at(-1)![0], total]);
    expect(second.at(-1)).toEqual([total, total]);
    expect(second.every(([d, t]) => t === total && d <= t)).toBe(true);
  });

  it('« Réessayer » gives the item its tries back', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    const bad = (l: string) => { if (l.includes('"s2"')) throw new Error('broken'); };
    for (let i = 0; i < 3; i++) await expect(m.rename.runRename({ ...RUN, faultAt: bad })).rejects.toThrow();
    m.rename.resetRenameAttempts();
    expect(await m.rename.runRename(RUN)).toBe('done');
  });

  it('not enough space: waits, and counts no try', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    // A recording over the threshold.
    const s = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open(m.session.userDbName(A)); r.onsuccess = () => res(r.result); });
    await req(s.transaction('audio', 'readwrite').objectStore('audio').put(new Blob([new Uint8Array(2 * 1024 * 1024)]), 'big'));
    s.close();
    for (let i = 0; i < 5; i++) await expect(m.rename.runRename({ ...RUN, freeSpace: async () => 1000 })).rejects.toBeInstanceOf(m.rename.RenameNoSpace);
    expect(await m.rename.runRename(RUN)).toBe('done');
  });

  it('the target became a user of this device before anything moved: given up, nothing touched', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    await m.db.saveUser({ id: X, name: 'Restored elsewhere' } as never);
    expect(await m.rename.runRename(RUN)).toBe('abandoned');
    expect(m.rename.readRenameJournal()).toBeNull();
    expect(JSON.stringify(await dumpDb(m.session.userDbName(A)))).toContain('live one');
  });

  it('the target appeared after items moved: stopped, never sorted by a program', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    await expect(m.rename.runRename({ ...RUN, faultAt: l => { if (l.includes('"s2"')) throw new Error('killed'); } })).rejects.toThrow();
    await m.db.saveUser({ id: X, name: 'Restored elsewhere' } as never);
    await expect(m.rename.runRename(RUN)).rejects.toBeInstanceOf(m.rename.RenameConflict);
  });

  it('the record renamed but the page died before the keys followed: the commit is finished', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    // Everything moved, the record's transaction done — and nothing after.
    const j = m.rename.readRenameJournal()!;
    storage.setItem('cadence_identity_rename', JSON.stringify({ ...j, phase: 'moving' }));
    expect(await m.db.renameUserRecord(A, X)).toBe(true);
    expect(await m.rename.runRename(RUN)).toBe('done');
    expect(storage.getItem(m.keys.userKey('driveFileId', X))).toBe('file-1');
    expect(storage.getItem(m.keys.userKey('driveFileId', A))).toBeNull();
    expect(m.db.getLastUserId()).toBe(X);
    expect(JSON.parse(storage.getItem('cadence_identity_cleanup')!)).toEqual([A]);
  });

  it('a committed rename leaves no journal: a later one is not refused because old databases linger', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    expect(await m.rename.runRename(RUN)).toBe('done');
    expect(m.rename.readRenameJournal()).toBeNull();
    expect(m.rename.requestRename(X, OTHER)).toBe(true);
  });

  it('interrupted during the snapshots three times, progressing each time: not « stuck »', async () => {
    await seedUser();
    // Distinct dates: a snapshot is keyed by its millisecond.
    for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 3)); await m.snaps.saveSnapshot(A, 'apply-drive', { id: A, cards: {} } as never); }
    m.rename.requestRename(A, X);
    let killedAt = 0;
    for (let round = 1; round <= 3; round++) {
      let snaps = 0;
      await expect(m.rename.runRename({ ...RUN, faultAt: l => { if (l.startsWith('snapshot/') && ++snaps === 2) { killedAt++; throw new Error('killed'); } } }))
        .rejects.toThrow('killed');
    }
    expect(killedAt).toBe(3);
    expect(await m.rename.runRename(RUN)).toBe('done');
  });

  it('the target appeared while nothing of it was moved yet: given up, not a conflict', async () => {
    m.rename.requestRename(A, X);
    await m.db.saveUser({ id: A, name: 'Empty' } as never);
    const j = m.rename.readRenameJournal()!;
    storage.setItem('cadence_identity_rename', JSON.stringify({ ...j, phase: 'moving' }));
    await m.db.saveUser({ id: X, name: 'Restored elsewhere' } as never);
    expect(await m.rename.runRename(RUN)).toBe('abandoned');
  });

  it('a quota refused by the browser while writing waits for space, and counts no try', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    for (let i = 0; i < 5; i++) {
      await expect(m.rename.runRename({ ...RUN, faultAt: () => { throw new DOMException('quota', 'QuotaExceededError'); } }))
        .rejects.toBeInstanceOf(m.rename.RenameNoSpace);
    }
    expect(await m.rename.runRename(RUN)).toBe('done');
  });

  it('after the move, each module opens its database under the new id as before', async () => {
    await seedUser();
    m.rename.requestRename(A, X);
    expect(await m.rename.runRename(RUN)).toBe('done');
    // Attachments: moved at v2 from a v2 source — the module's own open works and reads it.
    m.att.initAttachmentDbForUser(X);
    expect(await (await m.att.getAttachmentBlob('e1'))?.text()).toBe('pdf');
    // The analyser's chunks store takes a new chunk after the moved ones.
    const s = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open(m.session.userDbName(X)); r.onsuccess = () => res(r.result); });
    await req(s.transaction('chunks', 'readwrite').objectStore('chunks').add({ session: 's9' }));
    expect(await req(s.transaction('chunks').objectStore('chunks').count())).toBe(2);
    s.close();
  });

  it('neither user exists any more (a wiped database, the storage kept): the journal is dropped', async () => {
    m.rename.requestRename(A, X);
    expect(await m.rename.runRename(RUN)).toBe('abandoned');
    expect(m.rename.readRenameJournal()).toBeNull();
  });

  it('one rename at a time, and never to oneself or a malformed id', () => {
    expect(m.rename.requestRename(A, A)).toBe(false);
    expect(m.rename.requestRename(A, "x'y")).toBe(false);
    expect(m.rename.requestRename(A, X)).toBe(true);
    expect(m.rename.requestRename(A, OTHER)).toBe(false);
  });
});
