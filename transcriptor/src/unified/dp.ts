// decoder.ts decode()'s dynamic programme run incrementally: each candidate boundary added as soon
// as it is decided, the best path to "now" read at any moment (its last segment still open, so
// provisional where it is recent), and the exact settled prefix — the boundary every path still
// alive goes through, whatever comes next — finalised and forgotten, so that hours of audio hold
// only the last few seconds of boundaries. Fed every candidate of a recording and read to its end,
// it gives decode()'s path exactly (incremental-decoder/p0/lib/dp.mjs IncrementalDP == batchDP,
// outside the repo, of which this is a port).
//
// SoftDP: the same semi-Markov model summed instead of maximised (forward sums at each boundary, a
// backward pass over the boundaries a segment covering t can touch): each state's probability at a
// frame given everything heard so far, the Play-along's soft evidence.

import { DEFAULTS, type DecoderOptions } from '../decoder.ts';

const S = 13;

/** A segment of the path: frames [t0, t1), class k (12 = rest), the class's mean share (power). */
export interface Segment { t0: number; t1: number; k: number; power: number }

interface Settings { minF: number; maxF: number; minRest: number; cutCost: number; onsetGain: number; repeatCost: number; repeatGain: number }
function settings(options: DecoderOptions = {}): Settings {
  const o = { ...DEFAULTS, ...options };
  const minF = o.minFrames ?? 4, maxF = o.maxFrames ?? 600;
  return { minF, maxF, minRest: Math.min(minF, o.minRestFrames ?? minF), cutCost: o.cutCost!, onsetGain: o.onsetGain!, repeatCost: o.repeatCost!, repeatGain: o.repeatGain! };
}

/** A row of 13 frame scores (prefix sums) and of 12 class shares (prefix sums) at some frame. */
export interface Rows { E: Float64Array; e: number; P: Float64Array; p: number }

/** Per-boundary arrays, indexed by the boundary's number from the start (never renumbered): those
 *  before `base` are forgotten, the storage compacted now and then. */
class Store {
  cap = 64;
  off = 0;
  base = 0;
  nb = 0;
  readonly arrays: { a: Float64Array | Int32Array | Int8Array; w: number }[] = [];
  add<A extends Float64Array | Int32Array | Int8Array>(make: (n: number) => A, w: number): number {
    this.arrays.push({ a: make(this.cap * w), w });
    return this.arrays.length - 1;
  }
  /** Room for one more boundary. */
  grow(): void {
    if (this.nb - this.off < this.cap) return;
    const held = this.nb - this.base;
    if (this.base - this.off >= held && this.base > this.off) {
      for (const x of this.arrays) x.a.copyWithin(0, (this.base - this.off) * x.w, (this.nb - this.off) * x.w);
    } else {
      const cap = Math.max(64, 2 * (held + 1));
      for (const x of this.arrays) {
        const b = new (x.a.constructor as { new (n: number): Float64Array | Int32Array | Int8Array })(cap * x.w);
        b.set(x.a.subarray((this.base - this.off) * x.w, (this.nb - this.off) * x.w));
        x.a = b;
      }
      this.cap = cap;
    }
    this.off = this.base;
  }
}

/** The incremental Viterbi programme over candidate boundaries. */
export class ViterbiDP {
  private readonly s: Settings;
  private readonly st = new Store();
  private B!: Int32Array; private D!: Float64Array; private M!: Float64Array; private Mk!: Int8Array;
  private back!: Int32Array; private backK!: Int8Array; private Er!: Float64Array; private Pr!: Float64Array;
  /** The finalised boundary (every path goes through it, in state finK), and its frame. */
  private finI = 0;
  private finK = 0;
  /** Boundary operations (cost). */
  ops = 0;

