// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { options, render } from 'preact';
import { act } from 'preact/test-utils';
import { LibraryView } from './library';
import { ModalHost } from '../components/modal';
import { closeTopOverlay } from '../components/overlayStack';
import { appState, openEphemeralUser, routeSignal } from '../store';
import { emptyState } from '../services/migration';
import { t } from '../services/i18nService';
import type { Card } from '../types';

globalThis.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

/** What the list draws next once its end is in sight, said by hand here. */
let endInSight: () => void = () => {};
globalThis.IntersectionObserver = class {
  constructor(cb: (entries: unknown[]) => void) { endInSight = () => cb([{ isIntersecting: true }]); }
  observe() {} disconnect() {}
} as unknown as typeof IntersectionObserver;

let host: HTMLElement;

/** The library open on `cards` cards, the first `sets` of them tune sets. */
async function open(cards: number, sets = 0): Promise<void> {
  const s = emptyState();
  s.id = 'u';
  for (let i = 0; i < cards; i++) {
    const id = 'c' + i;
    s.cards[id] = {
      id, name: 'Card ' + String(i).padStart(4, '0'), type: i < sets ? 'tuneset' : 'tune', tags: [],
      defaultImportance: 1, content: { attachments: [] },
    } as unknown as Card;
  }
  openEphemeralUser(s, { view: 'library' });
  await act(() => { render(<><LibraryView /><ModalHost /></>, host); });
}

beforeEach(() => { host = document.createElement('div'); document.body.append(host); });
afterEach(async () => { await act(() => { render(null, host); }); host.remove(); vi.restoreAllMocks(); });

const button = (match: (b: HTMLButtonElement) => boolean) => Array.from(document.querySelectorAll('button')).filter(match).at(-1)!;
const click = (el: HTMLElement) => act(async () => { el.click(); await new Promise(r => setTimeout(r, 10)); });
const rows = () => host.querySelectorAll('.lib-list > div').length;
const selectAll = () => host.querySelector<HTMLElement>('[data-tour="library-select-all"]')!;

describe('a long library', () => {
  it('draws its first rows, then the next, and selects them all', async () => {
    await open(400);
    expect(rows()).toBe(150);
    await act(() => { endInSight(); });
    expect(rows()).toBe(300);
    await click(selectAll().querySelector('input')!);
    expect(selectAll().textContent).toContain('400');
    expect(rows()).toBe(300);
  });

  it('goes back to the first rows when the list changes', async () => {
    await open(400);
    await act(() => { endInSight(); });
    await click(button(b => b.dataset.tour === 'library-sort-dir'));
    expect(rows()).toBe(150);
    expect(host.querySelector('.lib-list > div')!.textContent).toContain('Card 0399');
  });

  // Every letter is written into the route, which the view was subscribed to.
  it('is drawn once per letter typed', async () => {
    await open(20);
    let drawn = 0;
    const count = options.diffed;
    options.diffed = (v) => { if (v.type === LibraryView) drawn++; count?.(v); };
    const field = host.querySelector<HTMLInputElement>('[data-tour="library-search"] input, input[data-tour="library-search"]')!;
    for (const q of ['c', 'ca', 'card 0001']) {
      await act(async () => { field.value = q; field.dispatchEvent(new InputEvent('input', { bubbles: true })); });
    }
    options.diffed = count;
    expect(rows()).toBe(1);
    expect(drawn).toBe(3);
    expect(routeSignal.value).toMatchObject({ view: 'library', search: 'card 0001' });
  });
});

it('has a sort menu that the back gesture and Escape close', async () => {
  await open(3);
  await click(button(b => b.dataset.tour === 'library-sort'));
  expect(host.querySelector('[data-tour="library-sort-menu"]')).not.toBeNull();
  await act(async () => { expect(closeTopOverlay()).toBe(true); });
  expect(host.querySelector('[data-tour="library-sort-menu"]')).toBeNull();
  expect(closeTopOverlay()).toBe(false);
});

describe('a selection and the filters', () => {
  // The delete took the cards a type filter had just hidden, reviews and all.
  it('drops the cards a filter hides, so a delete takes only what is listed', async () => {
    await open(5, 2);
    await click(selectAll().querySelector('input')!);
    expect(selectAll().textContent).toContain('5');
    await click(button(b => b.title === 'Show filters'));
    await click(button(b => b.textContent === 'Types'));
    await click(button(b => b.textContent === 'Tune set'));
    expect(rows()).toBe(2);
    await click(button(b => b.getAttribute('aria-label') === 'Delete selected'));
    await click(button(b => b.textContent === 'Delete'));
    expect(Object.keys(appState.value.cards)).toEqual(['c2', 'c3', 'c4']);
  });
});

describe('an empty list', () => {
  it('says the library is empty only when it is', async () => {
    await open(0);
    expect(host.textContent).toContain(t('library.empty'));
    await act(() => { render(null, host); });
    const s = appState.value;
    openEphemeralUser({ ...s, cards: { c: { id: 'c', name: 'Card', type: 'tune', tags: [], defaultImportance: 1, content: { attachments: [] } } as unknown as Card } },
      { view: 'library', reviewedFrom: '2020-01-01', reviewedTo: '2020-01-02' } as never);
    await act(() => { render(<LibraryView />, host); });
    expect(rows()).toBe(0);
    expect(host.textContent).toContain(t('library.noMatch'));
  });
});

describe('sorted by ease', () => {
  it('lists the cards never reviewed, then the least easy ones', async () => {
    await open(3);
    const s = appState.value;
    const day = 86_400_000;
    const history = (rating: string) => [{ ts: Date.now() - 3 * day, rating }, { ts: Date.now() - day, rating }];
    s.cardWorks = Object.fromEntries([['c0', 'easy'], ['c1', 'again']]
      .map(([cardId, rating]) => [`${s.currentProfileId}:${cardId}`, { profileId: s.currentProfileId, cardId, history: history(rating!) }])) as never;
    await act(() => { render(null, host); });
    openEphemeralUser(s, { view: 'library', sort: 'difficulty', sortAsc: false });
    await act(() => { render(<LibraryView />, host); });
    const names = Array.from(host.querySelectorAll('.lib-list > div')).map(r => /Card \d{4}/.exec(r.textContent!)![0]);
    expect(names).toEqual(['Card 0002', 'Card 0001', 'Card 0000']);
  });
});
