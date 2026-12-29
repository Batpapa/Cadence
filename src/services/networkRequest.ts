import { t } from './i18nService';
import { NewerVersionError } from './updateRequired';
import { BadFileError } from './badFile';

// ── Network failures, told apart and told to the user (2026-12-06) ───────────
// The rule (the user, after an inventory found some twenty network failures
// that ended in silence, a wrong "not found", or a raw "Failed to fetch"):
// every network error is announced at the moment of the request, never passed
// over. Nothing is greyed in advance — the network can drop with the page on
// screen, and `navigator.onLine` is only to be believed when it says false (a
// bar's Wi-Fi without internet reads "online"). So the app reacts when the
// request fails, or at once when the browser already knows it is offline.
//
// This module only classifies and words; each screen still shows the words
// in its own place (a status line, a row, a dialog), as it already did for
// its other failures.

// The types themselves live in networkErrors.ts, which a worker can import.
import { RequestTimeoutError, NetworkFailure, HttpError, DriveFullError, DeviceFullError, FETCH_FAILURE } from './networkErrors';
export { RequestTimeoutError, NetworkFailure, HttpError, DriveFullError, DeviceFullError };

/** `navigator.onLine === false` only — the one answer of it worth trusting.
 *  No navigator (Node, in tests) counts as online. */
export function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isOwnNetworkError(e: unknown): boolean {
  if (e instanceof RequestTimeoutError || e instanceof NetworkFailure) return true;
  // A piece of the app itself that could not be downloaded (webpack's dynamic
  // import), seen offline on the first click of a page (the tester, 2026-12-06):
  // « Loading chunk … failed » is the network too.
  if (e instanceof Error && e.name === 'ChunkLoadError') return true;
  if (e instanceof TypeError) return FETCH_FAILURE.test(e.message) || isOffline();
  return false;
}

/** A failure of the connection itself — offline, no answer, the connection
 *  dropped — as opposed to a server's answer (HttpError), a cancel (an
 *  AbortError), or a verdict on the thing asked for (a 451, a 404, a refused
 *  file). Looks one level into `cause`, where a batch's labelled failure
 *  (TuneFetchError) keeps what really happened. */
export function isNetworkError(e: unknown): boolean {
  if (isOwnNetworkError(e)) return true;
  return e instanceof Error && isOwnNetworkError((e as { cause?: unknown }).cause);
}

export type NetworkTrouble = 'offline' | 'timeout' | 'unreachable';

/** Which network trouble, or null when it is not one. Offline wins whenever
 *  the browser knows it: it is the one the user can do something about. */
export function networkTrouble(e: unknown): NetworkTrouble | null {
  if (!isNetworkError(e)) return null;
  if (isOffline()) return 'offline';
  const own = isOwnNetworkError(e) ? e : (e as { cause?: unknown }).cause;
  return own instanceof RequestTimeoutError ? 'timeout' : 'unreachable';
}

/** A server that answered but could not serve: overloaded, waking, down. Said
 *  like the network, since it is no more the user's fault and as passing. */
function serverTrouble(e: unknown): number | null {
  const http = e instanceof HttpError ? e : (e instanceof Error && (e as { cause?: unknown }).cause instanceof HttpError ? (e as { cause: HttpError }).cause : null);
  return http && (http.status === 429 || http.status >= 500) ? http.status : null;
}

/** The trouble as a short lowercase cause, for a message that already says
 *  what failed: "Impossible de rafraîchir la partition : {cause}". Null when
 *  it is neither the network nor a server that could not serve. */
export function networkCause(e: unknown): string | null {
  const trouble = networkTrouble(e);
  if (trouble === 'offline') return t('common.network.cause.offline');
  if (trouble === 'timeout') return t('common.network.cause.timeout');
  if (trouble === 'unreachable') return t('common.network.cause.unreachable');
  const status = serverTrouble(e);
  // Too many requests said as such, without a code: Drive's and GitHub's own
  // say so with a 403 (2026-12-06), and a « 429 » nobody sent would mislead.
  if (status === 429) return t('common.network.cause.rateLimited');
  return status === null ? null : t('common.network.cause.serverBusy', { status });
}

/** The words for a failure where nothing else says what happened: a whole
 *  sentence for the network or a busy server, or a file from a newer Cadence
 *  (updateRequired.ts) or that cannot be imported at all (badFile.ts),
 *  otherwise `otherwise` with the failure's own message
 *  — each screen keeps its existing words for the rest. */
export function describeFailure(e: unknown, otherwise: (message: string) => string): string {
  if (e instanceof NewerVersionError) return t('updateRequired.newerFile');
  if (e instanceof DriveFullError) return t('common.drive.full');
  if (e instanceof BadFileError) return t(`common.badFile.${e.reason}`, { expected: e.expected });
  const trouble = networkTrouble(e);
  if (trouble === 'offline') return t('common.network.offline');
  if (trouble === 'timeout') return t('common.network.timeout');
  if (trouble === 'unreachable') return t('common.network.unreachable');
  const status = serverTrouble(e);
  if (status === 429) return t('common.network.rateLimited');
  if (status !== null) return t('common.network.serverBusy', { status });
  return otherwise(otherCause(e));
}

