import type { Painter } from './tuneEffects';

// ── A butterfly (The Butterfly) ─────────────────────────────────────────────
// A slow, beautiful tune, so a slow, beautiful butterfly (the user,
// 2026-12-22, over a first quick little orange one): a blue morpho seen from
// above, big, a few slow wingbeats then a long glide, a soft shadow under it
// and a trail of glittering dust. It enters from a side
// and leaves by the nearer one once the tune has stopped.
//
// The blue shimmers with the wings' angle, as a morpho's does: brightest
// spread flat, darker raised.

const TAU = Math.PI * 2;
const SCALE = 1.1;        // ~85 layout px across, wings spread
const TURN = 4.5;         // rad/s in a turn: at 18 px/s, a radius of 4 px
const FLAP_HZ = 1.4;
const MARGIN = 120;       // how far off screen it has gone once it has left

interface Dust { x: number; y: number; r: number; age: number; life: number; tw: number }

export function butterfly(): Painter {
  let started = false;
  let x = 0, y = 0, heading = 0;
  let tx = 0, ty = 0, retargetIn = 0, turning = false, leaving = false;
  // Wings: the angle each is raised by, 0 = spread flat. A few beats, then
  // a glide.
  let lift = 0.6, phase = 0, beatsLeft = 3, glideLeft = 0;
  let dustIn = 0;
  const dust: Dust[] = [];

  return (g, w, h, dt, active) => {
    if (!started) {
      started = true;
      const fromLeft = Math.random() < 0.5;
      x = fromLeft ? -MARGIN / 2 : w + MARGIN / 2;
      y = h * (0.25 + Math.random() * 0.3);
      heading = fromLeft ? -0.15 : Math.PI + 0.15;
    }

    // ── Wings ──
    let liftTarget: number;
    if (glideLeft > 0) {
      glideLeft -= dt;
      liftTarget = 0.18;
      if (glideLeft <= 0) beatsLeft = 2 + Math.floor(Math.random() * 3);
    } else {
      const before = phase;
      phase += dt * TAU * FLAP_HZ;
      // A beat ends each time the wings come back down.
      if (Math.floor(before / TAU) !== Math.floor(phase / TAU) && --beatsLeft <= 0) {
        glideLeft = 1.2 + Math.random() * 1.6;
        phase = Math.ceil(phase / TAU) * TAU;
      }
      liftTarget = 0.7 - 0.6 * Math.cos(phase);
    }
    lift += (liftTarget - lift) * Math.min(1, dt * 14);
    const gliding = glideLeft > 0;

    // ── Flight: straight legs, and a tight turn, slowed down, between two ──
    // A butterfly flies in straight lines and turns short (the user,
    // 2026-12-22, over a first version that wandered along wide curves).
    if (active) {
      retargetIn -= dt;
      if (retargetIn <= 0 || Math.hypot(tx - x, ty - y) < 30) {
        // The next point far enough for a leg worth the name.
        for (let k = 0; k < 8; k++) {
          tx = w * (0.12 + Math.random() * 0.76);
          ty = h * (0.15 + Math.random() * 0.65);
          if (Math.hypot(tx - x, ty - y) > Math.min(w, h) * 0.3) break;
        }
        retargetIn = 12;
        turning = true;
      }
    } else if (!leaving) {
      leaving = true;
      tx = x < w / 2 ? -2 * MARGIN : w + 2 * MARGIN;
      ty = y - 120;
      turning = true;
    }
    let speed = gliding ? 42 : 52;
    if (turning) {
      let turn = Math.atan2(ty - y, tx - x) - heading;
      turn = ((turn + Math.PI) % TAU + TAU) % TAU - Math.PI;
      if (Math.abs(turn) <= TURN * dt) { heading += turn; turning = false; }
      else heading += Math.sign(turn) * TURN * dt;
      speed = 18;
    }
    x += Math.cos(heading) * speed * dt;
    y += Math.sin(heading) * speed * dt;
    // Each downstroke lifts the body: higher wings down, lower wings up.
    const by = y + (lift - 0.7) * 7;

    // ── Dust ──
    if (active || (x > -MARGIN && x < w + MARGIN)) {
      dustIn -= dt;
      if (dustIn <= 0) {
        dustIn = 0.07;
        dust.push({
          x: x + (Math.random() - 0.5) * 14, y: by + (Math.random() - 0.5) * 14,
          r: 0.7 + Math.random() * 1.1, age: 0, life: 1.4 + Math.random() * 0.8, tw: Math.random() * TAU,
        });
      }
    }
    for (let i = dust.length - 1; i >= 0; i--) {
      const d = dust[i]!;
      d.age += dt;
      if (d.age >= d.life) { dust.splice(i, 1); continue; }
      d.y += 12 * dt;
      const fade = 1 - d.age / d.life;
      g.globalAlpha = fade * (0.55 + 0.45 * Math.sin(d.tw + d.age * 9));
      g.fillStyle = Math.sin(d.tw) > 0 ? '#ffffff' : '#bae6fd';
      g.beginPath(); g.arc(d.x, d.y, d.r, 0, TAU); g.fill();
    }
    g.globalAlpha = 1;

    // ── The butterfly, its shadow first ──
    const open = Math.cos(lift);
    const rot = heading + Math.PI / 2; // drawn nose up
    g.save();
    if ('filter' in g) g.filter = 'blur(4px)';
    g.translate(x + 6, by + 16);
    g.rotate(rot);
    g.scale(SCALE * 0.95, SCALE * 0.95);
    for (const side of [-1, 1]) {
      g.save();
      g.scale(side * open, 1);
      g.fillStyle = 'rgba(0, 0, 0, 0.16)';
      hindWing(g); g.fill();
      foreWing(g); g.fill();
      g.restore();
    }
    g.restore();

    g.save();
    g.translate(x, by);
    g.rotate(rot);
    g.scale(SCALE, SCALE);
    const shine = 0.35 + 0.65 * open;
    for (const side of [-1, 1]) {
      g.save();
      g.scale(side * open, 1);
      drawWing(g, hindWing, 0, 4, 34, shine, HIND_DOTS);
      drawWing(g, foreWing, 0, -2, 44, shine, FORE_DOTS);
      g.restore();
    }
    drawBody(g);
    g.restore();

    return active || dust.length > 0 || (x > -MARGIN && x < w + MARGIN && y > -MARGIN && y < h + MARGIN);
  };
}

