import type { EncodedPacketSink, InputAudioTrack } from 'mediabunny';
import { Analyzer } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { withLostSound } from '../audio/timedJoin';
import { opusPacketSamples } from '../audio/webmGapRepair';
import { contourToMidi, type FollowResult } from '../scoreFollow';
import { followScore } from './followScore';
import { openAudioInput } from '../audio/clipExtract';
import { pageDecodedChunks, PageDecodeFailed, type MonoChunk, type PageDecode } from '../audio/pageDecodedChunks';
import { getSettingContour } from './indexStore';
import { resample, RATE } from '../../../transcriptor/src/decoder.ts';
import { wasmAnalyser, type AnalyserFactory } from '../../../transcriptor/src/unified/index.ts';
import { writeTune, alignBars, type TranscribeSettings, type Realign } from './transcribeAudio';
import { initTranscriptor } from './transcriptorInit';
import { notesScanner, notesOfPcm, rollOf, locate, TempoNovelty, LONG_S, SYNC_FPS, type SyncNote } from './syncNotes';

// ── Score following worker ───────────────────────────────────────────────────
// All of the work, off the main thread — which is playing the recording and
// drawing the cursor meanwhile, and stuttered while the stretch was decoded
// there (measured 2026-10-28: 4 of the 6 seconds on a throttled phone CPU).
// Here, given the score as MIDI pitches (read off the drawn ABC on the page,
// syncedScore.tsx's scoreContour), and the setting's contour from the cached
// index when the version is one of TheSession's: each is aligned, and the one
// that fits the recording better is kept (perFrame, made for exactly that).
// Neither alone is enough (2026-10-29): the index unfolds some settings
// wrongly — Mick O'Connor's 16960 came out A A B for A A B B — while it plays
// ornaments as notes (a roll's upper note), as musicians do, where the
// drawing has none; measured on the 336 annotated tunes, the drawing alone
// left 13 covered under half against 6 for the index, and the better of the
// two did as well as the index everywhere, and better on 132. Then the
// detection's stretch of the recording decoded at its OWN rate (no
// OfflineAudioContext in a worker), its notes by the unified decoder (which
// resamples to its rate itself), written as the
// followers' roll, the alignment (syncNotes.ts: FolkFriend's cleaned features
// until 2026-12-08). No tune index is loaded — the score is given. The
// WebAssembly analysis where it loads (transcriptorInit.ts), else the
// TypeScript one: the same numbers within float rounding. The alignment
// itself runs in the module only (followScore.ts, 2026-12-11). Where this
// worker cannot decode — no AudioDecoder: Safari before 26, Firefox for
// Android — the page decodes for it, a stretch at a time (pageDecodedChunks.ts,
// 2026-12-15).

// A card's recording (2026-10-31, the user) has no detection to say where the
// tune is: `to` null, the whole of it — and a long one is first SEARCHED for
// the tune (syncNotes.ts `locate`): its notes, decoded as it streams by, then
// aligned a window at a time; only the stretch found is aligned as a
// detection's is. Aligned whole, an hour of recording would need its 700 MB
// of samples and gigabytes of alignment tables.

/** `unreadable`: "Align the bars" cannot lay bars out in the ABC given — a second voice, lyrics,
 *  a change of metre... (abcBars.ts) — or the note tapped is not one it counts. */
export type FollowFailure = 'no_contour' | 'no_audio' | 'no_alignment' | 'unreadable';
/** What a stretch gave the alignment: the roll of its notes (syncNotes.ts),
 *  `fps` frames a second, 48 values a frame — all an alignment needs of the
 *  audio. */
export interface HeardSpan { values: Float32Array; fps: number }
export type FollowStage = 'scan' | 'locate' | 'decode' | 'listen' | 'tempo' | 'align';
/** `score`: one MIDI pitch per quaver of a pass of the tune, as drawn — or
 *  empty, the index contour alone then (a detection's stretch only).
 *  `settingId`: the TheSession setting it is, whose index contour competes.
 *  `to` null: to the end of the recording, the tune being anywhere in it.
 *  `samples` false: the alignment alone, no 'decoded' message — nobody is
 *  going to play it (boundSuggestClient.ts).
 *  `decode`: the stretch alone — its alignment is known already, its samples
 *  are not (scoreFollowClient keeps those for the last one only). */
