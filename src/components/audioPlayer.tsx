import { render, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AudioPreset, FileEntry, ScoreFace } from '../types';
import { generateId } from '../utils';
import { t } from '../services/i18nService';
import { describeFailure } from '../services/networkRequest';
import { alertModal } from './modal';
import { voiceVolumePercent, setVoiceVolumePercent } from '../services/playbackVolume';
import { playIcon, pauseIcon, stopIcon, repeatIcon, boundIcon, crossIcon, noteIcon, skipIcon } from './playbackIcons';
import { unlockAbcjsAudio } from '../services/audioSession';
import { isTouchPrimaryDevice } from '../services/device';
import { AudioEngine, type AudioEffects } from './audioEngine';
import { SyncedScore, passStartsOf } from './syncedScore';
import type { ScoreEditor } from './scoreEditor';
import { localMatch, type FollowResult } from '../session/scoreFollow';
import { qualityColour, faded, type QualityScale } from './followColour';
import { CustomSelect } from './customSelect';
import { NodeSlot } from './nodeSlot';
import { onTop } from './onTop';
import { StarIcon, PencilIcon, TrashIcon, CheckIcon, PlusIcon, AddClipIcon, CrossIcon, ResetIcon, ChevronDownIcon, TuningForkIcon } from './icons';
import { IconButton } from './ui';
import {
  AUDIO_LIMITS, MIN_REGION_S, SKIP_S, fmtTime, neutralSettings, fitSettings, sameSettings, settingsOf, suggestedPresetName,
  neutralEffects, skipSeconds, skipTarget, type AudioSettings, type AudioPresetsBinding,
} from '../services/audioPresets';
import { PRESSABLE } from './pressable';
import { NO_AUTOFILL } from './noAutofill';

export { stopCurrentAudio } from './audioEngine';

// ── The audio player's screen ────────────────────────────────────────────────
// Waveform with an A-B region, transport, and three sliders (tempo,
// transposition, fine pitch) over the engine in audioEngine.ts.
//
// Preact since 2026-10-10, from a hand-built DOM, as the first step towards
// saved settings per file (presets): settings that the screen can be TOLD,
// not only ones the user drags. Same behaviour as before, on purpose — the
// sound half moved untouched, and the parts that change sixty times a second
// (playhead, current time, the bars' colours) are still written straight to
// the DOM from the animation frame, never through a render.

// ── Slider CSS (injected once) ───────────────────────────────────────────────

function injectSliderStyle(): void {
  if (document.getElementById('cadence-audio-style')) return;
  const s = document.createElement('style');
  s.id = 'cadence-audio-style';
  s.textContent = `
    .cad-range{-webkit-appearance:none;appearance:none;background:transparent;cursor:pointer;width:100%}
    .cad-range::-webkit-slider-runnable-track{height:3px;background:linear-gradient(to right,var(--color-accent) var(--pct,50%),var(--color-border) var(--pct,50%));border-radius:99px}
    .cad-range::-webkit-slider-thumb{-webkit-appearance:none;width:12px;height:12px;border-radius:50%;background:var(--color-accent);margin-top:-4.5px}
  `;
  document.head.appendChild(s);
}

const WAVE_H = 56;
/** Below this width the three sliders leave the row (2026-10-10, the user):
 *  side by side, a label and a value such as "TRANSPOSE +12 st" no longer fit
 *  a third of a phone. The least it is: wider, a row that does not fit after
 *  all — French's "TRANSPOSITION" pushed its value under it (2026-11-20, the
 *  user) — raises it to the width that was seen not to (`rowMinW`). */
const SLIDERS_IN_A_ROW_MIN_PX = 420;
/** Room the row is given back with, past the width it was seen not to fit. */
const SLIDERS_ROW_SLACK_PX = 12;

/** Between the transport's buttons, and between its two halves. */
const TRANSPORT_GAP_PX = 6;
/** One half of the transport: its buttons on one line, never squeezed —
 *  so that it is as wide on a line of its own as beside the other (halvesW). */
const HALF_STYLE = { display: 'flex', alignItems: 'center', gap: `${TRANSPORT_GAP_PX}px`, flexShrink: 0 } as const;
/** A half on a line of its own, still wider than the player (2026-12-21,
 *  the review: with the skip buttons and the voice's slider, the plays half
 *  of a 320 px phone): it wraps, centred, rather than spilling over both
 *  edges. Cannot loop with halvesW: wrapped, the half is the player's width,
 *  so the two still do not fit side by side. */
const STACKED_HALF_STYLE = { ...HALF_STYLE, flexWrap: 'wrap', justifyContent: 'center', maxWidth: '100%' } as const;

/** A Mac's keyboard (skipSeconds). The platform string, deprecated but the
 *  one every browser still fills; an iPad asking for desktop pages says Mac
 *  too, and Option+← is no back there either. */
const IS_MAC = typeof navigator !== 'undefined' && /^Mac/.test(navigator.platform);

/** Seconds either side of a bar its colour is judged over: about a bar of a
 *  reel each way — a single quaver's few frames say too little. */
const LOCAL_MATCH_HALF_S = 1.5;
/** How much of the quality's colour a bar takes over the waveform's own
 *  accent: mixed, not replaced (2026-10-29, the user) — the waveform stays
 *  itself, tinted by how well the score holds there. */
const QUALITY_TINT = 0.55;
/** A bar still to play: the accent-subtle's alpha. */
const AHEAD_ALPHA = 0.35;

/** A bar's two fills, played and still to play, for a share of notes on the
 *  score (followColour.ts) — null outside the aligned span. */
function barFillsOf(share: number | null, scale?: QualityScale): { played: string; ahead: string } | null {
  if (share === null) return null;
  const played = `color-mix(in oklab, ${qualityColour(share, scale)} ${Math.round(QUALITY_TINT * 100)}%, var(--color-accent))`;
  return { played, ahead: faded(played, AHEAD_ALPHA) };
}

// onTop lived here until 2026-12-22: onTop.ts, shared with the loop editor.

// ── Pieces ───────────────────────────────────────────────────────────────────

