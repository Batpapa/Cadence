// Streaming building blocks of the unified decoder: per-frame stores that forget what no reader
// needs any more, and the running statistics the front computes frame by frame. Each one does the
// SAME floating-point operations, in the same order, as the whole-recording loops of the research
// front it was ported from (incremental-decoder/p0/lib/front.mjs, outside the repo): a recording fed
// in any chunks gives bit-identical numbers to the same recording decoded at once.

/** Rows of `width` values per frame of a stream, frames `base` .. `end - 1` held: rows are appended
 *  in order and dropped from the front once their readers have moved past them, so that hours of
 *  audio hold only the frames a window still reads. Indices are absolute frame numbers. */
export class FrameRows<A extends Float32Array | Float64Array> {
  readonly width: number;
  /** The storage (reallocated as it grows or compacts: read it again after `push`). Row t starts
   *  at index `(t - off) * width`. */
  data: A;
  off = 0;
  base = 0;
  end = 0;
  private readonly make: (n: number) => A;
  // (no parameter properties: Node runs these sources by stripping the types, see README)
  constructor(width: number, make: (n: number) => A, rows = 64) {
    this.width = width;
    this.make = make;
    this.data = make(Math.max(1, rows) * width);
  }
  /** Appends a row (zeros when none is given) and returns its frame number. */
  push(row?: ArrayLike<number>): number {
    const w = this.width;
    if ((this.end - this.off + 1) * w > this.data.length) {
      const held = this.end - this.base;
      if (this.base - this.off >= held && this.base > this.off) {
        // the dropped rows are at least half the storage: slide the held ones down
        this.data.copyWithin(0, (this.base - this.off) * w, (this.end - this.off) * w);
        this.data.fill(0, held * w);
      } else {
        const b = this.make(Math.max(64, 2 * (held + 1)) * w);
        b.set(this.data.subarray((this.base - this.off) * w, (this.end - this.off) * w));
        this.data = b;
      }
      this.off = this.base;
    }
    const t = this.end++;
    if (row) this.data.set(row, (t - this.off) * w);
    return t;
  }
  /** Where row t starts in `data` (throws when the row is not held: a reader's bookkeeping bug). */
  at(t: number): number {
    if (t < this.base || t >= this.end) throw new Error(`FrameRows: row ${t} not held (${this.base}..${this.end - 1})`);
    return (t - this.off) * this.width;
  }
  get(t: number, k = 0): number {
    return this.data[this.at(t) + k]!;
  }
  /** Rows before t are no longer read. */
  drop(t: number): void {
    if (t > this.base) this.base = Math.min(t, this.end);
  }
  /** Rows held (for the memory checks). */
  get held(): number {
    return this.end - this.base;
  }
  /** Storage allocated, in values. */
  get capacity(): number {
    return this.data.length;
  }
}

export const f32 = (n: number): Float32Array => new Float32Array(n);
export const f64 = (n: number): Float64Array => new Float64Array(n);

/** A quantile over a multiset of positive values: a log-spaced histogram (1/64 of a decade a bin,
 *  1e-12 to 1e12), values added in any order (the counts are exact integers). */
export class RunningQuantile {
  private readonly lo: number;
  private readonly k = 64;
  private readonly bins: Float64Array;
  private n = 0;
  private zeros = 0;
  constructor(lo = 1e-12, hi = 1e12) {
    this.lo = Math.log10(lo);
    this.bins = new Float64Array(Math.ceil((Math.log10(hi) - this.lo) * this.k) + 1);
  }
  private binOf(v: number): number {
    return Math.max(0, Math.min(this.bins.length - 1, Math.floor((Math.log10(v) - this.lo) * this.k)));
  }
  /** Values held. */
  get count(): number { return this.n; }
  add(v: number): void {
    if (!(v > 0)) { this.zeros++; this.n++; return; }
    this.bins[this.binOf(v)]!++;
    this.n++;
  }
  q(p: number): number {
    if (!this.n) return 0;
    let need = p * (this.n - 1) - this.zeros;
    if (need < 0) return 0;
    for (let b = 0; b < this.bins.length; b++) { need -= this.bins[b]!; if (need < 0) return Math.pow(10, this.lo + (b + 0.5) / this.k); }
    return Math.pow(10, this.lo + this.bins.length / this.k);
  }
  /** The p-quantile of the values plus K virtual values S (a seed), without adding them: the seed
   *  shares its bin with the data, as if it had been added. */
  qWith(p: number, S: number, K: number): number {
    const N = this.n + K;
    if (!N) return 0;
    let need = p * (N - 1) - this.zeros;
    if (need < 0) return 0;
    const bS = S > 0 ? this.binOf(S) : -1;
    for (let b = 0; b < this.bins.length; b++) {
      if (b === bS) need -= K;
      need -= this.bins[b]!;
      if (need < 0) return Math.pow(10, this.lo + (b + 0.5) / this.k);
    }
    return Math.pow(10, this.lo + this.bins.length / this.k);
  }
}

