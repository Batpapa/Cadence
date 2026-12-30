// The unified decoder's front, streamed: from the two analyses (spectrum.ts' short and long
// windows), everything the dynamic programme reads, frame by frame as the analysis frames arrive —
// the frame scores of the 12 classes and the rest (prefix-summed), each class's share, the onset
// function and its candidate boundaries.
//
// It is decoder.ts' prepare() + decode()'s per-frame part, every recording-wide statistic made
// causal (the research front, incremental-decoder/onelane/lib/front.mjs frontOf in its look-ahead-0
// regime with its tuningTau at TUNING_FOLLOW_S, its level at LEVEL_FOLLOW — softvoice/ —, outside
// the repo, of which this is a port that gives bit-identical numbers): nothing is
// read past the frame, every statistic over what has been heard since the start but the
// tuning and a part of the level —
//   tuning                circular mean of the peaks, the older ones fading (over ~60 s: it follows
//                         the sound, recipe.ts TUNING_FOLLOW_S)
//   salience floor        99th percentile of the peaks' magnitudes since the start, -50 dB
//   sustained sound       each note's median over the 10 s up to its block
//   onset local medians   over the 2 x span frames ending at t
//   onset means           running mean since the start
//   voicing level         95th percentile of the short window's sqrt energy since the start, seeded by
//                         the level prior, held at least at the prior and at the frames' own 95th
//                         percentile + 30 dB until music is detected (recipe.ts MUSIC_HOLD: a silent
//                         opening is not heard against itself), and going down with the music when it
//                         grows quieter (recipe.ts LEVEL_FOLLOW)
//   our class view        the short window's autocorrelation (MIDI 48-95), its 10 s median removed
//                         in full (the drone), folded to 12 classes, the 5 strongest kept
// Each statistic is computed as soon as the frames it reads are in; the stream's end is known only
// at finish(), when the medians still open are truncated exactly as at the end of a whole recording.

import { DEFAULTS, ANALYSIS_DEFAULTS } from '../decoder.ts';
import { pitchChange } from '../onsets.ts';
import type { PeaksChunk } from '../spectrum.ts';
import { RATE, SHORT_SIZE, HOP, LONG_SIZE, LONG_HOP, LEVEL_FOLLOW, MUSIC_HOLD, TUNING_FOLLOW_S, type FrontConfig } from './recipe.ts';
import { FrameRows, RunningQuantile, RunningMean, LocalMedian, SustainRemover, f32, f64, type Scalars } from './stats.ts';

/** Salience range (MIDI) and the notes in it, as salience.ts' defaults. */
const LOW = 40, HIGH = 100, NS = HIGH - LOW + 1;
/** Autocorrelation notes (spectrum.ts: MIDI 40..100) and our view's (MIDI 48..95). */
const ACF_LOW = 40, ACF_N = 61, VIEW_LOW = 48, VIEW_N = 48;
/** The view's strongest classes kept per frame. */
const KEEP = 5;
/** The running tuning's sums, per long frame: the past's weight (recipe.ts TUNING_FOLLOW_S). */
const TUNING_DECAY = Math.exp(-LONG_HOP / RATE / TUNING_FOLLOW_S);
/** Ten seconds in short and long frames (the view's drone median, the sustain span). */
const TEN_S = Math.round((10 * RATE) / HOP);

const o = DEFAULTS;
const radius = o.radius!, threshold = o.threshold!, pitchWeight = o.pitchWeight!;
const restLevel = o.restLevel!, restSlope = o.restSlope!, levelPct = o.levelPct!, acfWeight = o.acfWeight!, scoreFloor = o.floor!;
const norm12 = Math.log(1 + 12 * scoreFloor), restScore = Math.log(1 / 12);
const floorScale = Math.pow(10, -o.peakFloorDb! / 20);
/** The music hold (recipe.ts MUSIC_HOLD): the cue's notes in the autocorrelation row, the factor over the background. */
const CUE_LO = VIEW_LOW - ACF_LOW, CUE_N = VIEW_N, holdOverBg = Math.pow(10, MUSIC_HOLD.overBg / 20);
/** The level that follows the sound (recipe.ts LEVEL_FOLLOW): its frames, the most it goes down (a factor). */
const FOLLOW_N = Math.round((LEVEL_FOLLOW.seconds * RATE) / HOP), followDown = Math.pow(10, -LEVEL_FOLLOW.maxDown / 20);
const sustainSpanL = Math.round((o.sustainSpan! * HOP) / LONG_HOP), sustainStrideL = Math.max(1, Math.round((100 * HOP) / LONG_HOP));
const pcLag = Math.max(1, Math.round((4 * HOP) / LONG_HOP)), pcSpan = Math.round((40 * HOP) / LONG_HOP);

