import { syncTheSessionData, syncRetryable } from './theSessionOffline';
import type { OfflineWorkerResponse } from './theSessionOfflineWorker';
import { afterBootIdle, whenVisible } from '../bootSettled';
import { isOffline } from './networkRequest';

// ── TheSession's data kept up to date (page side) ───────────────────────────
// The copy that imports a tune when TheSession cannot be reached, and the
// tune-name and alias indexes its search reads (theSessionOffline.ts), are
// needed precisely when there is no network: they must have been made before.
// So they are brought up to date (the user, 2026-12-21):
//   - when the app opens, once it is drawn, idle and visible, for a user who
//     has TheSession as a source of cards — unless the device is offline;
//   - where TheSession is searched (tuneNameIndexService.ts), the screens its
//     tunes are imported from — a look at meta.json, nothing more when what is
//     kept is of the published export;
//   - where the analyser shows recognised tunes (tuneNames.ts), when the
//     device has no names yet — for a user who has TheSession as a source of
//     cards only: without it, nothing of TheSession is downloaded (the user,
//     2026-12-21: « si l'user a pas TheSession actif alors on en a pas besoin
//     du tout »), and a detection keeps the name it was written with.
// Each a worker of its own (theSessionOfflineWorker.ts); on the page only
// when no worker can be had. Once a tab: TheSession-data exports once a week.

/** Runs one sync, `onNames` once the names are stored (the copy may follow).
 *  Resolves to whether it is worth trying again in this tab: after a failure
 *  of the network or a busy server, not after a file that does not read (it
 *  would be downloaded again for nothing). Never rejects. */
function runSync(onNames: () => void): Promise<boolean> {
  const failed = (message: string, retry: boolean) => {
    console.warn('[thesession-data] not updated:', message);
    return retry;
  };
  let worker: Worker;
  try {
    if (typeof Worker === 'undefined') throw new Error('no Worker');
    worker = new Worker(new URL('./theSessionOfflineWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return syncTheSessionData(onNames).then(
      () => false,
      (e: unknown) => failed(e instanceof Error ? e.message : String(e), syncRetryable(e)),
    );
  }
  return new Promise<boolean>(resolve => {
    worker.onmessage = (e: MessageEvent<OfflineWorkerResponse>) => {
      if (e.data.type === 'names') { onNames(); return; }
      worker.terminate();
      resolve(e.data.type === 'failed' ? failed(e.data.message, e.data.retry) : false);
    };
    worker.onerror = (e: ErrorEvent) => {
      // Handled: a sync that could not run says so in the console, not over
      // the page; what was kept stands, brought up to date in the next tab.
      e.preventDefault();
      worker.terminate();
      resolve(failed(e.message, false));
    };
    worker.postMessage(null);
  });
}

/** After a failure of the network, the time before a sync is tried again: a
 *  search runs on every pause in the typing, and each would otherwise start a
 *  worker and a download on a network that just failed. */
const RETRY_AFTER_MS = 60_000;

let _synced: Promise<void> | null = null;
let _names: Promise<void> | null = null;
let _retryAt = 0;

function start(): void {
  if (_synced || Date.now() < _retryAt) return;
  let namesDone!: () => void;
  _names = new Promise<void>(resolve => { namesDone = resolve; });
  _synced = runSync(() => namesDone()).then(retry => {
    namesDone();
    if (!retry) return;
    _synced = _names = null;
    _retryAt = Date.now() + RETRY_AFTER_MS;
  });
}

/** TheSession's data brought up to date, once a tab (again a minute after a
 *  failure of the network). Never rejects; what was kept stays meanwhile.
 *  Only where TheSession is a source of cards. */
export function ensureTheSessionData(): Promise<void> {
  start();
  return _synced ?? Promise.resolve();
}

/** The same sync, waited for only until the names and aliases are stored —
 *  what a search needs, the copy written after them. */
export function theSessionNamesReady(): Promise<void> {
  start();
  return _names ?? Promise.resolve();
}

/** When the app opens (main.ts): TheSession's data brought up to date once
 *  the page is drawn, idle and visible — for a user `wanted` says has
 *  TheSession as a source of cards, read then (the setting may have changed
 *  meanwhile). */
export function initTheSessionData(wanted: () => boolean): void {
  void afterBootIdle().then(whenVisible).then(() => {
    if (!wanted() || isOffline()) return;
    void ensureTheSessionData();
  });
}
