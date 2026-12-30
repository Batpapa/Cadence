import type { AppState } from '../types';
import { legacyClipTag } from '../services/attachmentNames';
import { mergeDetections, sortDetections, type Moved } from './analysisEdits';
import { analyserModuleOf, editAnalyserModule, type Analysis, type Detection, type TunesetRecord } from './model';
import { samePlayedPitch } from './recognition/pitchSplit';
import { DETECTION_TEMPORAL_CONFIG } from './recognition/detectionTemporalConfig';
import { clockOf, detectionReviewId, reviewEntryTs } from './reviewLink';
import { ANALYSIS_HOP_S } from './sessionConfig';
import { editSessionTree, parentFolderOf } from './sessionTree';
import { tunesetsOf } from './tunesets';

// ── Several analyses made one (2026-12-29) ───────────────────────────────────
// An evening recorded in several goes, put back together: one recording
// (audio/joinAudio.ts), the tunes of all of them, and what passed in between as
// PAUSES of it (Analysis.pauses, their length in pauseDurations) — the user's
// choice over silence: nothing of it was recorded, and every instant keeps its
// own date. So the merged analysis is what one recording paused in between would
// have given, and follows its rules: a pause ends a set as a silence does
// (timelineModel.ts), and a tune taken up again within 50 s is one playing
// (recognition/pauseSplit.ts).
//
// It is a NEW analysis: nothing is written over. The ones it is made of go in
// the very write that adds it, with what names them carried onto it — the
// ratings given from their detections, the clips cut from them.

/** Why analyses cannot be merged: one has no date, so nothing says when it was
 *  played; or two were running at the same time. */
export type MergeRefusal = { why: 'undated'; name: string } | { why: 'overlap'; name: string; byS: number };

interface MergePlan {
  /** In playing order. */
  parts: Analysis[];
  /** How long passed between each and the next, in seconds. */
  pausesS: number[];
  refusal: MergeRefusal | null;
}

/** A pause within this of the end is the one the recording was stopped in: it
 *  goes on until the next part, and is one with what passed in between. */
const LAST_PAUSE_S = 1;
const stoppedIn = (pauseAt: number, lengthS: number) => pauseAt > lengthS - LAST_PAUSE_S;

/** The instant `a`'s recording, `lengthS` long, was left. */
export function leftAtMs(a: Analysis, lengthS: number): number {
  const pausedS = (a.pauses ?? []).reduce((s, p, i) => s + (stoppedIn(p, lengthS) ? 0 : a.pauseDurations?.[i] ?? 0), 0);
  return clockOf(a)!.startMs + (lengthS + pausedS) * 1000;
}

/** `a` has something well past `lengthS`, the length of its recording here:
 *  another device went on with it, and this is the recording from before. Not
 *  by its duration alone, which a crash recovery once overestimated. */
export function goesPast(a: Analysis, lengthS: number): boolean {
  return a.duration > lengthS + PAST_S
    && (a.annotations.some(d => d.end !== null && d.end > lengthS + PAST_S) || (a.pauses ?? []).some(p => p > lengthS - LAST_PAUSE_S));
}
/** Less than this past the end is what a tab that died loses of it. */
const PAST_S = 10;

/** What merging `analyses` would do. `lengthsS`: their recordings' lengths, once
 *  read; the analyses' own until then. */
export function planMerge(analyses: readonly Analysis[], lengthsS?: ReadonlyMap<string, number>): MergePlan {
  const undated = analyses.find(a => !clockOf(a));
  if (undated) return { parts: [...analyses], pausesS: [], refusal: { why: 'undated', name: undated.name } };
  const parts = [...analyses].sort((a, b) => clockOf(a)!.startMs - clockOf(b)!.startMs);
  let refusal: MergeRefusal | null = null;
  const pausesS = parts.slice(1).map((next, i) => {
    const before = parts[i]!;
    const gapS = (clockOf(next)!.startMs - leftAtMs(before, lengthsS?.get(before.id) ?? before.duration)) / 1000;
    // Not the least overlap (the user, 2026-12-29) — dates are to the millisecond.
    if (gapS <= -0.001) refusal ??= { why: 'overlap', name: next.name, byS: -gapS };
    return Math.max(0, gapS);
  });
  return { parts, pausesS, refusal };
}

/** The recording of the merged analysis: where each part starts in it. */
export interface MergedSound { starts: readonly number[]; durationS: number; mimeType: string }

/** The same without a recording (keepRecordings.ts off, or one of them gone):
 *  the parts end to end, each as long as its analysis says. */
export function soundlessMerge(parts: readonly Analysis[]): MergedSound {
  let end = 0;
  const starts = parts.map(p => { const at = end; end += p.duration; return at; });
  return { starts, durationS: end, mimeType: parts[0]!.mimeType };
}

