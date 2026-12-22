// ── Whether a component is the top layer, for its keys ───────────────────────
// A shortcut acts for the layer on top only (the user, 2026-12-22, "true as a
// rule in general"): a player under a dialog, a dialog under the question it
// asked, leave the keys to what covers them. The audio player's (audioPlayer.tsx)
// and its loop editor's (loopEditor.tsx). Moved out of audioPlayer.tsx on
// 2026-12-22, when the editor needed it too.

/** Whether nothing is laid over `root` — a dialog opened above it, a photo
 *  shown full screen: the keys are then that layer's. Read from what is drawn
 *  there and not from the overlay stack (overlayStack.ts), which the player's
 *  own full page joins after the player is in it (ScoreFollowView), and which
 *  a dialog joins only after its body was built. Off screen counts as
 *  covered. elementFromPoint takes the same window pixels as
 *  getBoundingClientRect, whatever the app's zoom.
 *
 *  Asked at the centre of what shows of each of `probes` (the waveform, the
 *  transport, the whole player): one is enough. The whole player's alone
 *  could fall on a scrolling dialog's header, the waveform still in view
 *  (the review of 2026-12-21). */
export function onTop(root: HTMLElement, probes: (HTMLElement | null)[]): boolean {
  return probes.some(p => {
    if (!p) return false;
    const r = p.getBoundingClientRect();
    const x0 = Math.max(r.left, 0), x1 = Math.min(r.right, window.innerWidth);
    const y0 = Math.max(r.top, 0), y1 = Math.min(r.bottom, window.innerHeight);
    if (x1 <= x0 || y1 <= y0) return false;
    const hit = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2);
    return !!hit && root.contains(hit);
  });
}