export type ScoreFollowRequest =
  | {
    type: 'follow'; audio: Blob; score: number[]; settingId?: string; from: number; to: number | null; samples?: false;
    /** The recording's key in a worker kept for a run of tunes on it
     *  (scoreFollowClient.ts FollowWorker): opened once, kept open for the
     *  next request with the same key. */
    keep?: string;
    /** The tempo the stretch was measured at (crotchets a minute, the
     *  alignment's unit): the alignment's tempo search starts from it alone
     *  rather than from every candidate (followScore.ts FOLLOW_DEFAULTS.bpms). */
    bpm?: number;
    /** Silence where the recording lost sound (decodeSpan): a live
     *  recording being made, whose detections stand on the wall clock. */
    lostSound?: true;
    /** What [from, to) gave the engine, kept from an alignment of it: not
     *  decoded nor listened to again — another score on the same stretch
     *  (N3b: an edit aligned anew). No samples are sent then. */
    features?: HeardSpan;
  }
  | { type: 'decode'; audio: Blob; from: number; to: number }
  /** The tempo's novelty of [from, to) (liveTempo.ts), for a detection's
   *  curve worked out when asked (2026-11-01): the novelty is never saved.
   *  Sent as it is worked out, so the curve grows (2026-11-02, the user). */
  | { type: 'tempo'; audio: Blob; from: number; to: number }
  /** [from, to) of the recording written out as ABC — the whole of it when
   *  absent — with what the user said of it (the Transcription module). */
  // `settings.downbeat` in seconds of the RECORDING here, as the module keeps it; `realign`,
  // "Align the bars" (transcribeAudio.ts alignBars): the ABC given written again, whole, its
  // bars aligned on [from, to) — nothing transcribed
  | { type: 'transcribe'; audio: Blob; from?: number; to?: number; settings?: TranscribeSettings; realign?: Realign };
export type ScoreFollowResponse =
  | { type: 'progress'; stage: FollowStage; ratio: number }
  /** The stretch, mono, at its own rate — sent before the alignment is done.
   *  `from`/`to`: the stretch as asked, in the recording's time — what
   *  decodes it again to the same first sample. */
  | { type: 'decoded'; pcm: Float32Array; rate: number; from: number; to: number }
  /** `heard`: what the stretch gave the engine, when the stretch did not
   *  depend on the score — a range given, or a recording short enough to be
   *  read whole — for the next score on it. */
  | { type: 'followed'; result: FollowResult; heard?: HeardSpan }
  /** The next stretch of novelty: `fps` frames a second, from the request's `from`. */
  | { type: 'novelty'; fps: number; values: Float32Array }
  | { type: 'tempo-done' }
  /** The transcription: its M:, L:, Q:, K: lines and the tune (transcription.ts) — with
   *  `realign`, the whole ABC given, its bars aligned. */
  // `downbeat`: in seconds of the recording, when the bars were laid out through one
  | { type: 'transcribed'; abc: string; downbeat?: number }
  | { type: 'failed'; reason: FollowFailure }
  | { type: 'error'; message: string }
  /** A stretch's file for the page to decode, where this worker cannot
   *  (pageDecodedChunks.ts): answered by a PageDecodeReply of the same id. */
  | { type: 'page-decode'; id: number; file: Blob; rate: number };
/** The page's answer to a 'page-decode': the file mono, or why not. */
export type PageDecodeReply =
  | { type: 'page-decoded'; id: number; pcm: Float32Array; rate: number }
  | { type: 'page-decoded'; id: number; error: string };

interface WorkerScope {
  postMessage(msg: ScoreFollowResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<ScoreFollowRequest | PageDecodeReply>) => void) | null;
}
const ctx = self as unknown as WorkerScope;

/** The page's decodes under way, by id. */
const pageDecodes = new Map<number, { resolve(d: { pcm: Float32Array; rate: number }): void; reject(e: Error): void }>();
let pageDecodeIds = 0;

/** `file` decoded by the page (decodeAudioData, which a worker has not). */
const decodeByPage: PageDecode = (file, rate) => new Promise((resolve, reject) => {
  const id = ++pageDecodeIds;
  pageDecodes.set(id, { resolve, reject });
  ctx.postMessage({ type: 'page-decode', id, file, rate });
});

