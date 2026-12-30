import { leftAtMs, mergedAnalysis, soundlessMerge, type Merged, type MergedSound } from './mergeAnalyses';
import type { Analysis, Detection } from './model';
import { DETECTION_TEMPORAL_CONFIG } from './recognition/detectionTemporalConfig';
import { clockOf, detectionReviewId, wallMs } from './reviewLink';
import { ANALYSIS_HOP_S } from './sessionConfig';

// ── A finished analysis taken up again (2026-12-29) ──────────────────────────
// "Resume" on an analysis records its next part, as if its recording had only
// been paused (the user): the same list goes on, the pause dated like any
// other. What is recorded meanwhile is a recording of its own (liveSession.ts),
// with its own draft, chunks and Drive backup — so nothing of the analysis is
// touched before the stop, a crash loses what it always would and no more, and
// the bin throws away the new part alone. The two are read as one all along,
// and made one at the stop, by the rules of a merge (mergeAnalyses.ts).
//
// ── The seconds heard again ──
// A tune still going when the recording was stopped goes on after a short
// pause (under 50 s: recognition/pauseSplit.ts), and a recognition that starts
// cold would take a while to name it, maybe otherwise. So the recognition of
// the new part first hears the end of the recording again, from before its
// last tune: its LEAD. Measured on 178 joins of real recordings: started 30 s
// before the last tune, a recognition gives what one that never stopped gives.
// The new part counts its seconds from the start of its lead, which it holds
// as an ordinary recording paused there would — its own recording, though,
// only has what follows.

/** What a recording goes on from. Kept with its draft. */
export interface Resumes {
  /** The analysis. */
  id: string;
  /** Where it goes on, in the analysis's seconds: the length of its recording. */
  at: number;
  /** The seconds before that heard again. 0: none. */
  leadS: number;
  /** How long the analysis was: not so any more, and it went on elsewhere
   *  meanwhile (another device) — this part has no place in it. */
  durationS: number;
  /** The size of the analysis's recording. Absent: none is kept. */
  bytes?: number;
}

/** An analysis changed less than this is the same length. */
const SAME_LENGTH_S = 2;

/** The analysis is still what `resumes` went on from. */
export function sameLength(analysis: Analysis, resumes: Resumes): boolean {
  return !!clockOf(analysis) && Math.abs(analysis.duration - resumes.durationS) < SAME_LENGTH_S;
}

/** `part` is in `analysis` already: a tab that died between the write and the
 *  end of the draft. Its pause says so — where it is, and how long. */
export function alreadyIn(analysis: Analysis, part: Parameters<typeof clockOf>[0], resumes: Resumes): boolean {
  if (!clockOf(analysis) || !clockOf(part)) return false;
  const lengthS = (wallMs(clockOf(part)!, resumes.leadS, true) - leftAtMs(analysis, resumes.at)) / 1000;
  return (analysis.pauses ?? []).some((p, i) => {
    const d = analysis.pauseDurations?.[i];
    return typeof d === 'number' && Math.abs(p - resumes.at) < 1 && Math.abs(d - lengthS) < 1 && analysis.duration > resumes.at + 1;
  });
}

/** Longer than this without a tune, and it is not the same playing any more. */
const PLAYING_GAP_S = DETECTION_TEMPORAL_CONFIG.sameTuneMergeGapWindows * ANALYSIS_HOP_S;
/** Heard again before the last tune. */
const BEFORE_LAST_S = 30;
/** Less of a tune than this on one side of the join is its bounds' imprecision. */
const PIECE_MIN_S = 1;

function lastOf(old: Analysis, at: number): Detection | undefined {
  return old.annotations.reduce<Detection | undefined>((a, d) => (a && (a.end ?? at) > (d.end ?? at) ? a : d), undefined);
}

/** From where the end of the recording is to be heard again, `awayS` after it
 *  was stopped: `at` when nothing before can go on. */
export function leadStart(old: Analysis, at: number, awayS: number): number {
  if (awayS >= PLAYING_GAP_S) return at;
  const last = lastOf(old, at);
  const lastEnd = last?.end ?? (last ? at : 0);
  const from = last && at - lastEnd < PLAYING_GAP_S ? last.start - BEFORE_LAST_S : Math.max(lastEnd, at - PLAYING_GAP_S);
  return Math.max(0, Math.min(at, from));
}

