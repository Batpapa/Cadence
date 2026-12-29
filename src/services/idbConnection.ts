import { openDB, type IDBPDatabase, type OpenDBCallbacks } from 'idb';
import { withTimeout } from '../utils';

// ── A database's connection, reopened when it is lost ────────────────────────
// Every module that keeps a database open for the life of the page kept the
// connection itself, which failed in two ways (audit of 2026-12-28):
//
//  · closed by the browser (the storage process an iPhone stops in the
//    background, a disk error) or yielded to a newer build open in another
//    window, it stayed there, dead: every write failed until the page was
//    reloaded, the retry of saveHealth included, since it used the same one;
//  · two first reads at once opened two, the second taking the place of the
//    first, which nobody could close any more. deleteDatabase then waited
//    behind it, and every later opening behind that deletion: a reset left the
//    recordings there, and the analyser without an answer.
//
// So it is the OPENING that is kept, shared by all who ask, and forgotten as
// soon as it failed or its connection went. What was asked of a connection
// found closed is asked once more of a new one: InvalidStateError then means
// that no transaction was started, so nothing can be written twice.

type Queries = Pick<IDBPDatabase, 'get' | 'getKey' | 'getAll' | 'getAllKeys' | 'put' | 'add' | 'delete' | 'clear'>;

export interface IdbConnection extends Queries {
  /** Whatever takes more than one of the queries above: `use` gets the open
   *  connection, and may be called a second time (see above). */
  run<T>(use: (db: IDBPDatabase) => Promise<T>): Promise<T>;
  /** Closed, the opening in progress included — before deleting the database.
   *  The next query opens it again. */
  close(): Promise<void>;
}

export function idbConnection(name: string, version: number, opts: {
  upgrade?: OpenDBCallbacks<unknown>['upgrade'];
  /** An opening without an answer for this long fails with
   *  `indexeddb_timeout` instead of holding its callers for ever. */
  timeoutMs?: number;
} = {}): IdbConnection {
  let opening: Promise<IDBPDatabase> | null = null;
  /** Raised by close(): what fails because of it was meant to. */
  let closings = 0;

  const open = (): Promise<IDBPDatabase> => {
    if (opening) return opening;
    const raw = openDB(name, version, {
      upgrade: opts.upgrade,
      // Another open connection (another window) refuses to yield: it does not
      // reject on its own, this only says why nothing comes.
      blocked() { console.warn(`[db] opening ${name} is blocked by another open connection`); },
      // This one is in the way of a newer build's upgrade, or of a deletion.
      blocking() { forget(); void raw.then(db => db.close()); },
      terminated() { forget(); },
    });
    const mine = opts.timeoutMs === undefined ? raw : withTimeout(raw, opts.timeoutMs, 'indexeddb_timeout');
    const forget = () => { if (opening === mine) opening = null; };
    mine.catch(() => {
      forget();
      // Given up on, then open after all: nobody has it, so nobody would close it.
      raw.then(db => db.close(), () => { /* said by `mine` */ });
    });
    opening = mine;
    return mine;
  };

  const run: IdbConnection['run'] = async use => {
    const before = closings;
    const mine = open();
    const db = await mine;
    try {
      return await use(db);
    } catch (e) {
      if ((e as { name?: string } | null)?.name !== 'InvalidStateError' || closings !== before) throw e;
      // Not every browser tells of the loss (`terminated`): the refusal does.
      if (opening === mine) { opening = null; db.close(); }
      return use(await open());
    }
  };

  return {
    run,
    async close() {
      const mine = opening;
      opening = null;
      closings++;
      if (mine) await mine.then(db => db.close(), () => { /* never open */ });
    },
    get: (store, key) => run(db => db.get(store, key)),
    getKey: (store, key) => run(db => db.getKey(store, key)),
    getAll: (store, query, count) => run(db => db.getAll(store, query, count)),
    getAllKeys: (store, query, count) => run(db => db.getAllKeys(store, query, count)),
    put: (store, value, key) => run(db => db.put(store, value, key)),
    add: (store, value, key) => run(db => db.add(store, value, key)),
    delete: (store, key) => run(db => db.delete(store, key)),
    clear: store => run(db => db.clear(store)),
  };
}