/** The track decoded here, by mediabunny — or, when it cannot be (no
 *  AudioDecoder: Safari before 26, Firefox for Android), by the page
 *  (pageDecodedChunks.ts). 24-bit raw PCM through AudioData.copyTo kills the
 *  renderer (see localWaveform.ts): the page decodes it too. */
async function decodableHere(track: InputAudioTrack): Promise<boolean> {
  const codec = await track.getCodec();
  return !(codec && codec.startsWith('pcm-s24')) && track.canDecode();
}

/** The highest rate handed over as it is (FolkFriend's SAMPLE_RATE_MAX, when
 *  its engine read these samples, until 2026-12-08). The notes' decoder
 *  resamples any rate itself, linearly, with no low-pass: a 96 kHz recording
 *  is better halved first, pairs averaged. */
const RATE_MAX = 66_974;

/** The notes' analysis: the WebAssembly one where it loads (twice as fast),
 *  else undefined — the decoder's TypeScript one. */
async function syncAnalyser(): Promise<AnalyserFactory | undefined> {
  return (await initTranscriptor()) ? wasmAnalyser(Analyzer) : undefined;
}

type OpenAudio = Awaited<ReturnType<typeof openAudioInput>>;

/** [from, to) of `track` decoded by the page, each stretch handed to `take`
 *  as it comes; false when the page cannot decode it either. */
async function byPage(mb: OpenAudio['mb'], track: InputAudioTrack, from: number, to: number, take: (c: MonoChunk) => void): Promise<boolean> {
  try {
    for await (const c of pageDecodedChunks(mb, track, from, to, decodeByPage)) take(c);
    return true;
  } catch (e) {
    if (!(e instanceof PageDecodeFailed)) throw e;
    console.debug('[follow] not decoded by the page either', e.message);
    return false;
  }
}

/** The recording kept open for a run of tunes on it (`keep`, BoundAligner,
 *  2026-12-11). An MP3 is found its way into by reading its frames' headers
 *  from its start (mediabunny's Mp3Demuxer keeps them, per opened file): a
 *  worker per tune read an hour's worth again for each tune near the end of
 *  an hour, its stretch's decoding going from 0.9 to 2.1 s over the
 *  recording (the user's import of Korea, the chronos of 2026-12-11). Kept
 *  open, they are read once. */
let kept: { key: string; open: OpenAudio } | null = null;

/** `audio` opened — the one kept when `keep` is its key; `owned` when the
 *  caller is to dispose of it. */
async function openFor(audio: Blob, keep: string | undefined): Promise<OpenAudio & { owned: boolean }> {
  if (!keep) return { ...(await openAudioInput(audio)), owned: true };
  if (kept?.key !== keep) {
    kept?.open.input.dispose();
    kept = null;
    kept = { key: keep, open: await openAudioInput(audio) };
  }
  return { ...kept.open, owned: false };
}

/** The Opus packets decoded from `t0` on, `seconds` of them: their timestamps
 *  and lengths (seconds) — the first from `t0`, which may fall inside it (the
 *  stretch is cut there). Null when no packet holds `t0` or a length cannot be
 *  read: the stretch is then left as decoded. */
async function packetsOf(sink: EncodedPacketSink, t0: number, seconds: number): Promise<Array<{ t: number; d: number }> | null> {
  let p = await sink.getPacket(t0);
  const out: Array<{ t: number; d: number }> = [];
  for (let sum = 0; p && sum < seconds; p = await sink.getNextPacket(p)) {
    const n = opusPacketSamples(p.data);
    if (!n) return null;
    let t = p.timestamp, d = n / 48000;
    if (out.length === 0) {
      if (t0 < t - 0.001 || t0 > t + d + 0.001) return null;
      d = Math.max(0, t + d - t0);
      t = t0;
    }
    out.push({ t, d });
    sum += d;
  }
  return out.length ? out : null;
}

/** Mono samples of [from, to) of a recording at its own rate — only that
 *  stretch is decoded, however long the recording. Halved (pairs averaged)
 *  until the rate is one the engine takes: a 96 kHz import. Null when the
 *  recording cannot be decoded here. `keep`: see `kept`. `lostSound`:
 *  silence where a live recording lost sound, see below. */
