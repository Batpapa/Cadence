import type { ComponentChildren } from 'preact';
import { CadenceMark } from './cadenceMark';

/**
 * A screen shown before the app is, in the welcome screen's manner: the mark
 * drawn in a loop, a line saying what is happening, a second one below, how far
 * along, and whatever buttons the caller adds. The Android app's update screen
 * (native/updateOverlay.tsx) and the identity rename's (identityRenameScreen.tsx)
 * — the user wanted the second to look like the first.
 */

// The device's own way of writing it ("42 %" in French, "42%" in English).
const PERCENT = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 0 });

export function BootScreenBody({ title, detail, percent, looping = true, children }: {
  title: string;
  detail?: ComponentChildren;
  /** 0–100; nothing shown at 0 or 100, nor when null. */
  percent?: number | null;
  /** The mark loops while something is under way, and stands still otherwise. */
  looping?: boolean;
  children?: ComponentChildren;
}) {
  const p = percent ?? null;
  return (
    <div class="w-full max-w-[352px] mx-4 flex flex-col items-center text-center">
      <div class="mb-[22px] w-[78px] h-[78px]"><CadenceMark size={78} looping={looping} /></div>
      <p class="text-[15px] text-primary">{title}</p>{/* ui-ok: Vitrine register */}
      {(detail || (p !== null && p > 0 && p < 100)) && (
        <p class="text-[13.5px] text-muted mt-1.5">{/* ui-ok: Vitrine register */}
          {detail}
          {p !== null && p > 0 && p < 100 && <span class="tabular-nums"> {PERCENT.format(p / 100)}</span>}
        </p>
      )}
      {children}
    </div>
  );
}
