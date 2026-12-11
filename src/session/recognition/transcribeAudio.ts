import { createUnifiedDecoder, syncRoll, detectKey, RATE, type AnalyserFactory } from '../../../transcriptor/src/unified/index.ts';
import { OctaveSums } from '../../../transcriptor/src/unified/octaves.ts';
import { createAnalyser, type PeaksChunk } from '../../../transcriptor/src/spectrum.ts';
import { gridNovelty, asClassNotes, resample, ANALYSIS_DEFAULTS, HOP, type Note } from '../../../transcriptor/src/decoder.ts';
import { Novelty, estimateRate } from '../liveTempo';
import { MATCH_USABLE, type FollowResult } from '../scoreFollow';
import { followScore } from './followScore';
import { transcribe, quaverContour, makeKey, modeOn, writeAbc, barStarts, type GridNote, type Metre, type Mode, type Transcription } from './transcription';
import { readTune, scoreOf, writeTune as writeBars, type WrittenTune } from './abcBars';

// ── A recording written as ABC ───────────────────────────────────────────────
// The Transcription module's whole chain, out of scoreFollowWorker.ts (2026-11-26) so that a
// test can run it end to end in Node on scenes whose truth is known (transcribeAudio.test.ts).
//
// FolkFriend-free since the decoder unification (step 5b, 2026-12-08). FolkFriend gave it three
// things, each replaced as the research measured it (incremental-decoder/transcription and p0,
// outside the repo):
//   - the notes: the unified decoder's main reading — the very notes the audio sync aligns on
//     (syncNotes.ts), and the live recognition reads — each note's octave profile alongside
//     (octaves.ts);
//   - the 48-note energies the novelty, the tempo, the metre, the grid, the repeated notes and the
//     bars read (FolkFriend's take_magnitude_features): our short window's autocorrelation at MIDI
//     48-95, the short frame starting with each frame of 1024 samples ("own1"; quaver rate within
//     4 % of the score following's 91.5 -> 96.7 % on 153 session extracts);
//   - the key (FolkFriend's contour_to_abc on the quaver contour): our profiles (unified/key.ts),
//     the same signatures on the same contours, the tonic and mode a little better.
// This chain itself on the research's judges (2026-12-08, the app's WebAssembly analysis; against
// FolkFriend's chain): 170 session extracts, notes as written 67.2 -> 68.2 % (paired +0.9 ± 0.3),
// exact pitches 77.6 -> 77.2 (-0.4 ± 0.25), quaver by quaver 77.6 -> 77.5, bars on a downbeat
// 63.5 -> 64.1, within half a bar 75.2 -> 78.5, metre 98.2 -> 99.4, key signature 92.9 -> 91.8,
// tonic and mode 75.3 -> 76.5; 45 dotted dances, notes as written 54.3 -> 58.3; tuneset 83.7 ->
// 83.9; solo flute's notes written in excess 12.9 -> 10.0 %; the user's recording unchanged. The
// same notes read without our class view (the research's best on whole recordings) did no better
// in the files regime (exact 77.2, written 67.8, key 91.2 / 74.1). Since 2026-12-09 the notes are
// the decoder's one reading, nothing read past the frame, in place of the files' window (60 s past,
// 2 s ahead): within the noise on the notes (incremental-decoder/onelane, outside the repo: flute
// f 75.1 vs 75.6 ± 1.4, session extracts exact -0.36 ± 0.17 point).

/** The frames of the 48-note energies and of everything read off them (novelty, tempo, grid,
 *  bars): 1024 samples at RATE, the frames everything here was measured on. */
const FRAME = 1024;
const FPS = RATE / FRAME;
/** Seconds handed to the decoder at a time (syncNotes.ts: any chunking, the same notes). */
const CHUNK_S = 10;
/** The largest alignment "Align the bars" makes (frames of the passage times quavers of the
 *  score): its tables are 10 bytes a cell — some 60 MB. A longer passage gets its bars laid
 *  out from the note tapped alone (alignBars). */
const ALIGN_CELLS = 6e6;
/** The least share of the passage the ABC must be followed over to be timed on it. */
const ALIGN_COVER = 0.5;

/** What the user may say of the recording beforehand (the Transcription module's settings): each
 *  one given replaces what would be told from the recording. Nothing here changes which notes
 *  are heard — the metre places the bars, the key spells the notes. No tempo: the user found
 *  it of no use (2026-11-28), the grid's own is kept. */
