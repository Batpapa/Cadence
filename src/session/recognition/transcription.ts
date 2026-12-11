// ── A recording written out as ABC ───────────────────────────────────────────
// The Transcription module (hidden from 2026-11-23, a module since 2026-11-27): the notes the
// transcription's own decoder hears (transcriptor/src — each note
// a pitch class with the energy of each of its octaves, as FolkFriend's fork gave them until
// 2026-11-24), turned into a tune: octaves, quavers, repeated notes, metre, bars, key, then
// the ABC text.
//
// Every choice below was measured (research records outside the repo:
// transcription-bench/JOURNAL.md, transcriptor's research journal, outside the repo). Judges: the tuneset corpus
// (Beauguitte, Duggan & Kelleher, ISMIR 2016 — the only public Irish recordings annotated note
// by note: 13 session recordings, 2 solo flutes), 170 tunes of Cadence's annotated sessions
// against their TheSession settings (relative only: people do not play the setting), a
// classical flute corpus as a control, the user's solo recording and its truth. On tuneset,
// note F-measure (onset 50 ms, exact pitch): this chain 83.6 % (75.0 with FolkFriend's notes),
// FolkFriend's 48-note transcription 65.9 %, Basic Pitch (NeuralNote's model) 55 %, pYIN +
// Tony 27-43 %.
//
// Self-contained on purpose, like liveTempo.ts: Node runs it as it is for the bench. The
// worker hands it what the engines give (scoreFollowWorker.ts).

/** FolkFriend's frames: 48 notes from MIDI 48 (C3). */
const MIDI_LOW = 48;
const PITCHES = 48;
const OCTAVES = 4;

/** A note of the pitch-class decoder: its class (0 = C), first frame, frames, power (as the
 *  decoder normalised it) and its class's energy at each octave from MIDI_LOW up. */
export interface ClassNote {
  cls: number;
  start: number;
  frames: number;
  power: number;
  octaves: number[];
}

/** transcribe_notes' flat array: 8 values a note. */
export function classNotes(flat: ArrayLike<number>): ClassNote[] {
  const out: ClassNote[] = [];
  for (let i = 0; i + 8 <= flat.length; i += 8) {
    out.push({
      cls: flat[i]!, start: flat[i + 1]!, frames: flat[i + 2]!, power: flat[i + 3]!,
      octaves: [flat[i + 4]!, flat[i + 5]!, flat[i + 6]!, flat[i + 7]!],
    });
  }
  return out;
}

// ── Notes and their octaves ──────────────────────────────────────────────────

/** FolkFriend's own note filter (decode/contour.rs): weaker or shorter notes are dropped
 *  before quantisation — cuts and strikes among them. Measured: the best on tuneset of 2-8
 *  frames and 0.05-0.3. */
const MIN_POWER = 0.1;
const MIN_FRAMES = 3;

/** The octave of each note: a Viterbi path over the notes, each octave scored by the log of
 *  its share of the class's energy (`EPS` keeps an unheard octave possible), each leap
 *  costing `LEAP_COST` a semitone — a melody line moves by steps. On tuneset, against the
 *  loudest octave alone: note F 64.9 -> 75.0 %; flat between 0.4 and 1.0 a semitone. On the
 *  sessions (nothing tuned there): exact pitch sequences 68.0 -> 75.4 %. `EPS` caps what an
 *  unheard octave costs: at 0.02 a note heard only an octave up, a sixth away from the notes
 *  on both sides, was put an octave down (the user's solo recording, 2026-11-24); at 0.005
 *  tuneset 75.3 %, sessions unchanged; lower, the sessions lose. With the register's pass
 *  (below) and cadence-transcriptor's notes, 0.6 -> 0.4: tuneset 83.7 -> 84.0 %, sessions
 *  exact 77.1 -> 77.2, dotted dances 66.1 -> 66.4; a plateau from 0.3 to 0.5. */
const LEAP_COST = 0.4;
const EPS = 0.005;

/** A heard note: MIDI pitch, first frame, frames. */
export interface HeardNote {
  pitch: number;
  start: number;
  frames: number;
}

/** A second pass keeps the line in its register: each octave also costs `RANGE_COST` a
 *  semitone beyond `RANGE` semitones from the median pitch of the first pass's notes within
 *  `RANGE_NOTES` either side. A run of notes heard louder an octave off pays its leaps only at
 *  its two ends; against the register it pays on every note. Measured (transcription-bench
 *  sweep, variants/make-oct-range.cjs): sessions exact 76.5 -> 77.1 % (both halves up),
 *  dotted dances 65.5 -> 66.1, tuneset, flute and the user's solo recording unchanged; a plateau
 *  from 16 notes, 10-12 semitones, a cost of 1; tighter (5 semitones, or a cost of 3) breaks the
 *  flute's two-octave arpeggios. */
const RANGE_NOTES = 24;
const RANGE = 10;
const RANGE_COST = 1;

export function withOctaves(notes: ClassNote[]): HeardNote[] {
  const kept = notes.filter(n => n.power > MIN_POWER && n.frames >= MIN_FRAMES);
  const n = kept.length;
  if (!n) return [];
  const first = octavePath(kept, null);
  const pitch = Float64Array.from(kept, (note, k) => MIDI_LOW + note.cls + 12 * first[k]!);
  const centre = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const around = pitch.slice(Math.max(0, k - RANGE_NOTES), Math.min(n, k + RANGE_NOTES + 1)).sort();
    centre[k] = around[around.length >> 1]!;
  }
  const path = octavePath(kept, centre);
  return kept.map((note, k) => ({ pitch: MIDI_LOW + note.cls + 12 * path[k]!, start: note.start, frames: note.frames }));
}

/** The octave of each note along the best path; with `centre`, the register's cost added. */
function octavePath(kept: ClassNote[], centre: Float64Array | null): Int8Array {
  const n = kept.length;
  const score = new Float64Array(n * OCTAVES);
  const back = new Int8Array(n * OCTAVES);
  const emission = (k: number, o: number): number => {
    const e = kept[k]!.octaves;
    let sum = 0;
    for (const x of e) sum += x;
    const v = Math.log(EPS + (sum > 0 ? e[o]! / sum : 0));
    return centre ? v - RANGE_COST * Math.max(0, Math.abs(MIDI_LOW + kept[k]!.cls + 12 * o - centre[k]!) - RANGE) : v;
  };
  for (let o = 0; o < OCTAVES; o++) score[o] = emission(0, o);
  for (let k = 1; k < n; k++) {
    const c = kept[k]!.cls, pc = kept[k - 1]!.cls;
    for (let o = 0; o < OCTAVES; o++) {
      let best = -Infinity, arg = 0;
      for (let q = 0; q < OCTAVES; q++) {
        const v = score[(k - 1) * OCTAVES + q]! - LEAP_COST * Math.abs(c + 12 * o - (pc + 12 * q));
        if (v > best) { best = v; arg = q; }
      }
      score[k * OCTAVES + o] = best + emission(k, o);
      back[k * OCTAVES + o] = arg;
    }
  }
  let o = 0;
  for (let q = 1; q < OCTAVES; q++) if (score[(n - 1) * OCTAVES + q]! > score[(n - 1) * OCTAVES + o]!) o = q;
  const path = new Int8Array(n);
  for (let k = n - 1; k >= 0; k--) {
    path[k] = o;
    o = back[k * OCTAVES + o]!;
  }
  return path;
}

