// @vitest-environment jsdom
// The store reaches driveService, which reads localStorage at module evaluation
// — in a bare node environment the import throws before a single test runs.
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { routeSignal, canGoBack, canGoForward, navigate, replaceRoute, initRoutePersistence, leaveStudy, leaveDeletedPage, appState, loadSavedRoute, takeBackFlash, navEntry, replaceSibling } from './store';
import { emptyState } from './services/migration';
import { TUNE_ANALYSER_MODULE_KEY } from './session/model';
import type { AppState, Card, Route } from './types';

// ── The browser history bridge ───────────────────────────────────────────────
// Added with it (2026-09-10). The app declares `display: standalone`, so before
// this the Android back gesture left the application instead of going back —
// reported twice, and it is the gesture one user made moments before losing
// every recording on their phone.
//
// popstate is delivered here as a synthetic event rather than through
// history.back(): jsdom's implementation of session history is partial and
// asynchronous, and what matters is what the LISTENER does with a given state,
// which is exactly what a dispatched event pins down.

const HOME: Route = { view: 'folder', folderId: null };
const LIB: Route = { view: 'library' };

/** What the listener would receive for an entry at `idx`. */
const pop = (state: unknown) => window.dispatchEvent(new PopStateEvent('popstate', { state }));
const entry = (idx: number, route: Route, userId = 'u1') =>
  ({ cadence: true, idx, nav: 100 + idx, route, userId });

beforeEach(() => {
  routeSignal.value = HOME;
  initRoutePersistence('u1');
});

describe('navigate', () => {
  it('adds a history entry and can go back but not forward', () => {
    const before = history.length;
    navigate(LIB);
    expect(history.length).toBe(before + 1);
    expect(canGoBack.value).toBe(true);
    expect(canGoForward.value).toBe(false);
  });

  it('puts the route in the entry, so popstate can restore it without our stacks', () => {
    navigate(LIB);
    expect((history.state as { route: Route }).route).toEqual(LIB);
  });
});

describe('replaceRoute', () => {
  it('does not add an entry — a filter change is the same visit', () => {
    const before = history.length;
    replaceRoute({ view: 'library', search: 'kesh' });
    expect(history.length).toBe(before);
    expect(routeSignal.value).toEqual({ view: 'library', search: 'kesh' });
  });

  it('writes the last of the filter on its own page when another is opened at once', () => {
    navigate(LIB);
    const wrote = vi.spyOn(history, 'replaceState');
    replaceRoute({ view: 'library', search: 'coo' });
    replaceRoute({ view: 'library', search: 'cooley' });
    const left = (history.state as { idx: number }).idx;
    navigate({ view: 'card', cardId: 'c' });
    expect(wrote).toHaveBeenCalledTimes(1);
    expect(wrote.mock.calls[0]![0]).toMatchObject({ idx: left, route: { view: 'library', search: 'cooley' } });
    expect(history.state).toMatchObject({ idx: left + 1, route: { view: 'card' } });
    wrote.mockRestore();
  });
});

it('keeps the last filter typed on the page being left, not on the next one', () => {
  vi.useFakeTimers();
  navigate(LIB);
  const write = vi.spyOn(history, 'replaceState');
  const push = vi.spyOn(history, 'pushState');
  replaceRoute({ view: 'library', search: 'kesh' });
  navigate({ view: 'card', cardId: 'c1' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]![0]).toMatchObject({ idx: (history.state as { idx: number }).idx - 1, route: { search: 'kesh' } });
  expect(write.mock.invocationCallOrder[0]!).toBeLessThan(push.mock.invocationCallOrder.at(-1)!);
  vi.advanceTimersByTime(1000);
  expect(write).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks(); vi.useRealTimers();
});

describe('leaveStudy', () => {
  // Every card of a session is its own entry, so "Back to deck" used to reopen
  // the last card rated (2026-09-15). What it must do is jump over the whole
  // run of study entries at once.
  const DECK: Route = { view: 'deck', deckId: 'd1' };
  const card = (id: string | null): Route => ({ view: 'study', deckId: 'd1', strategy: 'optimal', currentCardId: id });

  it('jumps back over every card of the session to the page it started from', () => {
    const go = vi.spyOn(history, 'go').mockImplementation(() => {});
    navigate(DECK);
    navigate(card('a'));
    navigate(card('b'));
    navigate(card(null));   // the end screen
    expect(leaveStudy()).toBe(true);
    expect(go).toHaveBeenCalledWith(-3);
    go.mockRestore();
  });

  it('stops at the page just before the session, not at an older one', () => {
    const go = vi.spyOn(history, 'go').mockImplementation(() => {});
    navigate(DECK);
    navigate(LIB);
    navigate(card('a'));
    expect(leaveStudy()).toBe(true);
    expect(go).toHaveBeenCalledWith(-1);
    go.mockRestore();
  });

  it('reports false when the app was reopened straight onto the session', () => {
    routeSignal.value = card('a');
    initRoutePersistence('u1');
    const go = vi.spyOn(history, 'go').mockImplementation(() => {});
    expect(leaveStudy()).toBe(false);
    expect(go).not.toHaveBeenCalled();
    go.mockRestore();
  });
});