/** `part` without its lead: what its own recording holds, dated from there. */
export function withoutLead(part: Analysis, leadS: number): Analysis {
  if (leadS <= 0) return part;
  const annotations = part.annotations
    .filter(d => d.end === null || d.end > leadS + PIECE_MIN_S)
    .map(d => {
      const { opensSet, ...cut } = d;
      return {
        ...cut,
        ...(opensSet !== undefined && d.start >= leadS ? { opensSet } : {}),
        start: Math.max(0, d.start - leadS),
        end: d.end === null ? null : d.end - leadS,
        evidence: d.evidence.filter(e => e.t >= leadS).map(e => ({ ...e, t: e.t - leadS, ...(e.tEnd !== undefined ? { tEnd: e.tEnd - leadS } : {}) })),
        ...(d.detected ? { detected: { start: Math.max(0, d.detected.start - leadS), end: d.detected.end - leadS } } : {}),
      };
    });
  const there = new Set(annotations.map(d => d.id));
  const later = (part.pauses ?? []).flatMap((p, i) => (p > leadS + 0.001 ? [{ at: p - leadS, lengthS: part.pauseDurations?.[i] ?? null }] : []));
  const { pauses: _, pauseDurations: __, ...rest } = part;
  return {
    ...rest,
    date: new Date(wallMs(clockOf(part)!, leadS, true)).toISOString(),
    duration: Math.max(0, part.duration - leadS),
    annotations,
    ...(later.length ? { pauses: later.map(p => p.at), pauseDurations: later.map(p => p.lengthS) } : {}),
    ...(part.tunesets ? { tunesets: part.tunesets.map(s => ({ ...s, detectionIds: s.detectionIds.filter(d => there.has(d)) })).filter(s => s.detectionIds.length) } : {}),
  };
}

/** The two as a merge takes them: `part` without its lead, and the tune it was
 *  hearing across the join — if there is one — ending the analysis too:
 *  `goesOn`. The analysis's last tune under the name heard now, all the user
 *  put on it kept — its own name when they confirmed it; or, when it is not
 *  that one that goes on, the start of a tune that had no name yet. */
function acrossJoin(old: Analysis, part: Analysis, { at, leadS }: Resumes): { old: Analysis; part: Analysis; goesOn: boolean } {
  const own = withoutLead(part, leadS);
  const over = leadS <= 0 ? undefined
    : part.annotations.find(d => d.start < leadS && (d.end === null || d.end > leadS + PIECE_MIN_S));
  if (!over) return { old, part: own, goesOn: false };
  const by = at - leadS, from = by + over.start;
  const heard: Detection = {
    ...over, start: from, end: at, detected: undefined,
    evidence: over.evidence.filter(e => e.t < leadS).map(e => ({ ...e, t: e.t + by, ...(e.tEnd !== undefined ? { tEnd: e.tEnd + by } : {}) })),
  };
  const last = lastOf(old, at);
  const with_ = (...tail: Detection[]) => ({ ...old, annotations: [...old.annotations.filter(d => d !== last), ...tail] });
  if (!last) return { old: with_(heard), part: own, goesOn: true };
  const lastEnd = last.end ?? at, theirs = !!last.userConfirmed || !!last.manual;
  if (lastEnd - Math.max(last.start, from) >= (lastEnd - last.start) / 2) {
    const kept: Detection = theirs || last.tuneId === over.tuneId ? { ...last, end: at } : {
      ...heard, id: last.id, start: last.start, liked: last.liked, manualAlternates: last.manualAlternates,
      ...(last.notes ? { notes: last.notes } : {}), ...(last.opensSet !== undefined ? { opensSet: last.opensSet } : {}),
    };
    return { old: with_(kept), part: own, goesOn: true };
  }
  const start = theirs || last.boundsByHand ? Math.max(from, lastEnd) : from;
  if (at - start < PIECE_MIN_S) return { old, part: own, goesOn: false };
  return { old: with_({ ...last, end: Math.min(lastEnd, start) }, { ...heard, start }), part: own, goesOn: true };
}

/** The analysis with `part` — in its own seconds, lead included — at its end.
 *  `sound`: the recording made of both, once there is one. */
export function wholeOf(old: Analysis, part: Analysis, resumes: Resumes, newId: () => string, sound?: MergedSound): Merged {
  const joined = acrossJoin(old, part, resumes);
  const merged = mergedAnalysis(
    [joined.old, joined.part], sound ?? soundlessMerge([{ ...joined.old, duration: resumes.at }, joined.part]), old.id, newId, joined.goesOn,
  );
  const { notes: _, ...analysis } = merged.analysis;
  return { ...merged, analysis: { ...old, ...analysis } };
}

/** The same while it is being recorded: a tune still playing still open. And
 *  which of the list's detections is which of `part`'s, by id. */
export function wholeSoFar(old: Analysis, part: Analysis, resumes: Resumes, newId: () => string): { analysis: Analysis; own: Map<string, Detection> } {
  const { analysis, reviews } = wholeOf(old, part, resumes, newId);
  const prefix = detectionReviewId(old.id, '');
  const own = new Map(part.annotations.flatMap(d => {
    const now = reviews.get(detectionReviewId(part.id, d.id));
    return now ? [[now.slice(prefix.length), d] as const] : [];
  }));
  for (const d of analysis.annotations) {
    const mine = own.get(d.id);
    if (!mine) continue;
    d.finalized = mine.finalized;
    if (mine.end === null) d.end = null;
  }
  return { analysis, own };
}
