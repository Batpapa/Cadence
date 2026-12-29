import type { WindowResult } from '../model';
import type { RecordingPause } from '../pauses';
import { asUnknown, cutSegment, type DetectedTuneSegment } from './viterbiDetector';
import { UNKNOWN_STATE, rowStartAt, type TemporalTimeline } from './temporalObservationBuilder';

// ── The pauses of a recording ────────────────────────────────────────────────
// (2026-12-29, the user) A live recording leaves its pauses out: what came
// before and after one are joined end to end, and the decoder, which reads that
// joined sound, went on through them. A tune, half an hour's break, the same
// tune again: one detection. Now a pause counts for the time it lasted, by the
// rule an uninterrupted recording already follows: two passages of a tune are
// one playing while less than sameTuneMergeGapWindows (50 s) passes between them
// — the blank before the pause, the pause and the blank after it, together.
//
// The decode itself is untouched (which tunes, where): this only tells which of
// its segments are one. In the segmenter, so that a live recording, its
// re-analysis and its recovery after a crash all answer the same. A pause whose
// length is not known (recordings before 2026-12-13) counts for nothing, as
// everywhere else (reviewLink.ts's wallMs): such a recording reads as before.

/** A pause among the windows. Those between `before` and `after` hold sound of
 *  both sides. */
export interface PauseEdge {
  /** The last window wholly before it, and the first wholly after (-1, and the
   *  number of windows, when there is none). */
  before: number;
  after: number;
  /** Where the sound before it ends and the sound after it starts: one instant
   *  of the recording, or two when it is several pauses in a row. */
  from: number;
  to: number;
  /** From the one to the other, in seconds of the clock on the wall. */
  lengthS: number;
}

/** `pauses` placed among `windows`. Two pauses too close for a window to fit
 *  between them are one, the sound between them counted in: each could be
 *  shorter than the limit and the two together past it. */
export function pauseEdges(pauses: readonly RecordingPause[], windows: readonly WindowResult[]): PauseEdge[] {
  if (pauses.length === 0 || windows.length === 0) return [];
  const windowS = windows[0]!.tWindowEnd - windows[0]!.tWindowStart;
  const rows: Array<{ from: number; to: number; lengthS: number }> = [];
  for (const p of [...pauses].sort((a, b) => a.at - b.at)) {
    const last = rows[rows.length - 1];
    if (last && p.at - last.to < windowS) {
      last.lengthS += p.at - last.to + p.lengthS;
      last.to = p.at;
    } else rows.push({ from: p.at, to: p.at, lengthS: p.lengthS });
  }
  return rows.map(r => ({
    ...r,
    before: firstWindow(windows, w => w.tWindowEnd > r.from) - 1,
    after: firstWindow(windows, w => w.tWindowStart >= r.to),
  }));
}

/** The first window `is` holds for, the windows being in order: their number
 *  when there is none. */
function firstWindow(windows: readonly WindowResult[], is: (w: WindowResult) => boolean): number {
  let lo = 0, hi = windows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (is(windows[mid]!)) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** How long a tune went unheard around a pause, in seconds: the pause, and the
 *  windows before and after it that did not hear the tune. Read off the windows,
 *  not off the decoder's path, which holds on to a tune through a short blank. A
 *  window with no clear opinion (filterFlatWindows) hears nothing. Live, not
 *  heard again yet: up to now, so that a short pause cuts nothing before the
 *  tune had the time to come back. */
function unheardS(tuneId: string, e: PauseEdge, timeline: TemporalTimeline, hopS: number): number {
  const row = timeline.rows.get(tuneId)!;   // a segment's tune always has one
  const last = row.t[rowStartAt(row, e.before + 1) - 1] ?? -1;
  const next = row.t[rowStartAt(row, e.after)] ?? timeline.windows.length;
  return e.lengthS + ((e.before - last) + (next - e.after)) * hopS;
}

/** The tunes cut at every pause they go on through and were unheard around for
 *  `limitS` or more: one part ends where the sound stops, the next starts where
 *  it comes back, and the windows holding both sides are neither's. Before the
 *  short segments are filtered out: a tune the decoder only held on to for a
 *  window or two after the pause is no detection of its own.
 *
 *  Nor does a tune heard on one side only reach over a pause of `limitS`: a
 *  bound is estimated between two windows, and one of those holding both sides
 *  put it a few seconds past the pause, so hours away on the clock. */
export function cutAtPauses(
  segments: DetectedTuneSegment[], edges: readonly PauseEdge[], limitS: number, timeline: TemporalTimeline, hopS: number,
): DetectedTuneSegment[] {
  if (edges.length === 0) return segments;
  return segments.flatMap(s => {
    if (s.tuneId === UNKNOWN_STATE) return [s];
    const out: DetectedTuneSegment[] = [];
    let rest = s;
    for (const e of edges) {
      const first = rest.firstWindowIndex, last = first + rest.windowCount - 1;
      if (e.lengthS >= limitS) {
        if (first <= e.before && last > e.before && last < e.after) rest = { ...rest, endTime: Math.min(rest.endTime, e.from) };
        if (first > e.before && first < e.after && last >= e.after) rest = { ...rest, startTime: Math.max(rest.startTime, e.to) };
      }
      if (rest.firstWindowIndex > e.before || last < e.after || unheardS(s.tuneId, e, timeline, hopS) < limitS) continue;
      const across = e.after > e.before + 1;
      const parts = cutSegment(rest, across ? [e.before + 1, e.after] : [e.after], timeline);
      out.push({ ...parts[0]!, endTime: e.from });
      if (across) out.push({ ...asUnknown(parts[1]!), startTime: e.from, endTime: e.to });
      rest = { ...parts[parts.length - 1]!, startTime: e.to };
    }
    return [...out, rest];
  });
}

/** What the pauses between two segments of one tune add to the gap between them,
 *  in windows — at the least so that the gap is as long as the tune went unheard
 *  (above: a segment may end on windows that did not hear it any more). */
export function pausedWindows(
  a: DetectedTuneSegment, b: DetectedTuneSegment, edges: readonly PauseEdge[], timeline: TemporalTimeline, hopS: number,
): number {
  const lastOfA = a.firstWindowIndex + a.windowCount - 1, gap = b.firstWindowIndex - lastOfA - 1;
  const between = edges.filter(e => lastOfA < e.after && b.firstWindowIndex > e.before);
  const paused = between.reduce((s, e) => s + e.lengthS, 0) / hopS;
  return Math.max(paused, ...between.map(e => unheardS(a.tuneId, e, timeline, hopS) / hopS - gap));
}