describe('popstate', () => {
  it('restores the route the entry carries', () => {
    navigate(LIB);
    pop(entry(0, HOME));
    expect(routeSignal.value).toEqual(HOME);
  });

  it('reports forward as available once back has been used', () => {
    navigate(LIB);
    pop(entry(0, HOME));
    expect(canGoBack.value).toBe(false);
    expect(canGoForward.value).toBe(true);
  });

  it('handles a jump of more than one entry, which the long-press menu allows', () => {
    navigate(LIB);
    navigate({ view: 'card', cardId: 'c1' });
    navigate({ view: 'modules' });
    pop(entry(0, HOME));           // three back in one go
    expect(routeSignal.value).toEqual(HOME);
    expect(canGoBack.value).toBe(false);
    expect(canGoForward.value).toBe(true);
  });

  it('ignores an entry that is not ours', () => {
    navigate(LIB);
    pop({ someOtherApp: true });
    expect(routeSignal.value).toEqual(LIB);
  });

  it('ignores a null state, which is what an entry from before the app carries', () => {
    navigate(LIB);
    pop(null);
    expect(routeSignal.value).toEqual(LIB);
  });

  it('lands home rather than on another profile route after a user switch', () => {
    // The browser's history survives logging out, so an entry pushed by the
    // previous user is still reachable — and its route names their data.
    navigate(LIB);
    pop(entry(0, { view: 'card', cardId: 'someone-elses-card' }, 'u2'));
    expect(routeSignal.value).toEqual(HOME);
  });
});

// The row a link left from, lit up on the way back (navOrigin.ts). Routes that
// need nothing in the library: one naming something absent would be stepped
// over.
describe('takeBackFlash', () => {
  it('hands back, going back, the row the page was left from', () => {
    navigate(LIB, 'row-1');
    expect(takeBackFlash(navEntry.value)).toBeNull();
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBe('row-1');
  });

  it('hands it over once', () => {
    navigate(LIB, 'row-1');
    pop(entry(0, HOME));
    takeBackFlash(navEntry.value);
    expect(takeBackFlash(navEntry.value)).toBeNull();
  });

  it('gives each page its own, and nothing going forward', () => {
    // Home → library (from row-1) → modules (from row-2), back, back, forward.
    navigate(LIB, 'row-1');
    navigate({ view: 'modules' }, 'row-2');
    pop(entry(1, LIB));
    expect(takeBackFlash(navEntry.value)).toBe('row-2');
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBe('row-1');
    pop(entry(1, LIB));
    expect(takeBackFlash(navEntry.value)).toBeNull();
  });

  it('flashes the sibling last seen, back from a page swapped in place', () => {
    // An analysis's previous/next (AnalysisNav): back goes to the folder, its
    // row of the last analysis seen lit, not the one first opened.
    navigate(LIB, 'row-1');
    replaceSibling({ view: 'modules' }, 'row-1', 'row-2');
    expect(routeSignal.value).toEqual({ view: 'modules' });
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBe('row-2');
  });

  it('leaves alone a row that was not the swapped page', () => {
    // Opened from elsewhere — a card's "Detected in" — that page's row stays.
    navigate(LIB, 'pass-1');
    replaceSibling({ view: 'modules' }, 'row-1', 'row-2');
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBe('pass-1');
  });

  it('has nothing for a link that named no row — a breadcrumb climbing up', () => {
    navigate(LIB);
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBeNull();
  });

  it('forgets the row once the page is left by a link naming none', () => {
    navigate(LIB, 'row-1');
    pop(entry(0, HOME));
    navigate({ view: 'modules' });
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBeNull();
  });

  it('is gone after a fresh start, a reload or a user switch', () => {
    navigate(LIB, 'row-1');
    initRoutePersistence('u1');
    pop(entry(0, HOME));
    expect(takeBackFlash(navEntry.value)).toBeNull();
  });
});

