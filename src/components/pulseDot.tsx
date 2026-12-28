import { useEffect, useRef } from 'preact/hooks';
import { onLiveFrame } from './liveFrames';

/** The slow fade of Tailwind's `animate-pulse` (full, half, full in 2 s), on
 *  the clock of a recording's animations (liveFrames.ts). */
export const pulseOpacity = (ms: number): number => 0.75 + 0.25 * Math.cos(Math.PI * ms / 1000);

/** A round dot, its size and colour in `class`, that fades in and out while
 *  `pulsing`. */
export function PulseDot({ pulsing = true, class: className }: { pulsing?: boolean; class: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!pulsing || !el) return;
    const stop = onLiveFrame('dot', ms => { el.style.opacity = pulseOpacity(ms).toFixed(3); });
    return () => { stop(); el.style.opacity = ''; };
  }, [pulsing]);
  return <span ref={ref} class={`rounded-full shrink-0 ${className}`} />;
}
