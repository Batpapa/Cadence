import type { Analysis, Detection } from './model';
import { insertionIndex, withManualAlternate } from './model';
import { bucketOf } from './recognition/viterbiSegmenter';
import { DETECTION_TEMPORAL_CONFIG } from './recognition/detectionTemporalConfig';
import type { BoundEdit, TwinEdit } from './ui/BoundEditor';

// ── What the summary's edits write into an analysis ──────────────────────────
// Each works on the copy being written (db.ts's mutateAnalysis) and says what
// moved, which the screen then settles: ratings, clips. Out of
// SessionSummary.tsx's click handlers since 2026-12-29, where they could not
// be tested.

/** A detection whose bounds an edit just moved — as committed — and where
 *  they were before: what re-pinning its rating and re-cutting its clip need. */
export type Moved = { ann: Detection; previous: { start: number; end: number | null } };

/** The detections back in playing order, which everything that reads them
 *  assumes: the list, the silences, the sets, the merge with the one before. A
 *  bound can be set anywhere in the recording, before a neighbour's too. */
export function sortDetections(a: Analysis): void {
  a.annotations.sort((x, y) => x.start - y.start);
}

/** Writes the neighbour bounds that travelled with an edited one — a join
 *  two detections share moves on both sides at once (2026-09-21). Returns
 *  what each one looked like before, which is what re-cutting its clip needs.
 *
 *  A no-op edit is skipped rather than recorded: linking is ON by default, so
 *  every save on a joined detection reports twins, and most of those saves
 *  never moved the join at all. */
function applyTwinEdits(a: Analysis, twins: TwinEdit[]): Moved[] {
  const moved: Moved[] = [];
  for (const twin of twins) {
    const target = a.annotations.find(d => d.id === twin.id);
    if (!target) continue;
    const at = twin.edge === 'start' ? target.start : (target.end ?? a.duration);
    if (Math.abs(at - twin.t) < 0.001) continue;
    const previous = { start: target.start, end: target.end };
    if (twin.edge === 'start') target.start = twin.t; else target.end = twin.t;
    // Moved by hand as much as the one dragged (Detection.boundsByHand).
    target.boundsByHand = true;
    moved.push({ ann: target, previous });
  }
  return moved;
}

/** The bounds the editor saves, on the detection and on the neighbours a join
 *  carried along — a frontier that moved on one side only is exactly the hole
 *  or the overlap the link exists to prevent. All of them settle the same way
 *  afterwards (rating, then clip), so they come back in one list. */
export function setDetectionBounds(a: Analysis, id: string, bounds: BoundEdit): Moved[] {
  const d = a.annotations.find(x => x.id === id);
  if (!d) return [];
  const previous = { start: d.start, end: d.end };
  d.start = bounds.start;
  d.end = bounds.end;
  const stood = Math.abs(previous.start - d.start) < 0.001
    && Math.abs((previous.end ?? -1) - (d.end ?? -1)) < 0.001;
  // What a re-analysis keeps (Detection.boundsByHand).
  if (!stood) d.boundsByHand = true;
  const moved = [...(stood ? [] : [{ ann: d, previous }]), ...applyTwinEdits(a, bounds.twins)];
  sortDetections(a);
  return moved;
}

/** A tune the recogniser missed, added by hand, with the neighbours linked to
 *  it: what they had before comes back. */
export function addDetection(a: Analysis, detection: Detection, twins: TwinEdit[]): Moved[] {
  // Its bounds were chosen by hand (Detection.boundsByHand).
  a.annotations.splice(insertionIndex(a.annotations, detection.start), 0, { ...detection, boundsByHand: true });
  const moved = applyTwinEdits(a, twins);
  sortDetections(a);
  return moved;
}

/** Two detections of one tune made one, under the first's id: they are one
 *  playing, so all the user put on either is kept — the heart, the
 *  confirmation (a merge is confirmed as soon as one of the two is,
 *  2026-10-10), the tunes named by hand, the notes one under the other. Null
 *  when one of them is gone. */
export function mergeDetections(a: Analysis, survivorId: string, goneId: string): Moved | null {
  const survivor = a.annotations.find(x => x.id === survivorId);
  const gone = a.annotations.find(x => x.id === goneId);
  if (!survivor || !gone || survivor === gone) return null;
  const previous = { start: survivor.start, end: survivor.end };
  // The one reaching furthest: bounds set by hand can put one inside the
  // other. No end is the end of the recording.
  survivor.end = survivor.end === null || gone.end === null ? null : Math.max(survivor.end, gone.end);
  survivor.evidence = [...survivor.evidence, ...gone.evidence];
  survivor.confidence = Math.max(survivor.confidence, gone.confidence);
  // The recogniser's own thresholds: a copy written here on
  // 2026-07-16 (0.7/0.5) never followed them when they moved.
  // LEGACY until 2027-01-11 — Detection.bucket, not read since 2026-12-11 (display reads certaintyOf): stop writing it.
  survivor.bucket = bucketOf(survivor.confidence, DETECTION_TEMPORAL_CONFIG);
  survivor.liked ||= gone.liked;
  survivor.userConfirmed ||= gone.userConfirmed;
  for (const tune of gone.manualAlternates ?? []) {
    const named = withManualAlternate(survivor, tune);
    if (named) survivor.manualAlternates = named;
  }
  if (gone.notes) survivor.notes = survivor.notes ? `${survivor.notes}\n\n${gone.notes}` : gone.notes;
  a.annotations = a.annotations.filter(x => x.id !== gone.id);
  return { ann: survivor, previous };
}
