import type { Painter } from './tuneEffects';

// ── An ocean liner (John Ryan's Polka) ──────────────────────────────────────
// The polka of the steerage party in Titanic, so (the user, 2026-12-22): a
// four-funnelled liner crosses the bottom of the screen with people dancing on
// deck, an iceberg comes in, the ship breaks in two and down it goes — the
// dancers still dancing, as the band played on. A cartoon, about half a
// minute, played once per detection, and played to its end even if the tune
// stops before: a scene, not weather.
//
// The iceberg comes into sight only once the bow is half way across, and the
// two meet three quarters of the way: a surprise (the user).
//
// Drawn in units of a 260-unit-long ship, scaled to the screen's width.

const TAU = Math.PI * 2;
const T_HIT = 16;          // s: the bow meets the iceberg
const HIT_AT = 0.75;       // of the screen's width
const T_SPLIT = T_HIT + 0.6;
const T_UNDER = T_SPLIT + 8;
const T_FADE = T_UNDER + 2.5;
const T_END = T_FADE + 2;
const BEAT_HZ = 2.2;       // the dancers' hop, a polka's
/** Where the hull breaks: between the third and fourth funnels, as in the
 *  film. */
const BREAK_X = 28;

interface Puff { x: number; y: number; r: number; age: number }
interface Bubble { x: number; y: number; r: number; vy: number; top: number }
interface Drop { x: number; y: number; vx: number; vy: number; age: number }

/** The dancers: where on deck (x, deck height), and what they wear. None on
 *  the break. */
const DANCERS: { x: number; deck: number; dress: string | null }[] = [
  { x: -124, deck: -22, dress: '#dc2626' }, { x: -116, deck: -22, dress: null },
  { x: -106, deck: -22, dress: '#16a34a' }, { x: -99, deck: -22, dress: null },
  { x: -39, deck: -48, dress: '#2563eb' }, { x: -6, deck: -48, dress: null }, { x: 22, deck: -48, dress: '#db2777' },
  { x: 92, deck: -25, dress: '#9333ea' }, { x: 100, deck: -25, dress: null },
  { x: 110, deck: -25, dress: '#ea580c' }, { x: 118, deck: -26, dress: null },
];
const FUNNELS = [-55, -22, 11, 44];

