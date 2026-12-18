import type { ContourWorkerRequest, ContourWorkerResponse } from './contourWorker';

// ── Contours made on several cores at once (2026-12-18) ──────────────────────
// For the one build a recognition waits for — a device's very first
// TheSession index (theSessionIndex.ts's loadTheSessionIndex), every one of its
// ~56 000 contours to make. Measured on a Samsung Galaxy A22 (Android 13,
// Chrome), all of TheSession's settings: 8.9 s in one worker, 4.5 s in two,
// 3.7 s in four, 2.5 s in eight (each worker's WebAssembly ~20-60 ms to load).
// The contours are independent of one another: batches of settings go to
// whichever worker is free, so that one long tune does not hold the others
// back. A background build keeps to its one worker (theSessionBuildWorker.ts):
// it must leave the cores to a live recording.
//
// Started from the recognition worker: a worker starting workers, which an
// older browser may not do (no `Worker` in a worker's scope, or one that
// fails to start) — the caller then makes them itself, one after the other.

/** What a setting's contour is made from (abcContour.ts's settingContour). */
export interface ContourInput { abc: string; meter: string; mode: string; unit?: string }

/** Settings per message: small enough to share well and to say progress
 *  often (~0.1 s of work on that phone), large enough to cost little. */
const BATCH = 500;
/** No more workers than this, whatever the cores. */
const MAX_WORKERS = 8;
/** Below this many contours one worker does it as fast. */
const MIN_ITEMS = 2_000;
/** A pool that says nothing for this long is given up (a worker that never
 *  started, never answered): the caller makes the contours itself. */
const STALL_MS = 60_000;

/** How many workers a build of `count` contours should share them among:
 *  0 when it is not worth it, or not possible here. */
export function poolSize(count: number): number {
  if (count < MIN_ITEMS || typeof Worker !== 'function') return 0;
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(0, Math.min(cores, MAX_WORKERS, Math.ceil(count / BATCH)));
}

/** The contours of `items`, in their order, made by `size` workers;
 *  `onDone` with the count made so far. Rejects when a worker could not be
 *  started or failed — the caller then makes them itself. */
export function poolContours(items: ContourInput[], size: number, onDone?: (done: number) => void): Promise<(string | null)[]> {
  return new Promise((resolve, reject) => {
    const out: (string | null)[] = new Array<string | null>(items.length);
    const workers: Worker[] = [];
    let next = 0, done = 0, over = false;
    let timer = setTimeout(() => finish(new Error('contour workers silent')), STALL_MS);
    const finish = (err?: unknown) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      for (const w of workers) w.terminate();
      if (err === undefined) resolve(out); else reject(err);
    };
    const feed = (w: Worker) => {
      if (next >= items.length) return;
      const from = next;
      next = Math.min(items.length, next + BATCH);
      w.onmessage = (e: MessageEvent<ContourWorkerResponse>) => {
        if ('failed' in e.data) { finish(new Error(e.data.failed)); return; }
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error('contour workers silent')), STALL_MS);
        const made = e.data.contours;
        for (let i = 0; i < made.length; i++) out[from + i] = made[i] ?? null;
        done += made.length;
        onDone?.(done);
        if (done === items.length) finish();
        else feed(w);
      };
      w.postMessage({ items: items.slice(from, next) } satisfies ContourWorkerRequest);
    };
    try {
      for (let i = 0; i < size; i++) {
        const w = new Worker(new URL('./contourWorker.ts', import.meta.url), { type: 'module' });
        w.onerror = (e: ErrorEvent) => { e.preventDefault(); finish(new Error(e.message || 'contour worker failed')); };
        workers.push(w);
      }
    } catch (e) {
      finish(e);
      return;
    }
    if (items.length === 0) { finish(); return; }
    for (const w of workers) feed(w);
  });
}