describe('deleted pages', () => {
  // The library in force is the empty one: every card, deck and analysis a
  // route names below is one that is gone.
  const GONE: Route = { view: 'card', cardId: 'deleted' };
  const MODULES: Route = { view: 'modules' };

  beforeEach(() => {
    appState.value = emptyState();
    vi.restoreAllMocks();
  });

  it('steps back over an entry naming something deleted, showing nothing on the way', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    navigate(GONE);
    navigate(MODULES);
    pop(entry(1, GONE));
    expect(back).toHaveBeenCalledTimes(1);
    expect(routeSignal.value).toEqual(MODULES);
    pop(entry(0, HOME));
    expect(routeSignal.value).toEqual(HOME);
    expect(canGoForward.value).toBe(true);
  });

  it('steps forward over one the same way', () => {
    const forward = vi.spyOn(history, 'forward').mockImplementation(() => {});
    navigate(GONE);
    navigate(MODULES);
    pop(entry(0, HOME));
    pop(entry(1, GONE));
    expect(forward).toHaveBeenCalledTimes(1);
    expect(routeSignal.value).toEqual(HOME);
    pop(entry(2, MODULES));
    expect(routeSignal.value).toEqual(MODULES);
  });

  it('treats an analysis that is no longer in the library as deleted', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    navigate({ view: 'sessions', sessionId: 'deleted' });
    navigate(MODULES);
    pop(entry(1, { view: 'sessions', sessionId: 'deleted' }));
    expect(back).toHaveBeenCalledTimes(1);
    expect(routeSignal.value).toEqual(MODULES);
  });

  // A folder of analyses is a history entry since 2026-11-20 (S3), so a
  // deleted one is stepped over like a deleted analysis — and the analyser's
  // root, which names no folder, is never.
  it('treats a folder of analyses that is no longer in the tree as deleted', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    navigate({ view: 'sessions', folder: 'gone' });
    navigate(MODULES);
    pop(entry(1, { view: 'sessions', folder: 'gone' }));
    expect(back).toHaveBeenCalledTimes(1);
    expect(routeSignal.value).toEqual(MODULES);
  });

  it('keeps a folder of analyses that still exists, and the analyser root', () => {
    appState.value = {
      ...emptyState(),
      modules: { [TUNE_ANALYSER_MODULE_KEY]: { folders: { f1: { id: 'f1', name: 'Kesh', folderIds: [], sessionIds: [] } }, rootFolderIds: ['f1'] } },
    } as AppState;
    navigate({ view: 'sessions' });
    navigate({ view: 'sessions', folder: 'f1' });
    pop(entry(1, { view: 'sessions' }));
    expect(routeSignal.value).toEqual({ view: 'sessions' });
    pop(entry(2, { view: 'sessions', folder: 'f1' }));
    expect(routeSignal.value).toEqual({ view: 'sessions', folder: 'f1' });
  });

  it('turns round to where the gesture started when nothing alive lies that way', () => {
    // Never onto the sentinel, which would leave the app.
    routeSignal.value = GONE;
    initRoutePersistence('u1');
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const go = vi.spyOn(history, 'go').mockImplementation(() => {});
    navigate(MODULES);
    pop(entry(0, GONE));
    expect(back).not.toHaveBeenCalled();
    expect(go).toHaveBeenCalledWith(1);
    pop(entry(1, MODULES));   // the return itself, swallowed
    expect(routeSignal.value).toEqual(MODULES);
    expect(canGoBack.value).toBe(false);
  });

  // A button that would do nothing must look like it (2026-11-08). The
  // browser's own can still be pressed — that is the turn-round above.
  it('does not offer back when only deleted pages lie behind', () => {
    routeSignal.value = GONE;
    initRoutePersistence('u1');
    navigate(MODULES);
    expect(canGoBack.value).toBe(false);
  });

  it('does not offer forward when only deleted pages lie ahead', () => {
    navigate(GONE);
    pop(entry(0, HOME));
    expect(canGoForward.value).toBe(false);
  });

  it('closes the way back the moment the page behind is deleted', () => {
    appState.value = { ...emptyState(), cards: { c1: {} as Card } };
    routeSignal.value = { view: 'card', cardId: 'c1' };
    initRoutePersistence('u1');
    navigate(MODULES);
    expect(canGoBack.value).toBe(true);
    appState.value = emptyState();
    expect(canGoBack.value).toBe(false);
  });
});

describe('leaveDeletedPage', () => {
  // A U-turn: back to the page this one was reached from (2026-11-08).
  beforeEach(() => { vi.restoreAllMocks(); });

  it('goes back when the page was reached by a click', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    navigate(LIB);
    leaveDeletedPage();
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('goes forward when the page was reached by going back', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const forward = vi.spyOn(history, 'forward').mockImplementation(() => {});
    navigate(LIB);
    navigate({ view: 'modules' });
    pop(entry(1, LIB));
    leaveDeletedPage();
    expect(forward).toHaveBeenCalledTimes(1);
    expect(back).not.toHaveBeenCalled();
  });

  it('goes back again once the page was reached by going forward', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    navigate(LIB);
    pop(entry(0, HOME));
    pop(entry(1, LIB));
    leaveDeletedPage();
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('stays when the app was opened straight onto the page', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const forward = vi.spyOn(history, 'forward').mockImplementation(() => {});
    leaveDeletedPage();
    expect(back).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('loadSavedRoute', () => {
  // The folder counts in isValidRoute since 2026-11-20; before, a reload in a
  // folder deleted since reopened the analyser, and it still must — at its root.
  it('reopens the analyser at its root when the saved folder is gone', () => {
    const user = { ...emptyState(), id: 'u9' };
    localStorage.setItem('cadence_last_route:u9', JSON.stringify({ view: 'sessions', folder: 'gone', search: 'kesh' }));
    expect(loadSavedRoute(user)).toEqual({ view: 'sessions', search: 'kesh' });
  });
});