export function liner(): Painter {
  let t = 0;
  let s = 1, waterY = 0, bow0 = 0, v = 0, hitX = 0;
  let started = false, split = false;
  let flash = -1;
  const puffs: Puff[] = [];
  const bubbles: Bubble[] = [];
  const drops: Drop[] = [];
  let puffIn = 0, bubbleIn = 0;
  const splash = (x: number, n: number, spread: number) => {
    for (let i = 0; i < n; i++) {
      drops.push({ x, y: waterY - 4 * s, vx: (Math.random() - 0.5) * spread * s, vy: -(50 + Math.random() * 100) * s, age: 0 });
    }
  };

  return (g, w, h, dt) => {
    if (!started) {
      started = true;
      s = Math.min(1, w / 700);
      waterY = h - 40 * s;
      bow0 = -20 * s;
      hitX = w * HIT_AT;
      v = (hitX - bow0) / T_HIT;
    }
    t += dt;
    if (t >= T_END) return false;
    const scene = t > T_FADE ? 1 - (t - T_FADE) / (T_END - T_FADE) : Math.min(1, t);

    // ── Where things are ──
    const tc = Math.min(t, T_HIT);
    let shipX = bow0 + v * tc - 130 * s;  // amidships
    if (t > T_HIT && t < T_SPLIT) shipX -= Math.sin((t - T_HIT) / (T_SPLIT - T_HIT) * Math.PI) * 5 * s; // the jolt
    // At the ship's own speed: its left edge is at the screen's right edge
    // when the bow is half way, and at the bow at T_HIT.
    const iceX = hitX + v * (T_HIT - tc) + 45 * s;
    const roll = Math.sin(t * 1.1) * 0.015;
    const bob = Math.sin(t * 1.3) * 1.5 * s;
    // Broken: each half pivots on the break, a V — the bow under first, the
    // stern rearing up nearly upright before it follows.
    const tau = Math.max(0, t - T_SPLIT);
    const bowHalf = { angle: roll - Math.min(0.95, tau * 0.35), depth: bob + 7 * s * Math.max(0, tau - 0.6) ** 2, dx: Math.min(1, tau) * 6 * s };
    const sternHalf = { angle: roll + Math.min(1.25, tau * 0.3), depth: bob + 5.5 * s * Math.max(0, tau - 2) ** 2, dx: -Math.min(1, tau) * 6 * s };
    const breakX = shipX + BREAK_X * s;

    if (t >= T_HIT && flash < 0) { flash = 0; splash(hitX, 14, 120); }
    if (flash >= 0) flash += dt;
    if (t >= T_SPLIT && !split) { split = true; splash(breakX, 24, 110); }

    // ── Smoke, until the impact ──
    puffIn -= dt;
    if (puffIn <= 0 && t < T_HIT) {
      puffIn = 0.45;
      for (const fx of FUNNELS) puffs.push({ x: shipX + (fx - 4) * s, y: waterY + bob - 84 * s, r: 3 * s, age: 0 });
    }
    // ── Bubbles, once it goes down ──
    if (t > T_SPLIT + 0.5 && t < T_UNDER + 2) {
      bubbleIn -= dt;
      if (bubbleIn <= 0) {
        bubbleIn = 0.06;
        bubbles.push({
          x: breakX + (Math.random() - 0.5) * 160 * s, y: waterY + (5 + Math.random() * 35) * s,
          r: (1 + Math.random() * 2.5) * s, vy: (25 + Math.random() * 30) * s, top: waterY,
        });
      }
    }

    const alpha = (a: number) => { g.globalAlpha = scene * a; };

    // ── The iceberg's hidden part, under the sea ──
    if (iceX - 60 * s < w) {
      alpha(0.45);
      g.fillStyle = '#bae6fd';
      g.beginPath();
      g.moveTo(iceX - 55 * s, waterY); g.lineTo(iceX + 60 * s, waterY);
      g.lineTo(iceX + 75 * s, waterY + 30 * s); g.lineTo(iceX + 20 * s, waterY + 45 * s);
      g.lineTo(iceX - 45 * s, waterY + 35 * s);
      g.closePath(); g.fill();
    }

    // ── The ship, whole or in two ──
    alpha(1);
    if (!split) {
      g.save();
      g.translate(shipX, waterY + bob);
      g.rotate(roll);
      g.scale(s, s);
      drawShip(g, t, t >= T_HIT);
      g.restore();
    } else {
      for (const [half, side] of [[sternHalf, -1], [bowHalf, 1]] as const) {
        g.save();
        g.translate(breakX + half.dx, waterY + half.depth);
        g.rotate(half.angle);
        g.scale(s, s);
        g.translate(-BREAK_X, 0);
        crack(g, side);
        g.clip();
        drawShip(g, t, true);
        g.restore();
      }
    }

    // ── The iceberg ──
    if (iceX - 60 * s < w) {
      g.save();
      g.translate(iceX, waterY);
      g.scale(s, s);
      g.fillStyle = '#f0f9ff';
      g.strokeStyle = '#7dd3fc';
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(-45, 2); g.lineTo(-32, -28); g.lineTo(-14, -56); g.lineTo(2, -38);
      g.lineTo(16, -50); g.lineTo(34, -18); g.lineTo(46, 2);
      g.closePath(); g.fill(); g.stroke();
      g.fillStyle = '#bae6fd';
      g.beginPath();
      g.moveTo(-14, -56); g.lineTo(-4, -20); g.lineTo(2, -38); g.closePath(); g.fill();
      g.beginPath();
      g.moveTo(16, -50); g.lineTo(22, -14); g.lineTo(34, -18); g.closePath(); g.fill();
      g.restore();
    }

    // ── Smoke ──
    for (let i = puffs.length - 1; i >= 0; i--) {
      const p = puffs[i]!;
      p.age += dt;
      if (p.age > 3) { puffs.splice(i, 1); continue; }
      p.x -= 14 * s * dt;
      p.y -= 10 * s * dt;
      p.r += 4 * s * dt;
      alpha(0.4 * (1 - p.age / 3));
      g.fillStyle = '#94a3b8';
      g.beginPath(); g.arc(p.x, p.y, p.r, 0, TAU); g.fill();
    }

    // ── The sea, over all that is under it ──
    alpha(0.6 * Math.min(1, t));
    g.fillStyle = '#1d4ed8';
    g.beginPath();
    g.moveTo(0, h);
    for (let x = 0; x <= w; x += 8) g.lineTo(x, waterY + wave(x, t, s));
    g.lineTo(w, h);
    g.closePath(); g.fill();
    alpha(0.8 * Math.min(1, t));
    g.strokeStyle = '#93c5fd';
    g.lineWidth = 1.5;
    g.beginPath();
    for (let x = 0; x <= w; x += 8) {
      if (x === 0) g.moveTo(x, waterY + wave(x, t, s)); else g.lineTo(x, waterY + wave(x, t, s));
    }
    g.stroke();

    // ── Bubbles and splashes ──
    g.strokeStyle = '#e0f2fe';
    g.lineWidth = 1;
    for (let i = bubbles.length - 1; i >= 0; i--) {
      const b = bubbles[i]!;
      b.y -= b.vy * dt;
      b.x += Math.sin(b.y * 0.2) * 0.3;
      if (b.y < b.top) { bubbles.splice(i, 1); continue; }
      alpha(0.8);
      g.beginPath(); g.arc(b.x, b.y, b.r, 0, TAU); g.stroke();
    }
    g.fillStyle = '#bfdbfe';
    for (let i = drops.length - 1; i >= 0; i--) {
      const d = drops[i]!;
      d.age += dt;
      d.vy += 260 * s * dt;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      if (d.y > waterY + 6 * s && d.vy > 0) { drops.splice(i, 1); continue; }
      alpha(0.9);
      g.beginPath(); g.arc(d.x, d.y, 1.8 * s, 0, TAU); g.fill();
    }

    // ── The bump ──
    if (flash >= 0 && flash < 0.6) {
      alpha(1 - flash / 0.6);
      drawBurst(g, hitX, waterY - 22 * s, (12 + flash * 40) * s);
    }

    g.globalAlpha = 1;
    return true;
  };
}

