import { render } from 'preact';
import { signal, type Signal } from '@preact/signals';
import { t } from '../../services/i18nService';
import { showModal, closeModalOf } from '../../components/modal';
import { CheckIcon } from '../../components/icons';
import type { FinishingStep, FinishingStepKey } from '../finishingSteps';

// ── The end of an analysis, when it takes a while ────────────────────────────
// Stopping a recording or finishing an import saves it, and first waits for
// the bounds still being put on their passes (boundSuggest.ts) — a second or
// two each, more on a phone. Past FINISHING_DELAY_MS of that, a modal says so
// and closes on its own once it is done (2026-11-01, the user: "ça poussera
// les gens à attendre"). Under it, nothing: a stop that takes a second needs
// no announcement.
//
// Since 2026-12-11 (the user, on the mockup of that day) there is no time
// limit to the wait. On 2026-12-13 (the user) its « Passer » and « Tout
// passer » went (the bounds are put on their passes fast enough now), and it
// lists every step of the end (finishingSteps.ts), each with, on its right,
// how far it is while in hand, then how long it took — the last bounds' tunes
// as the progress of the recognition's end.

/** The bounds' work at the end of an analysis: the tune in hand, its rank
 *  among the tunes of this end and how many those are in all (done, in hand
 *  and waiting), how far its work is (0 to 1). */
export interface FinishingTune { index: number; total: number; ratio: number }

/** What the end of an analysis is doing: its steps, and the bounds' work
 *  during the recognition's end (its step's progress). */
export interface FinishingState { steps: FinishingStep[]; aligning: FinishingTune | null }

const FINISHING_DELAY_MS = 2000;

/** A step as the modal shows it: its words, and on its right how far it is
 *  (in hand, when that can be told) or how long it took (done, a second or
 *  more) — nothing else (2026-12-13, the user). */
export interface FinishingRow {
  key: FinishingStepKey;
  status: FinishingStep['status'];
  label: string;
  right: string | null;
}

const LABELS: Record<FinishingStepKey, string> = {
  last: 'sessions.finishing.step.last',
  check: 'sessions.finishing.step.check',
  repair: 'sessions.finishing.step.repair',
  copy: 'sessions.finishing.step.copy',
  write: 'sessions.finishing.step.write',
  drive: 'sessions.finishing.step.drive',
  save: 'sessions.finishing.step.save',
};

/** How far the bounds are, all their tunes as one: the tunes done, and the
 *  share of the one in hand. */
function boundsRatio(a: FinishingTune): number {
  return a.total > 0 ? (a.index - 1 + Math.min(1, Math.max(0, a.ratio))) / a.total : 0;
}

/** The modal's rows, from the state. */
export function finishingView(state: FinishingState): FinishingRow[] {
  return state.steps.map((s) => {
    const ratio = s.key === 'last' && s.status === 'current' && state.aligning ? boundsRatio(state.aligning) : s.ratio;
    let right: string | null = null;
    if (s.status === 'current' && ratio !== null) right = t('sessions.finishing.percent', { n: Math.round(Math.min(1, Math.max(0, ratio)) * 100) });
    if (s.status === 'done' && s.seconds !== null && s.seconds >= 1) right = t('sessions.finishing.seconds', { n: Math.round(s.seconds) });
    return { key: s.key, status: s.status, label: t(LABELS[s.key]), right };
  });
}

function FinishingBody({ state }: { state: Signal<FinishingState> }) {
  const rows = finishingView(state.value);
  return (
    <ul class="flex flex-col gap-2">
      {rows.map(row => (
        <li key={row.key} class={`flex items-center gap-3 text-sm ${row.status === 'current' ? 'text-primary' : row.status === 'done' ? 'text-muted' : 'text-dim'}`}>
          <span class="shrink-0 w-4 h-4 flex items-center justify-center">
            {row.status === 'done' && <span class="text-accent"><CheckIcon size={14} /></span>}
            {row.status === 'current' && <span class="w-4 h-4 rounded-full border-2 border-accent border-t-transparent animate-spin" />}
            {row.status === 'todo' && <span class="w-1.5 h-1.5 rounded-full bg-current" />}
          </span>
          <span class="min-w-0 flex-1">{row.label}</span>
          {row.right && <span class="shrink-0 text-dim tabular-nums text-[13px]">{row.right}</span>}
        </li>
      ))}
    </ul>
  );
}

const trackers = new WeakMap<object, (state: FinishingState | null) => void>();

/** The tracker of one engine — a live recording, an import — the same
 *  however often its screen is mounted again (it re-registers its callbacks
 *  each time): the modal it opened is the one it closes. */
export function finishingTrackerFor(engine: object): (state: FinishingState | null) => void {
  let tracker = trackers.get(engine);
  if (!tracker) { tracker = finishingTracker(); trackers.set(engine, tracker); }
  return tracker;
}

/** Follows the end of one analysis: handed every state, then null when it is
 *  over — the modal opens only if it is still going FINISHING_DELAY_MS after
 *  the first, and closes with the null. */
function finishingTracker(): (state: FinishingState | null) => void {
  const state = signal<FinishingState>({ steps: [], aligning: null });
  let timer: ReturnType<typeof setTimeout> | null = null;
  let body: HTMLElement | null = null;
  return (next) => {
    if (next) {
      state.value = next;
      if (timer || body) return;
      timer = setTimeout(() => {
        timer = null;
        body = document.createElement('div');
        render(<FinishingBody state={state} />, body);
        // Not to be dismissed: there is nothing to go back to, and the
        // analysis is saved whatever the modal does.
        showModal(t('sessions.finishing.title'), body, [], { dismissable: false });
      }, FINISHING_DELAY_MS);
      return;
    }
    if (timer) { clearTimeout(timer); timer = null; }
    if (body) {
      closeModalOf(body);
      render(null, body);
      body = null;
    }
  };
}
