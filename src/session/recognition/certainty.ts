import { viterbiPickOf, type Detection } from '../model';

// ── The badge says how CERTAIN a detection is (2026-12-10) ───────────────────
// Until then the badge showed a resemblance: the detection's mean window score
// (`confidence`, bucketed at 0.40 / 0.60 as `bucket`). Measured on the 18
// annotated sessions (incremental-decoder/bars and certainty, outside the repo,
// JOURNAL-bars.md and JOURNAL-certainty.md), that is not a scale of being
// right: its grey detections were right 40 of 40 times, its amber ones 117 of
// 130, its green ones 531 of 533. The user's decision: the badge shows the
// probability that the detection names the right tune.
//
// Worked out at DISPLAY from what a detection already stores — nothing new is
// written, old analyses read the same way, live and import alike:
//
//   P = sigmoid(-4.5 + 7 gap + 2.5 ln n)
//   gap = meanScore - alternates[0].meanScore, n = evidence.length (at least 1)
//
// `meanScore`, not `confidence`: meant as the same metric as the alternates'.
// It is, since 2026-12-23: the pick's was Viterbi's mean, read off the timeline,
// where flat windows count 0 while the alternates keep their score there (the
// weights below were fit on that); it is now read off the same raw windows as
// theirs (viterbiSegmenter.ts's toDetection). Re-read on the 702 judged
// detections of the engine of 2026-12-18, the weights hold: Brier 0.0075 both
// ways, refit -4.44 / 6.88 / 2.55; the levels that move are 9 right detections,
// up (incremental-decoder/certainty3, outside the repo). Of everything
// stored, the window count and the gap to the best other tune told the wrong
// detections apart best (AUC 0.92 / 0.91); held out between the two halves of
// the corpus (fit on one, read on the other) gap + ln n beat every other mix
// (Brier 0.0101 | 0.0135 against the base rate's 0.0118 | 0.0264). The weights
// are the rounded fit on all 703 judged detections (15 wrong ones): the two
// halves' fits differ (gap 6-9, ln n 2-3), which is why only a level and a
// floored percentage are shown, nothing finer.
//
// Levels, read on the halves held out and on all (rounded weights):
//   - green, P >= 0.95: 92 % of detections, right 99.5 %;
//   - amber, 0.50 <= P < 0.95: 6 %, right 75-93 %;
//   - grey, below 0.50: 2 %, right ~25 % (more likely wrong than right).
// The 15 wrong ones: 9 grey, 3 amber, 3 green (long, well separated wrong ones).
//
// An OPEN detection (live) is short by construction, and "short" is what the
// ln n term doubts: its n is floored at 10 windows (its length is a lower
// bound). Floors 6 / 10 / 15 / 20 compared, 10 is the calibrated one; a card
// then settles on its final colour a median 19 s after it appears.
//
// Older stored shapes read conservatively, never better: before 2026-08-15 the
// evidence held only the windows won (n smaller), and before 2026-08-25 the
// alternates' meanScore was over the windows present only (higher, the gap
// smaller), and before 2026-12-23 the pick's meanScore counted its flat windows
// as 0 (lower, the gap smaller). Transferred to analyses read the FolkFriend
// way: Brier 0.0140 (base 0.0156), green right 99.7 %.

export type CertaintyLevel = 'high' | 'medium' | 'low';

export interface Certainty {
  /** The probability the detection names the right tune, 0-1. */
  p: number;
  level: CertaintyLevel;
}

const W0 = -4.5;
const W_GAP = 7;
const W_LN_N = 2.5;
/** The windows an open detection counts at least (see the header). */
const OPEN_N_FLOOR = 10;
/** Green from here, amber from MEDIUM_FROM. Grey = more likely wrong than right;
 *  green = right 99+ %. */
const HIGH_FROM = 0.95;
const MEDIUM_FROM = 0.5;
/** The live screen's provisional name (screenDetections.ts: one window, no
 *  alternate): the formula would make it green (gap = its own score, n
 *  floored), which means nothing on one window. Amber by rule: measured, its
 *  name is right 91 % of the seconds it shows and it ends green 69 % of the
 *  time (gone 7 %). The live card says « Confirmation… » instead (the screen
 *  tells it which card it is); this is for any view that is not told. */
const PROVISIONAL_P = 0.5;

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

export function levelOf(p: number): CertaintyLevel {
  return p >= HIGH_FROM ? 'high' : p >= MEDIUM_FROM ? 'medium' : 'low';
}

/** The shape only the provisional name has: open, never confirmed, and no
 *  other tune listed (every detection of the segmenter lists some: all 733
 *  saved on the corpus listed 4). */
function provisionalShape(ann: Detection): boolean {
  return ann.end === null && !ann.manual && (ann.alternates?.length ?? 0) === 0;
}

/** What the recognition says of its own pick, whatever the user did. */
function recognitionP(ann: Detection): number {
  if (provisionalShape(ann)) return PROVISIONAL_P;
  // No alternate: the gap is the whole score (overstated; never seen since
  // the segmenter, a provisional name apart).
  const gap = ann.meanScore - (ann.alternates?.[0]?.meanScore ?? 0);
  let n = Math.max(1, ann.evidence?.length ?? 0);
  if (ann.end === null) n = Math.max(n, OPEN_N_FLOOR);
  return sigmoid(W0 + W_GAP * gap + W_LN_N * Math.log(n));
}

