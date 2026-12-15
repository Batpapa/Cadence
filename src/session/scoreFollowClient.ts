import type { FollowResult } from './scoreFollow';
import { NoveltyStore } from './liveTempo';
import type { ScoreFollowRequest, ScoreFollowResponse, FollowFailure, FollowStage, HeardSpan, PageDecodeReply } from './recognition/scoreFollowWorker';

import type { TranscribeSettings, Realign } from './recognition/transcribeAudio';

export type { FollowFailure } from './recognition/scoreFollowWorker';

// ── Following a score in its recording ───────────────────────────────────────
// Main-thread half of score following (scoreFollow.ts): hands the recording
// and where the tune is — a detection's range, or anywhere in it for a card's
// recording — to the worker, which does everything else, and gives back the
// alignment in the recording's time (a session's, for a detection). The main
// thread stays free for what the user is doing meanwhile — listening, with
// the score on screen.

/** Seconds read on each side of the detection: its bounds are a window's
 *  guess, and the aligner has a "not this tune" state for what is outside. */
const MARGIN_S = 3;

/** Session time of the decoded stretch's start — the alignment's and the
 *  player's time 0 — for a detection starting at `start`. */
export function followFrom(start: number): number {
  return Math.max(0, start - MARGIN_S);
}

/** Session time where the decoded stretch ends, for a detection ending at
 *  `end`. */
export function followTo(end: number): number {
  return end + MARGIN_S;
}

/** The audio a follow reads: the whole recording (`start` 0), or — when it is
 *  only on Drive — the stretch the follow needs, fetched on its own, `start`
 *  being the session time of its own time 0. `id`: which recording, where
 *  several can be followed (a card's attachments) — two of one size are not
 *  the same one. */
export interface FollowAudio { blob: Blob; start: number; id?: string }

/** Where the tune is: a detection's range, in session time — or null, anywhere
 *  in the recording (a card's). */
type FollowRange = { start: number; end: number } | null;

export interface SessionFollow extends FollowResult {
  /** Session time of the alignment's time 0. */
  from: number;
  /** Seconds of recording the alignment was made over. */
  seconds: number;
}

/** Where the work is, for the waiting screen. `ratio` is the whole job's,
 *  from 0 to 1, weighted by what each step costs. Before it, 'download': the
 *  recording coming down (a card's, from Drive or a link — 2026-11-01), its
 *  own ratio, 0 with only `received` bytes when the size is not told. */
export interface FollowStatus { stage: FollowStage | 'download'; ratio: number; received?: number }

// Share of the whole each step takes, in order — measured 2026-10-28. A long
// recording is first scanned and searched for the tune (scoreFollowWorker),
// which then dwarfs the rest.
const WEIGHTS: Record<FollowStage, [number, number]> = {
  scan: [0, 0],
  locate: [0, 0],
  decode: [0, 0.35],
  listen: [0.35, 0.55],
  tempo: [0.55, 0.8],
  align: [0.8, 1],
};
const WEIGHTS_LONG: Record<FollowStage, [number, number]> = {
  scan: [0, 0.35],
  locate: [0.35, 0.8],
  decode: [0.8, 0.85],
  listen: [0.85, 0.88],
  tempo: [0.88, 0.95],
  align: [0.95, 1],
};
const overall = (weights: Record<FollowStage, [number, number]>, stage: FollowStage, r: number) =>
  weights[stage][0] + (weights[stage][1] - weights[stage][0]) * Math.min(1, Math.max(0, r));

/** The whole job's ratio from each progress message of one run: the long
 *  recording's weights from its first scan or locate on. */
function overallRatio(): (stage: FollowStage, r: number) => number {
  let weights = WEIGHTS;
  return (stage, r) => {
    if (stage === 'scan' || stage === 'locate') weights = WEIGHTS_LONG;
    return overall(weights, stage, r);
  };
}