function TransportButton({ html, title, active, onClick }: {
  html: string; title: string; active?: boolean; onClick: (e: MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      class={'min-w-8 min-h-8 px-2 inline-flex items-center justify-center bg-transparent border rounded-md cursor-pointer leading-none '
        + (active ? 'border-accent text-accent hover:text-primary' : 'border-border text-muted hover:border-accent hover:text-primary')}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={onClick}
    />
  );
}

/** The score's voice over the recording, and its level: once on, a small
 *  slider inside the button's own frame, right of the note, no value shown
 *  (2026-11-28, the user: in the button, as simple as can be — a slider of its
 *  own among tempo and transposition read as one more setting). A frame and
 *  not one <button>: a range inside a button is not something a browser lets
 *  be dragged. Per device (playbackVolume.ts). */
function VoiceButton({ html, title, active, onClick }: {
  html: string; title: string; active: boolean; onClick: () => void;
}) {
  const v = voiceVolumePercent.value;
  return (
    <div class={'min-h-8 inline-flex items-center border rounded-md '
      + (active ? 'border-accent' : 'border-border hover:border-accent')}>
      <button
        type="button"
        title={title}
        aria-label={title}
        aria-pressed={active}
        class={'min-w-8 min-h-8 px-2 inline-flex items-center justify-center bg-transparent border-0 cursor-pointer leading-none '
          + (active ? 'text-accent hover:text-primary' : 'text-muted hover:text-primary')}
        dangerouslySetInnerHTML={{ __html: html }}
        onClick={onClick}
      />
      {active && (
        <input
          type="range"
          class="cad-range mr-2.5"
          title={t('audioPlayer.voiceVolume')}
          aria-label={t('audioPlayer.voiceVolume')}
          min={0} max={100} step={5} value={v}
          // its width here: .cad-range spreads to its row (100 %)
          style={{ '--pct': `${v}%`, width: '56px' }}
          onInput={(e) => setVoiceVolumePercent(parseFloat((e.target as HTMLInputElement).value))}
        />
      )}
    </div>
  );
}

/** One key of the bounds' group (styles.css, `.bound-seg`): the start, the
 *  end or the cross — the score viewer's are the same, built by hand
 *  (abcViewer.ts, mkBoundBtn). */
function BoundSeg({ cls, html, title, onClick, disabled }: {
  cls: string; html: string; title: string; onClick: () => void; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      class={`bound-seg ${cls}`}
      disabled={disabled}
      onClick={onClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** A labelled range with its value shown, editable by a click on the value,
 *  and a reset back to the default once it is moved. Controlled: the value
 *  comes from the player, so it can be set from outside the slider too.
 *
 *  All three in the accent: transposition was in warn and pitch in success,
 *  colours that say "careful" and "done" and meant neither here. */
function Slider({ label, min, max, step, def, fmt, value, onChange }: {
  label: string; min: number; max: number; step: number; def: number;
  fmt: (v: number) => string; value: number; onChange: (v: number) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing === null) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    // Only when editing starts, not at every keystroke.
    // eslint-disable-next-line
  }, [editing === null]);

  const commit = () => {
    const raw = parseFloat(editing ?? '');
    if (!isNaN(raw)) onChange(Math.max(min, Math.min(max, Math.round(raw / step) * step)));
    setEditing(null);
  };
  const atDefault = value === def;

  return (
    <div class="flex flex-col gap-0.5 min-w-0">
      {/* The head, one line never wrapped: the label and its reset alone —
          the player measures it (data-slider-head) to know whether the three
          fit in a row. The value went to the end of the track (2026-11-20):
          beside the label, "TRANSPOSITION", its reset's room and "+0 st" took
          more than a third of a medium dialog, and the row left for the narrow
          layout on a desktop (the user). */}
      <div class="flex items-center gap-0.5 whitespace-nowrap min-w-0" data-slider-head>
        <span class="text-2xs font-medium uppercase tracking-wider text-dim">{label}</span>
        {/* A 32 px target on a 16 px line: the negative margins keep the
            row the height of its label, so the three sliders do not grow
            by a reset that is invisible most of the time. */}
        <IconButton
          label={t('audioPlayer.reset')}
          class={`-my-1.5 transition-opacity ${atDefault ? 'opacity-0 pointer-events-none' : ''}`}
          onClick={() => onChange(def)}
        >
          <ResetIcon size={12} />
        </IconButton>
      </div>
      <div class="flex items-center gap-2 min-w-0">
        <input
          type="range"
          aria-label={label}
          class="cad-range flex-1 min-w-0"
          min={min} max={max} step={step} value={value}
          style={{ '--pct': `${((value - min) / (max - min)) * 100}%` }}
          onInput={(e) => onChange(parseFloat((e.target as HTMLInputElement).value))}
        />
        {editing === null ? (
          <span
            class="shrink-0 text-2xs font-mono font-medium text-accent cursor-pointer whitespace-nowrap"
            {...PRESSABLE}
            onClick={() => setEditing(String(value))}
          >{fmt(value)}</span>
        ) : (
          <input
            autocomplete={NO_AUTOFILL}
            ref={inputRef}
            type="text"
            aria-label={label}
            value={editing}
            class="shrink-0 text-2xs font-mono font-medium text-accent bg-transparent border-0 border-b border-accent outline-none w-10 text-right p-0"
            onInput={(e) => setEditing((e.target as HTMLInputElement).value.replace(/[^\d\-.]/g, ''))}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); commit(); }
              if (e.key === 'Escape') { e.preventDefault(); setEditing(null); }
            }}
          />
        )}
      </div>
    </div>
  );
}

// ── The preset bar ───────────────────────────────────────────────────────────

interface PresetActions {
  save: () => void;
  create: (name: string) => void;
  rename: (name: string) => void;
  toggleDefault: () => void;
  remove: () => void;
}

/** A name being typed: for a new preset, or for the one on screen. */
type Naming = { mode: 'create' | 'rename'; value: string };

/** The top of the player (2026-10-10, laid out like the score viewer at the
 *  user's request): the named presets in our own select, "no preset" first,
 *  with the star and the pencil of the preset on screen — or, while a name is
 *  being typed, the field for it. Changing preset drops unsaved changes
 *  without asking, as changing version does in the score viewer. */
function PresetHeader({ presets, currentId, defaultId, dirty, suggestedName, naming, setNaming, onChoose, actions }: {
  presets: AudioPreset[];
  currentId: string | null;
  defaultId: string | undefined;
  dirty: boolean;
  suggestedName: string;
  naming: Naming | null;
  setNaming: (n: Naming | null) => void;
  onChoose: (id: string | null) => void;
  actions: PresetActions;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!naming) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
    // Only when naming starts.
    // eslint-disable-next-line
  }, [naming === null]);

  const current = presets.find(p => p.id === currentId) ?? null;
  const confirm = () => {
    if (!naming) return;
    if (naming.mode === 'create') actions.create(naming.value); else actions.rename(naming.value);
    setNaming(null);
  };

  if (naming) {
    return (
      <div class="flex items-center gap-1.5">
        <input
          autocomplete={NO_AUTOFILL}
          ref={inputRef}
          type="text"
          class="flex-1 min-w-0 min-h-8 text-xs bg-bg text-primary border border-accent rounded-md px-2 py-1.5 outline-none"
          aria-label={t('audioPlayer.preset.name')}
          placeholder={suggestedName}
          value={naming.value}
          onInput={(e) => setNaming({ ...naming, value: (e.target as HTMLInputElement).value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); confirm(); }
            // This field, not the dialog: see main.ts's Escape.
            if (e.key === 'Escape') { e.preventDefault(); setNaming(null); }
          }}
        />
        <IconButton label={t('common.confirm')} onClick={confirm} class="text-accent"><CheckIcon size={14} /></IconButton>
        <IconButton label={t('common.cancel')} onClick={() => setNaming(null)}><CrossIcon size={14} /></IconButton>
      </div>
    );
  }

  return (
    <div class="flex items-center gap-1">
      <div class="flex-1 min-w-0 max-w-[18rem]">
        <CustomSelect
          value={currentId ?? ''}
          options={[
            { value: '', label: t('audioPlayer.preset.none') },
            // ui-ok: CustomSelect's options are strings, no room for StarIcon — the trigger below draws it
            ...presets.map(p => ({ value: p.id, label: p.id === defaultId ? `${p.name} ★` : p.name })),
          ]}
          onChange={(v) => onChoose(v || null)}
          renderTrigger={(label, open, toggle) => (
            <button
              type="button"
              class="flex items-center gap-1.5 min-h-8 text-xs bg-bg text-primary border border-border rounded-md px-2 py-1.5 cursor-pointer hover:border-accent w-full"
              aria-label={t('audioPlayer.preset.list')}
              onClick={toggle}
            >
              {/* The preset's own name and a drawn star, not the list's "★"
                  label: in the trigger there is room for the icon. */}
              <span class={`truncate flex-1 text-left ${currentId ? '' : 'text-muted'}`}>{current ? current.name : label}</span>
              {current && current.id === defaultId && <span class="text-gold shrink-0 inline-flex"><StarIcon size={12} filled /></span>}
              {dirty && <span class="w-1.5 h-1.5 rounded-full bg-warn shrink-0" role="img" aria-label={t('audioPlayer.preset.modified')} title={t('audioPlayer.preset.modified')} />}
              <span class={`shrink-0 inline-flex transition-transform ${open ? 'rotate-180' : ''}`}><ChevronDownIcon size={12} /></span>
            </button>
          )}
        />
      </div>
      {current && (
        <>
          <IconButton
            label={t(current.id === defaultId ? 'audioPlayer.preset.isDefault' : 'audioPlayer.preset.setDefault')}
            onClick={actions.toggleDefault}
            class={current.id === defaultId ? 'text-gold hover:text-gold' : 'hover:text-gold'}
          >
            <StarIcon size={14} filled={current.id === defaultId} />
          </IconButton>
          <IconButton label={t('audioPlayer.preset.rename')} onClick={() => setNaming({ mode: 'rename', value: current.name })}>
            <PencilIcon size={14} />
          </IconButton>
        </>
      )}
    </div>
  );
}

