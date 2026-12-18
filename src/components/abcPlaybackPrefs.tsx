import { render } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { AbcOpenMode, AbcPaper } from '../types';
import { focusIfDesktop } from '../services/device';
import { CustomSelect } from './customSelect';
import { SwingStraightIcon, SwingLightIcon, SwingMediumIcon, SwingStrongIcon } from './icons';
import { ExplainButton, ExplainText } from './ui';
import { t } from '../services/i18nService';
import {
  abcOpenMode, showAbcSyntaxCheck, suggestPlayedVersion, abcPaperSetting, ABC_PAPER_AUTO, abcSwingAtOpen,
  SWING_CHOICES, NO_SWING, stepSwingChoice, MIN_NOTE_PERCENTS, abcMinNotePercent,
} from '../services/abcService';
import { tapPlaysNote } from '../services/abcTapNote';
import { showModal, renderModalBody } from './modal';
import { appState, mutate } from '../store';

// ── Score playback preferences ───────────────────────────────────────────────
// The dialog reachable from any score's header, with what it shares with the
// viewer's transport: the speed bounds, the stored speed, the swing button.
// Out of fileViewer.ts since 2026-11-26; in Preact since 2026-12-18 (the user:
// "C'est pas en Preact ? Pourquoi ?"), drawn and behaving as before.

// General MIDI program numbers (0-indexed) for instruments relevant to Irish
// trad — GM happens to have dedicated Fiddle/Whistle/Banjo/Bagpipe patches.
const ABC_INSTRUMENTS = [
  { value: '',    labelKey: 'fileViewer.abc.instrument.default' },
  { value: '110', labelKey: 'fileViewer.abc.instrument.fiddle' },
  { value: '78',  labelKey: 'fileViewer.abc.instrument.whistle' },
  { value: '73',  labelKey: 'fileViewer.abc.instrument.flute' },
  { value: '21',  labelKey: 'fileViewer.abc.instrument.accordion' },
  { value: '105', labelKey: 'fileViewer.abc.instrument.banjo' },
  { value: '109', labelKey: 'fileViewer.abc.instrument.pipes' },
  { value: '25',  labelKey: 'fileViewer.abc.instrument.guitar' },
];

/** Score playback speed, as a percentage of what is written. The bounds are
 *  what abcjs will actually warp to without the audio falling apart, and the
 *  low end is the point of the setting: a tune you are learning is worth
 *  hearing at half speed. */
export const DEFAULT_TEMPO_PERCENT = 100;
export const MIN_TEMPO_PERCENT = 10;
export const MAX_TEMPO_PERCENT = 300;

/** What one press of the speed stepper is worth, in points of percentage —
 *  and the percentage is of the tune's own written tempo, which is how this
 *  music is practised ("take it at three-quarter speed"). It is also the unit
 *  `setWarp` takes, so nothing is converted on the way. */
export const TEMPO_STEP_PERCENT = 5;

export function abcTempoPercent(): number {
  const stored = appState.value.abcTempoPercent;
  if (typeof stored !== 'number' || !Number.isFinite(stored)) return DEFAULT_TEMPO_PERCENT;
  return Math.max(MIN_TEMPO_PERCENT, Math.min(MAX_TEMPO_PERCENT, Math.round(stored)));
}

/** One glyph per entry of SWING_CHOICES, in its order: the gauge's level is
 *  the index. */
const SWING_GLYPHS = [SwingStraightIcon, SwingLightIcon, SwingMediumIcon, SwingStrongIcon];

/** The swing button: four settings cycled by one press each, drawn as a rhythm
 *  and a gauge rather than named — the name ("swing moyen") was wider than the
 *  transport beside it. The NAME is still there, in the tooltip and for a
 *  screen reader.
 *
 *  Right-click walks BACK through them, so a cycle of four is never three
 *  presses away from the one you wanted. `contextmenu` rather than a long
 *  press: this is a pointer affordance, and on a touch screen a fifth press
 *  simply comes round again.
 *
 *  The same button in the viewer's transport (`mkSwingButton`) and in the
 *  playback preferences (the user's call, 2026-10-22: the setting is chosen
 *  the way it is seen, not from a list). `onStep` says which way it went. */
