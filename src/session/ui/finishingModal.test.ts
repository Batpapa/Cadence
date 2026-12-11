import { describe, it, expect, vi } from 'vitest';
import type { FinishingTune } from './finishingModal';

// What the end of an analysis says and offers (2026-12-11, the user's
// mockup): the tune in hand, of how many, its name and how far its work is;
// « Passer » and « Tout passer », « Passer » alone on the last tune; only the
// saving, with nothing to press, once no tune is left.

vi.mock('../../services/i18nService', () => ({
  t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
}));
vi.mock('./tuneNames', () => ({ tuneName: (d: { tuneId: string }) => ({ text: `name of ${d.tuneId}`, exact: true }) }));
vi.mock('../../components/modal', () => ({ showModal: () => {}, closeModalOf: () => {} }));

const tune = (index: number, total: number, ratio: number, named = true): FinishingTune => ({
  index, total, ratio, tune: named ? { tuneId: 'thesession:55' } : null, skip: () => {}, skipAll: () => {},
});

describe('the end of an analysis, as the modal shows it', () => {
  it('names the tune in hand, its rank and its share done', async () => {
    const { finishingView } = await import('./finishingModal');
    const v = finishingView({ aligning: tune(1, 3, 0.404) });
    expect(v.line).toBe('sessions.finishing.aligning {"i":1,"n":3}');
    expect(v.tune).toEqual({ name: 'name of thesession:55', percent: 'sessions.finishing.percent {"n":40}', ratio: 0.404 });
    expect(v.buttons).toEqual(['skipAll', 'skip']);
  });

  it('offers « Passer » alone on the last tune', async () => {
    const { finishingView } = await import('./finishingModal');
    expect(finishingView({ aligning: tune(3, 3, 0.85) }).buttons).toEqual(['skip']);
    expect(finishingView({ aligning: tune(1, 1, 0) }).buttons).toEqual(['skip']);
  });

  it('keeps the bar within its bounds, and goes without a name it no longer has', async () => {
    const { finishingView } = await import('./finishingModal');
    const v = finishingView({ aligning: tune(2, 2, 1.2, false) });
    expect(v.tune).toMatchObject({ name: '', ratio: 1, percent: 'sessions.finishing.percent {"n":100}' });
  });

  it('only says it is saving, with nothing to press, once no tune is left', async () => {
    const { finishingView } = await import('./finishingModal');
    expect(finishingView({ aligning: null })).toEqual({ line: 'sessions.finishing.saving', tune: null, buttons: [] });
  });
});