/** The detection's certainty. Added or confirmed by hand: certain, by rule —
 *  the answer comes from the person who played it (Detection.manual). */
export function certaintyOf(ann: Detection): Certainty {
  const p = ann.manual || ann.userConfirmed ? 1 : recognitionP(ann);
  return { p, level: levelOf(p) };
}

/** The certainty of one of the detection's variants — the alternatives picker's
 *  lines — as the RECOGNITION sees it, whatever the user ticked (the tick is
 *  the user's word, shown as such). The recognition's pick gets P; what it does
 *  not get is shared among the other tunes listed by their mean score, with a
 *  "none of these" share weighing 1:
 *
 *    alternate i = (1 - P) m_i / (1 + sum of the alternates' m_j)
 *
 *  No parameter fitted on the 15 wrong ones; held out, the alternates' log loss
 *  0.0195 | 0.0053, better than a fitted softmax share (0.044 | 0.005). Lines
 *  below 1 %: 3 right of 1718 | 0 of 990; 1-5 %: 1 of 36 | 1 of 30; never
 *  above 20 % on the corpus — an alternate rises only when P is low. The
 *  lines' sum stays under 1.
 *
 *  Null for a tune the recognition never scored — named by hand (a manual
 *  variant, or every line of a detection added by hand): it has no certainty
 *  to show, only the user's word. */
export function variantCertainty(ann: Detection, tuneId: string): number | null {
  if (ann.manual) return null;
  const P = recognitionP(ann);
  if (tuneId === viterbiPickOf(ann).tuneId) return P;
  const alternates = ann.alternates ?? [];
  const alt = alternates.find(a => a.tuneId === tuneId);
  if (!alt) return null;
  const m = (x: number) => Math.max(0, x);
  const sum = alternates.reduce((s, a) => s + m(a.meanScore), 0);
  return ((1 - P) * m(alt.meanScore)) / (1 + sum);
}

/** A certainty as shown: whole percents rounded DOWN (the user, 2026-12-10), so
 *  that nothing the recognition says alone ever reads 100 % — only the user's
 *  word is certain, and that shows as a check, not a number. Under 1 %, « < 1% »
 *  (a no-break space: never cut in two). Written as the badge always wrote it. */
export function certaintyPercent(p: number): string {
  const pct = Math.floor(Math.min(Math.max(p, 0), 0.999999) * 100);
  return pct < 1 ? '< 1%' : `${pct}%`;
}

// ── The live evidence bars ───────────────────────────────────────────────────
// On a live card still open: what the tune trackers (tuneTracker.ts) hear NOW
// of the card's tune — its evidence, the follower's log-likelihood gain over
// "no tune" on the last 10 s — on the badge's scale: the certainty that the
// name shown is the tune playing this second, given that evidence. Only the
// trackers' FIRST tune is lit: a tune they follow but do not rank first is the
// one playing 0.1-7 % of the time, whatever its evidence (JOURNAL-bars.md).
// The bars light at the evidence where that certainty crosses the badge's
// steps (isotonic on each half: 0.5 / 0.8 / 0.95 at 20-23.5 / 36 / 55.5-58.5):
// 1 bar grey (right 27-38 %), 2 amber (63-70 %), 3 amber-green (89 %), 4 green
// (96-97 %); unlit 14-15 %. Live only: an import has no trackers.

const BAR_FROM = [10, 20, 35, 55] as const;

/** Lit bars for an evidence (0-4). */
export function litBars(evidence: number): number {
  return BAR_FROM.filter(e => evidence >= e).length;
}

/** The certainty NOW an evidence stands for, piecewise linear through the
 *  measured knots, held flat outside them. */
const BAR_KNOTS: ReadonlyArray<readonly [number, number]> = [[10, 0.25], [20, 0.5], [35, 0.8], [55, 0.95], [80, 0.98]];

export function barCertainty(evidence: number): number {
  const first = BAR_KNOTS[0]!, last = BAR_KNOTS[BAR_KNOTS.length - 1]!;
  if (evidence <= first[0]) return first[1];
  if (evidence >= last[0]) return last[1];
  for (let i = 1; i < BAR_KNOTS.length; i++) {
    const [e1, p1] = BAR_KNOTS[i]!, [e0, p0] = BAR_KNOTS[i - 1]!;
    if (evidence <= e1) return p0 + ((p1 - p0) * (evidence - e0)) / (e1 - e0);
  }
  return last[1];
}

/** A certainty on the badge's palette, continuous: grey up to 0.25, amber at
 *  0.5, green from 0.95, linear between — as a theme colour (`from`) with
 *  another laid over it at `amount` (0-1), which is a mix whatever the theme. */
export function certaintyBlend(p: number): { from: 'dim' | 'warn'; over: 'warn' | 'success'; amount: number } {
  if (p <= 0.25) return { from: 'dim', over: 'warn', amount: 0 };
  if (p < 0.5) return { from: 'dim', over: 'warn', amount: (p - 0.25) / 0.25 };
  if (p < HIGH_FROM) return { from: 'warn', over: 'success', amount: (p - 0.5) / (HIGH_FROM - 0.5) };
  return { from: 'warn', over: 'success', amount: 1 };
}
