// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { forceCloseDatabase } from 'fake-indexeddb';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── A connection lost is opened again, and never opened twice ────────────────

/** Every connection the page opens, to close them as the browser would. */
function track() {
  const real = IDBFactory.prototype.open;
  const opened: IDBDatabase[] = [];
  vi.spyOn(IDBFactory.prototype, 'open').mockImplementation(function (this: IDBFactory, n: string, v?: number) {
    const r = v === undefined ? real.call(this, n) : real.call(this, n, v);
    r.addEventListener('success', () => { opened.push(r.result); });
    return r;
  });
  return opened;
}
/** Closed under the page, which is told (the `close` event). */
const forceClose = (dbs: IDBDatabase[]) => { for (const d of dbs) (forceCloseDatabase as unknown as (d: IDBDatabase) => void)(d); };

beforeEach(() => { vi.resetModules(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

async function page() {
  const db = await import('../db');
  const store = await import('../store');
  const mig = await import('./migration');
  const health = await import('./saveHealth');
  const sessions = await import('../session/db');
  await db.initDb();
  const user = mig.emptyState();
  await db.saveUser(user);
  store.commitState(user);
  return { db, store, health, sessions, id: user.id };
}

for (const how of ['the browser says so', 'nothing says so'] as const) {
  describe(`a database closed under the page, ${how}`, () => {
    const cut = (dbs: IDBDatabase[]) => { if (how === 'the browser says so') forceClose(dbs); else for (const d of dbs) d.close(); };

    it('the next change is saved, and no failure is shown', async () => {
      const opened = track();
      const p = await page();
      cut(opened);
      await p.store.mutate(u => { u.name = 'after'; });
      expect((await p.db.loadUser(p.id))!.name).toBe('after');
      expect(p.health.saveFailure.value).toBeNull();
    });

    it('the recording goes on, each chunk written once', async () => {
      const opened = track();
      const p = await page();
      p.sessions.initSessionDbStandalone('rec-' + how);
      await p.sessions.appendChunk('r', 0, new Blob(['a']));
      cut(opened);
      await p.sessions.appendChunk('r', 1, new Blob(['b']));
      await p.sessions.appendChunk('r', 2, new Blob(['c']));
      expect((await p.sessions.collectChunkRecords('r')).map(c => c.seq)).toEqual([0, 1, 2]);
    });
  });
}

it('changes made one after the other while it reopens are kept in their order', async () => {
  const opened = track();
  const p = await page();
  for (const d of opened) d.close();
  await Promise.all(['1', '2', '3'].map(name => p.store.mutate(u => { u.name = name; })));
  expect((await p.db.loadUser(p.id))!.name).toBe('3');
});

it('a database a newer Cadence has upgraded is not opened again: the save fails and says so', async () => {
  track();
  const p = await page();
  const newer = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open('cadence', 99);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  await expect(p.store.mutate(u => { u.name = 'lost?'; })).rejects.toMatchObject({ name: 'VersionError' });
  expect(p.health.saveFailure.value?.reason).toBe('VersionError');
  newer.close();
  await new Promise<void>(r => { const d = indexedDB.deleteDatabase('cadence'); d.onsuccess = () => r(); });
});

it('an opening that failed is not kept', async () => {
  const { idbConnection } = await import('./idbConnection');
  const c = idbConnection('fails-once', 1, { upgrade(d) { d.createObjectStore('s'); } });
  vi.spyOn(IDBFactory.prototype, 'open').mockImplementationOnce(() => { throw new DOMException('no', 'UnknownError'); });
  await expect(c.put('s', 1, 'k')).rejects.toThrow();
  await c.put('s', 2, 'k');
  expect(await c.get('s', 'k')).toBe(2);
});

it('an opening held up too long fails, and what it opens in the end is closed', async () => {
  const { idbConnection } = await import('./idbConnection');
  const older = await new Promise<IDBDatabase>(resolve => { const r = indexedDB.open('held-up', 1); r.onsuccess = () => resolve(r.result); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const c = idbConnection('held-up', 2, { timeoutMs: 50, upgrade(d) { d.createObjectStore('s'); } });
  await expect(c.put('s', 1, 'k')).rejects.toThrow('indexeddb_timeout');
  warn.mockClear();
  older.close();
  await c.put('s', 2, 'k');
  expect(await c.get('s', 'k')).toBe(2);
  await c.close();
  const blocked = await new Promise<boolean>(resolve => {
    const d = indexedDB.deleteDatabase('held-up');
    d.onsuccess = () => resolve(false);
    d.onblocked = () => resolve(true);
  });
  expect(blocked).toBe(false);
});

describe('first reads at once, then the data deleted', () => {
  // Two connections, one of them lost, blocked the deletion and everything
  // asked after it.
  const cases = {
    analyses: async (id: string) => {
      const m = await import('../session/db');
      m.initSessionDbStandalone(id);
      return { reads: () => [m.loadSessionAudio('x'), m.listDraftSessions()], drop: () => m.deleteLocalSessionData(id), again: () => m.listDraftSessions() };
    },
    attachments: async (id: string) => {
      const m = await import('./attachmentDb');
      m.initAttachmentDbForUser(id);
      return { reads: () => [m.heldAttachmentIds(), m.condemnedFiles()], drop: () => m.deleteLocalAttachmentData(id), again: () => m.heldAttachmentIds() };
    },
    transcriptions: async (id: string) => {
      const m = await import('../transcription/audioDb');
      m.initTranscriptionDbForUser(id);
      return { reads: () => [m.transcriptionAudioKeys(), m.getPendingTake()], drop: () => m.deleteLocalTranscriptionData(id), again: () => m.transcriptionAudioKeys() };
    },
  };
  for (const [what, make] of Object.entries(cases)) {
    it(what, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const opened = track();
      const m = await make('u-' + what);
      await Promise.all(m.reads());
      expect(opened.length).toBe(1);
      await m.drop();
      expect((await indexedDB.databases()).filter(d => d.name!.includes('u-' + what))).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(await m.again()).toEqual([]);
    });
  }

  it('an opening still in progress is closed too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = await cases.attachments('u-early');
    const reads = m.reads();
    await m.drop();
    await Promise.allSettled(reads);
    expect(warn).not.toHaveBeenCalled();
    expect(await m.again()).toEqual([]);
  });
});
