import { LiveFollower, type LiveFollowOptions } from '../liveFollow';
import type { WindowCandidate } from '../model';

// ── Tune trackers: the live screen's second look (2026-12-09) ─────────────────
// The windows ask the index which tunes ten seconds of notes look like, each on
// its own. A tune being played does more than look like itself now and then:
// it goes on, quaver after quaver, at a tempo. The play-along's score follower
// (liveFollow.ts) measures exactly that, so the live recognition runs it on the
// tunes the windows shortlist, fed the decoder's notes as they are known
// (unifiedRecognition.ts): each window offers its first TOP_K tunes (the
// setting the index matched, in the key it found, at the tempo of the window's
// notes); a tune offered gets a follower, started on the last REPLAY_S seconds
// of notes, and keeps it while the windows go on offering it (or the screen
// follows it); a tune the index matches on another setting later gets one more.
//
// What the trackers say of a tune is explainable: how much better its score
// explains the last EVIDENCE_S seconds of notes than "no tune at all" — its
// follower's best path against the null model (LiveFollower.nullValue) — and
// how far ahead of the other tunes followed. The screen uses it
// (screenDetections.ts):
//   - a name the segmenter puts on the screen is shown once the trackers rank
//     its tune first (with at least CONFIRM_MIN): most of the wrong names shown
//     briefly were tunes whose score the notes do not follow;
//   - the tune the trackers hear clearly (first with at least NAME_ON, NAME_MARGIN
//     ahead of the second) is shown as the tune playing now while the segmenter
//     has not named it yet, until its evidence falls under NAME_OFF.
// Nothing here reaches what is saved: the segmenter's list, an import's, never
// sees them.
//
// Measured end to end on the 18 annotated sessions (incremental-decoder/
// tracking, outside the repo, JOURNAL-tracking.md), what is saved unchanged:
//   - every second, the trackers' first tune is the tune played 90 % of the
//     time (96 % when 20 ahead of the second);
//   - on the screen, wrong names shown briefly 30 -> 20 (both halves of the
//     corpus: 20 -> 12, 10 -> 8), the right name playing now +0.6 point, a
//     wrong one -0.3, a tune named within 10 s of its start 30 -> 38 % (mean
//     -0.3 s); the gate alone: 30 -> 20 at +0.04 s; a provisional name at
//     35 / 25: 28 flashes, mean -0.7 s (a choice along the same frontier);
//   - again over the one lane of 2026-12-09 (onelane/, JOURNAL-onelane.md):
//     wrong names shown briefly 25 -> 18 (halves 17 -> 11, 8 -> 7), the right
//     name +0.5 point, a wrong one -0.3, named within 10 s 29 -> 38 % (mean
//     -0.4 s); the gate alone 25 -> 17 at +0.05 s;
//   - ~15 followers, 12 ms per second of sound on a desktop: three tunes a
//     window, a setting more each time a window matches the tune on another,
//     three tempi around the window's own (eight fixed tempi and five tunes a
//     window: the same ranking every second, ten times the cost).

