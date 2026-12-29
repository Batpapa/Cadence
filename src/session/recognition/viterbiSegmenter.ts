import type { WindowResult, WindowCandidate, Detection, DetectionAlternate, DetectionEvidence, DetectionEvent } from '../model';
import { StreamingViterbiDecoder, cutSegment, filterShortSegments, hideUnclearTail, mergeNearbySameTune, type DetectedTuneSegment } from './viterbiDetector';
import { pitchCuts, segmentPitch } from './pitchSplit';
import { cutAtPauses, pauseEdges, pausedWindows } from './pauseSplit';
import type { RecordingPause } from '../pauses';
import { IncrementalTimelineBuilder, UNKNOWN_STATE, leadsAsGroup } from './temporalObservationBuilder';
import { DETECTION_TEMPORAL_CONFIG, type DetectionTemporalConfig } from './detectionTemporalConfig';

// ── Incremental adapter over the Viterbi detector ───────────────────────────
// Wraps StreamingViterbiDecoder for the worker's window-by-window feed (both
// live and import go through the same unifiedRecognition.ts — import is just
// "faster than real time", not a different code path).
//
// 2026-08-23: used to call runViterbiDetection() — a stateless global decode
// over the WHOLE recording — from scratch on every single window, which is
// genuinely O(T²×S) summed over a session (T recomputes, each itself O(T×S)):
// confirmed directly (2026-08-21) at ~100-110s of pure compute for a real
// 955-window/~80min session. Accepted as a tradeoff for a while (2026-08-21
// user call) on the theory that correctness and "no incremental DP state to
// keep in sync" were worth the cost — but genuinely quadratic means a longer
// import (2-3h) simply doesn't finish in reasonable time, so it was worth
// fixing properly rather than continuing to accept it. `decoder` below
// (StreamingViterbiDecoder, viterbiDetector.ts) makes this amortized O(T×S)
// instead — see its header doc for the exact correctness argument (proof that
// the incremental decode is byte-identical to the from-scratch one, not an
// approximation) and viterbiStreamingEquivalence.test.ts's "mandatory
// equivalence oracle" for the tests that check this holds on real session
// fixtures (that verification only ever runs as part of that dedicated test
// now, never as a side effect of dev/prod usage — see extend()'s own doc,
// 2026-08-25). Same 955-window fixture, streamed step-by-step as ffWorker.ts
// actually does: measured (2026-08-23) at 103.2s before -> 2.1s after.
//
// 2026-08-24: recompute() itself still rebuilt the two pre-Viterbi filters
// AND the whole TemporalTimeline from scratch over the FULL window history
// on every call — O(T·S) per call, O(T²·S) summed (and since S grows
// ~linearly with T in practice, closer to O(T³) — see
// IncrementalTimelineBuilder's header doc in temporalObservationBuilder.ts
// for the measured numbers). `timelineBuilder` below makes this amortized
// O(T·S) too, same treatment as `decoder` above one step earlier — produces
// a byte-identical TemporalTimeline, validated in
// temporalTimelineStreamingEquivalence.test.ts.
//
// UNKNOWN_STATE segments never become detections — they represent silence,
// talk, or noise, not a tune.
//
// Segment identity across recomputes is re-derived every call (tuneId + time
// overlap against the previous pass) rather than tracked structurally, since
// Viterbi's own global re-optimization can nudge a segment's bounds slightly
// from one recompute to the next as more windows arrive — same reasoning as
// the old segmenter, which had the identical problem for a different reason
// (its 1-window smoothing lookahead).

