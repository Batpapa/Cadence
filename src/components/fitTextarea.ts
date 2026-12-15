import { modalMaxH } from '../services/zoomService';

// ── A text box as tall as its text (2026-12-15) ──────────────────────────────
// A note's box opened at a fixed 18 rem, for a line of text: a wall of empty
// box (the user). It starts at a few lines now (the box's own min-height),
// grows with what is written — a line break included — and stops at a share
// of the window, past which it scrolls.
//
// The cap is CSS, through modalMaxH: the app zooms the whole page, so a
// height in layout pixels is not one in window pixels — measured, a cap of
// 60 % of innerHeight came out at 75 % on screen at the default zoom.

/** The share of the window's height a box may reach before it scrolls: in a
 *  dialog, and in a dialog put full screen. */
const MAX_SHARE = 0.6;
const MAX_SHARE_FULL = 0.8;

/** Caps a note's shown text at the same share of the window, past which it
 *  scrolls — so that the button under it stays in view (the user,
 *  2026-12-15: a long note pushed « Modifier » out of the dialog). */
export function capToWindow(el: HTMLElement, fullScreen = false): void {
  el.style.maxHeight = modalMaxH(fullScreen ? MAX_SHARE_FULL : MAX_SHARE);
  el.style.overflowY = 'auto';
}

/** Fits `ta` to its text, within a share of the window. Call it once shown
 *  (a hidden box measures nothing), on every input, and when its dialog goes
 *  full screen or back. */
export function fitTextarea(ta: HTMLTextAreaElement, fullScreen = false): void {
  ta.style.maxHeight = modalMaxH(fullScreen ? MAX_SHARE_FULL : MAX_SHARE);
  ta.style.height = 'auto';
  // The border, which scrollHeight leaves out and the box's height includes.
  const border = ta.offsetHeight - ta.clientHeight;
  ta.style.height = (ta.scrollHeight + border) + 'px';
  ta.style.overflowY = ta.scrollHeight > ta.clientHeight ? 'auto' : 'hidden';
}