// Since 2026-12-27, two more ways to the tune playing now, measured on the 18
// annotated sessions replayed live and on 703 tunes cut from their start (the
// cold bench), outside the repo (coldstart/, cadence-transitions-branche-2026-12-23.html):
//   - a calibrated chance that the first tune is the one playing (TuneTrackerOptions
//     .fast): a logistic regression on what a look knows (its evidence, its lead,
//     the lead over the evidence, its last search score, how many looks in a row
//     it has been first, its evidence's slope), fitted on half the recordings and
//     judged on the other half; the tune is named at a chance of 0.98;
//   - at the end of a pass of the tune heard (its score with the repeats unfolded,
//     AABB), a branch (TuneTrackerOptions.branch): the user's idea — near the end
//     of a round the ear expects a change and listens afresh, and drops the idea
//     as soon as the A part comes back. The boundary is foreseen when the follower
//     comes into the last half bar (at its tempo): waiting for it to wrap to the
//     top missed the changes, where it loses the tune instead (55 % of the changes
//     on a boundary seen, 85 % foreseen, 5 to 7 % by chance). For 10 s the tunes
//     are compared on their evidence since the boundary alone (the old tune's ten
//     seconds no longer count for it); another tune is named when
//     w x its lead there + ln(P(n) / (1 - P(n))) >= margin, P(n) = 1 - (1 - p)^n the
//     chance of a change at the end of the n-th pass — the user's law, the same for
//     every music: each pass adds a share p of what is left, no number of passes
//     favoured (fitted, the counts would have learnt that Irish tunes go three
//     times). The branch closes as soon as the old tune leads there again.
//   With the live searches between windows (unifiedRecognition.ts), what is saved
//   unchanged (the same lists, 406 / 8 false positives and 286 / 2): changes of
//   tune named within 10 s 27 -> 50 % (ours) and 44 -> 72 % (13th Moon), tunes
//   named in 8 s or less from cold 0 -> 175 / 416, no wrong name shown more than
//   before once the annotations' gaps are set aside (each checked against
//   independent recognitions; the ones added last 1 to 4 s); +12 % of live
//   recognition's computing (41 -> 46 s for 36 min of sound on a desktop).

/** The followers' frames: this many decoder frames (1024 samples at 48 kHz) summed into one — a
 *  follower costs about the square of its frame rate (VersionWatch's merge). */
const MERGE = 4;
const FRAME_S = (MERGE * 1024) / 48000;
/** A note lasts to the next onset, at most this long past its own end (the window queries'). */
const GAP = 0.25;

export interface TuneTrackerOptions {
  /** Tunes followed from each window (its first). */
  topK: number;
  /** Settings followed at most per tune. */
  perTune: number;
  /** Seconds a tune is kept without being offered again (or followed by the screen). */
  keepS: number;
  /** Seconds of frames a new follower is started on. */
  replayS: number;
  /** Frames are made this long behind the sound: the last notes still move. */
  lagS: number;
  /** The span the evidence is summed over. */
  evidenceS: number;
  /** The tempi a follower follows: these multiples of its window's own rate. */
  tempi: number[];
  /** A name is confirmed when its tune is first with at least this. */
  confirmMin: number;
  /** The tune playing now: first with at least `nameOn`, `nameMargin` ahead of the second;
   *  dropped under `nameOff`. */
  nameOn: number;
  nameMargin: number;
  nameOff: number;
  /** The tune playing now on a calibrated chance too: named when sigmoid(b + a . x) >= p, x = [ln(1 + e1),
   *  ln(1 + lead), s1, ln k, slope / 10, lead / (|e1| + 5)] — e1 the first tune's evidence, lead its lead over
   *  the second, s1 its last search score, k the looks in a row it has been first, slope its evidence's rise
   *  over the last three looks (clipped to -10..30). Null: none. */
  fast: { b: number; a: number[]; p: number } | null;
  /** The branch at the end of a pass of the tune heard (see the header). Null: none. */
  branch: BranchOptions | null;
}

export interface BranchOptions {
  /** The tune heard: first, with at least this. */
  minEv: number;
  /** The boundary foreseen when its follower comes into the last `endQ` quavers of the pass. */
  endQ: number;
  /** Seconds a branch lasts at most. */
  spanS: number;
  /** Another tune is named `minS` seconds after the boundary at the earliest, first on its evidence
   *  since the boundary with at least `on`, when w x its lead there (the tune that came to its end
   *  included) + ln(P(n) / (1 - P(n))) >= margin, P(n) = 1 - (1 - p)^n at the end of the n-th pass. */
  minS: number;
  on: number;
  w: number;
  p: number;
  margin: number;
  /** The branch closes `closeAfter` seconds after the boundary at the earliest, once the tune that
   *  came to its end leads there by `closeLead`. */
  closeAfter: number;
  closeLead: number;
}