function overlapsTime(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function segEqual(a: DetectedTuneSegment, b: DetectedTuneSegment): boolean {
  return a.tuneId === b.tuneId && a.settingId === b.settingId
    && a.startTime === b.startTime && a.endTime === b.endTime
    && Math.abs(a.confidence - b.confidence) < 1e-9;
}

interface Tracked {
  id: string;
  seg: DetectedTuneSegment;
  finalized: boolean;
  /** Whether this segment was `lastSegment` (still the live tail, `end: null`
   *  in the emitted detection) the last time an event was emitted for it.
   *  Tracked separately from `seg` because `openEnded` depends on this
   *  segment's POSITION in the current recompute's array (is something else
   *  now the tail?), not on any of `seg`'s own fields — `segEqual` alone
   *  can't see this change, so without this the "nothing worth telling the
   *  UI about" shortcut below would silently swallow the open→closed
   *  transition whenever a segment's own bounds happen to stay identical
   *  across the recompute where it gets superseded (2026-08-24 bug: a
   *  detection kept showing "playing…" long after it had genuinely ended,
   *  because the next tune's arrival didn't change ITS OWN start/end/score
   *  at all — only where it sat in the array). */
  openEnded: boolean;
}

function computeAlternates(
  windows: WindowResult[],
  tuneId: string,
  firstWindowIndex: number,
  windowCount: number,
  cfg: DetectionTemporalConfig,
): DetectionAlternate[] {
  // meanScore must be DENSE — averaged over every window in [start, end),
  // treating a window where this tune wasn't even a top-N candidate as a 0
  // for it — to stay the metric Detection.meanScore's own doc
  // promises it's "directly comparable" to (toDetection computes the WINNING
  // tune's own meanScore the same dense way, off the same raw windows — since
  // 2026-12-23, see there). A 2026-08-25 bug (reported by the user
  // eyeballing an implausibly high alternate: a tune that only spiked in 2-3
  // windows out of a 27-window span showed as if it had been a consistently
  // strong ~47% match) divided by how many windows the tune actually
  // appeared in instead — a SPARSE average that ignores every window it was
  // absent from, letting a couple of high-scoring flukes dominate.
  //
  // Membership is taken from the segment's WINDOW INDICES, never from a time
  // comparison (2026-09-01): a segment's startTime/endTime are now estimated
  // boundaries that fall INSIDE its first and last windows, so `tWindowStart >=
  // start` would silently drop the first window of every segment. The indices
  // say exactly which windows the decode assigned, which is what this average
  // is supposed to be over. `windows` here is the segmenter's own unfiltered
  // array, index-aligned with the timeline (both pre-Viterbi filters map
  // one-to-one and preserve order).
  let totalWindows = 0;
  const sums = new Map<string, number>();
  for (let i = firstWindowIndex; i < firstWindowIndex + windowCount; i++) {
    const w = windows[i];
    if (!w) continue;
    totalWindows++;
    for (const c of w.candidates) {
      if (c.tuneId === tuneId) continue;
      sums.set(c.tuneId, (sums.get(c.tuneId) ?? 0) + c.score);
    }
  }
  return [...sums.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, cfg.maxAlternates)
    // Each in the setting ITS windows heard, as the pick (spanSetting) — no
    // longer the first window's, which withKey could then find nowhere else.
    .map(([id, sum]) => withKey(
      { tuneId: id, ...spanSetting(windows, id, firstWindowIndex, windowCount)!, meanScore: sum / totalWindows },
      windows, firstWindowIndex, windowCount,
    ));
}

/** The setting a tune was heard in over a span, with the name, dance and metre
 *  its index entry gives: the one its windows found it in, each window weighing
 *  its score — a tie keeps the first heard. Null when no window carries it.
 *
 *  Per span, not per recording (2026-12-23). The timeline names one setting per
 *  tune for the whole recording (temporalObservationBuilder.ts's `meta`, the
 *  best window anywhere), and the engine keeps one setting per tune per window.
 *  A tune played again in another key, cut off by the pitch split, is mostly
 *  found there in ANOTHER setting, written in that key: its detection still
 *  named the first one, withKey found that setting in none of its windows, and
 *  both detections opened the same score in the same key. */
function spanSetting(windows: readonly WindowResult[], tuneId: string, first: number, count: number): Pick<WindowCandidate, 'settingId' | 'title' | 'dance' | 'meter'> | null {
  const weight = new Map<string, { c: WindowCandidate; w: number }>();
  for (let i = first; i < first + count; i++) {
    const c = windows[i]?.candidates.find(x => x.tuneId === tuneId);
    if (!c) continue;
    const s = weight.get(c.settingId);
    if (s) s.w += c.score; else weight.set(c.settingId, { c, w: c.score });
  }
  let best: { c: WindowCandidate; w: number } | null = null;
  for (const s of weight.values()) if (!best || s.w > best.w) best = s;
  if (!best) return null;
  const { settingId, title, dance, meter } = best.c;
  return { settingId, title, dance, meter };
}

/** The key a tune was heard in over a span (DetectionAlternate.transpose): the
 *  transposition its windows found it in for THAT setting — another setting of
 *  the same tune may be written in another key — each window weighing its
 *  score. A tie keeps the written key, then the smaller shift. */
function withKey(alt: DetectionAlternate, windows: WindowResult[], first: number, count: number): DetectionAlternate {
  const weight = new Map<number, number>();
  for (let i = first; i < first + count; i++) {
    const c = windows[i]?.candidates.find(x => x.tuneId === alt.tuneId && x.settingId === alt.settingId);
    if (c) weight.set(c.transpose ?? 0, (weight.get(c.transpose ?? 0) ?? 0) + c.score);
  }
  let best = 0, bestW = weight.get(0) ?? 0;
  for (const [k, w] of weight) {
    if (w > bestW || (w === bestW && k !== 0 && best !== 0 && Math.abs(k) < Math.abs(best))) { best = k; bestW = w; }
  }
  return best === 0 ? alt : { ...alt, transpose: best };
}

/** The played pitch on the decoder's pick (DetectionAlternate.pitch), when its
 *  windows carried one. */
function withPitch(alt: DetectionAlternate, pitch: number | undefined): DetectionAlternate {
  return pitch === undefined ? alt : { ...alt, pitch };
}

/** The stored `bucket` of a confidence — still written (here and by
 *  SessionSummary's merge), no longer shown: the badge, the picker and the
 *  timeline read certainty.ts since 2026-12-10. */
export function bucketOf(confidence: number, cfg: DetectionTemporalConfig): Detection['bucket'] {
  if (confidence >= cfg.bucketHighConfidence) return 'high';
  if (confidence >= cfg.bucketMediumConfidence) return 'medium';
  return 'low';
}

export class IncrementalViterbiSegmenter {
  private windows: WindowResult[] = [];
  private tracked: Tracked[] = [];
  private readonly cfg: DetectionTemporalConfig;
  private readonly hopS: number;
  // Owns the incremental DP state for this segmenter's whole lifetime — reset
  // naturally by session, since a new IncrementalViterbiSegmenter is already
  // created per session (ffWorker.ts's handleInit/handleStop).
  private readonly decoder = new StreamingViterbiDecoder();
  // Owns the incremental timeline-construction state, same lifetime/reset
  // reasoning as `decoder` above — needs `this.cfg`, so built in the
  // constructor body rather than as a field initializer.
  private readonly timelineBuilder: IncrementalTimelineBuilder;
  // The pitch split's cuts per segment (tune, first window, window count): a
  // window never changes once received, so the same segment always cuts the
  // same way — without this every recompute re-ran it over the whole history.
  // Rebuilt each recompute with the segments still standing.
  private pitchCutsMemo = new Map<string, number[]>();
  /** Where the recording was paused, and how long (pauseSplit.ts). */
  private readonly pauses: RecordingPause[];

  constructor(hopS: number, cfg: DetectionTemporalConfig = DETECTION_TEMPORAL_CONFIG, pauses: readonly RecordingPause[] = []) {
    this.hopS = hopS;
    this.cfg = cfg;
    this.timelineBuilder = new IncrementalTimelineBuilder(cfg);
    this.pauses = [...pauses];
  }

  /** Live: a pause just over, before any window of what follows it. Heeded from
   *  the next window on. */
  addPause(pause: RecordingPause): void {
    this.pauses.push(pause);
  }

  step(win: WindowResult): DetectionEvent[] {
    this.windows.push(win);
    return this.recompute(false);
  }

  /** The windows fed so far, in order (not to be written). */
  windowList(): readonly WindowResult[] {
    return this.windows;
  }

  /** No more windows will ever arrive — everything still standing is final. */
  finalize(): DetectionEvent[] {
    return this.recompute(true);
  }

  /** Feed many windows at once, recomputing only once at the end — for a
   *  one-shot replay (crash recovery, see recovery.ts) that only needs the
   *  FINAL result, not a live incremental event stream. Calling step() once
   *  per window instead would re-run the full recompute() T times (T growing
   *  each call) purely to produce intermediate events nobody reads — each
   *  individual call is cheap (see this class's header comment), but summed
   *  over a multi-thousand-window session that's O(T²) done back-to-back on
   *  the main thread, easily minutes of synchronous blocking instead of the
   *  one recompute() this actually needs. Produces byte-identical results to
   *  step()-ing through the same windows one at a time, since recompute() is
   *  a pure function of `this.windows` (fully present either way by the time
   *  finalize() is called) — `this.tracked` only affects which DetectionEvent
   *  TYPE gets emitted (open/update vs close/retract), never which segments
   *  are detected. */
  feedAll(wins: WindowResult[]): DetectionEvent[] {
    this.windows.push(...wins);
    return this.recompute(false);
  }

  private toDetection(id: string, seg: DetectedTuneSegment, openEnded: boolean, finalized: boolean): Detection {
    const alternates = computeAlternates(this.windows, seg.tuneId, seg.firstWindowIndex, seg.windowCount, this.cfg);
    // By index, not by time — same reason as computeAlternates above: a
    // segment's boundaries now sit inside its own first and last windows, so a
    // timestamp comparison would drop the very evidence the detection is made
    // of (2026-09-01).
    const evidence: DetectionEvidence[] = [];
    for (let i = seg.firstWindowIndex; i < seg.firstWindowIndex + seg.windowCount; i++) {
      const w = this.windows[i];
      if (!w) continue;
      const c = w.candidates.find(cand => cand.tuneId === seg.tuneId);
      evidence.push({ t: w.tWindowStart, tEnd: w.tWindowStart + this.hopS, score: c?.score ?? 0, margin: 0 });
    }
    // The setting THIS detection heard, not the recording's (spanSetting).
    const heard = spanSetting(this.windows, seg.tuneId, seg.firstWindowIndex, seg.windowCount)
      ?? { settingId: seg.settingId, title: seg.title, dance: seg.dance, meter: seg.meter };
    // The pick's mean score off the SAME raw windows as the alternates'
    // (computeAlternates), dense the same way. Until 2026-12-23 it was Viterbi's
    // averageProbability, read off the timeline, whose flat windows
    // (filterFlatWindows; filterByTempoSpread when on) are emptied: there the
    // pick counted 0 and its rivals their score — not the metric
    // Detection.meanScore says it is. Measured on the 702 judged detections
    // of the current engine, the certainty reads it as before (Brier 0.0075
    // both, refit weights -4.44 / 6.88 / 2.55 against the shipped -4.5 / 7 /
    // 2.5; incremental-decoder/certainty3, outside the repo): kept for being
    // the right metric, not for a gain.
    const meanScore = evidence.length > 0
      ? evidence.reduce((s, e) => s + e.score, 0) / evidence.length
      : seg.averageProbability;
    return {
      id,
      tuneId: seg.tuneId,
      settingId: heard.settingId,
      title: heard.title,
      dance: heard.dance,
      meter: heard.meter,
      start: seg.startTime,
      // Still the last thing Viterbi decided AND we might still hear more of
      // it — keep the "..." live-growing display. Once finalized (whether by
      // the lag heuristic or by session end) there's always a concrete end,
      // even for a segment that never technically closed.
      end: openEnded && !finalized ? null : seg.endTime,
      confidence: seg.confidence,
      // LEGACY until 2027-01-11 — Detection.bucket, not read since 2026-12-11 (display reads certaintyOf): stop writing it.
      bucket: bucketOf(seg.confidence, this.cfg),
      meanScore,
      evidence,
      alternates,
      viterbiPick: withPitch(withKey({
        tuneId: seg.tuneId, settingId: heard.settingId, title: heard.title,
        dance: heard.dance, meter: heard.meter, meanScore,
      }, this.windows, seg.firstWindowIndex, seg.windowCount), segmentPitch(this.windows, seg.tuneId, seg.firstWindowIndex, seg.windowCount)),
      // Always false straight out of the segmenter — it never decides an
      // identity override itself, only the orchestrators' applyEvents()
      // (liveSession.ts/importSession.ts) do, by preserving a prior true
      // across this fresh rebuild (see their own doc). A freshly (re)built
      // detection with no prior state starts unconfirmed.
      userConfirmed: false,
      liked: false,
      finalized,
    };
  }

  private recompute(forceFinalizeAll: boolean): DetectionEvent[] {
    if (this.windows.length === 0) return [];

    // filterFlatWindows/filterByTempoSpread (applied inside timelineBuilder,
    // margin first then tempo — same order as before, still A/B tested
    // stacked, not in isolation) only shape what Viterbi sees as evidence —
    // evidence/alternates displayed to the user (toDetection/computeAlternates
    // below) still read from this.windows unfiltered, since a flattened
    // window's real raw scores are still legitimate to show, just not to
    // detect from. Catch the builder up to this.windows (recompute() can run
    // with no new windows at all — finalize() after a step() already caught
    // it up — or with several at once — feedAll()'s batch replay).
    for (let t = this.timelineBuilder.length; t < this.windows.length; t++) {
      this.timelineBuilder.push(this.windows[t]!);
    }
    const timeline = this.timelineBuilder.current();
    const result = this.decoder.extend(timeline, this.cfg);
    // The most recent segment is never filtered for being short — while
    // windows still stream in (user call: fine if it later disappears), and
    // at finalize() too (2026-10-26): people press Stop as soon as they see
    // their tune, one window after it appeared, and the final pass then took
    // it away — 4 times out of 5 on three real sessions stopped right after a
    // tune showed. What is on screen when Stop is pressed stays.
    // ...but it must first have named its tune clearly once (tailClearLead,
    // 2026-11-07): until then the screen names nothing rather than a guess.
    const { flatWindowGroup: group, flatWindowTopN: topN, flatWindowMarginThreshold: margin } = this.cfg;
    // A tune that goes on past a long pause is two (2026-12-29, pauseSplit.ts):
    // cut first, each part then held to the rules below on its own windows.
    const edges = pauseEdges(this.pauses, this.windows);
    const played = cutAtPauses(result.segments, edges, this.cfg.sameTuneMergeGapWindows * this.hopS, timeline, this.hopS);
    const tailChecked = hideUnclearTail(played, this.windows, this.cfg.tailClearLead, this.cfg.tailClearLeadOverThird,
      group && (cs => leadsAsGroup(cs, topN, margin, group)));
    const filteredSegments = filterShortSegments(tailChecked, timeline, this.cfg.minSegmentWindows, true);
    // Bridges a brief UNKNOWN drop between two occurrences of the same tune
    // (e.g. a couple of quiet/noisy windows mid-performance) into one
    // continuous segment, instead of reporting two separate detections.
    // A pause in between counts for the time it lasted (pauseSplit.ts).
    const merged = mergeNearbySameTune(filteredSegments, timeline, this.cfg.sameTuneMergeGapWindows,
      (a, b) => pausedWindows(a, b, edges, timeline, this.hopS));
    // The same tune played again straight away at another pitch (another key) is
    // another detection (2026-11-08, pitchSplit.ts) — after the merge, so that one
    // bridged across a pause is cut too. Windows without a pitch (stored before)
    // never cut.
    const lambda = this.cfg.pitchSplitLambda;
    const memo = new Map<string, number[]>();
    const segments = lambda === undefined ? merged : merged.flatMap(s => {
      if (s.tuneId === UNKNOWN_STATE) return [s];
      const key = `${s.tuneId}|${s.firstWindowIndex}|${s.windowCount}`;
      const cuts = this.pitchCutsMemo.get(key)
        ?? pitchCuts(this.windows, s.tuneId, s.firstWindowIndex, s.windowCount, { lambda, tolerance: this.cfg.pitchSplitTolerance ?? 0.5 });
      memo.set(key, cuts);
      return cutSegment(s, cuts, timeline);
    });
    this.pitchCutsMemo = memo;
    const lastSegment = segments[segments.length - 1] ?? null;
    const newSegments = segments.filter(s => s.tuneId !== UNKNOWN_STATE);

    const claimed = new Set<number>();
    const nextTracked: Tracked[] = [];
    const events: DetectionEvent[] = [];

    for (const seg of newSegments) {
      let matchIdx = -1;
      for (let i = 0; i < this.tracked.length; i++) {
        if (claimed.has(i)) continue;
        const prev = this.tracked[i]!;
        if (prev.seg.tuneId === seg.tuneId && overlapsTime(prev.seg.startTime, prev.seg.endTime, seg.startTime, seg.endTime)) {
          matchIdx = i;
          break;
        }
      }
      // seg === lastSegment: reference equality is valid here — newSegments
      // is a filter() of result.segments, so surviving elements are the exact
      // same object references, not copies.
      const openEnded = seg === lastSegment;
      // Safe from any future revision of the PATH — not just Viterbi's own raw state
      // path (result.convergedThroughIndex — see its doc), but also to
      // mergeNearbySameTune still bridging a same-tune neighbour in from
      // later: that only ever happens within sameTuneMergeGapWindows of this
      // segment's own last window, so requiring convergence to reach that far
      // past it rules out a same-tune merge arriving after the fact too.
      // filterShortSegments' rank-1 confirmation only ever looks at a
      // segment's OWN window range, already covered by convergence alone.
      // NOT covered: the pitch split (pitchCuts, above), read over the whole of a
      // tune still going on. Its cut can move or go away as windows come, and a
      // part it had closed as final then grows again under the same id. The list
      // at the end is the same either way; whoever acts on `finalized` during the
      // recording must accept the detection again with other bounds (takeSettled
      // and the alignment requests do).
      const lastWindowIndex = seg.firstWindowIndex + seg.windowCount - 1;
      const finalized = forceFinalizeAll
        || result.convergedThroughIndex >= lastWindowIndex + this.cfg.sameTuneMergeGapWindows;

      if (matchIdx < 0) {
        const detection = this.toDetection(crypto.randomUUID(), seg, openEnded, finalized);
        events.push({ type: 'open', detection });
        nextTracked.push({ id: detection.id, seg, finalized, openEnded });
        continue;
      }

      claimed.add(matchIdx);
      const prev = this.tracked[matchIdx]!;
      const justFinalized = finalized && !prev.finalized;
      const openEndedChanged = openEnded !== prev.openEnded;
      if (prev.finalized || (segEqual(prev.seg, seg) && !justFinalized && !openEndedChanged)) {
        // Nothing worth telling the UI about — carry the tracking forward
        // under the same id without rebuilding a detection (skips the
        // alternates/evidence scan for the common "unchanged history" case).
        nextTracked.push({ id: prev.id, seg, finalized, openEnded });
        continue;
      }

      const detection = this.toDetection(prev.id, seg, openEnded, finalized);
      events.push({ type: justFinalized ? 'close' : 'update', detection });
      nextTracked.push({ id: prev.id, seg, finalized, openEnded });
    }

    // Previously-tracked, still-provisional segments that vanished entirely
    // this pass — no longer a real segment in THIS recompute's own freshly
    // (re-)decoded result, whether because mergeNearbySameTune folded it into
    // a same-tune neighbour, or because Viterbi's own global re-optimization
    // simply changed its mind about that stretch (e.g. reassigned it to
    // UNKNOWN, or to a different tune) now that more evidence is available.
    // ALWAYS RETRACT — never close it standalone at its last known bounds
    // (2026-08-21, replaces the old "close it anyway if it looked confirmed
    // while it stood" compromise from 2026-08-15): that compromise existed
    // because finalization used to be a time-based GUESS, so "it looked
    // confirmed" was the best available proxy for "probably real, just
    // superseded". Now that finalization is driven by
    // ViterbiResult.convergedThroughIndex — an exact, provable guarantee on
    // the path, not a guess — a segment only ever reaches this loop while genuinely
    // unproven, so closing it as if the guess were reliable is exactly the
    // "doublons consécutifs pas fusionnés" bug reported 2026-08-20/21 (two
    // separate "Rolling Waves, The" results from one performance): the
    // vanished one closed for looking confirmed at the time, while the real
    // one converged and finalized separately later. A segment that's
    // genuinely real will keep reappearing and eventually converge/finalize
    // on its own merits — same "fine to disappear and come back, never fine
    // to linger as a permanent phantom" philosophy already established for
    // minSegmentWindows (2026-08-15). Never retract an id the orchestrator
    // says the user has already confirmed, though — see DetectionEvent's doc.
    for (let i = 0; i < this.tracked.length; i++) {
      if (claimed.has(i)) continue;
      const prev = this.tracked[i]!;
      if (prev.finalized) continue;
      events.push({ type: 'retract', id: prev.id });
    }

    this.tracked = nextTracked;
    return events;
  }
}
