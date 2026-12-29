import { render } from 'preact';
import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../services/i18nService';
import { showModal, closeModal, closeModalOf, askUnsavedChanges, MODAL_W } from './modal';
import { onTop } from './onTop';
import { ResetIcon, MagnetIcon, PlayIcon, PauseIcon, RepeatIcon, iconElement } from './icons';
import { IconButton } from './ui';
import { isTouchPrimaryDevice } from '../services/device';
import {
  contextWindow, waveformFitsContext, clampBound, findSnap,
  LOUPE_HALF_S, SNAP_TOLERANCE_S, CTX_SNAP_PX, type SnapMark,
} from '../session/boundEditorModel';
import { fmtFine, fmtShort, fmtDelta, cssVar, fitCanvas, drawWave } from '../session/ui/waveCanvas';
import type { PeakBuffer } from '../session/audio/localWaveform';
import type { AudioEngine } from './audioEngine';
import { JOIN_PRE_S, joinFrom, joinRewind, peaksFromSamples, type Span } from './loopEditorModel';

// ── The loop editor ──────────────────────────────────────────────────────────
// The audio player's region, placed finely (2026-12-22, a tester: a loop he
// can play along with "without a break in the rhythm"). The analyser's bound
// editor (session/ui/BoundEditor.tsx) is the model — the same two strips, the
// same gestures, its decisions kept and argued there: the context strip to see
// and aim (drag a handle, touch to listen), the magnifier to place, in which
// the sound moves under a mark that stands still; the arrows by a quarter of a
// second; nothing written before Apply.
//
// What is a loop's own:
// - THE JOIN. A loop is judged where its end runs into its start, not at one
//   bound: "Join" plays the last two seconds, on into the first two, round and
//   round (the user's choice) — through the player's engine, which loops
//   without a seam, so what is heard is the loop as it will play.
// - THE PLAYER'S SOUND. Its engine, at its tempo and transposition (the
//   user's choice: the loop is set at the speed it will be worked at), and
//   its decoded samples for the waveform — nothing read twice.
// - The marks: the stopped play head, as in the bound editor, and with a
//   score aligned the starts of its passes, for a loop of exactly one.
// No neighbours, no evidence, no links: a recording on a card has none.

/** One press of an arrow, and with Shift — the bound editor's (NUDGE_S). */
const NUDGE_S = 0.25;
const NUDGE_COARSE_S = 2;
/** Listening at a bound starts this much before it, and Loop goes on this
 *  much past it (BoundEditor, PRE_ROLL_S / POST_ROLL_S, settled by ear). */
const PRE_ROLL_S = 2;
const POST_ROLL_S = 2;
/** Travel below which a press on the magnifier is a click (BoundEditor). */
const LOUPE_CLICK_SLOP_PX = 4;

interface LoopEditorProps {
  engine: AudioEngine;
  peaks: PeakBuffer;
  duration: number;
  /** Added to every time shown: the recording's, for a passage of one. */
  origin: number;
  /** The region the editor opens on, and Reset goes back to. */
  opening: Span;
  /** Where the score's passes start (the player's marks), when aligned. */
  passStarts: number[];
  /** Join on at the opening: when the player loops its region, its join is
   *  what will be heard over and over (the user, 2026-12-22). */
  joinAtOpen: boolean;
  onDraft: (draft: Span) => void;
  resetRef: { current: (() => void) | null };
}

/** "]→[": the loop's end, in its bound's blue, running into its start, in
 *  its green — the colours of the handles and buttons (styles.css,
 *  --bound-out / --bound-in), so the button needs no word (the user,
 *  2026-12-22). */
function JoinIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size * 1.25} height={size} viewBox="0 0 30 24" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 5h4v14H3" stroke="var(--bound-out)" />
      <path d="M11 12h8" stroke="currentColor" />
      <path d="M16 8.5l3.5 3.5-3.5 3.5" stroke="currentColor" />
      <path d="M27 5h-4v14h4" stroke="var(--bound-in)" />
    </svg>
  );
}

