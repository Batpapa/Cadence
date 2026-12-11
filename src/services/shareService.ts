import { SCRAPER_BASE as BASE, SCRAPER_WAKE_MS, markScraperServerWarm } from './scraperServerStatus';
import { HttpError, NetworkFailure, RequestTimeoutError, describeFailure, fetchWithin, isOffline, readBlobWithStall, readJson, timedFetch, watchdog } from './networkRequest';
import { t } from './i18nService';
import { NewerVersionError } from './updateRequired';

export interface ShareUploadResult {
  key: string;
  secondsRemaining: number;
}

/** The share server has no fixed cap since 2026-11-15: it takes what fits on
 *  its disk, and an item that does not fit yet waits its turn in a queue
 *  (everything stored expires within 10 minutes). Only an item larger than
 *  the store could EVER hold is refused, with that figure. */
export class ShareTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super('share_too_large');
  }
}

export interface ShareCapacity {
  /** What would fit right now. */
  availableBytes: number;
  /** The most that could ever fit, once everything stored has expired. Null
   *  from a server older than the queue. */
  maxBytes: number | null;
}

/** No key with this code on the server: mistyped, or past its 10 minutes.
 *  Its own class so each screen says it in the user's language — it was a
 *  French sentence written here, shown as is in the English app too. */
export class ShareNotFoundError extends Error {
  constructor() { super('share_not_found'); this.name = 'ShareNotFoundError'; }
}

/** How long the data may pause, once it flows, before the transfer counts as
 *  stalled (2026-12-06): a connection that stalls without dropping used to
 *  leave « Envoi x/y » on screen for ever. */
const SHARE_STALL_MS = 60_000;

/** Room on the share server, asked before a package is offered for sending. */
export async function getShareCapacity(): Promise<ShareCapacity> {
  const res = await fetchWithin(`${BASE}/share/capacity`, SCRAPER_WAKE_MS);
  if (!res.ok) throw new HttpError(res.status);
  const json = await readJson(res) as { availableBytes: number; maxBytes?: number };
  markScraperServerWarm();
  return { availableBytes: json.availableBytes, maxBytes: json.maxBytes ?? null };
}

export interface UploadShareOptions {
  /** How much of the body has gone. */
  onProgress?: (sent: number, total: number) => void;
  /** Waiting for room: this many items are ahead, this one included. */
  onWaiting?: (position: number) => void;
  /** Cancels the wait or the upload; the promise rejects with an AbortError. */
  signal?: AbortSignal;
}

/** How often a waiting ticket is asked about — well inside the server's 60 s
 *  after which an unasked ticket is dropped. */
const TICKET_POLL_MS = 4000;

interface TicketAnswer { ticket: string; status: 'ready' | 'waiting'; position?: number }

/** One small exchange with the ticket queue, bounded like the rest. */
async function ask(url: string, init: RequestInit, signal?: AbortSignal): Promise<{ status: number; ok: boolean; json: Record<string, unknown> }> {
  return timedFetch(url, { timeoutMs: SCRAPER_WAKE_MS, signal, init }, async res => ({
    status: res.status,
    ok: res.ok,
    // An answer that says it went well must be JSON: a Wi-Fi login page in the
    // server's place read as {} and queued « position 1 » for good (the third
    // reviewer, 2026-12-06). An error's body may be anything — its status speaks.
    json: (res.ok ? await readJson(res) : await res.json().catch(() => ({}))) as Record<string, unknown>,
  }));
}

