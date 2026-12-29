// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { CommandPaletteHost, showCommandPalette } from './commandPalette';
import { emptyState } from '../services/migration';
import type { AppContext, Card, Route } from '../types';

Element.prototype.scrollIntoView ??= () => {};

it('draws the first 50 results, says how many are left, and stops its arrows there', async () => {
  const user = emptyState();
  for (let i = 0; i < 120; i++) {
    const id = 'c' + String(i).padStart(3, '0');
    user.cards[id] = { id, name: 'Reel ' + id, tags: [], defaultImportance: 1, content: { attachments: [] } } as unknown as Card;
  }
  const went: Route[] = [];
  const ctx = { user, navigate: (r: Route) => went.push(r) } as unknown as AppContext;
  const host = document.createElement('div');
  document.body.append(host);
  await act(() => { render(<CommandPaletteHost />, host); });
  await act(() => { showCommandPalette(() => ctx); });

  const input = document.querySelector('input')!;
  const type = (q: string) => act(() => { input.value = q; input.dispatchEvent(new InputEvent('input', { bubbles: true })); });
  await type('reel');
  expect(document.querySelectorAll('[data-index]').length).toBe(50);
  expect(document.body.textContent).toContain('70 more results');

  const key = (k: string) => act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
  for (let i = 0; i < 60; i++) await key('ArrowDown');
  await key('Enter');
  expect(went).toEqual([{ view: 'card', cardId: 'c049' }]);

  await act(() => { showCommandPalette(() => ctx); });
  await act(() => { const again = document.querySelector('input')!; again.value = 'c119'; again.dispatchEvent(new InputEvent('input', { bubbles: true })); });
  expect(document.querySelectorAll('[data-index]').length).toBe(1);
  expect(document.body.textContent).not.toContain('more result');
});
