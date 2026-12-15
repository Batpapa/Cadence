import { describe, it, expect } from 'vitest';
import type { AppState, Attachment, FileAttachment } from '../types';
import { isCollapsed, isNote, isMarkdownNote, noteFile, noteText, takeAllTextNotes } from './notes';
import { migrateState } from './migration';
import { normaliseState } from './stateNormalise';

// ── Notes are text attachments (2026-12-15) ──────────────────────────────────
// What is pinned down: the single text of before becomes « Notes.md », first
// and unfolded, with the same id on every device; what an older bundle writes
// in the old field afterwards becomes one more note — nothing is ever lost;
// a text file attached before stays folded.

const file = (name: string, mimeType: string, extra: Partial<FileAttachment> = {}): Attachment =>
  ({ type: 'file', name, mimeType, data: '', ...extra }) as Attachment;

describe('what a note is', () => {
  it('is a markdown or plain text file, never a score nor a built file', () => {
    expect(isNote(file('a.md', 'text/markdown'))).toBe(true);
    expect(isNote(file('a.txt', 'text/plain'))).toBe(true);
    expect(isNote(file('lyrics', 'text/plain'))).toBe(true);
    expect(isNote(file('tune.abc', 'text/plain'))).toBe(false);
    expect(isNote(file('tune', 'text/vnd.abc'))).toBe(false);
    expect(isNote(file('set.abc', 'text/vnd.abc', { generatedBy: 'tuneset' }))).toBe(false);
    expect(isNote(file('song.mp3', 'audio/mpeg'))).toBe(false);
    expect(isNote({ type: 'embed', id: 'e', url: 'https://x' } as Attachment)).toBe(false);
  });

  it('reads a fold that was never written as folded', () => {
    expect(isCollapsed(file('a.md', 'text/markdown') as FileAttachment)).toBe(true);
    expect(isCollapsed(file('a.md', 'text/markdown', { collapsed: false }) as FileAttachment)).toBe(false);
  });

  it('keeps its text through a round trip, accents and long texts included', () => {
    const long = 'é'.repeat(200_000);
    const note = noteFile(long, 'Note', false);
    expect(note).toMatchObject({ name: 'Note.md', mimeType: 'text/markdown', collapsed: false });
    expect(noteText(note)).toBe(long);
    expect(isMarkdownNote(note)).toBe(true);
    expect(noteText(noteFile('', 'Note', false))).toBe('');
  });
});

describe('the V12 → V13 step', () => {
  const v12 = (): AppState => ({
    schemaVersion: 12,
    cards: { c1: { id: 'c1', name: 'Cooley\'s', defaultImportance: 1, tags: [], content: {
      notes: 'Roll on the B',
      attachments: [file('tune.abc', 'text/vnd.abc'), file('old.md', 'text/markdown')],
    } } },
    decks: { d1: { id: 'd1', name: 'Reels', entries: [], notes: 'Start with Cooley\'s' }, d2: { id: 'd2', name: 'Jigs', entries: [] } },
    folders: { f1: { id: 'f1', name: 'Session', folderIds: [], deckIds: [], notes: 'Thursdays' } },
  }) as unknown as AppState;

  it('makes each single text « Notes.md », first and unfolded, and leaves a card\'s text empty', () => {
    const s = v12();
    migrateState(s);
    expect(s.schemaVersion).toBe(13);
    const atts = s.cards['c1']!.content.attachments;
    expect(atts.map(a => (a as FileAttachment).name)).toEqual(['Notes.md', 'tune.abc', 'old.md']);
    expect(noteText(atts[0] as FileAttachment)).toBe('Roll on the B');
    expect((atts[0] as FileAttachment).collapsed).toBe(false);
    expect(s.cards['c1']!.content.notes).toBe('');
    // A text file attached before stays as it looked: folded.
    expect(isCollapsed(atts[2] as FileAttachment)).toBe(true);
    expect(noteText(s.decks['d1']!.attachments![0] as FileAttachment)).toBe('Start with Cooley\'s');
    expect('notes' in s.decks['d1']!).toBe(false);
    expect('attachments' in s.decks['d2']!).toBe(false);
    expect(noteText(s.folders['f1']!.attachments![0] as FileAttachment)).toBe('Thursdays');
  });

  it('gives two devices migrating their own copy the same state', () => {
    const a = v12();
    const b = v12();
    migrateState(a);
    migrateState(b);
    expect(a).toEqual(b);
    expect(a.cards['c1']!.content.attachments[0]!.itemId).toBe('c1:a0');
  });

  it('changes nothing on a second pass', () => {
    const s = v12() as unknown as Record<string, unknown>;
    takeAllTextNotes(s);
    const once = structuredClone(s);
    takeAllTextNotes(s);
    expect(s).toEqual(once);
  });
});

describe('what an older bundle writes afterwards', () => {
  it('becomes one more note, first in the list — nothing is lost', () => {
    const s = { schemaVersion: 12, cards: { c1: { id: 'c1', name: 'C', defaultImportance: 1, tags: [], content: { notes: 'first', attachments: [] } } } } as unknown as AppState;
    migrateState(s);
    // An old phone writes in the field it knows.
    s.cards['c1']!.content.notes = 'typed on the old phone';
    normaliseState(s);
    const atts = s.cards['c1']!.content.attachments as FileAttachment[];
    expect(atts.map(noteText)).toEqual(['typed on the old phone', 'first']);
    expect(new Set(atts.map(a => a.itemId)).size).toBe(2);
    expect(s.cards['c1']!.content.notes).toBe('');
  });

  it('keeps a card the old bundle created readable by it, its text empty', () => {
    const s = { schemaVersion: 13, cards: { c2: { id: 'c2', name: 'New', defaultImportance: 1, tags: [], content: { attachments: [] } } } } as unknown as AppState;
    normaliseState(s);
    expect(s.cards['c2']!.content.notes).toBe('');
  });
});
