// decoder.ts resample() fed a chunk at a time: the same samples, bit for bit, whatever the chunking
// (linear interpolation at the same positions i x from / to; at the very end the last sample held).

export interface StreamResampler {
  push(chunk: Float32Array): Float32Array;
  /** The last samples (the input's length is now known). */
  finish(): Float32Array;
}

export function createResampler(from: number, to: number): StreamResampler {
  const step = from / to;
  // the input samples from index `first` on (those the next outputs still read)
  let buf = new Float32Array(1024), first = 0, have = 0, next = 0;
  const append = (chunk: Float32Array) => {
    const keep = Math.max(0, Math.min(have, Math.floor(next * step)) - first);
    const held = have - first - keep;
    if (held + chunk.length > buf.length) {
      const b = new Float32Array(Math.max(2 * buf.length, held + chunk.length));
      b.set(buf.subarray(keep, keep + held));
      buf = b;
    } else buf.copyWithin(0, keep, keep + held);
    first += keep;
    buf.set(chunk, held);
    have += chunk.length;
  };
  /** Outputs next .. end - 1. */
  const out = (end: number) => {
    const r = new Float32Array(Math.max(0, end - next));
    for (let o = 0; next < end; o++) {
      const x = next++ * step, k = Math.floor(x), f = x - k;
      const a = k < have ? buf[k - first]! : 0, b = k + 1 < have ? buf[k + 1 - first]! : a;
      r[o] = a * (1 - f) + b * f;
    }
    return r;
  };
  return {
    push(chunk) {
      if (from === to) return chunk;
      append(chunk);
      // the outputs whose two samples are in (and that the input's end, whenever it comes, keeps)
      const most = Math.floor((have * to) / from);
      let end = next;
      while (end < most && Math.floor(end * step) + 1 < have) end++;
      return out(end);
    },
    finish() {
      if (from === to) return new Float32Array(0);
      return out(Math.floor((have * to) / from));
    },
  };
}