// ── The quaver grid ──────────────────────────────────────────────────────────
// Rounding each note on its own (FolkFriend's quantisation) gets the rhythm right but lets
// the bars drift: a quaver gained or lost here and there shifts every bar after it. A grid
// that follows the playing instead (Ellis 2007, "Beat tracking by dynamic programming", at
// the quaver): grid points landing on the novelty curve and on the notes' onsets, each step
// near the quaver period. Bar lines then stay where they belong: 76 % of them can be put on
// a true downbeat, against 38 % with the notes rounded alone (score following as the truth).

/** The pull towards the period: log-squared penalty of a step (librosa's default). */
const TIGHTNESS = 100;
/** The notes' onsets added to the novelty, in its standard deviations. */
const ONSET_WEIGHT = 3;

/** Grid frames over `signal` for a period of `P` frames. */
export function quaverGrid(signal: ArrayLike<number>, P: number): number[] {
  const n = signal.length;
  let mean = 0, sd = 0;
  for (let t = 0; t < n; t++) mean += signal[t]!;
  mean /= n || 1;
  for (let t = 0; t < n; t++) sd += (signal[t]! - mean) ** 2;
  sd = Math.sqrt(sd / (n || 1)) || 1;
  const lo = Math.max(1, Math.round(P / 2)), hi = Math.round(2 * P);
  // the step penalty, once per step length
  const penalty = new Float64Array(hi + 1);
  for (let d = lo; d <= hi; d++) penalty[d] = TIGHTNESS * Math.log(d / P) ** 2;
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  for (let t = 0; t < n; t++) {
    let best = 0, arg = -1;
    const from = Math.max(0, t - hi);
    for (let u = t - lo; u >= from; u--) {
      const v = score[u]! - penalty[t - u]!;
      if (v > best) { best = v; arg = u; }
    }
    score[t] = signal[t]! / sd + best;
    back[t] = arg;
  }
  let t = n - 1;
  for (let k = Math.max(0, n - Math.round(P)); k < n; k++) if (score[k]! > score[t]!) t = k;
  const grid: number[] = [];
  while (t >= 0) { grid.push(t); t = back[t]!; }
  return grid.reverse();
}

/** The novelty with the notes' onsets added (ONSET_WEIGHT standard deviations). */
function gridSignal(novelty: ArrayLike<number>, notes: HeardNote[]): Float32Array {
  const sig = Float32Array.from(novelty);
  let mean = 0, sd = 0;
  for (const v of sig) mean += v;
  mean /= sig.length || 1;
  for (const v of sig) sd += (v - mean) ** 2;
  sd = Math.sqrt(sd / (sig.length || 1));
  // a note's start may fall between frames (the decoder's onsets are finer than them)
  for (const n of notes) {
    const f = Math.round(n.start);
    if (f >= 0 && f < sig.length) sig[f] = sig[f]! + ONSET_WEIGHT * sd;
  }
  return sig;
}

/** A note on the grid: its grid index and length in quavers. */
export interface GridNote {
  pitch: number;
  at: number;
  quavers: number;
  /** Quavers it actually sounds: a note followed by a silence of a crotchet or more
   *  sounds for less than it lasts (a rest is written after it). */
  sounds: number;
  /** With the next note, a broken pair: '>' this one dotted and the next a semiquaver
   *  ("B>c"), '<' the other way round. Both are quavers on the grid. */
  broken?: '>' | '<';
}

/** How far from its nearest grid point a note may be put, in grid steps. */
const PLACE_WINDOW = 3;

/** Each note at a grid point, one note a point, in order, the notes as near their onsets as
 *  can be (least total distance, by dynamic programming), lasting until the next note; the
 *  last one its own length. Nearest point first come, first served pushed a note past a
 *  dotted pair onto the next note's point, and that one onto the next: against the settings,
 *  quaver by quaver 74.2 -> 75.9 %, notes as written 64.3 -> 65.2 %, bars 46.4 -> 47.4 %. */
function placements(notes: HeardNote[], grid: number[], P: number): number[] {
  const pos = (k: number): number => (k < grid.length ? grid[k]! : grid[grid.length - 1]! + (k - grid.length + 1) * P);
  const W = 2 * PLACE_WINDOW + 1;
  if (!notes.length) return [];
  const near: number[] = [], first: number[] = [];
  let g = 0;
  for (const n of notes) {
    while (g + 1 < grid.length && Math.abs(grid[g + 1]! - n.start) <= Math.abs(grid[g]! - n.start)) g++;
    near.push(g);
    first.push(Math.max(0, g - PLACE_WINDOW));
  }
  // cost[i * W + j]: the least distance with note i at first[i] + j
  const cost = new Float64Array(notes.length * W).fill(Infinity);
  const back = new Int8Array(notes.length * W);
  notes.forEach((n, i) => {
    for (let j = 0; j < W; j++) {
      const k = first[i]! + j, d = Math.abs(pos(k) - n.start);
      if (i === 0) { cost[j] = d; continue; }
      for (let p = 0; p < W; p++) {
        const v = cost[(i - 1) * W + p]! + d;
        if (first[i - 1]! + p < k && v < cost[i * W + j]!) { cost[i * W + j] = v; back[i * W + j] = p; }
      }
    }
  });
  const last = notes.length - 1;
  let j = 0;
  for (let q = 1; q < W; q++) if (cost[last * W + q]! < cost[last * W + j]!) j = q;
  if (!Number.isFinite(cost[last * W + j]!)) {
    // notes crowding beyond the window: nearest point, pushed on
    const at: number[] = [];
    for (const k of near) at.push(at.length && k <= at[at.length - 1]! ? at[at.length - 1]! + 1 : k);
    return at;
  }
  const at = new Array<number>(notes.length);
  for (let i = last; i >= 0; i--) { at[i] = first[i]! + j; j = back[i * W + j]!; }
  return at;
}

function onGrid(notes: HeardNote[], grid: number[], P: number): GridNote[] {
  const at = placements(notes, grid, P);
  return notes.map((n, i) => {
    const own = Math.max(1, Math.round(n.frames / P));
    const quavers = i + 1 < notes.length ? at[i + 1]! - at[i]! : own;
    return { pitch: n.pitch, at: at[i]!, quavers, sounds: Math.min(own, quavers) };
  });
}

/** Max of the novelty within 2 frames of `f`: the accent heard there. */
function accentAt(novelty: ArrayLike<number>, f: number): number {
  let m = 0;
  for (let u = Math.max(0, f - 2); u <= f + 2 && u < novelty.length; u++) if (novelty[u]! > m) m = novelty[u]!;
  return m;
}

