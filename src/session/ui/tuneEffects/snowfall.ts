import type { Painter } from './tuneEffects';

// ── Snow (Jingle Bells, Christmas Eve) ──────────────────────────────────────

interface Flake {
  x: number; y: number; r: number;
  vy: number;           // layout px per second
  sway: number;         // amplitude of the drift, layout px
  phase: number; freq: number;
  alpha: number;
}

/** The mean of the flakes' speeds below: 25 + 2.75 × 12 + 7.5, layout px per
 *  second. */
const MEAN_SPEED = 65.5;

export function snowfall(): Painter {
  const flakes: Flake[] = [];
  let spawnDebt = 0;
  return (g, w, h, dt, active) => {
    if (active) {
      // A steady flow, not a stock: about one flake per 12 px of width on
      // screen once the first ones reach the bottom, so as many are born
      // each second as that count over the time a flake takes to cross.
      // Filling a stock within the first seconds and sending each flake
      // back to the top made one dense band fall first, the flow evening
      // out only over the next crossings (the user, 2026-12-22).
      const onScreen = Math.min(140, Math.round(w / 12));
      spawnDebt += dt * onScreen * MEAN_SPEED / Math.max(1, h);
      for (; spawnDebt >= 1; spawnDebt--) {
        const r = 1.5 + Math.random() * 2.5;
        flakes.push({
          x: Math.random() * w, y: -5, r,
          vy: 25 + r * 12 + Math.random() * 15,
          sway: 10 + Math.random() * 25,
          phase: Math.random() * Math.PI * 2,
          freq: 0.4 + Math.random() * 0.8,
          alpha: 0.6 + Math.random() * 0.4,
        });
      }
    }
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
    return flakes.length > 0;
  };
}
