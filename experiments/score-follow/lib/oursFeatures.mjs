// Variant D of the octave bench (2026-12-06, the user): OUR decoder's front-end
// (transcriptor/src — spectrum.ts's analysis and salience.ts's harmonic summation,
// the recognition's own pitch evidence) in place of FolkFriend's features, on the
// followers' grid: one frame per 1024 samples at 48 kHz, MIDI 48..95 (salience is
// computed over 40..100; what lies below 48 is not passed on — the followers'
// rows stop there, and a low note still votes for its octave above through its
// harmonics).
//
// Offline (the sync): the decoder's settings — harmonic mask (3 frames at this
// hop, as analyseAudio converts its 9), 60 loudest peaks, the recording's peak
// floor at -50 dB, the tuning found, sustained parts removed over 10 s at half
// strength — then, like FolkFriend's cleaned energies, each frame's 3 strongest
// notes. Frame centres matched to FolkFriend's (8192-sample window: 3 frames).
// Live (the Play-along): only what a microphone allows — no look-ahead (no
// harmonic mask, no sustained-part removal, no recording-wide floor or tuning),
// and each frame read when its window ENDS where FolkFriend's frame ends.
import { analyse, tuningOf } from '../../../transcriptor/src/spectrum.ts';
import { salience, removeSustained } from '../../../transcriptor/src/salience.ts';

const RATE = 48000, HOP = 1024, SIZE = 8192, LOW = 40, HIGH = 100, ROW0 = 48, ROWS = 48;

export function oursFeatures(pcm, { live = false, top = live ? 0 : 3, size = SIZE } = {}) {
  const T = Math.floor(pcm.length / HOP);
  const a = analyse(pcm, RATE, { size, hop: HOP, fluxLag: 0, hpssTime: live ? 0 : 3, hpssFreq: 9, maxPeaks: 60 });
  const tuning = live ? 0 : tuningOf(a);
  const sal = salience(a, tuning, { low: LOW, high: HIGH, floorDb: live ? 0 : 50, maxPeaks: 60 });
  const S = sal.notes;
  if (!live) removeSustained(sal.note, sal.frames, S, Math.round((1875 * 256) / HOP), 0.5, Math.max(1, Math.round((100 * 256) / HOP)));
  // Salience frame s covers [s·HOP, s·HOP + SIZE): centre s·HOP + SIZE/2. FolkFriend's
  // frame t covers [t·HOP, (t+1)·HOP). Offline: centres matched (s = t − 3.5 → t − 3).
  // Live: the window ending with frame t (s = t + 1 − SIZE/HOP).
  const lag = live ? size / HOP - 1 : Math.floor((size / 2 - HOP / 2) / HOP);
  const out = new Float32Array(T * ROWS);
  const row = new Float32Array(ROWS);
  for (let t = 0; t < T; t++) {
    const s = t - lag;
    if (s < 0 || s >= sal.frames) continue;
    for (let p = 0; p < ROWS; p++) row[p] = Math.max(0, sal.note[s * S + ROW0 + p - LOW]);
    if (top > 0) {
      const kth = Float32Array.from(row).sort().reverse()[top - 1];
      for (let p = 0; p < ROWS; p++) if (row[p] < kth) row[p] = 0;
    }
    out.set(row, t * ROWS);
  }
  return out;
}