function LoopEditor({ engine, peaks, duration, origin, opening, passStarts, joinAtOpen, onDraft, resetRef }: LoopEditorProps) {
  const reach: [number, number] = [0, duration];
  const [draft, setDraftState] = useState<Span>({ ...opening });
  const [bound, setBound] = useState<'start' | 'end'>('start');
  const [magnet, setMagnet] = useState(true);
  // Two switches and Play, which plays what they say (the user, 2026-12-22:
  // "play/pause says whether it plays, Join whether it joins", and the
  // looping of the two seconds around "apart, as in the bound editor"):
  // - Join: WHERE — the loop's end running into its start, or the bound
  //   being worked on;
  // - Loop: whether the four seconds around it come round again, or play
  //   straight on. Off at the opening, as the bound editor's.
  /** Where: at the join, or at the bound. */
  const [join, setJoinState] = useState(joinAtOpen);
  /** Round and round, two seconds either side of where. */
  const [loop, setLoopState] = useState(false);
  const [playing, setPlaying] = useState(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const active = bound === 'start' ? draft.start : draft.end;
  const activeRef = useRef(active);
  activeRef.current = active;
  const joinRef = useRef(join);
  joinRef.current = join;
  const setJoin = (on: boolean) => { joinRef.current = on; setJoinState(on); };
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const setLoop = (on: boolean) => { loopRef.current = on; setLoopState(on); };
  /** Whether the head has been PUT somewhere: until then it is no mark. */
  const headSetRef = useRef(false);
  /** The loop the engine was given to listen to the join, which a drag does
   *  not change until it ends (rearm): the rewind follows the engine's loop,
   *  not the draft — following the draft sent the sound past the engine's
   *  end over and over during a drag (the review of 2026-12-22). */
  const joinSpanRef = useRef<Span>({ ...opening });
  const rootRef = useRef<HTMLDivElement>(null);

  const ctxBoxRef = useRef<HTMLDivElement>(null);
  const ctxCvRef = useRef<HTMLCanvasElement>(null);
  const loupeBoxRef = useRef<HTMLDivElement>(null);
  const loupeCvRef = useRef<HTMLCanvasElement>(null);
  const ctxHeadRef = useRef<HTMLDivElement>(null);
  const loupeHeadRef = useRef<HTMLDivElement>(null);
  const handleRefs = { start: useRef<HTMLDivElement>(null), end: useRef<HTMLDivElement>(null) };

  const setDraft = (next: Span) => {
    draftRef.current = next;
    setDraftState(next);
    onDraft(next);
  };

  const passes: SnapMark[] = passStarts
    .filter(at => at >= 0 && at <= duration)
    .map((at, i) => ({ t: at, pass: { n: i + 1 } }));
  /** The marks at this instant: the head only stopped and once put somewhere
   *  — a running head is a sweep, not a place (BoundEditor, marksNow). */
  const marksNow = (): SnapMark[] =>
    headSetRef.current && !engine.isPlaying() ? [...passes, { t: engine.position(), head: true }] : passes;

  const moveTo = (v: number, { snap = true } = {}) => {
    const target = snap && magnet ? (findSnap(v, marksNow())?.t ?? v) : v;
    setDraft(clampBound(bound, target, draftRef.current, reach));
  };

  /** Held while a handle is dragged, so the strip keeps the scale the finger
   *  is read through (BoundEditor). */
  const [heldWin, setHeldWin] = useState<[number, number] | null>(null);
  const win = heldWin ?? contextWindow(draft.start, draft.end, duration);
  /** For the frame loop, registered once (BoundEditor, winRef). */
  const winRef = useRef(win);
  winRef.current = win;

  // ── Listening, through the player's engine ─────────────────────────────────
  // The engine's region and loop are borrowed while the editor is open, and
  // given back by the player when it closes (audioPlayer.tsx, openLoopEditor).
  /** The whole sound, straight on from `at`. */
  const playStraight = (at: number) => {
    engine.setRegionBounds(0, duration);
    engine.setRepeat(false);
    engine.seek(Math.max(0, Math.min(duration, at)));
    headSetRef.current = true;
    void engine.play();
  };
  /** A press on a strip: listen THERE, once — the join and the loop go off,
   *  as the bound editor's loop does on a press. */
  const playFrom = (at: number) => { setJoin(false); setLoop(false); playStraight(at); };
  /** Two seconds either side of `c`, round and round: the bound editor's
   *  loop, through the engine's own, which has no seam. */
  const playAround = (c: number) => {
    const lo = Math.max(0, c - PRE_ROLL_S), hi = Math.min(duration, c + POST_ROLL_S);
    engine.setRegionBounds(lo, hi);
    engine.setRepeat(true);
    engine.seek(lo);
    headSetRef.current = true;
    void engine.play();
  };
  /** The join: from the lead-in to the loop's end, on into its start, and
   *  the loop on round as the player will play it — or, with Loop, only the
   *  four seconds around the join, again and again (joinRewind). */
  const playJoin = () => {
    const d = draftRef.current;
    joinSpanRef.current = { ...d };
    engine.setRegionBounds(d.start, d.end);
    engine.setRepeat(true);
    engine.seek(joinFrom(d));
    headSetRef.current = true;
    void engine.play();
  };
  /** Play, as the two switches say. */
  const start = () => {
    if (joinRef.current) playJoin();
    else if (loopRef.current) playAround(activeRef.current);
    else playStraight(activeRef.current - PRE_ROLL_S);
  };
  const stop = () => engine.pause();
  /** A bound moved: whatever was playing was about the old one — again from
   *  the lead-in, but only if something was playing (BoundEditor). */
  const rearm = () => { if (engine.isOn()) start(); };
  /** A switch flipped while it plays changes what is heard at once;
   *  stopped, it only says what Play will play. */
  const toggleJoin = () => { setJoin(!joinRef.current); rearm(); };
  const toggleLoop = () => { setLoop(!loopRef.current); rearm(); };

  // Leaving takes the sound with it; the player puts its region back.
  useEffect(() => {
    engine.pause();
    return () => engine.pause();
    // eslint-disable-next-line
  }, []);

  // The frame loop: the heads, the join's rewind, and the engine stopping on
  // its own at the end of the sound. Reads refs only — registered once.
  useEffect(() => {
    let raf = 0;
    let was = false;
    const step = () => {
      raf = requestAnimationFrame(step);
      const now = engine.isPlaying();
      if (now !== was) { was = now; setPlaying(now); }
      if (!now) { paintHeads(); return; }
      if (joinRef.current && loopRef.current) {
        const back = joinRewind(engine.position(), joinSpanRef.current);
        if (back !== null) engine.seek(back);
      }
      paintHeads();
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line
  }, []);

  // ── Painting ───────────────────────────────────────────────────────────────
  const paintHeads = () => {
    const h = engine.position();
    const show = headSetRef.current;
    const ctxBox = ctxBoxRef.current, ctxHead = ctxHeadRef.current;
    if (ctxBox && ctxHead) {
      const [t0, t1] = winRef.current;
      const p = (h - t0) / (t1 - t0);
      ctxHead.style.left = `${p * ctxBox.clientWidth}px`;
      ctxHead.style.opacity = !show || p < 0 || p > 1 ? '0' : '.9';
    }
    const lBox = loupeBoxRef.current, lHead = loupeHeadRef.current;
    if (lBox && lHead) {
      const q = (h - (activeRef.current - LOUPE_HALF_S)) / (2 * LOUPE_HALF_S);
      lHead.style.left = `${q * lBox.clientWidth}px`;
      lHead.style.opacity = !show || q < 0 || q > 1 ? '0' : '.9';
    }
  };

  const drawContext = () => {
    const box = ctxBoxRef.current, cv = ctxCvRef.current;
    if (!box || !cv) return;
    const fitted = fitCanvas(cv, box);
    if (!fitted) return;
    const { g, w, h } = fitted;
    const [t0, t1] = win, span = t1 - t0;
    const X = (tt: number) => ((tt - t0) / span) * w;
    const yWav = Math.round(h * .12), hWav = Math.round(h * .76);

    g.fillStyle = cssVar('--color-accent-dim');
    g.fillRect(X(draft.start), yWav - 2, Math.max(1, X(draft.end) - X(draft.start)), hWav + 4);
    drawWave(g, w, yWav, hWav, t0, t1, waveformFitsContext(win) ? peaks : null, draft.start, draft.end);

    // The passes, as the waveform under the player numbers them.
    g.fillStyle = cssVar('--color-warn');
    g.font = '600 9px "IBM Plex Mono", ui-monospace, monospace';
    for (const m of passes) {
      const x = X(m.t);
      if (x < 0 || x > w) continue;
      g.globalAlpha = .7;
      g.fillRect(Math.round(x), yWav - 2, 1, hWav + 4);
      g.globalAlpha = 1;
      g.fillText(String(m.pass!.n), Math.round(x) + 3, yWav + 8);
    }
    g.globalAlpha = 1;

    // Straight to the nodes: they land in the canvas's frame (BoundEditor).
    if (handleRefs.start.current) handleRefs.start.current.style.left = `${X(draft.start)}px`;
    if (handleRefs.end.current) handleRefs.end.current.style.left = `${X(draft.end)}px`;
  };

  const drawLoupe = () => {
    const box = loupeBoxRef.current, cv = loupeCvRef.current;
    if (!box || !cv) return;
    const fitted = fitCanvas(cv, box);
    if (!fitted) return;
    const { g, w, h } = fitted;
    const c = active, t0 = c - LOUPE_HALF_S, t1 = c + LOUPE_HALF_S;
    const X = (tt: number) => ((tt - t0) / (t1 - t0)) * w;

    // Which side of the mark is in the loop: it flips with the bound.
    const inFrom = bound === 'start' ? c : t0 - 1;
    const inTo = bound === 'start' ? t1 + 1 : c;
    g.fillStyle = cssVar('--color-accent-dim');
    g.fillRect(X(Math.max(t0, inFrom)), 0, Math.max(0, X(Math.min(t1, inTo)) - X(Math.max(t0, inFrom))), h);
    drawWave(g, w, Math.round(h * .16), Math.round(h * .58), t0, t1, peaks, inFrom, inTo);

    // Half-second ticks, whole seconds taller.
    g.strokeStyle = cssVar('--color-border');
    g.lineWidth = 1;
    for (let k = Math.ceil(t0 * 2) / 2; k <= t1; k += .5) {
      const x = Math.round(X(k)) + .5;
      const whole = Math.abs(k - Math.round(k)) < .01;
      g.beginPath();
      g.moveTo(x, h - Math.round(h * .2));
      g.lineTo(x, h - Math.round(h * (whole ? .08 : .13)));
      g.stroke();
    }

    g.font = '500 9px "IBM Plex Sans", system-ui, sans-serif';
    for (const m of passes) {
      if (m.t < t0 || m.t > t1 || Math.abs(m.t - c) < .01) continue;
      const x = Math.round(X(m.t)) + .5;
      const colour = cssVar('--color-warn');
      g.strokeStyle = colour;
      g.setLineDash([2, 4]);
      g.beginPath();
      g.moveTo(x, Math.round(h * .1));
      g.lineTo(x, h - Math.round(h * .2));
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = colour;
      g.fillText(labelOf(m), x + 3, Math.round(h * .14));
    }
  };

  const labelOf = (m: SnapMark): string =>
    m.head ? t('sessions.bounds.snapHead') : t('sessions.bounds.snapPass', { n: m.pass?.n ?? 0 });

  useEffect(() => { drawContext(); drawLoupe(); paintHeads(); });
  useEffect(() => {
    const onResize = () => { drawContext(); drawLoupe(); paintHeads(); };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  });

  // ── Keyboard ───────────────────────────────────────────────────────────────
  // The arrows place, a quarter second, two with Shift; Space listens — at the
  // bound, or stops whatever plays. The player under this dialog leaves them
  // alone (audioPlayer.tsx, onTop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      const tag = el?.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || el?.isContentEditable) return;
      if (e.altKey || e.metaKey || e.ctrlKey) return;
      // The top layer's keys only (onTop.ts): not under the question this
      // dialog asks, where they moved the draft it was asking about.
      const root = rootRef.current;
      if (!root || !onTop(root, [loupeBoxRef.current, root])) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        moveTo(activeRef.current + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? NUDGE_COARSE_S : NUDGE_S), { snap: false });
        rearm();
      } else if (e.code === 'Space' && !(tag === 'button' && root.contains(el))) {
        // A button of this dialog answers Space itself; one outside it (the
        // player's, focused under it) is not to be pressed.
        e.preventDefault();
        if (e.repeat) return;
        if (engine.isOn()) stop(); else start();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // ── Gestures ───────────────────────────────────────────────────────────────
  const ctxTimeAt = (clientX: number): number => {
    const box = ctxBoxRef.current;
    if (!box) return win[0];
    const r = box.getBoundingClientRect();
    return win[0] + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (win[1] - win[0]);
  };

  const onHandleDown = (which: 'start' | 'end') => (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setBound(which);
    setHeldWin(win);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    // The magnet's reach in pixels here (BoundEditor).
    const boxWidth = ctxBoxRef.current?.getBoundingClientRect().width || 1;
    const reachS = Math.max(SNAP_TOLERANCE_S, (CTX_SNAP_PX * (win[1] - win[0])) / boxWidth);
    const move = (ev: PointerEvent) => {
      const v = ctxTimeAt(ev.clientX);
      const target = magnet ? (findSnap(v, marksNow(), reachS)?.t ?? v) : v;
      setDraft(clampBound(which, target, draftRef.current, win));
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setHeldWin(null);
      rearm();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  /** A press on the strip listens there; the handles alone move a bound. */
  const onCtxDown = (e: PointerEvent) => playFrom(ctxTimeAt(e.clientX));

  const loupeDragRef = useRef<{ x: number; from: number; moved: boolean } | null>(null);
  const onLoupeDown = (e: PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    loupeDragRef.current = { x: e.clientX, from: active, moved: false };
  };
  const onLoupeMove = (e: PointerEvent) => {
    const d = loupeDragRef.current;
    const box = loupeBoxRef.current;
    if (!d || !box) return;
    if (!d.moved && Math.abs(e.clientX - d.x) < LOUPE_CLICK_SLOP_PX) return;
    d.moved = true;
    // The film strip pulled right moves the mark EARLIER. Against the
    // bounding rect, as clientX is, never clientWidth (the app's zoom —
    // BoundEditor, onLoupeMove).
    const width = box.getBoundingClientRect().width || box.clientWidth;
    moveTo(d.from - (e.clientX - d.x) * ((2 * LOUPE_HALF_S) / width));
  };
  const onLoupeUp = (e: PointerEvent) => {
    const d = loupeDragRef.current;
    if (!d) return;
    loupeDragRef.current = null;
    if (d.moved) { rearm(); return; }
    const box = loupeBoxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    playFrom((active - LOUPE_HALF_S) + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (2 * LOUPE_HALF_S));
  };

  // ── Render ─────────────────────────────────────────────────────────────────
  resetRef.current = () => { setDraft({ ...opening }); rearm(); };
  const snapped = magnet ? findSnap(active, marksNow(), 0.002) : null;
  const colourOf = (which: 'start' | 'end') => (which === 'start' ? 'var(--bound-in)' : 'var(--bound-out)');

  const boundBtn = (which: 'start' | 'end', value: number, delta: number) => (
    <button
      class={`rounded-md border px-3 py-1.5 text-left transition-colors cursor-pointer ${
        bound === which ? 'bg-accent/10' : 'border-border bg-bg hover:border-dim'}`}
      style={bound === which ? { borderColor: colourOf(which) } : undefined}
      aria-pressed={bound === which}
      onClick={() => {
        setBound(which);
        // Now: listening starts again from the bound just chosen (BoundEditor).
        activeRef.current = value;
        rearm();
      }}
    >
      <span class="block text-2xs font-medium uppercase tracking-wider" style={{ color: colourOf(which) }}>
        {t(which === 'start' ? 'sessions.bounds.start' : 'sessions.bounds.end')}
      </span>
      <span class="block text-base font-mono font-semibold tabular-nums text-primary leading-snug">{fmtFine(origin + value)}</span>
      <span class="block text-2xs text-warn tabular-nums h-4">{Math.abs(delta) > .004 ? fmtDelta(delta) : ''}</span>
    </button>
  );

  return (
    <div ref={rootRef} class="space-y-4">
      <p class="text-xs text-muted">{t('audioPlayer.loopEditor.length', { d: fmtFine(draft.end - draft.start) })}</p>

      <div class="grid grid-cols-2 gap-2">
        {boundBtn('start', draft.start, draft.start - opening.start)}
        {boundBtn('end', draft.end, draft.end - opening.end)}
      </div>

      {/* ── Context ── */}
      <div>
        <div class="flex items-center justify-between gap-2 mb-1">
          <span class="section-title">{t('sessions.bounds.context')}</span>
          <span class="text-2xs text-dim truncate">{t('sessions.bounds.contextHint')}</span>
        </div>
        <div
          ref={ctxBoxRef}
          class="relative h-[72px] rounded-lg overflow-hidden bg-elevated touch-none select-none cursor-pointer"
          onPointerDown={onCtxDown}
        >
          <canvas ref={ctxCvRef} class="block w-full h-full" />
          {!waveformFitsContext(win) && (
            <span class="absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-2xs text-dim px-3 pointer-events-none">
              {t('sessions.bounds.tooLong')}
            </span>
          )}
          {(['start', 'end'] as const).map(which => (
            <div
              key={which}
              ref={handleRefs[which]}
              class="absolute inset-y-0 w-9 -ml-[18px] flex justify-center z-[3] cursor-ew-resize"
              style={{ left: '0px' }}
              onPointerDown={onHandleDown(which)}
              title={t(which === 'start' ? 'sessions.bounds.start' : 'sessions.bounds.end')}
            >
              {/* In the colours of the player's handles and buttons (styles.css,
                  --bound-in / --bound-out); the bound not being worked on dimmed. */}
              <div class="w-0.5 h-full" style={{ background: colourOf(which), opacity: bound === which ? 1 : .55 }} />
              <div
                class="absolute top-0 w-4 h-4 rounded-b flex items-center justify-center"
                style={{ background: colourOf(which), opacity: bound === which ? 1 : .55 }}
              >
                <span class="block w-1.5 h-2 border-x border-white/70" />
              </div>
            </div>
          ))}
          <div ref={ctxHeadRef} class="absolute inset-y-0 w-0.5 bg-primary pointer-events-none z-[4]" style={{ left: '0px', opacity: 0 }} />
        </div>
        <div class="flex justify-between text-2xs text-dim font-mono tabular-nums mt-0.5">
          {[0, .25, .5, .75, 1].map(f => <span key={f}>{fmtShort(origin + win[0] + (win[1] - win[0]) * f)}</span>)}
        </div>
      </div>

      {/* ── Magnifier ── */}
      <div>
        <div class="flex items-center justify-between gap-2 mb-1">
          <span class="section-title">
            {t('sessions.bounds.loupe')} · {t(bound === 'start' ? 'sessions.bounds.start' : 'sessions.bounds.end')}
          </span>
          <span class="text-2xs text-dim truncate">{t('sessions.bounds.loupeHint')}</span>
        </div>
        <div
          ref={loupeBoxRef}
          class="relative h-[96px] rounded-lg overflow-hidden bg-elevated touch-none select-none cursor-ew-resize"
          onPointerDown={onLoupeDown}
          onPointerMove={onLoupeMove}
          onPointerUp={onLoupeUp}
          onPointerCancel={onLoupeUp}
        >
          <canvas ref={loupeCvRef} class="block w-full h-full" />
          <div class="absolute inset-y-0 left-1/2 -ml-px w-0.5 pointer-events-none z-[3]" style={{ background: colourOf(bound) }}>
            <span class="absolute top-0 -left-[7px] w-4 h-4 rounded-b" style={{ background: colourOf(bound) }} />
          </div>
          <span
            class="absolute left-1/2 -translate-x-1/2 top-5 z-[4] pointer-events-none rounded-full border bg-bg px-2.5 py-0.5 font-mono tabular-nums text-xs font-semibold text-primary whitespace-nowrap"
            style={{ borderColor: colourOf(bound) }}
          >
            {fmtFine(origin + active)}
          </span>
          {snapped && (
            <span class="absolute left-1/2 -translate-x-1/2 bottom-1.5 z-[4] pointer-events-none rounded-full bg-bg px-2 text-2xs text-warn whitespace-nowrap inline-flex items-center gap-1">
              <MagnetIcon size={12} /> {labelOf(snapped)}
            </span>
          )}
          <div ref={loupeHeadRef} class="absolute inset-y-0 w-0.5 bg-primary pointer-events-none z-[4]" style={{ left: '0px', opacity: 0 }} />
        </div>
        <div class="flex justify-between text-2xs text-dim font-mono mt-0.5">
          <span>−4 s</span><span>−2 s</span><span>0</span><span>+2 s</span><span>+4 s</span>
        </div>
      </div>

      {/* ── Transport ── */}
      <div class="flex items-center gap-2 flex-wrap">
        <IconButton
          label={t(playing ? 'sessions.bounds.pause' : 'sessions.bounds.play')}
          size="md"
          class="hover:bg-transparent"
          onClick={() => { if (engine.isOn()) stop(); else start(); }}
        >
          <span class="icon-disc w-9 h-9">{playing ? <PauseIcon size={12} /> : <PlayIcon size={12} />}</span>
        </IconButton>
        {/* The two switches, icons alone (the user, 2026-12-22): the loop's
            is the player's own, the join's says it in the bounds' colours.
            Their names in the tooltip and for screen readers. */}
        <button
          class={`chip min-h-9 min-w-9 px-2 justify-center cursor-pointer ${
            loop ? 'chip-toggle-on' : 'hover:border-accent hover:text-primary'}`}
          aria-pressed={loop}
          aria-label={t('audioPlayer.loopEditor.loop')}
          title={t('audioPlayer.loopEditor.loopHint', { s: PRE_ROLL_S })}
          onClick={toggleLoop}
        >
          <RepeatIcon size={14} />
        </button>
        <button
          class={`chip min-h-9 min-w-9 px-2 justify-center cursor-pointer ${
            join ? 'chip-toggle-on' : 'hover:border-accent hover:text-primary'}`}
          aria-pressed={join}
          aria-label={t('audioPlayer.loopEditor.join')}
          title={t('audioPlayer.loopEditor.joinHint', { s: JOIN_PRE_S })}
          onClick={toggleJoin}
        >
          <JoinIcon size={14} />
        </button>
        <button
          class={`chip ml-auto min-h-9 px-3 cursor-pointer ${
            magnet ? 'chip-toggle-on' : 'hover:border-accent hover:text-primary'}`}
          aria-pressed={magnet}
          title={t(passes.length ? 'audioPlayer.loopEditor.magnetHintPasses' : 'audioPlayer.loopEditor.magnetHint')}
          onClick={() => setMagnet(m => !m)}
        >
          <MagnetIcon size={14} /> {t('sessions.bounds.magnet')}
        </button>
      </div>
      {/* The keys, where there are keys. */}
      {!isTouchPrimaryDevice() && <p class="text-2xs text-dim">{t('sessions.bounds.keyboard')}</p>}
    </div>
  );
}

/** Each sound's envelope, read once (the review of 2026-12-22: every
 *  opening read all of a long file's samples again). */
const peaksOf = new WeakMap<AudioBuffer, PeakBuffer>();

/** Opens the editor over the player, on its engine. `onClose` is told what
 *  was applied, or null — on every way out, so the player can take its
 *  engine back. Returns what closes it, unapplied: for the player going away
 *  while it is open. */
export function showLoopEditor(opts: {
  engine: AudioEngine;
  duration: number;
  origin: number;
  region: Span;
  passStarts: number[];
  joinAtOpen: boolean;
  onClose: (applied: Span | null) => void;
}): () => void {
  const decoded = opts.engine.decoded();
  if (!decoded) { opts.onClose(null); return () => {}; }
  let peaks = peaksOf.get(decoded);
  if (!peaks) {
    peaks = peaksFromSamples(
      Array.from({ length: decoded.numberOfChannels }, (_, c) => decoded.getChannelData(c)),
      decoded.sampleRate,
    );
    peaksOf.set(decoded, peaks);
  }
  const body = document.createElement('div');
  let draft: Span = { ...opts.region };
  const moved = () => Math.abs(draft.start - opts.region.start) > .004 || Math.abs(draft.end - opts.region.end) > .004;
  const unchanged = signal(true);
  const resetRef: { current: (() => void) | null } = { current: null };
  let closed = false;
  const finish = (applied: Span | null) => {
    if (closed) return;
    closed = true;
    render(null, body);
    opts.onClose(applied);
  };

  render(
    <LoopEditor
      engine={opts.engine}
      peaks={peaks}
      duration={opts.duration}
      origin={opts.origin}
      opening={opts.region}
      passStarts={opts.passStarts}
      joinAtOpen={opts.joinAtOpen}
      onDraft={(d) => { draft = d; unchanged.value = !moved(); }}
      resetRef={resetRef}
    />,
    body,
  );

  const apply = () => { closeModal(); finish({ ...draft }); };
  showModal(t('audioPlayer.loopEditor.title'), body, [
    {
      label: t('sessions.bounds.reset'),
      icon: iconElement(ResetIcon, 14),
      align: 'start',
      disabled: unchanged,
      onClick: () => { resetRef.current?.(); },
    },
    { label: t('common.cancel'), onClick: () => { closeModal(); finish(null); } },
    { label: t('common.apply'), primary: true, disabled: unchanged, onClick: apply },
  ], {
    maxWidth: MODAL_W.l,
    pinTop: true,
    onDismiss: () => finish(null),
    guardDismiss: (dismiss) => {
      if (!moved()) return false;
      askUnsavedChanges({
        message: t('unsaved.message.loop'),
        saveLabel: t('common.apply'),
        save: async () => { apply(); return true; },
        discard: () => {},
        proceed: dismiss,
      });
      return true;
    },
  });
  return () => { closeModalOf(body); finish(null); };
}
