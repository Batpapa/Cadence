import { PEAK_BUCKET_S } from '../session/ui/boundEditorModel';
import { makePeakBuffer, type PeakBuffer } from '../session/audio/localWaveform';

// ── The loop editor, what can be said without a screen ───────────────────────
// See loopEditor.tsx for the editor itself.

/** How far before the loop's end listening to the join starts, and how far
 *  into its start it goes on before going back (the user, 2026-12-22: "a
 *  short loop around it"). Two seconds each, as the bound editor's lead-in and
 *  run-out (BoundEditor.tsx, PRE_ROLL_S / POST_ROLL_S, settled by ear there):
 *  the join in the middle, the before and the after heard alike. */
export const JOIN_PRE_S = 2;
export const JOIN_POST_S = 2;

export interface Span { start: number; end: number }

/** The whole sound as an envelope, one peak per PEAK_BUCKET_S, every bucket
 *  read: the player has decoded all of it already (audioEngine.ts, decoded),
 *  so nothing is left to read later, unlike the bound editor's recording. The
 *  loudest of the channels in each bucket. */
export function peaksFromSamples(channels: Float32Array[], sampleRate: number): PeakBuffer {
  const length = channels[0]?.length ?? 0;
  const buf = makePeakBuffer(0, length / sampleRate);
  const n = buf.peaks.length;
  let max = 0;
  for (let b = 0; b < n; b++) {
    // From the bucket's time, not a rounded count of samples per bucket,
    // which drifted at a rate that is not a multiple of 100 (22 050 Hz).
    const lo = Math.floor(b * PEAK_BUCKET_S * sampleRate);
    const hi = Math.min(length, Math.floor((b + 1) * PEAK_BUCKET_S * sampleRate));
    let m = 0;
    for (const ch of channels) {
      for (let i = lo; i < hi; i++) { const v = Math.abs(ch[i]!); if (v > m) m = v; }
    }
    buf.peaks[b] = m;
    if (m > max) max = m;
  }
  buf.max = max;
  buf.covered = [[0, n]];
  return buf;
}

/** Where listening to the join starts: JOIN_PRE_S before the loop's end, or
 *  its start when the loop is shorter than that. */
export function joinFrom(loop: Span): number {
  return Math.max(loop.start, loop.end - JOIN_PRE_S);
}

/** While listening to the join, where to go back to now that the sound is at
 *  `pos`, or null to let it play on. The engine loops the region itself, end
 *  into start, without a seam (audioEngine.ts): this only cuts the middle of
 *  the loop out, once JOIN_POST_S past its start. A loop too short to have a
 *  middle plays whole. A little short of the lead-in, so a sound still at its
 *  very first instant is not sent back to where it already is. */
export function joinRewind(pos: number, loop: Span): number | null {
  const from = joinFrom(loop);
  if (from - loop.start <= JOIN_POST_S) return null;
  return pos > loop.start + JOIN_POST_S && pos < from - 0.05 ? from : null;
}
