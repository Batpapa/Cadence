import { t } from '../services/i18nService';
import { abcSwingAtOpen, tuneCanSwing } from '../services/abcService';
import { appState } from '../store';
import {
  DEFAULT_TEMPO_PERCENT, MIN_TEMPO_PERCENT, MAX_TEMPO_PERCENT, TEMPO_STEP_PERCENT, abcTempoPercent, mkSwingButton
} from './abcPlaybackPrefs';
import type { PlaySettings } from './abcPlayer';
import { showTransposeModal } from './abcTransposeModal';
import { iconElement, MetronomeIcon, MinusIcon, PlusIcon, TuningForkIcon } from './icons';

// ── How an open score sounds: its speed, its click, its swing, its key ──────
// For as long as it is open: the preferences say where each starts, and
// nothing changed here is written back to them.

const TRANSPOSE_LIMIT = 12;

export interface PlaybackSettings {
  /** The row of controls. */
  el: HTMLElement;
  now: () => PlaySettings;
  /** The instrument read again from the preferences: hearing the change at
   *  once is the point of choosing one. */
  reloadInstrument: () => void;
  /** Another tune, or another metre: the swing offered where it has one. */
  updateSwing: () => void;
}

/** A group of three: down, the value, up. The value itself is a button and
 *  resets — a stepper you can only walk back one press at a time is the
 *  reason nobody ever returns to the written key. */
function mkStepper(titles: { down: string; up: string; reset: string }, onStep: (d: -1 | 1) => void, onReset: () => void) {
  const group = document.createElement('div');
  group.className = 'flex items-center rounded-lg border border-border bg-bg';
  const down = document.createElement('button');
  down.className = 'abc-tool-btn text-muted hover:text-primary';
  down.title = titles.down;
  down.setAttribute('aria-label', titles.down);
  down.appendChild(iconElement(MinusIcon, 14));
  const value = document.createElement('button');
  value.className = 'px-2 min-h-[2.25rem] text-xs font-medium tabular-nums text-primary cursor-pointer transition-colors hover:text-accent';
  value.title = titles.reset;
  const up = document.createElement('button');
  up.className = 'abc-tool-btn text-muted hover:text-primary';
  up.title = titles.up;
  up.setAttribute('aria-label', titles.up);
  up.appendChild(iconElement(PlusIcon, 14));
  down.onclick = () => { down.blur(); onStep(-1); };
  up.onclick = () => { up.blur(); onStep(1); };
  value.onclick = () => { value.blur(); onReset(); };
  group.append(down, value, up);
  return { group, value };
}

/** An on/off chip. Its state is in its colour and in `aria-pressed`, not in
 *  a tick: these are three switches in a row and a row of ticks reads as a
 *  list of things rather than as three independent answers. */
function mkToggleChip(icon: Element, title: string, initial: boolean, onChange: (on: boolean) => void) {
  const b = document.createElement('button');
  let on = initial;
  b.title = title;
  // Named for a screen reader even when the chip is an icon on its own —
  // and `aria-pressed` rather than a tick, because the row is three
  // independent switches and not a list of things.
  b.setAttribute('aria-label', title);
  const paint = () => {
    b.className = `abc-chip ${on ? 'abc-chip-on' : ''}`;
    b.setAttribute('aria-pressed', String(on));
  };
  b.appendChild(icon);
  paint();
  b.onclick = () => { b.blur(); on = !on; paint(); onChange(on); };
  return b;
}

