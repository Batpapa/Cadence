import { THESESSION_INDEX_DESCRIPTOR, type ExternalIndexDescriptor } from './externalIndex';
import type { BuildWorkerRequest, BuildWorkerResponse } from './theSessionBuildWorker';
import { theSessionBuildDue, type RebuildOutcome } from './theSessionIndex';
import { noteTuneIndexCached, type IndexProgress } from './indexStore';
import { recognitionIndexesOf } from './recognitionIndexes';
import { THESESSION_INDEX } from './indexedId';
import { afterBootIdle } from '../../bootSettled';

// ── TheSession's index kept up to date, in the background (page side) ───────
// The copy kept is checked against the published one weekly and built again
// when it changed (theSessionIndex.ts), in a worker of its own
// (theSessionBuildWorker.ts), so that it is normally fresh before any
// analysis (the user, 2026-12-18):
//   - when the app opens, once it is drawn, idle and visible
//     (initTheSessionRefresh) — unless the device is offline, the user has
//     TheSession's index off, or the device has no copy (it has never
//     analysed anything: nothing is downloaded for it);
//   - an analysis of a file (an import, a re-analysis, one of a batch) waits
//     for a build under way, or starts one when due, before it starts —
//     seconds, next to the analysis — its steps on the index's loading line
//     (recognitionClient.ts);
//   - a live recording never waits: it starts on the copy kept and keeps it
//     to its end (an analysis consistent from start to end); a build due is
//     started once it has ended, nothing competing with it meanwhile.
// A recognition never sees its index change under it: the recognition worker
// read its copy before it started.

interface Running {
  done: Promise<RebuildOutcome>;
  listeners: Set<(p: IndexProgress) => void>;
  /** The last step said: a newcomer is told it at once. */
  last: IndexProgress | null;
}

/** The build this page has under way: one at a time. */
let running: Running | null = null;

function start(d: ExternalIndexDescriptor): Running {
  const r: Running = { done: Promise.resolve<RebuildOutcome>('failed'), listeners: new Set(), last: null };
  r.done = new Promise<RebuildOutcome>(resolve => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./theSessionBuildWorker.ts', import.meta.url), { type: 'module' });
    } catch (e) {
      console.warn('[recognition] TheSession index build not started', e);
      resolve('failed');
      return;
    }
    const end = (outcome: RebuildOutcome) => {
      worker.terminate();
      if (running === r) running = null;
      // The lists of names read again (indexTunes): the copy may be the new one.
      if (outcome === 'built') noteTuneIndexCached();
      resolve(outcome);
    };
    worker.onmessage = (e: MessageEvent<BuildWorkerResponse>) => {
      if (e.data.type === 'progress') {
        r.last = e.data.progress;
        for (const listener of r.listeners) listener(e.data.progress);
      } else {
        end(e.data.outcome);
      }
    };
    worker.onerror = (e: ErrorEvent) => {
      // Handled: a build that could not run says so in the console, not over
      // the page; the copy kept stands, built again later.
      e.preventDefault();
      console.warn('[recognition] TheSession index build stopped', e.message);
      end('failed');
    };
    worker.postMessage({ index: d } satisfies BuildWorkerRequest);
  });
  return r;
}

/**
 * TheSession's index made fresh: resolves once the build under way on this
 * page is over, or one started because the copy kept is due for a look, or at
 * once when it is not (or the device is offline: the copy kept will do).
 * `onProgress`: the build's steps, while it runs. Never rejects — whatever
 * happens, the copy kept is the one to use.
 */
export async function freshTheSessionIndex(d: ExternalIndexDescriptor, onProgress?: (p: IndexProgress) => void): Promise<RebuildOutcome | 'fresh'> {
  if (!running) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'fresh';
    if (!(await theSessionBuildDue(d).catch(() => false))) return 'fresh';
    running ??= start(d);
  }
  const r = running;
  if (onProgress) {
    r.listeners.add(onProgress);
    if (r.last) onProgress(r.last);
  }
  try {
    return await r.done;
  } finally {
    if (onProgress) r.listeners.delete(onProgress);
  }
}

/** When the app opens (main.ts): TheSession's index looked at once the page
 *  is drawn and idle, and visible — a tab opened in the background waits to be
 *  looked at. `state`: the user's, for the analyser's choice of indexes. */
export function initTheSessionRefresh(state: () => { modules?: Record<string, unknown> }): void {
  void afterBootIdle().then(visible).then(() => {
    if (!recognitionIndexesOf(state()).some(c => c.id === THESESSION_INDEX && c.on)) return;
    void freshTheSessionIndex(THESESSION_INDEX_DESCRIPTOR);
  });
}

function visible(): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState === 'visible') return Promise.resolve();
  return new Promise(resolve => {
    const on = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', on);
      resolve();
    };
    document.addEventListener('visibilitychange', on);
  });
}