/** The analysis settings the recipe reads (decoder.ts analyseAudio's short and long windows). */
export const SHORT_ANALYSIS = { size: SHORT_SIZE, hop: HOP, acf: ANALYSIS_DEFAULTS.acf, acfEvery: ANALYSIS_DEFAULTS.acfEvery, fluxLag: ANALYSIS_DEFAULTS.fluxLag, peaks: false };
export const LONG_ANALYSIS = {
  size: LONG_SIZE, hop: LONG_HOP, fluxLag: 0, hpssTime: Math.max(3, Math.round((ANALYSIS_DEFAULTS.hpssTime! * HOP) / LONG_HOP) | 1),
  hpssFreq: ANALYSIS_DEFAULTS.hpssFreq, maxPeaks: ANALYSIS_DEFAULTS.maxPeaks,
  // (the front reads the long window's peaks only)
  energy: false,
};

// salience.ts' tables (harmonic weights, cos^2 kernel, harmonic offsets in semitones)
const H = 10, KERNEL = 1, KT = 1024;
const WEIGHT = new Float64Array(H + 1), LGH = new Float64Array(H + 1), KERN = new Float64Array(KT + 2);
for (let h = 1; h <= H; h++) { WEIGHT[h] = Math.pow(0.9, h - 1); LGH[h] = 12 * Math.log2(h); }
for (let i = 0; i <= KT + 1; i++) { const c = Math.cos((Math.PI / 2) * Math.min(1, i / KT)); KERN[i] = c * c; }

/** The long frame centred nearest short frame t. */
export const longOf = (t: number): number => Math.round((t * HOP + SHORT_SIZE / 2 - LONG_SIZE / 2) / LONG_HOP);
/** Samples after which short frame t's analysis is known: its short window, and the long frame
 *  under it plus the one after (the harmonic mask's median reads a frame ahead). */
export const readyAt = (t: number): number => Math.max(t * HOP + SHORT_SIZE, (longOf(t) + 2) * LONG_HOP + LONG_SIZE - LONG_HOP);

/** A decided candidate boundary, with what the programme reads at it. */
export interface Candidate { t: number; odf: number; flux: number }

/** Scalars of a FrameRows of width 1. */
class Col implements Scalars {
  readonly r: FrameRows<Float32Array> | FrameRows<Float64Array>;
  constructor(r: FrameRows<Float32Array> | FrameRows<Float64Array>) { this.r = r; }
  get(t: number): number { return this.r.data[this.r.at(t)]!; }
}

/** The onset function (broadband flux and pitch change, each over its local median and its running
 *  mean) and its candidate decisions. */
class Onsets {
  readonly lmFlux = new LocalMedian(40);
  readonly meanFlux = new RunningMean(0);
  readonly lmPc = new LocalMedian(pcSpan);
  readonly meanPc = new RunningMean(0);
  /** (the decision's mean reads the radius ahead, as decoder.ts': the candidate waits for it anyway) */
  readonly meanCand = new RunningMean(radius);
  readonly fluxLM = new FrameRows(1, f32);
  readonly fluxN = new FrameRows(1, f32);
  readonly pcLM = new FrameRows(1, f32);
  readonly pcN = new FrameRows(1, f32);
  readonly odf = new FrameRows(1, f32);
  readonly cands: Candidate[] = [];
  tFluxLM = 0; tFluxN = 0; jPcLM = 0; jPcN = 0; tOdf = 0; tCand = 0;
}

