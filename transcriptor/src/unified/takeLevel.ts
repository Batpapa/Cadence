// The device's level history for the level prior (recipe.ts LEVEL_PRIOR): what one take measures,
// and what a device's recent takes make of it. The research measured the prior with an oracle M / F
// (incremental-decoder/gain/JOURNAL-gain.md, outside the repo, "Recommended prior"): M = the
// device's music level, the median over its recent recordings of their L95 (the 95th percentile of
// the short window's sqrt energy, the voicing level's own quantity and unit); F = its background, a
// low quantile of the same frames (the 10th percentile). Here the learning itself: each take's two
// percentiles, read off the front's own frames as they are emitted, and the median of the recent
// takes' (the decided rule, 08-12-2026: per device and per kind of source, takes of 20 s or more).
// Where the takes are kept is the app's business (device-local, never synced).

import { RunningQuantile } from './stats.ts';
import { RATE, HOP, type LevelHistory } from './recipe.ts';
import type { StreamFront } from './front.ts';

/** A take's music level and background: the 95th and 10th percentiles of its frames. */
export const TAKE_LEVEL = { musicPct: 0.95, backgroundPct: 0.1, minSeconds: 20 } as const;

/** Below this (dB), a frame is digital silence, not a level: the zeros a live gap is padded with,
 *  a microphone lost and recording nothing. Counted, they made the background the histogram's
 *  floor (-240 dB) as soon as they were a tenth of a take, and that F was kept for the takes to
 *  come. No converter's frame is that low: through SHORT_SIZE's Hann window, one 24-bit LSB alone
 *  in the middle of a frame reads -111 dB, 16-bit dither -40 dB (computed 08-12-2026, the short
 *  window's one-sided energy as spectrum.ts sums it). micLevel.ts reads a stored F under it as
 *  no level. */
export const SILENT_DB = -120;
const SILENT_VX = Math.pow(10, SILENT_DB / 20);

/** One take's levels (dB, 20 log10 of the short window's sqrt energy) and its length (s). */
export interface TakeLevel { M: number; F: number; seconds: number }

/** The levels of the frames a front emits, as they are emitted (digital silence left out). The
 *  music level M is read from the frames heard as music only (the front's music hold, recipe.ts
 *  MUSIC_HOLD: after its detected onset): a take that opened on a long silence measured that
 *  silence's 95th percentile as its music level, and lowered the device's M for the takes to come.
 *  The background F and the take's length read every frame with sound, the opening included (the
 *  best measure of the background there is). A take where no music was heard has no level. */
export class TakeLevelMeter {
  private readonly q = new RunningQuantile();
  private readonly qMusic = new RunningQuantile();
  private n = 0;

  /** One frame's voicing energy (the short window's sqrt energy); `music` false: a frame before
   *  the music (its background counts, not its level). */
  add(vx: number, music = true): void {
    if (!(vx >= SILENT_VX)) return;
    this.q.add(vx);
    if (music) this.qMusic.add(vx);
    this.n++;
  }

  /** Seconds of frames measured: sound only, digital silence does not make a take count. */
  get seconds(): number {
    return (this.n * HOP) / RATE;
  }

  /** The take so far; null before it holds a frame of music. */
  result(): TakeLevel | null {
    if (!this.n || !this.qMusic.count) return null;
    const m = this.qMusic.q(TAKE_LEVEL.musicPct), f = this.q.q(TAKE_LEVEL.backgroundPct);
    return { M: 20 * Math.log10(m), F: 20 * Math.log10(f), seconds: this.seconds };
  }
}

/** Measures every frame `front` emits into `meter` (through the front's tap, any tap there kept),
 *  each told whether the front heard it as music. */
export function meterFront(front: StreamFront, meter: TakeLevelMeter): void {
  const tap = front.tap ?? {};
  const before = tap.emit;
  front.tap = { ...tap, emit: (t, vx, level) => { meter.add(vx, front.isMusic(t)); before?.(t, vx, level); } };
}

/** Whether a take is long enough to count. */
export function takeCounts(take: TakeLevel): boolean {
  return take.seconds >= TAKE_LEVEL.minSeconds;
}

/** A device's history from its recent takes: the median of their M and of their F; no take that
 *  counts, no history (the decoder's 24 dB). */
export function learnedLevel(takes: readonly TakeLevel[]): LevelHistory {
  const ok = takes.filter(takeCounts);
  if (!ok.length) return {};
  return { M: median(ok.map((t) => t.M)), F: median(ok.map((t) => t.F)) };
}

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