/** The stretch the alignment was made on, as the player gets it: mono, at
 *  the recording's own rate, starting at the alignment's time 0. `from`:
 *  where they start in the recording, in seconds — the session's time for a
 *  detection's passage. */
export interface FollowSamples { pcm: Float32Array; rate: number; from: number }

/** A stretch's file decoded here for the worker, which cannot decode it
 *  itself (no AudioDecoder: Safari before 26, Firefox for Android —
 *  pageDecodedChunks.ts): Web Audio's decodeAudioData, which a worker has not.
 *  At `rate`, the recording's own, when this browser's OfflineAudioContext
 *  takes it — else at 48 kHz, resampled by the browser. Mono, the channels
 *  averaged as the worker averages them. */
export async function decodeOnPage(file: Blob, rate: number): Promise<{ pcm: Float32Array; rate: number }> {
  const bytes = await file.arrayBuffer();
  let context: OfflineAudioContext;
  try {
    context = new OfflineAudioContext(1, 1, rate);
  } catch {
    context = new OfflineAudioContext(1, 1, 48000);
  }
  const buffer = await context.decodeAudioData(bytes);
  const channels = buffer.numberOfChannels;
  const pcm = new Float32Array(buffer.length);
  for (let c = 0; c < channels; c++) {
    const plane = buffer.getChannelData(c);
    for (let i = 0; i < pcm.length; i++) pcm[i]! += plane[i]! / channels;
  }
  return { pcm, rate: buffer.sampleRate };
}

/** The worker asks the page to decode a stretch's file (decodeOnPage): its
 *  answer, or why there is none. */