function SwingButton({ value, onStep }: { value: number; onStep: (d: 1 | -1) => void }) {
  const i = Math.max(0, SWING_CHOICES.findIndex(c => c.value === value));
  const Glyph = SWING_GLYPHS[i] ?? SwingStraightIcon;
  const label = `${t('fileViewer.abc.swing')} · ${t(SWING_CHOICES[i]!.labelKey)}`;
  return (
    <button
      type="button"
      class={`abc-chip${value !== NO_SWING ? ' abc-chip-on' : ''}`}
      title={label}
      aria-label={label}
      onClick={(e) => { (e.currentTarget as HTMLButtonElement).blur(); onStep(1); }}
      onContextMenu={(e) => { e.preventDefault(); (e.currentTarget as HTMLButtonElement).blur(); onStep(-1); }}
    >
      <Glyph size={16} />
    </button>
  );
}

/** The swing button for the viewer's transport, which is built without
 *  Preact: `onChange` fires on every press with the new value. */
export function mkSwingButton(initial: number, onChange: (value: number) => void): HTMLElement {
  const host = document.createElement('span');
  host.className = 'inline-flex';
  let value = initial;
  const draw = () => render(
    <SwingButton value={value} onStep={(d) => { value = stepSwingChoice(value, d); draw(); onChange(value); }} />,
    host,
  );
  draw();
  return host;
}

const SELECT_TRIGGER = 'flex items-center gap-2 w-full text-sm bg-surface border border-border rounded-md px-3 py-1.5 text-primary cursor-pointer hover:border-accent';

/** A choice among a few, taking what its label leaves, up to 14rem. */
function Select({ value, options, onChange }: { value: string; options: Array<{ value: string; label: string }>; onChange: (v: string) => void }) {
  return (
    <div class="relative flex-1 max-w-[14rem]">
      <CustomSelect value={value} options={options} triggerClass={SELECT_TRIGGER} onChange={onChange} />
    </div>
  );
}

/** One setting per line: its name on the left, its control on the right. */
function PrefRow({ label, children }: { label: ComponentChildren; children: ComponentChildren }) {
  return (
    <div class="flex items-center justify-between gap-3">
      {label}
      {children}
    </div>
  );
}

function Label({ labelKey }: { labelKey: string }) {
  return <label class="label shrink-0">{t(labelKey)}</label>;
}

function Checkbox({ checked, onChange }: { checked: boolean; onChange: (on: boolean) => void }) {
  return <input type="checkbox" class="card-checkbox" checked={checked} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />;
}

/** Playback preferences, reachable from any score's header and stored on the
 *  user, so they travel with everything else through Drive. They describe the
 *  listener rather than the tune: which instrument to hear it on, and how fast
 *  a score should open when you are still learning it.
 *
 *  Each setting is saved on every change, with no confirmation step: each is
 *  one value, instantly undone by setting it back. A Cancel button would only
 *  invite the question of what it reverts.
 *
 *  `onApply` re-primes the score that is open, so a change is heard or seen at
 *  once instead of at the next opening. `onSyntaxCheck` re-reads its text when
 *  the syntax check is turned on or off. */