/** A response's status as the app should take it: GitHub refuses with a 403
 *  when its hourly limit is spent (x-ratelimit-remaining: 0) — a « try later »,
 *  taken as the 429 it means (2026-12-06), not as an unexpected answer. */
export function effectiveStatus(res: Response): number {
  return res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0' ? 429 : res.status;
}

/** A JSON answer, read — or, when what came back is no JSON at all, a failure
 *  of the network: a Wi-Fi login page (a bar's, a train's) answers 200 with
 *  its own HTML in the server's place, and « Unexpected token '<' » reached
 *  the screen (the tester, 2026-12-06). */
export async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw new NetworkFailure('not_json'); }
}

/** The short cause of any failure, for a message that already says what
 *  failed: the network's or a busy server's words, else what `otherCause`
 *  gives. */
export function failureCause(e: unknown): string {
  return networkCause(e) ?? otherCause(e);
}

/** A failure that is neither the network nor a busy server: an HTTP answer in
 *  words (2026-12-06 — « upload failed: 403 » reached the user), anything else
 *  in its own. */
function otherCause(e: unknown): string {
  if (e instanceof DriveFullError) return t('common.drive.cause.full');
  if (e instanceof DeviceFullError) return t('common.device.cause.full');
  if (e instanceof HttpError) return t('common.network.cause.httpStatus', { status: e.status });
  return e instanceof Error ? e.message : String(e);
}

/** One timer, re-armed by progress: a budget for the first answer, then one
 *  for each pause in the data. `touch(ms)` re-arms it, with a new duration
 *  when given. */
export interface Watchdog {
  touch(ms?: number): void;
  stop(): void;
  readonly fired: boolean;
}

export function watchdog(ms: number, onFire: () => void): Watchdog {
  let budget = ms;
  let fired = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fired = true; onFire(); }, budget);
  };
  arm();
  return {
    // Stopped is for good: a late progress event must not re-arm it.
    touch(next?: number) { if (fired || stopped) return; if (next !== undefined) budget = next; arm(); },
    stop() { stopped = true; if (timer !== null) clearTimeout(timer); timer = null; },
    get fired() { return fired; },
  };
}

/** A fetch whose answer AND its reading (`read`) must come within
 *  `timeoutMs` — for small answers. Throws NetworkFailure at once when the
 *  device is known offline, RequestTimeoutError past the budget, and the
 *  caller's own AbortError unchanged. The caller's signal is followed by hand:
 *  AbortSignal.any is too recent for the older iPhones and WebViews. */
export async function timedFetch<T>(
  url: string,
  opts: { timeoutMs: number; signal?: AbortSignal; init?: RequestInit },
  read: (res: Response) => Promise<T>,
): Promise<T> {
  if (isOffline()) throw new NetworkFailure('offline');
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const dog = watchdog(opts.timeoutMs, () => ctrl.abort());
  try {
    const res = await fetch(url, { ...opts.init, signal: ctrl.signal });
    return await read(res);
  } catch (e) {
    if (dog.fired && !opts.signal?.aborted) throw new RequestTimeoutError();
    throw e;
  } finally {
    dog.stop();
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** After each request of a batch, before saying how far it got: ends it, with the AbortError of a cancelled
 *  request, once whoever asked is gone (lookupHooks.ts's useStopOnLeave). */
export function throwIfStopped(stop: AbortSignal | undefined): void {
  if (stop?.aborted) throw new DOMException('Aborted', 'AbortError');
}

/** Statuses whose Response may carry no body at all. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** A drop-in `fetch` for small answers (a JSON page from TheSession, the
 *  scraper…) whose whole exchange, body read in, must come within `timeoutMs`:
 *  the answer comes back already buffered, so reading it afterwards cannot
 *  stall. Errors as `timedFetch`. */
export function fetchWithin(url: string, timeoutMs: number, init?: RequestInit): Promise<Response> {
  return timedFetch(url, { timeoutMs, init }, async res => {
    const body = NULL_BODY.has(res.status) ? null : await res.arrayBuffer();
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  });
}

/** Above this, the parts read so far are folded into one Blob, so a long body
 *  never holds a million small arrays (as remoteFile.ts does). */
const FOLD_BYTES = 8 * 1024 * 1024;

/** A body read whole, `dog.touch()` on every chunk: a connection that stalls
 *  without dropping ends at the watchdog's budget instead of never. */
export async function readBlobWithStall(res: Response, dog: Watchdog): Promise<Blob> {
  const type = res.headers.get('content-type') ?? '';
  if (!res.body) return res.blob();
  const reader = res.body.getReader();
  const parts: BlobPart[] = [];
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    dog.touch();
    pending.push(value);
    pendingBytes += value.byteLength;
    if (pendingBytes >= FOLD_BYTES) { parts.push(new Blob(pending as BlobPart[])); pending = []; pendingBytes = 0; }
  }
  if (pending.length) parts.push(new Blob(pending as BlobPart[]));
  return new Blob(parts, { type });
}
