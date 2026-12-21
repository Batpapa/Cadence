import { syncTheSessionData, syncRetryable, type SyncOutcome } from './theSessionOffline';
import { THESESSION_DATA_LOCK } from './theSessionData';

// ── TheSession's data kept up to date, off the page (2026-12-21) ─────────────
// A worker of its own (started by theSessionOfflineSync.ts), as the
// recognition index has (theSessionBuildWorker.ts): database.json is ~20 MB of
// JSON, made into ~23 000 records of the offline copy and the tune-name and
// alias indexes — each a synchronous stretch that would hold the screen,
// measured on a PC ~400 ms in all, a phone several times that, at the very
// moment the user types a search or the app opens.
//
// One sync at a time across the device's tabs, and never beside a build of
// the recognition index, which reads the same file: one Web Lock for both
// (theSessionData.ts), let go however the worker ends. A tab that finds
// another syncing waits for it, then finds what it keeps fresh
// (syncTheSessionData looks again under the lock).
// Without Web Locks (Safari before 15.4), two tabs may sync at once: the same
// data, stored twice, each whole.

export type OfflineWorkerResponse =
  /** The names and aliases stored (or found up to date): the copy may follow. */
  | { type: 'names' }
  | { type: 'done'; outcome: SyncOutcome }
  | { type: 'failed'; retry: boolean; message: string };

const LOCK = THESESSION_DATA_LOCK;

const ctx = self as unknown as {
  postMessage(msg: OfflineWorkerResponse): void;
  onmessage: (() => void) | null;
};

ctx.onmessage = () => {
  const run = () => syncTheSessionData(() => ctx.postMessage({ type: 'names' }));
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  // (request's type wraps the callback's promise once more than it resolves to)
  const done = (locks ? locks.request(LOCK, run) : run()) as Promise<SyncOutcome>;
  void done.then(
    outcome => ctx.postMessage({ type: 'done', outcome }),
    (err: unknown) => ctx.postMessage({ type: 'failed', retry: syncRetryable(err), message: err instanceof Error ? err.message : String(err) }),
  );
};