/** One side of the break, a jagged line, as a path to clip to: the bow's
 *  (side 1) or the stern's (side -1). The same teeth on both, so the halves
 *  fit. */
function crack(g: CanvasRenderingContext2D, side: 1 | -1) {
  g.beginPath();
  g.moveTo(BREAK_X, -130);
  for (let i = 1; i <= 16; i++) g.lineTo(BREAK_X + (i % 2 ? 3.5 : -3.5), -130 + i * 10);
  g.lineTo(side * 400, 30);
  g.lineTo(side * 400, -130);
  g.closePath();
}

function wave(x: number, t: number, s: number): number {
  return (Math.sin(x * 0.03 + t * 1.5) * 3 + Math.sin(x * 0.071 - t * 1.1) * 1.5) * s;
}

function drawBurst(g: CanvasRenderingContext2D, x: number, y: number, r: number) {
  g.fillStyle = '#facc15';
  g.strokeStyle = '#a16207';
  g.lineWidth = 1.5;
  g.beginPath();
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TAU;
    const k = i % 2 ? 0.45 : 1;
    if (i === 0) g.moveTo(x + Math.cos(a) * r * k, y + Math.sin(a) * r * k);
    else g.lineTo(x + Math.cos(a) * r * k, y + Math.sin(a) * r * k);
  }
  g.closePath(); g.fill(); g.stroke();
}

