import { describe, expect, it } from 'vitest';
import { synthSignal, SYNTH_RATE } from './test/synthSignal.ts';
import { createUnifiedDecoder, decodeFile, type UnifiedNote } from './stream.ts';
import { StreamFront, longOf } from './front.ts';
import { OctaveSums } from './octaves.ts';
import { DEFAULTS } from '../decoder.ts';

// The notes' octave profiles (octaves.ts): the prefix sums give decode()'s sum over the note
// frame by frame, the notes themselves are untouched, the rows held stay few, and the profile puts
// the synthetic reel's notes in their written octaves.

/** The reel's pitches (synthSignal.ts, tune A). */
const REEL = new Set([64, 66, 67, 69, 71, 73, 74, 76, 78, 79, 81]);

describe('octave profiles of the notes', () => {
  it('are decode()\'s sums over each note, the notes unchanged, a few rows held', { timeout: 120_000 }, () => {
    const pcm = synthSignal().subarray(0, 24 * SYNTH_RATE);
    const sums = new OctaveSums();
    // every frame's odd-harmonic salience, kept whole here to sum the slow way
    const rows: Float64Array[] = [];
    let held = 0;
    const d = createUnifiedDecoder({
      opinion: false,
      onFront: front => {
        sums.attach(front);
        const tap = front.tap!;
        front.tap = { ...tap, emit: (t, vx, level) => {
          tap.emit!(t, vx, level);
          const j = longOf(t), r = new Float64Array(48);
          if (j >= 0) { const i = front.cleanAt(j, true) + 48 - StreamFront.LOW; for (let p = 0; p < 48; p++) r[p] = front.cleanData[i + p]!; }
          rows[t] = r;
        } };
      },
    });
    const notes: (UnifiedNote & { octaves: number[] })[] = [];
    const take = () => {
      const s = d.takeSettled();
      for (const n of s) notes.push({ ...n, octaves: sums.profile(n.cls, n.t0, n.t1) });
      if (s.length) sums.forget(s[s.length - 1]!.t1);
      held = Math.max(held, sums.held);
    };
    for (let i = 0; i < pcm.length; i += 9_999) { d.push(pcm.subarray(i, Math.min(pcm.length, i + 9_999))); take(); }
    d.finish();
    take();
    // the notes are a file's notes
    expect(notes.map(n => [n.cls, n.t0, n.t1])).toEqual(decodeFile(pcm, SYNTH_RATE, { opinion: false }).notes.map(n => [n.cls, n.t0, n.t1]));
    expect(notes.length).toBeGreaterThan(100);
    // decode()'s profile: the class's odd salience at each octave summed over the note's frames
    const op = DEFAULTS.octavePower!, od = DEFAULTS.octaveDown!;
    for (const n of notes) {
      const want = [0, 1, 2, 3].map(o => {
        let x = 0;
        for (let t = n.t0; t < n.t1; t++) x += rows[t]![n.cls + 12 * o]!;
        return Math.pow(x / Math.pow(od, o), op);
      });
      n.octaves.forEach((v, o) => expect(Math.abs(v - want[o]!)).toBeLessThanOrEqual(1e-9 * Math.max(1e-300, want[o]!)));
    }
    // a few seconds of rows, not the whole recording's (24 s: 4500 frames)
    expect(held).toBeLessThan(2000);
    // the reel's notes in their written octaves (MIDI 48 + class + 12 x the strongest octave)
    const reel = notes.filter(n => n.onset > 3.2 && n.offset < 22);
    const placed = reel.filter(n => REEL.has(48 + n.cls + 12 * n.octaves.indexOf(Math.max(...n.octaves))));
    expect(placed.length / reel.length).toBeGreaterThan(0.9);
  });
});
