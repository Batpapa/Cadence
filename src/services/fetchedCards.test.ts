import { describe, expect, it, vi } from 'vitest';
import type { AppState, Card } from '../types';

vi.mock('./attachmentStore', () => ({ mutateWithRule: async () => {} }));
const { addOrLinkCards, addedCount } = await import('./fetchedCards');

const card = (id: string, externalId?: string): Card =>
  ({ id, name: id, defaultImportance: 1, tags: [], ...(externalId ? { externalId } : {}), content: { notes: '', attachments: [] } });
const state = (...cards: Card[]) => ({
  cards: Object.fromEntries(cards.map(c => [c.id, c])),
  decks: { X: { id: 'X', name: 'X', entries: [] } },
}) as unknown as AppState;
const inX = (s: AppState) => s.decks['X']!.entries.map(e => e.cardId);

describe('addOrLinkCards', () => {
  it('files the card the library already holds instead of a second one', () => {
    const s = state(card('mine', 'thesession:1'));
    const fetched = [card('a', 'thesession:1'), card('b', 'thesession:2')];
    const ids = addOrLinkCards(s, fetched, ['X']);
    expect(Object.keys(s.cards)).toEqual(['mine', 'b']);
    expect(inX(s)).toEqual(['mine', 'b']);
    expect([...ids]).toEqual([['a', 'mine'], ['b', 'b']]);
    expect(addedCount(fetched, ids)).toBe(1);
  });

  it('adds one card for a tune fetched twice, and every card without a source', () => {
    const s = state();
    addOrLinkCards(s, [card('a', 'thesession:1'), card('b', 'thesession:1'), card('c'), card('d')], []);
    expect(Object.keys(s.cards)).toEqual(['a', 'c', 'd']);
  });

  it('files the owned cards still there, not one deleted since', () => {
    const s = state(card('mine'));
    addOrLinkCards(s, [], ['X'], ['mine', 'gone']);
    expect(inX(s)).toEqual(['mine']);
  });
});
