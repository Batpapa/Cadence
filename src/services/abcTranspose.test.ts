// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { transposeAbcText } from './abcTranspose';

const REEL = 'X: 1\nT: Test\nR: reel\nM: 4/4\nL: 1/8\nK: Dmaj\n|:dAFA dAFA|BEED E2FE|"G"dB^cd e2 fe:|\nK: Edor\nB2EB ^cBAc|';

describe('transposeAbcText', () => {
  it('leaves the text alone when nothing moves', async () => {
    expect(await transposeAbcText(REEL, 0)).toEqual({ abc: REEL, moved: true });
  });

  it('writes the tune out in the new key: key lines, notes, chords, accidentals', async () => {
    const { abc: up, moved } = await transposeAbcText(REEL, 2);
    expect(moved).toBe(true);
    expect(up).toContain('K: Emaj');
    expect(up).toContain('K: F#dor');
    expect(up).toContain('|:eBGB eBGB|');
    expect(up).toContain('"A"ec^de');
  });

  it('goes down too, across the octave line', async () => {
    const { abc: down, moved } = await transposeAbcText(REEL, -3);
    expect(moved).toBe(true);
    expect(down).toContain('K: Bmaj');
    expect(down).toContain('|GCCB, C2DC|');
  });

  // TheSession's own line ends: 55 836 of its 55 838 settings.
  it('moves a text whose lines end in CRLF', async () => {
    const { abc: up, moved } = await transposeAbcText(REEL.replace(/\n/g, '\r\n'), 2);
    expect(moved).toBe(true);
    expect(up).toBe((await transposeAbcText(REEL, 2)).abc);
  });

  it('moves a key whose mode is written in full, inline too', async () => {
    const long = 'X: 1\nT: Test\nM: 4/4\nL: 1/8\nK: Edorian\n|:B2EB cBAc|[K:D Major]dAFA dAFA:|';
    const { abc: up, moved } = await transposeAbcText(long, 2);
    expect(moved).toBe(true);
    expect(up).toContain('K: F#dor\n');
    expect(up).toContain('[K:E Maj]');
    expect(up).toContain('eBGB eBGB');
  });

  it('is not misled by a drum part, which no key moves', async () => {
    const drums = REEL.replace('K: Dmaj', '%%MIDI program 74\n%%MIDI drum dzdz 35 38\n%%MIDI drumon\nK: Dmaj');
    expect((await transposeAbcText(drums, 2)).moved).toBe(true);
  });

  // A stray digit after a chord, which abcjs chokes on (TheSession setting 16082).
  it('gives a tune that cannot be moved as it is written, and says so', async () => {
    const odd = 'X: 1\nT: Test\nM: 4/4\nL: 1/8\nK: Bmin\n|:dBBA B2dB|1 "Bm7"1~A3B ADFA:|2 "Bm7"2~A3F GFDF||';
    expect(await transposeAbcText(odd, -3)).toEqual({ abc: odd, moved: false });
  });

  // A key line spelled out inside the music (setting 52604): the key moved,
  // the notes under it did not, until the mode was cut to its three letters.
  it('moves the notes under a key spelled out inside the music', async () => {
    const mixed = 'X: 1\nT: Test\nM: 4/4\nL: 1/8\nK: Gmaj\n|:GABc d2ed|\nK:Cdorian\n|:cdeg f2ed|c2ec B2GB:|';
    const { abc, moved } = await transposeAbcText(mixed, 1);
    expect(moved).toBe(true);
    expect(abc).toContain('K:C#dor');
  });

  // A natural after a sharp in the same bar, which abcjs moves wrong (setting
  // 19312).
  it('never gives a tune moved in part', async () => {
    const part = 'X: 1\nT: Test\nM: 6/8\nL: 1/8\nK: D\n|:dBA F^EF|B,^A,B, D2 =A,|B,EE E^DE|FBB AA/B/c|';
    const { abc, moved } = await transposeAbcText(part, 1);
    expect(moved).toBe(false);
    expect(abc).toBe(part);
  });
});