/** Repeated notes: the decoder hears "A A A" as one long A (13 % of the notes of the
 *  settings repeat the one before). A long note re-attacked at one of its inner grid points
 *  — an accent over SPLIT x the median accent of the onsets — is split there. Against the
 *  notes as written (pitch and length): 57.9 -> 64.8 %. With the transcriptor's notes and the
 *  novelty mixed with its onset function (2026-11-24): 0.8 — solo flute's notes written in
 *  excess 21 -> 14 %, sessions' notes as written 65.9 -> 65.8 %. */
const SPLIT = 0.8;
/** Never where the note no longer sounds — its own energy there under SUSTAIN x its peak: the
 *  decoder holds a note through the silence after it, and a breath before the next phrase
 *  is an accent too. Solo flute (scales, no repeated note): notes written in excess
 *  69 -> 38 %; sessions unchanged (notes as written 65.2 -> 65.0 %). */
const SUSTAIN = 0.2;

function sounding(features: Float32Array, pitch: number, from: number, to: number, f: number): boolean {
  const b = pitch - MIDI_LOW;
  if (b < 0 || b >= PITCHES) return true;
  const frames = Math.floor(features.length / PITCHES);
  let peak = 0, here = 0;
  for (let u = Math.max(0, from); u < Math.min(to, frames); u++) peak = Math.max(peak, features[u * PITCHES + b]!);
  for (let u = Math.max(0, f - 2); u <= f + 3 && u < frames; u++) here = Math.max(here, features[u * PITCHES + b]!);
  return here >= SUSTAIN * peak;
}

function splitRepeats(notes: GridNote[], grid: number[], novelty: ArrayLike<number>, features: Float32Array): GridNote[] {
  const accents = notes.map(n => accentAt(novelty, grid[n.at]!)).sort((a, b) => a - b);
  const threshold = SPLIT * (accents[accents.length >> 1] || 1);
  const out: GridNote[] = [];
  for (const n of notes) {
    let from = n.at;
    const end = n.at + n.quavers;
    for (let k = n.at + 1; k < end && k < grid.length; k++) {
      if (k - n.at >= n.sounds) break; // in the silence after it
      if (accentAt(novelty, grid[k]!) > threshold && sounding(features, n.pitch, grid[n.at]!, grid[Math.min(end, grid.length - 1)]!, grid[k]!)) {
        out.push({ pitch: n.pitch, at: from, quavers: k - from, sounds: k - from });
        from = k;
      }
    }
    out.push({ pitch: n.pitch, at: from, quavers: end - from, sounds: Math.max(1, n.sounds - (from - n.at)) });
  }
  return out;
}

// ── Broken rhythm ────────────────────────────────────────────────────────────
// A dotted pair ("B>c") sits on the quaver grid as two quavers; where the second one's onset
// really falls tells it. r: how far it is from the first onset to the third (the next
// quaver's), 0.5 even, 2/3 the swing of a reel, 3/4 a dotted pair. Written only where r
// stands out of the recording's own spread of r — in a session it never does: onsets of a
// group are loose, and people do not dot where the settings do (any fixed threshold lost
// against TheSession, even on 45 polkas, hornpipes and strathspeys) — and in a binary metre
// (a jig's lilt is no broken rhythm: 12 false pairs in a solo jig without this), and only
// once the spread is known (BROKEN_PAIRS). Measured: sessions and dotted dances unchanged
// (0.06 and 0.18 % of the notes dotted); the user's solo recording, its 6 dotted pairs and
// no other; classical flute scales (none to find), 1 false pair in 2245 notes.

/** The least r of a dotted pair (1 - it: the other way round). */
const BROKEN_MIN = 0.66;
/** How far out of the recording's spread of r: robust standard deviations from its median. */
const BROKEN_SPREAD = 4;
/** Pairs needed to know a recording's spread. */
const BROKEN_PAIRS = 8;

/** `notes` with their broken pairs marked; `onsets`: the heard onset frame of the notes at
 *  each grid index (a note split off a repeated one starts on its grid point). */
function brokenPairs(notes: GridNote[], onsets: Map<number, number>, bars: boolean[], grid: number[], metre: MetreShape): GridNote[] {
  // in crotchet beats, an even number of them — 4/4, 2/4 — or cut time (not 3/4, nor a
  // compound metre)
  if (!asFourFour(metre) && !(metre.beats.length % 2 === 0 && metre.beats.every(b => b === 2))) return notes;
  const onset = (n: GridNote): number => onsets.get(n.at) ?? grid[n.at]!;
  // r of each pair a, b of quavers in a bar, c on the next quaver
  const ratio = notes.map((a, i): number | null => {
    const b = notes[i + 1], c = notes[i + 2];
    if (!b || !c || a.quavers !== 1 || b.quavers !== 1 || a.sounds !== 1 || b.sounds !== 1) return null;
    if (b.at !== a.at + 1 || c.at !== a.at + 2 || bars[b.at]) return null;
    const r = (onset(b) - onset(a)) / (onset(c) - onset(a));
    return Number.isFinite(r) ? r : null;
  });
  const rs = ratio.filter((r): r is number => r !== null).sort((x, y) => x - y);
  if (rs.length < BROKEN_PAIRS) return notes;
  const median = rs[rs.length >> 1]!;
  const deviations = rs.map(r => Math.abs(r - median)).sort((x, y) => x - y);
  const spread = 1.4826 * deviations[deviations.length >> 1]!;
  const high = Math.max(BROKEN_MIN, median + BROKEN_SPREAD * spread);
  const low = Math.min(1 - BROKEN_MIN, median - BROKEN_SPREAD * spread);
  const out = notes.map(n => ({ ...n }));
  for (let i = 0; i < out.length; i++) {
    const r = ratio[i];
    if (r === null || r === undefined || (r < high && r > low)) continue;
    out[i]!.broken = r >= high ? '>' : '<';
    i++; // the next note is the pair's second
  }
  return out;
}

// ── Metre ────────────────────────────────────────────────────────────────────
// Binary (reels, hornpipes, polkas: 4/4) or ternary (jigs, slides, slip jigs: 6/8), from how
// much the accents repeat at 3, 6, 12 quavers against 2, 4, 8, and the melody at 24, 48
// quavers (4 and 8 bars of a jig) against 32, 64 (of a reel). 95.1 % right, cross-validated
// by session, with no weight fitted (1 and 0 came out of the fit anyway). 9/8 and 12/8 could
// not be told from 6/8 (4 and 2 examples): written 6/8.
//
// The other metres are never guessed: they are the user's to give (the Transcription module's
// settings, 2026-11-27 — a dance, or a metre), and `transcribe` then writes the tune in that one.

/** A metre as ABC's M: field writes it: "4/4", "6/8", "5/8", "2+2+3/8", "3/2", "C", "C|".
 *  Any one, since 2026-11-28 (the user: not a finite list) — read by parseMetre. */
export type Metre = string;

/** What a metre means here: its bar and its beats, in quavers (the grid's step, L:1/8). */
export interface MetreShape {
  /** As written in M:. */
  text: string;
  /** Quavers a bar. */
  bar: number;
  /** Each beat's quavers, in order: a beat starts a beam (writeAbc) and has an accent (barStarts). */
  beats: number[];
  /** The note a beat is: 2 (minim), 4 (crotchet) or 8 (quaver), from M:'s lower figure. */
  unit: number;
}