export interface TranscribeSettings {
  /** The metre, as M: writes it (parseMetre): else 4/4 or 6/8, told from the recording. */
  metre?: Metre;
  /** The key: its tonic's pitch class (0 = C) and its mode — or the tonic alone, the mode
   *  then the one whose scale holds the notes best (modeOn). Else our key detection. */
  key?: { tonic: number; mode?: Mode };
  /** Seconds from the start of the PCM a bar starts at — the user's "Align the bars"
   *  (2026-11-28), kept with the transcription: the bars laid out through it (transcription.ts's
   *  barStarts). Outside the PCM, as none. */
  downbeat?: number;
}

/** "Align the bars": the ABC on screen — the draft or anything typed over it — and the note
 *  tapped in it: its rank among the notes and rests written, a tied note's every part counted
 *  (abcViewer.ts symbolRank). */
export interface Realign {
  draft: string;
  symbol: number;
}

/** What was written: the ABC, and when the bars were aligned, the instant they were aligned
 *  on (seconds from the PCM's start) — what is kept to lay them out so again. */
export interface Written {
  abc: string;
  downbeat?: number;
}

/** A recording heard for its transcription: its notes (each with its octave profile), its 48-note
 *  energies (frames of FRAME samples x 48, MIDI 48-95) and the grid's onset function (a value
 *  every HOP samples, each centred `onsetCentre` samples after its start). */
export interface Heard {
  notes: Note[];
  features: Float32Array;
  onsets: Float32Array;
  onsetCentre: number;
}

/** `pcm` (mono, at RATE) heard: one pass of the analysis feeds the unified decoder, our 48-note
 *  energies (taken off the decoder's own short window as it goes by) and the
 *  grid's onset function (a window of gridSize samples). The WebAssembly analysis when given
 *  (`analyser`), else the TypeScript one. */
export function hearAudio(pcm: Float32Array, onRatio: (r: number) => void = () => {}, analyser?: AnalyserFactory): Heard {
  const make = analyser ?? createAnalyser;
  const frames = Math.floor(pcm.length / FRAME);
  const per = FRAME / HOP;
  const features = new Float32Array(frames * 48);
  // the short window's autocorrelation rows of the frames starting a FRAME ("own1")
  const own = (c: PeaksChunk): PeaksChunk => {
    if (!c.acf) return c;
    const n = c.acfNotes ?? 61, lo = 48 - (c.acfLow ?? 40);
    for (let i = 0; i < c.frames; i++) {
      const t = c.firstFrame + i;
      if (t % per !== 0 || t / per >= frames) continue;
      features.set(c.acf.subarray(i * n + lo, i * n + lo + 48), (t / per) * 48);
    }
    return c;
  };
  const tapped: AnalyserFactory = (rate, o) => {
    const a = make(rate, o);
    return o.acf ? { push: x => a.push(x), take: () => own(a.take()), finish: () => own(a.finish()) } : a;
  };
  const sums = new OctaveSums();
  const d = createUnifiedDecoder({
    rate: RATE, opinion: false, analyser: tapped,
    onFront: front => sums.attach(front),
  });
  const gridSize = ANALYSIS_DEFAULTS.gridSize!;
  const grid = make(RATE, { size: gridSize, hop: HOP, fluxLag: ANALYSIS_DEFAULTS.fluxLag, peaks: false });
  const onsetParts: PeaksChunk[] = [];
  const notes: Note[] = [];
  const take = () => {
    const settled = d.takeSettled();
    for (const n of settled) notes.push({ cls: n.cls, onset: n.onset, offset: n.offset, power: n.power, octaves: sums.profile(n.cls, n.t0, n.t1) });
    if (settled.length) sums.forget(settled[settled.length - 1]!.t1);
  };
  const chunk = Math.round(CHUNK_S * RATE);
  for (let i = 0; i < pcm.length; i += chunk) {
    const x = pcm.subarray(i, Math.min(pcm.length, i + chunk));
    d.push(x);
    grid.push(x);
    onsetParts.push(grid.take());
    take();
    onRatio(Math.min(1, (i + chunk) / pcm.length));
  }
  d.finish();
  onsetParts.push(grid.finish());
  take();
  let count = 0;
  for (const c of onsetParts) count = Math.max(count, c.firstFrame + c.frames);
  const onsets = new Float32Array(count);
  for (const c of onsetParts) onsets.set(c.flux.subarray(0, c.frames), c.firstFrame);
  return { notes, features, onsets, onsetCentre: gridSize / 2 };
}

/** What the transcription reads of what was heard: the novelty of the 48-note energies, the
 *  quaver rate (null: no tempo heard), the grid's novelty (gridNovelty). */
function readHeard(h: Heard) {
  const novelty = new Novelty().of(h.features);
  const rate = estimateRate(novelty, FPS)?.rate ?? null;
  return { novelty, rate, grid: gridNovelty(novelty, h, FRAME) };
}

