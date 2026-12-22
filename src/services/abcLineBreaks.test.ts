import { describe, it, expect } from 'vitest';
import abcjs from 'abcjs';
import { sourceMeasures, sourceQuavers, scoreLineBreaks, cappedStaffWidth, shrunkStaffWidth, type MeasuredSection, type SourceMeasures } from './abcLineBreaks';

// Muireann's, setting 1902 on TheSession — the tune of the report (2026-10-23).
const MUIREANNS = `X:1
T:Muireann's
R:jig
M:6/8
L:1/8
K:Bm
|:dBA ~B3|def ede|f2e ede|faf efe|
dBA ~B3|def ede|fba fed|fee edB:|
|:BAB e3|BAB fef|Bba fed|fee edB|
BAB e3|BAB fef|baf aba|fee edB:|
|:BAF E2F|FDE FDA|DAA DBB|Ddd edB|
BAF E2F|FDE FDE|FAB def|1 fed edB:|2 fed e3||
|:fef b2B|fef ~a3|fba fed|fee ede|
fef b2B|fef ~a3|baf aba|1 fee ede:|2 fee edB||`;

// What abcjs 6.7 measured for it in Chromium (`tune.explanation`, 2026-10-24).
const MEASURED: MeasuredSection[] = [{
  left: 75,
  measureWidths: [
    26, 81, 81, 70, 81, 60, 89, 89, 89, 0, 83, 84, 84, 84, 60, 90, 90, 90, 0,
    96, 81, 81, 81, 65, 81, 81, 99, 98, 0, 115, 89, 109, 109, 64, 66, 81, 100, 113,
  ],
}];

const structure = sourceMeasures(abcjs.parseOnly(MUIREANNS)[0]!);

describe('the bar structure of an ABC', () => {
  it('reads its lines as written, one section', () => {
    expect(structure).toHaveLength(1);
    expect(structure[0]!.map(l => l.length)).toEqual([5, 4, 5, 4, 5, 5, 5, 5]);
  });

  it('marks the segments that hold no music: before an opening |:, and between :| and |:', () => {
    const [l1, l2, l3, , , l6] = structure[0]!;
    expect(l1).toEqual([false, true, true, true, true]);
    expect(l2).toEqual([true, true, true, true]);
    expect(l3).toEqual([false, true, true, true, true]);
    // Both endings are bars of their own.
    expect(l6).toEqual([true, true, true, true, true]);
  });

  it('starts a new section at a line of text', () => {
    const s = sourceMeasures(abcjs.parseOnly('X:1\nL:1/8\nK:D\nABcd|efga|\n%%text Second part\nbagf|edcB|\n')[0]!);
    expect(s).toEqual([[[true, true]], [[true, true]]]);
  });
});

describe('where the lines end', () => {
  it('follows the ABC when its lines fit: four bars, each part on a line of its own', () => {
    // Desktop width — abcjs's "4 per line" gave 3 / 4 / 3 / 4 here.
    expect(scoreLineBreaks(structure, MEASURED, 970, 1.3)).toEqual([[4, 8, 13, 17, 22, 27, 32]]);
  });

  it('cuts a line that does not fit into equal shares, never one bar alone if two fit', () => {
    // A 360 px phone. abcjs gave lines of a single bar here.
    expect(scoreLineBreaks(structure, MEASURED, 327, 1.3)).toEqual([[
      2, 4, 6, 8, 11, 13, 15, 17, 20, 22,
      24, 26, 27, // four bars and two endings: 2 + 2 + 1
      30, 32, // two bars that do not quite fit: squeezed, not split further
      34, 36, // the last line ends with the section, no break
    ]]);
  });

  it('never draws a line of a single bar out of a line of four', () => {
    // So narrow that not even two bars fit at the readable spacing.
    const breaks = scoreLineBreaks(structure, MEASURED, 150, 1.3)![0]!;
    expect(breaks.slice(0, 2)).toEqual([2, 4]);
  });

  it('lets a line with no music in it join the next', () => {
    const s = [[[false], [true, true]]];
    const m = [{ left: 0, measureWidths: [10, 50, 50] }];
    expect(scoreLineBreaks(s, m, 1000, 1)).toEqual([[]]);
  });

  it('gives up when the widths do not match the structure', () => {
    expect(scoreLineBreaks(structure, [{ left: 75, measureWidths: [80, 80] }], 970, 1.3)).toBeNull();
    expect(scoreLineBreaks(structure, [], 970, 1.3)).toBeNull();
  });
});

describe('the time each bar holds', () => {
  it('counts quavers, rests included, a triplet at its played length', () => {
    const tune = abcjs.parseOnly('X:1\nM:4/4\nL:1/8\nK:D\nA|fB (3B/B/B/ Bcdef|z2 [FA]2 {g}f4|\n')[0]!;
    expect(sourceQuavers(tune)).toEqual([[1, 8, 8]]);
  });

  it('lines up with the measured segments of Muireann\'s', () => {
    const q = sourceQuavers(abcjs.parseOnly(MUIREANNS)[0]!);
    expect(q[0]).toHaveLength(MEASURED[0]!.measureWidths.length);
    // A segment without music holds no time; a whole jig bar holds six.
    expect(q[0]![0]).toBe(0);
    expect(q[0]![1]).toBe(6);
  });
});

