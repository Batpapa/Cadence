import { describe, expect, it } from 'vitest';
import { isQuotaError } from './saveHealth';

describe('isQuotaError', () => {
  const named = (name: string, message = '') => Object.assign(new Error(message), { name });

  it('knows a full device however the browser says it', () => {
    expect(isQuotaError(named('QuotaExceededError'))).toBe(true);
    expect(isQuotaError(named('NS_ERROR_DOM_QUOTA_REACHED'))).toBe(true);
    // Wrapped by IndexedDB.
    expect(isQuotaError({ name: 'AbortError', inner: { name: 'QuotaExceededError' } })).toBe(true);
    expect(isQuotaError({ type: 'error', target: { error: { name: 'QuotaExceededError' } } })).toBe(true);
    // Said only in words.
    expect(isQuotaError(named('UnknownError', 'The current transaction exceeded its quota limitations.'))).toBe(true);
  });

  it('takes nothing else for it', () => {
    for (const e of [null, undefined, 'x', named('AbortError', 'aborted'), named('InvalidStateError')]) expect(isQuotaError(e)).toBe(false);
  });
});