/** Bow to the right, origin at the waterline amidships. */
function drawShip(g: CanvasRenderingContext2D, t: number, panic: boolean) {
  // Masts and the line between them, behind everything.
  g.strokeStyle = '#334155';
  g.lineWidth = 1.2;
  g.beginPath();
  g.moveTo(-112, -22); g.lineTo(-108, -104);
  g.moveTo(108, -26); g.lineTo(104, -104);
  g.stroke();
  g.lineWidth = 0.5;
  g.beginPath(); g.moveTo(-108, -104); g.lineTo(104, -104); g.stroke();

  // Funnels: buff, black tops, raked back.
  for (const fx of FUNNELS) {
    g.fillStyle = '#d69a4e';
    g.beginPath();
    g.moveTo(fx - 6, -48); g.lineTo(fx + 6, -48); g.lineTo(fx + 2, -84); g.lineTo(fx - 10, -84);
    g.closePath(); g.fill();
    g.fillStyle = '#111827';
    g.beginPath();
    g.moveTo(fx - 9.2, -78); g.lineTo(fx + 2.8, -78); g.lineTo(fx + 2, -84); g.lineTo(fx - 10, -84);
    g.closePath(); g.fill();
  }

  // Superstructure.
  g.fillStyle = '#f1f5f9';
  g.fillRect(-95, -38, 180, 16);
  g.fillRect(-80, -48, 140, 10);
  g.fillStyle = '#475569';
  for (let x = -90; x < 82; x += 7) g.fillRect(x, -33, 3.5, 4);
  for (let x = -76; x < 56; x += 7) g.fillRect(x, -45, 3, 3);

  // Hull: black, red under the waterline, a row of lit portholes.
  g.beginPath();
  g.moveTo(-130, -22); g.lineTo(130, -26);
  g.quadraticCurveTo(124, 0, 116, 14);
  g.lineTo(-118, 14);
  g.quadraticCurveTo(-134, 4, -130, -22);
  g.closePath();
  g.fillStyle = '#111827';
  g.fill();
  g.save();
  g.clip();
  g.fillStyle = '#991b1b';
  g.fillRect(-140, 3, 280, 20);
  g.fillStyle = '#e2e8f0';
  g.fillRect(-140, -20, 280, 1.2);
  g.restore();
  g.fillStyle = '#fde68a';
  for (let x = -116; x <= 112; x += 8) { g.beginPath(); g.arc(x, -11, 1.3, 0, TAU); g.fill(); }

  // The dancers: a hop on each beat, pairs out of step; arms up in the
  // panic, still dancing.
  const rate = panic ? BEAT_HZ * 1.6 : BEAT_HZ;
  DANCERS.forEach((d, i) => {
    const hop = Math.abs(Math.sin(t * Math.PI * rate + (i % 2) * Math.PI / 2)) * 3.5;
    drawDancer(g, d.x, d.deck - hop, d.dress, panic || Math.sin(t * Math.PI * rate + i) > 0.3, i);
  });
}

function drawDancer(g: CanvasRenderingContext2D, x: number, foot: number, dress: string | null, armsUp: boolean, i: number) {
  g.strokeStyle = '#1e293b';
  g.lineWidth = 1.1;
  g.lineCap = 'round';
  g.beginPath();
  // Legs.
  g.moveTo(x - 2, foot); g.lineTo(x, foot - 5); g.lineTo(x + 2, foot);
  // Body.
  g.moveTo(x, foot - 5); g.lineTo(x, foot - 10);
  // Arms.
  const side = i % 2 ? -1 : 1;
  if (armsUp) { g.moveTo(x - 3, foot - 14); g.lineTo(x, foot - 9.5); g.lineTo(x + 3, foot - 14); }
  else { g.moveTo(x - 3 * side, foot - 6); g.lineTo(x, foot - 9.5); g.lineTo(x + 3.5 * side, foot - 11); }
  g.stroke();
  if (dress) {
    g.fillStyle = dress;
    g.beginPath(); g.moveTo(x, foot - 9.5); g.lineTo(x - 3, foot - 3); g.lineTo(x + 3, foot - 3); g.closePath(); g.fill();
  }
  g.fillStyle = '#fcd9b6';
  g.beginPath(); g.arc(x, foot - 12, 1.8, 0, TAU); g.fill();
  g.lineCap = 'butt';
}
