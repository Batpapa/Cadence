// ── The frames of what moves during a recording ──────────────────────────────
// The level bar, the REC dot, the dot of the tune being played, the header's
// ring: on screen for hours, so drawn by hand, on some of the screen's frames
// only, rather than by CSS or SVG animations, which run on every one.
//
// Any one of them moving has the whole screen drawn again. Measured on a
// Galaxy A22 (90 Hz) during a live (2026-12-28), the phone in % of one core:
// all of them at every frame 318, as here 199, the bar at thirty a second 185,
// nothing moving 94 — the recognition itself taking 20. Hence one clock for
// them all, the dots on frames of the bar: each on its own, their frames
// would add up.
//
// Counted from the screen's frames, not from a timer: as cheap, and evenly
// apart, where a timer asking for forty-five gave fifty-four, half of them
// out of step. With the screen off the phone gives fewer and fewer of them:
// five a second at first, three after 15 s.

/** Time between two frames. The bar at thirty a second was seen as jerky by
 *  the user; a slow fade shows no steps at fifteen. The clock takes the first
 *  frame of the screen past these: 30 a second for the bar on a 60 Hz one. */
const EVERY_MS = { bar: 1000 / 45, dot: 1000 / 15 };
/** A frame this much early is the one wanted: they are never quite even. */
const EARLY_MS = { bar: 4, dot: 6 };

type Kind = keyof typeof EVERY_MS;
type Draw = (ms: number) => void;
const drawn = new Map<Draw, Kind>();
const last = { bar: -Infinity, dot: -Infinity };
let frame = 0;

const due = (kind: Kind, ms: number): boolean => {
  if (ms - last[kind] < EVERY_MS[kind] - EARLY_MS[kind]) return false;
  last[kind] = ms;
  return true;
};

function onFrame(ms: number): void {
  // Before drawing, for one drawing that throws not to stop the others for good.
  frame = requestAnimationFrame(onFrame);
  if (!due('bar', ms)) return;
  const dots = due('dot', ms);
  for (const [draw, kind] of [...drawn]) if (kind === 'bar' || dots) draw(ms);
}

/** Calls `draw` with the time, now then at each frame of its kind, until the
 *  function returned is called. */
export function onLiveFrame(kind: Kind, draw: Draw): () => void {
  if (!drawn.size) frame = requestAnimationFrame(onFrame);
  drawn.set(draw, kind);
  draw(performance.now());
  return () => {
    if (drawn.delete(draw) && !drawn.size) cancelAnimationFrame(frame);
  };
}
