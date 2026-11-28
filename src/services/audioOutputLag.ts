// ── How late a sound started now is heard ───────────────────────────────────
// A sound started on an audio context comes out of the device later: its
// output buffer, and on a first play the device being opened. A cursor timed
// in software, or a sound started on cue, has to allow for it (2026-11-28, the
// user: the score viewer's cursor ahead of its sound, the score's voice behind
// the recording).
//
// Read off the context itself while it plays: what it schedules now
// (`currentTime`) less what the device is outputting now (getOutputTimestamp,
// carried to this instant). Measured in Chrome: 43-51 ms between the cursor
// and the sound, play after play — and `outputLatency` read 0 on the first
// play of a page, so it alone said there was nothing to allow for.

/** Beyond this it is a context not yet outputting, not a delay to wait for. */
const MAX_LAG_S = 0.5;

/** Seconds between a sound started now and its being heard. */
export function outputLag(ctx: AudioContext | null | undefined): number {
  if (!ctx) return 0;
  try {
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0 && ts.contextTime > 0) {
      const outputNow = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
      const lag = ctx.currentTime - outputNow;
      if (lag >= 0 && lag <= MAX_LAG_S) return lag;
    }
  } catch { /* a browser without it */ }
  return Math.min(MAX_LAG_S, ctx.outputLatency || ctx.baseLatency || 0);
}