  constructor(options: DecoderOptions, start: Rows) {
    this.s = settings(options);
    const st = this.st;
    st.add(n => new Int32Array(n), 1); st.add(n => new Float64Array(n), S); st.add(n => new Float64Array(n), S); st.add(n => new Int8Array(n), S);
    st.add(n => new Int32Array(n), S); st.add(n => new Int8Array(n), S); st.add(n => new Float64Array(n), S); st.add(n => new Float64Array(n), 12);
    this.bind();
    // boundary 0, frame 0: any state may start
    st.nb = 1;
    this.B[0] = 0;
    for (let k = 0; k < S; k++) { this.D[k] = 0; this.M[k] = 0; this.Mk[k] = -1; this.back[k] = -1; this.Er[k] = start.E[start.e + k]!; }
    for (let k = 0; k < 12; k++) this.Pr[k] = start.P[start.p + k]!;
  }
  private bind(): void {
    const a = this.st.arrays;
    this.B = a[0]!.a as Int32Array; this.D = a[1]!.a as Float64Array; this.M = a[2]!.a as Float64Array; this.Mk = a[3]!.a as Int8Array;
    this.back = a[4]!.a as Int32Array; this.backK = a[5]!.a as Int8Array; this.Er = a[6]!.a as Float64Array; this.Pr = a[7]!.a as Float64Array;
  }

  /** The last boundary's frame. */
  get lastFrame(): number { return this.B[this.st.nb - 1 - this.st.off]!; }
  /** The frame up to which the path is final. */
  get settledFrame(): number { return this.B[this.finI - this.st.off]!; }
  /** Boundaries held (the memory checks). */
  get held(): number { return this.st.cap; }

  /** A decided candidate boundary at frame t (increasing), with the scores' prefix rows at t and
   *  the normalised onset values there. */
  add(t: number, r: Rows, odf: number, flux: number): void {
    this.st.grow();
    this.bind();
    const { B, D, M, Mk, back, backK, Er, Pr } = this, { minF, maxF, minRest } = this.s, off = this.st.off, base = this.st.base;
    const j = this.st.nb++, jj = j - off;
    B[jj] = t;
    for (let k = 0; k < S; k++) { D[jj * S + k] = -Infinity; Er[jj * S + k] = r.E[r.e + k]!; }
    for (let k = 0; k < 12; k++) Pr[jj * 12 + k] = r.P[r.p + k]!;
    for (let i2 = j - 1; i2 >= base; i2--) {
      const ii = i2 - off, len = t - B[ii]!;
      if (len > maxF && i2 < j - 1) break;
      const inner = i2 > 0;
      if (len < minRest && inner) continue;
      for (let k = 0; k < S; k++) {
        if (k < 12 && len < minF && inner) continue;
        const m = M[ii * S + k]!;
        if (m === -Infinity) continue;
        const v = m + Er[jj * S + k]! - Er[ii * S + k]!;
        if (v > D[jj * S + k]!) { D[jj * S + k] = v; back[jj * S + k] = i2; backK[jj * S + k] = Mk[ii * S + k]!; }
      }
      this.ops++;
    }
    // the ways to start a segment at this boundary
    const { cutCost, onsetGain, repeatCost, repeatGain } = this.s;
    const cut = -cutCost + onsetGain * Math.log(1 + odf), rep = -repeatCost + repeatGain * Math.log(1 + flux);
    for (let k = 0; k < S; k++) {
      let best = -Infinity, arg = 0;
      for (let q = 0; q < S; q++) {
        const d = D[jj * S + q]!;
        if (d === -Infinity) continue;
        let v = d + cut;
        if (q === k) { if (k === 12) continue; v += rep; }
        if (v > best) { best = v; arg = q; }
      }
      M[jj * S + k] = best; Mk[jj * S + k] = arg;
    }
  }

  /** The segment from boundary i to frame t1 in state k, P[p..] the share prefix row at t1. */
  private seg(i: number, k: number, t1: number, P: Float64Array, p: number): Segment {
    const off = this.st.off, t0 = this.B[i - off]!;
    return { t0, t1, k, power: (P[p + k]! - this.Pr[(i - off) * 12 + k]!) / (t1 - t0) };
  }