export class StreamFront {
  readonly cfg: FrontConfig;
  private readonly br = new Onsets();
  private readonly view: boolean;
  // stream state
  private Lp = 0; private Sp = 0; private finished = false;
  /** Front frames (short frames under a long frame), known at finish. */
  n = Infinity;
  private L = Infinity; private Ns = Infinity;
  /** Short frames certainly in the front (their long frame is in). */
  private nc = 0;
  // long side
  private readonly pFreq = new FrameRows(1, f32, 4096);
  private readonly pMag = new FrameRows(1, f32, 4096);
  /** Per long frame: first peak, end (global peak indices). */
  private readonly pSpan = new FrameRows(2, f64);
  private gPeaks = 0;
  private tc = 0; private ts = 0;
  /** Running tuning: per frame tu (circular mean so far, the older peaks fading). */
  private readonly tu = new FrameRows(1, f32);
  private readonly rqFloor = new RunningQuantile();
  private readonly fl = new FrameRows(1, f32);
  private readonly salRaw = new FrameRows(2 * NS, f32);
  private readonly clean = new FrameRows(2 * NS, f32);
  private readonly cls = new FrameRows(12, f32);
  private readonly pcRaw = new FrameRows(1, f32);
  private readonly susNote: SustainRemover;
  private readonly susOdd: SustainRemover;
  private jSal = 0; private jClean = 0; private jCls = 0; private jPcRaw = 0;
  // short side
  private readonly vx = new FrameRows(1, f64);
  private readonly fluxRaw = new FrameRows(1, f32);
  private readonly acfRaw = new FrameRows(ACF_N, f32);
  private readonly clsAcf = new FrameRows(12, f32);
  /** Our view per frame: 12 shares and their total. */
  private readonly own = new FrameRows(13, f32);
  private readonly level = new FrameRows(1, f64);
  private readonly susAcf: SustainRemover;
  private readonly susView: SustainRemover | null;
  private readonly rqLevel = new RunningQuantile();
  private lvUpto = 0;
  /** The level that follows the sound: the last FOLLOW_N frames where the detector's rule holds (a
   *  ring, and how many ever entered) and their quantile. */
  private readonly recent = new Float64Array(FOLLOW_N);
  private nRecent = 0;
  private readonly rqRecent = new RunningQuantile();
  /** The music hold: the last W frames' pitched flags (a ring), their count, the first frame where
   *  music is detected. */
  private readonly pitched = new Uint8Array(MUSIC_HOLD.W);
  private nPitched = 0;
  private musicAt = Infinity;
  /** Per short frame, whether it is heard as music: before the onset every frame (the opening enters
   *  the level), from it on the frames where the detector's rule holds (the gate: a short sound then a
   *  long silence, the silence never enters). 1 / 0, kept as long as vx. */
  private readonly heard = new FrameRows(1, f32);
  private tAcf = 0; private tView = 0; private tLevel = 0; private tE = 0;
  // outputs
  /** Prefix-summed frame scores (row r = frames < r): main reading (12 classes + rest), the
   *  opinion's, and each class's share of the long window's salience (notes' power). */
  readonly E = new FrameRows(13, f64);
  readonly Eop: FrameRows<Float64Array> | null;
  readonly P = new FrameRows(12, f64);
  /** Readers' marks: the oldest prefix row, and the oldest short frame whose long rows they read. */
  private readonly keepRows: number[] = [];
  private readonly keepFrames: number[] = [];
  /** Taps (the tests): each front frame's onset value and candidate, its voicing energy and level;
   *  each long frame's tuning (semitones off A = 440) as its salience is made (the recognition's played pitch). */
  tap: { odf?: (t: number, v: number) => void; emit?: (t: number, vx: number, level: number) => void; cand?: (t: number) => void; tuning?: (j: number, tuning: number) => void } | null = null;
  // scratch
  private readonly row61 = new Float32Array(ACF_N);
  private readonly row48 = new Float32Array(VIEW_N);
  private readonly c12 = new Float32Array(12);
  private readonly s12 = new Float32Array(12);
  private readonly pc24 = new Float32Array(24);

  constructor(cfg: FrontConfig) {
    this.cfg = cfg;
    this.view = cfg.viewWeight > 0;
    this.susNote = new SustainRemover(NS, 0, sustainSpanL, o.sustainFraction!, sustainStrideL);
    this.susOdd = new SustainRemover(NS, NS, sustainSpanL, o.sustainFraction!, sustainStrideL);
    this.susAcf = new SustainRemover(ACF_N, 0, o.sustainSpan!, o.sustainFraction!, 100);
    this.susView = this.view ? new SustainRemover(VIEW_N, VIEW_LOW - ACF_LOW, TEN_S, 1, 100) : null;
    // (the same rows, span, stride and step as the autocorrelation's: its medians, read once)
    this.susView?.shareWith(this.susAcf);
    this.Eop = cfg.opinion ? new FrameRows(13, f64) : null;
    this.E.push(); this.P.push(); this.Eop?.push();
  }

  /** A reader of the prefix rows (and of the long rows): its index for release(). */
  addReader(): number {
    this.keepRows.push(0); this.keepFrames.push(0);
    return this.keepRows.length - 1;
  }

  /** The seed level in dB (the level prior), as the research front reports it. */
  get seedDb(): number | null {
    return this.cfg.seedK > 0 ? 20 * Math.log10(this.cfg.seedS) : null;
  }

  /** Samples after which frame t's scores / the candidate decision at t are known (the end of the
   *  stream, once known, clamps t to the last frame). Nothing is read past the frame but the
   *  decision's radius (a local maximum among its neighbours). */
  emitReadyAt(t: number): number { return this.at(t); }
  candReadyAt(t: number): number { return this.at(t + radius); }
  private at(t: number): number { return readyAt(Math.max(0, Math.min(this.n - 1, t))); }

