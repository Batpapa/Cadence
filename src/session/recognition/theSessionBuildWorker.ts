import { initAbcContour, settingContour } from './abcContour';
import { rebuildTheSessionIndex, type RebuildOutcome } from './theSessionIndex';
import type { ContourMaker, IndexProgress } from './indexStore';
import type { ExternalIndexDescriptor } from './externalIndex';

// ── TheSession's index, built in the background (2026-12-18) ─────────────────
// A worker of its own (started by theSessionRebuild.ts), never the recognition
// worker nor the page: a build reads ~25 MB of JSON and makes the contours of
// what changed — measured on a PC for a weekly update, parsing ~55 ms, the
// index ~15 ms, ~500 contours 15-30 ms, writing it ~60 ms; a phone ten times
// that, and the whole index (~56 000 contours, ~1.4 s on a PC) when the reader
// changed — then writes ~34 MB to IndexedDB. Each is one synchronous stretch:
// on the page it would freeze the screen, in the recognition worker hold back
// a live recording's audio. On a thread of its own neither waits.
//
// One build at a time across the device's tabs: a Web Lock, which the browser
// lets go however the worker ends. A tab that finds another building waits
// for it, then finds its copy fresh (rebuildTheSessionIndex looks again under
// the lock) — so an import waiting in that tab starts on the new copy too.
// Without Web Locks (none on Safari before 15.4), two tabs may build at once:
// the same index, stored twice.

export interface BuildWorkerRequest { index: ExternalIndexDescriptor }
export type BuildWorkerResponse =
  | { type: 'progress'; progress: IndexProgress }
  | { type: 'done'; outcome: RebuildOutcome };

const LOCK = 'cadence-thesession-index-build';

const contours: ContourMaker = async () => {
  await initAbcContour();
  return settingContour;
};

const ctx = self as unknown as {
  postMessage(msg: BuildWorkerResponse): void;
  onmessage: ((e: MessageEvent<BuildWorkerRequest>) => void) | null;
};

ctx.onmessage = e => {
  const run = (): Promise<RebuildOutcome> =>
    rebuildTheSessionIndex(e.data.index, contours, progress => ctx.postMessage({ type: 'progress', progress }))
      .catch(() => 'failed' as const);
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  // (request's type wraps the callback's promise once more than it resolves to)
  const done = (locks ? locks.request(LOCK, () => run()) : run()) as Promise<RebuildOutcome>;
  void done.then(
    outcome => ctx.postMessage({ type: 'done', outcome }),
    () => ctx.postMessage({ type: 'done', outcome: 'failed' }),
  );
};
