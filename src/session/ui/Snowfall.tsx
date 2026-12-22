import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { Detection } from '../model';

// ── Snow over the live recording while Jingle Bells is being played ─────────
// A tester's suggestion (2026-12-22), kept for the fun of it: it says nothing,
// measures nothing, and ignoring it breaks nothing. Never caught by a click
// (pointer-events: none), and nothing at all for whoever asked the system for
// less motion.
//
// The snow starts with the detection and stops spawning when it closes; the
// flakes already in the air finish their fall, so it never cuts out at once.

/** TheSession's tune 11656 — and a card of the user's own that bears the name,
 *  which the merged index knows as "card:<id>". */
export function isJingleBells(d: Pick<Detection, 'tuneId' | 'title'>): boolean {
  if (d.tuneId === 'thesession:11656') return true;
  return !!d.title && /\bjingle bells\b/i.test(d.title);
}

interface Flake {
  x: number; y: number; r: number;
  vy: number;           // layout px per second
  sway: number;         // amplitude of the drift, layout px
  phase: number; freq: number;
  alpha: number;
}

/** The mean of spawn()'s speeds: 25 + 2.75 × 12 + 7.5, layout px per second. */
const MEAN_SPEED = 65.5;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function Snowfall({ falling }: { falling: boolean }) {
  const [shown, setShown] = useState(false);
  const fallingRef = useRef(falling);
  fallingRef.current = falling;
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (falling && !reducedMotion()) setShown(true);
  }, [falling]);

  useEffect(() => {
    if (!shown) return;
    const canvas = canvasRef.current;
    const g = canvas?.getContext('2d');
    if (!canvas || !g) return;
    const flakes: Flake[] = [];
    let w = 0, h = 0, spawnDebt = 0, last = performance.now();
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
    const spawn = (y: number) => {
      const r = 1.5 + Math.random() * 2.5;
      flakes.push({
        x: Math.random() * w, y, r,
        vy: 25 + r * 12 + Math.random() * 15, // MEAN_SPEED on average
        sway: 10 + Math.random() * 25,
        phase: Math.random() * Math.PI * 2,
        freq: 0.4 + Math.random() * 0.8,
        alpha: 0.6 + Math.random() * 0.4,
      });
    };
    let rafId = requestAnimationFrame(function frame(now) {
      // A hidden tab stops the frames: no flake jumps the whole gap on return.
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      fit();
      if (fallingRef.current) {
        // A steady flow, not a stock: about one flake per 12 px of width on
        // screen once the first ones reach the bottom, so as many are born
        // each second as that count over the time a flake takes to cross.
        // Filling a stock within the first seconds and sending each flake
        // back to the top made one dense band fall first, the flow evening
        // out only over the next crossings (the user, 2026-12-22).
        const onScreen = Math.min(140, Math.round(w / 12));
        spawnDebt += dt * onScreen * MEAN_SPEED / Math.max(1, h);
        while (spawnDebt >= 1) { spawn(-5); spawnDebt -= 1; }
      }
      g.clearRect(0, 0, w, h);
      // White with a grey rim: seen on the dark themes and on the light one.
      g.fillStyle = '#ffffff';
      g.strokeStyle = 'rgba(100, 116, 139, 0.55)';
      g.lineWidth = 0.75;
      for (let i = flakes.length - 1; i >= 0; i--) {
        const f = flakes[i]!;
        f.y += f.vy * dt;
        f.phase += f.freq * dt;
        if (f.y - f.r > h) { flakes.splice(i, 1); continue; }
        g.globalAlpha = f.alpha;
        g.beginPath();
        g.arc(f.x + Math.sin(f.phase) * f.sway, f.y, f.r, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      }
      g.globalAlpha = 1;
      if (!fallingRef.current && flakes.length === 0) { setShown(false); return; }
      rafId = requestAnimationFrame(frame);
    });
    return () => cancelAnimationFrame(rafId);
  }, [shown]);

  if (!shown) return null;
  return createPortal(
    <canvas ref={canvasRef} aria-hidden="true" class="fixed inset-0 w-full h-full pointer-events-none" style={{ zIndex: 70 }} />,
    document.body,
  );
}
