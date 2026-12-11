// The recogniser's query from a window's notes (2026-11-26): FolkFriend's contour, one pitch
// class a quaver ('a' = C ... 'l' = B), to be queried against its index folded to pitch classes.
// The notes are the unified decoder's (Cadence's unifiedRecognition.ts reads them; until
// 2026-12-08 a window re-decoded here, with FolkFriend's cleaned energies as an extra view). The
// tempo is chosen per window as FolkFriend's contour.rs does (contour_from_notes: 60-175
// crotchets a minute by 5, each note rounded to whole quavers, the rounding error weighed by the
// note's power, times a note-length model intercept - slope x quavers), with two changes
// measured on the 18 annotated sessions (research journals, outside the repo; windows whose
// right tune is first):
//   - a gentler note-length slope (0.2, not 0.5): 91.0 -> 92.4 %, flat from 0.1 to 0.3 (neutral
//     on FolkFriend's own notes: the gain comes from our onsets' precision);
//   - a note lasts to the next onset (at most 0.25 s past its end): rests are not symbols (the
//     caller's part: unifiedRecognition.ts).
// The tempo estimated from our onsets instead of the search: 92.0 (fixed), 93.0 (searched around
// it), against 93.2 — not kept.

/** FolkFriend's frames: 1024 samples at 48 kHz. */
const FPS = 48000 / 1024;
const LOW_BPM = 60, HIGH_BPM = 180;
const INTERCEPT = 3, SLOPE = 0.2;
/** Shortest note kept (FolkFriend frames, its MIN_NOTE_DURATION). */
const MIN_FRAMES = 3;

/** Notes as [class, frames, power] to FolkFriend's contour, '' when it would refuse (3 notes or
 *  fewer). A note of no power (heard before the long window's first frame: the window's very
 *  start) is left out, as FolkFriend leaves out its weak notes. */
export function contourOf(notes: [number, number, number][]): string {
  const kept = notes.filter(n => n[1] >= MIN_FRAMES && n[2] > 0);
  if (kept.length <= 3) return '';
  let total = 0;
  for (const n of kept) total += n[1];
  let best = -Infinity, bestQ: number[] = [];
  for (let bpm = LOW_BPM; bpm < HIGH_BPM; bpm += 5) {
    const fpq = FPS / ((bpm / 60) * 2);
    let err = 0, prob = 0;
    const q = kept.map(([, d, p]) => {
      const exact = d / fpq;
      const n = exact > 0.2 ? Math.max(1, Math.round(exact)) : 0;
      err += Math.abs(exact - n) * p;
      prob += INTERCEPT - SLOPE * n;
      return n;
    });
    const score = (prob / kept.length) * (1 - (err * fpq) / total);
    if (score > best) { best = score; bestQ = q; }
  }
  let s = '';
  kept.forEach(([c], i) => { s += String.fromCharCode(97 + c).repeat(bestQ[i]!); });
  return s;
}
