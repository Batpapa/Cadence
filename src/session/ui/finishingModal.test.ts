import { describe, it, expect, vi } from 'vitest';
import type { FinishingStep } from '../finishingSteps';

// What the end of an analysis shows (2026-12-13, the user): every step, and on
// its right how far it is while in hand (when that can be told), then how long
// it took once done — nothing under a second. The last bounds' tunes as the
// progress of the recognition's end.
// Nothing to press.

vi.mock('../../services/i18nService', () => ({
  t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
}));
vi.mock('../../components/modal', () => ({ showModal: () => {}, closeModalOf: () => {} }));

const step = (key: FinishingStep['key'], status: FinishingStep['status'], ratio: number | null = null, seconds: number | null = null): FinishingStep => ({
  key, status, ratio, seconds,
});

describe('the end of an analysis, as the modal shows it', () => {
  it('shows how far the step in hand is, how long a done one took, nothing for a step to come', async () => {
    const { finishingView } = await import('./finishingModal');
    const rows = finishingView({
      steps: [step('check', 'done', null, 6.4), step('repair', 'current', 0.404), step('save', 'todo')],
      aligning: null,
    });
    expect(rows).toEqual([
      { key: 'check', status: 'done', label: 'sessions.finishing.step.check', right: 'sessions.finishing.seconds {"n":6}' },
      { key: 'repair', status: 'current', label: 'sessions.finishing.step.repair', right: 'sessions.finishing.percent {"n":40}' },
      { key: 'save', status: 'todo', label: 'sessions.finishing.step.save', right: null },
    ]);
  });

  it('shows no time for a step under a second, and nothing for a step whose progress is not known', async () => {
    const { finishingView } = await import('./finishingModal');
    const rows = finishingView({ steps: [step('last', 'done', null, 0.9), step('write', 'current')], aligning: null });
    expect(rows.map(r => r.right)).toEqual([null, null]);
  });

  it('counts the last bounds as the end of the recognition: the tunes done and the share of the one in hand', async () => {
    const { finishingView } = await import('./finishingModal');
    const [row] = finishingView({ steps: [step('last', 'current')], aligning: { index: 2, total: 4, ratio: 0.5 } });
    expect(row).toEqual({ key: 'last', status: 'current', label: 'sessions.finishing.step.last', right: 'sessions.finishing.percent {"n":38}' });
    const [over] = finishingView({ steps: [step('last', 'current')], aligning: { index: 2, total: 2, ratio: 1.2 } });
    expect(over!.right).toBe('sessions.finishing.percent {"n":100}');
  });
});
