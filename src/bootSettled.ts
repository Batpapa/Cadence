// ── When this page's boot has done its work with Drive ───────────────────────
// Settles once the boot reconciliation is over — Drive read and its copy
// applied or the question asked, the read failed, or there was nothing to read
// (Drive not connected, the device offline). Never rejects.
//
// What only makes sense after it, or would compete with it for the network and
// the token, waits on this instead of a fixed delay: until 2026-11-26 the launch
// pass of the recordings' uploads and the snapshots' sweep each waited 8 s, too
// long where there was nothing to wait for, too short on a slow phone whose
// reconciliation took longer than that.
//
// Set by main.ts's finishBoot, once per page. A page that never boots a user
// (the recovery screen, the standalone pages) never settles it, and what waits
// on it does not run there — none of it belongs there.

let settle!: () => void;

export const bootSettled: Promise<void> = new Promise(resolve => { settle = resolve; });

export function markBootSettled(): void {
  settle();
}

/** Once boot has settled AND the page has a quiet moment — for heavy work that
 *  can wait, which without Drive would otherwise start the moment the app is
 *  mounted: requestIdleCallback where the browser has it (its timeout only a
 *  ceiling, for a page that is never idle), the next task where it does not. */
export function afterBootIdle(): Promise<void> {
  return bootSettled.then(() => new Promise<void>(resolve => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 10_000 });
    else setTimeout(resolve, 0);
  }));
}

/** Once the page is visible — at once when it already is: a tab opened in the
 *  background waits to be looked at before it downloads anything for itself. */
export function whenVisible(): Promise<void> {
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