function answerPageDecode(worker: Worker, ask: { id: number; file: Blob; rate: number }): void {
  decodeOnPage(ask.file, ask.rate).then(
    (d) => {
      const reply: PageDecodeReply = { type: 'page-decoded', id: ask.id, pcm: d.pcm, rate: d.rate };
      worker.postMessage(reply, [d.pcm.buffer]);
    },
    (e: unknown) => {
      const reply: PageDecodeReply = { type: 'page-decoded', id: ask.id, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
      worker.postMessage(reply);
    },
  );
}

/** How a run's messages end it: the worker is let go either way. */
interface WorkerEnd<T> { resolve(value: T): void; reject(error: Error): void }

/** One run of scoreFollowWorker on `request`: every message goes to `handle`,
 *  which ends the run through `end` — or returns, and the worker keeps going.
 *  A worker error ends it as a rejection. `signal` stops the worker, and the
 *  promise then never settles (followAudio's doc). The one place a run is
 *  started, listened to and let go, for the four kinds of work below. */
const newFollowWorker = (): Worker =>
  new Worker(new URL('./recognition/scoreFollowWorker.ts', import.meta.url), { type: 'module' });

/** One worker kept for a run of alignments on one recording — the bounds of
 *  an analysis, tune after tune (BoundAligner, 2026-12-11) — instead of one
 *  each: the worker, its WebAssembly module and the recording opened once
 *  (the worker's `kept`: an MP3's frames read from its start for every tune
 *  had each tune's stretch decoded in 0.9 to 2.1 s over an hour's import, the
 *  worker's start 0.17 s more). One request at a time. A request stopped or
 *  failed takes the worker with it — it may be mid-way through work nothing
 *  can interrupt — and the next one starts another. */
export class FollowWorker {
  private worker: Worker | null = null;

  /** The worker for the next request: the kept one, or a new one. */
  take(): Worker {
    return this.worker ??= newFollowWorker();
  }

  /** No more of this worker: stopped, or done with. */
  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}

function runFollowWorker<T>(
  request: ScoreFollowRequest, signal: AbortSignal | undefined,
  handle: (msg: ScoreFollowResponse, end: WorkerEnd<T>) => void,
  kept?: FollowWorker,
): Promise<T> {
  return new Promise((resolve, reject) => {
    // Stopped before it began — a bound alignment let go while its score was
    // being drawn (the aligner disposed): nothing to start, and the abort
    // below would never come to stop it.
    if (signal?.aborted) return;
    const worker = kept ? kept.take() : newFollowWorker();
    const stop = () => { if (kept) kept.dispose(); else worker.terminate(); };
    // A kept worker goes only with a request gone wrong; its handlers are
    // the next request's to set.
    const release = (ok: boolean) => {
      signal?.removeEventListener('abort', stop);
      if (!kept) worker.terminate();
      else if (!ok) kept.dispose();
      else { worker.onmessage = null; worker.onerror = null; }
    };
    signal?.addEventListener('abort', stop, { once: true });
    const end: WorkerEnd<T> = {
      resolve: (value) => { release(true); resolve(value); },
      reject: (error) => { release(false); reject(error); },
    };
    worker.onmessage = (e: MessageEvent<ScoreFollowResponse>) => {
      // a stretch the worker cannot decode itself, in the middle of its work
      if (e.data.type === 'page-decode') { answerPageDecode(worker, e.data); return; }
      handle(e.data, end);
    };
    worker.onerror = (e) => { e.preventDefault(); end.reject(new Error(e.message)); };
    worker.postMessage(request);
  });
}

/** What none of the four expects: the worker's own error, or a message of
 *  another kind of work. */
function unexpected(msg: ScoreFollowResponse): Error {
  return new Error(msg.type === 'error' ? msg.message : `unexpected ${msg.type}`);
}

/** Alignments already made in this page, so a tune reopened is followed at
 *  once. Keyed by what decides the result: the recording (by size — one
 *  session's audio does not change — and its id when it has one), the score
 *  and where the tune is. With the stretch they were made on, in the
 *  recording's own time, to decode it again: the samples are kept for the
 *  last one only — a few tens of MB each. */
const done = new Map<string, { follow: SessionFollow; from: number; to: number }>();
let lastSamples: { key: string; samples: FollowSamples } | null = null;

/** What the last stretch aligned gave the engine, for another score on the
 *  same stretch — an edit aligned anew under the audio sync (N3b,
 *  2026-11-23): decoding and listening are two thirds of the work, measured
 *  that day (1.7 s and 2 s of 5.4 for a 2 min 30 pass), and depend on the
 *  audio alone. The last one only: a few MB. `stretch`: the recording and
 *  where the tune is in it — the score left out. */
let lastHeard: { stretch: string; from: number; to: number; seconds: number; heard: HeardSpan } | null = null;

/** Where `score` — one MIDI pitch per quaver of a pass (syncedScore.tsx's
 *  scoreContour) — is played in `range` of `audio`, or anywhere in it; or
 *  `settingId`'s index contour, when that fits the recording better (the
 *  worker's header). `onSamples` gets the stretch as soon as it is decoded,
 *  before the alignment is done — for playing it meanwhile; without it, a
 *  known alignment is answered as it is (a card's recordings compared).
 *  `signal` stops the worker — the score closed before it was done: on a
 *  phone, seconds of work nobody will see. The promise then never settles. */
export function followAudio(
  audio: FollowAudio, score: number[], settingId: string | undefined, range: FollowRange,
  onStatus: (s: FollowStatus) => void = () => {},
  signal?: AbortSignal,
  onSamples?: (s: FollowSamples) => void,
): Promise<SessionFollow | FollowFailure> {
  const where = range ? `${range.start.toFixed(3)}|${range.end.toFixed(3)}` : 'all';
  const key = `${audio.id ?? ''}|${audio.blob.size}@${audio.start}|${score.join('.')}|${settingId ?? ''}|${where}`;
  const stretch = `${audio.id ?? ''}|${audio.blob.size}@${audio.start}|${where}`;
  const known = done.get(key);
  if (known && (!onSamples || lastSamples?.key === key)) {
    if (onSamples) onSamples(lastSamples!.samples);
    return Promise.resolve(known.follow);
  }
  // Heard already, and no samples wanted: the alignment alone.
  const heard = !known && !onSamples && lastHeard?.stretch === stretch ? lastHeard : null;
  // Known, but not its samples: decoded again — the quick part of the work.
  const request: ScoreFollowRequest = known
    ? { type: 'decode', audio: audio.blob, from: known.from, to: known.to }
    : heard
      ? { type: 'follow', audio: audio.blob, score, settingId, from: heard.from, to: heard.to, features: heard.heard }
    // In the audio's own time: a passage fetched from Drive starts at `from`.
    // The alignment's time 0 stays `from` either way.
    : range
      ? { type: 'follow', audio: audio.blob, score, settingId, from: Math.max(0, followFrom(range.start) - audio.start), to: followTo(range.end) - audio.start }
      : { type: 'follow', audio: audio.blob, score, settingId, from: 0, to: null };
  const ratio = overallRatio();
  let span: { from: number; to: number; seconds: number } | null = heard
    ? { from: heard.from, to: heard.to, seconds: heard.seconds }
    : null;
  return runFollowWorker<SessionFollow | FollowFailure>(request, signal, (msg, end) => {
    if (msg.type === 'progress') {
      onStatus({ stage: msg.stage, ratio: ratio(msg.stage, msg.ratio) });
      return;
    }
    if (msg.type === 'decoded') {
      const samples = { pcm: msg.pcm, rate: msg.rate, from: audio.start + msg.from };
      span = { from: msg.from, to: msg.to, seconds: msg.pcm.length / msg.rate };
      lastSamples = { key, samples };
      onSamples?.(samples);
      if (known) end.resolve(known.follow);
      return;
    }
    if (msg.type === 'followed') {
      // The 'decoded' message always comes first: the worker sends it
      // before it starts on the alignment.
      const at = span ?? { from: request.from, to: request.from, seconds: 0 };
      const follow = { ...msg.result, from: audio.start + at.from, seconds: at.seconds };
      done.set(key, { follow, from: at.from, to: at.to });
      if (msg.heard && span) lastHeard = { stretch, ...span, heard: msg.heard };
      end.resolve(follow);
    } else if (msg.type === 'failed') end.resolve(msg.reason);
    else end.reject(unexpected(msg));
  });
}

/** The alignment alone of `score` — or of `settingId`'s index contour only,
 *  `score` empty — over [from, to) of `audio`, in its seconds: no samples
 *  sent back, nothing kept here. For a detection's bounds (boundSuggest.ts),
 *  which nobody listens to through this. `signal` as followAudio's.
 *  `onRatio`: the whole job's, 0 to 1, as followAudio's status gives it — the
 *  end of an analysis showing each tune's (finishingModal). */
export function followSpan(
  audio: Blob, score: number[], settingId: string | undefined, from: number, to: number,
  signal?: AbortSignal, onRatio?: (r: number) => void,
  /** A worker kept for a run of tunes on `audio`, and the recording's key
   *  there — another key when the recording is another (FollowWorker). */
  kept?: { worker: FollowWorker; key: string },
  /** The stretch's measured tempo, crotchets a minute: the tempo search's
   *  one candidate (the worker's request). */
  bpm?: number,
  /** Silence where a live recording lost sound (the worker's request). */
  lostSound = false,
): Promise<SessionFollow | FollowFailure> {
  const request: ScoreFollowRequest = {
    type: 'follow', audio, score, settingId, from, to, samples: false,
    ...(kept ? { keep: kept.key } : {}), ...(bpm ? { bpm } : {}), ...(lostSound ? { lostSound: true as const } : {}),
  };
  const ratio = overallRatio();
  return runFollowWorker<SessionFollow | FollowFailure>(request, signal, (msg, end) => {
    if (msg.type === 'progress') { onRatio?.(ratio(msg.stage, msg.ratio)); return; }
    if (msg.type === 'decoded') return;
    if (msg.type === 'followed') end.resolve({ ...msg.result, from, seconds: to - from });
    else if (msg.type === 'failed') end.resolve(msg.reason);
    else end.reject(unexpected(msg));
  }, kept?.worker);
}

/** The tempo's novelty of [from, to) of `audio` (liveTempo.ts), worked out in
 *  the worker — a detection's curve on a saved analysis, whose novelty was not
 *  kept (2026-11-01) — handed over as it comes, so the curve grows
 *  (2026-11-02). `onRatio` 0 to 1 along the decoding then the features.
 *  `signal` as followAudio's. */
export function tempoOfSpan(
  audio: Blob, from: number, to: number,
  /** The curve so far, at each new stretch: frame 0 is `from`. */
  onNovelty: (store: NoveltyStore) => void,
  onRatio?: (r: number) => void, signal?: AbortSignal,
): Promise<NoveltyStore | FollowFailure> {
  const request: ScoreFollowRequest = { type: 'tempo', audio, from, to };
  let store: NoveltyStore | null = null;
  return runFollowWorker<NoveltyStore | FollowFailure>(request, signal, (msg, end) => {
    if (msg.type === 'progress') { onRatio?.(msg.stage === 'decode' ? msg.ratio / 2 : 0.5 + msg.ratio / 2); return; }
    if (msg.type === 'decoded') return;
    if (msg.type === 'novelty') {
      store ??= new NoveltyStore(msg.fps);
      store.write(store.length, msg.values);
      onNovelty(store);
      return;
    }
    if (msg.type === 'tempo-done') end.resolve(store ?? 'no_audio');
    else if (msg.type === 'failed') end.resolve(msg.reason);
    else end.reject(unexpected(msg));
  });
}

/** [from, to) of `audio` decoded in the worker, mono at its own rate — for a
 *  player: a transcription's passage being chosen (transcription/ui/setup.tsx).
 *  Null when it cannot be decoded here. `signal` as followAudio's. */
export function decodeAudioSpan(audio: Blob, from: number, to: number, signal?: AbortSignal): Promise<FollowSamples | null> {
  const request: ScoreFollowRequest = { type: 'decode', audio, from, to };
  return runFollowWorker<FollowSamples | null>(request, signal, (msg, end) => {
    if (msg.type === 'progress') return;
    if (msg.type === 'decoded') end.resolve({ pcm: msg.pcm, rate: msg.rate, from: msg.from });
    else if (msg.type === 'failed') end.resolve(null);
    else end.reject(unexpected(msg));
  });
}

/** What a transcription gave: the ABC (M:, L:, Q:, K: and the tune; with
 *  `realign`, the whole ABC given, its bars aligned) — and the instant a bar
 *  was laid out through, in seconds of the recording, when the bars were
 *  aligned (`realign`, timed on the recording, or a `settings.downbeat` in the
 *  passage). */
export type Transcription = { abc: string; downbeat?: number };

/** What to write out of a recording: [from, to) in seconds (the whole of it
 *  when absent), and what the user said of it (transcribeAudio.ts). */
export interface TranscribeRequest { from?: number; to?: number; settings?: TranscribeSettings; realign?: Realign }

/** `audio` written out as ABC, in the worker (scoreFollowWorker.ts
 *  transcribe). `onRatio` 0 to 1: the decoding, then the listening. `signal`
 *  as followAudio's. */
export function transcribeAudio(audio: Blob, onRatio?: (r: number) => void, signal?: AbortSignal, what: TranscribeRequest = {}): Promise<Transcription | FollowFailure> {
  const request: ScoreFollowRequest = { type: 'transcribe', audio, ...what };
  return runFollowWorker<Transcription | FollowFailure>(request, signal, (msg, end) => {
    if (msg.type === 'progress') { onRatio?.(msg.stage === 'decode' ? msg.ratio / 2 : 0.5 + msg.ratio / 2); return; }
    if (msg.type === 'transcribed') end.resolve({ abc: msg.abc, ...(msg.downbeat !== undefined ? { downbeat: msg.downbeat } : {}) });
    else if (msg.type === 'failed') end.resolve(msg.reason);
    else end.reject(unexpected(msg));
  });
}
