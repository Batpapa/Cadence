import init, { contour, contourOfAbc } from '../../../vendor/abccontour/abccontour.js';
import { completedAbc } from './abcHeader';
import type { IndexFileSetting } from './indexFile';

// ── ABC → recognition contour: Cadence's reader ──────────────────────────────
// The contour the index search compares a window with (folkfriendQuery.ts):
// one symbol per quaver, the melody as it is played — repeats unfolded, the
// first voice, the highest note of a chord, the ornaments out (rolls `~`,
// grace notes `{…}`, decorations `!…!`: the notes as they are heard). Made
// here for the user's cards' versions (ffWorker.ts's mergeCardIndex), for
// the settings a downloaded index gives no contour for (indexStore.ts) and,
// since 2026-12-18, for every setting of TheSession's index, built on the
// device from TheSession-data (theSessionIndex.ts) — until then FolkFriend's
// build of it, its contours made by abc2midi 4.84 and midi.py's quantiser.
//
// The reader is ours, in Rust (transcriptor/abccontour/, built to
// vendor/abccontour/): a port of abc2midi 4.84 (abcMIDI, GPL-2.0-or-later),
// its MIDI file left out, with repeats read as abcjs reads them and a few notes
// read as the ABC standard and abcjs read them; how and why, case by case:
// docs/abc-reading.md. It replaced, on 2026-12-18, abc2midi itself compiled to
// WebAssembly and run through a WASI shim, then midi.py ported to TypeScript —
// some eight times slower, and abc2midi's reading of repeats lost written music
// (a part whose `|:` was left out, after a part with endings, played once).

/** The reading this WebAssembly gives, as a number. TheSession's index, built
 *  on the device (theSessionIndex.ts), keeps a setting's contour from one
 *  build to the next while its ABC, meter and mode are the same AND it was
 *  made by this version: bump it with any change to transcriptor/abccontour/
 *  that can change a contour (its README says so too), and every device makes
 *  all of TheSession's contours again at its next build. The cards' cache is
 *  told apart by its key instead (indexStore.ts's KV_CARD_CONTOURS): give it a
 *  new one at the same time. */
export const ABC_READER_VERSION = 2;   // 2 since 2026-12-29: a dotted pair (`G>F`) as two quavers

let ready: Promise<void> | null = null;

/** The reader's WebAssembly, fetched and compiled once, the first time a
 *  contour has to be made (in the recognition worker): a card's version new
 *  since the last recognition, or a downloaded index's setting its file gave
 *  none for. A failure is not kept: the next recognition tries again. */
export function initAbcContour(): Promise<void> {
  ready ??= init({ module_or_path: new URL('../../../vendor/abccontour/abccontour_bg.wasm', import.meta.url) })
    .then(() => undefined, (err: unknown) => { ready = null; throw err; });
  return ready;
}

/** The reader stopped on a text (a trap: never seen on TheSession's 55 958
 *  settings nor on 335 000 of them mangled at random): that text gives
 *  nothing, as one with no music. Anything else is a bug, thrown. */
function orNull(read: () => string | undefined): string | null {
  try {
    return read() ?? null;
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) return null;
    throw err;
  }
}

/** The contour of a whole ABC text — a card's version, its header included —
 *  its first tune; null when nothing can be played of it. A header the reader
 *  cannot do with is completed as abcjs reads it (abcHeader.ts), never one it
 *  reads. After initAbcContour. */
export function abcContour(abc: string): string | null {
  let contour = orNull(() => contourOfAbc(abc));
  if (contour !== null) return contour;
  for (const text of completedAbc(abc)) {
    contour = orNull(() => contourOfAbc(text));
    if (contour !== null) return contour;
  }
  return null;
}

/** The contour of an index's setting: its body under the header FolkFriend's
 *  builder makes up from its meter, mode and `unit` (1/8 when absent); null
 *  when nothing can be played of it. After initAbcContour. */
export function settingContour(s: Pick<IndexFileSetting, 'abc' | 'meter' | 'mode' | 'unit'>): string | null {
  return orNull(() => contour(s.abc, s.meter, s.mode, s.unit));
}
