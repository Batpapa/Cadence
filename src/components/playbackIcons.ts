// ── Playback control icons ────────────────────────────────────────────────────
// Inline SVG strings for vanilla-DOM buttons. Text glyphs ('▶', '⏸', '■'…) are
// rendered as emoji by mobile browsers — never use them for controls.

export const playIcon = (size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 3 20 12 6 21"/></svg>`;

export const pauseIcon = (size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="4" width="5" height="16" rx="1"/><rect x="14" y="4" width="5" height="16" rx="1"/></svg>`;

export const stopIcon = (size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1.5"/></svg>`;

/** Back to a point: a bar, then a triangle pointing at it. */
export const rewindIcon = (size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="3" height="16" rx="1"/><polygon points="20 4 9 12 20 20"/></svg>`;

/** A skip back or forward: the tape deck's two triangles, rewind and fast
 *  forward; forward is back mirrored. Not the arrow round a circle of
 *  Material's replay_5 or Apple's gobackward.5 (2026-12-22, the user): those
 *  need their figure inside, four pixels tall in a 12 px icon, and without
 *  it the arrow is ResetIcon (icons.tsx) — the sliders' own reset in this
 *  very player. Nor rewindIcon's bar and triangle, which is back to the
 *  start. */
export const skipIcon = (dir: 'back' | 'forward', size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><g${dir === 'forward' ? ' transform="matrix(-1 0 0 1 24 0)"' : ''}><polygon points="12 5 2 12 12 19"/><polygon points="22 5 12 12 22 19"/></g></svg>`;

export const repeatIcon =(size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`;

/** A passage's start `[←` or end `→]`: the end is the start mirrored, so the
 *  two cannot differ. They were text, and IBM Plex ships without ← and → in
 *  its latin subset: the phone's own font drew them, lopsided on some Android
 *  devices (2026-10-16). */
export const boundIcon = (side: 'in' | 'out', size = 14): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g${side === 'out' ? ' transform="matrix(-1 0 0 1 24 0)"' : ''}><path d="M7 4H4v16h3"/><path d="M20 12H9"/><polyline points="13 8 9 12 13 16"/></g></svg>`;

/** A quaver: the score's own notes heard over the recording (the audio
 *  sync's voice, 2026-11-28). */
export const noteIcon = (size = 14): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l8 3"/><circle cx="6" cy="18" r="3"/></svg>`;

/** The passage's bounds taken off: the cross the score viewer's transport has
 *  (abcViewer.ts, CrossIcon), for the audio player's too (2026-11-28, the user). */
export const crossIcon = (size = 14): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

export const downloadIcon =(size = 12): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
