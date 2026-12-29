// ── The network failures' own types, with nothing around them ───────────────
// Apart from networkRequest.ts (which words them, through i18nService) so that
// a worker can throw and recognise them too — the recognition worker
// downloading TheSession's index (2026-12-06) — without pulling the
// translations in. Re-exported by networkRequest.ts, where the app takes them.

/** No answer within the budget. Deliberately NOT an AbortError: every
 *  `isAbortError` call site reads AbortError as "the user cancelled", and a
 *  timeout read that way would vanish without a word. */
export class RequestTimeoutError extends Error {
  constructor(message = 'request_timeout') { super(message); this.name = 'RequestTimeoutError'; }
}

/** The connection failed under an API that says nothing more (an XHR's
 *  `onerror`), or the device was known to be offline before trying. */
export class NetworkFailure extends Error {
  constructor(message = 'network_error') { super(message); this.name = 'NetworkFailure'; }
}

/** A server answered, with this status. The message is kept as each caller
 *  wrote it ("TheSession fetch failed: 404"), so logs read as before. */
export class HttpError extends Error {
  constructor(readonly status: number, message = `HTTP ${status}`) { super(message); this.name = 'HttpError'; }
}

/** The Google account has no room left for what was sent (Drive's 403
 *  storageQuotaExceeded). Trying again cannot help before some is made. */
export class DriveFullError extends HttpError {
  constructor() { super(403, 'drive_full'); this.name = 'DriveFullError'; }
}

/** This device has no room for a file Drive sent: it came down whole, and could
 *  not be kept. The bytes are here for one use — playing what was just fetched
 *  needs no copy — and fetching them again before some room is made only spends
 *  the network. */
export class DeviceFullError extends Error {
  constructor(readonly blob: Blob) { super('device_full'); this.name = 'DeviceFullError'; }
}

/** What each engine says when fetch itself fails: Chrome "Failed to fetch",
 *  Firefox "NetworkError when attempting to fetch resource.", Safari "Load
 *  failed" and its older wordings. A TypeError saying anything else is a bug,
 *  not the network — unless the device is offline. */
// Also what a body cut halfway says: Chrome and the Android WebView « network
// error » (with a space), Firefox « Error in body stream ».
export const FETCH_FAILURE = /failed to fetch|networkerror|network error|error in body stream|load failed|network connection was lost|internet connection appears to be offline|could not connect to the server|hostname could not be found|request timed out/i;
