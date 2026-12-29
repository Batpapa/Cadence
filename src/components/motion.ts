/** How a scroll the app starts itself moves: at once for whoever asked their
 *  system for less motion, smoothly otherwise. Read at each scroll, so the
 *  setting can change while the page is open. */
export function scrollMotion(): ScrollBehavior {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}
