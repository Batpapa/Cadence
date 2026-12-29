// ── What is on top, and how to close it ──────────────────────────────────────
// Until 2026-09-10 nothing in the app could answer "close the topmost thing".
// Modals raised through modal.tsx sat in one stack; the settings dialog, the
// library's export picker, the new-card overlay and the command palette each
// ran their own escape hatch. That was survivable while only Escape asked the
// question, because every listener stopped at its own scope — but the Android
// back gesture asks the same question from outside all of them, and had nobody
// to ask. It navigated behind whatever was open.
//
// Deliberately dependency-free: store.ts imports this from its popstate
// handler, and anything reaching back into the modal layer from there would
// close a cycle.

/** Returning `false` means "I am still open on purpose" — a dialog that
 *  deliberately has no way out (a Drive conflict waiting for a decision, an
 *  account choice) refuses rather than closing. The gesture is still consumed:
 *  the alternative is navigating away behind a dialog that is blocking on
 *  purpose, which is worse than doing nothing. Anything else counts as closed. */
type Closer = () => void | boolean;

interface Entry { id: number; close: Closer }

let nextId = 1;
const stack: Entry[] = [];

/** Told whenever a layer opens or goes away — the Android app's pull-to-refresh
 *  is switched off while anything is open (native/appShell.ts). Plain callbacks
 *  rather than a signal, to keep this module dependency-free (see above). */
const listeners: Array<() => void> = [];
const changed = () => { for (const l of listeners) l(); };

export function onOverlaysChanged(listener: () => void): void {
  listeners.push(listener);
}

/** Registers an overlay as the topmost thing on screen. The returned function
 *  removes it WITHOUT closing it — call it from the overlay's own teardown, so
 *  a close that came from anywhere else (a ✕, an action, Escape) leaves the
 *  stack correct rather than holding a closer for something already gone. */
export function registerOverlay(close: Closer): () => void {
  const entry: Entry = { id: nextId++, close };
  stack.push(entry);
  changed();
  return () => {
    const i = stack.findIndex(e => e.id === entry.id);
    if (i >= 0) { stack.splice(i, 1); changed(); }
  };
}

/** Above every layer while held: Escape and the back gesture are consumed
 *  and close nothing. For a guided walkthrough (walkthrough/engine.ts), which
 *  lets the user do only the step it asks for — a dialog the step opened must
 *  not go away under it, nor the page change behind it. */
let holds = 0;

export function holdOverlays(): () => void {
  holds++;
  changed();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
    changed();
  };
}

export function anyOverlayOpen(): boolean {
  return holds > 0 || stack.length > 0;
}

/** How many layers are open. For anything that wants to unwind the stack:
 *  `closeTopOverlay` answers "was the gesture consumed?", which is true for a
 *  refusal too, so `while (closeTopOverlay())` never ends once something
 *  refuses. Bound the loop with this instead. */
export function overlayCount(): number {
  return stack.length;
}

/** Escape closes the topmost layer — ONE listener per page, called by main.ts
 *  and by each standalone page. An Escape some field has already used to
 *  cancel its own edit (`defaultPrevented`) is left alone.
 *
 *  Bubble phase, not capture: an Escape inside an overlay that means
 *  something narrower — cancelling an inline rename, closing a dropdown —
 *  has to be able to stop it before it gets here, and a capturing listener
 *  would beat every one of those to it. */
export function closeTopOnEscape(): void {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (closeTopOverlay()) e.preventDefault();
  });
}

/** Closes the topmost overlay and says whether the gesture WAS CONSUMED — not
 *  whether anything closed. A refusal (see `Closer`) consumes it and leaves
 *  the overlay standing, which is the point: the caller must not go on to
 *  navigate. Never loop on this return value; see `overlayCount`.
 *
 *  The closer is expected to end up calling its own unregister — so this pops
 *  optimistically first, and a closer that forgets cannot leave an entry that
 *  can never be closed again. */
export function closeTopOverlay(): boolean {
  if (holds > 0) return true;
  const top = stack.pop();
  if (!top) return false;
  const at = stack.length;
  // Popped first so a closer that forgets to unregister cannot leave an entry
  // nothing can ever close again; put back when it refuses — at the place it
  // had, BENEATH anything its closer opened. A dialog that refuses in order to
  // ask a question (an unsaved edit, 2026-10-13) registers that question
  // during close(); pushed back on top, it sat above its own question, and the
  // next Escape asked again instead of answering.
  if (top.close() === false) stack.splice(at, 0, top);
  // Popped above, so the closer's own unregister finds nothing to remove and
  // says nothing: report it here.
  changed();
  return true;
}
