// ── A menu and a select list, at the keyboard ────────────────────────────────
// Shared by contextMenu.tsx and customSelect.tsx. Both hang their panel at the
// end of the body, out of Tab's way: opened with Enter or Space, the panel takes
// the focus and its close gives it back; opened with the mouse or the finger,
// the focus is left alone, or the next Space would press the button again
// instead of playing.

/** Whether a click came from the keyboard (or a screen reader) rather than
 *  from a pointer, whose clicks are counted from 1. */
export const isKeyboardClick = (e: MouseEvent | undefined): boolean => e?.detail === 0;

/** ↓ ↑ Home End among the panel's rows; Tab closes, and goes on from the
 *  button (`close` has given it the focus back by then). Every key a row uses
 *  stays in the panel: the page's own shortcuts are not for it. Escape goes
 *  through, to the overlay stack. */
export function menuKeyDown(e: KeyboardEvent, panel: HTMLElement | null, close: () => void): void {
  if (!panel || e.key === 'Escape') return;
  if (e.key === 'Tab') { e.stopPropagation(); close(); return; }
  if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); return; }
  const rows = Array.from(panel.querySelectorAll<HTMLElement>('button:not([disabled])'));
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const to = e.key === 'ArrowDown' ? (at + 1) % rows.length
    : e.key === 'ArrowUp' ? (at <= 0 ? rows.length : at) - 1
    : e.key === 'Home' ? 0
    : e.key === 'End' ? rows.length - 1
    : -1;
  if (to < 0) return;
  e.preventDefault();
  e.stopPropagation();
  // The panel is fixed and scrolls on its own: nothing under it moves.
  rows[to]?.focus();
}