/** The bottom of the player, as under the score viewer's source: what writes
 *  — a clip of the region, a new preset from these settings, and deleting the
 *  one on screen — grouped on the left; Save on the right, enabled once
 *  something differs from the preset (always on "no preset", where it asks a
 *  name first). */
function PresetFooter({ current, dirty, suggestedName, setNaming, actions, onExtract }: {
  current: AudioPreset | null;
  dirty: boolean;
  suggestedName: string;
  setNaming: (n: Naming | null) => void;
  actions: PresetActions;
  /** Absent: no clip button. Null: one, greyed — the clip would be the file. */
  onExtract?: (() => void) | null;
}) {
  return (
    <div class="flex items-center justify-between gap-2 flex-wrap">
      {current || onExtract !== undefined ? (
        <div class="flex items-center gap-1 p-1 bg-bg rounded-lg w-fit">
          {onExtract !== undefined && (
            // The class and not IconButton: its props (JSX.HTMLAttributes)
            // have no `disabled`, and this one greys out.
            <button
              type="button"
              class="icon-btn"
              title={t(onExtract ? 'audioPlayer.clip.title' : 'audioPlayer.clip.whole')}
              aria-label={t(onExtract ? 'audioPlayer.clip.title' : 'audioPlayer.clip.whole')}
              onClick={() => onExtract?.()}
              disabled={!onExtract}
            >
              <AddClipIcon size={14} />
            </button>
          )}

          {current && (
            <>
              <IconButton label={t('audioPlayer.preset.saveNew.title')} onClick={() => setNaming({ mode: 'create', value: suggestedName })}>
                <PlusIcon size={14} />
              </IconButton>
              {/* Immediate, unlike an ABC version's: whether a preset is worth
                  a confirmation is still to be decided (UI charter, 2026-11). */}
              <IconButton label={t('audioPlayer.preset.delete')} onClick={actions.remove} class="hover:text-danger">
                <TrashIcon size={14} />
              </IconButton>
            </>
          )}
        </div>
      ) : <span />}
      <button
        type="button"
        class="btn-primary text-xs"
        disabled={!!current && !dirty}
        title={t(current ? 'audioPlayer.preset.save.title' : 'audioPlayer.preset.save.titleNone')}
        onClick={() => { if (current) actions.save(); else setNaming({ mode: 'create', value: suggestedName }); }}
      >
        {t('audioPlayer.preset.save')}
      </button>
    </div>
  );
}

// ── The player ───────────────────────────────────────────────────────────────

type Status =
  | { kind: 'loading' }
  | { kind: 'ready'; duration: number; waveform: number[]; origin?: number }
  | { kind: 'error'; msg: string };

export interface Region { start: number; end: number }

/** What a caller other than the file viewer can ask of the player — the
 *  score that follows a recording (session/ui/ScoreFollowView.tsx, 2026-10-28),
 *  which is this player with a score drawn above it. All optional: without
 *  them, the player is exactly the file viewer's. */
export interface AudioPlayerHooks {
  /** Loads the engine instead of decoding a file entry. `origin`: where in
   *  the recording what was loaded starts, in seconds — the times shown are
   *  the recording's (2026-11-01, the user: a tune found 24 min into a
   *  session read 0:00). */
  load?: (engine: AudioEngine) => Promise<{ duration: number; waveform: number[]; origin?: number }>;
  /** The region to open on, instead of the whole file — and to move to,
   *  whenever a new object is passed. */
  region?: Region;
  /** Hears the region each time it is set — by the user's handles, the
   *  bound buttons, the reset, or the load. A transcription's passage
   *  (transcription/ui/setup.tsx, 2026-11-28). */
  onRegion?: (r: Region) => void;
  /** Where the cross takes the region back to, in the player's time:
   *  the whole when absent (a transcription's range, ScoreFollowView's
   *  `home`). */
  home?: Region;
  /** The waveform and the transport only: no tempo, transposition nor pitch
   *  — a passage being chosen, not a tune being practised. */
  bare?: boolean;
  /** Opens looping. The player does not otherwise, until a bound is set
   *  (loopOn): a tune under its score is practised round and round, as the
   *  score viewer's own synth loops (ScoreFollowView). */
  loop?: boolean;
  /** No loop editor (loopEditor.tsx) behind the region's times: the audio
   *  sync's full page (ScoreFollowView), over which a dialog would open out
   *  of sight — dialogs stand at z-50, the page at z-[100]. A bare player
   *  never has one. */
  noLoopEditor?: boolean;
}

/** A score drawn above the waveform, following what plays (syncedScore.tsx):
 *  its passes become numbered marks under the waveform, and the player's
 *  transposition moves it with the sound. `follow` in the player's time; null
 *  until the alignment is in. */
export interface PlayerScore {
  abc: string;
  meter: string;
  follow: FollowResult | null;
  maxHeight: string;
  /** Its floor (SyncedScoreProps.minHeight). */
  minHeight?: string;
  /** The stave, or its ABC text (SyncedScoreProps.face). */
  face?: ScoreFace;
  /** At the end of the transport row: the score's full page, its way in and
   *  its way out (ScoreFollowView). It floated over the score's top right
   *  corner, over the notes, until 2026-12-18 (the user) — the bar under the
   *  score is where a player looks for it, as in a video player. */
  rowEnd?: ComponentChildren;
  /** With no alignment to follow, how well it went (0–1, the share of notes
   *  on the score): the whole waveform is tinted with it — a poor one reads
   *  as poor everywhere (2026-10-29, the user). */
  tint?: number;
  /** The lines the waveform's colours read a share against (followColour.ts):
   *  a card recording's own; absent, an alignment's. */
  quality?: QualityScale;
  /** Semitones the score is drawn moved by, before the player's own
   *  transposition: the score viewer's (abcViewer.ts). */
  keyShift?: number;
  /** Put between the score and the player: the score viewer's source tabs,
   *  just above what plays (abcViewer.ts, 2026-11-20). */
  below?: HTMLElement;
  /** The score viewer's text box, written in on the "both" face
   *  (SyncedScoreProps.editor). */
  editor?: ScoreEditor;
  /** The player as tall as its column, the score taking what the controls
   *  leave (SyncedScoreProps.fill): the score viewer's audio sync. */
  fill?: boolean;
}