async function decodeSpan(audio: Blob, from: number, to: number, onRatio: (r: number) => void, keep?: string, lostSound = false): Promise<{ pcm: Float32Array; rate: number } | null> {
  const { mb, input, owned } = await openFor(audio, keep);
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    const codec = await track.getCodec();
    const parts: Float32Array[] = [];
    let rate = 0, total = 0, first: number | null = null;
    if (await decodableHere(track)) {
      const sink = new mb.AudioSampleSink(track);
      let plane = new Float32Array(0);
      for await (const sample of sink.samples(from, to)) {
        try {
          rate = sample.sampleRate;
          const frames = sample.numberOfFrames;
          const channels = sample.numberOfChannels;
          const mono = new Float32Array(frames);
          for (let c = 0; c < channels; c++) {
            const need = sample.allocationSize({ format: 'f32-planar', planeIndex: c }) / 4;
            if (plane.length < need) plane = new Float32Array(need);
            sample.copyTo(plane, { format: 'f32-planar', planeIndex: c });
            for (let i = 0; i < frames; i++) mono[i]! += plane[i]! / channels;
          }
          parts.push(mono);
          first ??= sample.timestamp;
          total += frames;
          onRatio((sample.timestamp - from) / (to - from));
        } finally {
          sample.close();
        }
      }
    } else {
      const decoded = await byPage(mb, track, from, to, (c) => {
        rate = c.rate;
        parts.push(c.pcm);
        first ??= c.timestamp;
        total += c.pcm.length;
        onRatio((c.timestamp - from) / (to - from));
      });
      if (!decoded) return null;
    }
    if (!rate || total === 0) return null;
    let pcm = new Float32Array(total);
    let at = 0;
    for (const p of parts) { pcm.set(p, at); at += p.length; }
    // A live recording's holes, from its packets: silence where sound was lost
    // (timedJoin.ts) — the decoder gave the stretch end to end. Only when
    // asked: a live recording being made, its detections on the wall clock
    // (holes included). An import, a re-analysis, a stored file are read
    // end to end by the analysis — a repaired one has no hole left.
    if (lostSound && codec === 'opus' && first !== null) {
      const packets = await packetsOf(new mb.EncodedPacketSink(track), first, total / rate);
      if (packets) pcm = withLostSound(pcm, rate, packets);
    }
    while (rate > RATE_MAX) {
      const half = new Float32Array(pcm.length >> 1);
      for (let i = 0; i < half.length; i++) half[i] = (pcm[2 * i]! + pcm[2 * i + 1]!) / 2;
      pcm = half;
      rate /= 2;
    }
    return { pcm, rate };
  } finally {
    if (owned) input.dispose();
  }
}

/** How long a recording is, in seconds; null when it cannot be read here. */
async function durationOf(audio: Blob): Promise<number | null> {
  try {
    const { input } = await openAudioInput(audio);
    try {
      return await input.computeDuration();
    } finally {
      input.dispose();
    }
  } catch {
    return null;
  }
}

/** The notes of a whole recording (syncNotes.ts), decoded as it streams by —
 *  never all of its samples at once: an hour of them is 700 MB, its notes a
 *  megabyte or two, the decoder's window a few. Halved as decodeSpan does
 *  (pairs averaged). `seconds`: the samples read. Null when the recording
 *  cannot be decoded here. */
