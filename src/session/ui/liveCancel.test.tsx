// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { LiveSession } from '../liveSession';

// Giving up a live that has recorded nothing yet, tapped twice.

vi.mock('../db', async orig => ({ ...await orig<object>(), listDraftSessions: async () => [] }));
vi.mock('./DetectionCard', () => ({ DetectionCard: () => null }));
Object.assign(window, { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

const { LiveSessionScreen } = await import('./LiveSession');
const { getContext, openEphemeralUser } = await import('../../store');
const { emptyState } = await import('../../services/migration');

it('keeps Cancel in its place, greyed, while the draft is erased', async () => {
  openEphemeralUser(Object.assign(emptyState(), { id: 'u' }), { view: 'sessions' });
  let phase = 'initializing';
  let callbacks: { onPhase?: (p: string) => void } = {};
  const live = {
    sessionId: 'x', analysisId: 'x', name: '', startedAt: 0, beganAt: 0, shownPauses: () => ({}), autoPaused: false, micLost: false, cardsUnreachable: 0, sourceKind: 'mic', windows: [], nameTemplate: null,
    look: { value: null }, getPhase: () => phase, getDetections: () => [], getElapsedMs: () => 0, getLevel: () => 0, getTunesets: () => [],
    setCallbacks: (c: typeof callbacks) => { callbacks = c; },
    // As the real one: the phase at once, then the database.
    cancel: vi.fn(() => { phase = 'stopping'; callbacks.onPhase!(phase); return new Promise<void>(() => { /* still erasing */ }); }),
    stop: vi.fn(async () => { throw new TypeError('no recorder'); }),
  };
  const host = document.createElement('div');
  document.body.append(host);
  await act(async () => { render(<LiveSessionScreen live={live as unknown as LiveSession} ctx={getContext()} onOpenCard={() => {}} />, host); });
  const button = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button.btn-ghost, button.btn-primary')).at(-1)!;
  expect([button().textContent, button().disabled]).toEqual(['Cancel', false]);
  await act(async () => { button().click(); });
  expect([button().textContent, button().disabled]).toEqual(['Cancel', true]);
  await act(async () => { button().click(); });
  expect(live.cancel).toHaveBeenCalledTimes(1);
  expect(live.stop).not.toHaveBeenCalled();
});
