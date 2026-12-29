// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppContext, Route } from '../types';
import { emptyState } from '../services/migration';

globalThis.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
// Its stretching library is an alias of webpack's only.
vi.mock('./audioEngine', () => ({}));
const { BottomNav } = await import('./header');

const box = document.createElement('div');
const navigate = vi.fn(), onStay = vi.fn();
const show = (route: Route) => act(async () => {
  render(<BottomNav ctx={{ user: emptyState(), route, navigate, canGoBack: false, canGoForward: false } as unknown as AppContext} onStay={onStay} />, box);
});
const button = (tour: string) => box.querySelector<HTMLElement>(`[data-tour="${tour}"]`)!;
const lit = (tour: string) => button(tour).classList.contains('text-accent');

it('keeps Modules lit on each of their pages', async () => {
  for (const view of ['modules', 'sessions', 'transcriptions', 'trending'] as const) {
    await show({ view });
    expect([view, lit('nav-modules'), lit('nav-library')]).toEqual([view, true, false]);
  }
});

// It used to add an entry without the search that stayed on screen, and coming
// back from a card then showed the whole library.
it('goes nowhere when Library is pressed in the library', async () => {
  await show({ view: 'library', search: 'kesh' });
  button('nav-library').click();
  expect(navigate).not.toHaveBeenCalled();
  expect(onStay).toHaveBeenCalledTimes(1);
  await show({ view: 'modules' });
  button('nav-library').click();
  expect(navigate).toHaveBeenCalledWith({ view: 'library' });
});
