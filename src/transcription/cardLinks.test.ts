import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Card, FileAttachment } from '../types';
import type { TranscriptionRecord } from './model';
import { decodeAbc, encodeAbc, splitAbcTunes } from '../services/abcService';
import {
  abcSum, markOf, versionText, stateOf, withBlock, withVersion, placementsOf, readPlacement,
  replaceVersion, addVersion, removePlacement, transcriptionOfVersion,
} from './cardLinks';
import { updateCardFile } from '../services/cardFiles';

// A transcription and the cards' versions it went to (2026-11-28): the mark
// a version carries, how it is told whether the card has touched it, and the
// two ways a correction goes there — in its place while untouched, beside it
// in any case — the card's own edits never written over.

const store = vi.hoisted(() => ({ state: { cards: {}, modules: {} } as { cards: Record<string, Card>; modules: Record<string, unknown> } }));
vi.mock('../store', () => ({
  appState: { get value() { return store.state; } },
  mutate: (fn: (s: typeof store.state) => void) => { fn(store.state); return Promise.resolve(); },
  navigate: vi.fn(),
}));
vi.mock('../services/attachmentStore', () => ({
  hydratedEntry: (f: FileAttachment) => Promise.resolve(f),
  isExternal: (f: FileAttachment) => !!f.external,
  replaceExternalBytes: vi.fn(),
  uploadAttachmentSoon: vi.fn(),
  condemnAttachmentFile: vi.fn(() => Promise.resolve()),
  mutateWithRule: vi.fn(),
}));
vi.mock('../services/extensions', () => ({ transcriptionOffered: () => true }));

const record = (abc?: string): TranscriptionRecord => ({
  id: 't1', name: 'Slip', createdAt: 0, source: 'mic', duration: 12, mimeType: 'audio/webm', from: 0, to: 12,
  settings: {}, draft: 'X: 1\nT: Slip\nM: 9/8\nK: G\nGAB c2d|', ...(abc ? { abc } : {}),
});

/** A card with one ABC file: `text`, its versions marked by `marks`. */
function cardWith(text: string, marks: FileAttachment['transcribed'] = []): Card {
  const file: FileAttachment = { type: 'file', name: 'Slip.abc', mimeType: 'text/vnd.abc', data: encodeAbc(text), ...(marks.length ? { transcribed: marks } : {}) };
  return { id: 'c1', guid: 'g1', name: 'The Slip', defaultImportance: 1, tags: [], content: { notes: '', attachments: [file] } } as Card;
}
const fileText = () => decodeAbc(store.state.cards['c1']!.content.attachments[0] as FileAttachment);
const marks = () => (store.state.cards['c1']!.content.attachments[0] as FileAttachment).transcribed;

beforeEach(() => {
  store.state = { cards: {}, modules: { transcription: { transcriptions: { t1: record() } } } };
});

describe('the fingerprint of a version', () => {
  it('reads the text, not its place in the file nor its line ends', () => {
    expect(abcSum('X: 1\nT: a\nK: G\nGAB|')).toBe(abcSum('X: 7\r\nT: a  \nK: G\nGAB|\n\n'));
    expect(abcSum('X: 1\nT: a\nK: G\nGAB|')).not.toBe(abcSum('X: 1\nT: a\nK: G\nGAc|'));
  });

  it('marks a version written from the transcription with its X: number', () => {
    const text = versionText(record(), 'The Slip');
    expect(text).toContain('T: The Slip');
    expect(markOf(record(), text)).toEqual({ transcriptionId: 't1', x: 1, sum: abcSum(text) });
  });
});

describe('where a card\'s version stands', () => {
  const added = versionText(record(), 'The Slip');
  const mark = markOf(record(), added);

  it('is up to date while the transcription has not changed', () => {
    expect(stateOf(record(), added, mark)).toBe('current');
  });

  it('may be replaced once the transcription is corrected, while the card left it as it was', () => {
    expect(stateOf(record('X: 1\nT: Slip\nM: 9/8\nK: G\nGAB c3|'), added, mark)).toBe('untouched');
  });

  it('is the card\'s own once edited there', () => {
    const edited = added.replace('GAB', 'GBd');
    expect(stateOf(record('X: 1\nT: Slip\nM: 9/8\nK: G\nGAB c3|'), edited, mark)).toBe('edited');
  });

  it('is up to date again when the card was edited into the transcription as it is', () => {
    const now = record('X: 1\nT: Slip\nM: 9/8\nK: G\nGAB c3|');
    expect(stateOf(now, versionText(now, 'The Slip'), mark)).toBe('current');
  });
});

