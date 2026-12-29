// @vitest-environment jsdom
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { signal } from '@preact/signals';
import type { AppState } from '../types';

const h = vi.hoisted(() => ({ state: null as unknown as { value: AppState } }));
vi.mock('../store', () => ({
  get appState() { return h.state; },
  mutate: (fn: (s: AppState) => void) => {
    const next = structuredClone(h.state.value); fn(next); h.state.value = next;
    return Promise.resolve();
  },
}));

const { NewDeckField } = await import('./deckSelector');
const { showAliasModal } = await import('./aliasModal');
const { ModalHost } = await import('./modal');
const { closeTopOnEscape, closeTopOverlay, overlayCount } = await import('./overlayStack');

// Chrome blurs a focused field as it leaves the page (measured 2026-12-18);
// jsdom does not.
const { removeChild } = Node.prototype;
const { remove } = Element.prototype;
const blurIn = (n: Node) => { const a = document.activeElement; if (a instanceof HTMLElement && a !== document.body && n.contains(a)) a.blur(); };
Node.prototype.removeChild = function <T extends Node>(this: Node, c: T): T { blurIn(c); return removeChild.call(this, c) as T; };
Element.prototype.remove = function (this: Element) { blurIn(this); remove.call(this); };
afterAll(() => { Node.prototype.removeChild = removeChild; Element.prototype.remove = remove; });

closeTopOnEscape();

let box: HTMLElement;
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const type = async (text: string, key: string) => {
  const field = document.querySelector<HTMLInputElement>('input[type=text]')!;
  field.focus();
  await act(async () => { field.value = text; field.dispatchEvent(new Event('input', { bubbles: true })); });
  if (key) await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
};
beforeEach(() => {
  h.state = signal({ decks: {}, rootDeckIds: [], cards: { a: { id: 'a', name: 'Tune', aliases: ['One', 'Two'] } } } as unknown as AppState);
  box = document.createElement('div'); document.body.append(box);
});
afterEach(async () => { await act(async () => { closeTopOverlay(); render(null, box); }); box.remove(); });

describe('the new deck field', () => {
  const deckNames = () => Object.values(h.state.value.decks).map(d => d.name);
  it('creates nothing on Escape, one deck on Enter', async () => {
    await act(async () => { render(<NewDeckField onCreated={() => {}} />, box); });
    await click(box.querySelector('button')!);
    await type('Draft', 'Escape');
    expect(deckNames()).toEqual([]);
    await click(box.querySelector('button')!);
    await type('Reels', 'Enter');
    expect(deckNames()).toEqual(['Reels']);
  });
});

describe('renaming an alias', () => {
  const button = (label: string) => document.querySelector(`button[aria-label="${label}"]`)!;
  const aliases = () => h.state.value.cards.a!.aliases;
  beforeEach(async () => {
    await act(async () => { render(<ModalHost />, box); });
    await act(async () => { showAliasModal('a'); });
    await click(button('Rename the alias'));
  });

  it('is cancelled by Escape, which leaves the dialog open', async () => {
    await type('New', 'Escape');
    expect(aliases()).toEqual(['One', 'Two']);
    expect(overlayCount()).toBe(1);
  });

  it('does not touch the next alias when this one is removed instead', async () => {
    await type('New', '');
    await click(button('Remove the alias'));
    expect(aliases()).toEqual(['Two']);
  });

  it('is saved by Enter', async () => {
    await type('New', 'Enter');
    expect(aliases()).toEqual(['New', 'Two']);
  });
});
