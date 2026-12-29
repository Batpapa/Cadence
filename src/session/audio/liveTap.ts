import { computed, signal } from '@preact/signals';

// ── A live recording's sound, lent to the Play-along ─────────────────────────
// Since 2026-12-27 (the user, on a tester's proposal): the Play-along opened
// during a live listens to the live's own graph rather than to a second
// microphone — a second capture is what an iPhone has been seen to answer
// with NotReadableError (sources.ts, reacquireMic), and the live would be the
// one to lose. A module of its own, which the score viewer imports without
// the live session: the source lends (sources.ts), the Play-along borrows
// (playAlongClient.ts, borrowPlayAlong).

export interface LiveTap {
  /** What the live records: the microphone, or the device's sound. */
  readonly kind: 'mic' | 'device';
  readonly context: AudioContext;
  /** What the live's source feeds, whichever track is plugged in now (a
   *  released pause and a lost microphone each plug a new one): plug into it
   *  and unplug from it — never disconnect it. */
  readonly input: AudioNode;
  /** The live's recorded stream (sources.ts, recordingStream). */
  readonly recordingStream: MediaStream;
  readonly recordingChannels: 1 | 2;
  /** The current track's input latency, seconds; null when the browser does
   *  not say. */
  inputLatency(): number | null;
  /** `fn` once the live stops, just before its context closes — and the way
   *  to stop hearing of it. */
  onClose(fn: () => void): () => void;
}

const lent = signal<LiveTap | null>(null);

/** The live recording's sound, while there is one. */
export function liveTap(): LiveTap | null {
  return lent.peek();
}

/** Whether a live listens to the room: what a loudspeaker plays goes into its
 *  analysis. Not the device's sound, Cadence's own being left out of it. */
export const liveAtMicrophone = computed(() => lent.value?.kind === 'mic');

/** Lends a live source's sound until `withdraw`, which tells every borrower
 *  first. A borrower that throws is logged: it never stops the live's own
 *  stop. */
export function lendLiveTap(tap: Omit<LiveTap, 'onClose'>): { withdraw(): void } {
  const listeners = new Set<() => void>();
  const shown: LiveTap = {
    ...tap,
    onClose: (fn) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
  lent.value = shown;
  return {
    withdraw: () => {
      if (lent.peek() === shown) lent.value = null;
      for (const fn of [...listeners]) {
        try { fn(); } catch (err) { console.error('[live tap]', err); }
      }
      listeners.clear();
    },
  };
}
