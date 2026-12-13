// Decoded audio put back on its timeline (2026-12-13, the user). A live
// recording whose device could not keep up has holes in its packets'
// timestamps (webmGapRepair.ts). Decoded, a stretch of it comes out end to
// end — the decoder times what it gives from the first packet on, holes or
// not — everything after a hole slid back by what was missing, and the bounds
// the score's alignment put on a stretch of the unrepaired recording slid with
// it (they were put on the passes again once the file was repaired, at the
// stop). With silence put where the packets say sound was lost, the stretch is
// on the recording's own timeline whether or not its file is ever repaired:
// the recognition's, which heard the sound whole.

/** A hole shorter than this is the timestamps' rounding (a WebM block's are in
 *  milliseconds), not lost sound. */
export const HOLE_MIN_S = 0.002;

/** `pcm` (at `rate`) decoded end to end from `packets` — their timestamps and
 *  their lengths, in seconds; the first at pcm[0] — with silence where a
 *  packet comes at least HOLE_MIN_S after the end of the one before. An
 *  overlap, or the rounding, is read as a player reads it: the packet right
 *  after the previous one. Without holes, `pcm` itself. */
export function withLostSound(pcm: Float32Array<ArrayBuffer>, rate: number, packets: ReadonlyArray<{ t: number; d: number }>): Float32Array<ArrayBuffer> {
  const holes: Array<{ at: number; n: number }> = [];
  let decoded = 0, expected = packets[0]?.t ?? 0;
  for (const p of packets) {
    const gap = p.t - expected;
    if (gap >= HOLE_MIN_S) {
      holes.push({ at: Math.min(pcm.length, Math.round(decoded * rate)), n: Math.round(gap * rate) });
      expected = p.t;
    }
    expected += p.d;
    decoded += p.d;
  }
  if (holes.length === 0) return pcm;
  const out = new Float32Array(pcm.length + holes.reduce((s, h) => s + h.n, 0));
  let from = 0, to = 0;
  for (const h of holes) {
    out.set(pcm.subarray(from, h.at), to);
    to += h.at - from + h.n;
    from = h.at;
  }
  out.set(pcm.subarray(from), to);
  return out;
}
