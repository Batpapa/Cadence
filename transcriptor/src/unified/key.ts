// The key of a tune from its notes, without FolkFriend: the same kind of model FolkFriend's key
// detection uses (per mode, a multinomial over the pitch classes relative to the tonic; a quaver
// contour's class counts scored by log-probabilities; the best of 12 tonics x 4 modes), with OUR
// OWN profiles, counted over the 55 070 TheSession settings of Cadence's recognition index (one
// pitch per quaver, the mode of each setting's K: line, add-one smoothing, natural log). On the same
// contours they give FolkFriend's key signature on every session extract of the transcription
// bench, and a better tonic + mode (transcriptor's research journal, outside the repo, 07-12-2026).

export type Mode = 'maj' | 'mix' | 'dor' | 'min';
export const MODES: readonly Mode[] = ['maj', 'mix', 'dor', 'min'];
/** Each mode's tonic as a degree of its relative major scale. */
const MODE_DEGREE: Record<Mode, number> = { maj: 0, dor: 2, mix: 7, min: 9 };

/** Log-probability of each pitch class relative to the tonic (0 = tonic .. 11), per mode. */
export const KEY_PROFILES: Record<Mode, readonly number[]> = {
  maj: [-1.4359, -7.0604, -1.9427, -6.8326, -1.7622, -2.5579, -5.686, -1.7028, -7.0135, -2.1927, -5.5181, -2.7237],
  mix: [-1.3907, -7.5055, -2.1383, -5.4253, -2.2349, -2.018, -7.6305, -1.6499, -7.0286, -2.5927, -2.1965, -4.7187],
  dor: [-1.3753, -7.9015, -1.9509, -2.4176, -5.739, -2.0612, -7.2632, -1.7642, -6.1138, -3.2169, -1.7829, -5.9523],
  min: [-1.4632, -6.7974, -2.1301, -1.8773, -5.9536, -2.0216, -6.217, -1.6938, -3.1409, -5.1897, -2.1429, -4.7554],
};

/** A key: tonic pitch class (0 = C), mode, and the pitch class of its relative major (the key
 *  signature). */
export interface Key { tonic: number; mode: Mode; relMajor: number }

/** The key of a quaver contour (one MIDI pitch per quaver; each quaver counts once, so long notes
 *  weigh their length), or null when it is empty. */
export function detectKey(contour: ArrayLike<number>): Key | null {
  if (!contour.length) return null;
  const q = new Float64Array(12);
  for (let i = 0; i < contour.length; i++) q[((Math.round(contour[i]!) % 12) + 12) % 12]!++;
  return best(q, 1);
}

/** The same on 12 pitch-class energies (e.g. summed chroma): counts replaced by shares. */
export function detectKeyFromChroma(chroma: ArrayLike<number>): Key | null {
  let tot = 0;
  for (let i = 0; i < 12; i++) tot += chroma[i]!;
  if (!(tot > 0)) return null;
  return best(chroma, tot);
}

function best(q: ArrayLike<number>, div: number): Key {
  let top = -Infinity, tonic = 0, mode: Mode = 'maj';
  for (let t = 0; t < 12; t++) for (const m of MODES) {
    const prof = KEY_PROFILES[m];
    let s = 0;
    for (let i = 0; i < 12; i++) s += prof[i]! * q[(t + i) % 12]! / div;
    if (s > top) { top = s; tonic = t; mode = m; }
  }
  return { tonic, mode, relMajor: (tonic - MODE_DEGREE[mode] + 12) % 12 };
}