/** The ABC of `pcm` at `rate` — its M:, L:, Q:, K: lines and the tune — or null when no tune
 *  was heard. The WebAssembly analysis when given (`analyser`), else the TypeScript one. */
export function transcribeAudio(pcm: Float32Array, rate: number, onRatio: (r: number) => void = () => {}, settings: TranscribeSettings = {}, analyser?: AnalyserFactory): string | null {
  return writeTune(pcm, rate, onRatio, settings, analyser)?.abc ?? null;
}

/** transcribeAudio, with the instant the bars were laid out through (settings.downbeat), when
 *  it was in the passage. Brought to RATE first: the decoder's frames and windows then last what
 *  they lasted in the measures. */
export function writeTune(pcm: Float32Array, rate: number, onRatio: (r: number) => void = () => {}, settings: TranscribeSettings = {}, analyser?: AnalyserFactory): Written | null {
  const audio = rate === RATE ? pcm : resample(pcm, rate, RATE);
  const heard = hearAudio(audio, r => onRatio(0.95 * r), analyser);
  const { novelty, rate: quaverRate, grid } = readHeard(heard);
  if (!quaverRate) return null;
  const { metre, key: givenKey } = settings;
  const seconds = audio.length / RATE;
  const downbeat = settings.downbeat !== undefined && settings.downbeat >= 0 && settings.downbeat <= seconds ? settings.downbeat : undefined;
  const tune = transcribe(asClassNotes(heard.notes, FPS), grid, heard.features, FPS, quaverRate, novelty, metre, downbeat === undefined ? undefined : downbeat * FPS);
  onRatio(1);
  if (!tune) return null;
  return { abc: writeAbc(tune, keyOf(tune)), ...(downbeat !== undefined ? { downbeat } : {}) };

  /** The key: the one given, its tonic only (its mode told from the notes), or detected. */
  function keyOf(t: Transcription) {
    if (givenKey?.mode) return makeKey(givenKey.tonic, givenKey.mode);
    const pitches = quaverContour(t);
    const detected = detectKey(pitches);
    if (!givenKey) return detected ? makeKey(detected.tonic, detected.mode) : makeKey(0, 'maj');
    // the tonic given, its mode told from the notes; the detected key's mode breaks a tie
    const heardMode = detected && detected.tonic === givenKey.tonic ? detected.mode : undefined;
    return makeKey(givenKey.tonic, modeOn(pitches, givenKey.tonic, heardMode));
  }
}

// ── "Align the bars" (2026-11-28; through the audio sync since 2026-12-08) ───
// The transcriber places the bars by the accents it hears, in one go over the whole tune: when
// it is half a bar off, it is off everywhere. The user taps the note a bar starts on. Since the
// decoder unification (step 5b, the user's decision of 2026-12-08) the recording is not
// transcribed again: the ABC on screen — the draft, or anything typed over it, from any version
// of the transcriber — is aligned on the recording as the audio sync aligns a score (its notes
// one pitch a quaver, followScore over the roll of the notes heard), which times each of its
// quavers; the bars are then laid out over ITS notes by the transcriber's own rule (barStarts:
// the accents heard at those instants, the repetitions, a quaver's slip where the playing slips),
// the one path through the note tapped, and written in (abcBars.ts): the notes as they were,
// only the bar lines moved. The instant of the note tapped is what is kept (settings.downbeat):
// transcribing again lays the bars through it.
//
// An ABC the recording does not play (another tune pasted in, a passage changed since) cannot
// be timed: its bars are then laid out every bar's length from the note tapped, and no instant
// is kept.

/** Where each quaver of a score `quavers` long starts, in seconds of the alignment's audio: the
 *  first time it was entered, the ones skipped placed between their neighbours (beyond the first
 *  or last one entered, a quaver apart at the alignment's typical step). Null under two. */
function quaverTimes(r: FollowResult, quavers: number): number[] | null {
  const at = new Array<number>(quavers).fill(NaN);
  r.indices.forEach((q, i) => { if (q >= 0 && q < quavers && Number.isNaN(at[q]!)) at[q] = r.times[i]!; });
  const known = at.flatMap((t, q) => (Number.isNaN(t) ? [] : [q]));
  if (known.length < 2) return null;
  const steps = known.slice(1).map((q, i) => (at[q]! - at[known[i]!]!) / (q - known[i]!)).filter(s => s > 0).sort((a, b) => a - b);
  const step = steps[steps.length >> 1] ?? 0.15;
  let k = 0;
  for (let q = 0; q < quavers; q++) {
    if (!Number.isNaN(at[q]!)) continue;
    while (k + 1 < known.length && known[k + 1]! < q) k++;
    const a = known[k]!, b = known.find(x => x > q);
    if (q < a) at[q] = at[a]! - (a - q) * step;
    else if (b === undefined) at[q] = at[a]! + (q - a) * step;
    else at[q] = at[a]! + ((at[b]! - at[a]!) * (q - a)) / (b - a);
  }
  return at;
}