  /** Whether short frame t (pushed, not yet dropped: up to its emission) is heard as music: at or
   *  after the music hold's onset, where the detector's rule holds (always, without the hold). The
   *  device's music level is learned from those frames only (takeLevel.ts). */
  isMusic(t: number): boolean { return !this.cfg.hold || (t >= this.musicAt && this.heard.data[this.heard.at(t)]! > 0); }

  /** Frames whose scores are computed (prefix rows 0..emitted). */
  get emitted(): number { return this.tE; }
  /** Frames whose candidate decision is made. */
  get decided(): number { return this.br.tCand; }
  get isFinished(): boolean { return this.finished; }

  /** The next decided candidate not taken, without taking it. */
  peekCandidate(): Candidate | undefined { return this.br.cands[0]; }
  takeCandidate(): Candidate | undefined { return this.br.cands.shift(); }

  /** The cleaned salience of long frame j (note: all harmonics, odd: odd harmonics), MIDI 40..100,
   *  as an index into `cleanData` (throws when the row is no longer held). */
  cleanAt(j: number, odd: boolean): number { return this.clean.at(j) + (odd ? NS : 0); }
  get cleanData(): Float32Array { return this.clean.data; }
  static readonly LOW = LOW;
  static readonly NS = NS;

  /** Reader r no longer reads prefix rows before `row`, nor the long rows under short frames before `frame`. */
  release(r: number, row: number, frame: number): void {
    if (row > this.keepRows[r]!) this.keepRows[r] = row;
    if (frame > this.keepFrames[r]!) this.keepFrames[r] = frame;
  }

  /** Analysis frames in (each chunk's frames follow the previous ones). */
  pushShort(c: PeaksChunk): void {
    const acf = c.acf!;
    for (let i = 0; i < c.frames; i++) {
      this.vx.push(); this.vx.data[this.vx.at(this.Sp)] = Math.sqrt(c.energy[i]!);
      this.fluxRaw.push(); this.fluxRaw.data[this.fluxRaw.at(this.Sp)] = c.flux[i]!;
      this.acfRaw.push(acf.subarray(i * ACF_N, (i + 1) * ACF_N));
      this.heard.push(); this.heard.data[this.heard.at(this.Sp)] = this.cfg.hold ? this.listen(acf, i * ACF_N + CUE_LO) : 1;
      this.Sp++;
    }
  }
  /** The music hold's detector on frame Sp (its autocorrelation row from `a0`): pitched when the
   *  row's peak is over theta x its mean (the research's cue, a Float32); music at the first frame
   *  where m of the last W are. Returns whether the frame is heard as music (1 / 0): every frame
   *  before the onset, then the frames where the rule holds. */
  private listen(acf: Float32Array, a0: number): number {
    let mx = 0, s = 0;
    for (let k = 0; k < CUE_N; k++) { const v = acf[a0 + k]!; s += v; if (v > mx) mx = v; }
    const p = (s > 0 ? Math.fround(mx / (s / CUE_N)) : 0) > MUSIC_HOLD.theta ? 1 : 0, r = this.Sp % MUSIC_HOLD.W;
    this.nPitched += p - this.pitched[r]!;
    this.pitched[r] = p;
    const hit = this.nPitched >= MUSIC_HOLD.m;
    if (hit && this.musicAt === Infinity) this.musicAt = this.Sp;
    return hit || this.musicAt === Infinity || !MUSIC_HOLD.gate ? 1 : 0;
  }
  pushLong(c: PeaksChunk): void {
    for (let i = 0; i < c.frames; i++) {
      const t = this.Lp, a = c.start[i]!, b = c.start[i + 1]!, g0 = this.gPeaks;
      for (let p = a; p < b; p++) { this.pFreq.push(); this.pFreq.data[this.pFreq.at(g0 + p - a)] = c.freq[p]!; this.pMag.push(); this.pMag.data[this.pMag.at(g0 + p - a)] = c.mag[p]!; }
      this.gPeaks += b - a;
      this.pSpan.push(); const sp = this.pSpan.at(t); this.pSpan.data[sp] = g0; this.pSpan.data[sp + 1] = this.gPeaks;
      // running tuning: every 4th peak (as tuningOf samples), by its index in the whole stream, the
      // sums of the peaks before this frame multiplied by TUNING_DECAY (the tuning follows the sound)
      this.tc *= TUNING_DECAY; this.ts *= TUNING_DECAY;
      for (let g = g0 + ((4 - (g0 % 4)) % 4); g < this.gPeaks; g += 4) {
        const f = c.freq[a + g - g0]!, m = c.mag[a + g - g0]!;
        const midi = 69 + 12 * Math.log2(f / 440);
        const ang = 2 * Math.PI * (midi - Math.round(midi));
        this.tc += m * Math.cos(ang); this.ts += m * Math.sin(ang);
      }
      this.tu.push(); this.tu.data[this.tu.at(t)] = this.tc || this.ts ? Math.atan2(this.ts, this.tc) / (2 * Math.PI) : 0;
      // salience floor since the start: fl[t] after frame t's peaks
      for (let p = a; p < b; p++) this.rqFloor.add(c.mag[p]!);
      this.fl.push(); this.fl.data[this.fl.at(t)] = this.rqFloor.q(0.99) * floorScale;
      this.Lp++;
    }
  }

