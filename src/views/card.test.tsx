// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { CardView } from './card';
import { ModalHost } from '../components/modal';
import { appState, openEphemeralUser } from '../store';
import { emptyState } from '../services/migration';
import type { Card } from '../types';

globalThis.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

let host: HTMLElement;
beforeEach(async () => {
  const s = emptyState();
  s.id = 'u';
  s.dateFormat = 'dmy';
  s.cards.c = { id: 'c', name: 'Kesh', tags: ['one', 'two', 'three'], defaultImportance: 1, content: { attachments: [] } } as unknown as Card;
  openEphemeralUser(s, { view: 'card', cardId: 'c' });
  host = document.createElement('div'); document.body.append(host);
  await act(() => { render(<><CardView cardId="c" /><ModalHost /></>, host); });
});
afterEach(async () => { await act(() => { render(null, host); }); host.remove(); });

const button = (label: string) => Array.from(document.querySelectorAll('button'))
  .filter(b => (b.getAttribute('aria-label') ?? b.textContent) === label).at(-1)!;
const click = (el: HTMLElement) => act(async () => { el.click(); });
const history = () => appState.value.cardWorks[`${appState.value.currentProfileId}:c`]?.history ?? [];

it('forgets a tag whose drag was given up', async () => {
  const pills = () => Array.from(document.querySelectorAll<HTMLElement>('[draggable="true"]')).filter(e => ['one', 'two', 'three'].some(n => e.textContent!.includes(n)));
  const drag = (el: HTMLElement, type: string) => act(async () => { el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })); });
  expect(pills()).toHaveLength(3);
  await drag(pills()[0]!, 'dragstart');
  await drag(pills()[0]!, 'dragend');
  await drag(pills()[2]!, 'drop'); // something else, let go on a tag
  expect(appState.value.cards.c!.tags).toEqual(['one', 'two', 'three']);
  await drag(pills()[0]!, 'dragstart');
  await drag(pills()[2]!, 'drop');
  expect(appState.value.cards.c!.tags).toEqual(['two', 'three', 'one']);
});

describe('a review logged by hand', () => {
  // A wrong month: the review went in the future, and spoilt its deck's figures.
  it('is not filed at a date still to come', async () => {
    await click(button('Add a review'));
    const field = document.querySelector<HTMLInputElement>('input[placeholder*="hh"]')!;
    const type = async (year: number) => {
      field.focus();
      await act(async () => { field.value = `01/02/${year} 10:00`; field.dispatchEvent(new InputEvent('input', { bubbles: true })); });
      await act(async () => { field.blur(); });
    };
    const warned = () => !document.querySelector<HTMLElement>('[role="alert"]')!.closest('[hidden]');
    expect(warned()).toBe(false);
    await type(new Date().getFullYear() + 1);
    expect(warned()).toBe(true);
    await click(button('Save'));
    expect(history()).toEqual([]);
    await type(2020);
    expect(warned()).toBe(false);
    await click(button('Save'));
    expect(history().map(e => new Date(e.ts).getFullYear())).toEqual([2020]);
  });
});