export const TUNE_TRACKER_DEFAULTS: TuneTrackerOptions = {
  topK: 3,
  perTune: 8,
  keepS: 10,
  replayS: 12,
  lagS: 1,
  evidenceS: 10,
  tempi: [0.8, 1, 1.25],
  confirmMin: 20,
  nameOn: 40,
  nameMargin: 30,
  nameOff: 20,
  // fitted on half A of the recordings (coldstart/fitp2.mjs); fitted on the whole corpus instead, the
  // tunes were named later, cold and live alike
  fast: { b: -4.895589088254681, a: [0.02934553586330026, 0.2738638758570033, 6.94188249329824, 0.6868293464963854, -0.028787995095786244, 3.4531635769300624], p: 0.98 },
  // p, w and margin chosen on half A, judged on half B: no wrong name more on B, twice the time won
  // that a plain lead (20) gave there
  branch: { minEv: 20, endQ: 4, spanS: 10, minS: 2, on: 10, w: 0.1, p: 0.1, margin: 0.8, closeAfter: 1, closeLead: 10 },
};

/** The user's law: the chance that the music changes at the end of the n-th pass of a tune, each pass
 *  adding a share p of what is left — P(n) = 1 - (1 - p)^n. */
export function chanceOfChange(n: number, p: number): number {
  return 1 - Math.pow(1 - p, n);
}

export interface TrackedNote { cls: number; onset: number; offset: number; power: number }

/** A setting's contour in the index (FolkFriend's alphabet: 'a' = C, a pitch a quaver; folded to
 *  pitch classes or not), null when unknown. */
export type ContourOf = (tuneId: string, settingId: string) => string | null;

const CONTOUR_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';

/** A contour as the follower's score, `transpose` semitones above as written, folded to one
 *  octave (MIDI 60-71): the notes it is fed are pitch classes. */
export function scoreOfContour(contour: string, transpose = 0): number[] {
  const out: number[] = [];
  for (const ch of contour) {
    const n = CONTOUR_CHARS.indexOf(ch);
    if (n >= 0) out.push(60 + ((((n + transpose) % 12) + 12) % 12));
  }
  return out;
}

/** The contours of the index a window query runs on: its `contourOf` (TuneQuery's in
 *  folkfriendQuery.ts). Null: no trackers. */
export function contourSourceOf(query: unknown): ContourOf | null {
  const q = query as { contourOf?: ContourOf } | null;
  return q && typeof q.contourOf === 'function' ? q.contourOf.bind(q) : null;
}

/** One followed setting: its follower and the values the evidence is read from (a ring). */
class Track {
  private readonly follower: LiveFollower;
  private readonly hv: Float64Array;
  private readonly hn: Float64Array;
  private n = 0;

  /** The frame (this track's count) its follower last went back from the end of the score to its
   *  top, and the frame the end of the pass is foreseen at; -1: none. */
  wrapAt = -1;
  endAt = -1;
  private lastQ: number | null = null;

  constructor(score: number[], options: Partial<LiveFollowOptions>, private readonly span: number, private readonly endQ = 4) {
    this.follower = new LiveFollower(score, options);
    this.hv = new Float64Array(span + 1);
    this.hn = new Float64Array(span + 1);
  }

  /** Frames pushed. */
  get frames(): number { return this.n; }

  push(frame: Float32Array): void {
    const e = this.follower.push(frame);
    const N = this.follower.quavers;
    if (e.quaver !== null) {
      // (the position is read 5 frames back: LiveFollowOptions.lagFrames)
      if (this.lastQ !== null && this.lastQ >= 0.75 * N && e.quaver < 0.25 * N) this.wrapAt = this.n - 5;
      if (N > 2 * this.endQ && this.lastQ !== null && this.lastQ < N - this.endQ && e.quaver >= N - this.endQ && e.quaver < N)
        this.endAt = this.n - 5 + Math.round((N - e.quaver) / Math.max(0.5, e.rate) / FRAME_S);
      this.lastQ = e.quaver;
    }
    const i = this.n++ % (this.span + 1);
    this.hv[i] = this.follower.value;
    this.hn[i] = this.follower.nullValue;
  }

  /** The follower's log-likelihood against the null model over the last `span` frames (over
   *  what it heard, if less). */
  evidence(): number {
    return this.evidenceOver(this.span);
  }

