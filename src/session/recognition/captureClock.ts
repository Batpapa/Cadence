// #16: on a long live session (phone, hours, real CPU contention), the browser
// can skip audio worklet render quanta entirely (a well-known glitch under
// load); those samples never arrive at all, so the count of those heard — the
// recording's only clock — silently falls behind real elapsed time. This says
// how much is missing, for ffWorker.ts to put silence in its place. Live path
// only: a file has its own catch-up, on its timestamps
// (streamingFileSource.ts).

/** Under this much missing, nothing is: the jitter of the chunks, and the
 *  drift of the sound card's clock against the system's. */
const MARGIN_S = 1;

export class CaptureClock {
  /** The wall clock at the recording's sample 0, pauses taken out. Null: not
   *  known yet, the first chunk captured from `resumedAtMs` on sets it. */
  private anchorMs: number | null = null;
  private resumedAtMs = 0;

  constructor(private readonly rate: number) {}

  /** A deliberate pause ended at `at`: not lost audio. Set by the first chunk
   *  after it rather than here: an iPhone takes seconds to give the microphone
   *  back, and what waited in the queue from before the pause belongs to
   *  before it. */
  resume(at: number): void {
    this.anchorMs = null;
    this.resumedAtMs = at;
  }

  /** The samples missing before a chunk whose last sample was captured at
   *  `at`, `heard` samples having come before it. `at` is the worklet's own
   *  clock (pcmForwarder.worklet.js), not the moment the chunk is read: a
   *  worker busy for seconds took the chunks waiting for it as lost, and
   *  silence was added to sound that was all there (2026-12-29).
   *
   *  Nothing under the margin, then the WHOLE hole: filled down to the margin
   *  only, the first real hole used it up, and from there on every hiccup of
   *  the two clocks was filled, each starting the tempo again. */
  missing(at: number, heard: number): number {
    if (this.anchorMs === null) {
      if (at >= this.resumedAtMs) this.anchorMs = at - (heard / this.rate) * 1000;
      return 0;
    }
    const missing = Math.round(((at - this.anchorMs) / 1000) * this.rate) - heard;
    return missing > MARGIN_S * this.rate ? missing : 0;
  }
}