export function mountPlaybackSettings(host: {
  initialTranspose: number | undefined;
  /** The ABC of the tune on screen. */
  tune: () => string;
  /** The sound is to be made again. */
  onChange: () => void;
  /** The key: the stave moves as well as the sound. */
  onTranspose: (semitones: number) => void;
}): PlaybackSettings {
  let program: number | undefined = appState.value.abcInstrument;

  // The rest of the row: the key, the speed, the click and the swing, in the
  // app's own language. All of it has been one option away in abcjs since
  // the beginning and none of it was ever asked for.
  const practiceRow = document.createElement('div');
  practiceRow.className = 'flex items-center gap-1.5 flex-wrap';
  practiceRow.dataset.tour = 'abc-practice';

  // ── Transposition ──
  // Never stored: it belongs to the READING, not to the reader — a whistle
  // player in D does not want every score they open shifted for the one tune
  // they were reading in B flat. It starts at zero on every opening — save
  // where the opening asks for a key: a detection's, the one it was played in.
  let transpose = Math.max(-TRANSPOSE_LIMIT, Math.min(TRANSPOSE_LIMIT, Math.round(host.initialTranspose ?? 0)));
  // One round button that opens a dialog, as the analyser's pitch control did
  // until 2026-11-07 — the user's call, and for the same reason it was built
  // that way there: a "− value +" stepper inline is about
  // three times the width of a button in a bar that is already full, and the
  // room a dialog buys is what lets the question be asked in words.
  //
  // Icon at rest, its own value once set. A colour change alone would say
  // "something is on" without saying what, which is the whole failure this
  // shape exists to avoid.
  const transposeBtn = document.createElement('button');
  transposeBtn.className = 'abc-chip';
  // Opens a dialog of its own, which a walkthrough's veil would cover.
  transposeBtn.dataset.tour = 'abc-transpose';
  function updateTranspose(): void {
    transposeBtn.replaceChildren(iconElement(TuningForkIcon, 14));
    if (transpose !== 0) {
      const v = document.createElement('span');
      v.className = 'font-mono tabular-nums';
      v.textContent = transpose > 0 ? `+${transpose}` : String(transpose);
      transposeBtn.appendChild(v);
    }
    transposeBtn.classList.toggle('abc-chip-on', transpose !== 0);
    transposeBtn.title = t('fileViewer.abc.transpose');
    transposeBtn.setAttribute('aria-label', t('fileViewer.abc.transpose'));
  }
  updateTranspose();
  transposeBtn.onclick = () => {
    transposeBtn.blur();
    showTransposeModal(transpose, TRANSPOSE_LIMIT, (next) => {
      if (next === transpose) return;
      transpose = next;
      updateTranspose();
      host.onTranspose(transpose);
    });
  };

  // ── Speed ──
  // A percentage of the tune's written tempo. A change is heard at once, at
  // the same note: the player rebuilds the tune at the new speed.
  // Read ONCE, when the score opens, and never again. The setting is "how
  // fast a score starts", so changing it must leave the score already open
  // exactly as it is — including a speed the user has since dialled in here.
  let tempoPercent = abcTempoPercent();
  const tempoStepper = mkStepper(
    { down: t('fileViewer.abc.slower'), up: t('fileViewer.abc.faster'), reset: t('fileViewer.abc.prefs.speed') },
    (d) => {
      // A percentage OF THE WRITTEN TEMPO, five points a press. It was a BPM
      // stepper for a few hours and the user asked for the percentage back:
      // "half speed" and "three-quarter speed" are how this music is
      // practised, and they are the same instruction whatever the tune is
      // written at — 95 BPM means nothing without knowing the tune.
      const next = Math.max(MIN_TEMPO_PERCENT, Math.min(MAX_TEMPO_PERCENT, tempoPercent + d * TEMPO_STEP_PERCENT));
      if (next === tempoPercent) return;
      tempoPercent = next;
      updateTempo();
      host.onChange();
    },
    () => {
      if (tempoPercent === DEFAULT_TEMPO_PERCENT) return;
      tempoPercent = DEFAULT_TEMPO_PERCENT;
      updateTempo();
      host.onChange();
    },
  );
  function updateTempo(): void {
    tempoStepper.value.textContent = `${tempoPercent} %`;
    tempoStepper.value.classList.toggle('text-accent', tempoPercent !== DEFAULT_TEMPO_PERCENT);
    tempoStepper.value.classList.toggle('text-primary', tempoPercent === DEFAULT_TEMPO_PERCENT);
  }
  updateTempo();

  // ── The click, and the swing ──
  // Neither is stored from here. The metronome starts off on every score
  // (the user's call): a click is something you put on for a passage you are
  // working out, not a way you like scores to sound — and one that came back
  // by itself on the next tune would be a small annoyance every time. The
  // swing starts where the preferences put it, for the same reason.
  let metronome = false;
  const metronomeChip = mkToggleChip(iconElement(MetronomeIcon, 14), t('fileViewer.abc.metronome'), metronome, (on) => {
    metronome = on;
    // The drum is baked into the audio buffer, so it takes a rebuild.
    host.onChange();
  });

  // abcjs does the work (its `addSwing`); all this chooses is the number.
  // The swing is the opening speed's kind, not the paper's (2026-10-22, a
  // tester's request): a reel swung for one tune went on swinging every
  // score opened after it. It starts from the preferences' setting, and the
  // button changes this score only.
  let swing = abcSwingAtOpen(appState.value);
  const swingBtn = mkSwingButton(swing, (v) => {
    swing = v;
    // Swing is applied when the note map is built, so it needs the buffer
    // rebuilt — same as the metronome.
    host.onChange();
  });
  const updateSwing = (): void => {
    // GONE, not greyed out, where the metre cannot swing (5/8, 3/2… — see
    // meterCanSwing): the control has nothing to offer there, and a
    // disabled chip is a question the reader has to answer before moving
    // on. It comes back by itself on a version that can.
    swingBtn.style.display = tuneCanSwing(host.tune()) ? '' : 'none';
  };
  updateSwing();

  // Order: what you change while playing first (speed), then the feel, then
  // the key — which is set once for a tune and then left alone.
  practiceRow.append(tempoStepper.group, metronomeChip, swingBtn, transposeBtn);

  return {
    el: practiceRow,
    now: () => ({ program, transpose, metronome, swing, tempoPercent }),
    reloadInstrument: () => { program = appState.value.abcInstrument; },
    updateSwing,
  };
}
