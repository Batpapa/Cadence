import { describe, it, expect } from 'vitest';
import abcjs from 'abcjs';

/** Guards the key part of patches/abcjs+6.7.3.patch (deline-tune.js,
 *  wrap_lines.js, abstract-engraver.js). A score drawn with `lineBreaks` — every
 *  full score of the app, engraveScore — is first joined into one line
 *  (deline) and cut again. Past a key change, deline put the key back at the
 *  start of EVERY line after it: it marked the key object it compared with
 *  (el_type...), so the next line's equal key no longer compared equal. And a
 *  key change that opens a line was drawn as a second signature after the
 *  line's own. A set card in D after a tune in A dorian read four sharps, an E
 *  major key (WhatsApp report, 2026-12-15, the set's ABC as the app writes
 *  it). Over TheSession's dump, its 1530 settings that change key: 9525 keys
 *  drawn at the start of a line after the line's own, 0 with the patch; the
 *  sound note for note the same (abcjs's sequencer, 4234 settings). If an
 *  upgrade of abcjs drops the patch, this fails. */

const SET = `X: 1
T: t
M: 4/4
L: 1/8
K: Ador
|:ABcd efga:|
|:ABcd efga:|
[P:B] [M:6/8] [K:D]
|:ABc def:|
|:ABc def:|
[P:C] [K:G]
|:ABc def:|
|:ABc def:|`;

// The bar line that ends each line of the ABC: two to a line.
const LINE_BREAKS = [[1, 3, 5, 7, 9]];

interface El { el_type: string; accidentals?: { acc: string; note: string }[]; openingKey?: boolean; pitches?: unknown[] }
interface Staff { key: { accidentals: { acc: string; note: string }[] }; voices: El[][] }

const signature = (accidentals: { acc: string; note: string }[]) =>
  accidentals.filter(a => a.acc !== 'natural').map(a => a.acc + a.note.toLowerCase()).sort().join(' ');

function drawnLines() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tune = abcjs.parseOnly(SET, { lineBreaks: LINE_BREAKS as any })[0] as any;
  return (tune.lines as { staff?: Staff[] }[]).filter(l => l.staff).map(l => {
    const staff = l.staff![0]!;
    // Keys the stave draws inside the line (a marked opening key is not drawn).
    const drawnKeys = staff.voices[0]!.filter(e => e.el_type === 'key' && !e.openingKey).length;
    return { key: signature(staff.key.accidentals), drawnKeys };
  });
}

describe('abcjs key changes with lineBreaks (patched)', () => {
  it('draws each line in its key, once', () => {
    expect(drawnLines()).toEqual([
      { key: 'sharpf', drawnKeys: 0 },
      { key: 'sharpf', drawnKeys: 0 },
      { key: 'sharpc sharpf', drawnKeys: 0 },
      { key: 'sharpc sharpf', drawnKeys: 0 },
      { key: 'sharpf', drawnKeys: 0 },
      { key: 'sharpf', drawnKeys: 0 },
    ]);
  });

  it('still plays each tune in its key', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tune = abcjs.parseOnly(SET, { lineBreaks: LINE_BREAKS as any })[0] as any;
    const notes = tune.setUpAudio({}).tracks.flat().filter((e: { cmd: string }) => e.cmd === 'note');
    // The c of each tune, in order: A dorian and G natural, D sharp.
    const cs = notes.map((n: { pitch: number }) => n.pitch).filter((p: number) => p % 12 === 0 || p % 12 === 1);
    expect(cs).toEqual([72, 72, 72, 72, 73, 73, 73, 73, 72, 72, 72, 72]);
  });
});

/** Guards the chord part of the same patch (abc_midi_sequencer.js,
 *  abc_midi_flattener.js, chord-track.js). abcjs plays the last chord written
 *  until another comes, across a [P:] too, and a set fused into one tune
 *  labels each tune with one: a reel in D without chords played under the A
 *  minor its set's first tune ended on (2026-12-17, the same set). Over
 *  TheSession's dump, 3 of the 24 settings with parts and chords changed, by a
 *  few chord notes; 2000 with chords and no parts, not at all. */
describe('abcjs chords across parts (patched)', () => {
  it('stops the chords at a part without any', () => {
    const abc = 'X: 1\nT: t\nM: 4/4\nL: 1/8\nQ: 1/4=120\nK: Ador\n' +
      '[P:A] "Am"ABcd "G"efga|"Am"ABcd efga|\n[P:B] [K:D]\nABcd efga|ABcd efga|';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tracks = (abcjs.parseOnly(abc)[0] as any).setUpAudio({}).tracks as { cmd: string; start: number }[][];
    const chordStarts = tracks.slice(1).flat().filter(e => e.cmd === 'note').map(e => e.start);
    expect(chordStarts.length).toBeGreaterThan(0);
    // Part B starts after two bars of 4/4: at 2 whole notes.
    expect(Math.max(...chordStarts)).toBeLessThan(2);
  });
});