  /** The best path to frame tEnd (> the last boundary), as if the recording ended there: its
   *  segments back to the first one starting at or before `since`, or to the settled frame (the
   *  segments before it are final: settle() handed them out). */
  pathTo(tEnd: number, end: Rows, since = 0): Segment[] {
    const { B, M, Mk, back, backK, Er } = this, maxF = this.s.maxF, off = this.st.off, base = this.st.base;
    const last = this.st.nb - 1;
    const endVal = new Float64Array(S).fill(-Infinity), endI = new Int32Array(S).fill(-1);
    for (let i2 = last; i2 >= base; i2--) {
      const ii = i2 - off, len = tEnd - B[ii]!;
      if (len > maxF && i2 < last) break;
      if (len <= 0) continue;
      for (let k = 0; k < S; k++) {
        const m = M[ii * S + k]!;
        if (m === -Infinity) continue;
        const v = m + end.E[end.e + k]! - Er[ii * S + k]!;
        if (v > endVal[k]!) { endVal[k] = v; endI[k] = i2; }
      }
      this.ops++;
    }
    let best = -Infinity, bk = 0;
    for (let k = 0; k < S; k++) if (endVal[k]! > best) { best = endVal[k]!; bk = k; }
    const bi = endI[bk]!;
    if (bi < 0) return [];
    const segs = [this.segEnd(bi, bk, tEnd, end)];
    const bq = Mk[(bi - off) * S + bk]!;
    let j = bi, k = bq < 0 ? 0 : bq;
    while (j > this.finI && B[j - off]! > since) {
      const i = back[(j - off) * S + k]!;
      if (i < 0) break;
      segs.push(this.seg(i, k, B[j - off]!, this.Pr, (j - off) * 12));
      const pk = backK[(j - off) * S + k]!;
      j = i; k = pk < 0 ? 0 : pk;
    }
    return segs.reverse();
  }
  private segEnd(i: number, k: number, tEnd: number, end: Rows): Segment {
    return this.seg(i, k, tEnd, end.P, end.p);
  }

  /** The path's newly settled segments: the latest node (boundary, state) every path alive goes
   *  through (alive: every state of every boundary a future segment may start from — within maxF
   *  of the next possible boundary, and the last one) is found by walking the paths back together;
   *  the segments up to it are final and handed out, the boundaries before it forgotten. */
  settle(): Segment[] {
    const { B, D, back, backK } = this, maxF = this.s.maxF, off = this.st.off, base = this.st.base;
    const last = this.st.nb - 1, tNow = B[last - off]! + 1;
    let nodes: number[] = [];
    for (let i = last; i >= base; i--) {
      if (tNow - B[i - off]! > maxF && i < last) break;
      for (let k = 0; k < S; k++) if (D[(i - off) * S + k]! > -Infinity) nodes.push(i * S + k);
    }
    if (!nodes.length) return [];
    // the paths walked back together, the latest boundary first, until they all meet
    for (;;) {
      let top = -1;
      for (const x of nodes) if (x > top) top = x;
      const ti = Math.floor(top / S);
      let same = true;
      for (const x of nodes) if (x !== top) { same = false; break; }
      if (same) break;
      if (ti <= this.finI || ti <= base) return [];
      const next = new Set<number>();
      for (const x of nodes) {
        if (Math.floor(x / S) !== ti) { next.add(x); continue; }
        const p = back[x - off * S]!;
        if (p < 0) return [];
        const pk = backK[x - off * S]!;
        next.add(p * S + (pk < 0 ? 0 : pk));
      }
      nodes = [...next];
    }
    const s = Math.floor(nodes[0]! / S), ks = nodes[0]! % S;
    if (s <= this.finI) return [];
    const out: Segment[] = [];
    let j = s, k = ks;
    while (j > this.finI) {
      const i = back[(j - off) * S + k]!;
      out.push(this.seg(i, k, B[j - off]!, this.Pr, (j - off) * 12));
      const pk = backK[(j - off) * S + k]!;
      j = i; k = pk < 0 ? 0 : pk;
    }
    this.finI = s; this.finK = ks;
    this.st.base = s;
    return out.reverse();
  }

