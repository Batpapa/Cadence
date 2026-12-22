import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { Detection } from '../../model';
import { snowfall } from './snowfall';
import { butterfly } from './butterfly';
import { liner } from './liner';

// ── Little animations over the live recording, for a few tunes ──────────────
// A tester's suggestion (2026-12-22: snow on Jingle Bells), kept for the fun
// of it: it says nothing, measures nothing, and ignoring it breaks nothing.
// Never caught by a click (pointer-events: none), and nothing at all for
// whoever asked the system for less motion.
//
// An animation runs while its tune's detection is open, and winds down on its
// own when it closes (the flakes in the air finish their fall, the butterfly
// flies off the screen): it never cuts out at once. The liner's is a scene,
// played to its end.

export type TuneEffectKind = 'snow' | 'butterfly' | 'liner';

/** By TheSession tune id ("thesession:<id>", model.ts), and by name for a card
 *  of the user's own, which the merged index knows as "card:<id>". */
const EFFECTS: { ids: string[]; title: RegExp; kind: TuneEffectKind }[] = [
  { ids: ['thesession:11656'], title: /^jingle bells$/i, kind: 'snow' },
  { ids: ['thesession:440'], title: /^christmas eve$/i, kind: 'snow' },
  { ids: ['thesession:10'], title: /^(the )?butterfly(, the)?$/i, kind: 'butterfly' },
  { ids: ['thesession:441'], title: /^john ryan's( polka)?$/i, kind: 'liner' },
];

export function effectOf(d: Pick<Detection, 'tuneId' | 'title'>): TuneEffectKind | null {
  for (const e of EFFECTS) {
    if (e.ids.includes(d.tuneId) || (d.title && e.title.test(d.title.trim()))) return e.kind;
  }
  return null;
}

/** The effect of the tune being played: the latest open detection's. */
export function playingEffect(detections: readonly Detection[]): TuneEffectKind | null {
  for (let i = detections.length - 1; i >= 0; i--) {
    const d = detections[i]!;
    if (d.end === null) {
      const kind = effectOf(d);
      if (kind) return kind;
    }
  }
  return null;
}

/** One frame: draws in layout pixels and says whether anything is left to
 *  draw. `active` false = winding down. */
export type Painter = (g: CanvasRenderingContext2D, w: number, h: number, dt: number, active: boolean) => boolean;

/** Each its own canvas: one winds down while the next starts (Jingle Bells
 *  then The Butterfly in one set). */
export function TuneEffects({ kind }: { kind: TuneEffectKind | null }) {
  return (
    <>
      <OverlayAnimation active={kind === 'snow'} create={snowfall} />
      <OverlayAnimation active={kind === 'butterfly'} create={butterfly} />
      <OverlayAnimation active={kind === 'liner'} create={liner} />
    </>
  );
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function OverlayAnimation({ active, create }: { active: boolean; create: () => Painter }) {
  const [shown, setShown] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (active && !reducedMotion()) setShown(true);
  }, [active]);

  useEffect(() => {
    if (!shown) return;
    const canvas = canvasRef.current;
    const g = canvas?.getContext('2d');
    if (!canvas || !g) return;
    const paint = create();
    let w = 0, h = 0, last = performance.now();
    // The canvas is laid out in the zoomed page's pixels (zoomService.ts):
    // its backing store follows the on-screen size, drawing stays in layout
    // pixels — the same sizing as BoundEditor's fitCanvas.
    const fit = () => {
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      if (cw === w && ch === h) return;
      w = cw; h = ch;
      const scale = (canvas.getBoundingClientRect().width / Math.max(1, cw)) * (window.devicePixelRatio || 1);
      canvas.width = Math.round(cw * scale);
      canvas.height = Math.round(ch * scale);
      g.setTransform(scale, 0, 0, scale, 0, 0);
    };
    let rafId = requestAnimationFrame(function frame(now) {
      // A hidden tab stops the frames: nothing jumps the whole gap on return.
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      fit();
      g.clearRect(0, 0, w, h);
      if (!paint(g, w, h, dt, activeRef.current) && !activeRef.current) { setShown(false); return; }
      rafId = requestAnimationFrame(frame);
    });
    return () => cancelAnimationFrame(rafId);
    // eslint-disable-next-line
  }, [shown]);

  if (!shown) return null;
  return createPortal(
    <canvas ref={canvasRef} aria-hidden="true" class="fixed inset-0 w-full h-full pointer-events-none" style={{ zIndex: 70 }} />,
    document.body,
  );
}