/** The longest bar written: 4 bars of 4/4. */
const MAX_BAR = 32;

/** `text` as a metre, or null when it is not one this writer can lay on its quaver grid: the
 *  lower figure 2, 4 or 8; the upper a number or beats added ("2+2+3", how ABC groups the
 *  irregular ones); C for 4/4 and C| for 2/2. A compound metre (6/8, 9/8, 12/8) beats in dotted
 *  crotchets; another upper figure over 8 (5/8, 7/8) in twos ending with a three, unless it
 *  says its beats. */
export function parseMetre(text: string): MetreShape | null {
  const written = text.trim().replace(/\s+/g, '');
  const plain = written === 'C' ? '4/4' : written === 'C|' ? '2/2' : written;
  const m = /^(\d{1,2}(?:\+\d{1,2})*)\/(2|4|8)$/.exec(plain);
  if (!m) return null;
  const unit = Number(m[2]);
  const per = 8 / unit;
  const groups = m[1]!.split('+').map(Number);
  if (groups.some(g => g < 1)) return null;
  const n = groups.reduce((a, b) => a + b, 0);
  let beats: number[];
  if (groups.length > 1) beats = groups.map(g => g * per);
  else if (unit === 8 && n % 3 === 0 && n >= 6) beats = Array.from({ length: n / 3 }, () => 3);
  else if (unit === 8) beats = n <= 3 ? [n] : [...Array.from({ length: Math.floor(n / 2) - (n % 2) }, () => 2), ...(n % 2 ? [3] : [])];
  else beats = Array.from({ length: n }, () => per);
  const bar = n * per;
  if (bar < 2 || bar > MAX_BAR) return null;
  return { text: written, bar, beats, unit };
}

/** Three quavers a beat (3/8, 6/8, 9/8, 12/8), not two. */
export function compound(metre: MetreShape): boolean {
  return metre.unit === 8 && metre.beats.every(b => b === 3);
}

/** 4/4 by another name — C, and the cut time players write the same tunes in (2/2, C|):
 *  the measured accents and the broken pairs of 4/4 hold for them (the review of 2026-11-28). */
function asFourFour(metre: MetreShape): boolean {
  return metre.bar === 8 && (metre.beats.every(b => b === 2) || metre.beats.every(b => b === 4));
}

/** Where each beat starts in a bar, in quavers. */
function beatStarts(metre: MetreShape): number[] {
  const out: number[] = [];
  let at = 0;
  for (const b of metre.beats) { out.push(at); at += b; }
  return out;
}

/** The autocorrelation of `x` at a fractional lag, over its variance. */
function autocorrelation(x: ArrayLike<number>, mean: number, L: number): number {
  const i = Math.floor(L), f = L - i;
  let s = 0, n = 0;
  for (let t = i + 1; t < x.length; t++) {
    s += (x[t]! - mean) * (x[t - i]! * (1 - f) + x[t - i - 1]! * f - mean);
    n++;
  }
  return n ? s / n : 0;
}

/** Mean cosine similarity of chroma frames `L` apart (`chroma`: frames x 12). */
function chromaSimilarity(chroma: Float32Array, norms: Float32Array, L: number): number {
  const n = norms.length;
  let s = 0, k = 0;
  for (let t = L; t < n; t++) {
    const a = norms[t]!, b = norms[t - L]!;
    if (!(a > 0 && b > 0)) continue;
    let d = 0;
    for (let c = 0; c < 12; c++) d += chroma[t * 12 + c]! * chroma[(t - L) * 12 + c]!;
    s += d / (a * b);
    k++;
  }
  return k ? s / k : 0;
}

/** The metre of a recording: its novelty, its 48-note energies (frames x PITCHES), the
 *  quaver period in frames. */
export function metreOf(novelty: ArrayLike<number>, features: Float32Array, P: number): '4/4' | '6/8' {
  const n = novelty.length;
  let mean = 0;
  for (let t = 0; t < n; t++) mean += novelty[t]!;
  mean /= n || 1;
  const var0 = autocorrelation(novelty, mean, 0) || 1;
  const frames = Math.floor(features.length / PITCHES);
  const chroma = new Float32Array(frames * 12), norms = new Float32Array(frames);
  for (let t = 0; t < frames; t++) {
    for (let p = 0; p < PITCHES; p++) chroma[t * 12 + (p % 12)] += features[t * PITCHES + p]!;
    let q = 0;
    for (let c = 0; c < 12; c++) q += chroma[t * 12 + c]! ** 2;
    norms[t] = Math.sqrt(q);
  }
  const fits = (m: number) => m * P * 1.03 < n - 10;
  // the best over lags within 3 % of m quavers (accents), 2 % (melody)
  const accents = (m: number): number => {
    if (!fits(m)) return 0;
    let best = -Infinity;
    for (let L = m * P * 0.97; L <= m * P * 1.03; L += 0.25) best = Math.max(best, autocorrelation(novelty, mean, L));
    return best / var0;
  };
  const melody = (m: number): number => {
    if (!fits(m)) return 0;
    let best = -Infinity;
    for (let L = Math.round(m * P * 0.98); L <= Math.round(m * P * 1.02); L++) best = Math.max(best, chromaSimilarity(chroma, norms, L));
    return best;
  };
  const d = accents(3) + accents(6) + accents(12) - accents(2) - accents(4) - accents(8)
    + melody(24) + melody(48) - melody(32) - melody(64);
  return d > 0 ? '6/8' : '4/4';
}

// ── Bars ─────────────────────────────────────────────────────────────────────
// Where the bars start: each grid position weighs the accent of a note starting there and
// the note's length (a long note falls on a strong beat), against the metre's pattern of
// strong and weak quavers. The phase is followed through the recording (a Viterbi path, a
// slip of a quaver costing SLIP x the mean weight), the grid sometimes gaining or losing a
// step. With score following as the truth, bar lines on a true downbeat: 48 % on 30 s, 53 %
// on 60 s (chance 14 %; the best fixed phase 76 %), within half a bar 71 / 74 %. A learned
// model (structured perceptron, cross-validated) did no better.
//
// Two cues more since 2026-11-28 (the user: away from the Irish tables, toward any metre):
//   - where the tune starts playing itself again: a span of the melody matching what came 2, 4
//     or 8 bars before (or comes after) from a position on, and not just before it. A section
//     played again starts there — its first bar (repeatStarts). The half bar is what it
//     settles: the 1 and the 3 of a reel, the 1 and the 4 of a jig, accented alike;
//   - the bar's accents as THIS recording plays them: once placed, each position's mean weight,
//     mixed half and half with the pattern, and the bars placed again (learnedPattern) — one
//     pass, a second changes nothing.
// On the session truth (transcription-bench bars-diag.mjs): 54.1 -> 60.7 % on a downbeat (the
// two halves of the sessions 61.4 / 60.0), bars off by half a bar 21 -> 14 %; the notes, the
// metre, the dotted pairs as they were. Each cue alone: +2.5 and +1, in the judge's noise; the
// two together hold over their neighbours (59.5-61.4) and on two other note engines (+4.3,
// +5.2). And the pattern learned whole (no table at all after the first placing): 60.4 % —
// the tables matter little once the recording says how it accents.
//
// And the repetition heard in the SOUND (2026-11-28 night, the metre + key research outside the
// repo, metre-key-bench/JOURNAL.md): the decoder's notes are too wrong for repeats to be found
// on them alone — on perfect notes the repetition is the strongest cue there is, on ours it
// barely beats chance, wrong pitch classes and lost notes being what breaks it (simulated: 25 %
// of notes a tone off costs 21 points, octaves nothing, repeated notes fused nothing). The
// chroma of the 48-note energies, one per grid step, compared a whole number of bars away
// (soundRepeats), owes nothing to the notes. On the session truth 61.9 -> 65.9 % on a downbeat
// (the two halves 65.3 / 66.4; weights 7-14 times the mean all within 65.3-65.9), bars off by
// half a bar 15.1 -> 11.5 %; the metre detected rather than given: 62.1 -> 66.1. On a second
// bench, Bédou's solos (145 recordings, up to 2 min each, score following as the truth): 32.6 ->
// 34.6 % — solo players accent little or on the 2 and the 4, which no cue here settles.

