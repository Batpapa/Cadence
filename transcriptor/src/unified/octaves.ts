// The octave profile of the decoder's notes, for the transcription (decoder unification, step 5b). The
// programme decides pitch CLASSES; the transcription puts each note in its register from the class's
// salience at each of the four octaves from MIDI 48 over the note — decoder.ts decode()'s `octaves`
// (the odd harmonics' cleaned salience of the long frame under each short frame, summed over the
// note, each octave up divided by octaveDown, raised to octavePower), the same numbers the research
// transcription bench read (incremental-decoder transcription/ gen.mjs frontNotes, outside the repo).
//
// Read off a front as its frames are scored (its `emit` tap: the frame's cleaned salience row is held
// then), as prefix sums a frame; a note's profile is the difference of two rows. Only the rows a note
// still to come may start at are kept: `forget(t)` once every note before frame t is taken.

import { DEFAULTS } from '../decoder.ts';
import { StreamFront, longOf } from './front.ts';
import { FrameRows, f64 } from './stats.ts';

const ROWS = 48, MIDI_LOW = 48;

export class OctaveSums {
  /** Row t: the 48 odd-harmonic saliences (MIDI 48..95) summed over the frames before t. */
  private readonly sums = new FrameRows(ROWS, f64);
  private readonly row = new Float64Array(ROWS);
  private front: StreamFront | null = null;

  constructor() {
    this.sums.push();
  }

  /** Reads `front` from now on, through its emit tap (the front must be new: no frame scored yet). */
  attach(front: StreamFront): void {
    this.front = front;
    const prev = front.tap;
    front.tap = { ...prev, emit: (t, vx, level) => { this.add(t); prev?.emit?.(t, vx, level); } };
  }

  private add(t: number): void {
    const f = this.front!, j = longOf(t), r = this.row;
    if (t + 1 !== this.sums.end) throw new Error(`OctaveSums: frame ${t} out of order`);
    const a = this.sums.at(t);
    for (let p = 0; p < ROWS; p++) r[p] = this.sums.data[a + p]!;
    if (j >= 0) {
      const d = f.cleanData, i = f.cleanAt(j, true) + MIDI_LOW - StreamFront.LOW;
      for (let p = 0; p < ROWS; p++) r[p] = r[p]! + d[i + p]!;
    }
    this.sums.push(r);
  }

  /** The profile of class k over frames [t0, t1), as decode() writes it. */
  profile(k: number, t0: number, t1: number): number[] {
    const s = this.sums, a = s.at(t0), b = s.at(t1);
    const op = DEFAULTS.octavePower ?? 1, od = DEFAULTS.octaveDown ?? 1;
    const out: number[] = [];
    for (let o = 0; o < 4; o++) {
      const x = s.data[b + k + 12 * o]! - s.data[a + k + 12 * o]!;
      out.push(Math.pow(x / Math.pow(od, o), op));
    }
    return out;
  }

  /** Rows before frame t no longer read. */
  forget(t: number): void {
    this.sums.drop(t);
  }

  /** Rows held (the memory checks). */
  get held(): number {
    return this.sums.held;
  }
}
