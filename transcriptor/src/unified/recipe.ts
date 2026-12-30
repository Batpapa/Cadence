// THE RECIPE of the unified decoder (decided 07-12 / 08-12-2026: « 1 seul décodeur, 1 seul
// paramétrage »; 09-12-2026: « une seule lecture, avance 0, partout »): one incremental decoder,
// FolkFriend-free, one parameter set, ONE reading of the sound everywhere — Play-along, live BPM,
// live recognition, imports, card recordings, sync, bounds, transcription. Every constant here is
// the research front's (incremental-decoder/p0/lib/front.mjs RECIPE / LEVEL_PRIOR, outside the
// repo, measured in its journals; the reading itself: onelane/, JOURNAL-onelane.md).
//
// The reading: nothing read past the frame, every statistic since the start (the user's words: a
// human decodes a note given the past and a short future) — but the tuning, which follows the sound
// over ~60 s (TUNING_FOLLOW_S, 23-12-2026), and the voicing level, which goes down with it
// (LEVEL_FOLLOW, 30-12-2026). A note's start and pitch are final
// ~0.16 s after it starts, its end ~0.15 s after it ends (the decision of a candidate boundary waits
// for its radius; the programme commits as soon as its paths agree). Measured against the files'
// reading it replaced (60 s of past, 2 s ahead), within the noise on every judge (onelane, 09-12):
// notes f 75.1 vs 75.6 % (+-1.4) on 119 flute recordings; import recognition 688 / 15 FP vs 687 / 16
// on the 18 annotated sessions; bounds cost 1.73 vs 1.75; sync 19 vs 20 tunes under 80 % covered;
// locate 25 / 24 / 0 vs 26 / 25 / 0; the detections' BPM, the cello, silences and short files alike.
// A look-ahead L on every statistic costs ~2L + 0.3 s of latency for nothing measurable.

import type { DecoderOptions } from '../decoder.ts';

/** The rate every setting was measured at (decoder.ts RATE): other rates are resampled to it. */
export const RATE = 48000;
/** Short window (time: onsets, autocorrelation) and its hop; long window (pitch) and its hop. */
export const SHORT_SIZE = 1024, HOP = 256, LONG_SIZE = 8192, LONG_HOP = 1024;
/** The followers' frames (Play-along, live BPM, sync roll): 1024 samples, 4 short hops. */
export const FOLLOW_HOP = 1024;

/** The level prior (the start-up correction): the running voicing level starts from K virtual
 *  frames at S = min(M, max(M - 12, F + 30)) dB, M the device's learned music level and F its
 *  background (dB = 20 log10 of the short window's sqrt energy, the voicing level's own unit);
 *  24 dB when the device has no history. Gain-invariant: a quiet microphone learns a lower M. A
 *  silent opening then stays silent instead of being heard as notes (the cello's first 1.3 s). */
export const LEVEL_PRIOR = { K: 50, fallbackDb: 24, below: 12, overFloor: 30 } as const;

/** The music hold of the voicing level (08-12-2026, incremental-decoder/voicing/, outside the repo,
 *  JOURNAL-voicing.md). The level is a quantile of the recording's own frames, so a silence at the
 *  START of a recording, before any music, was heard against itself once it outnumbered the level
 *  prior (~5 s): every live regime wrote hundreds of junk notes into a silent opening (the
 *  whole-recording decoder, which hears the music to come, none). Until music is detected, a
 *  frame's level is therefore at least the level prior and the frames' own 95th percentile + overBg
 *  dB (the opening judged against its own background, not against itself); music is detected at
 *  the first frame where at least m of the last W short frames are pitched: their autocorrelation
 *  row (MIDI 48..95) peaks over theta x its mean, a ratio that no microphone gain changes (a quiet
 *  capture is detected as soon as a loud one: 0.1 s after its first note on every corpus; never
 *  on room, phone, fan or handling noise; a steady tone in range is heard as music, and the level
 *  is then the recipe's, as before). From the onset on the level is the recipe's: every frame since
 *  the start, the opening included, so that a quiet capture after a silence keeps every note — but
 *  for LEVEL_FOLLOW below and for the gate (09-12-2026): after the onset only the frames where the
 *  detector's rule holds enter the level, so that a short sound followed by a long silence (a note
 *  tried, then the wait before playing) does not let the silence outnumber it (0.4 s of music then
 *  60 s of silence: 18 junk notes, the whole-recording decoder's 19, instead of 540). On the pub
 *  sessions it moved 325 of 498 934 notes, 85 % of them in the talk between tunes, and no judge.
 *  Since the start (no window): a silence of any length after the music stays silent, and the level
 *  costs a histogram; measured against the last 60 s under rising pub talk, 3-5 % fewer junk notes,
 *  the music's alike. */
export const MUSIC_HOLD = { theta: 5, W: 40, m: 20, overBg: 30, gate: true } as const;