// The given metres (never guessed) on the same plan: the bar's first beat strongest, the others
// as in the two measured patterns; not measured on their own (no corpus of them yet).
const MEASURED: Record<string, number[]> = { '4/4': [4, 0, 1, 0, 2, 0, 1, 0], '6/8': [3, 0, 0, 2, 0, 0] };

/** The weight of each quaver of a bar: the measured 4/4 and 6/8; any other metre by the rule
 *  they and the earlier table (2/4, 3/4, 9/8, 12/8) follow — the first beat 3, or 4 with four
 *  beats or more, the middle one 2 when the beats are even and four or more, the others 1. */
function patternOf(metre: MetreShape): number[] {
  const measured = asFourFour(metre) ? MEASURED['4/4'] : MEASURED[metre.text];
  if (measured) return measured;
  const out = new Array<number>(metre.bar).fill(0);
  const starts = beatStarts(metre), B = starts.length;
  starts.forEach((at, i) => { out[at] = i === 0 ? (B >= 4 ? 4 : 3) : B >= 4 && B % 2 === 0 && i === B / 2 ? 2 : 1; });
  return out;
}
const LENGTH_WEIGHT = 0.3;
const SLIP = 20;
/** The lags a section is looked for again at, in bars. */
const REPEAT_LAGS = [2, 4, 8];
/** How much melody either side of a position says it repeats from there, in quavers. */
const REPEAT_SPAN = 8;
/** A repetition starting at a bar line, against the mean weight of a position. */
const REPEAT_WEIGHT = 1;
/** The learned accents' share in the pattern of the second placing. */
const LEARNED_SHARE = 0.5;
/** The repetition heard in the sound, against its own mean (added to the notes' repetition). */
const SOUND_REPEAT_WEIGHT = 1;
/** How many grid steps of chroma either side of a position its similarity is read on, in bars. */
const SOUND_REPEAT_SPAN = 1;
/** How far the copy a whole number of bars away may have slipped on the grid, in steps. */
const SOUND_REPEAT_SLIP = 2;
/** The least mean rise the repetition heard is scaled by (a cosine): below it, it says nothing. */
const SOUND_REPEAT_FLOOR = 0.01;

/** What each grid position weighs: the accent of a note starting there, and its length. */
function barWeights(notes: GridNote[], gridLength: number, grid: number[], novelty: ArrayLike<number>): Float64Array {
  const accent = new Float64Array(gridLength), length = new Float64Array(gridLength);
  for (const n of notes) { accent[n.at] = accentAt(novelty, grid[n.at]!); length[n.at] = n.quavers - 1; }
  let sum = 0, count = 0;
  for (const a of accent) if (a) { sum += a; count++; }
  const meanAccent = count ? sum / count : 1;
  return Float64Array.from(accent, (a, k) => a + LENGTH_WEIGHT * length[k]! * meanAccent);
}

/** For each grid position, how much a repetition starts there (see Bars above): at each lag
 *  (REPEAT_LAGS bars, back and forth), the share of the REPEAT_SPAN quavers from it whose
 *  pitch is the one a lag away, less that share over the REPEAT_SPAN before it — counted where
 *  both spans are heard enough to say. Summed over the lags. `B`: the bar, in quavers. */
export function repeatStarts(notes: GridNote[], gridLength: number, B: number): Float64Array {
  const pitch = new Int16Array(gridLength).fill(-1);
  for (const n of notes) for (let k = Math.ceil(n.at - 1e-9); k < n.at + n.quavers - 1e-9 && k < gridLength; k++) pitch[k] = n.pitch;
  const out = new Float64Array(gridLength);
  const same = new Float64Array(gridLength);
  for (const bars of REPEAT_LAGS) {
    for (const dir of [-1, 1]) {
      const L = dir * bars * B;
      // 1 the same pitch a lag away, 0 another, NaN not heard
      for (let k = 0; k < gridLength; k++) {
        const j = k + L;
        same[k] = j < 0 || j >= gridLength || pitch[k]! < 0 || pitch[j]! < 0 ? NaN : pitch[k] === pitch[j] ? 1 : 0;
      }
      const share = (from: number, to: number): number => {
        let t = 0, n = 0;
        for (let k = Math.max(0, from); k < Math.min(gridLength, to); k++) if (!Number.isNaN(same[k]!)) { t += same[k]!; n++; }
        return n >= REPEAT_SPAN / 2 ? t / n : NaN;
      };
      for (let k = 0; k < gridLength; k++) {
        const rise = share(k, k + REPEAT_SPAN) - share(k - REPEAT_SPAN, k);
        if (rise > 0) out[k] += rise;
      }
    }
  }
  return out;
}

/** For each grid position, how much the SOUND starts repeating there (see Bars above): the
 *  chroma of `features` (frames x PITCHES) over each grid step, and at each lag (REPEAT_LAGS
 *  bars, back and forth, the copy SOUND_REPEAT_SLIP steps either way, the best) the mean cosine
 *  of the SOUND_REPEAT_SPAN bars from the position, less that of the span before it — counted
 *  where it rises. Summed over the lags, then over its own mean. `B`: the bar, in quavers. */
