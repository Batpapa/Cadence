import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { moveDatabase, databaseExists, countItems, deleteIfEmptyAndFree, blobsNeedOwnedCopy, blobBytes, deadBlobIn, type MoveHooks } from './idbMove';

// ── Moving a database, interrupted anywhere ──────────────────────────────────
// The property that matters: whatever point the page dies at, nothing is lost
// and running again finishes the job. An interruption is simulated by a hook
// that throws at the Nth item — the same state a killed page leaves, since
// every write is its own committed transaction.

function openWith(name: string, version: number, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, version);
    r.onupgradeneeded = () => upgrade(r.result);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function put(db: IDBDatabase, store: string, value: unknown, key?: IDBValidKey) {
  const tx = db.transaction(store, 'readwrite');
  await req(key === undefined ? tx.objectStore(store).put(value) : tx.objectStore(store).put(value, key));
}
async function dump(name: string): Promise<Record<string, Array<[IDBValidKey, unknown]>>> {
  const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const out: Record<string, Array<[IDBValidKey, unknown]>> = {};
  for (const s of Array.from(db.objectStoreNames)) {
    const keys = await req(db.transaction(s).objectStore(s).getAllKeys());
    const values = await req(db.transaction(s).objectStore(s).getAll());
    out[s] = keys.map((k, i) => [k, values[i]]);
  }
  db.close();
  return out;
}
/** Blobs compared by size and text, since equality of two Blobs means nothing. */
async function normalise(d: Record<string, Array<[IDBValidKey, unknown]>>): Promise<unknown> {
  const norm = async (v: unknown): Promise<unknown> => {
    if (v instanceof Blob) return { blob: await v.text(), type: v.type };
    if (Array.isArray(v)) return Promise.all(v.map(norm));
    if (v && typeof v === 'object') return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await norm(x)])));
    return v;
  };
  return norm(d);
}

let n = 0;
let SRC = '', DST = '';

/** The shape of the analyser's per-user database, and then some: an
 *  auto-increment store, an in-line key path with an index, Blobs at the top
 *  level and inside objects. */
async function seed(): Promise<void> {
  const db = await openWith(SRC, 1, d => {
    d.createObjectStore('audio');
    d.createObjectStore('chunks', { autoIncrement: true });
    const s = d.createObjectStore('byPath', { keyPath: 'id' });
    s.createIndex('kind', 'kind', { unique: false });
  });
  await put(db, 'audio', new Blob(['one'], { type: 'audio/webm' }), 's1');
  await put(db, 'audio', new Blob(['two!'], { type: 'audio/mp4' }), 's2');
  await put(db, 'chunks', { session: 's3', data: new Blob(['abc']) });
  await put(db, 'chunks', { session: 's3', data: new Blob(['defg']) });
  await put(db, 'byPath', { id: 'w1', kind: 'window', notes: [1, 2, 3] });
  db.close();
}

const hooks = (over: Partial<MoveHooks> = {}): MoveHooks => ({ beforeItem: () => {}, afterItem: () => {}, ownBlobs: true, ...over });

beforeEach(() => { n++; SRC = `src-${n}`; DST = `dst-${n}`; });

describe('moveDatabase', () => {
  it('moves everything, keys, versions, key generators and indexes included', async () => {
    await seed();
    const before = await normalise(await dump(SRC));
    await moveDatabase(SRC, DST, hooks());
    expect(await normalise(await dump(DST))).toEqual(before);
    expect(await countItems(SRC)).toBe(0);
    const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open(DST); r.onsuccess = () => res(r.result); });
    expect(db.version).toBe(1);
    expect(Array.from(db.transaction('byPath').objectStore('byPath').indexNames)).toEqual(['kind']);
    // The generator moved past the keys it was given: a new chunk takes a new key.
    await put(db, 'chunks', { session: 's4' });
    expect((await req(db.transaction('chunks').objectStore('chunks').getAllKeys())).length).toBe(3);
    db.close();
  });

  it('interrupted at every item in turn, then run again: the same result, nothing lost', async () => {
    await seed();
    const before = await normalise(await dump(SRC));
    const total = 5;
    for (let stopAt = 1; stopAt <= total; stopAt++) {
      n++; SRC = `src-${n}`; DST = `dst-${n}`;
      await seed();
      let seen = 0;
      await expect(moveDatabase(SRC, DST, hooks({ beforeItem: () => { if (++seen === stopAt) throw new Error('killed'); } })))
        .rejects.toThrow('killed');
      // Mid-way, every item is in exactly one of the two, or in both.
      await moveDatabase(SRC, DST, hooks());
      expect(await normalise(await dump(DST))).toEqual(before);
      expect(await countItems(SRC)).toBe(0);
    }
  });

  it('an item already copied but not yet deleted (killed in between) is copied again from the source', async () => {
    await seed();
    let afterFirst = false;
    await expect(moveDatabase(SRC, DST, hooks({
      afterItem: () => { if (!afterFirst) { afterFirst = true; throw new Error('killed'); } },
    }))).rejects.toThrow('killed');
    await moveDatabase(SRC, DST, hooks());
    expect(await countItems(SRC)).toBe(0);
    expect(await countItems(DST)).toBe(5);
  });

  it('nothing to do when the source does not exist, and nothing created', async () => {
    await moveDatabase(SRC, DST, hooks());
    expect(await databaseExists(DST)).toBe(false);
    expect(await databaseExists(SRC)).toBe(false);
  });

  it('into a destination that already exists, its own items kept', async () => {
    await seed();
    const dst = await openWith(DST, 1, d => { d.createObjectStore('audio'); d.createObjectStore('chunks', { autoIncrement: true }); d.createObjectStore('byPath', { keyPath: 'id' }).createIndex('kind', 'kind'); });
    await put(dst, 'audio', new Blob(['old']), 'ghost');
    dst.close();
    await moveDatabase(SRC, DST, hooks());
    expect(await countItems(DST)).toBe(6);
  });

  it('a destination missing a store at the same version is refused before anything moves', async () => {
    await seed();
    const dst = await openWith(DST, 1, d => { d.createObjectStore('audio'); });
    dst.close();
    await expect(moveDatabase(SRC, DST, hooks())).rejects.toThrow('incompatible');
    expect(await countItems(SRC)).toBe(5);
  });
});