  /** No more frames: the medians still open close on the frames there are. */
  finish(): void {
    this.finished = true;
    this.L = this.Lp; this.Ns = this.Sp;
    let n = this.Ns;
    while (n > 0 && longOf(n - 1) >= this.L) n--;
    this.n = n;
    this.pump();
  }

  /** Everything computable from the frames in. */
  pump(): void {
    const fin = this.finished, L = this.L, Ns = this.Ns;
    // ---- long side ----
    // (a frame's tuning and floor are known with its own peaks)
    while (this.jSal < this.Lp) this.salience(this.jSal++);
    while (this.jClean < this.jSal && Math.min(this.susNote.needs(this.jClean), L) <= this.jSal) {
      const j = this.jClean++;
      this.clean.push();
      this.susNote.row(j, this.salRaw, L, this.clean.data, this.clean.at(j));
      this.susOdd.row(j, this.salRaw, L, this.clean.data, this.clean.at(j) + NS);
    }
    while (this.jCls < this.jClean) {
      const j = this.jCls++;
      this.cls.push();
      const x = this.clean.data, xi = this.clean.at(j), c = this.cls.data, ci = this.cls.at(j);
      for (let k = 0; k < NS; k++) c[ci + ((LOW + k) % 12)] += x[xi + k]!;
    }
    while (this.jPcRaw < this.jCls) {
      const j = this.jPcRaw++;
      this.pcRaw.push();
      if (j >= pcLag) {
        // onsets.ts pitchChange on the two frames it compares (its own code, so its own numbers)
        const pc = this.pc24, c = this.cls.data;
        pc.set(c.subarray(this.cls.at(j - 1), this.cls.at(j - 1) + 12), 0);
        pc.set(c.subarray(this.cls.at(j), this.cls.at(j) + 12), 12);
        this.pcRaw.data[this.pcRaw.at(j)] = pitchChange(pc, 2, 1)[1]!;
      }
    }
    // ---- short side ----
    while (this.tAcf < this.Sp && Math.min(this.susAcf.needs(this.tAcf), Ns) <= this.Sp) {
      const t = this.tAcf++, r = this.row61, c = this.c12;
      this.susAcf.row(t, this.acfRaw, Ns, r, 0);
      c.fill(0);
      for (let k = 0; k < ACF_N; k++) c[(ACF_LOW + k) % 12] += r[k]!;
      this.clsAcf.push(c);
      // the view of the same frame right after, while its medians are the autocorrelation's
      if (this.susView) while (this.tView <= t) this.ownView(this.tView++, Ns);
    }
    if (this.susView) {
      while (this.tView < this.Sp && Math.min(this.susView.needs(this.tView), Ns) <= this.Sp) this.ownView(this.tView++, Ns);
    }
    // ---- frames of the front ----
    while (this.nc < this.Sp && longOf(this.nc) < this.Lp) this.nc++;
    const n = fin ? this.n : this.nc;
    const nN = fin ? this.n : Infinity;
    this.onsets(n, nN);
    while (this.tLevel < n && Math.min(this.tLevel + 1, nN) <= n) this.levelAt(this.tLevel++, nN);
    while (this.tE < this.tLevel && this.tE < this.tAcf && (!this.susView || this.tE < this.tView) && longOf(this.tE) < this.jCls) this.emit(this.tE++);
    this.forget();
  }

