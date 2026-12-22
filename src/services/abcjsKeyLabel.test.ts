// @vitest-environment jsdom
// jsdom: the names are drawn, and read back from the svg.
import { describe, it, expect, beforeAll } from 'vitest';
import abcjs from 'abcjs';

/** Guards the key-name part of patches/abcjs+6.7.3.patch
 *  (abstract-engraver.js addKeyLabel, draw/relative.js): the key named small
 *  under the stave after the clef, mode included, since the signature alone
 *  does not tell D major from E dorian (2026-12-22). Once at the start and
 *  wherever the key changes, not on every line. If an upgrade of abcjs drops
 *  the patch, this fails. */

const HEADER = 'X: 1\nT: t\nM: 4/4\nL: 1/8\n';

const SET = `${HEADER}K: Ador
|:ABcd efga:|
|:ABcd efga:|
[P:B] [M:6/8] [K:D]
|:ABc def:|
|:ABc def:|
[P:C] [K:G]
|:ABc def:|
|:ABc def:|`;

beforeAll(() => {
  // jsdom draws no text: abcjs measures it with getBBox.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window.SVGElement.prototype as any).getBBox = function (this: SVGElement) {
    return { x: 0, y: 0, width: (this.textContent ?? '').length * 7, height: 12 };
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function names(abc: string, options: any = {}): string[] {
  const div = document.createElement('div');
  abcjs.renderAbc(div, abc, { add_classes: true, ...options });
  return Array.from(div.querySelectorAll('.abcjs-key-label')).map(e => e.textContent ?? '');
}

describe('abcjs key names under the stave (patched)', () => {
  it('names the key with its mode, in four letters', () => {
    expect(names(`${HEADER}K: Ador\nABcd efga|`)).toEqual(['Ador']);
    expect(names(`${HEADER}K: D\nABcd efga|`)).toEqual(['Dmaj']);
    expect(names(`${HEADER}K: Emin\nABcd efga|`)).toEqual(['Emin']);
    expect(names(`${HEADER}K: Am\nABcd efga|`)).toEqual(['Amin']);
    expect(names(`${HEADER}K: Gmixolydian\nABcd efga|`)).toEqual(['Gmix']);
    expect(names(`${HEADER}K: F#m\nABcd efga|`)).toEqual(['F\u266Fmin']);
    expect(names(`${HEADER}K: Bb\nABcd efga|`)).toEqual(['B\u266Dmaj']);
  });

  it('names a set at its start and at each change, not on every line', () => {
    expect(names(SET)).toEqual(['Ador', 'Dmaj', 'Gmaj']);
    // Cut as the app cuts (lineBreaks), with the changes inside a line and at its start.
    expect(names(SET, { lineBreaks: [[2, 5, 9]] })).toEqual(['Ador', 'Dmaj', 'Gmaj']);
    expect(names(SET, { lineBreaks: [[1, 3, 5, 7, 9]] })).toEqual(['Ador', 'Dmaj', 'Gmaj']);
  });

  // D major to B minor: the same signature. Cut into lines (lineBreaks), the
  // change was dropped, compared by its signature alone (the patch of
  // 2026-12-17, deline-tune.js): no "Bmin" under a set the app built
  // (2026-12-22). Kept now, marked, for the name: no signature drawn, and the
  // synth passes it by, the key already playing.
  const SAME_SIGNATURE = `${HEADER}K: D
P:A
|:FAAB AFED|FAAB ABde|fBBA Bcde|fBBA BcdA:|
P:B
[K:Bm]
|:f2Bc dfed|cAce aece|f2Bc dfed|cdec dB^AB:|
P:C
[K:A]
|:A2ce a2ba|f2af fece|effe cBAF|EFAB cBAF:|`;

  it('names a new key with the same signature, cut into lines or not', () => {
    expect(names(SAME_SIGNATURE)).toEqual(['Dmaj', 'Bmin', 'Amaj']);
    expect(names(SAME_SIGNATURE, { lineBreaks: [[1, 4, 7]] })).toEqual(['Dmaj', 'Bmin', 'Amaj']);
    expect(names(SAME_SIGNATURE, { lineBreaks: [[2, 6]] })).toEqual(['Dmaj', 'Bmin', 'Amaj']);
  });

  // The next tune of a set in the same key: its K: is named all the same
  // (the user, 2026-12-22). The lines that only go on in it are not.
  const RESTATED = `${HEADER}K: D
P:A
|:FAAB AFED|FAAB ABde:|
|:fBBA Bcde|fBBA BcdA:|
P:B
[K:D]
|:A2FA dAFA|A2FA BEE2:|
|:d2fd adfd|edcB AFED:|`;

  it('names a K: written again in the same key, once', () => {
    expect(names(RESTATED)).toEqual(['Dmaj', 'Dmaj']);
    expect(names(RESTATED, { lineBreaks: [[1, 3, 5, 7]] })).toEqual(['Dmaj', 'Dmaj']);
    expect(names(RESTATED, { lineBreaks: [[2, 5]] })).toEqual(['Dmaj', 'Dmaj']);
    expect(names(RESTATED, { lineBreaks: [[3]] })).toEqual(['Dmaj', 'Dmaj']);
  });

  it('names each tune of a set as the app writes it, a T: to each', () => {
    const set = RESTATED.replace('P:A\n', 'P:A\nT:One\n').replace('P:B\n', 'P:B\nT:Two\n')
      .replace(/$/, '\nP:C\nT:Three\n[K:Bm]\n|:f2Bc dfed|cAce aece:|');
    expect(names(set)).toEqual(['Dmaj', 'Dmaj', 'Bmin']);
    // A section to each tune, cut after its own bar lines (a T: is a line of text).
    expect(names(set, { lineBreaks: [[2], [2], []] })).toEqual(['Dmaj', 'Dmaj', 'Bmin']);
    expect(names(set, { lineBreaks: [[1, 4], [3], [1]] })).toEqual(['Dmaj', 'Dmaj', 'Bmin']);
  });

  it('plays a key kept for its name as it played before', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pitches = (options: any) => (abcjs.parseOnly(SAME_SIGNATURE, options)[0] as any)
      .setUpAudio({ chordsOff: true }).tracks[0].filter((e: { cmd: string }) => e.cmd === 'note')
      .map((n: { pitch: number }) => n.pitch).join(' ');
    const whole = pitches({});
    expect(pitches({ lineBreaks: [[1, 4, 7]] })).toBe(whole);
    expect(pitches({ lineBreaks: [[2, 6]] })).toBe(whole);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const restated = (options: any) => (abcjs.parseOnly(RESTATED, options)[0] as any)
      .setUpAudio({ chordsOff: true }).tracks[0].filter((e: { cmd: string }) => e.cmd === 'note')
      .map((n: { pitch: number }) => n.pitch).join(' ');
    expect(restated({ lineBreaks: [[2, 5]] })).toBe(restated({}));
  });

  it('names a change of mode inside a line', () => {
    expect(names(`${HEADER}K: G\nGABc dBAG|[K:Edor] EFGA BAGE|`)).toEqual(['Gmaj', 'Edor']);
  });

  it('follows visualTranspose', () => {
    expect(names(`${HEADER}K: Ador\nABcd efga|`, { visualTranspose: 2 })).toEqual(['Bdor']);
    expect(names(`${HEADER}K: D\nABcd efga|`, { visualTranspose: 1 })).toEqual(['E\u266Dmaj']);
  });

  it('names nothing without a tonic', () => {
    expect(names(`${HEADER}K: none\nABcd efga|`)).toEqual([]);
  });
});
