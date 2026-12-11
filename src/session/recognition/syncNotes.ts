import { createUnifiedDecoder, syncRoll, RATE, BPM_FEED, type AnalyserFactory } from '../../../transcriptor/src/unified/index.ts';
import { followScore, type FollowProgress } from '../scoreFollow';
import { Novelty } from '../liveTempo';

// ── What the audio sync reads of a recording: the unified decoder's notes ───
// Since 2026-12-08 (decoder unification, step 5a) the audio sync of a passage,
// a detection's bound suggestions and a card's recording are aligned on the
// notes of the unified decoder (transcriptor/src/unified: since 2026-12-09
// its one reading, nothing past the frame, the same as live), written
// as the followers' roll — one frame per 1024 samples at 48 kHz, each note's
// class lit in all four octaves, rests silent (`syncRoll`) — instead of
// FolkFriend's cleaned features. Measured (incremental-decoder/offline and
// p0, outside the repo; 340 annotated tunes of 7 sessions, the setting voted,
// 5 s margins, 4 decoys each): 20 tunes covered under 80 % instead of 23,
// ends nearer the annotation (p90 3.0 s instead of 4.2); bounds of 329
// detections cost 1.76 instead of 1.82; in an 85-minute recording 26 of 27
// tunes found where they were played and 25 followed, none of 24 absent tunes
// followed (FolkFriend's: 22 / 22 / 3). The one reading in place of the
// files' window (60 s past, 2 s ahead; incremental-decoder/onelane): 19 tunes
// under 80 % instead of 20, bounds 1.73 instead of 1.75, 25 / 24 / 0 found
// instead of 26 / 25 / 0 — within the noise. Nothing of it is stored: a
// passage is decoded again from its audio when asked.

/** Roll frames a second: the followers' grid (one per 1024 samples at RATE),
 *  whatever the recording's own rate — the decoder resamples to RATE. */
export const SYNC_FPS = RATE / 1024;

/** A note as the sync reads it: its class (0..11) and when, in seconds. */
export interface SyncNote { cls: number; onset: number; offset: number }

/** Seconds of samples handed to the decoder at a time: a WebAssembly
 *  analysis given a long passage at once keeps the memory it grew to
 *  (transcriptorInit.ts: 6 minutes whole took 225 MB more). Any chunking
 *  gives the same notes, bit for bit (the decoder's readiness rule). */
const CHUNK_S = 10;

/** The unified decoder, fed a chunk at a time — a whole recording never
 *  held: its notes are taken as they settle, the decoder keeping only what
 *  its running statistics still read (a few MB). The main reading only: the
 *  recognition's second opinion is not needed here. */
export interface NotesScanner {
  /** More of the recording, mono at the rate given, any length. */
  push(pcm: Float32Array): void;
  /** The notes final so far, in order (the array grows as they settle: a
   *  detection's tempo curve reads them as they come). */
  settled(): readonly SyncNote[];
  /** The end of the recording: every note, in order. */
  finish(): SyncNote[];
}

export function notesScanner(rate: number, analyser?: AnalyserFactory): NotesScanner {
  const d = createUnifiedDecoder({ rate, opinion: false, ...(analyser ? { analyser } : {}) });
  const notes: SyncNote[] = [];
  const take = () => { for (const n of d.takeSettled()) notes.push({ cls: n.cls, onset: n.onset, offset: n.offset }); };
  const chunk = Math.max(1, Math.round(CHUNK_S * rate));
  return {
    push(pcm) {
      for (let i = 0; i < pcm.length; i += chunk) d.push(pcm.subarray(i, Math.min(pcm.length, i + chunk)));
      take();
    },
    settled: () => notes,
    finish() {
      d.finish();
      take();
      return notes;
    },
  };
}

/** The notes of `pcm` (mono at `rate`), decoded as a file. `onRatio`: 0 to 1
 *  along the samples. */