  /** The same over the last `frames` frames only (`span` at most). */
  evidenceOver(frames: number): number {
    if (!this.n) return 0;
    const ring = this.span + 1, last = (this.n - 1) % ring, back = (this.n - 1 - Math.min(frames, this.span, this.n - 1)) % ring;
    return this.hv[last]! - this.hv[back]! - (this.hn[last]! - this.hn[back]!);
  }
}

interface Followed {
  tracks: Map<string, Track>;
  /** The candidate it was last offered as (what a name shown from here is made of). */
  candidate: WindowCandidate;
  seen: number;
}

export class TuneTracker {
  private readonly o: TuneTrackerOptions;
  private readonly span: number;
  private readonly ringMax: number;
  private readonly ring: Float32Array[] = [];
  /** The next frame to make. */
  private next = 0;
  private readonly tunes = new Map<string, Followed>();
  private named: string | null = null;
  private ranks: [string, number][] | null = null;

  constructor(private readonly contourOf: ContourOf, options: Partial<TuneTrackerOptions> = {}) {
    this.o = { ...TUNE_TRACKER_DEFAULTS, ...options };
    this.span = Math.round(this.o.evidenceS / FRAME_S);
    this.ringMax = Math.round(this.o.replayS / FRAME_S);
  }

  /** How far back the notes `advance` needs reach, seconds before `now`. */
  get notesFrom(): number {
    return this.next * FRAME_S - 4;
  }

  /** The notes known at `now` (the decoder's, back to `notesFrom` at least, in onset order):
   *  the frames up to `now - lagS` not made yet, into every follower. */
  advance(notes: readonly TrackedNote[], now: number): void {
    const upTo = Math.floor((now - this.o.lagS) / FRAME_S + 1e-9);
    if (upTo <= this.next) return;
    const first = this.next, a = first * FRAME_S, b = upTo * FRAME_S;
    const frames: Float32Array[] = [];
    for (let f = first; f < upTo; f++) frames.push(new Float32Array(48));
    const ns = notes.filter(n => n.offset > a - 4 && n.onset < b + 0.5);
    ns.forEach((n, i) => {
      const next = i + 1 < ns.length ? ns[i + 1]!.onset : n.offset;
      const end = Math.max(n.offset, Math.min(next, n.offset + GAP));
      const fa = Math.max(first, Math.floor(n.onset / FRAME_S)), fb = Math.min(upTo - 1, Math.floor((end - 1e-9) / FRAME_S));
      for (let f = fa; f <= fb; f++) {
        const ov = Math.min(end, (f + 1) * FRAME_S) - Math.max(n.onset, f * FRAME_S);
        if (ov > 0) frames[f - first]![12 + n.cls]! += (n.power * ov) / FRAME_S;
      }
    });
    this.next = upTo;
    for (const fr of frames) {
      for (const t of this.tunes.values()) for (const tr of t.tracks.values()) tr.push(fr);
      this.ring.push(fr);
    }
    if (this.ring.length > this.ringMax) this.ring.splice(0, this.ring.length - this.ringMax);
    this.ranks = null;
  }

  /** A window's candidates (best first), and its main contour's length in quavers over the
   *  `seconds` of notes it was made of: the tempo the followers it starts follow (TuneTrackerOptions
   *  .tempi around it); `keep`: tunes kept anyway. */
  offer(candidates: readonly WindowCandidate[], quavers: number, seconds: number, now: number, keep: readonly string[] = []): void {
    const rate = seconds > 0 ? quavers / seconds : 0;
    for (const c of candidates.slice(0, this.o.topK)) {
      let t = this.tunes.get(c.tuneId);
      const key = `${c.settingId}|${c.transpose ?? 0}`;
      if (!t?.tracks.has(key) && (t?.tracks.size ?? 0) < this.o.perTune && rate > 0) {
        const contour = this.contourOf(c.tuneId, c.settingId);
        const score = contour ? scoreOfContour(contour, c.transpose ?? 0) : [];
        if (score.length) {
          // crotchets a minute: quavers a second x 30
          const tr = new Track(score, { fps: 1 / FRAME_S, bpms: this.o.tempi.map(m => 30 * rate * m) }, this.span, this.o.branch?.endQ ?? 4);
          for (const fr of this.ring) tr.push(fr);
          if (!t) this.tunes.set(c.tuneId, (t = { tracks: new Map(), candidate: c, seen: now }));
          t.tracks.set(key, tr);
        }
      }
      if (t) { t.candidate = c; t.seen = now; }
    }
    for (const id of keep) { const t = this.tunes.get(id); if (t) t.seen = now; }
    for (const [id, t] of this.tunes) if (now - t.seen > this.o.keepS) this.tunes.delete(id);
    this.ranks = null;
  }

