// The PCM-forwarding AudioWorklet processor (pcmWorklet.ts, attachPcmWorklet).
// A file of its own, loaded by URL, not a Blob URL: /e/OS's Chromium (WebView
// 158.0.8127.42+e1 and its browser, 2026-12-09) refuses every worklet module
// from a blob: URL — « Failed to load worklet module script … (Network error) »
// — and no recording could start there. Its name is pcmWorklet.ts's
// PROCESSOR_NAME.

class PcmForwarder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.chunkSize = options.processorOptions.chunkSize;
    this.debug = options.processorOptions.debug;
    this.buf = new Float32Array(this.chunkSize);
    this.fill = 0;
    this.out = this.port;
    // Pausing gates HERE rather than suspending the AudioContext - see
    // LiveStreamSource.suspend() for why that had to change.
    this.paused = false;
    this.calls = 0;
    this.posts = 0;
    this.hadInput = null;
    this.port.onmessage = (e) => {
      if (!e.data) return;
      if (e.data.port) this.out = e.data.port;
      if (typeof e.data.paused === 'boolean') {
        this.paused = e.data.paused;
        if (this.debug) console.log('[live] worklet paused=' + this.paused + ' t=' + currentTime.toFixed(2));
      }
    };
  }
  process(inputs) {
    this.calls++;
    const ch = inputs[0] && inputs[0][0];
    if (this.debug) {
      const has = !!ch;
      if (has !== this.hadInput) {
        this.hadInput = has;
        console.log('[live] worklet input ' + (has ? 'PRESENT' : 'ABSENT')
          + ' chans=' + (inputs[0] ? inputs[0].length : 'noInput')
          + ' calls=' + this.calls + ' posts=' + this.posts + ' t=' + currentTime.toFixed(2));
      }
      if (this.calls % 750 === 0) {
        console.log('[live] worklet alive calls=' + this.calls + ' posts=' + this.posts
          + ' paused=' + this.paused + ' fill=' + this.fill + ' t=' + currentTime.toFixed(2));
      }
    }
    if (!ch || this.paused) return true;
    let i = 0;
    while (i < ch.length) {
      const n = Math.min(ch.length - i, this.chunkSize - this.fill);
      this.buf.set(ch.subarray(i, i + n), this.fill);
      this.fill += n;
      i += n;
      if (this.fill === this.chunkSize) {
        const copy = this.buf.slice(0);
        // When it was captured, for the worker to tell sound that was lost
        // from sound that waited (ffWorker.ts, padToWallClock). The wall
        // clock, not currentFrame: the context's own counter does not move
        // over the blocks the browser skips.
        this.out.postMessage({ buffer: copy.buffer, at: Date.now() }, [copy.buffer]);
        this.fill = 0;
        this.posts++;
      }
    }
    return true;
  }
}
registerProcessor('cadence-pcm-forwarder', PcmForwarder);