export function notesOfPcm(pcm: Float32Array, rate: number, analyser?: AnalyserFactory, onRatio?: (r: number) => void): SyncNote[] {
  const s = notesScanner(rate, analyser);
  const chunk = Math.max(1, Math.round(CHUNK_S * rate));
  for (let i = 0; i < pcm.length; i += chunk) {
    s.push(pcm.subarray(i, Math.min(pcm.length, i + chunk)));
    onRatio?.(Math.min(1, (i + chunk) / pcm.length));
  }
  return s.finish();
}

/** The roll of `seconds` of the recording from `from` (its seconds), frame 0
 *  at `from`: `notes` shifted and clipped to the span, as the benches cut the
 *  whole recording's notes (incremental-decoder/p0 lib/contNotes.mjs). */
export function rollOf(notes: readonly SyncNote[], from: number, seconds: number): Float32Array {
  const to = from + seconds;
  const frames = Math.max(0, Math.floor(seconds * SYNC_FPS));
  const span: SyncNote[] = [];
  for (const n of notes) {
    if (n.offset <= from || n.onset >= to) continue;
    span.push({ cls: n.cls, onset: Math.max(0, n.onset - from), offset: Math.min(to, n.offset) - from });
  }
  return syncRoll(span, frames);
}

// ── A detection's tempo curve (step 5b, 2026-12-08) ──────────────────────────
// The tempo's novelty (liveTempo.ts) of a saved detection's stretch, worked
// out when asked (scoreFollowWorker.ts 'tempo'): of the followers' roll of
// its notes, each note's last frame silent so that a repeated note rises again
// (BPM_FEED.gap, as the live BPM's feed) — instead of FolkFriend's 48-note
// energies until then. Measured (incremental-decoder/p0 tempo-det-p0, outside
// the repo; 341 detections of 7 annotated sessions against the alignment's
// own rate): within 4 % for 94.5-95.1 % of them whatever the files' window,
// 93.9 % with FolkFriend's energies; the one reading (no look-ahead,
// onelane) as well as the files' window, within the noise.

/** The novelty of a stretch's roll as its notes settle: each `feed` hands the
 *  frames made final since the last one — a frame before the end of the last
 *  note settled is final, the notes still to come start after it — and the
 *  last feed (`done`) the rest. `frames`: the stretch's roll frames. */
export class TempoNovelty {
  private readonly frames: number;
  private readonly novelty = new Novelty();
  private sent = 0;
  private first = 0;
  constructor(frames: number) { this.frames = frames; }

  /** The values of the frames made final by `notes` (the notes settled so
   *  far, in seconds from the stretch's start), null when none. */
  feed(notes: readonly SyncNote[], done = false): Float32Array | null {
    const last = notes[notes.length - 1];
    const end = Math.min(this.frames, done ? this.frames : last ? Math.round(last.offset * SYNC_FPS) : 0);
    if (end <= this.sent) return null;
    while (this.first < notes.length && Math.round(notes[this.first]!.offset * SYNC_FPS) <= this.sent) this.first++;
    const values = this.novelty.of(syncRoll(notes.slice(this.first), end - this.sent, { offset: this.sent, gap: BPM_FEED.gap }));
    this.sent = end;
    return values;
  }
}

// ── Finding the tune in a long recording (a card's) ──────────────────────────
// A card's recording (2026-10-31, the user) has no detection to say where the
// tune is: a long one is first SEARCHED for the tune, its notes aligned a
// window at a time — only the stretch found then being aligned as a
// detection's is. Aligned whole, an hour of it would need gigabytes of
// alignment tables.

/** A recording longer than this is searched for the tune before it is
 *  aligned. The alignment's tables grow with its length times the score's:
 *  6 min of a 300-quaver score is some 50 MB, and 96 MB was already a risk
 *  on a phone (measured 2026-10-31). */
