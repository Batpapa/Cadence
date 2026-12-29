// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { signal } from '@preact/signals';
import type { AppState, Route } from '../types';

// The store's own sequence — the state changed in memory at once, the write
// after it — with a write that takes 20 ms, and a route that really moves.
type StudyRoute = Extract<Route, { view: 'study' }>;
const h = vi.hoisted(() => ({
  state: null as unknown as { value: AppState }, route: null as unknown as { value: StudyRoute },
  left: 0, failing: false,
}));
vi.mock('../store', () => ({
  get appState() { return h.state; },
  navigate: (r: StudyRoute) => { h.route.value = r; },
  replaceRouteNow: (r: StudyRoute) => { h.route.value = r; },
  leaveStudy: () => { h.left++; return true; },
  mutate: async (fn: (u: AppState) => void) => {
    const next = structuredClone(h.state.value); fn(next); h.state.value = next;
    await new Promise(r => setTimeout(r, 20));
    if (h.failing) throw new Error('QuotaExceededError');
  },
}));
vi.mock('../components/attachmentList', () => ({ AttachmentList: () => null, CardRefList: () => null, openCardScore: () => {}, hasScore: () => false }));
vi.mock('../components/incipit', () => ({ IncipitRow: () => null }));

const { StudyView } = await import('./study');
const { showModal, closeAllModals, ModalHost } = await import('../components/modal');
const { closeTopOverlay, overlayCount } = await import('../components/overlayStack');

const ids = ['a', 'b', 'c', 'd'];
const fresh = () => ({
  id: 'u', name: 'u', currentProfileId: 'p', profileIds: ['p'], profiles: { p: { id: 'p', name: 'p' } }, availabilityThreshold: 0.9,
  cards: Object.fromEntries(ids.map(id => [id, { id, name: id, tags: [], defaultImportance: 1, content: { attachments: [] } }])),
  cardWorks: {}, decks: { d: { id: 'd', name: 'D', entries: ids.map(cardId => ({ cardId })) } },
  folders: {}, rootDeckIds: ['d'], rootFolderIds: [],
} as unknown as AppState);

const View = () => { const r = h.route.value; return <StudyView deckId="d" strategy="sequential" currentCardId={r.currentCardId} ratedTs={r.ratedTs} />; };
// main.ts's Escape listener, on the document before any view's.
const mainEscape = (e: KeyboardEvent) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (closeTopOverlay()) e.preventDefault();
};

const ratings = () => Object.fromEntries(Object.entries(h.state.value.cardWorks).map(([k, w]) => [k.slice(2), w.history.map(e => e.rating)]));
const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const press = async (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { document.body.dispatchEvent(e); });
  return e;
};
const open = () => act(async () => { showModal('Score', document.createElement('div'), []); });

let box: HTMLElement;
beforeEach(async () => {
  h.state = signal(fresh()); h.route = signal<StudyRoute>({ view: 'study', deckId: 'd', strategy: 'sequential', currentCardId: 'a' });
  h.left = 0; h.failing = false;
  document.addEventListener('keydown', mainEscape);
  box = document.createElement('div'); document.body.append(box);
  await act(async () => { render(<><View /><ModalHost /></>, box); });
});
afterEach(async () => {
  await act(async () => { closeAllModals(); render(null, box); });
  box.remove(); document.removeEventListener('keydown', mainEscape);
});

const goodButton = () => box.querySelectorAll<HTMLButtonElement>('[data-tour="study-ratings"] button')[2]!;
const tapGood = () => act(async () => { goodButton().click(); });

describe('one answer, one review', () => {
  it('ignores the second tap of a double tap, on the card and on the next', async () => {
    goodButton().click();
    goodButton().click(); // before anything is drawn again
    await wait(0);
    expect(h.route.value.currentCardId).toBe('b');
    await tapGood();
    await wait(30);
    await tapGood();
    await press('3');
    expect(ratings()).toEqual({ a: ['good'] });
    await wait(600);
    await tapGood();
    expect(ratings()).toEqual({ a: ['good'], b: ['good'] });
  });

  it('counts a key held down once', async () => {
    await press('3');
    await wait(620);
    await press('3', { repeat: true });
    expect(ratings()).toEqual({ a: ['good'] });
  });

  // The rating is in memory and the store writes it again on its own.
  it('goes on to the next card when the write fails', async () => {
    h.failing = true;
    const swallow = () => {};
    process.on('unhandledRejection', swallow);
    await tapGood();
    await wait(40);
    process.off('unhandledRejection', swallow);
    expect(h.route.value.currentCardId).toBe('b');
    expect(ratings()).toEqual({ a: ['good'] });
  });

  it('reads the number row of a French keyboard without Shift', async () => {
    await press('&', { code: 'Digit1' });
    expect(ratings()).toEqual({ a: ['again'] });
  });
});

describe('keys under a window', () => {
  it('rate and skip nothing, and Escape closes the window alone', async () => {
    await open();
    await press('1');
    await press('Tab');
    await press('Escape');
    expect(overlayCount()).toBe(0);
    await wait(30);
    expect(ratings()).toEqual({});
    expect(h.route.value.currentCardId).toBe('a');
    expect(h.left).toBe(0);
    await press('Escape');
    expect(h.left).toBe(1);
  });

  it('leaves the browser its own shortcuts', async () => {
    expect((await press('2', { ctrlKey: true })).defaultPrevented).toBe(false);
    await wait(30);
    expect(ratings()).toEqual({});
  });
});

describe('a card deleted from its own page during the session', () => {
  it('is gone past, the session going on with the next one', async () => {
    await act(async () => {
      const next = structuredClone(h.state.value);
      delete next.cards['a'];
      next.decks['d']!.entries = next.decks['d']!.entries.filter(e => e.cardId !== 'a');
      h.state.value = next;
    });
    expect(h.route.value.currentCardId).toBe('b');
    expect(goodButton()).toBeTruthy();
  });
});
