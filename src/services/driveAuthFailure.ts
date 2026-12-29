// ── "No usable token": the one Drive failure that is not one ─────────────────
// Apart from driveService so that the places which tell it apart (the cloud,
// the attachments' backlog, the removal of a recording) need nothing else of
// it — nor do the tests that stand a fake Drive in for it.

/** Thrown when a token is needed but this particular path may not raise a
 *  window (the tab is being hidden, or an automatic prompt was already
 *  declined). Not an error to report — the cloud button turns red, and a click
 *  on it is what asks again. */
export const NEEDS_AUTH = 'needs_auth';
/** Thrown when a token *was* asked for and the attempt failed — window blocked,
 *  closed, denied, timed out. Distinct from a network error, because it is the
 *  one that must stop the automatic paths from asking on a loop. */
export const AUTH_FAILED = 'auth_failed';

/** No usable token (NEEDS_AUTH or AUTH_FAILED): nothing went wrong with the
 *  data or the network, it waits for a click. */
export function isDriveAuthFailure(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return msg === NEEDS_AUTH || msg.startsWith(AUTH_FAILED);
}
