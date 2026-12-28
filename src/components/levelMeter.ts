import { onLiveFrame } from './liveFrames';

// ── The level bar of a recording ─────────────────────────────────────────────
// Written straight to the DOM: a component is not for a bar's width.

/** Time constant of each of the two smoothings, one after the other. The level
 *  is read over some 10 ms of sound and jumps about: smoothed once, at fewer
 *  frames than the screen's, the bar changed direction 5 to 7 times a second
 *  on real sessions (seen as jerky by the user, 2026-12-28), where the CSS
 *  transition it had, at 90 frames, let 1 through. Twice: 2 at thirty frames,
 *  next to none at forty-five, for the same width of movement. */
const SETTLE_MS = 90;

/** Keeps `bar` as wide as the level (0-1), smoothed, until the function
 *  returned is called: the bar is then empty. */
export function runLevelMeter(bar: () => HTMLElement | null, level: () => number): () => void {
  let settled = 0;
  let shown = 0;
  let last = performance.now();
  const stop = onLiveFrame('bar', ms => {
    const part = 1 - Math.exp(-Math.max(0, ms - last) / SETTLE_MS);
    last = ms;
    settled += (level() - settled) * part;
    shown += (settled - shown) * part;
    const el = bar();
    if (el) el.style.width = `${(shown * 100).toFixed(1)}%`;
  });
  return () => {
    stop();
    const el = bar();
    if (el) el.style.width = '0%';
  };
}
