import { isTouchPrimaryDevice } from '../services/device';

// ── The keyboard follows the dialog on top ───────────────────────────────────
// Until 2026-12-29 a dialog left the focus on the button that had opened it,
// under it: Enter again opened a second confirmation over the first, Tab went
// through the hidden page, and a screen reader was told nothing. Every dialog
// frame declares itself here: modal.tsx's shell, and those that draw their own
// (settings, new card, deck picker, command palette, library export).
//
// What is under the top dialog is inert: the app's root and the dialogs below,
// and nothing else. The select lists, the menus, a guided tour's bubble and a
// score's full page are laid straight on the body, over the dialogs, and must
// stay in reach. For the same reason a frame carries no `aria-modal`: a screen
// reader would then hide them, while `inert` alone hides what is underneath.

/** Who holds an element inert: two may, a dialog and the required update's
 *  screen, and the first to let go must not wake it for the other. */
const held = new Map<Element, number>();

export function holdInert(el: Element): () => void {
  held.set(el, (held.get(el) ?? 0) + 1);
  el.setAttribute('inert', '');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = held.get(el)! - 1;
    if (left > 0) { held.set(el, left); return; }
    held.delete(el);
    el.removeAttribute('inert');
  };
}

interface Layer {
  /** The whole layer, its shade included: what goes inert under another. */
  overlay: HTMLElement;
  /** The dialog itself, focusable by code alone (tabIndex -1). */
  frame: HTMLElement;
  /** What had the focus when it opened, for its close to give it back. */
  opener: HTMLElement | null;
}

const layers: Layer[] = [];
let sleeping = new Map<Element, () => void>();

function settleInert(): void {
  const under = new Set<Element>();
  if (layers.length > 0) {
    const app = document.getElementById('app');
    if (app) under.add(app);
    for (const l of layers.slice(0, -1)) under.add(l.overlay);
  }
  const next = new Map<Element, () => void>();
  for (const el of under) next.set(el, sleeping.get(el) ?? holdInert(el));
  for (const [el, release] of sleeping) if (!next.has(el)) release();
  sleeping = next;
}

const isTextField = (el: Element): boolean =>
  el.matches('textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]), [contenteditable=true]');

/** What to give the focus back to. Only what the keyboard was on: a button
 *  pressed with the mouse or the finger is left alone, or the next Space,
 *  meant for the player on the page, would press it and open the dialog
 *  again. Nor a field on a phone, whose keyboard would come up. */
function openerNow(overlay: HTMLElement): HTMLElement | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body || overlay.contains(el)) return null;
  if (isTextField(el)) return isTouchPrimaryDevice() ? null : el;
  return el.matches(':focus-visible') ? el : null;
}

/** Declares a dialog as the one on top. The returned function ends it, at once
 *  and before its DOM goes: what runs right after a close may put the focus on
 *  the page itself. Twice is once. */
export function openDialogLayer(overlay: HTMLElement, frame: HTMLElement): () => void {
  const layer: Layer = { overlay, frame, opener: openerNow(overlay) };
  layers.push(layer);
  // The frame, never a field: a phone would raise its keyboard. A body that
  // places the focus itself has done so already, or does it in a moment
  // (focusIfDesktop, 30 ms) and wins. Before what is under goes inert, which
  // would drop the focus rather than move it.
  if (!overlay.contains(document.activeElement)) frame.focus({ preventScroll: true });
  settleInert();
  return () => {
    const i = layers.indexOf(layer);
    if (i < 0) return;
    const wasTop = i === layers.length - 1;
    layers.splice(i, 1);
    // One opened from this one, and still there: back to what opened both.
    for (const l of layers) if (l.opener && overlay.contains(l.opener)) l.opener = layer.opener;
    settleInert();
    const active = document.activeElement;
    // Somewhere else by now: whoever put it there knew better.
    if (!wasTop || (active && active !== document.body && !overlay.contains(active))) return;
    const back = layer.opener?.isConnected ? layer.opener : layers[layers.length - 1]?.frame;
    back?.focus({ preventScroll: true });
  };
}