export interface Merged {
  analysis: Analysis;
  /** Every rating's id (reviewLink.ts), a tune's or a set's: what it becomes. */
  reviews: Map<string, string>;
  /** Every clip's key (Attachment.clipOf), likewise. */
  clips: Map<string, string>;
  /** The tunes that ran on from one part to the next, and what the first half
   *  was before: its rating and its clip follow it (`Moved`). */
  joined: Moved[];
}

/** An attached clip's key (ui/clips.tsx, ui/tunesetShared.tsx): one shape for
 *  a tune's and a set's, a set starting with its first tune. */
const clipKey = (analysisId: string, start: number) => `${analysisId.slice(0, 8)}·${Math.round(start)}`;

/** What had become `was` becomes `now`. */
function follow(map: Map<string, string>, was: string, now: string): void {
  for (const [from, to] of map) if (to === was) map.set(from, now);
}

/** `d` at `by` seconds later, kept to its own part of the recording. */
function shifted(d: Detection, id: string, by: number, partEnd: number): Detection {
  const at = (t: number) => Math.min(partEnd, t + by);
  return {
    ...d,
    id,
    start: at(d.start),
    end: d.end === null ? partEnd : at(d.end),
    evidence: d.evidence.map(e => ({ ...e, t: e.t + by, ...(e.tEnd !== undefined ? { tEnd: e.tEnd + by } : {}) })),
    ...(d.detected ? { detected: { start: at(d.detected.start), end: at(d.detected.end) } } : {}),
  };
}

/** `parts` (planMerge's, in order) as one analysis, under `id`. `goesOn`: the
 *  last tune of each is known to be the first of the next (resume.ts). */
export function mergedAnalysis(parts: readonly Analysis[], sound: MergedSound, id: string, newId: () => string, goesOn = false): Merged {
  const first = parts[0]!;
  const ends = parts.map((_, i) => sound.starts[i + 1] ?? sound.durationS);
  const { pausesS } = planMerge(parts, new Map(parts.map((p, i) => [p.id, ends[i]! - sound.starts[i]!])));
  const reviews = new Map<string, string>(), clips = new Map<string, string>();
  const taken = new Set<string>();
  const annotations: Detection[] = [], tunesets: TunesetRecord[] = [];
  const pauses: number[] = [], pauseDurations: (number | null)[] = [];
  const edges: Array<{ last?: Detection; first?: Detection }> = [];

  parts.forEach((part, i) => {
    const by = sound.starts[i]!, end = ends[i]!;
    // Its own id kept, unless an analysis and a copy of it are both here.
    const ids = new Map<string, string>();
    const idFor = (old: string) => {
      const free = taken.has(old) ? newId() : old;
      taken.add(free);
      ids.set(old, free);
      reviews.set(detectionReviewId(part.id, old), detectionReviewId(id, free));
      return free;
    };
    const mine = part.annotations.map(d => {
      const moved = shifted(d, idFor(d.id), by, end);
      clips.set(clipKey(part.id, d.start), clipKey(id, moved.start));
      return moved;
    }).sort((a, b) => a.start - b.start);
    annotations.push(...mine);
    for (const set of part.tunesets ?? []) {
      tunesets.push({ ...set, id: idFor(set.id), detectionIds: set.detectionIds.flatMap(d => ids.get(d) ?? []) });
    }
    if (i > 0) { pauses.push(by); pauseDurations.push(pausesS[i - 1]!); }
    (part.pauses ?? []).forEach((p, k) => {
      if (i < parts.length - 1 && stoppedIn(p, end - by)) return;
      pauses.push(Math.min(end, p + by)); pauseDurations.push(part.pauseDurations?.[k] ?? null);
    });
    edges.push({ first: mine[0], last: mine.reduce<Detection | undefined>((a, d) => (a && a.end! > d.end! ? a : d), undefined) });
  });

  // End to end, each under the name of its analysis (the user, 2026-12-29).
  const notes = parts.filter(p => p.notes?.trim()).map(p => `${p.name}:\n${p.notes}`).join('\n\n');
  const indexes = parts.flatMap(p => p.indexes ?? []).filter((x, i, all) => all.findIndex(y => y.id === x.id) === i);
  const carried = <K extends 'cardVersions' | 'indexVersions'>(key: K) =>
    (parts.some(p => p[key]) ? { [key]: Object.assign({}, ...[...parts].reverse().map(p => p[key] ?? {})) as Analysis[K] } : {});
  const analysis: Analysis = {
    id,
    name: first.name,
    date: first.date,
    duration: sound.durationS,
    mimeType: sound.mimeType,
    // Recorded here in several goes; a file among them, and it is no recording.
    source: parts.some(p => p.source === 'import') ? 'import' : first.source,
    ...(first.status ? { status: first.status } : {}),
    annotations,
    pauses,
    pauseDurations,
    ...(notes ? { notes } : {}),
    ...(parts.some(p => p.tunesets) ? { tunesets } : {}),
    ...carried('cardVersions'),
    ...carried('indexVersions'),
    ...(indexes.length ? { indexes } : {}),
  };
  sortDetections(analysis);

  // A tune that goes on from one part to the next: one, by the rule a pause
  // follows — less than 50 s without it, in the same key — unless the user
  // opened a set there.
  const limitS = DETECTION_TEMPORAL_CONFIG.sameTuneMergeGapWindows * ANALYSIS_HOP_S;
  const joined: Moved[] = [];
  let carriedOn: Detection | undefined;
  for (let i = 1; i < parts.length; i++) {
    const at = sound.starts[i]!;
    // The one before may itself have come from further back.
    const before = carriedOn && edges[i - 1]!.last === edges[i - 1]!.first ? carriedOn : edges[i - 1]!.last;
    const after = edges[i]!.first;
    carriedOn = undefined;
    if (!before || !after) continue;
    if (!goesOn) {
      if (before.tuneId !== after.tuneId || !samePlayedPitch(before, after) || after.opensSet) continue;
      if ((at - before.end!) + pausesS[i - 1]! + (after.start - at) >= limitS) continue;
    }
    const move = mergeDetections(analysis, before.id, after.id);
    if (!move) continue;
    if (before.detected && after.detected) before.detected = { start: before.detected.start, end: after.detected.end };
    follow(reviews, detectionReviewId(id, after.id), detectionReviewId(id, before.id));
    follow(clips, clipKey(id, after.start), clipKey(id, before.start));
    for (const set of analysis.tunesets ?? []) set.detectionIds = [...new Set(set.detectionIds.map(d => (d === after.id ? before.id : d)))];
    if (!joined.some(j => j.ann === before)) joined.push(move);
    carriedOn = before;
  }
  // A set that runs on too is one now: its heart, its note (reconcileTunesets).
  if (analysis.tunesets) analysis.tunesets = tunesetsOf(analysis, newId);
  return { analysis, reviews, clips, joined };
}

