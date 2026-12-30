// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { carryPosition, transposePassage } from './abcTransposeSelection';

const HEAD = 'T:t\nM:4/4\nL:1/8\nK:D\n';

/** `passage` of `music` (in D) moved: the music, and what is then selected. */
async function move(music: string, passage: string, semitones: number) {
  const text = HEAD + music;
  const at = text.indexOf(passage);
  const out = await transposePassage(text, 'X: 1', at, at + passage.length, semitones);
  return { ...out, music: out.text.slice(HEAD.length), passage: out.text.slice(out.from, out.to) };
}

describe('transposePassage', () => {
  it('writes the accidentals the passage needs, and adds no key', async () => {
    expect(await move('dfaf|dcBA|', 'dfaf', 1)).toMatchObject({ moved: true, music: '_eg_bg|dcBA|', passage: '_eg_bg' });
    expect(await move('dfaf|dcBA|', 'dfaf', 2)).toMatchObject({ moved: true, music: 'e^gbg|dcBA|' });
    expect(await move('defg|', 'defg', -12)).toMatchObject({ moved: true, music: 'DEFG|' });
    expect(await move('A,B,Cd|', 'A,B,Cd', -5)).toMatchObject({ moved: true, music: 'E,F,^G,A|' });
  });

  it('keeps the pitch of the notes after it in the bar', async () => {
    // The G made sharp, the next one needs its natural.
    expect((await move('CDEF GABc|', 'EF', 2)).music).toBe('CDF^G =GABc|');
    // The A held up by a sharp that has gone needs its own; the c too, a
    // natural now before it.
    expect((await move('^A2 AB A^AcA|', 'A2 AB', 1)).music).toBe('B2 B=c ^A^A^cA|');
  });

  it('moves a key written in the passage, the notes left under it sounding as they did', async () => {
    expect((await move('de[K:G]fg|cdef|', '[K:G]fg', 2)).music).toBe('de[K:A]ga|=cdef|');
    expect((await move('defg|\nK:Edor\nefga|', 'K:Edor\nefga', 2)).music).toBe('defg|\nK:F#dor\nfgab|');
    // Not a key next to it.
    expect((await move('de[K:G]fg|', 'fg', 2)).music).toBe('de[K:G]^ga|');
  });

  it('moves the whole tune for no selection', async () => {
    const out = await transposePassage(`${HEAD}"D"dfaf|`, 'X: 1', 5, 5, 2);
    expect(out).toMatchObject({ moved: true, text: HEAD.replace('K:D', 'K:E') + '"E"egbg|', from: 5, to: 5 });
  });

  it('moves chord names, not the words over the stave', async () => {
    expect((await move('"D"d2 "G/B"g2 "Bm7"f2 "Fine"d2|', '"D"d2 "G/B"g2 "Bm7"f2 "Fine"d2', 2)).music)
      .toBe('"E"e2 "A/C#"a2 "C#m7"^g2 "Fine"e2|');
  });

  it('takes grace notes, chords and a note cut by the selection whole', async () => {
    expect((await move('{fg}a2 [Ad]2|', '{fg}a2 [Ad]2', 5)).music).toBe('{b=c\'}d\'2 [dg]2|');
    expect(await move('de^f2 g|', 'f', 2)).toMatchObject({ music: 'de^g2 =g|' });
  });

  it('takes both halves of a tied note', async () => {
    expect((await move('dc^c-|c2 c2|', '^c-', 2)).passage).toBe('^d-|^d2');
    // The next one of the bar is given its own sharp: abcjs plays it without.
    expect((await move('defg-|g2 fg|', 'defg-|g2 fg', 1)).moved).toBe(true);
  });

  it('leaves the letters of a decoration, written either way', async () => {
    expect((await move('+fermata+d2 !fermata!f2 Te2|', '+fermata+d2 !fermata!f2 Te2', 2)).music)
      .toBe('+fermata+e2 !fermata!^g2 Tf2|');
  });

  it('moves the chord names written less simply', async () => {
    expect((await move('"G6/9"g2 "D/f#"d2 "(Am)"a2 "A7/G "d2|', '"G6/9"g2 "D/f#"d2 "(Am)"a2 "A7/G "d2', 2)).music)
      .toBe('"A6/9"a2 "E/g#"e2 "(Bm)"b2 "B7/A "e2|');
  });

  it('takes the other spellings of major and minor', async () => {
    expect((await move('"Emi"e2 "CMaj7"c2|', '"Emi"e2 "CMaj7"c2', 2)).music).toMatch(/^"F#mi"f2 "DMaj7"/);
  });

  it('writes once a chord name on the bar line of two voices laid over one another', async () => {
    expect((await move('ABcd & D4 "G"|efga|', 'ABcd & D4 "G"|efga', 12)).music).toBe('abc\'d\' & d4 "G"|e\'f\'g\'a\'|');
    expect((await transposePassage(`${HEAD}ABcd & D4 "Em"|efga|`, 'X: 1', 0, 0, 2)).text).toContain('Bcde & E4 "F#m"|fgab|');
  });

  it('moves under the pipes\' key, and by quarter tones', async () => {
    const pipes = await transposePassage('T:t\nL:1/8\nK:HP\ncfga|', 'X: 1', 0, 0, 2);
    expect(pipes).toMatchObject({ moved: true, text: 'T:t\nL:1/8\nK:HP\n^d^gab|' });
    expect(await move('^/c d|', '^/c d', 1)).toMatchObject({ moved: true, music: '_/d _e|' });
  });

  it('tells where each position went, and came from', async () => {
    const text = `${HEAD}"D"dfaf|`;
    const { text: up, edits, from } = await transposePassage(text, 'X: 1', text.indexOf('af'), text.indexOf('af'), 1);
    expect(up.slice(HEAD.length + 1)).toBe('"Eb"egbg|');
    expect(up.slice(from)).toBe('bg|');
    for (const at of [0, text.indexOf('dfaf'), text.indexOf('af|'), text.length]) {
      expect(carryPosition(carryPosition(at, edits), edits, true)).toBe(at);
    }
  });

  it('says when there is nothing to move', async () => {
    expect(await move('defg|', 'T:t', 2)).toMatchObject({ moved: false, empty: true, music: 'defg|' });
  });
});