export function soundRepeats(features: Float32Array, grid: number[], gridLength: number, B: number): Float64Array {
  const out = new Float64Array(gridLength);
  const frames = Math.floor(features.length / PITCHES);
  const chroma: Float64Array[] = [];
  for (let k = 0; k < gridLength; k++) {
    const from = Math.round(grid[k] ?? 0), to = Math.max(from + 1, Math.round(grid[k + 1] ?? from + 1));
    const c = new Float64Array(12);
    for (let u = Math.max(0, from); u < Math.min(to, frames); u++) for (let p = 0; p < PITCHES; p++) c[p % 12] += features[u * PITCHES + p]!;
    let norm = 0;
    for (const v of c) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < 12; i++) c[i]! /= norm;
    chroma.push(c);
  }
  const W = SOUND_REPEAT_SPAN * B;
  // the mean cosine of the W steps from a and from c (both wholly on the grid)
  const alike = (a: number, c: number): number => {
    let sum = 0, n = 0;
    for (let i = 0; i < W; i++) {
      const x = chroma[a + i], y = chroma[c + i];
      if (!x || !y) continue;
      let d = 0;
      for (let j = 0; j < 12; j++) d += x[j]! * y[j]!;
      sum += d; n++;
    }
    return sum / (n || 1);
  };
  for (const bars of REPEAT_LAGS) for (const dir of [1, -1]) for (let q = W; q + W <= gridLength; q++) {
    let rise = 0;
    for (let j = -SOUND_REPEAT_SLIP; j <= SOUND_REPEAT_SLIP; j++) {
      const c = q + dir * bars * B + j;
      // windows cut short by the recording's ends compare fewer steps: none of them
      if (c - W < 0 || c + W > gridLength) continue;
      const r = alike(q, c) - alike(q - W, c - W);
      if (r > rise) rise = r;
    }
    out[q] += rise;
  }
  // over its mean — floored: a sound alike everywhere (a bar played over and over) rises
  // nowhere, and its rounding errors must not then be blown up into a cue
  let mean = 0;
  for (const v of out) mean += v;
  mean = Math.max(SOUND_REPEAT_FLOOR, mean / (gridLength || 1));
  for (let q = 0; q < gridLength; q++) out[q] = out[q]! / mean;
  return out;
}

/** The bar's accents as the recording plays them under `bars`: each position's mean weight,
 *  scaled to the sum of `prior` and mixed with it (LEARNED_SHARE). */
export function learnedPattern(w: ArrayLike<number>, bars: boolean[], prior: number[]): number[] {
  const B = prior.length;
  const sum = new Float64Array(B), count = new Float64Array(B);
  let pos = -1;
  for (let k = 0; k < w.length; k++) {
    if (bars[k]) pos = 0; else if (pos >= 0) pos++;
    if (pos < 0 || pos >= B) continue;
    sum[pos] += w[k]!; count[pos]++;
  }
  const mean = Array.from(sum, (s, i) => (count[i] ? s / count[i]! : 0));
  const total = mean.reduce((a, b) => a + b, 0) || 1, priorTotal = prior.reduce((a, b) => a + b, 0);
  return prior.map((p, i) => (1 - LEARNED_SHARE) * p + LEARNED_SHARE * (mean[i]! / total) * priorTotal);
}

/** For each grid position, whether a bar starts there: placed once against the metre's
 *  pattern, then again against the pattern learned under those bars. `forced`: a grid position
 *  a bar must start at — the user's (the Transcription module's "Align the bars", 2026-11-28):
 *  the one path through it, both times, the rest of the tune laid out from there by the same
 *  rule, slips and all. `features`: the 48-note energies, for the repetition heard in the
 *  sound (soundRepeats). Also what lays out the bars of an ABC written already, timed on the
 *  recording by the audio sync (transcribeAudio.ts alignBars). */
export function barStarts(notes: GridNote[], gridLength: number, grid: number[], novelty: ArrayLike<number>, features: Float32Array, metre: MetreShape, forced?: number): boolean[] {
  const prior = patternOf(metre);
  const w = barWeights(notes, gridLength, grid, novelty);
  const repeats = repeatStarts(notes, gridLength, prior.length);
  const heard = soundRepeats(features, grid, gridLength, prior.length);
  for (let k = 0; k < gridLength; k++) repeats[k] += SOUND_REPEAT_WEIGHT * heard[k]!;
  const first = placeBars(w, repeats, prior, gridLength, forced);
  return placeBars(w, repeats, learnedPattern(w, first, prior), gridLength, forced);
}

/** The Viterbi path of the bar's phase: each position's weight times the pattern's at its
 *  place in the bar, a repetition starting at a bar line counted there, a slip of a quaver
 *  costing SLIP x the mean weight. */
function placeBars(w: Float64Array, repeats: Float64Array, pattern: number[], gridLength: number, forced?: number): boolean[] {
  const B = pattern.length;
  const meanW = w.reduce((a, b) => a + b, 0) / (w.length || 1) || 1;
  let score = new Float64Array(B);
  const back: Int8Array[] = [];
  for (let k = 0; k < gridLength; k++) {
    const next = new Float64Array(B), from = new Int8Array(B);
    for (let phi = 0; phi < B; phi++) {
      let best = -Infinity, arg = phi;
      for (const d of [0, 1, B - 1]) {
        const q = (phi + d) % B;
        const v = score[q]! - (d ? SLIP * meanW : 0);
        if (v > best) { best = v; arg = q; }
      }
      const place = (((k - phi) % B) + B) % B;
      next[phi] = best + w[k]! * pattern[place]! + (place === 0 ? REPEAT_WEIGHT * meanW * repeats[k]! : 0);
      from[phi] = arg;
      // only the phase that starts a bar here goes through the forced position
      if (k === forced && (((k - phi) % B) + B) % B !== 0) next[phi] = -Infinity;
    }
    score = next;
    back.push(from);
  }
  const starts = new Array<boolean>(gridLength).fill(false);
  let phi = 0;
  for (let q = 1; q < B; q++) if (score[q]! > score[phi]!) phi = q;
  for (let k = gridLength - 1; k >= 0; k--) {
    starts[k] = (((k - phi) % B) + B) % B === 0;
    phi = back[k]![phi]!;
  }
  return starts;
}

// ── The tune ─────────────────────────────────────────────────────────────────

/** A recording transcribed, before it is written: notes on the grid, where bars start. */
export interface Transcription {
  notes: GridNote[];
  /** For each grid position, whether a bar starts there. */
  bars: boolean[];
  /** The frame of each grid position. */
  grid: number[];
  metre: Metre;
  /** Quavers a second. */
  rate: number;
}

/** `classes`: the notes, 8 values each (transcriptor/src/decoder.ts's asClassNotes); `novelty`: what the
 *  grid, the repeated notes and the bars read — liveTempo's Novelty of the 48-note energies
 *  `features` (frames x PITCHES), or that mixed with the decoder's onset function;
 *  `metreNovelty`: what the metre reads (liveTempo's Novelty: the metre's rule was fitted on
 *  its accents); all at `fps` frames a second, the same frames; `rate`: the quaver rate
 *  (liveTempo's estimateRate); `given`: the metre when the user gave one, else it is told from
 *  the recording (4/4 or 6/8); `downbeat`: a frame a bar starts at, the user's — the grid
 *  position nearest it (barStarts' `forced`). Null when no tune was heard. */
