// THE RECIPE of the unified decoder (decided 07-12 / 08-12-2026: « 1 seul décodeur, 1 seul
// paramétrage »; 09-12-2026: « une seule lecture, avance 0, partout »): one incremental decoder,
// FolkFriend-free, one parameter set, ONE reading of the sound everywhere — Play-along, live BPM,
// live recognition, imports, card recordings, sync, bounds, transcription. Every constant here is
// the research front's (incremental-decoder/p0/lib/front.mjs RECIPE / LEVEL_PRIOR, outside the
// repo, measured in its journals; the reading itself: onelane/, JOURNAL-onelane.md).
//
// The reading: nothing read past the frame, every statistic since the start (the user's words: a
// human decodes a note given the past and a short future). A note's start and pitch are final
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
 *  is then the recipe's, as before). From the onset on the level is the recipe's exactly: every
 *  frame since the start, the opening included, so that a quiet capture after a silence keeps every note — but
 *  for the gate (09-12-2026): after the onset only the frames where the detector's rule holds enter
 *  the level, so that a short sound followed by a long silence (a note tried, then the wait before
 *  playing) does not let the silence outnumber it (0.4 s of music then 60 s of silence: 18 junk
 *  notes, the whole-recording decoder's 19, instead of 540). On the pub sessions it moved 325 of
 *  498 934 notes, 85 % of them in the talk between tunes, and no judge. Since the start (no
 *  window): a silence of any length after the music stays silent, and the level costs a histogram;
 *  measured against the last 60 s under rising pub talk, 3-5 % fewer junk notes, the music's alike. */
export const MUSIC_HOLD = { theta: 5, W: 40, m: 20, overBg: 30, gate: true } as const;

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

/** How the front reads (recipe.ts' reading: nothing past the frame, every statistic since the start). */
export interface FrontConfig {
  /** Weight of our autocorrelation view in the main reading (0: not computed). */
  viewWeight: number;
  /** Also the opinion's frame scores (no view). */
  opinion: boolean;
  /** The level prior: K virtual frames at S (linear, the voicing level's unit); K 0: none. */
  seedS: number;
  seedK: number;
  /** The music hold of the level (MUSIC_HOLD). */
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

/** The front of the one reading. `hold` false: without the music hold (research and tests). */
export function frontConfig(level: LevelHistory = {}, opinion = true, hold = true): FrontConfig {
  return { viewWeight: VIEW_WEIGHT, opinion, seedS: Math.pow(10, seedDb(level) / 20), seedK: LEVEL_PRIOR.K, hold };
}