function abortError(): Error {
  return new DOMException('Aborted', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A ticket for `size` bytes, once it is granted. Null when the server
 *  predates the queue (no /share/ticket route): the upload then goes straight
 *  in, as it always did.
 *  LEGACY until 2027-05-16 — a share server without the queue, replaced 2026-11-16 (b3e0255): the 404 → null fallback (the server's ticketless path lives in irishtuneinfo-scraper-api, with the same date). */
async function takeTicket(size: number, options: UploadShareOptions): Promise<string | null> {
  const { signal, onWaiting } = options;
  let res = await ask(`${BASE}/share/ticket?size=${size}`, { method: 'POST' }, signal);
  if (res.status === 404) return null;
  for (;;) {
    if (res.status === 413) throw new ShareTooLargeError((res.json as { maxBytes?: number }).maxBytes ?? 0);
    // The status, never the server's own English message (2026-12-06).
    if (!res.ok) throw new HttpError(res.status);
    markScraperServerWarm();
    const answer = res.json as unknown as TicketAnswer;
    if (answer.status === 'ready') return answer.ticket;
    onWaiting?.(answer.position ?? 1);
    try {
      await sleep(TICKET_POLL_MS, signal);
    } catch (e) {
      // Given back, so the room it may be about to get goes to the next one.
      void fetch(`${BASE}/share/ticket/${encodeURIComponent(answer.ticket)}`, { method: 'DELETE' }).catch(() => {});
      throw e;
    }
    res = await ask(`${BASE}/share/ticket/${encodeURIComponent(answer.ticket)}`, {}, signal);
    // Lapsed — the server restarted, or the phone slept past a minute: a new
    // ticket, at the back of the queue.
    if (res.status === 404) res = await ask(`${BASE}/share/ticket?size=${size}`, { method: 'POST' }, signal);
  }
}

/** Sends one item, raw. XMLHttpRequest rather than fetch for the one thing
 *  fetch cannot do: say how much of the body has gone — a 3-hour recording
 *  from a phone takes minutes. The size goes in the URL too, for a proxy that
 *  would drop Content-Length: the server checks it before reading anything. */
function send(body: Blob, ticket: string | null, options: UploadShareOptions): Promise<ShareUploadResult> {
  const { onProgress, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    if (isOffline()) { reject(new NetworkFailure('offline')); return; }
    const xhr = new XMLHttpRequest();
    // Re-armed by every sign of progress: a transfer that stalls ends as a
    // timeout, told apart from the user's own cancel (2026-12-06).
    let timedOut = false;
    const dog = watchdog(SCRAPER_WAKE_MS, () => { timedOut = true; xhr.abort(); });
    const query = `size=${body.size}` + (ticket ? `&ticket=${encodeURIComponent(ticket)}` : '');
    xhr.open('POST', `${BASE}/share/upload?${query}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => { dog.touch(SHARE_STALL_MS); onProgress?.(e.loaded, e.lengthComputable ? e.total : body.size); };
    // The body is sent: now the server stores it, which may take a moment.
    xhr.upload.onload = () => dog.touch(SCRAPER_WAKE_MS);
    xhr.onprogress = () => dog.touch(SHARE_STALL_MS);
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.onloadend = () => { dog.stop(); signal?.removeEventListener('abort', onAbort); };
    xhr.onload = () => {
      let json: { key?: string; secondsRemaining?: number; message?: string } = {};
      try { json = JSON.parse(xhr.responseText); } catch { /* not JSON: said by its status below */ }
      if (xhr.status >= 200 && xhr.status < 300 && json.key) {
        markScraperServerWarm();
        resolve({ key: json.key, secondsRemaining: json.secondsRemaining ?? 0 });
      } else if (xhr.status >= 200 && xhr.status < 300) {
        // « Went well » with no key: a Wi-Fi login page answered in the
        // server's place — the network, not « erreur 200 » (the tester).
        reject(new NetworkFailure('not_the_server'));
      } else {
        reject(new HttpError(xhr.status));
      }
    };
    xhr.onerror = () => reject(new NetworkFailure());
    xhr.onabort = () => reject(timedOut ? new RequestTimeoutError() : abortError());
    xhr.send(body);
  });
}

/** Takes a place in the queue, waits for its turn, then sends. */
export async function uploadShare(content: string | Blob, options: UploadShareOptions = {}): Promise<ShareUploadResult> {
  const body = typeof content === 'string' ? new Blob([content]) : content;
  const ticket = await takeTicket(body.size, options);
  return send(body, ticket, options);
}

export function isAbortError(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

/** A shared item as it was sent (a package, attachments or audio included).
 *  Bounded: the server's wake-up for the answer, then a stall budget while the
 *  body comes down (2026-12-06). */
export async function downloadShareBlob(key: string): Promise<Blob> {
  if (isOffline()) throw new NetworkFailure('offline');
  const ctrl = new AbortController();
  const dog = watchdog(SCRAPER_WAKE_MS, () => ctrl.abort());
  try {
    const res = await fetch(`${BASE}/share/${encodeURIComponent(key.toUpperCase())}`, { signal: ctrl.signal });
    if (res.status === 404) throw new ShareNotFoundError();
    if (!res.ok) throw new HttpError(res.status);
    // The server sends octet-stream; a page in its place is a Wi-Fi login page
    // answering for it (« Invalid file », the tester, 2026-12-06): the network.
    if ((res.headers.get('content-type') ?? '').startsWith('text/html')) throw new NetworkFailure('not_the_server');
    markScraperServerWarm();
    dog.touch(SHARE_STALL_MS);
    return await readBlobWithStall(res, dog);
  } catch (e) {
    if (dog.fired) throw new RequestTimeoutError();
    throw e;
  } finally {
    dog.stop();
  }
}

/** What a failed share or share-key import says, the same on every screen
 *  (2026-12-06): an unknown key in the user's language, the network in its
 *  own words, anything else as before. */
export function shareFailure(e: unknown): string {
  if (e instanceof ShareNotFoundError) return t('share.notFound');
  if (e instanceof NewerVersionError) return t('updateRequired.newerShare');
  return describeFailure(e, message => t('theSession.error', { message }));
}
