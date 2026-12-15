import { describe, it, expect } from 'vitest';
import type { AppState, Attachment } from '../types';
import { settleAttachmentIds, settleAllAttachmentIds } from './attachmentIds';
import { migrateState } from './migration';

// ── Every attachment's own id (2026-12-15) ───────────────────────────────────
// What is pinned down: two devices settling their own copy of one state give
// the same ids; an id already there is never changed; a link keeps its own.

const file = (name: string, itemId?: string): Attachment =>
  ({ type: 'file', name, mimeType: 'text/plain', data: '', ...(itemId ? { itemId } : {}) }) as Attachment;
const link = (id: string): Attachment => ({ type: 'embed', id, url: 'https://example.org' }) as Attachment;
const mention = (cardId: string): Attachment => ({ type: 'card', id: cardId, title: 'X' }) as Attachment;

describe('settleAttachmentIds', () => {
  it('derives the missing ones from the owner, and gives a link its own id', () => {
    const list = [file('a'), link('L1'), mention('c9'), file('b')];
    settleAttachmentIds(list, 'c1');
    expect(list.map(a => a.itemId)).toEqual(['c1:a0', 'L1', 'c1:a1', 'c1:a2']);
  });

  it('gives two copies of one state the same ids', () => {
    const one = [file('a'), file('b')];
    const two = [file('a'), file('b')];
    settleAttachmentIds(one, 'c1');
    settleAttachmentIds(two, 'c1');
    expect(one).toEqual(two);
  });

  it('never changes an id already there, and steps over it', () => {
    const list = [file('kept', 'c1:a0'), file('new')];
    settleAttachmentIds(list, 'c1');
    expect(list.map(a => a.itemId)).toEqual(['c1:a0', 'c1:a1']);
  });

  it('never hands a deleted attachment\'s id to a later one', () => {
    // c1:a1 was deleted: the next one goes past the highest, not into the gap.
    const list = [file('a', 'c1:a0'), file('c', 'c1:a2'), file('new')];
    settleAttachmentIds(list, 'c1');
    expect(list[2]!.itemId).toBe('c1:a3');
  });

  it('makes the second of two equal ids give way', () => {
    const list = [file('a', 'x'), file('b', 'x')];
    settleAttachmentIds(list, 'c1');
    expect(list.map(a => a.itemId)).toEqual(['x', 'c1:a0']);
  });

  it('changes nothing on a settled list', () => {
    const list = [file('a'), link('L1')];
    settleAttachmentIds(list, 'c1');
    const once = structuredClone(list);
    settleAttachmentIds(list, 'c1');
    expect(list).toEqual(once);
  });
});

describe('across a state', () => {
  it('settles the cards\', the decks\' and the folders\' lists, each from its owner', () => {
    const s = {
      cards: { c1: { id: 'c1', name: 'C', content: { notes: '', attachments: [file('a')] } } },
      decks: { d1: { id: 'd1', name: 'D', entries: [], attachments: [file('b')] } },
      folders: { f1: { id: 'f1', name: 'F', folderIds: [], deckIds: [], attachments: [file('c')] } },
    } as unknown as AppState;
    settleAllAttachmentIds(s);
    expect(s.cards['c1']!.content.attachments[0]!.itemId).toBe('c1:a0');
    expect(s.decks['d1']!.attachments![0]!.itemId).toBe('d1:a0');
    expect(s.folders['f1']!.attachments![0]!.itemId).toBe('f1:a0');
  });

  it('is part of the V12 → V13 step', () => {
    const s = { schemaVersion: 12, cards: { c1: { id: 'c1', name: 'C', defaultImportance: 1, tags: [], content: { notes: '', attachments: [file('a'), link('L')] } } } } as unknown as AppState;
    migrateState(s);
    expect(s.cards['c1']!.content.attachments.map(a => a.itemId)).toEqual(['c1:a0', 'L']);
  });
});
