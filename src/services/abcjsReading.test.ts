// @vitest-environment jsdom
// jsdom for the cursor: abcjs times it from the drawn score (setTiming needs the engraving).
import { describe, it, expect, beforeAll } from 'vitest';
import abcjs from 'abcjs';

/** Guards the reading part of patches/abcjs+6.7.3.patch (synth/repeats.js,
 *  abc_midi_sequencer.js, abc_midi_flattener.js, data/abc_tune.js): abcjs's
 *  sound — the play-along, the audio sync — and its cursor play the notes
 *  Cadence's ABC reader reads (recognition-research/abcrust, LECTURE-ABC.md
 *  part B, 2026-12-17 and 18). The ornaments are an option on both sides:
 *  played as abcjs plays them by default (the app's playback), plain with
 *  { ornaments: 'plain' } (the recognition index's reading). Over TheSession's
 *  dump (55 958 settings, the first voice), abcjs and the reader agreed note
 *  for note on 54 332 settings before; 55 526 after with the ornaments plain on
 *  both sides, 55 480 with them played on both sides. If an upgrade of abcjs
 *  drops the patch, this fails. */

const HEADER = 'X: 1\nT: t\nM: 4/4\nL: 1/8\nQ: 1/4=120\nK: C\n';
const NAMES = ['C', '^C', 'D', '^D', 'E', 'F', '^F', 'G', '^G', 'A', '^A', 'B'];
const name = (p: number) => (p < 72 ? NAMES[p - 60]! : NAMES[p - 72]!.toLowerCase());

interface Note { cmd: string; pitch: number; start: number; duration: number }
interface Ev { type: string; milliseconds: number; midiPitches?: { pitch: number }[] }

/** The sound: each note with its length in quavers ("C2"; an ornament's
 *  notes of a 1/32, "C0.25"). */
function played(music: string, options: { ornaments?: 'plain' } = {}): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tune = abcjs.parseOnly(HEADER + music)[0] as any;
  const notes = (tune.setUpAudio({ chordsOff: true, ...options }).tracks[0] as Note[]).filter(e => e.cmd === 'note');
  return notes.map(n => name(n.pitch) + Math.round(n.duration * 800) / 100).join(' ');
}

beforeAll(() => {
  // jsdom draws no text: abcjs measures it with getBBox.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window.SVGElement.prototype as any).getBBox = function (this: SVGElement) {
    return { x: 0, y: 0, width: (this.textContent ?? '').length * 7, height: 12 };
  };
});

/** The sound and the cursor, each as its notes in order with the quaver they
 *  start on ("C@0"). The cursor's timing needs the tune drawn. */
function soundAndCursor(music: string): [string, string] {
  const div = document.createElement('div');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tune = abcjs.renderAbc(div, HEADER + music, {})[0] as any;
  const notes = (tune.setUpAudio({ chordsOff: true }).tracks[0] as Note[]).filter(e => e.cmd === 'note');
  const sound = notes.map(n => `${name(n.pitch)}@${Math.round(n.start * 8)}`).join(' ');
  // Q: 1/4=120: a quaver every 250 ms.
  const cursor = (tune.setTiming() as Ev[]).filter(e => e.type === 'event' && e.midiPitches?.length)
    .map(e => `${name(e.midiPitches![0]!.pitch)}@${Math.round(e.milliseconds / 250)}`).join(' ');
  return [sound, cursor];
}

/** The cursor goes round as the sound does, and the sound is `expected`. */
function expectBoth(music: string, expected: string) {
  const [sound, cursor] = soundAndCursor(music);
  expect(sound.replace(/@\d+/g, '')).toBe(expected);
  expect(cursor).toBe(sound);
}

