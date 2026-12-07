import { describe, expect, it } from 'vitest';
import { indexProgressText } from './sessionUiShared';
import { setLanguage } from '../../services/i18nService';

// ── The loading line of a recognition, index by index (2026-12-07) ───────────
// Each downloaded index by the name its descriptor gives (externalIndex.ts):
// TheSession's as before, any other by its own.

describe('the loading line', () => {
  it('names the index it is about', () => {
    setLanguage('fr');
    expect(indexProgressText([{ phase: 'loading', index: 'TheSession' }])).toBe('Index TheSession : chargement…');
    expect(indexProgressText([{ phase: 'downloading', index: 'Bal (Bédou)', loadedBytes: 3 * 1048576 }])).toContain('Index Bal (Bédou) : ');
    expect(indexProgressText([{ phase: 'contours', index: 'Bal (Bédou)', done: 12, total: 207 }])).toContain('Index Bal (Bédou) : ');
    // The cards' own contours, as before.
    expect(indexProgressText([{ phase: 'contours', done: 1, total: 2 }])).toContain('Index Cartes : ');
    setLanguage('en');
  });
});