describe('the widest staff worth drawing on', () => {
  const m = [{ left: 50, measureWidths: [100, 100, 100, 100] }];
  const eights = [[8, 8, 8, 8]];

  it('gives each quaver of the widest line at most its width', () => {
    // Two lines of 16 quavers at 20 each, after the clef's 50.
    expect(cappedStaffWidth(m, eights, [[1]], 1900, 20, 1)).toBe(370);
    // Lines of 8 and 24 quavers: the longer one decides.
    expect(cappedStaffWidth(m, eights, [[0]], 1900, 20, 1)).toBe(530);
    // One line, the section's end closing it.
    expect(cappedStaffWidth(m, eights, [[]], 1900, 20, 1)).toBe(690);
  });

  it('never squeezes a line below the spacing it was broken at', () => {
    // 16 quavers at 20 = 320, but its 200 of natural width need 2 × 200.
    expect(cappedStaffWidth(m, eights, [[1]], 1900, 20, 2)).toBe(450);
  });

  it('caps Muireann\'s on a full screen, four bars a line as written', () => {
    const q = sourceQuavers(abcjs.parseOnly(MUIREANNS)[0]!);
    const breaks = scoreLineBreaks(structure, MEASURED, 1900, 1.3)!;
    const capped = cappedStaffWidth(MEASURED, q, breaks, 1900, 26, 1.3);
    expect(capped).toBeGreaterThan(600);
    expect(capped).toBeLessThan(1000);
  });

  it('leaves a box narrower than that as it is', () => {
    const q = sourceQuavers(abcjs.parseOnly(MUIREANNS)[0]!);
    const breaks = scoreLineBreaks(structure, MEASURED, 500, 1.3)!;
    expect(cappedStaffWidth(MEASURED, q, breaks, 500, 26, 1.3)).toBe(500);
  });
});

describe('the staff a score shrinks onto', () => {
  // What a score is laid out on when it shrinks rather than cut (engraveScore's
  // minScale), in a box of 300.
  const asWritten = [[4, 8, 13, 17, 22, 27, 32]];
  const whole = shrunkStaffWidth(structure, MEASURED, 1.3, 300, 0.01);

  it('keeps all Muireann\'s lines as written when it may shrink enough', () => {
    expect(whole).toBeGreaterThan(300);
    expect(scoreLineBreaks(structure, MEASURED, whole, 1.3)).toEqual(asWritten);
  });

  it('cuts one of them on a staff a pixel narrower', () => {
    expect(scoreLineBreaks(structure, MEASURED, whole - 2, 1.3)).not.toEqual(asWritten);
  });

  it('stops at the smallest size allowed', () => {
    expect(shrunkStaffWidth(structure, MEASURED, 1.3, 300, 300 / whole + 0.01)).toBeLessThan(whole);
  });

  // Two ABC lines of bars 100 wide after a clef of 50, at a spacing of 1: one
  // of three bars, whole from a staff of 350, one of six, whole from 650.
  const uneven: SourceMeasures = [[[true, true, true], [true, true, true, true, true, true]]];
  const widths: MeasuredSection[] = [{ left: 50, measureWidths: Array(9).fill(100) as number[] }];

  it('keeps whole the lines it can when another is too long for it', () => {
    // The Wissahickon Drive at 50 % (2026-12-22) was drawn at full size, all
    // its lines cut, for its lines of five bars.
    expect(shrunkStaffWidth(uneven, widths, 1, 300, 0.5)).toBe(350);
    expect(scoreLineBreaks(uneven, widths, 350, 1)).toEqual([[2, 5]]);
  });

  it('takes every line whole once it may shrink enough for the longest', () => {
    expect(shrunkStaffWidth(uneven, widths, 1, 300, 0.4)).toBe(650);
    expect(scoreLineBreaks(uneven, widths, 650, 1)).toEqual([[2]]);
  });

  it('counts the drawing\'s margins, which shrink with the rest', () => {
    // At 0.47 the staff of 650 alone needs 305,5 of a box of 300; drawn with
    // margins of 50, 700 × 0.47 = 329 of 350.
    expect(shrunkStaffWidth(uneven, widths, 1, 300, 0.47)).toBe(350);
    expect(shrunkStaffWidth(uneven, widths, 1, 300, 0.47, 50)).toBe(650);
  });

  it('leaves the box alone when no line gains', () => {
    expect(shrunkStaffWidth(uneven, widths, 1, 300, 0.9)).toBe(300);
    expect(shrunkStaffWidth(structure, [], 1.3, 300, 0.5)).toBe(300);
  });
});