  /** A tune's evidence (its best setting's), null when it is not followed. */
  evidence(tuneId: string): number | null {
    const t = this.tunes.get(tuneId);
    if (!t) return null;
    let best: number | null = null;
    for (const tr of t.tracks.values()) { const v = tr.evidence(); if (best === null || v > best) best = v; }
    return best;
  }

  /** The open branch: its boundary (a tracker frame), the tune that came to its end, which pass of it;
   *  and the last one opened (a boundary seen twice opens one branch). */
  private branch: { from: number; anchor: string; n: number } | null = null;
  private lastBranch: { from: number; anchor: string; n: number } | null = null;

  /** Seconds (the notes' time) the open branch starts at; null when none is open. */
  get branchFromS(): number | null {
    return this.branch ? this.branch.from * FRAME_S : null;
  }

  /** A tune's evidence since the open branch's boundary (its best setting's); null when it is not
   *  followed or no branch is open. */
  branchEvidence(tuneId: string): number | null {
    const t = this.tunes.get(tuneId);
    if (!t || !this.branch) return null;
    const frames = this.next - this.branch.from;
    let best: number | null = null;
    for (const tr of t.tracks.values()) { const v = tr.evidenceOver(frames); if (best === null || v > best) best = v; }
    return best;
  }

  /** The branch at the look: closed past its span; opened at a boundary of the tune heard (`r`: ranked()). */
  private updateBranch(r: [string, number][]): void {
    const B = this.o.branch;
    if (!B) return;
    if (this.branch && (this.next - this.branch.from) * FRAME_S > B.spanS) this.branch = null;
    const top = r[0];
    if (!top || top[1] < B.minEv) return;
    let best: Track | null = null, bv = -Infinity;
    for (const tr of this.tunes.get(top[0])!.tracks.values()) { const v = tr.evidence(); if (v > bv) { bv = v; best = tr; } }
    if (!best) return;
    // a track's frames against the tracker's: a track started later replayed the ring first
    const own = best.frames;
    const toTracker = (at: number): number => this.next - (own - at);
    let from: number | null = null;
    // the foreseen end once it has come (within a look), else the wrap
    if (best.endAt >= 0 && toTracker(best.endAt) <= this.next && this.next - toTracker(best.endAt) <= 12) from = toTracker(best.endAt);
    else if (best.wrapAt >= 0 && this.next - toTracker(best.wrapAt) <= 12) from = toTracker(best.wrapAt);
    if (from === null) return;
    // one boundary seen twice (foreseen, then the wrap): within 2 s of the last one of the same tune
    const last = this.lastBranch;
    if (last && last.anchor === top[0] && from <= last.from + Math.round(2 / FRAME_S)) return;
    this.branch = this.lastBranch = { from, anchor: top[0], n: last && last.anchor === top[0] ? last.n + 1 : 1 };
  }

  /** The tunes followed, best evidence first. */
  ranked(): [string, number][] {
    if (!this.ranks) {
      this.ranks = [];
      for (const id of this.tunes.keys()) { const v = this.evidence(id); if (v !== null) this.ranks.push([id, v]); }
      this.ranks.sort((a, b) => b[1] - a[1]);
    }
    return this.ranks;
  }

  /** The tunes followed, best evidence first, each as the candidate it was last offered as: what
   *  the live cards' bars and the provisional name's picker show (certainty.ts). */
  followedNow(): { candidate: WindowCandidate; evidence: number }[] {
    return this.ranked().map(([id, evidence]) => ({ candidate: this.tunes.get(id)!.candidate, evidence }));
  }

