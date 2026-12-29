import { PEAK_BUCKET_S } from '../boundEditorModel';
import { isRead, levelOver, type PeakBuffer } from '../audio/localWaveform';

// ── Drawing a stretch of a recording on a canvas ─────────────────────────────
// The bound editor's (BoundEditor.tsx) and the audio player's loop editor's
// (components/loopEditor.tsx): the same strips, drawn the same way. Moved here
// from BoundEditor.tsx on 2026-12-22, unchanged, so the loop editor does not
// pull the whole bound editor in with it.

export const fmtFine = (s: number): string => {
  const m = Math.floor(Math.max(0, s) / 60);
  const r = Math.max(0, s) - m * 60;
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(2)}`;
};
export const fmtShort = (s: number): string => {
  const m = Math.floor(Math.max(0, s) / 60);
  return `${m}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
};
export const fmtDelta = (d: number): string => `${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(2)} s`;

export const cssVar = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';

/** Sizes a canvas to its box in real device pixels and hands back a context
 *  whose coordinates are plain layout pixels.
 *
 *  The scale is read from the bounding rect rather than assumed to be the
 *  device ratio: the app can be under a CSS zoom on <html>, which multiplies
 *  the rect without touching clientWidth (see the zoom note in utils). Drawing
 *  through the ratio alone would then be soft on exactly the strips that are
 *  meant to be read to the pixel. */
export function fitCanvas(cv: HTMLCanvasElement, box: HTMLElement): { g: CanvasRenderingContext2D; w: number; h: number } | null {
  const w = box.clientWidth, h = box.clientHeight;
  if (w <= 0 || h <= 0) return null;
  const rect = box.getBoundingClientRect();
  const scale = (rect.width / w) * Math.min(3, window.devicePixelRatio || 1);
  const bw = Math.max(1, Math.round(w * scale)), bh = Math.max(1, Math.round(h * scale));
  if (cv.width !== bw) cv.width = bw;
  if (cv.height !== bh) cv.height = bh;
  const g = cv.getContext('2d');
  if (!g) return null;
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

/** The envelope, drawn as a mirrored bar per pixel column.
 *
 *  A column nobody has decoded yet is a hairline, never a bar: an unread
 *  stretch drawn at zero height is indistinguishable from silence, and the one
 *  thing this strip must not do is invent a pause where the file has music. */
export function drawWave(
  g: CanvasRenderingContext2D, w: number, yTop: number, yH: number,
  t0: number, t1: number, buf: PeakBuffer | null, inFrom: number, inTo: number,
): void {
  const mid = yTop + yH / 2, half = yH / 2 - 1;
  const cOut = cssVar('--color-dim'), cIn = cssVar('--color-accent');
  const perPx = (t1 - t0) / w;
  for (let x = 0; x < w; x++) {
    const ta = t0 + x * perPx;
    const inside = ta >= inFrom && ta < inTo;
    if (!buf || !isRead(buf, ta)) {
      g.globalAlpha = .2;
      g.fillStyle = cOut;
      g.fillRect(x, mid - .5, 1, 1);
      continue;
    }
    const level = perPx <= PEAK_BUCKET_S ? levelOver(buf, ta, ta + PEAK_BUCKET_S) : levelOver(buf, ta, ta + perPx);
    const bar = Math.max(1, level * half);
    g.globalAlpha = inside ? .95 : .5;
    g.fillStyle = inside ? cIn : cOut;
    g.fillRect(x, mid - bar, 1, bar * 2);
  }
  g.globalAlpha = 1;
}