  /** The state of the final boundary (for the checks). */
  get settledState(): number { return this.finK; }
}

const lse2 = (a: number, b: number): number => (a === -Infinity ? b : b === -Infinity ? a : a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b)));

/** The programme summed instead of maximised, the log-scores scaled by `temp` (below 1: softer):
 *  posteriorAt(tEnd, t) = each state's probability at frame t, the recording taken to end at tEnd.
 *  Queries come in order (t and tEnd never decrease); what no later query or boundary reads is
 *  forgotten. */
export class SoftDP {
  private readonly s: Settings;
  private readonly temp: number;
  private readonly st = new Store();
  private B!: Int32Array; private DA!: Float64Array; private MA!: Float64Array; private Er!: Float64Array; private CR!: Float64Array;

  constructor(options: DecoderOptions, temp: number, start: Rows) {
    this.s = settings(options);
    this.temp = temp;
    const st = this.st;
    st.add(n => new Int32Array(n), 1); st.add(n => new Float64Array(n), S); st.add(n => new Float64Array(n), S); st.add(n => new Float64Array(n), S); st.add(n => new Float64Array(n), 2);
    this.bind();
    st.nb = 1;
    this.B[0] = 0;
    for (let k = 0; k < S; k++) { this.DA[k] = 0; this.MA[k] = 0; this.Er[k] = start.E[start.e + k]!; }
  }
  private bind(): void {
    const a = this.st.arrays;
    this.B = a[0]!.a as Int32Array; this.DA = a[1]!.a as Float64Array; this.MA = a[2]!.a as Float64Array; this.Er = a[3]!.a as Float64Array; this.CR = a[4]!.a as Float64Array;
  }
  get lastFrame(): number { return this.B[this.st.nb - 1 - this.st.off]!; }
  get held(): number { return this.st.cap; }

  add(t: number, r: Rows, odf: number, flux: number): void {
    this.st.grow();
    this.bind();
    const { B, DA, MA, Er, CR } = this, { minF, maxF, minRest } = this.s, off = this.st.off, base = this.st.base, T = this.temp;
    const j = this.st.nb++, jj = j - off;
    B[jj] = t;
    for (let k = 0; k < S; k++) { DA[jj * S + k] = -Infinity; Er[jj * S + k] = r.E[r.e + k]!; }
    for (let i2 = j - 1; i2 >= base; i2--) {
      const ii = i2 - off, len = t - B[ii]!;
      if (len > maxF && i2 < j - 1) break;
      const inner = i2 > 0;
      if (len < minRest && inner) continue;
      for (let k = 0; k < S; k++) {
        if (k < 12 && len < minF && inner) continue;
        const m = MA[ii * S + k]!;
        if (m === -Infinity) continue;
        DA[jj * S + k] = lse2(DA[jj * S + k]!, m + T * (Er[jj * S + k]! - Er[ii * S + k]!));
      }
    }
    const { cutCost, onsetGain, repeatCost, repeatGain } = this.s;
    const cut = -cutCost + onsetGain * Math.log(1 + odf), rep = -repeatCost + repeatGain * Math.log(1 + flux);
    CR[jj * 2] = cut; CR[jj * 2 + 1] = rep;
    for (let k = 0; k < S; k++) {
      let s = -Infinity;
      for (let q = 0; q < S; q++) {
        const d = DA[jj * S + q]!;
        if (d === -Infinity) continue;
        if (q === k && k === 12) continue;
        s = lse2(s, d + T * (cut + (q === k ? rep : 0)));
      }
      MA[jj * S + k] = s;
    }
  }