/** The merge written into the library, inside a mutate: the merged analysis in
 *  the first one's folder, and the ratings and the clips of all of them onto
 *  it. Taking those away is the caller's (saveMerge.ts). Made from
 *  the analyses as they stand THERE: one can have been edited while the
 *  recordings were joined. Null, nothing written, when one is gone. */
export function writeMerge(user: AppState, partIds: readonly string[], sound: MergedSound, id: string, newId: () => string): Merged | null {
  const sessions = analyserModuleOf(user)?.sessions ?? {};
  const parts = partIds.flatMap(p => sessions[p] ?? []);
  if (parts.length !== partIds.length) return null;
  // Out of the draft: what is built shares nothing with what is about to go.
  const merged = mergedAnalysis(structuredClone(parts), sound, id, newId);
  editAnalyserModule(user, mod => { mod.sessions[id] = merged.analysis; });
  editSessionTree(user, tree => {
    const folder = parentFolderOf(tree, { type: 'session', id: partIds[0]! });
    if (folder !== null) tree.folders[folder]!.sessionIds.push(id);
  });
  followMerge(user, merged);
  return merged;
}

/** The ratings and the clips of the parts onto the merged analysis, inside a
 *  mutate. */
export function followMerge(user: AppState, { analysis, reviews, clips, joined }: Merged): void {
  const { id } = analysis;
  // Every profile's ratings: an analysis is common to them.
  const clock = clockOf(analysis)!;
  const endOf = new Map(joined.map(j => [detectionReviewId(id, j.ann.id), reviewEntryTs(clock, j.ann.end ?? analysis.duration)]));
  for (const work of Object.values(user.cardWorks)) {
    if (!work.history.some(e => e.id !== undefined && reviews.has(e.id))) continue;
    // One playing, one rating: of two halves both rated, the first one's stays.
    const seen = new Set<string>();
    work.history = work.history.flatMap(e => {
      const to = e.id === undefined ? undefined : reviews.get(e.id);
      if (to === undefined) return [e];
      if (seen.has(to)) return [];
      seen.add(to);
      return [{ ...e, id: to, ts: endOf.get(to) ?? e.ts }];
    }).sort((a, b) => a.ts - b.ts);
  }

  for (const card of Object.values(user.cards)) {
    // Of two halves both cut, the first one's is the clip; the other stays on
    // the card, a file like any other.
    const seen = new Set<string>();
    for (const a of card.content.attachments) {
      if (a.type !== 'file') continue;
      const to = clips.get(a.clipOf ?? legacyClipTag(a.name)?.key ?? '');
      if (to === undefined || seen.has(to)) continue;
      seen.add(to);
      a.clipOf = to;
    }
  }
}