  /** Whether a name the segmenter shows may be shown: its tune first, with at least confirmMin. */
  confirms(tuneId: string): boolean {
    const top = this.ranked()[0];
    return top !== undefined && top[0] === tuneId && top[1] >= this.o.confirmMin;
  }

  /** The tune heard playing now (TuneTrackerOptions.nameOn), as the candidate it was last
   *  offered as; null when none is heard clearly. Call once per look (it has hysteresis). */
  playing(): WindowCandidate | null {
    const r = this.ranked();
    if (this.named !== null) {
      const v = this.evidence(this.named);
      if (v === null || v < this.o.nameOff) this.named = null;
    }
    const top = r[0];
    const fast = this.fastChance(r);
    if (top && top[0] !== this.named && ((top[1] >= this.o.nameOn && top[1] - Math.max(0, r[1]?.[1] ?? 0) >= this.o.nameMargin) || fast)) this.named = top[0];
    this.updateBranch(r);
    const B = this.o.branch, br = this.branch;
    if (B && br) {
      const since = (this.next - br.from) * FRAME_S;
      if (since >= B.minS) {
        const ev = [...this.tunes.keys()].map(id => [id, this.branchEvidence(id) ?? 0] as [string, number]).sort((x, y) => y[1] - x[1]);
        const b1 = ev[0];
        if (b1 && b1[0] !== br.anchor && b1[0] !== this.named && b1[1] >= B.on) {
          const P = chanceOfChange(br.n, B.p);
          if (B.w * (b1[1] - Math.max(0, ev[1]?.[1] ?? 0)) + Math.log(P / (1 - P)) >= B.margin) this.named = b1[0];
        }
      }
      if (since >= B.closeAfter) {
        let a: number | null = null, other = 0;
        for (const id of this.tunes.keys()) { const v = this.branchEvidence(id) ?? 0; if (id === br.anchor) a = v; else other = Math.max(other, v); }
        if (a !== null && a >= other && a - Math.max(0, other) >= B.closeLead) this.branch = null;
      }
    }
    return this.named === null ? null : this.tunes.get(this.named)?.candidate ?? null;
  }

  /** Whether the calibrated chance that the first tune is the one playing reaches `fast.p` (one call per look:
   *  it counts the looks in a row a tune has been first, and its evidence three looks ago). */
  private fastChance(r: [string, number][]): boolean {
    const F = this.o.fast;
    if (!F) return false;
    const top = r[0];
    let ok = false;
    if (!top) { this.fastK = 0; this.fastTop = null; this.fastHist.push([null, 0]); }
    else {
      const e1 = top[1], lead = e1 - Math.max(0, r[1]?.[1] ?? 0);
      const s1 = this.tunes.get(top[0])?.candidate.score ?? 0;
      this.fastK = top[0] === this.fastTop ? this.fastK + 1 : 1;
      this.fastTop = top[0];
      const h = this.fastHist.length >= 3 ? this.fastHist[this.fastHist.length - 3]! : null;
      const slope = h && h[0] === top[0] ? e1 - h[1] : e1;
      this.fastHist.push([top[0], e1]);
      const x = [Math.log1p(Math.max(0, e1)), Math.log1p(Math.max(0, lead)), s1, Math.log(this.fastK), Math.max(-10, Math.min(30, slope)) / 10, lead / (Math.abs(e1) + 5)];
      ok = 1 / (1 + Math.exp(-(F.b + x.reduce((acc, v, i) => acc + v * (F.a[i] ?? 0), 0)))) >= F.p;
    }
    if (this.fastHist.length > 4) this.fastHist.shift();
    return ok;
  }
  private fastK = 0;
  private fastTop: string | null = null;
  private readonly fastHist: [string | null, number][] = [];

  /** Settings followed now (the cost). */
  get followers(): number {
    let n = 0;
    for (const t of this.tunes.values()) n += t.tracks.size;
    return n;
  }
}