/** The written notes as the bars' rule reads the transcriber's (GridNote): those starting on a
 *  quaver, a tied note one, each lasting until the next. */
function gridNotesOf(t: WrittenTune): GridNote[] {
  const starts: { pitch: number; at: number; sounds: number }[] = [];
  let tiedFrom: number | null = null;
  for (const s of t.symbols) {
    const continued = tiedFrom !== null && s.pitch === tiedFrom;
    tiedFrom = s.tied ? s.pitch : null;
    if (s.pitch === null || Math.abs(s.at - Math.round(s.at)) > 1e-6) continue;
    if (continued && starts.length) { starts[starts.length - 1]!.sounds += s.quavers; continue; }
    starts.push({ pitch: s.pitch, at: Math.round(s.at), sounds: s.quavers });
  }
  const end = Math.ceil(t.length - 1e-6);
  return starts.map((n, i) => {
    const quavers = Math.max(1, (starts[i + 1]?.at ?? end) - n.at);
    return { pitch: n.pitch, at: n.at, quavers, sounds: Math.min(quavers, Math.max(1, Math.round(n.sounds))) };
  });
}

/** "Align the bars" on `draft` (any ABC), the note of rank `symbol` starting a bar, timed on
 *  `pcm` at `rate` (the passage it was written from): the ABC written again (its every line, the
 *  header as it was) and the instant of the note tapped (seconds from the PCM's start) when the
 *  ABC could be timed on the recording. 'unreadable': the ABC holds what the bars cannot be laid
 *  out in (abcBars.ts), or the note tapped is not one it counts. */
export function alignBars(pcm: Float32Array, rate: number, draft: string, symbol: number, onRatio: (r: number) => void = () => {}, analyser?: AnalyserFactory): Written | 'unreadable' {
  const tune = readTune(draft);
  const tapped = tune?.symbols[symbol];
  if (!tune || !tapped) return 'unreadable';
  const B = tune.metre.bar;
  const audio = rate === RATE ? pcm : resample(pcm, rate, RATE);
  const score = scoreOf(tune);
  const frames = Math.floor(audio.length / FRAME);
  let times: number[] | null = null;
  let heard: Heard | null = null;
  if (score.length >= 2 && frames * score.length <= ALIGN_CELLS) {
    heard = hearAudio(audio, r => onRatio(0.8 * r), analyser);
    const r = followScore(syncRoll(heard.notes, frames), score, { fps: FPS }, p => onRatio(0.8 + 0.2 * (p.stage === 'tempo' ? p.ratio / 2 : 0.5 + p.ratio / 2)));
    // Timed only where the recording plays this ABC: in its own key (it was written from it),
    // over most of the passage, its notes on the score as the audio sync wants them to be
    // followed at all. A short tune pasted in found a stretch somewhere, in another key, at 0.8.
    if (r && r.transpose === 0 && r.match >= MATCH_USABLE && r.end - (r.times[0] ?? r.end) >= ALIGN_COVER * (audio.length / RATE)) times = quaverTimes(r, score.length);
  }
  onRatio(1);
  const k = Math.round(tapped.at);
  if (times && heard && Math.abs(tapped.at - k) < 1e-6 && k < score.length) {
    // the transcriber's rule on the written notes, at the instants the recording plays them
    const { grid } = readHeard(heard);
    const frameOf = times.map(t => t * FPS);
    const bars = barStarts(gridNotesOf(tune), score.length, frameOf, grid, heard.features, tune.metre, k);
    const starts = bars.flatMap((b, q) => (b ? [q] : []));
    return { abc: writeBars(tune, starts), downbeat: Math.max(0, times[k]!) };
  }
  // not timed (or a note off the quavers): a bar's length apart, from the note tapped
  const starts: number[] = [];
  for (let s = tapped.at - B * Math.floor(tapped.at / B); s < tune.length; s += B) starts.push(s);
  let downbeat: number | undefined;
  if (times) {
    const lo = Math.min(times.length - 1, Math.floor(tapped.at)), next = times[lo + 1] ?? 2 * times[lo]! - (times[lo - 1] ?? times[lo]!);
    downbeat = Math.max(0, times[lo]! + (tapped.at - lo) * (next - times[lo]!));
  }
  return { abc: writeBars(tune, starts), ...(downbeat !== undefined ? { downbeat } : {}) };
}
