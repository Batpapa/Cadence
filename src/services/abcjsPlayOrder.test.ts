// @vitest-environment jsdom
// jsdom for the cursor: abcjs times it from the drawn score (setTiming needs the engraving).
import { describe, it, expect, beforeAll } from 'vitest';
import abcjs from 'abcjs';

/** Guards the play order of patches/abcjs+6.7.3.patch (data/play-order.js,
 *  synth/repeats.js resolvePlayOrder, data/abc_tune.js setupEvents, and the
 *  drawing in abstract-engraver.js and top-text.js). abcjs read a header
 *  `P:A3B3` and only printed it; ABC 2.1 §3.1.9 says players should play it,
 *  and abc2midi does. A set's fused score relies on it to say how many times
 *  each tune goes round without writing it out (decided 2026-12-22). If an
 *  upgrade of abcjs drops the patch, this fails. */

const NAMES = ['C', '^C', 'D', '^D', 'E', 'F', '^F', 'G', '^G', 'A', '^A', 'B'];
const name = (p: number) => (p < 72 ? NAMES[p - 60]! : NAMES[p - 72]!.toLowerCase());

interface Note { cmd: string; pitch: number; start: number }
interface Ev { type: string; milliseconds: number; midiPitches?: { pitch: number }[] }

const header = (order: string) => `X: 1\nT: t\n${order ? `P: ${order}\n` : ''}M: 4/4\nL: 1/8\nQ: 1/4=120\nK: C\n`;

beforeAll(() => {
  // jsdom draws no text: abcjs measures it with getBBox.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window.SVGElement.prototype as any).getBBox = function (this: SVGElement) {
    return { x: 0, y: 0, width: (this.textContent ?? '').length * 7, height: 12 };
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function render(abc: string): { tune: any; div: HTMLElement } {
  const div = document.createElement('div');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { tune: abcjs.renderAbc(div, abc, { add_classes: true })[0] as any, div };
}

/** The sound and the cursor, each as its notes in order with the quaver they
 *  start on ("C@0"). */
function soundAndCursor(abc: string): [string, string] {
  const { tune } = render(abc);
  const notes = (tune.setUpAudio({ chordsOff: true }).tracks[0] as Note[]).filter(e => e.cmd === 'note');
  const sound = notes.map(n => `${name(n.pitch)}@${Math.round(n.start * 8)}`).join(' ');
  // Q: 1/4=120: a quaver every 250 ms.
  const cursor = (tune.setTiming() as Ev[]).filter(e => e.type === 'event' && e.midiPitches?.length)
    .map(e => `${name(e.midiPitches![0]!.pitch)}@${Math.round(e.milliseconds / 250)}`).join(' ');
  return [sound, cursor];
}

/** The cursor goes round as the sound does, and the sound is `expected`. */
function expectBoth(abc: string, expected: string) {
  const [sound, cursor] = soundAndCursor(abc);
  expect(sound.replace(/@\d+/g, '')).toBe(expected);
  expect(cursor).toBe(sound);
}

describe('abcjs plays the header P: order (patched)', () => {
  it('plays each part as many times as the order says', () => {
    expectBoth(header('A3B2') + 'P:A\nC2 D2 E2 F2 |]\nP:B\nG2 A2 B2 c2 |]\n',
      'C D E F C D E F C D E F G A B c G A B c');
  });

  it('plays a part out of its written place: P:ABA', () => {
    expectBoth(header('ABA') + 'P:A\nC2 D2 E2 F2 ||\nP:B\nG2 A2 B2 c2 |]\n',
      'C D E F G A B c C D E F');
  });

  it('reads brackets and dots as abc2midi does', () => {
    expectBoth(header('(AB)2.A') + 'P:A\nC4 D4 ||\nP:B\nE4 F4 |]\n',
      'C D E F C D E F C D');
  });

  it('goes round the repeats of each part on its own', () => {
    // B's :| has no |: of its own: it goes back to the start of B, not of A.
    expectBoth(header('A2B2') + 'P:A\n|: C2 D2 E2 F2 :|\nP:B\nG2 A2 B2 c2 :|\n',
      'C D E F C D E F C D E F C D E F G A B c G A B c G A B c G A B c');
  });

  it('starts a part again in the key written where it starts', () => {
    // B is in F (B flat); A, played after it, is back in C (B natural).
    expectBoth(header('ABA') + 'P:A\nB2 c2 d2 e2 ||\nP:B\n[K:F] B2 c2 d2 e2 ||\n',
      'B c d e ^A c d e B c d e');
  });

  it('skips a part of the order never written, and does not play one left out of it', () => {
    expectBoth(header('AZA') + 'P:A\nC4 D4 ||\nP:C\nE4 F4 ||\n', 'C D C D');
  });

  it('takes a body P: for the part its first capital letter names, as abc2midi', () => {
    expectBoth(header('A2') + 'P: A first part\nC4 D4 ||\n', 'C D C D');
  });

  it('leaves alone a header P: of a single part, which names it rather than orders', () => {
    expectBoth(header('A') + 'P:A\nC4 D4 |]\n', 'C D');
  });

  it('leaves alone an order no written part follows', () => {
    expectBoth(header('A2') + 'P:take 1\nC4 D4 |]\n', 'C D');
  });
});

describe('abcjs draws the header P: order (patched)', () => {
  const SET = header('A3B2') + 'P:A\nT:First tune\nC2 D2 E2 F2 |]\nP:B\nT:Second tune\nG2 A2 B2 c2 |]\n';

  it('prints each part under the name its T: gives, instead of its letter', () => {
    const { div } = render(SET);
    const parts = Array.from(div.querySelectorAll('text.abcjs-part')).map(e => e.textContent);
    expect(parts).toEqual(['First tune', 'Second tune']);
    // the names are not printed a second time as subtitles
    expect(div.querySelectorAll('text.abcjs-subtitle').length).toBe(0);
  });

  it('prints ×N at the end of a part played several times, and not the order itself', () => {
    const { div } = render(SET);
    const texts = Array.from(div.querySelectorAll('text.abcjs-annotation')).map(e => e.textContent);
    expect(texts).toEqual(['\u00d73', '\u00d72']);
    expect(div.querySelectorAll('text.abcjs-part-order').length).toBe(0);
  });

  it('prints an order that is not each part in turn as abcjs does, letters included', () => {
    const { div } = render(header('ABA') + 'P:A\nT:First\nC4 D4 ||\nP:B\nT:Second\nE4 F4 |]\n');
    expect(Array.from(div.querySelectorAll('text.abcjs-part')).map(e => e.textContent)).toEqual(['A', 'B']);
    expect(div.querySelectorAll('text.abcjs-part-order').length).toBe(1);
  });

  it('prints the letters of a tune with no order', () => {
    const { div } = render(header('') + 'P:A\nC4 D4 ||\nP:B\nE4 F4 |]\n');
    expect(Array.from(div.querySelectorAll('text.abcjs-part')).map(e => e.textContent)).toEqual(['A', 'B']);
  });
});
