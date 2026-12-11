// The AudioWorklet processor that plays the Android app's system-audio capture
// into a MediaStream (systemAudioCapture.ts). A file of its own, loaded by URL,
// for the reason session/audio/pcmForwarder.worklet.js gives. Its name is
// systemAudioCapture.ts's PROCESSOR_NAME.
//
// `prime`: what is buffered before the first sample goes out, and again after
// running dry. `max`: past this, the oldest samples go — the page was busy and
// the delay must not grow for the rest of the live.

class PcmFeeder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.prime = options.processorOptions.prime;
    this.max = options.processorOptions.max;
    this.queue = [];
    this.head = 0;
    this.buffered = 0;
    this.primed = false;
    this.port.onmessage = (e) => {
      const chunk = e.data;
      this.queue.push(chunk);
      this.buffered += chunk.length;
      while (this.buffered > this.max && this.queue.length > 1) {
        const dropped = this.queue.shift();
        this.buffered -= dropped.length - this.head;
        this.head = 0;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!this.primed) {
      if (this.buffered < this.prime) return true;
      this.primed = true;
    }
    let i = 0;
    while (i < out.length && this.queue.length > 0) {
      const chunk = this.queue[0];
      const n = Math.min(out.length - i, chunk.length - this.head);
      out.set(chunk.subarray(this.head, this.head + n), i);
      i += n;
      this.head += n;
      this.buffered -= n;
      if (this.head === chunk.length) { this.queue.shift(); this.head = 0; }
    }
    if (i < out.length) this.primed = false;
    return true;
  }
}
registerProcessor('cadence-pcm-feeder', PcmFeeder);
