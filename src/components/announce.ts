let region: HTMLElement | null = null;
let timer: number | undefined;

/** Has a screen reader say how something ended, without moving the focus.
 *
 *  One region for the whole app, kept in the page: many readers stay silent
 *  about a live region that appears with its text already in it, so the region
 *  comes first, empty, and the text a moment later. On `body`, not in #app,
 *  which is inert under a dialog. */
export function announce(text: string): void {
  if (!text) return;
  if (!region?.isConnected) {
    region = document.createElement('div');
    region.setAttribute('role', 'status');
    region.className = 'sr-only';
    document.body.appendChild(region);
  }
  // Emptied first: the same sentence twice in a row is said twice.
  region.textContent = '';
  const target = region;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { target.textContent = text; }, 100);
}