/** What a page around the player may read of it: the region on screen (the
 *  dialog header's transcription button, fileViewer.ts). */
export interface AudioPlayerHandle { region?: () => { start: number; end: number } }

export function AudioPlayer({ entry, binding, hooks, score, handle }: {
  entry?: FileEntry; binding?: AudioPresetsBinding; hooks?: AudioPlayerHooks; score?: PlayerScore; handle?: AudioPlayerHandle;
}) {
  const [playing, setPlaying] = useState(false);
  const engineRef = useRef<AudioEngine | null>(null);
  /** Not looping at the opening (2026-12-22, the user), as any player: the
   *  file's end ends it, and a skip stops at its bounds instead of going
   *  round to the end of the file from 0:02. A bound set turns it on
   *  (loopOn), a preset brings its own, `hooks.loop` opens it on. */
  const loopAtOpen = hooks?.loop ?? false;
  engineRef.current ??= (() => {
    const e = new AudioEngine(setPlaying);
    e.setRepeat(loopAtOpen);
    return e;
  })();
  const engine = engineRef.current;

  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [repeat, setRepeat] = useState(loopAtOpen);
  /** The loop editor is open, on this player's engine (openLoopEditor), and
   *  what closes it — the player going away takes it along, or it would go
   *  on with an engine nobody owns (the review of 2026-12-22). */
  const editorOpenRef = useRef(false);
  const closeEditorRef = useRef<(() => void) | null>(null);
  useEffect(() => () => closeEditorRef.current?.(), []);
  /** For the keys, whose listener is set once. */
  const repeatRef = useRef(repeat);
  repeatRef.current = repeat;
  /** A bound set by the user — a button or a handle — turns the loop on
   *  (2026-12-22, the user): setting a start and an end is asking for that
   *  passage, round and round, as Amazing Slow Downer's Set buttons do. The
   *  button lights up, and turns it off again. */
  const loopOn = () => {
    if (repeatRef.current) return;
    repeatRef.current = true;
    setRepeat(true);
    engine.setRepeat(true);
  };
  /** With a score: its notes sounded on the synth as they are reached, over
   *  the recording (syncedScore.tsx's voice — 2026-11-28, the user: to
   *  correct a transcription by ear). Off at each opening. */
  const [voice, setVoice] = useState(false);
  const [region, setRegionState] = useState<Region>({ start: 0, end: 1 });
  const [effects, setEffectsState] = useState<AudioEffects>({ tempo: 100, transpose: 0, pitch: 0 });
  const [waveW, setWaveW] = useState(400);
  /** The width the sliders' row needs, as last seen (SLIDERS_IN_A_ROW_MIN_PX). */
  const [rowMinW, setRowMinW] = useState(SLIDERS_IN_A_ROW_MIN_PX);
  /** Transposition and pitch unfolded, when they are behind their fork. */
  const [slidersOpen, setSlidersOpen] = useState(false);
  const slidersRef = useRef<HTMLDivElement>(null);
  // A row that does not fit — a head wider than its third — leaves for the
  // button, and stays there below the width it was seen at. Before the
  // paint: never seen overflowing.
  useLayoutEffect(() => {
    const grid = slidersRef.current;
    if (!grid || waveW < rowMinW) return;
    const heads = Array.from(grid.querySelectorAll<HTMLElement>('[data-slider-head]'));
    if (heads.some(h => h.scrollWidth > h.clientWidth + 1)) setRowMinW(waveW + SLIDERS_ROW_SLACK_PX);
  });

  const duration = status.kind === 'ready' ? status.duration : 1;
  // What the animation frame reads: never a render's copy, which would be the
  // first render's for a loop started once.
  const regionRef = useRef(region);
  if (handle) handle.region = () => regionRef.current;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  /** Added to every time shown (AudioPlayerHooks.load). */
  const origin = status.kind === 'ready' ? status.origin ?? 0 : 0;
  const originRef = useRef(origin);
  originRef.current = origin;
  // The region asked from outside (hooks.region), and the last one applied.
  const askedRegion = hooks?.region;
  const askedRef = useRef(askedRegion);
  askedRef.current = askedRegion;
  const appliedAsk = useRef<Region | undefined>(undefined);

  const waveWrapRef = useRef<HTMLDivElement>(null);
  const waveSvgRef = useRef<SVGSVGElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const timeCurrentRef = useRef<HTMLSpanElement>(null);
  /** The colour each bar was last given, so a frame only touches the bars
   *  whose state changed — usually none. */
  const barFills = useRef<{ el: Element; fill: string }[]>([]);

  const onRegionRef = useRef(hooks?.onRegion);
  onRegionRef.current = hooks?.onRegion;
  const setRegion = (r: Region) => {
    regionRef.current = r;
    engine.setRegionBounds(r.start, r.end);
    setRegionState(r);
    onRegionRef.current?.(r);
  };

  // A score's passes, as marks under the waveform, and the one being heard.
  const follow = score?.follow ?? null;
  const marks = follow ? passStartsOf(follow) : [];
  const marksRef = useRef<{ at: number[]; end: number }>({ at: [], end: 0 });
  marksRef.current = { at: marks, end: follow?.end ?? 0 };
  const [currentMark, setCurrentMark] = useState(-1);

  // The waveform in the alignment's colours (2026-10-29, the user): each bar
  // tinted by how well the score holds around it — the Audio sync toggle's
  // scale (followColour.ts), over a couple of seconds either side. Outside
  // the aligned span, the waveform's own colours.
  const barCount = status.kind === 'ready' ? status.waveform.length : 0;
  const tint = score?.tint;
  const quality = score?.quality;
  const levels = useMemo(() => {
    if (!barCount) return [];
    if (!follow) return tint === undefined ? [] : Array.from({ length: barCount }, () => barFillsOf(tint, quality));
    const centres = Array.from({ length: barCount }, (_, i) => ((i + 0.5) / barCount) * duration);
    return localMatch(follow, centres, LOCAL_MATCH_HALF_S).map(share => barFillsOf(share, quality));
  }, [follow, tint, quality, barCount, duration]);
  const levelsRef = useRef(levels);
  levelsRef.current = levels;
  // Painted at once: the alignment may land while paused, when the frame
  // loop leaves the bars alone.
  useEffect(() => { if (status.kind === 'ready') updateMoving(); }, [levels]);

  /** The parts that move while playing: playhead, current time, the bars'
   *  colours. Straight to the DOM — see this file's header. The mark being
   *  heard is a render, but only when it changes. */
  const updateMoving = () => {
    const pos = engine.position();
    const m = marksRef.current;
    let mark = -1;
    if (pos < m.end) for (let i = 0; i < m.at.length; i++) if (m.at[i]! <= pos) mark = i;
    setCurrentMark(c => (c === mark ? c : mark));
    const d = durationRef.current;
    if (playheadRef.current) playheadRef.current.style.left = `${(pos / d) * 100}%`;
    if (timeCurrentRef.current) timeCurrentRef.current.textContent = fmtTime(originRef.current + pos);
    const rects = waveSvgRef.current?.children;
    if (!rects) return;
    const n = rects.length;
    const { start, end } = regionRef.current;
    const levels = levelsRef.current;
    for (let i = 0; i < n; i++) {
      const el = rects[i]!;
      const t = (i + 0.5) / n * d;
      const inReg = t >= start && t <= end;
      const level = levels[i];
      const fill = !inReg ? 'var(--color-border)'
        : level ? (t <= pos ? level.played : level.ahead)
        : t <= pos ? 'var(--color-accent)' : 'var(--color-accent-subtle)';
      const cached = barFills.current[i];
      if (cached?.el === el && cached.fill === fill) continue;
      el.setAttribute('fill', fill);
      barFills.current[i] = { el, fill };
    }
  };

  // Load once.
  useEffect(() => {
    injectSliderStyle();
    let alive = true;

    (hooks?.load ? hooks.load(engine) : engine.load(entry!)).then(
      (r) => {
        if (!alive) return;
        // The LATEST one asked: it may have changed while this loaded.
        const asked = askedRef.current;
        appliedAsk.current = asked;
        const start = asked ? Math.max(0, Math.min(asked.start, r.duration - MIN_REGION_S)) : 0;
        const end = asked ? Math.max(start + MIN_REGION_S, Math.min(asked.end, r.duration)) : r.duration;
        setRegion({ start, end });
        if (asked) engine.seek(start);
        setStatus({ kind: 'ready', ...r });
        // Opens on the starred preset, if it is still there.
        const starred = binding?.presets.find(p => p.id === binding.defaultId);
        if (starred) {
          setCurrentId(starred.id);
          applySettings(fitSettings(settingsOf(starred), r.duration));
        }
      },
      (err: unknown) => { if (alive) setStatus({ kind: 'error', msg: err instanceof Error ? err.message : String(err) }); },
    );
    return () => { alive = false; };
    // eslint-disable-next-line
  }, []);

  // The waveform's width, for its bars.
  // Before the paint (2026-11-20): the 400 it starts at is under the
  // sliders' row (SLIDERS_IN_A_ROW_MIN_PX), and every player showed its
  // narrow layout for a frame.
  useLayoutEffect(() => {
    const el = waveWrapRef.current;
    if (!el) return;
    setWaveW(el.offsetWidth || 400);
    const ro = new ResizeObserver(() => setWaveW(el.offsetWidth || 400));
    ro.observe(el);
    return () => ro.disconnect();
  }, [status.kind]);

  // The transport's two halves — what plays, and the passage with what
  // follows it — on one line when they fit it, else each on a line of its
  // own, centred (2026-12-18, the user): a plain wrap put the last buttons
  // alone at the left of a second line. Measured, as no stylesheet can centre
  // a line only once it has wrapped; and safely: each half is as wide as its
  // buttons, on one line or two, so the choice never moves what it reads.
  const playsRef = useRef<HTMLDivElement>(null);
  const passageRef = useRef<HTMLDivElement>(null);
  const [halvesW, setHalvesW] = useState(0);
  useLayoutEffect(() => {
    const a = playsRef.current;
    const b = passageRef.current;
    if (!a || !b) return;
    const measure = () => setHalvesW(a.offsetWidth + TRANSPORT_GAP_PX + b.offsetWidth);
    measure();
    // The voice's slider opening, the fork coming: the halves change width.
    const ro = new ResizeObserver(measure);
    ro.observe(a);
    ro.observe(b);
    return () => ro.disconnect();
  }, [status.kind]);

  // Every render may have moved a bound or the bars: redraw the moving parts.
  useEffect(updateMoving);

  /** The skip buttons and ← →: from what is heard, inside the region. */
  const skip = (by: number) => {
    engine.seek(skipTarget(engine.position(), by, regionRef.current, durationRef.current, repeatRef.current));
    updateMoving();
  };

  // Space plays / pauses, ← → skip (skipSeconds: Shift, Ctrl). These keys
  // were the score's until 2026-12-21, when they moved here so that a
  // recording without one has them too (the user, for a tester working a
  // loop off a card's clip). Caught before anything else gets it: a button
  // of the player pressed a moment ago (a pass's number) keeps the focus,
  // and Space would press it again instead — but a button outside it (the
  // dialog's close) keeps its Space. Text fields, sliders and the faces'
  // separator keep their keys, Alt its arrows (the app's back and forward),
  // and a layer over the player its own (onTop).
  const rootRef = useRef<HTMLDivElement>(null);
  const transportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (status.kind !== 'ready') return;
    const ours = (e: KeyboardEvent): boolean => {
      if (e.key !== ' ' && e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return false;
      // Option on a Mac is the fine step (skipSeconds); elsewhere Alt+← is
      // the browser's back.
      if (e.metaKey || (e.altKey && !(IS_MAC && e.key !== ' '))) return false;
      const root = rootRef.current;
      if (!root) return false;
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return false;
      if (el?.closest('[role=separator],[role=slider]')) return false;
      if (e.key === ' ' && el && !root.contains(el) && el.closest('button,a[href],[role=button]')) return false;
      return onTop(root, [waveWrapRef.current, transportRef.current, root]);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!ours(e)) return;
      e.preventDefault();
      // Not stopPropagation alone: it leaves the other listeners on
      // document, a second player's among them.
      e.stopImmediatePropagation();
      // Space held down: one toggle, not one per repeat.
      if (e.repeat && e.key === ' ') return;
      if (e.key === ' ') engine.toggle();
      else skip((e.key === 'ArrowRight' ? 1 : -1) * skipSeconds(e, IS_MAC));
    };
    // A focused button acts on Space's keyup: that one is swallowed too.
    const onKeyUp = (e: KeyboardEvent) => { if (e.key === ' ' && ours(e)) e.preventDefault(); };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('keyup', onKeyUp, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('keyup', onKeyUp, true);
    };
    // eslint-disable-next-line
  }, [status.kind]);

  // A region imposed from outside after loading (hooks.region): taken as it
  // comes, playback carrying on under it.
  useEffect(() => {
    if (status.kind !== 'ready' || !askedRegion) return;
    // The one it opened on was applied by the load.
    if (askedRegion === appliedAsk.current) return;
    appliedAsk.current = askedRegion;
    const d = durationRef.current;
    const start = Math.max(0, Math.min(askedRegion.start, d - MIN_REGION_S));
    const next = { start, end: Math.max(start + MIN_REGION_S, Math.min(askedRegion.end, d)) };
    // The loop editor has the engine (openLoopEditor): the player takes the
    // region, the engine gets it back when the editor closes — an alignment
    // landing meanwhile cut its listening short (the review of 2026-12-22).
    if (editorOpenRef.current) { regionRef.current = next; setRegionState(next); onRegionRef.current?.(next); return; }
    setRegion(next);
    engine.applyRegion();
    // eslint-disable-next-line
  }, [askedRegion, status.kind]);

  // The animation frame runs all along, but redraws only when the playhead
  // moved: paused, it is still moved by Stop, by a score's note or arrow
  // keys, none of which renders this player (2026-10-28).
  useEffect(() => {
    if (status.kind !== 'ready') return;
    let id = 0, last = -1;
    const loop = () => {
      id = requestAnimationFrame(loop);
      const pos = engine.position();
      if (pos === last) return;
      last = pos;
      updateMoving();
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line
  }, [status.kind]);

  // A ref, not the render's `effects`: two slider events can land before the
  // next render, and the second must build on the first.
  const effectsRef = useRef(effects);
  const setEffect = (patch: Partial<AudioEffects>) => {
    const next = { ...effectsRef.current, ...patch };
    effectsRef.current = next;
    setEffectsState(next);
    engine.setEffects(next);
  };

  // ── Presets (audioPresets.ts) ──
  // The list is held here while the player is open and sent whole to the
  // binding at each change: the player is its one writer meanwhile.
  const [presets, setPresets] = useState<AudioPreset[]>(binding?.presets ?? []);
  const [defaultId, setDefaultId] = useState<string | undefined>(binding?.defaultId);
  /** The preset on screen; null is "no preset". */
  const [currentId, setCurrentId] = useState<string | null>(null);
  /** Shared by the top, where the name is typed, and the bottom, whose
   *  buttons ask for one. */
  const [naming, setNaming] = useState<Naming | null>(null);

  const current: AudioSettings = { start: region.start, end: region.end, ...effects, repeat };
  const currentPreset = presets.find(p => p.id === currentId) ?? null;
  const dirty = !!currentPreset && !sameSettings(current, fitSettings(settingsOf(currentPreset), duration));

  /** Everything the screen shows, at once — and playback, if running, carries
   *  on from the new region's start. */
  const applySettings = (s: AudioSettings) => {
    setRegion({ start: s.start, end: s.end });
    setEffect({ tempo: s.tempo, transpose: s.transpose, pitch: s.pitch });
    setRepeat(s.repeat);
    engine.setRepeat(s.repeat);
    engine.seek(s.start);
  };

  const choosePreset = (id: string | null) => {
    setCurrentId(id);
    const p = presets.find(x => x.id === id);
    applySettings(p ? fitSettings(settingsOf(p), duration) : neutralSettings(duration));
  };

  const commitPresets = (next: AudioPreset[], nextDefault: string | undefined) => {
    setPresets(next);
    setDefaultId(nextDefault);
    binding?.onChange(next, nextDefault);
  };

  const presetActions: PresetActions = {
    // Over the preset on screen. On "no preset" the bar asks for a name and
    // calls `create` instead.
    save: () => {
      if (!currentPreset) return;
      commitPresets(presets.map(p => (p.id === currentPreset.id ? { ...p, ...current } : p)), defaultId);
    },
    create: (name) => {
      const p: AudioPreset = { id: generateId(), name: name.trim() || suggestedPresetName(current), ...current };
      commitPresets([...presets, p], defaultId);
      setCurrentId(p.id);
    },
    rename: (name) => {
      if (!currentPreset || !name.trim()) return;
      commitPresets(presets.map(p => (p.id === currentPreset.id ? { ...p, name: name.trim() } : p)), defaultId);
    },
    toggleDefault: () => {
      if (!currentPreset) return;
      commitPresets(presets, defaultId === currentPreset.id ? undefined : currentPreset.id);
    },
    // The settings stay on screen, now as "no preset": deleting a preset is
    // not a reason to jump somewhere else in the tune.
    remove: () => {
      if (!currentPreset) return;
      commitPresets(presets.filter(p => p.id !== currentPreset.id), defaultId === currentPreset.id ? undefined : defaultId);
      setCurrentId(null);
    },
  };

  /** The clip of what is on screen (2026-10-15): the region, with the
   *  effects carried by a preset if they were changed. Greyed when the clip
   *  would be the file itself, unchanged. */
  const wholeFile = region.start < 0.05 && region.end > duration - 0.05;
  const onExtractClip = binding?.onExtractClip;
  // Clips come out of a file entry: none, no clip (a player loaded by hooks).
  const extract = !onExtractClip || !entry ? undefined
    : wholeFile && neutralEffects(current) ? null
    : () => onExtractClip({ entry, settings: current, presetName: currentPreset?.name ?? null });

  /** A position on the waveform from a pointer's x. */
  const posAt = (clientX: number) => {
    const rect = waveWrapRef.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * durationRef.current;
  };

  // Waveform drag → seek (follows pointer while held — Pointer Events cover
  // mouse, touch and pen with one set of listeners; the mouse-only version
  // of this never worked on mobile at all).
  const onWaveDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const doSeek = (ev: PointerEvent) => { engine.seek(posAt(ev.clientX)); updateMoving(); };
    doSeek(e);
    const onUp = () => {
      window.removeEventListener('pointermove', doSeek);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', doSeek);
    window.addEventListener('pointerup', onUp);
  };

  // Handle drag. The node gets the new bounds once, on release.
  const onHandleDown = (isStart: boolean) => (e: PointerEvent) => {
    e.preventDefault(); e.stopPropagation();
    const onMove = (ev: PointerEvent) => {
      const pos = posAt(ev.clientX);
      const r = regionRef.current;
      setRegion(isStart
        ? { start: Math.min(pos, r.end - MIN_REGION_S), end: r.end }
        : { start: r.start, end: Math.max(pos, r.start + MIN_REGION_S) });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      engine.applyRegion();
      loopOn();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const setStartHere = () => {
    const r = regionRef.current;
    const start = Math.min(engine.position(), r.end - MIN_REGION_S);
    setRegion({ start, end: r.end });
    engine.seek(start);
    loopOn();
  };
  const setEndHere = () => {
    const r = regionRef.current;
    setRegion({ start: r.start, end: Math.max(engine.position(), r.start + MIN_REGION_S) });
    engine.applyRegion();
    loopOn();
  };
  /** Where the cross takes the region back to: the home when there is one,
   *  else the whole. */
  const homeRegion = (): Region => {
    const home = hooks?.home;
    const d = durationRef.current;
    const start = home ? Math.max(0, Math.min(home.start, d - MIN_REGION_S)) : 0;
    return { start, end: home ? Math.max(start + MIN_REGION_S, Math.min(home.end, d)) : d };
  };
  const resetRegion = () => {
    const h = homeRegion();
    setRegion(h);
    engine.seek(h.start);
  };
  /** Nothing for the cross to take off: the region is already its home —
   *  to the hundredth, as sameSettings judges a bound. */
  const home = homeRegion();
  const atHome = Math.abs(region.start - home.start) < 0.01 && Math.abs(region.end - home.end) < 0.01;

  /** The loop placed finely (loopEditor.tsx, 2026-12-22, the user): offered
   *  in a card's player and under a score, not where a passage is only being
   *  chosen (bare) nor on the audio sync's full page. */
  const loopEditable = !hooks?.bare && !hooks?.noLoopEditor;
  const openLoopEditor = () => {
    // Once: a double click, or Space on the button still focused under the
    // dialog, opened a second editor on the same engine (the review of
    // 2026-12-22).
    if (editorOpenRef.current) return;
    editorOpenRef.current = true;
    /** Given back on Cancel, when it is still in the loop. */
    const wasAt = engine.position();
    void import('./loopEditor').then(({ showLoopEditor }) => { closeEditorRef.current = showLoopEditor({
      engine,
      duration: durationRef.current,
      origin: originRef.current,
      region: { ...regionRef.current },
      passStarts: marksRef.current.at,
      // The player looping its region: the join is what it will hear.
      joinAtOpen: repeatRef.current,
      // The editor borrowed the engine's region and loop to listen with:
      // they are put back — the new region if one was applied, which turns
      // the loop on as any bound set does (loopOn).
      onClose: (applied) => {
        editorOpenRef.current = false;
        closeEditorRef.current = null;
        engine.pause();
        if (applied) {
          setRegion(applied);
          loopOn();
        }
        const r = regionRef.current;
        engine.setRegionBounds(r.start, r.end);
        engine.setRepeat(repeatRef.current);
        engine.seek(!applied && wasAt >= r.start && wasAt <= r.end ? wasAt : r.start);
        updateMoving();
      },
    }); }, (e: unknown) => {
      editorOpenRef.current = false;
      alertModal(t('audioPlayer.loopEditor.title'), describeFailure(e, m => m));
    });
  };

  if (status.kind !== 'ready') {
    return (
      <div style={{ width: '100%', padding: '14px 16px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: '10px', ...(score?.fill ? { flex: '1 1 0', minHeight: 0 } : {}) }}>
        {/* The score is there before the sound is: something to read. */}
        {score && (
          <SyncedScore
            abc={score.abc} meter={score.meter} follow={score.follow} engine={null} region={null}
            transpose={score.keyShift ?? 0} playing={false} maxHeight={score.maxHeight} minHeight={score.minHeight} face={score.face}
            fill={score.fill} editor={score.editor}
          />
        )}
        {score?.below && <NodeSlot node={score.below} />}
        <div class={`text-2xs text-center py-5 ${status.kind === 'error' ? 'text-danger' : 'text-dim'}`}>
          {status.kind === 'loading' ? t('audioPlayer.loading') : t('audioPlayer.error', { msg: status.msg })}
        </div>
        {/* No transport yet, or none at all: the full page's button where the
            row's end will be — on the full page it is the way out. */}
        {score?.rowEnd && <div class="flex justify-end">{score.rowEnd}</div>}
      </div>
    );
  }

  // The player's own width, not the screen's: it lives in a dialog, and the
  // waveform already measures it. Narrower than the row needs (2026-11-20,
  // the user), the tempo alone stays, across the width, and transposition
  // and pitch are behind a tuning fork — the synth's own key button — that
  // unfolds them under it: one under the other, the three took three lines
  // from the score above.
  const inRow = waveW >= rowMinW;
  /** The skip buttons (the transport, below). Not width-based: a phone
   *  turned sideways still has no keys. */
  const touchSkips = !hooks?.bare && isTouchPrimaryDevice();
  // Measured before the first paint (halvesW): 0 only while nothing is drawn.
  const stacked = halvesW > waveW;
  const keyMoved = effects.transpose !== AUDIO_LIMITS.transpose.def || effects.pitch !== AUDIO_LIMITS.pitch.def;
  const bars = status.waveform;
  const n = bars.length;
  const barW = Math.max(1, (waveW / n) * 0.65);
  const gap = waveW / n;

  return (
    <div ref={rootRef} style={{ width: '100%', padding: '14px 16px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: '10px', ...(score?.fill ? { flex: '1 1 0', minHeight: 0 } : {}) }}>
      {binding && (
        <PresetHeader
          presets={presets}
          currentId={currentId}
          defaultId={defaultId}
          dirty={dirty}
          suggestedName={suggestedPresetName(current)}
          naming={naming}
          setNaming={setNaming}
          onChoose={choosePreset}
          actions={presetActions}
        />
      )}

      {score && (
        <SyncedScore
          abc={score.abc}
          meter={score.meter}
          follow={score.follow}
          engine={engine}
          region={region}
          transpose={effects.transpose + (score.keyShift ?? 0)}
          playing={playing}
          voice={voice}
          maxHeight={score.maxHeight}
          minHeight={score.minHeight}
          face={score.face}
          fill={score.fill}
          editor={score.editor}
        />
      )}
      {score?.below && <NodeSlot node={score.below} />}

      {/* Waveform */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <div
          ref={waveWrapRef}
          style={{ position: 'relative', height: `${WAVE_H}px`, cursor: 'pointer', userSelect: 'none', touchAction: 'none' }}
          onPointerDown={onWaveDown}
        >
          <svg
            ref={waveSvgRef}
            height={WAVE_H}
            width={waveW}
            viewBox={`0 0 ${waveW} ${WAVE_H}`}
            style={{ display: 'block', width: '100%', pointerEvents: 'none' }}
          >
            {/* No `fill` here: updateMoving owns it. */}
            {bars.map((v, i) => {
              const h = Math.max(3, v * WAVE_H * 0.8 + WAVE_H * 0.08);
              return <rect key={i} x={i * gap} y={(WAVE_H - h) / 2} width={barW} height={h} rx={1} />;
            })}
          </svg>
          <div
            ref={playheadRef}
            style={{ position: 'absolute', top: 0, bottom: 0, width: '1px', background: 'var(--color-accent)', pointerEvents: 'none', zIndex: 3 }}
          />
          {/* Wider invisible hit box than the visible bar — a 3px target is
              unusable with a finger on mobile. */}
          {([true, false] as const).map(isStart => (
            <div
              key={String(isStart)}
              style={{
                position: 'absolute', top: 0, bottom: 0, width: '20px', cursor: 'ew-resize', zIndex: 4,
                transform: 'translateX(-10px)', touchAction: 'none', display: 'flex', justifyContent: 'center',
                left: `${((isStart ? region.start : region.end) / duration) * 100}%`,
              }}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={onHandleDown(isStart)}
            >
              {/* Green for the start, blue for the end (2026-12-22, the user):
                  the colours of the buttons that set them, and of the bounds
                  on the score above, in the audio sync. */}
              <div style={{ width: '3px', height: '100%', background: isStart ? 'var(--bound-in)' : 'var(--bound-out)', pointerEvents: 'none' }} />
            </div>
          ))}
          {/* The score's passes, ON the waveform (the user, 2026-10-28): a
              full-height line where each starts, and its number at the top
              just after it — pressed, it goes there. Under the region's
              handles (z 4), over the bars. */}
          {marks.map((at, i) => (
            <div key={at}>
              <div
                style={{
                  position: 'absolute', top: 0, bottom: 0, width: '2px', zIndex: 2, pointerEvents: 'none',
                  left: `${(at / duration) * 100}%`, transform: 'translateX(-1px)',
                  background: currentMark === i ? 'var(--color-accent)' : 'var(--color-primary)', opacity: currentMark === i ? 0.9 : 0.45,
                }}
              />
              <button
                type="button"
                title={t('sessions.follow.toPass', { n: i + 1 })}
                class={`absolute top-0 z-[3] px-1 rounded-sm text-2xs leading-[14px] font-mono font-semibold tabular-nums cursor-pointer transition-colors ${currentMark === i ? 'bg-accent text-white' : 'bg-surface/85 text-muted hover:text-primary'}`}
                style={{ left: `calc(${(at / duration) * 100}% + 3px)` }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); engine.seek(at); updateMoving(); }}
              >
                {i + 1}
              </button>
            </div>
          ))}
        </div>
        <div class="flex justify-between text-2xs font-mono text-dim">
          <span ref={timeCurrentRef} />
          {/* The region's times open the loop editor, as a detection's times
              open the bound editor in an analysis — a pencil says so. */}
          {loopEditable ? (
            <button
              type="button"
              class="inline-flex items-center gap-1 bg-transparent border-0 p-0 font-mono text-2xs text-dim cursor-pointer hover:text-primary"
              title={t('audioPlayer.loopEditor.open')}
              aria-label={t('audioPlayer.loopEditor.open')}
              onClick={openLoopEditor}
            >
              {`${fmtTime(origin + region.start)} → ${fmtTime(origin + region.end)}`}
              <PencilIcon size={12} />
            </button>
          ) : (
            <span class="text-center">{`${fmtTime(origin + region.start)} → ${fmtTime(origin + region.end)}`}</span>
          )}
          <span>{fmtTime(origin + duration)}</span>
        </div>
      </div>

      {/* Transport: two halves (TRANSPORT_GAP_PX, halvesW) — side by side,
          held apart, or each centred on a line of its own. */}
      <div ref={transportRef} style={stacked
        ? { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: `${TRANSPORT_GAP_PX}px` }
        : { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: `${TRANSPORT_GAP_PX}px` }}>
        <div ref={playsRef} style={stacked ? STACKED_HALF_STYLE : HALF_STYLE}>
          {/* Either side of Play, on a touch screen only, an icon and no
              figure (the user, 2026-12-22): a computer has ← → for it, as
              YouTube or VLC have nothing else, and a phone has no keys —
              the practice apps with a waveform (Moises, Transcriby) keep
              such buttons there, the waveform's tap being taken by seeking.
              Not bare: the row of a passage being chosen holds on a phone
              without them. */}
          {touchSkips && (
            <TransportButton html={skipIcon('back')} title={t('audioPlayer.skipBack.title')} onClick={() => skip(-SKIP_S)} />
          )}
          <TransportButton
            html={playing ? pauseIcon() : playIcon()}
            // The keys said here, where a computer's hover finds them: no
            // button there shows them any more.
            title={t(IS_MAC ? 'audioPlayer.playKeyMac' : 'audioPlayer.playKey')}
            onClick={() => engine.toggle()}
          />
          {touchSkips && (
            <TransportButton html={skipIcon('forward')} title={t('audioPlayer.skipForward.title')} onClick={() => skip(SKIP_S)} />
          )}
          {/* Bare, no Stop: play and pause choose a passage, and the row then
              holds on a phone (the review of 2026-11-28). */}
          {!hooks?.bare && <TransportButton html={stopIcon()} title={t('audioPlayer.stop')} onClick={() => engine.stop()} />}
          <TransportButton
            html={repeatIcon()}
            title={t('audioPlayer.repeat')}
            active={repeat}
            onClick={() => { const next = !repeat; setRepeat(next); engine.setRepeat(next); }}
          />
          {score && (
            <VoiceButton
              html={noteIcon()}
              title={t('audioPlayer.voice')}
              active={voice}
              // within the tap: the synth's audio is unlocked here (iOS)
              onClick={() => { unlockAbcjsAudio(); setVoice(v => !v); }}
            />
          )}
        </div>
        <div ref={passageRef} style={stacked ? STACKED_HALF_STYLE : HALF_STYLE}>
          {/* One group, the score viewer's too (styles.css, `.bound-group`).
              The bounds taken off: a cross, as the score viewer's (the user,
              2026-11-28) — "Clear" read as clearing the recording; greyed
              with nothing to take off, as there. */}
          <div class="bound-group">
            <BoundSeg cls="bound-seg-in" html={boundIcon('in', 12)} title={t('audioPlayer.setStart.title')} onClick={setStartHere} />
            <BoundSeg cls="bound-seg-out" html={boundIcon('out', 12)} title={t('audioPlayer.setEnd.title')} onClick={setEndHere} />
            <BoundSeg cls="bound-seg-clear" html={crossIcon(12)} title={t('audioPlayer.reset.title')} onClick={resetRegion} disabled={atHome} />
          </div>
          {!inRow && !hooks?.bare && (
            // An icon, the names in its tooltip: worded, it did not fit the row
            // of a 360 px phone (measured: 341 px wanted for 320).
            <button
              type="button"
              title={t('audioPlayer.keySettings')}
              aria-label={t('audioPlayer.keySettings')}
              aria-expanded={slidersOpen}
              // In the accent while one of them is moved: a transposition behind
              // a closed button would otherwise go unnoticed.
              class={`min-h-8 px-2 inline-flex items-center gap-1 text-2xs font-medium bg-transparent border rounded-md cursor-pointer ${
                slidersOpen || keyMoved ? 'border-accent text-accent' : 'border-border text-dim hover:border-dim hover:text-muted'}`}
              onClick={() => setSlidersOpen(o => !o)}
            >
              <TuningForkIcon size={14} />
              <span class={`inline-flex transition-transform ${slidersOpen ? 'rotate-180' : ''}`}><ChevronDownIcon size={12} /></span>
            </button>
          )}
          {/* Last, at the right. */}
          {score?.rowEnd}
        </div>
      </div>

      {/* Sliders: the three in a row; or the tempo, and under it what the
          fork unfolds. */}
      {!hooks?.bare && <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '12px' }}>
        <div ref={slidersRef} style={inRow
          ? { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '0 16px' }
          : { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '10px 0' }}>
          <Slider label={t('audioPlayer.tempo')} min={AUDIO_LIMITS.tempo.min} max={AUDIO_LIMITS.tempo.max} step={1} def={AUDIO_LIMITS.tempo.def}
            fmt={v => `${v}%`} value={effects.tempo} onChange={v => setEffect({ tempo: v })} />
          {(inRow || slidersOpen) && <>
          <Slider label={t('audioPlayer.transpose')} min={AUDIO_LIMITS.transpose.min} max={AUDIO_LIMITS.transpose.max} step={1} def={AUDIO_LIMITS.transpose.def}
            fmt={v => `${v >= 0 ? '+' : ''}${v} st`} value={effects.transpose} onChange={v => setEffect({ transpose: v })} />
          <Slider label={t('audioPlayer.pitch')} min={AUDIO_LIMITS.pitch.min} max={AUDIO_LIMITS.pitch.max} step={1} def={AUDIO_LIMITS.pitch.def}
            fmt={v => `${v >= 0 ? '+' : ''}${v} ¢`} value={effects.pitch} onChange={v => setEffect({ pitch: v })} />
          </>}
        </div>
      </div>}

      {/* Under the sliders, Save and what writes (the user, 2026-10-10) —
          as under the score viewer's source. */}
      {binding && (
        <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '10px' }}>
          <PresetFooter
            current={currentPreset}
            dirty={dirty}
            suggestedName={suggestedPresetName(current)}
            setNaming={setNaming}
            actions={presetActions}
            onExtract={extract}
          />
        </div>
      )}
    </div>
  );
}

/** Mounts a player for `entry` into a fresh element. Unmount it with
 *  unmountAudioPlayer when its dialog goes. With `presets`, it has its preset
 *  bar; without, it is the bare player. */
export function renderAudioPlayer(entry: FileEntry, presets?: AudioPresetsBinding, handle?: AudioPlayerHandle): HTMLElement {
  const host = document.createElement('div');
  host.style.width = '100%';
  render(<AudioPlayer entry={entry} binding={presets} handle={handle} />, host);
  return host;
}

export function unmountAudioPlayer(host: HTMLElement): void {
  render(null, host);
}