export function transcribe(classes: ArrayLike<number>, novelty: ArrayLike<number>, features: Float32Array, fps: number, rate: number, metreNovelty: ArrayLike<number> = novelty, given?: Metre, downbeat?: number): Transcription | null {
  const heard = withOctaves(classNotes(classes));
  if (heard.length < 2 || !(rate > 0)) return null;
  const P = fps / rate;
  const grid = quaverGrid(gridSignal(novelty, heard), P);
  if (grid.length < 2) return null;
  const placed = onGrid(heard, grid, P);
  // a grid index past the grid (notes crowding its end) reads its last point
  const frameOf = [...grid];
  while (frameOf.length < placed[placed.length - 1]!.at + 1) frameOf.push(grid[grid.length - 1]!);
  // a metre given that this writer cannot lay out is as none given
  const metre = (given !== undefined ? parseMetre(given) : null) ?? parseMetre(metreOf(metreNovelty, features, P))!;
  const last = placed[placed.length - 1]!;
  // the bars from the notes as heard (measured so), before the repeated notes are split
  const gridLength = last.at + last.quavers;
  let forced: number | undefined;
  if (downbeat !== undefined && Number.isFinite(downbeat)) {
    let best = Infinity;
    for (let k = 0; k < Math.min(gridLength, frameOf.length); k++) {
      const d = Math.abs(frameOf[k]! - downbeat);
      if (d < best) { best = d; forced = k; }
    }
    // further than a quaver from every grid position — a passage transcribed
    // again that no longer holds the note — it says nothing of these bars
    if (best > P) forced = undefined;
  }
  const bars = barStarts(placed, gridLength, frameOf, novelty, features, metre, forced);
  const onsets = new Map(placed.map((n, i) => [n.at, heard[i]!.start]));
  const notes = brokenPairs(splitRepeats(placed, frameOf, novelty, features), onsets, bars, frameOf, metre);
  return { notes: toBarEnd(notes, bars, metre), bars, grid: frameOf, metre: metre.text, rate };
}

/** The last note held to the end of its bar, as a tune's last note is written ("A4"), not
 *  only as long as it sounded (the decoder hears where the sound stops). */
function toBarEnd(notes: GridNote[], bars: boolean[], metre: MetreShape): GridNote[] {
  const last = notes[notes.length - 1];
  if (!last) return notes;
  let start = -1;
  for (let k = Math.min(Math.floor(last.at), bars.length - 1); k >= 0; k--) if (bars[k]) { start = k; break; }
  if (start < 0) return notes;
  const end = start + metre.bar;
  if (end <= last.at + last.quavers) return notes;
  const quavers = end - last.at;
  return [...notes.slice(0, -1), { ...last, quavers, sounds: quavers }];
}

/** One MIDI pitch a quaver, rests left out: what the key detection reads (FolkFriend's until
 *  2026-12-08, our profiles since: transcribeAudio.ts). */
export function quaverContour(t: Transcription): number[] {
  const out: number[] = [];
  for (const n of t.notes) for (let k = 0; k < n.sounds; k++) out.push(n.pitch);
  return out;
}

// ── Keys and spelling ────────────────────────────────────────────────────────