/** The k-th smallest of v[0..n) (Hoare's selection, v reordered), as salience.ts' select. */
export function select(v: Float32Array, n: number, k: number): number {
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const pivot = v[(lo + hi) >> 1]!;
    let i = lo, j = hi;
    while (i <= j) {
      while (v[i]! < pivot) i++;
      while (v[j]! > pivot) j--;
      if (i <= j) { const t = v[i]!; v[i] = v[j]!; v[j] = t; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else return v[k]!;
  }
  return v[k]!;
}

/** A source of per-frame values for the running statistics below. */
export interface Scalars { get(t: number): number }

/** Each value over the mean of everything since the start up to t + A (decoder.ts norm(), made
 *  running). Frames are asked for in order; the sum is updated by the same additions as the batch loop. */
export class RunningMean {
  private s = 0;
  private upto = 0;
  private readonly A: number;
  constructor(A: number) {
    this.A = A;
  }
  /** Frames the mean of t reads up to (exclusive), the end unknown. */
  needs(t: number): number {
    return t + this.A + 1;
  }
  /** The mean at t (frames asked in order), N the frames there are (Infinity: unknown). */
  mean(t: number, x: Scalars, N: number): number {
    const end = Math.min(N, t + this.A + 1);
    while (this.upto < end) this.s += x.get(this.upto++);
    return this.s / this.upto;
  }
  /** The oldest frame still to be read (none behind the sum). */
  get oldest(): number {
    return this.upto;
  }
}

/** onsets.ts overLocalMedian made running and causal: each value minus the median of the 2 span
 *  frames ending at t, the median read every span / 8 frames. */
export class LocalMedian {
  private readonly span: number;
  private readonly step: number;
  private med = 0;
  private readonly win: number[] = [];
  constructor(span: number) {
    this.span = span;
    this.step = Math.max(1, span >> 3);
  }
  /** Frames the value of t reads up to (exclusive), the end unknown. */
  needs(t: number): number {
    return t + 1;
  }
  /** The value at t (frames asked in order), N the frames there are (Infinity: unknown). */
  at(t: number, x: Scalars, N: number): number {
    if (t % this.step === 0) {
      const win = this.win;
      win.length = 0;
      const lo = Math.max(0, t - 2 * this.span + 1), hi = Math.min(N, t + 1);
      for (let u = lo; u < hi; u++) win.push(x.get(u));
      win.sort((a, b) => a - b);
      this.med = win[win.length >> 1] ?? 0;
    }
    return Math.max(0, x.get(t) - this.med);
  }
  /** The oldest frame the next values may read. */
  oldest(t: number): number {
    return Math.max(0, t - (t % this.step) - 2 * this.span + 1);
  }
}

/** salience.ts removeSustained made running and causal: each value minus `fraction` x its note's
 *  median over the span frames up to the first frame of its block, blocks
 *  of `stride` frames, the median of every `sub`-th frame. Rows of `width` notes read from
 *  `notes0` on in the source rows. */
export class SustainRemover {
  readonly width: number;
  private readonly notes0: number;
  private readonly span: number;
  private readonly fraction: number;
  private readonly stride: number;
  private readonly sub: number;
  private readonly col: Float32Array;
  /** The medians of the current block. */
  private readonly med: Float32Array;
  private block = -1;
  constructor(width: number, notes0: number, span: number, fraction: number, stride: number, sub = 8) {
    this.width = width;
    this.notes0 = notes0;
    this.span = span;
    this.fraction = fraction;
    this.stride = stride;
    this.sub = sub;
    this.col = new Float32Array(Math.ceil((span + 2) / sub) + 2);
    this.med = new Float32Array(width);
  }
  /** Frames the value of t reads up to (exclusive), the end unknown. */
  needs(t: number): number {
    return t + 1;
  }
  /** The oldest source frame the values from t on may read. */
  oldest(t: number): number {
    return Math.min(t, Math.max(0, Math.floor(t / this.stride) * this.stride - this.span));
  }
  /** Row t cleaned into out[o..o + width) (frames asked in order), N the frames there are. */
  row(t: number, src: FrameRows<Float32Array>, N: number, out: Float32Array, o: number): void {
    const b = Math.floor(t / this.stride), w = this.width, x = src.data;
    if (b !== this.block) {
      this.block = b;
      const tb = b * this.stride;
      const lo = Math.max(0, tb - this.span), hi = Math.min(N, tb + 1);
      const col = this.col;
      for (let n = 0; n < w; n++) {
        let c = 0;
        for (let u = lo; u < hi; u += this.sub) col[c++] = x[src.at(u) + this.notes0 + n]!;
        this.med[n] = c ? select(col, c, c >> 1) : 0;
      }
    }
    const i = src.at(t) + this.notes0;
    for (let n = 0; n < w; n++) { const v = x[i + n]! - this.fraction * this.med[n]!; out[o + n] = v > 0 ? v : 0; }
  }
}
