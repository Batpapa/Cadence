import { describe, it, expect } from 'vitest';
import { skippableTune, tuneFailureCause, TuneFetchError, TuneUnavailableError } from './tuneFetchError';
import { HttpError } from './networkRequest';
import { t } from './i18nService';

// A batch goes past a tune that is not to be had — 451 or, since 2026-12-06
// (the user), 404 — and still stops on the network.
describe('skippableTune', () => {
  it('goes past a 451 and a 404, wrapped or not', () => {
    expect(skippableTune(new TuneUnavailableError('thesession:78'), 78, 'Kesh')).toEqual({ id: 78, name: 'Kesh' });
    expect(skippableTune(new TuneFetchError('thesession:78', 'Kesh', new HttpError(404)), 78, 'Kesh'))
      .toEqual({ id: 78, name: 'Kesh', notFound: true });
  });

  it('does not go past the network or a busy server', () => {
    expect(skippableTune(new TuneFetchError('thesession:78', undefined, new TypeError('Failed to fetch')), 78, undefined)).toBeNull();
    expect(skippableTune(new HttpError(503), 78, undefined)).toBeNull();
  });
});

describe('tuneFailureCause', () => {
  it('words the source verdicts, never the raw message', () => {
    expect(tuneFailureCause(new TuneFetchError('thesession:78', undefined, new HttpError(404, 'TheSession fetch failed: 404'))))
      .toBe(t('common.tuneCause.notFound'));
    expect(tuneFailureCause(new TuneUnavailableError('thesession:78'))).toBe(t('common.tuneCause.unavailable'));
    expect(tuneFailureCause(new HttpError(403, 'TheSession fetch failed: 403')))
      .toBe(t('common.network.cause.httpStatus', { status: 403 }));
  });
});