export type Mode = 'maj' | 'min' | 'dor' | 'mix';
const MODE_DEGREE: Record<Mode, { semitones: number; step: number }> = {
  maj: { semitones: 0, step: 0 }, dor: { semitones: 2, step: 1 }, mix: { semitones: 7, step: 4 }, min: { semitones: 9, step: 5 },
};
const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const MAJOR = [0, 2, 4, 5, 7, 9, 11];
/** The major key of each pitch class, by its simplest signature. */
const MAJOR_NAME = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** A key: its signature (each letter's alteration) and its ABC name. */
export interface Key {
  name: string;
  signature: Record<string, number>;
  /** Flats in the signature: an accidental off the scale is written flat. */
  flat: boolean;
  /** The tonic: its letter and pitch class. */
  tonic: { letter: string; pc: number };
}

export function makeKey(tonic: number, mode: Mode): Key {
  const parent = (((tonic - MODE_DEGREE[mode].semitones) % 12) + 12) % 12;
  // Six sharps or six flats (F# or Gb major): the one naming the tonic as its major key is
  // named — Eb minor, Ab dorian, not D# minor, G# dorian (the user, 2026-11-28: the circle of
  // fifths' names, D# == Eb written Eb).
  if (parent === 6 && mode !== 'maj') {
    const gb = keyOn('Gb', 6, mode, tonic);
    if (gb.name.startsWith(MAJOR_NAME[tonic]!)) return gb;
  }
  return keyOn(MAJOR_NAME[parent]!, parent, mode, tonic);
}

const MODES_IN_ORDER: Mode[] = ['maj', 'min', 'dor', 'mix'];

/** The mode on `tonic` whose scale holds the most of `contour` (MIDI pitches, one a quaver):
 *  the tonic given, the mode not (the Transcription module's "Auto" mode, 2026-11-28, the
 *  user). Where two hold as many — a tune that never plays the degree between them, the 6th of
 *  minor and dorian, the 7th of major and mixolydian — `heard`'s mode when it is one of them
 *  (the key told from the recording, on the same tonic), else the first of major, minor,
 *  dorian, mixolydian. */
export function modeOn(contour: number[], tonic: number, heard?: Mode): Mode {
  const counts = new Array<number>(12).fill(0);
  for (const m of contour) counts[((m % 12) + 12) % 12]!++;
  const fit = (mode: Mode): number => {
    const key = makeKey(tonic, mode);
    return LETTERS.reduce((sum, l) => sum + counts[(NATURAL[l]! + key.signature[l]! + 12) % 12]!, 0);
  };
  const scores = MODES_IN_ORDER.map(fit);
  const best = Math.max(...scores);
  const tied = MODES_IN_ORDER.filter((_, i) => scores[i] === best);
  return heard && tied.includes(heard) ? heard : tied[0]!;
}

/** The key of `mode` on `tonic` whose parent major is named `name` (pitch class `parent`). */
function keyOn(name: string, parent: number, mode: Mode, tonic: number): Key {
  const root = LETTERS.indexOf(name[0]!);
  const signature: Record<string, number> = {};
  const scale = MAJOR.map((step, i) => {
    const letter = LETTERS[(root + i) % 7]!;
    let alt = (parent + step - NATURAL[letter]! + 24) % 12;
    if (alt > 6) alt -= 12;
    signature[letter] = alt;
    return { letter, alt };
  });
  const t = scale[MODE_DEGREE[mode].step]!;
  const flat = Object.values(signature).some(a => a < 0);
  return { name: `${t.letter}${t.alt > 0 ? '#' : t.alt < 0 ? 'b' : ''}${mode}`, signature, flat, tonic: { letter: t.letter, pc: tonic } };
}

/** The key of FolkFriend's ABC (its "K:" line, contour_to_abc), or null. Not used by the app since
 *  2026-12-08 (the key is ours: transcribeAudio.ts); kept for transcriptor/bench/worker-e2e.js. */
export function keyOfAbc(abc: string): Key | null {
  const m = /^K:([A-G])([#b]?)(maj|min|dor|mix)/m.exec(abc);
  if (!m) return null;
  const tonic = (NATURAL[m[1]!]! + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12) % 12;
  return makeKey(tonic, m[3] as Mode);
}

/** A note off the scale, by its semitones above the tonic: the degree whose letter it takes,
 *  as the tonic's major scale and its borrowed notes spell it — a raised 4th, the leading tone,
 *  a 3rd, 6th or 7th lowered, or raised back in a minor or modal key: in G major, Bb and Eb,
 *  not A# and D# (Antton's tune, 25-11); in D minor, the leading tone C#, not Db (Bédou, 25-11).
 *  A semitone above the tonic (a lowered 2nd or a raised tonic) is left to the rules below. */
const DEGREE_OF: Record<number, number> = { 0: 0, 2: 1, 3: 2, 4: 2, 5: 3, 6: 3, 7: 4, 8: 5, 9: 5, 10: 6, 11: 6 };

/** A MIDI pitch's letter and alteration in `key`: in the scale as the signature has it, then
 *  by its degree (DEGREE_OF), otherwise a natural where one fits, else a sharp (a flat in a
 *  flat key). */
function spell(midi: number, key: Key): { letter: string; alt: number } {
  const pc = ((midi % 12) + 12) % 12;
  for (const l of LETTERS) if ((NATURAL[l]! + key.signature[l]! + 12) % 12 === pc) return { letter: l, alt: key.signature[l]! };
  const degree = DEGREE_OF[(pc - key.tonic.pc + 12) % 12];
  if (degree !== undefined) {
    const letter = LETTERS[(LETTERS.indexOf(key.tonic.letter) + degree) % 7]!;
    let alt = (pc - NATURAL[letter]! + 24) % 12;
    if (alt > 6) alt -= 12;
    // (a double sharp or flat — G#min's F## — the writer cannot show: the rules below)
    if (Math.abs(alt) <= 1) return { letter, alt };
  }
  for (const l of LETTERS) if (NATURAL[l] === pc) return { letter: l, alt: 0 };
  for (const l of LETTERS) if ((NATURAL[l]! + (key.flat ? -1 : 1) + 12) % 12 === pc) return { letter: l, alt: key.flat ? -1 : 1 };
  return { letter: 'C', alt: 0 };
}

/** ABC of `letter` sounding `midi` (alteration `alt`): C4 = 60 is "C", C5 "c". */
function abcPitch(letter: string, alt: number, midi: number): string {
  const octave = Math.floor((midi - alt) / 12) - 1;
  if (octave >= 5) return letter.toLowerCase() + "'".repeat(octave - 5);
  return letter + ','.repeat(Math.max(0, 4 - octave));
}

// ── The ABC text ─────────────────────────────────────────────────────────────

/** Lengths one ABC note can show with L:1/8, longest first: a longer or odd one is tied. */
const LENGTHS = [12, 8, 6, 4, 3, 2, 1];
/** Where a beam starts in a bar, in quavers: half a 4/4 bar; else each beat — a crotchet of
 *  2/4 and 3/4, a dotted one of the compound metres, a minim of 2/2, a group of 7/8. */
function beamStarts(metre: MetreShape): Set<number> {
  if (metre.beats.length === 4 && metre.beats.every(b => b === 2)) return new Set([0, 4]);
  return new Set(beatStarts(metre));
}

/** The Q: line of a quaver rate (quavers a second), in the metre's beat: a dotted crotchet in
 *  a compound metre, else its lower figure's note. */
function tempoLine(metre: MetreShape, rate: number): string {
  if (compound(metre)) return `3/8=${Math.round(rate * 20)}`;
  return `1/${metre.unit}=${Math.round((rate * 60 * metre.unit) / 8)}`;
}
const BARS_PER_LINE = 4;
/** A silence after a note is written from a dotted crotchet on; shorter, the note is held: the
 *  breath at the end of a phrase (a crotchet, often) is written as the held note players write
 *  ("d4", the user's truth of clean.mp3) — the decoder now hears where a note stops. */
const MIN_REST = 3;

/** The M:, L:, Q:, K: lines and the body of a transcription in `key` (the caller adds X:
 *  and T:). */
export function writeAbc(t: Transcription, key: Key): string {
  const metre = parseMetre(t.metre)!;
  const beams = beamStarts(metre);
  // notes and rests (pitch null), each from grid position `at`
  const events: { pitch: number | null; at: number; len: number; broken?: '>' | '<' }[] = [];
  for (const n of t.notes) {
    const rest = n.quavers - n.sounds;
    if (rest >= MIN_REST) {
      events.push({ pitch: n.pitch, at: n.at, len: n.sounds });
      events.push({ pitch: null, at: n.at + n.sounds, len: rest });
    } else events.push({ pitch: n.pitch, at: n.at, len: n.quavers, broken: n.broken });
  }
  const isBar = (k: number) => t.bars[k] === true;
  let out = '';
  let barsOnLine = 0;
  // quavers since the bar's start — in a pickup, counted back from the first bar line, so
  // that its beams fall where the bar's would ("D EFG|" in 6/8, not "DEF G|": the review of
  // 2026-11-28)
  const firstBar = t.bars.findIndex(b => b === true);
  const head = events[0]?.at ?? 0;
  let inBar = firstBar > head ? (((metre.bar - (firstBar - head)) % metre.bar) + metre.bar) % metre.bar : 0;
  let accidentals = new Map<string, number>();
  let started = false;
  let previous = 0; // the length of the note before, in its bar
  for (const e of events) {
    let at = e.at, left = e.len;
    while (left > 0) {
      if (isBar(at)) {
        if (started) {
          // no space before a bar line, as TheSession writes them (Bédou, 23-11)
          out += '|';
          barsOnLine++;
          if (barsOnLine >= BARS_PER_LINE) { out += '\n'; barsOnLine = 0; } else out += ' ';
        }
        inBar = 0;
        previous = 0;
        accidentals = new Map();
      }
      started = true;
      // up to the next bar line, then the longest length a note can show
      let room = 1;
      while (room < left && !isBar(at + room)) room++;
      const len = LENGTHS.find(l => l <= room)!;
      // quavers beamed by groups; a crotchet or longer has no beam, set apart
      if (inBar > 0 && (beams.has(inBar % metre.bar) || len > 1 || previous > 1)) out += ' ';
      previous = len;
      if (e.pitch === null) out += 'z';
      else {
        const { letter, alt } = spell(e.pitch, key);
        // accidentals hold for the rest of the bar, at their octave
        const id = abcPitch(letter, 0, e.pitch - alt);
        const current = accidentals.get(id) ?? key.signature[letter]!;
        if (current !== alt) {
          out += alt === 1 ? '^' : alt === -1 ? '_' : '=';
          accidentals.set(id, alt);
        }
        out += abcPitch(letter, alt, e.pitch);
      }
      if (len > 1) out += String(len);
      if (e.broken) out += e.broken;
      at += len;
      left -= len;
      inBar += len;
      if (left > 0 && e.pitch !== null) out += '-';
    }
  }
  return [`M:${metre.text}`, 'L:1/8', `Q:${tempoLine(metre, t.rate)}`, `K:${key.name}`, `${out.trim()}|]`].join('\n');
}