// ── Drawing, nose up, the right wings (the left ones mirrored) ───────────────

function foreWing(g: CanvasRenderingContext2D) {
  g.beginPath();
  g.moveTo(1, -4);
  g.bezierCurveTo(8, -22, 30, -32, 39, -25);
  g.bezierCurveTo(42, -18, 35, -6, 26, -2);
  g.bezierCurveTo(16, 0, 7, 0, 1, 0);
  g.closePath();
}

function hindWing(g: CanvasRenderingContext2D) {
  g.beginPath();
  g.moveTo(1, 0);
  g.bezierCurveTo(14, -3, 31, 1, 31, 12);
  g.bezierCurveTo(31, 23, 19, 31, 10, 29);
  g.bezierCurveTo(4, 27, 1, 15, 1, 4);
  g.closePath();
}

const FORE_DOTS: [number, number, number][] = [[35, -23, 1.2], [37.5, -16, 1.1], [33, -9, 1], [27, -5, 0.9]];
const HIND_DOTS: [number, number, number][] = [[28, 14, 1.1], [24, 22, 1], [16, 27, 0.9]];

const DEEP: [number, number, number] = [12, 26, 74];       // the root
const DIM: [number, number, number] = [30, 64, 175];       // raised wings
const BRIGHT: [number, number, number] = [125, 211, 252];  // spread flat

function mix(a: [number, number, number], b: [number, number, number], k: number): string {
  return `rgb(${a.map((v, i) => Math.round(v + (b[i]! - v) * k)).join(',')})`;
}

function drawWing(
  g: CanvasRenderingContext2D, shape: (g: CanvasRenderingContext2D) => void,
  cx: number, cy: number, radius: number, shine: number, dots: [number, number, number][],
) {
  const grad = g.createRadialGradient(cx, cy, 0, cx, cy, radius);
  grad.addColorStop(0, mix(DEEP, DIM, 0.3));
  grad.addColorStop(0.35, mix(DEEP, DIM, 0.4 + 0.6 * shine));
  grad.addColorStop(0.68, mix(DIM, BRIGHT, shine));
  grad.addColorStop(0.8, '#0f172a');
  grad.addColorStop(1, '#05060a');
  shape(g);
  g.fillStyle = grad;
  g.fill();
  g.lineWidth = 0.8;
  g.strokeStyle = '#05060a';
  g.stroke();
  // The veins.
  g.save();
  shape(g);
  g.clip();
  g.lineWidth = 0.5;
  g.strokeStyle = 'rgba(5, 6, 10, 0.35)';
  g.beginPath();
  g.moveTo(1, -2); g.quadraticCurveTo(14, -16, 32, -24);
  g.moveTo(1, -2); g.quadraticCurveTo(16, -8, 30, -10);
  g.moveTo(1, 1); g.quadraticCurveTo(14, 4, 27, 12);
  g.moveTo(1, 2); g.quadraticCurveTo(10, 12, 16, 25);
  g.stroke();
  g.restore();
  g.fillStyle = 'rgba(255, 255, 255, 0.85)';
  for (const [dx, dy, r] of dots) { g.beginPath(); g.arc(dx, dy, r, 0, TAU); g.fill(); }
}

function drawBody(g: CanvasRenderingContext2D) {
  g.fillStyle = '#1c1917';
  g.beginPath(); g.ellipse(0, 9, 1.9, 10, 0, 0, TAU); g.fill();   // abdomen
  g.beginPath(); g.ellipse(0, -2, 2.6, 5, 0, 0, TAU); g.fill();   // thorax
  g.beginPath(); g.arc(0, -8, 2.2, 0, TAU); g.fill();             // head
  g.strokeStyle = '#1c1917';
  g.lineWidth = 0.7;
  g.beginPath();
  g.moveTo(-0.8, -9.5); g.quadraticCurveTo(-3, -16, -7, -21);
  g.moveTo(0.8, -9.5); g.quadraticCurveTo(3, -16, 7, -21);
  g.stroke();
  g.beginPath(); g.arc(-7, -21, 1, 0, TAU); g.fill();
  g.beginPath(); g.arc(7, -21, 1, 0, TAU); g.fill();
}