  /** salience.ts salience() on one long frame, with that frame's tuning (running) and floor (since the start). */
  private salience(j: number): void {
    const tuning = this.tu.data[this.tu.at(j)]!, floorT = this.fl.data[this.fl.at(j)]!;
    this.tap?.tuning?.(j, tuning);
    this.salRaw.push();
    const out = this.salRaw.data, row = this.salRaw.at(j);
    const sp = this.pSpan.at(j), g0 = this.pSpan.data[sp]!, g1 = this.pSpan.data[sp + 1]!;
    if (g1 <= g0) return;
    // (the frame's peaks are held together: their rows found once)
    const fd = this.pFreq.data, fo = this.pFreq.at(g0) - g0, md = this.pMag.data, mo = this.pMag.at(g0) - g0;
    this.pFreq.at(g1 - 1); this.pMag.at(g1 - 1);
    for (let g = g0; g < g1; g++) {
      const mag = md[mo + g]!;
      if (mag < floorT) continue;
      const a = Math.sqrt(mag);
      const m0 = 69 + 12 * Math.log2(fd[fo + g]! / 440) - tuning;
      for (let h = 1; h <= H; h++) {
        const m = m0 - LGH[h]!;
        if (m < LOW - KERNEL) break;
        const lo = Math.max(LOW, Math.ceil(m - KERNEL)), hi = Math.min(HIGH, Math.floor(m + KERNEL));
        const aw = a * WEIGHT[h]!;
        for (let k = lo; k <= hi; k++) {
          const v = aw * KERN[Math.round((Math.abs(m - k) / KERNEL) * KT)]!;
          out[row + k - LOW] += v;
          if (h & 1) out[row + NS + k - LOW] += v;
        }
      }
    }
  }
  /** Our class view of short frame t: the autocorrelation's drone removed, folded, the 5 strongest
   *  classes kept, as shares (and their total). */
  private ownView(t: number, Ns: number): void {
    const r = this.row48, c = this.c12, s = this.s12;
    this.susView!.row(t, this.acfRaw, Ns, r, 0);
    c.fill(0);
    for (let k = 0; k < VIEW_N; k++) c[(VIEW_LOW + k) % 12] += r[k]!;
    s.set(c); s.sort();
    const keep = s[12 - KEEP]!;
    for (let k = 0; k < 12; k++) if (c[k]! < keep) c[k] = 0;
    let sum = 0;
    for (let k = 0; k < 12; k++) sum += c[k]!;
    this.own.push();
    const d = this.own.data, i = this.own.at(t);
    if (sum > 0) for (let k = 0; k < 12; k++) d[i + k] = c[k]! / sum;
    let tot = 0;
    for (let k = 0; k < 12; k++) tot += d[i + k]!;
    d[i + 12] = tot;
  }
  /** The onset function and the candidate decisions, as far as the frames in allow (n: the front
   *  frames certainly in, nN: the front's length once known). */
  private onsets(n: number, nN: number): void {
    const L = this.L, Ns = this.Ns, br = this.br;
    const pcRawCol = new Col(this.pcRaw), pcLMCol = new Col(br.pcLM);
    while (br.jPcLM < this.jPcRaw && Math.min(br.lmPc.needs(br.jPcLM), L) <= this.jPcRaw) {
      const j = br.jPcLM++;
      br.pcLM.push(); br.pcLM.data[br.pcLM.at(j)] = br.lmPc.at(j, pcRawCol, L);
    }
    while (br.jPcN < br.jPcLM && Math.min(br.meanPc.needs(br.jPcN), L) <= br.jPcLM) {
      const j = br.jPcN++;
      const m = br.meanPc.mean(j, pcLMCol, L);
      br.pcN.push(); br.pcN.data[br.pcN.at(j)] = br.pcLM.data[br.pcLM.at(j)]! / (m || 1);
    }
    const fluxCol = new Col(this.fluxRaw), fluxLMCol = new Col(br.fluxLM);
    while (br.tFluxLM < this.Sp && Math.min(br.lmFlux.needs(br.tFluxLM), Ns) <= this.Sp) {
      const t = br.tFluxLM++;
      br.fluxLM.push(); br.fluxLM.data[br.fluxLM.at(t)] = br.lmFlux.at(t, fluxCol, Ns);
    }
    while (br.tFluxN < br.tFluxLM && Math.min(br.meanFlux.needs(br.tFluxN), Ns) <= br.tFluxLM) {
      const t = br.tFluxN++;
      const m = br.meanFlux.mean(t, fluxLMCol, Ns);
      br.fluxN.push(); br.fluxN.data[br.fluxN.at(t)] = br.fluxLM.data[br.fluxLM.at(t)]! / (m || 1);
    }
    const pcN = br.pcN, fluxN = br.fluxN, odf = br.odf;
    while (br.tOdf < n && br.tOdf < br.tFluxN && longOf(br.tOdf) < br.jPcN) {
      const t = br.tOdf++, j = longOf(t);
      // (decoder.ts: pc[jOf[t]] ?? 0 — no pitch change before the first long frame)
      const pc = j >= 0 ? pcN.data[pcN.at(j)]! : 0;
      odf.push(); odf.data[odf.at(t)] = fluxN.data[fluxN.at(t)]! + pitchWeight * pc;
      this.tap?.odf?.(t, odf.data[odf.at(t)]!);
    }
    const odfCol = new Col(odf);
    while (br.tCand < br.tOdf && Math.min(Math.max(br.meanCand.needs(br.tCand), br.tCand + radius + 1), nN) <= br.tOdf) this.decide(br.tCand++, odfCol, nN);
  }
  /** The candidate decision at t: a local maximum within the radius over threshold x the running mean. */
  private decide(t: number, odf: Col, n: number): void {
    const br = this.br, mean = br.meanCand.mean(t, odf, n);
    const v = odf.get(t);
    if (v <= threshold * mean) return;
    for (let u = Math.max(0, t - radius); u <= Math.min(n - 1, t + radius); u++) { const x = odf.get(u); if (x > v || (x === v && u < t)) return; }
    if (t > 0) { br.cands.push({ t, odf: v, flux: br.fluxN.data[br.fluxN.at(t)]! }); this.tap?.cand?.(t); }
  }
  /** The voicing level at t: the 95th percentile of vx since the start, with the seed's K virtual
   *  frames lying just before frame 0; lower where the music has grown quieter (LEVEL_FOLLOW). */
  private levelAt(t: number, n: number): void {
    const rq = this.rqLevel;
    // (only the frames heard as music enter, the opening's all: the music hold's gate)
    const end = Math.min(n, t + 1);
    while (this.lvUpto < end) this.levelFrame(this.lvUpto++);
    const K = this.cfg.seedK;
    let lv = (K > 0 ? rq.qWith(levelPct, this.cfg.seedS, K) : rq.q(levelPct)) || 1;
    // the music hold: before the onset (never past the front's end, where the research's detector
    // stops), at least the prior and the frames' own background + overBg
    if (this.cfg.hold && this.musicAt > t && t < n) {
      if (K > 0) lv = Math.max(lv, this.cfg.seedS);
      if (rq.count) lv = Math.max(lv, rq.q(levelPct) * holdOverBg);
    }
    // the music grown quieter (a phone put in a pocket): the level goes down with it, for the frames
    // where the detector's rule holds only (a noisy room is judged against the level since the start)
    if (this.rqRecent.count > LEVEL_FOLLOW.minFrames && this.isMusic(t)) lv = Math.min(lv, Math.max(lv * followDown, this.rqRecent.q(levelPct)));
    this.level.push(); this.level.data[this.level.at(t)] = lv;
  }
  /** Short frame u into the level's quantiles, when it is heard as music (since the start; and over
   *  the last seconds, from the music's onset on). */
  private levelFrame(u: number): void {
    if (!(this.heard.data[this.heard.at(u)]! > 0)) return;
    const v = this.vx.data[this.vx.at(u)]!;
    this.rqLevel.add(v);
    if (!this.cfg.hold || u < this.musicAt) return;
    const i = this.nRecent++ % FOLLOW_N;
    if (this.nRecent > FOLLOW_N) this.rqRecent.remove(this.recent[i]!);
    this.recent[i] = v;
    this.rqRecent.add(v);
  }
  /** Frame t's scores appended to the prefix sums (decode()'s emission, with the view). */
  private emit(t: number): void {
    const j = longOf(t), cd = this.cls.data, ci = j >= 0 ? this.cls.at(j) : -1;
    let tot = 0;
    if (j >= 0) for (let k = 0; k < 12; k++) tot += cd[ci + k]!;
    const vxt = this.vx.data[this.vx.at(t)]!, lvt = this.level.data[this.level.at(t)]!;
    const v = 1 / (1 + Math.pow((restLevel * lvt) / (vxt + 1e-12), restSlope));
    const lv = Math.log(v + 1e-9);
    const ad = this.clsAcf.data, ai = this.clsAcf.at(t);
    let ta = 0;
    for (let k = 0; k < 12; k++) ta += ad[ai + k]!;
    const vw = this.cfg.viewWeight, od = this.own.data, oi = this.susView ? this.own.at(t) : -1, tv = oi >= 0 ? od[oi + 12]! : 0;
    const E = this.E, P = this.P, Eo = this.Eop;
    E.push(); P.push(); Eo?.push();
    const e0 = E.at(t), e1 = E.at(t + 1), p0 = P.at(t), p1 = P.at(t + 1), ed = E.data, pd = P.data;
    const eo0 = Eo ? Eo.at(t) : 0, eo1 = Eo ? Eo.at(t + 1) : 0, eod = Eo ? Eo.data : ed;
    for (let k = 0; k < 12; k++) {
      const c = j >= 0 ? cd[ci + k]! : 0;
      let share = tot > 0 ? c / tot : 1 / 12;
      share = (1 - acfWeight) * share + acfWeight * (ta > 0 ? ad[ai + k]! / ta : 1 / 12);
      if (Eo) eod[eo1 + k] = eod[eo0 + k]! + lv + Math.log(share + scoreFloor) - norm12;
      if (vw > 0) share = (1 - vw) * share + vw * (tv > 0 ? od[oi + k]! / tv : 1 / 12);
      ed[e1 + k] = ed[e0 + k]! + lv + Math.log(share + scoreFloor) - norm12;
      pd[p1 + k] = pd[p0 + k]! + (tot > 0 ? c / tot : 0);
    }
    // (summed left to right as decode() does: the last bits of the rest's scores depend on it)
    const lr = Math.log(1 - v + 1e-9);
    ed[e1 + 12] = ed[e0 + 12]! + lr + restScore;
    if (Eo) eod[eo1 + 12] = eod[eo0 + 12]! + lr + restScore;
    this.tap?.emit?.(t, vxt, lvt);
  }