async function scanNotes(audio: Blob, analyser: AnalyserFactory | undefined, onRatio: (r: number) => void): Promise<{ notes: SyncNote[]; seconds: number } | null> {
  const { mb, input } = await openAudioInput(audio);
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    const duration = await input.computeDuration();
    let scanner: ReturnType<typeof notesScanner> | null = null;
    let rate = 0, factor = 0, acc = 0, accN = 0, total = 0;
    let out = new Float32Array(0);
    /** `frames` mono samples at `sampleRate` from `timestamp`, halved, to the scanner. */
    const feed = (mono: Float32Array, frames: number, sampleRate: number, timestamp: number) => {
      if (!scanner) {
        rate = sampleRate;
        factor = 1;
        while (rate > RATE_MAX) { rate /= 2; factor *= 2; }
        scanner = notesScanner(rate, analyser);
      }
      if (out.length < frames) out = new Float32Array(frames);
      // (the decoder copies what it is given: the buffers are used again)
      let n = 0;
      for (let i = 0; i < frames; i++) {
        acc += mono[i]!;
        if (++accN < factor) continue;
        out[n++] = acc / factor;
        acc = 0;
        accN = 0;
      }
      scanner.push(out.subarray(0, n));
      total += n;
      if (duration > 0) onRatio(timestamp / duration);
    };
    if (await decodableHere(track)) {
      const sink = new mb.AudioSampleSink(track);
      let plane = new Float32Array(0), mono = new Float32Array(0);
      for await (const sample of sink.samples()) {
        try {
          const frames = sample.numberOfFrames;
          const channels = sample.numberOfChannels;
          if (mono.length < frames) mono = new Float32Array(frames);
          mono.fill(0, 0, frames);
          for (let c = 0; c < channels; c++) {
            const need = sample.allocationSize({ format: 'f32-planar', planeIndex: c }) / 4;
            if (plane.length < need) plane = new Float32Array(need);
            sample.copyTo(plane, { format: 'f32-planar', planeIndex: c });
            for (let i = 0; i < frames; i++) mono[i]! += plane[i]! / channels;
          }
          feed(mono, frames, sample.sampleRate, sample.timestamp);
        } finally {
          sample.close();
        }
      }
    } else if (!(await byPage(mb, track, 0, Infinity, c => feed(c.pcm, c.pcm.length, c.rate, c.timestamp)))) {
      return null;
    }
    // (made by `feed`, which the compiler does not follow into)
    const made = scanner as ReturnType<typeof notesScanner> | null;
    if (!made || total === 0) return null;
    return { notes: made.finish(), seconds: total / rate };
  } finally {
    input.dispose();
  }
}

// ── A recording written out (2026-11-23; the Transcription module, 2026-11-27) ──
// The passage at once: transcribeAudio.ts, where each step is and what measured it. No
// longest passage (2026-11-27, the user: "people do what they want"): it is decoded whole, so
// an hour of it is gigabytes on the way, and a phone may well run out — the worker then dies,
// and the caller reads that as a failure; nothing was written anywhere yet.

/** The ABC of `pcm` at `rate` (`realign`: the ABC given, its bars aligned on it), or null when
 *  no tune was heard; 'unreadable' when the ABC given cannot have its bars laid out. */
async function writeOut(pcm: Float32Array, rate: number, onRatio: (r: number) => void, settings?: TranscribeSettings, realign?: Realign): Promise<{ abc: string; downbeat?: number } | 'unreadable' | null> {
  const analyser = await syncAnalyser();
  return realign ? alignBars(pcm, rate, realign.draft, realign.symbol, onRatio, analyser) : writeTune(pcm, rate, onRatio, settings, analyser);
}

/** At most this often — a message per frame would cost more than the work. */
const PROGRESS_EVERY_MS = 80;

/** The better of the drawn score's alignment and the index contour's (the
 *  header), over `features` — or null when neither aligns. `bpm`: the
 *  tempo measured over the stretch, the tempo search's one candidate. */
function alignBest(
  features: Float32Array, fps: number, score: number[], contour: Parameters<typeof contourToMidi>[0] | null,
  progress: (stage: FollowStage, ratio: number) => void, bpm?: number,
): FollowResult | null {
  const scores = [...(score.length >= 2 ? [score] : []), ...(contour ? [contourToMidi(contour)] : [])];
  // The alignments one after the other, their progress one forward run
  // over the tempo and align stages together — a bar that went back to
  // the tempo search for the second score would read as starting over.
  // (The client gives tempo 0.55–0.8 and align 0.8–1: `x` of the two
  // together is tempo x·9/5 below 5/9, align (x − 5/9)·9/4 above.)
  const together = (x: number) => (x < 5 / 9 ? progress('tempo', x * 9 / 5) : progress('align', (x - 5 / 9) * 9 / 4));
  let result: FollowResult | null = null;
  for (let k = 0; k < scores.length; k++) {
    const r = followScore(features, scores[k]!, { fps, ...(bpm ? { bpms: [bpm] } : {}) },
      p => together((k + (p.stage === 'tempo' ? p.ratio / 2 : 0.5 + p.ratio / 2)) / scores.length));
    if (r && (!result || r.perFrame > result.perFrame)) result = r;
  }
  return result;
}