  /** Each state's probability at frame t given everything up to tEnd (the end row of the scores).
   *  Written into out[0..13). */
  posteriorAt(tEnd: number, end: Rows, t: number, out: Float64Array): void {
    const { B, MA, Er, CR } = this, { maxF, minF, minRest } = this.s, off = this.st.off, base = this.st.base, T = this.temp;
    const last = this.st.nb - 1;
    const Bi = (i: number) => B[i - off]!;
    // boundaries a segment covering t may start at: those <= t within maxF before t (and the one
    // just before t whatever its distance); may end at: boundaries in (t, last], or tEnd
    let lo = last;
    while (lo > base && Bi(lo) > t) lo--;
    const hiStart = lo;
    while (lo > base && t - Bi(lo - 1) <= maxF) lo--;
    const n = last - lo + 1, bs = new Float64Array(n * S).fill(-Infinity), bb = new Float64Array(n * S).fill(-Infinity);
    const segOK = (i: number, len: number, k: number) => { const inner = i > 0; if (len < minRest && inner) return false; if (k < 12 && len < minF && inner) return false; return true; };
    const Ee = (k: number) => end.E[end.e + k]!, Eb = (i: number, k: number) => Er[(i - off) * S + k]!;
    // bs / bb are only read at boundaries after t: the backward pass stops there
    const iStop = Math.max(lo, hiStart + 1);
    for (let i = last; i >= iStop; i--) {
      for (let k = 0; k < S; k++) {
        let s = -Infinity;
        const lenEnd = tEnd - Bi(i);
        if (lenEnd > 0 && (lenEnd <= maxF || i === last)) s = T * (Ee(k) - Eb(i, k));
        for (let j = i + 1; j <= last; j++) {
          const len = Bi(j) - Bi(i);
          if (len > maxF && j > i + 1) break;
          if (!segOK(i, len, k)) continue;
          s = lse2(s, T * (Eb(j, k) - Eb(i, k)) + bb[(j - lo) * S + k]!);
        }
        bs[(i - lo) * S + k] = s;
      }
      if (i > lo || i > 0) {
        // a segment of state k ends at boundary i: what follows
        const cut = CR[(i - off) * 2]!, rep = CR[(i - off) * 2 + 1]!;
        for (let k = 0; k < S; k++) {
          let s = -Infinity;
          for (let q = 0; q < S; q++) { if (q === k && k === 12) continue; const b = bs[(i - lo) * S + q]!; if (b === -Infinity) continue; s = lse2(s, T * (cut + (q === k ? rep : 0)) + b); }
          bb[(i - lo) * S + k] = s;
        }
      }
    }
    // each state at t: segments (i <= hiStart, j > t)
    const post = new Float64Array(S).fill(-Infinity);
    for (let i = hiStart; i >= lo; i--) {
      for (let k = 0; k < S; k++) {
        const m = MA[(i - off) * S + k]!;
        if (m === -Infinity) continue;
        const lenEnd = tEnd - Bi(i);
        if (tEnd > t && lenEnd > 0 && (lenEnd <= maxF || i === last)) post[k] = lse2(post[k]!, m + T * (Ee(k) - Eb(i, k)));
        for (let j = i + 1; j <= last; j++) {
          if (Bi(j) <= t) continue;
          const len = Bi(j) - Bi(i);
          if (len > maxF && j > i + 1) break;
          if (!segOK(i, len, k)) continue;
          post[k] = lse2(post[k]!, m + T * (Eb(j, k) - Eb(i, k)) + bb[(j - lo) * S + k]!);
        }
      }
    }
    let z = -Infinity;
    for (let k = 0; k < S; k++) z = lse2(z, post[k]!);
    for (let k = 0; k < S; k++) out[k] = z === -Infinity ? 0 : Math.exp(post[k]! - z);
    // what no later query (t, tEnd never decrease) nor boundary (after the last) reads
    let keep = lo;
    const next = Bi(last) + 1;
    let i0 = last;
    while (i0 > base && next - Bi(i0 - 1) <= maxF) i0--;
    keep = Math.min(keep, i0);
    this.st.base = keep;
  }
}