  /** What no computation still to come reads is dropped (hours of audio hold only the medians and the stores of the last frames). */
  private forget(): void {
    const keepFrame = this.keepFrames.length ? Math.min(...this.keepFrames) : 0, keepRow = this.keepRows.length ? Math.min(...this.keepRows) : 0;
    const jE = Math.max(0, longOf(Math.min(this.tE, keepFrame)) - 1);
    // long side
    this.salRaw.drop(Math.min(this.susNote.oldest(this.jClean), this.jClean));
    this.clean.drop(Math.min(this.jCls, jE));
    this.cls.drop(Math.min(this.jPcRaw - pcLag, Math.max(0, longOf(this.tE) - 1)));
    const br = this.br;
    br.pcLM.drop(Math.min(br.meanPc.oldest, br.jPcN));
    br.pcN.drop(Math.max(0, longOf(br.tOdf) - 1));
    br.fluxLM.drop(Math.min(br.meanFlux.oldest, br.tFluxN));
    br.fluxN.drop(Math.min(br.tOdf, br.tCand) - radius - 1);
    br.odf.drop(Math.min(br.meanCand.oldest, br.tCand - radius));
    this.pcRaw.drop(Math.min(this.jPcRaw, br.lmPc.oldest(br.jPcLM), br.jPcLM));
    const nextSal = this.jSal;
    const firstPeak = (j: number) => (j < this.Lp ? this.pSpan.data[this.pSpan.at(j)]! : this.gPeaks);
    // the running tuning's and floor's values (the last frame stays: at the end every later frame
    // reads it); nothing behind the next salience frame is read
    this.tu.drop(Math.min(nextSal, this.Lp - 1));
    this.fl.drop(Math.min(nextSal, this.Lp - 1));
    this.pFreq.drop(firstPeak(nextSal)); this.pMag.drop(firstPeak(nextSal));
    this.pSpan.drop(nextSal);
    // short side
    this.fluxRaw.drop(Math.min(this.Sp, br.lmFlux.oldest(br.tFluxLM), br.tFluxLM));
    this.acfRaw.drop(Math.min(this.susAcf.oldest(this.tAcf), this.susView ? this.susView.oldest(this.tView) : Infinity));
    this.clsAcf.drop(this.tE);
    this.own.drop(this.tE);
    this.vx.drop(Math.min(this.tE, this.lvUpto));
    this.heard.drop(Math.min(this.tE, this.lvUpto));
    this.level.drop(this.tE);
    const keep = Math.min(keepRow, this.tE);
    this.E.drop(keep); this.P.drop(keep); this.Eop?.drop(keep);
  }

  /** Values held by every store (the memory checks). */
  held(): Record<string, number> {
    const s: Record<string, FrameRows<Float32Array> | FrameRows<Float64Array>> = {
      pFreq: this.pFreq, pMag: this.pMag, pSpan: this.pSpan, tu: this.tu, fl: this.fl, salRaw: this.salRaw, clean: this.clean, cls: this.cls,
      pcRaw: this.pcRaw, vx: this.vx, heard: this.heard, fluxRaw: this.fluxRaw, acfRaw: this.acfRaw, clsAcf: this.clsAcf, own: this.own, level: this.level, E: this.E, P: this.P,
      pcLM: this.br.pcLM, pcN: this.br.pcN, fluxLM: this.br.fluxLM, fluxN: this.br.fluxN, odf: this.br.odf,
    };
    if (this.Eop) s['Eop'] = this.Eop;
    const out: Record<string, number> = {};
    for (const [k, r] of Object.entries(s)) out[k] = r.capacity;
    out['cands'] = this.br.cands.length;
    return out;
  }
}
