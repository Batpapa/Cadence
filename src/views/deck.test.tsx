// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { DeckView } from './deck';
import { appState, openEphemeralUser } from '../store';
import { emptyState } from '../services/migration';
import type { Card } from '../types';

globalThis.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

let host: HTMLElement;
beforeEach(async () => {
  const s = emptyState();
  s.id = 'u';
  s.cards.c = { id: 'c', name: 'Kesh', tags: [], defaultImportance: 1, content: { attachments: [] } } as unknown as Card;
  s.decks.d = { id: 'd', name: 'D', entries: [{ cardId: 'c', importance: 2 }] };
  s.rootDeckIds.push('d');
  openEphemeralUser(s, { view: 'deck', deckId: 'd' });
  host = document.createElement('div'); document.body.append(host);
  await act(() => { render(<DeckView deckId="d" />, host); });
});
afterEach(async () => { await act(() => { render(null, host); }); host.remove(); });

async function setImportance(value: string | null): Promise<void> {
  await act(async () => { host.querySelector<HTMLElement>('[data-tour="deck-importance"] span')!.click(); });
  const field = host.querySelector<HTMLInputElement>('[data-tour="deck-importance"] input')!;
  await act(async () => {
    if (value !== null) { field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  await act(async () => { field.blur(); });
  expect(host.querySelector('[data-tour="deck-importance"] input')).toBeNull();
}
const entry = () => appState.value.decks.d!.entries[0]!;

it('refuses a negative importance and writes nothing for one left as it was', async () => {
  const before = appState.value;
  await setImportance('-1');
  await setImportance(null);
  expect(appState.value).toBe(before);
  await setImportance('0.5');
  expect(entry().importance).toBe(0.5);
  await setImportance('');
  expect(entry()).toEqual({ cardId: 'c' });
});
