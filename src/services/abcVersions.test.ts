import { describe, it, expect } from 'vitest';
import abcjs from 'abcjs';
import { readAbcFile } from './abcVersions';
import { bodyIndex, notesOf, playableSource, sourceIndex } from './abcTextPlayback';

const HEADER = '%abc-2.1\n%%titlefont Times 12\n';
const A = 'X:1\nT:A\nK:D\nABc|\n';
const B = 'X:2\nT:B\nK:G\nGAB|\n';

describe('a card\'s ABC file as versions', () => {
  it('leaves the file\'s own header out of them, and writes it back', () => {
    const file = readAbcFile(`${HEADER}\n${A}\n${B}`);
    expect(file.tunes).toEqual([A, B]);
    expect(file.offset).toBe(1);
    expect(file.write(file.tunes)).toBe(`${HEADER}\n${A}\n${B}`);
    expect(file.write([A.replace('ABc', 'cBA'), B])).toBe(`${HEADER}\n${A.replace('ABc', 'cBA')}\n${B}`);
  });

  it('is every block of a file without one, a hand-made tune with no X: included', () => {
    expect(readAbcFile(`${A}\n${B}`)).toMatchObject({ tunes: [A, B], offset: 0 });
    expect(readAbcFile(`T:t\nK:D\nABc|\n${B}`)).toMatchObject({ tunes: ['T:t\nK:D\nABc|', B], offset: 0 });
    expect(readAbcFile('ABc|')).toMatchObject({ tunes: ['ABc|'], offset: 0 });
  });

  it('reads Windows line ends as the text box does, and writes back what was not edited', () => {
    const windows = `${A}\n${B}`.replace(/\n/g, '\r\n');
    const file = readAbcFile(windows);
    expect(file.tunes.join('')).not.toContain('\r');
    expect(file.write(file.tunes)).toBe(windows);
    expect(file.write([file.tunes[0]!, 'X:2\nK:G\nBAG|\n'])).toBe(`${A.replace(/\n/g, '\r\n')}\r\nX:2\nK:G\nBAG|\n`);
  });

  it('puts the note under the caret and the one abcjs reads at the same place', () => {
    const [tune] = readAbcFile('X: 1\r\nT:A\r\nS:x\r\nZ:y\r\nM:4/4\r\nL:1/8\r\nK:D\r\nABcd efga|\r\ndcBA GFED|\r\n').tunes;
    const box = tune!.slice(tune!.indexOf('\n') + 1);
    const ps = playableSource('X: 1', box);
    const notes = notesOf(abcjs.parseOnly(ps.source)[0]);
    expect(notes.map(n => box[bodyIndex(ps, n.start)!]).join('')).toBe('ABcdefgadcBAGFED');
    const caret = sourceIndex(ps, box.indexOf('GFED'));
    expect(notes.findIndex(n => caret >= n.start && caret < n.end)).toBe(12);
  });
});
