// The stamped-chunks AudioWorklet processor, for the Play-along (pcmWorklet.ts,
// attachStampedPcmWorklet). A file of its own, loaded by URL, for the reason
// pcmForwarder.worklet.js gives. Its name is pcmWorklet.ts's STAMPED_NAME.

class PcmStamped extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.chunkSize = options.processorOptions.chunkSize;
    this.buf = new Float32Array(this.chunkSize);
    this.fill = 0;
    this.out = this.port;
    this.stopped = false;
    // `stop`: the Play-along let go of a live's context, which goes on — a
    // processor returning true would be kept running there for ever.
    this.port.onmessage = (e) => {
      if (e.data && e.data.port) this.out = e.data.port;
      if (e.data && e.data.stop) this.stopped = true;
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let i = 0;
    while (i < ch.length) {
      const n = Math.min(ch.length - i, this.chunkSize - this.fill);
      this.buf.set(ch.subarray(i, i + n), this.fill);
      this.fill += n;
      i += n;
      if (this.fill === this.chunkSize) {
        const copy = this.buf.slice(0);
        this.out.postMessage({ pcm: copy, end: currentFrame + i }, [copy.buffer]);
        this.fill = 0;
      }
    }
    return true;
  }
}
registerProcessor('cadence-pcm-stamped', PcmStamped);
