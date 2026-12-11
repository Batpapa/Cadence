import { render } from 'preact';
import { signal, type Signal } from '@preact/signals';
import { t } from '../../services/i18nService';
import { showModal, closeModalOf } from '../../components/modal';
import { tuneName } from './tuneNames';

// ── The end of an analysis, when it takes a while ────────────────────────────
// Stopping a recording or finishing an import saves it, and first waits for
// the bounds still being put on their passes (boundSuggest.ts) — a second or
// two each, more on a phone. Past FINISHING_DELAY_MS of that, a modal says so
// and closes on its own once it is done (2026-11-01, the user: "ça poussera
// les gens à attendre"). Under it, nothing: a stop that takes a second needs
// no announcement.
//
// Since 2026-12-11 (the user, on the mockup of that day) there is no time
// limit to the wait any more: the modal shows which tune is being worked out,
// of how many, and how far its work is — a real stall shows as a bar that no
// longer moves — and whoever waits decides: « Passer » lets that tune go
// (it keeps the recognition's bounds, which the bound editor refines on
// opening anyway) and goes on with the next, « Tout passer » lets everything
// left go and saves at once.

/** The tune being put on its passes at the end of an analysis. */
export interface FinishingTune {
  /** Its rank among the tunes of this end, and how many those are in all:
   *  done, in hand and waiting. */
  index: number;
  total: number;
  /** What names it (tuneNames.ts) — null when the decoder has revised it
   *  since it was asked for. */
  tune: { tuneId: string; title?: string } | null;
  /** How far its work is, 0 to 1. */
  ratio: number;
  /** Lets this one go, and goes on with the next. */
  skip: () => void;
  /** Lets go of it and of everything after it: the analysis is saved now. */
  skipAll: () => void;
}

/** What the end of an analysis is doing: a tune being put on its passes, or
 *  null — only saving. */
export interface FinishingState { aligning: FinishingTune | null }

const FINISHING_DELAY_MS = 2000;

/** What the modal says and offers, from the state. « Passer » alone on the
 *  last tune: letting it go is letting everything go. Nothing to press while
 *  it is only saving. */
export function finishingView(state: FinishingState): {
  line: string;
  tune: { name: string; percent: string; ratio: number } | null;
  buttons: Array<'skipAll' | 'skip'>;
} {
  const a = state.aligning;
  if (!a) return { line: t('sessions.finishing.saving'), tune: null, buttons: [] };
  const ratio = Math.min(1, Math.max(0, a.ratio));
  return {
    line: t('sessions.finishing.aligning', { i: a.index, n: a.total }),
    tune: {
      name: a.tune ? tuneName(a.tune).text : '',
      percent: t('sessions.finishing.percent', { n: Math.round(ratio * 100) }),
      ratio,
    },
    buttons: a.index < a.total ? ['skipAll', 'skip'] : ['skip'],
  };
}

function FinishingBody({ state }: { state: Signal<FinishingState> }) {
  const a = state.value.aligning;
  const view = finishingView(state.value);
  return (
    <div>
      <div class="flex items-center gap-3 text-sm text-muted">
        <span class="shrink-0 w-4 h-4 rounded-full border-2 border-accent border-t-transparent animate-spin" />
        <span>{view.line}</span>
      </div>
      {view.tune && (
        <>
          <div class="flex justify-between gap-2 ml-7 mt-2.5 mb-1.5 text-[13px] text-primary">
            <span class="min-w-0 truncate">{view.tune.name}</span>
            <span class="shrink-0 text-dim tabular-nums">{view.tune.percent}</span>
          </div>
          <div class="ml-7 h-1.5 rounded-full bg-elevated overflow-hidden">
            <div class="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${view.tune.ratio * 100}%` }} />
          </div>
        </>
      )}
      {a && view.buttons.length > 0 && (
        <div class="flex justify-end gap-2 mt-4">
          {view.buttons.map(b => (
            <button key={b} class="btn-outline" onClick={b === 'skip' ? a.skip : a.skipAll}>
              {t(b === 'skip' ? 'sessions.finishing.skip' : 'sessions.finishing.skipAll')}
            </button>
          ))}
        </div>
      )}
    </div>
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
  const state = signal<FinishingState>({ aligning: null });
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
        // analysis is saved whatever the modal does — its buttons only
        // shorten the wait. In the body rather than the footer: they come
        // and go with the state, and the footer's are set once.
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