describe('deleteIfEmptyAndFree', () => {
  it('deletes an empty database nobody holds', async () => {
    await seed();
    await moveDatabase(SRC, DST, hooks());
    expect(await deleteIfEmptyAndFree(SRC)).toBe('deleted');
    expect(await databaseExists(SRC)).toBe(false);
  });
  it('never one that still holds something', async () => {
    await seed();
    expect(await deleteIfEmptyAndFree(SRC)).toBe('not-empty');
    expect(await countItems(SRC)).toBe(5);
  });
  it('never one another connection holds open — and no deletion left waiting for it', async () => {
    await seed();
    await moveDatabase(SRC, DST, hooks());
    const holder = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open(SRC); r.onsuccess = () => res(r.result); });
    // An old tab: it does not yield to a version change.
    holder.onversionchange = null;
    expect(await deleteIfEmptyAndFree(SRC)).toBe('busy');
    // That tab writes after, then closes: what it wrote must still be there.
    await put(holder, 'audio', new Blob(['late']), 'late');
    holder.close();
    await new Promise(r => setTimeout(r, 20));
    expect(await databaseExists(SRC)).toBe(true);
    expect(await countItems(SRC)).toBe(1);
  });
  it('absent is absent', async () => {
    expect(await deleteIfEmptyAndFree('never-made')).toBe('absent');
  });
});

describe('deadBlobIn', () => {
  /** A Blob whose stream does what `stream` says: the browser's lost bytes. */
  const withStream = (b: Blob, stream: () => ReadableStream<Uint8Array>) => { Object.defineProperty(b, 'stream', { value: stream }); return b; };

  it('a readable value, at any depth, is not dead; one without Blobs neither', async () => {
    expect(await deadBlobIn(new Blob(['abc']))).toBe(false);
    expect(await deadBlobIn({ deep: [{ blob: new Blob([new Uint8Array(300_000)]) }] })).toBe(false);
    expect(await deadBlobIn({ a: 1 })).toBe(false);
    expect(await deadBlobIn(undefined)).toBe(false);
  });

  it('refused, or short of its size, it is dead — wherever it sits', async () => {
    const refused = withStream(new Blob(['abc']), () => new ReadableStream({ start(c) { c.error(new DOMException('gone', 'NotReadableError')); } }));
    const short = withStream(new Blob(['abcdef']), () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(2)); c.close(); } }));
    expect(await deadBlobIn(refused)).toBe(true);
    expect(await deadBlobIn(short)).toBe(true);
    expect(await deadBlobIn({ recordingId: 'r', blob: short })).toBe(true);
  });
});

describe('helpers', () => {
  it('only Chromium may skip the copy of a Blob\'s bytes', () => {
    expect(blobsNeedOwnedCopy('Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36')).toBe(false);
    expect(blobsNeedOwnedCopy('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1')).toBe(true);
    expect(blobsNeedOwnedCopy('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/131.0 Mobile/15E148 Safari/604.1')).toBe(true);
    expect(blobsNeedOwnedCopy('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe(true);
  });
  it('blobBytes counts nested Blobs', () => {
    expect(blobBytes({ a: new Blob(['abc']), b: [new Blob(['de'])], c: 3 })).toBe(5);
  });
});