export const LONG_S = 6 * 60;
/** The search aligns the recording a window at a time, each overlapping the
 *  next by half: a tune shorter than the hop lies whole in one of them. */
const LOCATE_WINDOW_S = 4 * 60;
const LOCATE_HOP_S = 2 * 60;
/** Finds of two windows this close are one playing of the tune. */
const LOCATE_JOIN_S = 10;
/** Recording kept on each side of what the search found, as a detection's
 *  margin: the alignment then finds the bounds itself. */
const ZONE_MARGIN_S = 15;
/** The longest stretch then aligned: LONG_S, margins included. */
const ZONE_MAX_S = LONG_S - 2 * ZONE_MARGIN_S;

/** What a wrong score puts on the score, as a share of the notes, for a
 *  window's worth (locate). 0.75 on the decoder's notes (2026-12-08, p0's
 *  locate sweep on the 85-minute session, key search on): every line from 0.6
 *  to 0.75 holds the same tunes (26 of 27 at 0.7-0.75, 25 below), 0.8 loses
 *  3; below 0.75, 2-3 of 24 absent tunes are followed, none at 0.75.
 *  (On FolkFriend's cleaned features it was 0.5.) */
export const LOCATE_WRONG_SHARE = 0.75;

/** Where in a long recording `score` is played, in its seconds: the best of
 *  its windows, joined by those the playing goes on into. A window is worth
 *  the notes it puts on the score beyond what a wrong score would
 *  (LOCATE_WRONG_SHARE of them): longer and truer both count, a wrong tune is
 *  worth less than nothing. `seconds`: the recording's length. Null when no
 *  window holds the tune. */
export function locate(
  notes: readonly SyncNote[], seconds: number, score: number[], onRatio: (r: number) => void,
): { from: number; to: number } | null {
  const fps = SYNC_FPS;
  const frames = Math.floor(seconds * fps);
  const win = Math.round(LOCATE_WINDOW_S * fps);
  const hop = Math.round(LOCATE_HOP_S * fps);
  const last = Math.max(0, frames - win);
  const count = Math.ceil(last / hop) + 1;
  const finds: Array<{ worth: number; start: number; end: number }> = [];
  for (let k = 0; k < count; k++) {
    const a = Math.min(k * hop, last);
    // The window's roll alone: an hour's whole would be 32 MB.
    const n = Math.min(frames, a + win) - a;
    const features = syncRoll(notes, n, { offset: a });
    const r = followScore(features, score, { fps },
      (p: FollowProgress) => onRatio((k + (p.stage === 'tempo' ? p.ratio / 2 : 0.5 + p.ratio / 2)) / count));
    if (!r) continue;
    let hits = 0, counted = 0;
    for (let q = 0; q < r.hits.length; q++) { hits += r.hits[q]!; counted += r.counted[q]!; }
    const worth = hits - LOCATE_WRONG_SHARE * counted;
    if (worth > 0) finds.push({ worth, start: a / fps + r.times[0]!, end: a / fps + r.end });
  }
  onRatio(1);
  if (finds.length === 0) return null;
  finds.sort((x, y) => y.worth - x.worth);
  const best = finds[0]!;
  let { start, end } = best;
  for (let grew = true; grew;) {
    grew = false;
    for (const w of finds) {
      if (w.start > end + LOCATE_JOIN_S || w.end < start - LOCATE_JOIN_S) continue;
      if (w.start < start || w.end > end) { start = Math.min(start, w.start); end = Math.max(end, w.end); grew = true; }
    }
  }
  // Too long to align at once: the part around the best window's find.
  if (end - start > ZONE_MAX_S) {
    start = Math.max(start, Math.min((best.start + best.end) / 2 - ZONE_MAX_S / 2, end - ZONE_MAX_S));
    end = start + ZONE_MAX_S;
  }
  return { from: Math.max(0, start - ZONE_MARGIN_S), to: Math.min(seconds, end + ZONE_MARGIN_S) };
}
