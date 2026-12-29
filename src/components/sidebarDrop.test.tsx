// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { Sidebar } from './sidebar';
import { emptyState } from '../services/migration';
import type { AppContext, AppState } from '../types';

// ── What a folder dropped in the sidebar may land in ─────────────────────────
// Dropped before or after a deck, it goes into that deck's folder. Until
// 2026-12-29 that folder could be the dragged one itself: it became its own
// child and vanished, with all it held.

/** Outer ⊃ Inner ⊃ deck x; Outer ⊃ deck y; Other and deck z at the root. */
function library(): AppState {
  const s = emptyState();
  s.id = 'u';
  for (const id of ['x', 'y', 'z']) s.decks[id] = { id, name: 'Deck ' + id, entries: [] };
  s.folders = {
    outer: { id: 'outer', name: 'Outer', folderIds: ['inner'], deckIds: ['y'] },
    inner: { id: 'inner', name: 'Inner', folderIds: [], deckIds: ['x'] },
    other: { id: 'other', name: 'Other', folderIds: [], deckIds: [] },
  };
  s.rootFolderIds = ['outer', 'other'];
  s.rootDeckIds = ['z'];
  return s;
}

let host: HTMLElement;
let mutations = 0;

async function mount(user: AppState): Promise<void> {
  mutations = 0;
  host = document.createElement('div');
  document.body.append(host);
  const ctx = {
    user, route: { view: 'library' }, navigate: () => {},
    mutate: (fn: (s: AppState) => void) => { mutations++; fn(user); return Promise.resolve(); },
  } as unknown as AppContext;
  await act(() => { render(<Sidebar ctx={ctx} />, host); });
}

const row = (name: string): HTMLElement =>
  Array.from(host.querySelectorAll<HTMLElement>('*')).find(el => el.draggable === true && el.textContent!.includes(name))!;

/** Drags one row onto another; true when the hover said it could land. In
 *  jsdom every row is 0 px high, so the target is given a height; `at` is how
 *  far down it the pointer is. */
function drag(from: string, onto: string, at = 0.1): boolean {
  const target = row(onto);
  target.getBoundingClientRect = () => ({ top: 0, height: 100 }) as DOMRect;
  const fire = (el: HTMLElement, type: string) => {
    const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: 0, clientY: at * 100 });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  };
  fire(row(from), 'dragstart');
  const accepted = fire(target, 'dragover');
  fire(target, 'drop');
  return accepted;
}

afterEach(() => { render(null, host); host.remove(); });

describe('dropping a folder in the sidebar', () => {
  it.each(['Deck y', 'Deck x'])('is refused on a deck the folder holds, near or deep: %s', async (deck) => {
    const s = library();
    await mount(s);
    expect(drag('Outer', deck)).toBe(false);
    expect(drag('Outer', deck, 0.9)).toBe(false);
    expect(mutations).toBe(0);
    expect(s).toEqual(library());
  });

  it.each([0.1, 0.5, 0.9])('is refused before, into and after its own sub-folder (%s)', async (at) => {
    const s = library();
    await mount(s);
    expect(drag('Outer', 'Inner', at)).toBe(false);
    expect(s).toEqual(library());
  });

  it('still goes into the folder of a deck that is not under it', async () => {
    const s = library();
    await mount(s);
    expect(drag('Other', 'Deck x')).toBe(true);
    expect(s.folders['inner']!.folderIds).toEqual(['other']);
    expect(s.rootFolderIds).toEqual(['outer']);
  });

  it('still comes out to the root, on a deck or a folder there', async () => {
    const s = library();
    await mount(s);
    expect(drag('Inner', 'Deck z')).toBe(true);
    expect(s.rootFolderIds).toEqual(['outer', 'other', 'inner']);
    expect(s.folders['outer']!.folderIds).toEqual([]);
  });

  it('still lets a deck change place within its own folder', async () => {
    const s = library();
    await mount(s);
    expect(drag('Deck z', 'Deck y')).toBe(true);
    expect(s.folders['outer']!.deckIds).toEqual(['z', 'y']);
  });
});