ctx.onmessage = (e) => {
  const data = e.data;
  // the page's answer to a decode asked of it, in the middle of a request
  if (data.type === 'page-decoded') {
    const asked = pageDecodes.get(data.id);
    pageDecodes.delete(data.id);
    if ('error' in data) asked?.reject(new Error(data.error));
    else asked?.resolve({ pcm: data.pcm, rate: data.rate });
    return;
  }
  const msg = data;
  void (async () => {
    try {
      let last = 0;
      const progress = (stage: FollowStage, ratio: number) => {
        const now = performance.now();
        if (now - last < PROGRESS_EVERY_MS && ratio < 1) return;
        last = now;
        ctx.postMessage({ type: 'progress', stage, ratio });
      };
      if (msg.type === 'decode') {
        progress('decode', 0);
        const d = await decodeSpan(msg.audio, msg.from, msg.to, r => progress('decode', r));
        if (!d) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
        ctx.postMessage({ type: 'decoded', pcm: d.pcm, rate: d.rate, from: msg.from, to: msg.to }, [d.pcm.buffer]);
        return;
      }
      if (msg.type === 'tempo') {
        progress('decode', 0);
        const d = await decodeSpan(msg.audio, msg.from, msg.to, r => progress('decode', r));
        if (!d) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
        // The stretch's notes decoded as a file, the novelty of their roll
        // sent as they settle (syncNotes.ts TempoNovelty): two seconds of
        // samples at a time, the page working the new windows out at each.
        const scanner = notesScanner(d.rate, await syncAnalyser());
        const tempo = new TempoNovelty(Math.floor((d.pcm.length / d.rate) * SYNC_FPS));
        const send = (values: Float32Array | null) => { if (values) ctx.postMessage({ type: 'novelty', fps: SYNC_FPS, values }, [values.buffer]); };
        const every = Math.max(1, Math.round(2 * d.rate));
        for (let i = 0; i < d.pcm.length; i += every) {
          scanner.push(d.pcm.subarray(i, Math.min(d.pcm.length, i + every)));
          send(tempo.feed(scanner.settled()));
          progress('tempo', i / d.pcm.length);
        }
        send(tempo.feed(scanner.finish(), true));
        ctx.postMessage({ type: 'tempo-done' });
        return;
      }
      if (msg.type === 'transcribe') {
        // "Align the bars" aligns (followScore.ts): the module first, as for a follow
        if (msg.realign && !(await initTranscriptor())) { ctx.postMessage({ type: 'failed', reason: 'no_alignment' }); return; }
        const duration = await durationOf(msg.audio);
        if (duration === null) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
        const from = Math.max(0, Math.min(msg.from ?? 0, duration));
        const to = Math.max(from, Math.min(msg.to ?? duration, duration));
        if (to - from <= 0) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
        progress('decode', 0);
        const d = await decodeSpan(msg.audio, from, to, r => progress('decode', r));
        if (!d) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
        progress('listen', 0);
        // at the rate the transcription was measured at (transcriptor/src/decoder.ts's RATE)
        // the bar's instant from the passage's start, as the transcriber counts
        const settings: TranscribeSettings | undefined = msg.settings?.downbeat === undefined ? msg.settings
          : { ...msg.settings, downbeat: msg.settings.downbeat - from };
        const written = await writeOut(resample(d.pcm, d.rate, RATE), RATE, r => progress('listen', r), settings, msg.realign);
        if (written === 'unreadable') { ctx.postMessage({ type: 'failed', reason: 'unreadable' }); return; }
        if (!written) { ctx.postMessage({ type: 'failed', reason: 'no_contour' }); return; }
        ctx.postMessage({ type: 'transcribed', abc: written.abc, ...(written.downbeat !== undefined ? { downbeat: from + written.downbeat } : {}) });
        return;
      }
      // The alignment runs in the WebAssembly module (followScore.ts, since
      // 2026-12-11): where it does not load, nothing is aligned — as nothing
      // is recognised (transcriptor/README.md).
      if (!(await initTranscriptor())) { ctx.postMessage({ type: 'failed', reason: 'no_alignment' }); return; }
      let from = msg.from;
      let to = msg.to;
      /** The whole recording's notes when it was searched for the tune: the
       *  stretch found is aligned on them (as the locate bench did), not
       *  decoded again. Another score may find another stretch. */
      let scanned: SyncNote[] | null = null;
      const analyser = msg.features ? Promise.resolve(undefined) : syncAnalyser();
      if (to === null) {
        const duration = await durationOf(msg.audio);
        if (duration === null) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
        to = duration;
        if (duration > LONG_S) {
          if (msg.score.length < 2) { ctx.postMessage({ type: 'failed', reason: 'no_contour' }); return; }
          progress('scan', 0);
          const scan = await scanNotes(msg.audio, await analyser, r => progress('scan', r));
          if (!scan) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }
          const zone = locate(scan.notes, scan.seconds, msg.score, r => progress('locate', r));
          if (!zone) { ctx.postMessage({ type: 'failed', reason: 'no_alignment' }); return; }
          from = zone.from;
          to = Math.min(zone.to, duration);
          scanned = scan.notes;
        }
      }
      const span = { from, to };
      if (msg.features) {
        // Heard already: the tempo and the alignment alone.
        if (msg.score.length < 2 && !msg.settingId) { ctx.postMessage({ type: 'failed', reason: 'no_contour' }); return; }
        const contour = msg.settingId ? await getSettingContour(msg.settingId).catch(() => null) : null;
        if (msg.score.length < 2 && !contour) { ctx.postMessage({ type: 'failed', reason: 'no_contour' }); return; }
        progress('listen', 1);
        const result = alignBest(msg.features.values, msg.features.fps, msg.score, contour, progress, msg.bpm);
        if (!result) { ctx.postMessage({ type: 'failed', reason: 'no_alignment' }); return; }
        ctx.postMessage({ type: 'followed', result, heard: msg.features }, [msg.features.values.buffer]);
        return;
      }
      progress('decode', 0);
      // The samples go back to the page the moment they are decoded — the
      // player plays them while the alignment runs, and the cursor then
      // follows the very samples it was aligned on, to the sample. A copy:
      // this side still needs them. A stretch found by the search is aligned
      // on the notes already decoded: its samples are for the player only.
      const wanted = msg.samples !== false;
      const decoding = scanned && !wanted ? Promise.resolve(null)
        : decodeSpan(msg.audio, span.from, span.to, r => progress('decode', r), msg.keep, msg.lostSound === true).then((d) => {
          if (d && wanted) {
            const copy = d.pcm.slice();
            ctx.postMessage({ type: 'decoded', pcm: copy, rate: d.rate, from: span.from, to: span.to }, [copy.buffer]);
          }
          return d;
        });
      if (msg.score.length < 2 && !msg.settingId) { ctx.postMessage({ type: 'failed', reason: 'no_contour' }); return; }
      const [decoded, a, contour] = await Promise.all([
        decoding, analyser,
        msg.settingId ? getSettingContour(msg.settingId).catch(() => null) : Promise.resolve(null),
      ]);
      if (msg.score.length < 2 && !contour) { ctx.postMessage({ type: 'failed', reason: 'no_contour' }); return; }
      if (!decoded && (wanted || !scanned)) { ctx.postMessage({ type: 'failed', reason: 'no_audio' }); return; }

      progress('listen', 0);
      const features = scanned
        ? rollOf(scanned, span.from, span.to - span.from)
        : rollOf(notesOfPcm(decoded!.pcm, decoded!.rate, a, r => progress('listen', r)), 0, decoded!.pcm.length / decoded!.rate);
      progress('listen', 1);
      const result = alignBest(features, SYNC_FPS, msg.score, contour, progress, msg.bpm);
      if (!result) { ctx.postMessage({ type: 'failed', reason: 'no_alignment' }); return; }
      if (scanned) ctx.postMessage({ type: 'followed', result });
      else ctx.postMessage({ type: 'followed', result, heard: { values: features, fps: SYNC_FPS } }, [features.buffer]);
    } catch (err) {
      ctx.postMessage({ type: 'error', message: String(err) });
    }
  })();
};
