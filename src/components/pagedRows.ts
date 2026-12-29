import { useEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import { offsetToRestore } from './scrollRestoration';

// ── A long list drawn a page at a time (2026-11-11) ──────────────────────────
// A tester with 7000 detections had 3400 rows on screen, and every gesture —
// opening a tune, ticking one, typing a letter — re-drew all of them: about
// half of a second per click on the bench. Only the first pages are drawn, the
// next as the reader nears the end. Everything that acts on the LIST still
// reads all of it: the count, "select all", a Shift range, the export.
//
// Nothing is kept from one render to the next but a number of rows, so a sync,
// another tab or an edit is drawn as it lands.
//
// The detections' list, and the card library's since 2026-12-29.

/** Rows drawn per page: about ten screens of closed rows. */
const ROWS_PAGE = 150;

/** How many of `total` rows to draw. `list` goes on the element holding the
 *  rows, `sentinel` on an empty one after it, there while drawn < total.
 *
 *  `listKey` is what decides which rows there are and in what order: the list
 *  goes back to its first page when one of them changes, and only then. */
export function usePagedRows(total: number, listKey: readonly unknown[]): {
  drawn: number; list: RefObject<HTMLDivElement>; sentinel: RefObject<HTMLDivElement>;
} {
  const [drawn, setDrawn] = useState(ROWS_PAGE);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const firstListRun = useRef(true);
  useEffect(() => {
    if (firstListRun.current) { firstListRun.current = false; return; }
    setDrawn(ROWS_PAGE);
  }, [...listKey]);
  // Coming back to an offset (from a card, an analysis): draw enough rows at
  // once for the page to be that tall, or the restoration would wait for a
  // height that only scrolling brings, then settle at the bottom of page one.
  // Counted with the shortest row drawn, measured here so the zoom is in it:
  // a row only grows when opened, so this never draws too few.
  useEffect(() => {
    const target = offsetToRestore();
    const list = listRef.current;
    if (target <= 0 || !list) return;
    const heights = Array.from(list.children, c => (c as HTMLElement).offsetHeight).filter(h => h > 0);
    if (heights.length === 0) return;
    const needed = Math.ceil((target + window.innerHeight) / Math.min(...heights)) + ROWS_PAGE;
    setDrawn(d => Math.max(d, needed));
  }, []);
  // The next page once the end is in sight. Observed against the view's own
  // scroller, which is what scrolls: against the window, the margin would not
  // reach past the scroller's edge. Re-armed after each page, so a screen
  // that still shows the end asks again instead of waiting for a scroll.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || drawn >= total) return;
    const observer = new IntersectionObserver(
      entries => { if (entries.some(e => e.isIntersecting)) setDrawn(d => d + ROWS_PAGE); },
      { root: el.closest('.overflow-y-auto'), rootMargin: '0px 0px 1200px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [drawn, total]);
  return { drawn, list: listRef, sentinel: sentinelRef };
}