/** The voicing level goes down with the music (30-12-2026, incremental-decoder/softvoice/ and
 *  soft-music/, outside the repo). A level read since the start never came down: music that grew
 *  20 dB quieter in the middle of a recording (a phone put in a pocket or a bag) was heard as
 *  silence to its end. At a frame where MUSIC_HOLD's rule holds, the level is therefore at most the
 *  same quantile over the last `seconds` of such frames (once more than minFrames of them are in),
 *  never more than maxDown dB under the level since the start. Every other frame is judged against
 *  the level since the start: with the lowered level everywhere, 10 s of quiet music, even in
 *  scattered snatches, let a noisy room be written as notes (500 a minute instead of 19) until loud
 *  music returned. The first ~0.1 s of a much quieter note after a silence is still judged at the loud
 *  level (the rule needs m pitched frames): keeping the lowered level 0.3-1 s after the rule gained
 *  0-3 points of notes there for 20-40 % more notes in quiet talk, not kept. A quiet beginning is also
 *  heard sooner than the level prior alone allows.
 *  Measured on real sessions made quieter half way: tunes covered at -20 / -30 / -40 dB 81 / 0 / 0 %
 *  -> 98 / 96 / 94 %, with a low-pass (500, 1000 Hz) or a high-pass (800 Hz) on top 0-32 -> 84-97 %;
 *  a real phone put away, 73 -> 96 %. Unchanged: the 18 annotated sessions' recognition (691 / 703,
 *  8 FP, the same tunes), transcription (119 flute recordings, 170 extracts, the user's solos),
 *  Play-along, BPM, bounds, sync, cello, silences; no false tune in 27 minutes of real pub talk made
 *  10-30 dB quieter than the music before it. Quiet talk does give more notes (3 % more between the
 *  sessions' tunes): it is pitched too.
 *  Rejected: every pitched frame voiced whatever its level (the flute's notes f 75.0 -> 68.2, its
 *  extra notes doubled: the tails of the notes became notes); maxDown 40 (thousands of junk notes in
 *  a faint noise after quiet music); 20 and 30 s do as 10, more slowly. */
export const LEVEL_FOLLOW = { seconds: 10, maxDown: 20, minFrames: 200 } as const;

/** The running tuning's memory (s): each long frame, the sums of the peaks heard so far are
 *  multiplied by exp(-hop / this), so that the tuning FOLLOWS the sound (23-12-2026) — with the
 *  level (LEVEL_FOLLOW), the one statistic not over everything since the start. The notes are picked partly
 *  against the tuning (the salience, 56 %) and partly against A = 440 itself (the autocorrelation
 *  and the view): a mean since the start lagged half a drift behind (a flute warming up over a
 *  session, a band tuned off A = 440 after another), and once the sound was a quarter tone off,
 *  the notes moved up a semitone with the reported tuning still the other side: the recognition's
 *  played pitch (transpose + tuning) jumped by a semitone and the pitch split cut a tune in one key
 *  (6 of 16 tunes drifting 0 -> 60 cents). Following over 60 s: 0 of 16 (30 s: 0, 120 s: 3); the
 *  notes alike (119 flute recordings f -0.08 +- 0.06 point, 170 session extracts +0.02, the tune
 *  sets, dotted dances and the golden signals' notes unchanged); the 18 sessions' recognition
 *  within its noise (found 691 / 703, 8 FP, 22 flashes against 693 / 9 / 20). A window's own
 *  tuning instead (as the FolkFriend engine gave): worse, 9 of 16 — it wraps at the quarter tone
 *  where the notes, half on A = 440, do not. Measured in recognition-research/pitchsplit2
 *  (JOURNAL.md 23, outside the repo). */
export const TUNING_FOLLOW_S = 60;

/** Our autocorrelation view of the classes, read at a uniform weight (it replaced FolkFriend's
 *  cleaned view at the same place in the frame scores). */
export const VIEW_WEIGHT = 0.2;
/** The recognition's second opinion: the same front read without the view, a cheaper cut. */
export const OPINION = { viewWeight: 0, cutCost: 1 } as const;
/** Dynamic programme options of the main reading (decoder.ts DEFAULTS) and of the opinion. */
export const DP_MAIN: DecoderOptions = {};
export const DP_OPINION: DecoderOptions = { cutCost: OPINION.cutCost };

/** The Play-along feed (F5): (1 - w) x our 48 salience rows + w x the decoder's class posteriors
 *  (softness `temp`) at its octave profiles; the follower is told latencyFrames = D0 + latAdj. */
export const F5 = { temp: 0.3, w: 0.5, latAdj: 0.5 } as const;
/** The live BPM feed: the decided notes read `lag` frames behind the earliest moment they are
 *  known, a note's last frame left silent (`gap`) so that a repeated note rises again. */
export const BPM_FEED = { lag: 8, gap: 1 } as const;

/** How the front reads (recipe.ts' reading: nothing past the frame, every statistic since the start
 *  but the tuning and LEVEL_FOLLOW's part of the level). */
export interface FrontConfig {
  /** Weight of our autocorrelation view in the main reading (0: not computed). */
  viewWeight: number;
  /** Also the opinion's frame scores (no view). */
  opinion: boolean;
  /** The level prior: K virtual frames at S (linear, the voicing level's unit); K 0: none. */
  seedS: number;
  seedK: number;
  /** The music hold of the level (MUSIC_HOLD), and the level that follows the music (LEVEL_FOLLOW). */
  hold: boolean;
}

/** The device's history for the level prior (dB). Absent M: no history, 24 dB. */
export interface LevelHistory { M?: number | null; F?: number | null }

/** The seed level (dB): min(M, max(M - 12, F + 30)); no history: 24 dB. */
export function seedDb(h: LevelHistory = {}): number {
  if (h.M === undefined || h.M === null) return LEVEL_PRIOR.fallbackDb;
  const F = h.F ?? -Infinity;
  return Math.min(h.M, Math.max(h.M - LEVEL_PRIOR.below, F + LEVEL_PRIOR.overFloor));
}

/** The front of the one reading. `hold` false: without the music hold nor LEVEL_FOLLOW, which reads
 *  the same detector (research and tests). */
export function frontConfig(level: LevelHistory = {}, opinion = true, hold = true): FrontConfig {
  return { viewWeight: VIEW_WEIGHT, opinion, seedS: Math.pow(10, seedDb(level) / 20), seedK: LEVEL_PRIOR.K, hold };
}
