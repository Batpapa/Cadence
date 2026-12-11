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
};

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

  constructor(score: number[], options: Partial<LiveFollowOptions>, private readonly span: number) {
    this.follower = new LiveFollower(score, options);
    this.hv = new Float64Array(span + 1);
    this.hn = new Float64Array(span + 1);
  }

  push(frame: Float32Array): void {
    this.follower.push(frame);
    const i = this.n++ % (this.span + 1);
    this.hv[i] = this.follower.value;
    this.hn[i] = this.follower.nullValue;
  }

  /** The follower's log-likelihood against the null model over the last `span` frames (over
   *  what it heard, if less). */
  evidence(): number {
    if (!this.n) return 0;
    const ring = this.span + 1, last = (this.n - 1) % ring, back = (this.n - 1 - Math.min(this.span, this.n - 1)) % ring;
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
          const tr = new Track(score, { fps: 1 / FRAME_S, bpms: this.o.tempi.map(m => 30 * rate * m) }, this.span);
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
    if (top && top[0] !== this.named && top[1] >= this.o.nameOn && top[1] - Math.max(0, r[1]?.[1] ?? 0) >= this.o.nameMargin) this.named = top[0];
    return this.named === null ? null : this.tunes.get(this.named)?.candidate ?? null;
  }

  /** Settings followed now (the cost). */
  get followers(): number {
    let n = 0;
    for (const t of this.tunes.values()) n += t.tracks.size;
    return n;
  }
}