function AbcPrefs({ onApply, onSyntaxCheck }: { onApply: () => void; onSyntaxCheck?: () => void }) {
  const user = appState.value;
  const [speed, setSpeed] = useState(String(abcTempoPercent()));
  const [minNoteHelp, setMinNoteHelp] = useState(false);
  const speedRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { if (speedRef.current) focusIfDesktop(speedRef.current); }, []);

  // Speed is SAVED ONLY. Re-priming the score would stop whatever is playing —
  // renderTune pauses and rebuilds the audio buffer — and it could not even
  // change the speed, which is frozen at the moment the score opened. All
  // disruption, no effect.
  //
  // `change`, not `input`: typing "150" passes through "1" and "15", and each
  // would be written as a preference nobody asked for.
  // The field's own value, not `speed`: a change can come before the render
  // that follows the last keystroke (measured 2026-12-18: typed 150, kept 100).
  const persistSpeed = (e: Event) => {
    const raw = parseInt((e.target as HTMLInputElement).value, 10);
    const percent = isNaN(raw) ? DEFAULT_TEMPO_PERCENT : Math.max(MIN_TEMPO_PERCENT, Math.min(MAX_TEMPO_PERCENT, raw));
    setSpeed(String(percent));
    // Absent rather than stored when it is the default: nothing to carry
    // through Drive, and nothing to explain to a future reader.
    void mutate(st => { if (percent === DEFAULT_TEMPO_PERCENT) delete st.abcTempoPercent; else st.abcTempoPercent = percent; });
  };

  return (
    <div class="space-y-4">
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.speed" />}>
        <div class="flex items-center gap-2 shrink-0">
          <input
            ref={speedRef}
            type="number"
            min={MIN_TEMPO_PERCENT}
            max={MAX_TEMPO_PERCENT}
            step="5"
            class="input w-20 text-sm"
            value={speed}
            onInput={(e) => setSpeed((e.target as HTMLInputElement).value)}
            onChange={persistSpeed}
          />
          <span class="text-xs text-dim">%</span>
        </div>
      </PrefRow>

      {/* Swing at opening. Saved only, like the speed and for the same reason:
          it is how the NEXT score starts. The one on screen has its own
          button, two centimetres away. Straight is the absence, like the
          speed's 100 %. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.swing" />}>
        <SwingButton
          value={abcSwingAtOpen(user)}
          onStep={(d) => {
            const v = stepSwingChoice(abcSwingAtOpen(appState.value), d);
            void mutate(st => { if (v === NO_SWING) delete st.abcSwingAtOpen; else st.abcSwingAtOpen = v; });
          }}
        />
      </PrefRow>

      {/* The instrument DOES re-prime: hearing it is the whole point of picking
          one, and it is a change the current score can actually take on. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.instrument" />}>
        <Select
          value={user.abcInstrument === undefined ? '' : String(user.abcInstrument)}
          options={ABC_INSTRUMENTS.map(i => ({ value: i.value, label: t(i.labelKey) }))}
          onChange={(program) => {
            void mutate(st => { if (program === '') delete st.abcInstrument; else st.abcInstrument = parseInt(program, 10); })
              .then(() => onApply());
          }}
        />
      </PrefRow>

      {/* How a score is DRAWN. Here rather than on the score's own toolbar (the
          user's call, 2026-09-21): set once and then left alone, which is what
          this dialog is for, while the toolbar is for what you reach for
          mid-tune. Re-applied at once — it changes the engraving, and the
          score on screen would otherwise go on showing the old one. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.paper" />}>
        <Select
          value={abcPaperSetting(user)}
          options={[
            { value: ABC_PAPER_AUTO, label: t('fileViewer.abc.paper.theme') },
            { value: 'dark',  label: t('fileViewer.abc.paper.dark') },
            { value: 'sepia', label: t('fileViewer.abc.paper.sepia') },
            { value: 'white', label: t('fileViewer.abc.paper.white') },
          ]}
          onChange={(v) => {
            // "Thème" is the ABSENCE of a stored value, which is what lets the
            // paper keep following the app when the app changes. Anything else
            // is written explicitly — a choice that happens to match today's
            // theme still has to be stored, or switching to the light theme
            // would silently take the score with it.
            void mutate(st => { if (v === ABC_PAPER_AUTO) delete st.abcPaper; else st.abcPaper = v as AbcPaper; })
              .then(() => onApply());
          }}
        />
      </PrefRow>

      {/* How small a score may be drawn to keep its lines. Re-applied at once,
          like the paper. Every choice is stored as made, the default too (see
          `abcMinNotePercent` in types.ts). What it does is behind the app's
          `?` (the user, 2026-12-18: not always on show). */}
      <div class="space-y-2">
        <PrefRow label={(
          <div class="flex items-center gap-1.5 min-w-0">
            <Label labelKey="fileViewer.abc.minNote" />
            <ExplainButton open={minNoteHelp} onToggle={() => setMinNoteHelp(o => !o)} />
          </div>
        )}>
          <Select
            value={String(abcMinNotePercent(user))}
            options={MIN_NOTE_PERCENTS.map(p => ({ value: String(p), label: p === 100 ? t('fileViewer.abc.minNote.never') : `${p} %` }))}
            onChange={(v) => void mutate(st => { st.abcMinNotePercent = parseInt(v, 10); }).then(() => onApply())}
          />
        </PrefRow>
        {minNoteHelp && <ExplainText>{t('fileViewer.abc.minNote.hint')}</ExplainText>}
      </div>

      {/* Write a set's repeats out. The odd one out here: speed and instrument
          describe how a score SOUNDS, this one changes what a set's fused
          score CONTAINS. It sits here anyway because this is where a reader of
          that score is when the question occurs to them — and because a fused
          score is rebuilt on every read, so the change is visible the next time
          one is opened, with nothing stored to migrate. Re-primes like the
          instrument, and for a stronger reason: this one changes the NOTATION.
          The viewer re-reads its source on apply — see
          PreviewModalOpts.reloadEntry. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.includeRepeats" />}>
        <Checkbox
          checked={user.abcIncludeRepeats === true}
          onChange={(on) => void mutate(st => { if (on) st.abcIncludeRepeats = true; else delete st.abcIncludeRepeats; }).then(() => onApply())}
        />
      </PrefRow>

      {/* A tapped note, heard. Saved only: it is read at each tap, so the score
          on screen follows it without being re-primed. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.tapPlaysNote" />}>
        <Checkbox
          checked={tapPlaysNote(user)}
          onChange={(on) => void mutate(st => { if (on) delete st.abcTapPlaysNote; else st.abcTapPlaysNote = false; })}
        />
      </PrefRow>

      {/* The ABC face's syntax check. Applied at once to the score open behind,
          which only has to re-read its text: nothing is engraved for it. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.syntaxCheck" />}>
        <Checkbox
          checked={showAbcSyntaxCheck(user)}
          onChange={(on) => void mutate(st => { if (on) st.abcShowSyntaxCheck = true; else delete st.abcShowSyntaxCheck; }).then(() => onSyntaxCheck?.())}
        />
      </PrefRow>

      {/* The Play-along's offer of the version being played. Read when the
          Play-along is turned on: one already listening goes on as it
          started. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.suggestVersion" />}>
        <Checkbox
          checked={suggestPlayedVersion(user)}
          onChange={(on) => void mutate(st => { if (on) delete st.abcSuggestPlayedVersion; else st.abcSuggestPlayedVersion = false; })}
        />
      </PrefRow>

      {/* Which face a score opens on. Saved only, like the speed: it describes
          the NEXT score to be opened, and flipping the one already on screen
          would answer a question nobody asked — the tabs are right there, two
          centimetres away. The incipit reads the same value, so a preference
          set here is honoured on the card page too. */}
      <PrefRow label={<Label labelKey="fileViewer.abc.prefs.openOn" />}>
        <Select
          value={abcOpenMode(user)}
          options={[
            { value: 'sheet', label: t('fileViewer.abc.sheetTab') },
            { value: 'text',  label: t('fileViewer.abc.textTab') },
          ]}
          onChange={(v) => void mutate(st => { st.abcOpenMode = v as AbcOpenMode; })}
        />
      </PrefRow>
      {/* "Bars per line" lived here until 2026-10-24: the score follows the
          lines of the ABC now (see engraveScore), and cuts them only where
          they do not fit. */}
    </div>
  );
}

export function showAbcPrefsModal(onApply: () => void, onSyntaxCheck?: () => void): void {
  const { el, cleanup } = renderModalBody(<AbcPrefs onApply={onApply} onSyntaxCheck={onSyntaxCheck} />);
  // No footer: nothing to confirm, so nothing to press. The ✕ is the only way
  // out, and it closes on a state that has already been saved.
  showModal(t('fileViewer.abc.prefs.title'), el, [], { onDismiss: cleanup });
}
