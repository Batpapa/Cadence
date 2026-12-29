import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  RequestTimeoutError, NetworkFailure, HttpError, DriveFullError, isNetworkError, networkTrouble, networkCause,
  describeFailure, failureCause, watchdog, timedFetch,
} from './networkRequest';
import { TuneFetchError, TuneUnavailableError } from './tuneFetchError';
import { t } from './i18nService';

// The one place that decides what counts as "the network" (2026-12-06): every
// screen words its failures through it, so a wrong answer here is a wrong
// message everywhere — a typo blamed on the connection, or the connection
// blamed on a typo.

const setOnline = (online: boolean) => vi.stubGlobal('navigator', { onLine: online });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('what counts as a network error', () => {
  it("is each engine's own words for a failed fetch", () => {
    setOnline(true);
    for (const m of ['Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed', 'The network connection was lost.']) {
      expect(isNetworkError(new TypeError(m))).toBe(true);
    }
  });

  it('is a timeout or a failure said no better, and one level down in a cause', () => {
    setOnline(true);
    expect(isNetworkError(new RequestTimeoutError())).toBe(true);
    expect(isNetworkError(new NetworkFailure())).toBe(true);
    expect(isNetworkError(new TuneFetchError('thesession:1', 'Kesh', new TypeError('Failed to fetch')))).toBe(true);
    // A body cut halfway, as Chrome and Firefox say it.
    expect(isNetworkError(new TypeError('network error'))).toBe(true);
    expect(isNetworkError(new TypeError('Error in body stream'))).toBe(true);
    // A piece of the app that could not be downloaded.
    expect(isNetworkError(Object.assign(new Error('Loading chunk src_store_ts failed.'), { name: 'ChunkLoadError' }))).toBe(true);
  });

  it('is not a cancel, an answer, a verdict on the tune, or a bug', () => {
    setOnline(true);
    expect(isNetworkError(new DOMException('Aborted', 'AbortError'))).toBe(false);
    expect(isNetworkError(new HttpError(404))).toBe(false);
    expect(isNetworkError(new TuneUnavailableError('thesession:5175'))).toBe(false);
    expect(isNetworkError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
  });

  it('says offline whenever the browser knows it, over any other trouble', () => {
    setOnline(false);
    expect(networkTrouble(new RequestTimeoutError())).toBe('offline');
    expect(networkTrouble(new TypeError('anything at all'))).toBe('offline');
    setOnline(true);
    expect(networkTrouble(new RequestTimeoutError())).toBe('timeout');
    expect(networkTrouble(new TypeError('Failed to fetch'))).toBe('unreachable');
    expect(networkTrouble(new HttpError(500))).toBe(null);
  });
});

describe('the words', () => {
  it('give a whole sentence for the network or a busy server, and the screen its own words otherwise', () => {
    setOnline(true);
    const own = (m: string) => `own: ${m}`;
    expect(describeFailure(new TypeError('Failed to fetch'), own)).toBe(t('common.network.unreachable'));
    expect(describeFailure(new RequestTimeoutError(), own)).toBe(t('common.network.timeout'));
    expect(describeFailure(new HttpError(503), own)).toBe(t('common.network.serverBusy', { status: 503 }));
    // Any other HTTP answer in words, never its internal message.
    expect(describeFailure(new HttpError(403, 'upload failed: 403'), own)).toBe(`own: ${t('common.network.cause.httpStatus', { status: 403 })}`);
    expect(describeFailure(new Error('gone'), own)).toBe('own: gone');
    expect(describeFailure(new DriveFullError(), own)).toBe(t('common.drive.full'));
    expect(failureCause(new DriveFullError())).toBe(t('common.drive.cause.full'));
    setOnline(false);
    expect(describeFailure(new TypeError('Failed to fetch'), own)).toBe(t('common.network.offline'));
  });

  it('give a short cause for a message that already says what failed, or nothing', () => {
    setOnline(true);
    expect(networkCause(new RequestTimeoutError())).toBe(t('common.network.cause.timeout'));
    // Too many requests said as such, with no code (Drive and GitHub say it with a 403).
    expect(networkCause(new HttpError(429))).toBe(t('common.network.cause.rateLimited'));
    expect(describeFailure(new HttpError(429), m => m)).toBe(t('common.network.rateLimited'));
    expect(networkCause(new HttpError(404))).toBe(null);
    expect(networkCause(new Error('bug'))).toBe(null);
  });
});

describe('watchdog', () => {
  it('fires after its budget, is pushed back by progress, and can be stopped', () => {
    vi.useFakeTimers();
    const fire = vi.fn();
    const dog = watchdog(1000, fire);
    vi.advanceTimersByTime(900);
    dog.touch();
    vi.advanceTimersByTime(900);
    expect(fire).not.toHaveBeenCalled();
    dog.touch(200);
    vi.advanceTimersByTime(250);
    expect(fire).toHaveBeenCalledOnce();
    expect(dog.fired).toBe(true);
    const quiet = vi.fn();
    watchdog(100, quiet).stop();
    vi.advanceTimersByTime(500);
    expect(quiet).not.toHaveBeenCalled();
  });
});

describe('timedFetch', () => {
  it('refuses at once when the device is known offline, without fetching', async () => {
    setOnline(false);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(timedFetch('https://x.test', { timeoutMs: 1000 }, r => r.text())).rejects.toBeInstanceOf(NetworkFailure);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('turns a server that never answers into a timeout, not a cancel', async () => {
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    await expect(timedFetch('https://x.test', { timeoutMs: 20 }, r => r.text())).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it("keeps the caller's own cancel a cancel", async () => {
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const ctrl = new AbortController();
    const done = timedFetch('https://x.test', { timeoutMs: 5000, signal: ctrl.signal }, r => r.text());
    ctrl.abort();
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reads the answer inside the budget', async () => {
    vi.stubGlobal('fetch', async () => new Response('ok'));
    await expect(timedFetch('https://x.test', { timeoutMs: 1000 }, r => r.text())).resolves.toBe('ok');
  });
});