describe('abcjs reads ABC as Cadence does (patched)', () => {
  it('B1: a 1st ending followed by a 2nd with no :| keeps its notes to itself', () => {
    // abcjs played C D E F G C D G A: the 1st ending took the 2nd's first note.
    expectBoth('C2 D2 |1 E2 F2 |2 G2 A2 ||', 'C D E F C D G A');
    expectBoth('|: C2 D2 |1 E2 F2 |2 G2 A2 || B2 c2 d2 e2 ||', 'C D E F C D G A B c d e');
  });

  it('B2: plays a single note written after the last :|', () => {
    expectBoth('|: C2 D2 :| E2', 'C D C D E');
  });

  it('B3: a |: that opens a line after a line with no bar line at its end', () => {
    // abcjs took the |: at the last note of the line before: C D E F F G A F G A.
    expectBoth('C2 D2 E2 F2\n|: G2 A2 :|', 'C D E F G A G A');
  });

  it('B4: a tie between two pitches ties nothing, and waits for no later note', () => {
    // abcjs kept the tie waiting and gave it the next tie of that pitch, bars on:
    // D8 E2 F2, two D gone; d0.67 e4.67 f0.67 g2 f2 f2, the tied e gone.
    expect(played('D2- E2 F2 D2- | D4')).toBe('D2 E2 F2 D6');
    expect(played('(3d-e-f g2 f2 | e2- e2 f2')).toBe('d0.67 e0.67 f0.67 g2 f2 e4 f2');
    // A true tie still holds, over three notes and over the bar line.
    expect(played('C2-C2-C2 D2 | D2- | D2 E2')).toBe('C6 D2 D4 E2');
  });

  it('B6: a |: that nothing closes is repeated when its section has one end', () => {
    // up to the next |:
    expectBoth('|: C2 D2 | E2 F2 |: G2 A2 :|', 'C D E F C D E F G A G A');
    // up to the end of the tune, with a bar line there or without
    expectBoth('|: C2 D2 | E2 F2 |', 'C D E F C D E F');
    expectBoth('|: C2 D2 | E2 F2', 'C D E F C D E F');
    // a || just before the next |: is that same end
    expectBoth('|: C2 D2 || |: G2 A2 :|', 'C D C D G A G A');
    expectBoth('|: C2 D2 | E2 F2 ||\n|: G2 A2 | B2 c2', 'C D E F C D E F G A B c G A B c');
    // ambiguous, a || with notes after it on the way: played once, as written
    expectBoth('|: C2 D2 || E2 F2 |: G2 A2 :|', 'C D E F G A G A');
  });

  it('B7: the ornaments are played as abcjs plays them, or plain when asked', () => {
    // by default, abcjs's own: a roll, a trill, a mordent, a pralltriller
    expect(played('R C2 D2')).toBe('C0.25 C0.25 C0.25 C0.25 D2');
    expect(played('T D E')).toBe('E0.25 D0.25 E0.25 D0.25 E1');
    expect(played('M E2 P F2')).toBe('E0.25 D0.25 E1.5 F0.25 G0.25 F1.5');
    // { ornaments: 'plain' }: the note at its length, as the recognition index reads it
    const plain = { ornaments: 'plain' } as const;
    expect(played('R C2 T D2 M E2 P F2', plain)).toBe('C2 D2 E2 F2');
    expect(played('!roll!C2 !trill!D2 !mordent!E2 !lowermordent!F2 !uppermordent!G2 !pralltriller!A2 !turn!B2 tc2', plain))
      .toBe('C2 D2 E2 F2 G2 A2 B2 c2');
  });

  it('ties into the note a repeat goes back to', () => {
    // the parser marks the next note WRITTEN; the tie goes to the next one PLAYED
    expect(played('|: A2 B2 c2 A2- :| d2')).toBe('A2 B2 c2 A4 B2 c2 A2 d2');
    expect(played('|: A2 B2 |1 c2 A2- :|2 B2 ||')).toBe('A2 B2 c2 A4 B2 B2');
  });

  it('plays a part again in the key written where it starts', () => {
    // the second time round, the c is natural again, then sharp from the [K:D]
    expectBoth('c2 d2 |: c2 [K:D] c2 :|', 'c d c ^c c ^c');
    expectBoth('|: c2 |1 [K:D] c2 :|2 c2 ||', 'c ^c c ^c');
  });

  it('three endings: the cursor goes round as the sound does', () => {
    expectBoth('|:C2 D2|1 E2:|2 F2:|3 G2||', 'C D E C D F C D G');
    // a 2nd ending closed by a :|, music after it: once more round the start (both readers)
    expectBoth('|:C2 D2|1 E2:|2 F2:| G2 A2', 'C D E C D F C D G A');
    expectBoth('|:C2 D2|1 E2:|2 F2:|', 'C D E C D F');
  });

  it('keeps the repeats it already read right', () => {
    expectBoth('|:EFG ABc|1 BAG FED:|2 BAG E3||\nefg abc|1 bag fed:|2 bag e3||',
      'E F G A B c B A G F E D E F G A B c B A G E e f g a b c b a g f e d e f g a b c b a g e');
    expectBoth('|:EFG ABc:|\nefg abc||\nGAB cde:|',
      'E F G A B c E F G A B c e f g a b c G A B c d e G A B c d e');
    expectBoth('|: C2 D2 :|: E2 F2 :|', 'C D C D E F E F');
  });
});