describe('a file\'s versions rewritten', () => {
  const file = 'X: 1\nT: A\nK: D\nDEF|\n\nX: 4\nT: A\nK: D\nFED|\n';

  it('replaces one under its own X: line, the others as they were', () => {
    const blocks = splitAbcTunes(file);
    const out = withBlock(blocks, 1, 'X: 1\nT: A\nK: D\nAAA|');
    expect(out).toBe('X: 1\nT: A\nK: D\nDEF|\n\nX: 4\nT: A\nK: D\nAAA|\n');
  });

  it('adds one after the others, numbered past the highest, a blank line between', () => {
    const out = withVersion(splitAbcTunes('X: 1\nT: A\nK: D\nDEF|'), 'X: 1\nT: A\nK: D\nAAA|');
    expect(out).toEqual({ text: 'X: 1\nT: A\nK: D\nDEF|\n\nX: 2\nT: A\nK: D\nAAA|', x: 2, index: 1 });
    expect(withVersion(splitAbcTunes(file), 'X: 1\nK: D\nA|').x).toBe(5);
  });
});

describe('a correction taken to the card', () => {
  const corrected = 'X: 1\nT: Slip\nM: 9/8\nK: G\nGAB c3|';

  function placed(): void {
    const text = versionText(record(), 'The Slip');
    store.state.cards = { c1: cardWith(text, [markOf(record(), text)]) };
  }

  it('lists where the transcription went', () => {
    placed();
    expect(placementsOf(store.state, 't1')).toMatchObject([{ cardId: 'c1', cardName: 'The Slip', index: 0, fileName: 'Slip.abc' }]);
    expect(placementsOf(store.state, 'other')).toEqual([]);
  });

  it('replaces the untouched version, its mark renewed', async () => {
    placed();
    const now = record(corrected);
    const [p] = placementsOf(store.state, 't1');
    expect((await readPlacement(now, p!)).state).toBe('untouched');
    expect(await replaceVersion(now, p!)).toBe(true);
    expect(fileText()).toContain('GAB c3|');
    expect(fileText()).toContain('T: The Slip');
    expect((await readPlacement(now, placementsOf(store.state, 't1')[0]!)).state).toBe('current');
  });

  it('never replaces a version edited on the card', async () => {
    placed();
    const before = fileText().replace('GAB', 'GBd');
    await updateCardFile('c1', 0, encodeAbc(before));
    const [p] = placementsOf(store.state, 't1');
    expect(await replaceVersion(record(corrected), p!)).toBe(false);
    expect(fileText()).toBe(before);
  });

  it('adds the correction beside an edited version, both marked', async () => {
    placed();
    await updateCardFile('c1', 0, encodeAbc(fileText().replace('GAB', 'GBd')));
    const [p] = placementsOf(store.state, 't1');
    expect(await addVersion(record(corrected), p!)).toBe(1);
    const blocks = splitAbcTunes(fileText());
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('GBd');
    expect(blocks[1]).toMatch(/^X: 2\nT: The Slip/);
    expect(marks()?.map(m => m.x)).toEqual([1, 2]);
  });

  it('drops a mark with its version, deleted on the card', async () => {
    placed();
    const [p] = placementsOf(store.state, 't1');
    await addVersion(record(corrected), p!);
    // The viewer deletes version 2: the file written without it.
    await updateCardFile('c1', 0, encodeAbc(splitAbcTunes(fileText())[0]!.trimEnd()));
    expect(marks()?.map(m => m.x)).toEqual([1]);
  });

  it('takes a version off the card, its mark and the star moving as the viewer\'s bin does', async () => {
    placed();
    const [p] = placementsOf(store.state, 't1');
    await addVersion(record(corrected), p!);
    (store.state.cards['c1']!.content.attachments[0] as FileAttachment).preferredIndex = 1;
    expect(await removePlacement(placementsOf(store.state, 't1')[0]!)).toBe('version');
    expect(splitAbcTunes(fileText())).toHaveLength(1);
    expect(fileText()).toContain('GAB c3|');
    expect(marks()?.map(m => m.x)).toEqual([2]);
    expect((store.state.cards['c1']!.content.attachments[0] as FileAttachment).preferredIndex).toBe(0);
  });

  it('takes the whole file off the card when it was its only version', async () => {
    placed();
    expect(await removePlacement(placementsOf(store.state, 't1')[0]!)).toBe('file');
    expect(store.state.cards['c1']!.content.attachments).toEqual([]);
    expect(placementsOf(store.state, 't1')).toEqual([]);
  });

  it('leads a card\'s version back to its transcription — while there is one', () => {
    placed();
    const att = store.state.cards['c1']!.content.attachments[0] as FileAttachment;
    expect(transcriptionOfVersion(att, 'X: 1\nT: The Slip')).toBeTypeOf('function');
    expect(transcriptionOfVersion(att, 'X: 2\nT: Another')).toBeNull();
    store.state.modules = { transcription: { transcriptions: {} } };
    expect(transcriptionOfVersion(att, 'X: 1\nT: The Slip')).toBeNull();
  });
});
