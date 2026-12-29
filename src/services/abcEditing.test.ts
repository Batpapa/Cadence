import { describe, it, expect } from 'vitest';
import { EditedAbc } from './abcEditing';

const HEADER = '%abc-2.1\n%%titlefont Times 12\n';
const A = 'X:1\nT:A\nS:https://thesession.org/tunes/1\nM:4/4\nL:1/8\nK:D\nABc|\n';
const B = 'X:4\nT:B\nK:G\nGAB|\n';
const FILE = `${HEADER}\n${A}\n${B}`;
const saved = async () => 'saved' as const;

describe('a score being written', () => {
  it('is what the file holds, but for the version typed in', () => {
    const abc = new EditedAbc(FILE);
    expect([abc.count, abc.offset, abc.pending, abc.pendingText()]).toEqual([2, 1, false, null]);
    abc.type(1, abc.body(1).replace('GAB', 'BAG'));
    expect([abc.pending, abc.edit(0)]).toEqual([true, null]);
    expect(abc.shown(1)).toBe(B.replace('GAB', 'BAG'));
    expect(abc.stored(1)).toBe(B);
    expect(abc.pendingText()).toBe(FILE.replace('GAB', 'BAG'));
    abc.type(1, abc.body(1));
    expect(abc.pending).toBe(false);
  });

  it('never makes two versions of one: an X: line pasted goes', async () => {
    const abc = new EditedAbc(FILE);
    abc.type(0, 'X: 1\nT:Pasted\nK:D\ndef|\n');
    expect(await abc.save(saved)).toBe('saved');
    expect(abc.stored(0)).toBe('X:1\nT:Pasted\nK:D\ndef|\n');
    expect([abc.count, abc.pending]).toEqual([2, false]);
  });

  it('moves nothing when the save was refused or failed', async () => {
    for (const outcome of ['refused', 'failed'] as const) {
      const abc = new EditedAbc(FILE);
      abc.type(0, 'K:D\ndef|\n');
      expect(await abc.save(async () => outcome)).toBe(outcome);
      expect(await abc.remove(async () => outcome, 1)).toBe(outcome);
      expect([abc.count, abc.text, abc.edit(0)]).toEqual([2, FILE, 'K:D\ndef|\n']);
    }
  });

  it('adds a version on the header on screen, without what names its source', async () => {
    const abc = new EditedAbc(FILE);
    abc.type(0, abc.body(0).replace('K:D', 'K:Em'));
    await abc.add(saved, 0);
    expect(abc.stored(0)).toContain('K:Em');
    expect(abc.stored(2)).toBe('X: 5\nT: A\nM: 4/4\nL: 1/8\nK: Em\n');
    expect(abc.pending).toBe(false);
  });

  it('deletes a version with its edit, the ones left as they were', async () => {
    const abc = new EditedAbc(FILE);
    abc.type(0, 'K:D\ndef|\n');
    await abc.remove(saved, 0);
    expect(abc.text).toBe(`${HEADER}\n${B}`);
    expect([abc.count, abc.pending]).toEqual([1, false]);
  });
});
