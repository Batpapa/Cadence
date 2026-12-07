import { FolkFriendWASM } from '../../../vendor/folkfriend/folkfriend.js';
import { initFolkFriend } from './folkfriendInit';
import { loadExternalIndex, prefixedIndex, KV_CARD_CONTOURS, type ContourMaker, type IndexProgress } from './indexStore';
import type { ExternalIndexDescriptor } from './externalIndex';
import { abcVersionHash, buildCardIndex, type CardIndexTune } from './cardIndex';
import { abcContour, builderAbc } from './abcContour';
import { kvGet, kvSet } from '../db';
import { IncrementalViterbiSegmenter } from './viterbiSegmenter';
import { PlayedPitch } from './playedPitch';
import { initTranscriptor } from './transcriptorInit';
import { configureForQuery, TuneQuery } from './folkfriendQuery';
import { TranscriptorEngine } from './transcriptorEngine';
import type { WindowEngine } from './windowEngine';
import type { WindowResult, DetectionEvent } from '../model';
import { TempoTracker, type TempoReading } from '../liveTempo';
import { FEATURE_PITCHES } from '../scoreFollow';
import { ANALYSIS_HOP_S, ANALYSIS_WINDOW_S, FF_PCM_WINDOW, DEBUG_LIVE_AUDIO } from '../sessionConfig';
import { FETCH_FAILURE, HttpError, NetworkFailure, RequestTimeoutError } from '../../services/networkErrors';

// ── Recognition worker ────────────────────────────────────────────────────────
// Owns the WASM instance and the tune index, the PCM ring buffer and the
// incremental Viterbi detector (viterbiSegmenter.ts). PCM chunks arrive (from
// the audio worklet's MessagePort or the main thread); every ANALYSIS_HOP_S of
// new signal, the last ANALYSIS_WINDOW_S are heard by the engine (windowEngine.ts):
// transcriptor/'s note decoder since 2026-11-26 (transcriptorEngine.ts), which
// queries FolkFriend's index (folkfriendQuery.ts). FolkFriend's own decoder,
// which heard the windows until then, is compared with in the benches only.
//
// ── The index, and FolkFriend's decoder until 2026-11-26: pitch classes, whatever the key (2026-11-07) ──
// The recognition instance transcribes and compares PITCH CLASSES, octave
// forgotten (folkfriend-src feature/pitch_class.rs): each window's spectra lose
// their percussive part (harmonic/percussive separation) and their constant
// background (drone removal), octaves are summed into 12 classes before the
// melody is followed, and the index is folded the same way. Two instruments
// playing the tune in different registers (whistle + banjo, fiddle + low
// whistle) then add up instead of competing for the note, and octave errors
// cannot happen. Measured on the 17 annotated sessions of test-fixtures (415 +
// 283 tunes), live replay window by window, the detector's floor chosen on one
// half and scored on the other: 675/698 tunes found for 16 false positives,
// against 645/698 for 27 with the previous engine (48 notes + an octave
// fallback); names shown wrongly for more than 30 s in live: 62 -> 16.
//
// And whatever the key and the tuning (set_any_pitch): each window's tuning is
// estimated and read off, and the tune is looked for in all twelve keys — the
// written key's candidates exactly as before, plus the best 1000 transposed
// (setting, key) pairs. A session a quarter-tone sharp went from 8/96 tunes to
// 91/96; at written pitch the same list (675/698 for 14 false positives, against
// 674 for 15), a few more wrong names shown for a moment (39 against 30 in
// ~13 h). It replaced the manual "instruments' pitch" setting (whole semitones),
// which nobody could set right without knowing the session was off. It cost
// 112 ms a window against 65 (SIMD build) when first built; the query has been
// made about twice as fast since, results unchanged (vendor/folkfriend/README.md). Full record: the research journal (outside
// the repo) and experiments/session-bench. Score following and the tempo
// tracker run their own instances in the default mode.

export type FFWorkerRequest =
  /** `tempo`: follow the tempo of the audio too (liveTempo.ts) — every
   *  analysis, live or file; not the TheSession widget's finder. */
  /** The indexes to search (recognitionIndexes.ts): `cards` — a `cards`
   *  message follows, to be merged before the index loads; `indexes` — the
   *  downloaded ones (externalIndex.ts), loaded (downloaded the first time)
   *  only when on, TheSession's among them; `sourceOrder` — the indexes'
   *  sources in the order that wins ties. */
  | { type: 'init'; sampleRate: number; hopS?: number; tempo?: boolean; cards: boolean; indexes: ExternalIndexDescriptor[]; sourceOrder: string[] }
  /** The user's tune cards (cardIndex.ts), once the page has gathered them. */
  | { type: 'cards'; tunes: CardIndexTune[] }
  | { type: 'worklet-port'; port: MessagePort }
  | { type: 'pcm'; buffer: ArrayBuffer; ack?: boolean }
  | { type: 'live-resume' }
  | { type: 'stop' };

export type FFWorkerResponse =
  | { type: 'init-progress'; progress: IndexProgress }
  /** The index is waiting for the cards the page is still reading. */
  | { type: 'cards-wait' }
  | { type: 'ready'; version: string }
  | { type: 'window'; result: WindowResult; abc: string | null }
  | { type: 'annotations'; events: DetectionEvent[] }
  | { type: 'pcm-ack' }
  | { type: 'stopped'; events: DetectionEvent[]; tFinal: number }
  | { type: 'live-gap'; seconds: number }
  /** `novelty`: the curve's values since the last reading, from frame `at`
   *  of the recording on. */
  | { type: 'tempo'; reading: TempoReading; novelty: Float32Array; at: number }
  | { type: 'debug'; line: string }
  /** `network`: what kind of network failure it was, when it was one (the
   *  index download) — an Error does not cross to the page as itself, and
   *  « TypeError: Failed to fetch » reached the screen (2026-12-06). */
  | { type: 'error'; message: string; network?: WorkerNetworkFailure };

/** A network failure, as it can cross to the page. */
export type WorkerNetworkFailure =
  | { kind: 'timeout' }
  | { kind: 'unreachable' }
  | { kind: 'http'; status: number };

function networkKindOf(err: unknown): WorkerNetworkFailure | undefined {
  if (err instanceof RequestTimeoutError) return { kind: 'timeout' };
  if (err instanceof HttpError) return { kind: 'http', status: err.status };
  if (err instanceof NetworkFailure) return { kind: 'unreachable' };
  if (err instanceof TypeError && (FETCH_FAILURE.test(err.message) || navigator.onLine === false)) return { kind: 'unreachable' };
  return undefined;
}

const ctx = self as unknown as {
  postMessage(msg: FFWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<FFWorkerRequest>) => void) | null;
};

let ff: FolkFriendWASM | null = null;
let sampleRate = 48000;
let hopS = ANALYSIS_HOP_S;
let segmenter = new IncrementalViterbiSegmenter(hopS);
/** What hears the windows (windowEngine.ts), made once the index is loaded. */
let engine: WindowEngine | null = null;

// Ring buffer holding the last ANALYSIS_WINDOW_S seconds (plus slack).
let ring: Float32Array = new Float32Array(0);
let ringWrite = 0;        // next write position
let totalSamples = 0;     // global sample counter since start (time source of truth)
let lastAnalysisAt = 0;   // totalSamples value at last analysis

// #16: same class of bug as the file-import decode deficit (see
// streamingFileSource.ts) but via a different mechanism — on a long live
// session (phone, hours, real CPU contention), the browser can skip audio
// worklet render quanta entirely (a well-known glitch under load); those
// samples never arrive here at all, so totalSamples silently falls behind
// real elapsed time with nothing to signal it happened. Only ever relevant
// to the worklet (live) path — file import feeds PCM via the `pcm` message
// instead, with its own PTS-based catch-up upstream. `null` = not anchored yet;
// the first worklet chunk sets it. A live-resume does not null it, it
// re-anchors directly — and LiveSession.resume() sends that BEFORE restarting
// the audio, because a chunk arriving first would have the whole pause padded
// as silence. See the comment there.
let liveWallClockAnchorMs: number | null = null;
const LIVE_DEFICIT_SAFETY_MARGIN_S = 1;

// The tempo (liveTempo.ts), when asked for at init. Its own engine, with
// no index: the features of the analysis windows cannot be borrowed —
// `take_features` empties the buffer the transcription reads, and a window is
// fed again whole every hop anyway. Features only, about a third more of what
// the live analysis already extracts.
let tempoFf: FolkFriendWASM | null = null;
let tempoPtr = 0;
let tempoTracker: TempoTracker | null = null;
/** Samples of the last chunk short of a whole frame, for the next one. */
let tempoRest = new Float32Array(0);
/** Tracker frames at which the next reading is due: one a second. */
let tempoNextRead = 0;

function resetTempo(): void {
  tempoTracker?.reset();
  tempoRest = new Float32Array(0);
  tempoNextRead = 0;
  tempoPending = [];
}

/** The novelty since the last reading (TempoTracker.push), sent with the
 *  next — the engines keep the whole curve (NoveltyStore), and read each
 *  detection's own tempo in it. `tempoPendingAt`: the frame of its first. */
let tempoPending: Float32Array[] = [];
let tempoPendingAt = 0;

/** Feeds a chunk to the tempo tracker — after it has been counted in
 *  totalSamples, whose clock the readings are stamped with. A file's chunks
 *  come as fast as they are analysed: a reading per second of SIGNAL. */
function feedTempo(chunk: Float32Array): void {
  if (!tempoFf || !tempoTracker) return;
  let all = chunk;
  if (tempoRest.length) {
    all = new Float32Array(tempoRest.length + chunk.length);
    all.set(tempoRest);
    all.set(chunk, tempoRest.length);
  }
  const frames = Math.floor(all.length / FF_PCM_WINDOW);
  for (let i = 0; i < frames; i++) {
    // Re-acquired every time, as in analyzeSignal: memory growth stales it.
    tempoFf.get_allocated_pcm_window(tempoPtr).set(all.subarray(i * FF_PCM_WINDOW, (i + 1) * FF_PCM_WINDOW));
    tempoFf.feed_single_pcm_window(tempoPtr);
  }
  tempoRest = all.slice(frames * FF_PCM_WINDOW);
  if (frames === 0) return;
  // A reading at every second of signal INSIDE the chunk, stamped with its
  // own time: a file's chunks are five seconds long, and one reading per
  // chunk gave the agreement rule (TEMPO_OPTIONS) 25 s to agree over — the
  // first tune of the import test had no tempo (2026-11-01).
  const features = tempoFf.take_features();
  const n = Math.floor(features.length / FEATURE_PITCHES);
  // The recording's frame the first of these is, for the novelty sent along.
  const firstFrame = Math.round((totalSamples - tempoRest.length - n * FF_PCM_WINDOW) / FF_PCM_WINDOW);
  for (let i = 0; i < n;) {
    const take = Math.min(n - i, Math.max(1, tempoNextRead - tempoTracker.frames));
    if (!tempoPending.length) tempoPendingAt = firstFrame + i;
    tempoPending.push(tempoTracker.push(features.subarray(i * FEATURE_PITCHES, (i + take) * FEATURE_PITCHES)));
    i += take;
    if (tempoTracker.frames < tempoNextRead) continue;
    tempoNextRead = tempoTracker.frames + Math.round(tempoTracker.fps);
    const t = (totalSamples - tempoRest.length - (n - i) * FF_PCM_WINDOW) / sampleRate;
    const novelty = new Float32Array(tempoPending.reduce((k, p) => k + p.length, 0));
    tempoPending.reduce((at, p) => { novelty.set(p, at); return at + p.length; }, 0);
    tempoPending = [];
    ctx.postMessage({ type: 'tempo', reading: tempoTracker.read(t).reading, novelty, at: tempoPendingAt }, [novelty.buffer]);
  }
}

/** Pads the ring with silence if totalSamples has fallen behind real wall-clock
 *  time since the anchor — called once per worklet message, before the new
 *  chunk is appended, never for file-import PCM. */
function padToWallClock(): void {
  if (liveWallClockAnchorMs === null) {
    liveWallClockAnchorMs = Date.now() - (totalSamples / sampleRate) * 1000;
    return;
  }
  const expectedSamples = Math.round(((Date.now() - liveWallClockAnchorMs) / 1000) * sampleRate);
  const deficit = expectedSamples - totalSamples - Math.round(LIVE_DEFICIT_SAFETY_MARGIN_S * sampleRate);
  if (deficit > 0) {
    appendToRing(new Float32Array(deficit));
    // Not fed as silence: the tempo starts again after the hole.
    resetTempo();
    // #17: tells the UI a real gap was caught up on (and how much), instead
    // of the old unconditional "may have been interrupted" guess on every
    // visibility change regardless of whether anything actually happened.
    post({ type: 'live-gap', seconds: deficit / sampleRate });
  }
}

function post(msg: FFWorkerResponse): void {
  ctx.postMessage(msg);
}

// ── The user's tune cards, merged into the index (cardIndex.ts) ──
// They come in a message of their own after `init` (recognitionClient.ts), and
// the index waits for them: loaded without them, it would have to be loaded again.

let cardsArrived = false;
let receiveCards: (tunes: CardIndexTune[]) => void = () => {};
const cardsReceived = new Promise<CardIndexTune[]>(resolve => {
  receiveCards = tunes => { cardsArrived = true; resolve(tunes); };
});

/** A step's count, posted at most this often: the page has a line to redraw,
 *  not a thousand. */
const PROGRESS_EVERY_MS = 150;

/** abc2midi (abcContour.ts), fetched and compiled once, the first time a
 *  contour has to be made: a card's version new since the last recognition, or
 *  a downloaded index's setting its file gave none for. */
let abc2midiModule: Promise<WebAssembly.Module> | null = null;
const abc2midi = (): Promise<WebAssembly.Module> =>
  (abc2midiModule ??= fetch(new URL('../../../vendor/abc2midi/abc2midi.wasm', import.meta.url))
    .then(res => res.arrayBuffer()).then(bytes => WebAssembly.compile(bytes)));

/** The contours a downloaded index leaves out, made as FolkFriend's builder
 *  makes TheSession's (indexStore.ts). */
const indexContours: ContourMaker = async () => {
  const module = await abc2midi();
  return s => abcContour(module, builderAbc(s));
};

/** The cards' versions into the loaded index (abc emptied like TheSession's).
 *  Only versions not converted before go through abc2midi — the module is not
 *  even fetched when there are none — and the contour cache keeps exactly the
 *  versions still on the cards. A TheSession tune keeps its own names. */
async function mergeCardIndex(indexData: { settings: Record<string, unknown>; aliases: Record<string, string[]> }, tunes: CardIndexTune[]): Promise<void> {
  if (!tunes.length) return;
  const cached = (await kvGet<Record<string, string>>(KV_CARD_CONTOURS).catch(() => undefined)) ?? {};
  let module: WebAssembly.Module | null = null;
  // Every version not in the cache: buildCardIndex converts each of them.
  const total = tunes.reduce((n, t) => n + t.versions.filter(v => !(abcVersionHash(v.abc) in cached)).length, 0);
  const missing = total > 0;
  if (missing) {
    post({ type: 'init-progress', progress: { phase: 'contours', done: 0, total } });
    module = await abc2midi();
  }
  let done = 0;
  let saidAt = Date.now();
  const built = buildCardIndex(tunes, cached, abc => {
    const contour = module ? abcContour(module, abc) : null;
    done++;
    // Posted from inside a synchronous loop: delivered all the same, the page
    // is not the one busy.
    if (Date.now() - saidAt >= PROGRESS_EVERY_MS) {
      saidAt = Date.now();
      post({ type: 'init-progress', progress: { phase: 'contours', done, total } });
    }
    return contour;
  });
  for (const [id, setting] of Object.entries(built.settings)) indexData.settings[id] = setting;
  for (const [tuneId, names] of Object.entries(built.aliases)) {
    if (!indexData.aliases[tuneId]) indexData.aliases[tuneId] = names;
  }
  if (missing || Object.keys(cached).length !== Object.keys(built.contours).length) {
    await kvSet(KV_CARD_CONTOURS, built.contours).catch(() => { /* a cache: converted again next time */ });
  }
}

async function handleInit(sr: number, hop: number | undefined, tempo: boolean | undefined, indexes: ExternalIndexDescriptor[], sourceOrder: string[]): Promise<void> {
  sampleRate = sr;
  hopS = hop ?? ANALYSIS_HOP_S;
  // the decoder's analysis in WebAssembly where it loads (else in TypeScript)
  await initTranscriptor();
  // The SIMD build where the browser has it (folkfriendInit.ts).
  const usingSimd = await initFolkFriend();
  // Which build loaded is otherwise invisible: the bundler hashes both
  // filenames and they are within 2 KB of each other, so the network tab
  // cannot tell them apart. Results are identical either way — this is purely
  // about speed.
  console.info(`[folkfriend] moteur ${usingSimd ? 'SIMD (rapide)' : 'scalaire (repli — navigateur sans SIMD)'}`);
  ff = new FolkFriendWASM();
  // Before the index is loaded: it is then folded as it arrives (see the top
  // of this file). Only this instance — tempoFf below must keep serving
  // 48-note take_features.
  configureForQuery(ff);
  if (tempo) {
    tempoFf = new FolkFriendWASM();
    tempoFf.set_sample_rate(sampleRate);
    tempoPtr = tempoFf.alloc_single_pcm_window();
    tempoTracker = new TempoTracker(sampleRate / FF_PCM_WINDOW);
    resetTempo();
  }

  // The downloaded indexes searched — one off is not even downloaded — one
  // after the other, then the cards' versions merged into them. Each one's ids
  // prefixed with its own (indexedId.ts). Each setting says which index it
  // comes from, so that the engine can be told their order; the cards' own say
  // so already (buildCardIndex). Not when no order is given (the TheSession
  // widget): nothing would read it.
  const indexData: Parameters<typeof mergeCardIndex>[0] = { settings: {}, aliases: {} };
  for (const d of indexes) {
    const loaded = await loadExternalIndex(d, progress => post({ type: 'init-progress', progress }), indexContours);
    const merged = prefixedIndex(loaded.indexData, d.id, sourceOrder.length ? d.id : undefined);
    Object.assign(indexData.settings, merged.settings);
    Object.assign(indexData.aliases, merged.aliases);
  }
  // Nothing of its own to say while it waits: the page's count of the cards
  // read is what the line then says (recognitionClient.ts).
  if (!cardsArrived) post({ type: 'cards-wait' });
  await mergeCardIndex(indexData, await cardsReceived);
  post({ type: 'init-progress', progress: { phase: 'merging' } });
  // On equal scores, the earlier index's tune wins — by default the cards'
  // before TheSession's: a card copying a TheSession setting is named for the
  // card, and represents the tune when it is one (the user, 2026-11-16).
  ff.set_source_order(sourceOrder);
  ff.load_index_from_json_obj(indexData);
  const loaded = ff;
  // The candidates' played pitch (playedPitch.ts), from the loaded index's
  // settings — one per index load, it caches the tunes it has met.
  const playedPitch = new PlayedPitch(tuneId => {
    const raw = JSON.parse(loaded.settings_from_tune_id(tuneId)) as Array<[string, { contour: string }]> | { error: string };
    return Array.isArray(raw) ? raw.map(([id, s]) => [id, s.contour] as [string, string]) : [];
  });
  const query = new TuneQuery(loaded, playedPitch);
  engine = new TranscriptorEngine(sampleRate, query);

  ring = new Float32Array(Math.ceil((ANALYSIS_WINDOW_S + hopS) * sampleRate));
  ringWrite = 0;
  totalSamples = 0;
  lastAnalysisAt = 0;
  liveWallClockAnchorMs = null;
  segmenter = new IncrementalViterbiSegmenter(hopS);
  engine?.reset();

  post({ type: 'ready', version: ff.version() });
}

function appendToRing(chunk: Float32Array): void {
  for (let i = 0; i < chunk.length; i++) {
    ring[ringWrite] = chunk[i]!;
    ringWrite = (ringWrite + 1) % ring.length;
  }
  totalSamples += chunk.length;
}

/** Copy the last `n` samples out of the ring, oldest first. */
function tailOfRing(n: number): Float32Array {
  const out = new Float32Array(n);
  let idx = (ringWrite - n + ring.length * Math.ceil(n / ring.length)) % ring.length;
  for (let i = 0; i < n; i++) {
    out[i] = ring[idx]!;
    idx = (idx + 1) % ring.length;
  }
  return out;
}

/** The window heard by the engine chosen at init. */
function analyzeSignal(pcm: Float32Array, tStart: number, tEnd: number): { result: WindowResult; abc: string | null } {
  return engine!.analyze(pcm, tStart, tEnd);
}

// Analysis triggers on signal time (accumulated samples), never the wall clock —
// the same code path serves live capture and faster-than-real-time file import.
function maybeAnalyzeLive(): void {
  if (!ff) return;
  // Wait for a full ANALYSIS_WINDOW_S before the very first analysis too
  // (2026-08-15) — an earlier version fired early on a shorter first window
  // (produced junk matches: 5s of signal -> confident wrong candidate), which
  // ALSO made that first window narrower than every later one, breaking the
  // "every segment's timestamps are just its windows' own real span" premise
  // (a real detection ended up looking like a near-zero-length sliver). Worth
  // the extra ~10s of latency before the first result.
  if (totalSamples < ANALYSIS_WINDOW_S * sampleRate) return;
  const hopSamples = hopS * sampleRate;
  if (totalSamples - lastAnalysisAt < hopSamples) return;
  lastAnalysisAt = totalSamples;

  const windowSamples = Math.min(totalSamples, ANALYSIS_WINDOW_S * sampleRate);
  const pcm = tailOfRing(windowSamples);
  const tEnd = totalSamples / sampleRate;
  const tStart = tEnd - windowSamples / sampleRate;

  const { result, abc } = analyzeSignal(pcm, tStart, tEnd);
  post({ type: 'window', result, abc });
  const events = stepSegmenter(result);
  if (events.length > 0) post({ type: 'annotations', events });
}

/** The segmenter fed a window, and the engine told what it now follows. */
function stepSegmenter(result: WindowResult): DetectionEvent[] {
  const events = segmenter.step(result);
  engine?.stepped(events);
  return events;
}

function handlePcm(buffer: ArrayBuffer): void {
  const chunk = new Float32Array(buffer);
  appendToRing(chunk);
  maybeAnalyzeLive();
  try {
    feedTempo(chunk);
  } catch (err) {
    // The tempo is a display: whatever fails in it leaves the recognition
    // going, and stops for the rest of the recording — an engine that
    // panicked is not to be fed again. A WASM "unreachable" was seen live
    // (2026-11-02, a tab pulled out of its window while capturing), its cause
    // unknown: the engine's own message is logged just before this one.
    tempoFf = null;
    tempoTracker = null;
    console.error('[tempo] stopped for this recording:', err instanceof Error ? err.stack ?? err.message : err);
  }
}

/** Worklet (live) path only — file import never calls this, see padToWallClock(). */
let workletChunks = 0;
/** The live analysis threw: its engine is not to be fed again. */
let liveFailed = false;
/** Chunks still to be logged individually — set on live-resume so the first
 *  arrivals after a resume are always visible, however rare they are. */
let verboseChunks = 3;

function handleWorkletPcm(buffer: ArrayBuffer): void {
  workletChunks++;
  if (DEBUG_LIVE_AUDIO && (verboseChunks-- > 0 || workletChunks % 20 === 0)) {
    post({
      type: 'debug',
      line: `chunk #${workletChunks} samples=${buffer.byteLength / 4} total=${(totalSamples / sampleRate).toFixed(1)}s `
        + `lastAnalysis=${(lastAnalysisAt / sampleRate).toFixed(1)}s anchor=${liveWallClockAnchorMs === null ? 'null' : 'set'}`,
    });
  }
  padToWallClock();
  handlePcm(buffer);
}

function handleStop(): void {
  // The trailing partial hop, which nothing else ever analyses (2026-09-01):
  // maybeAnalyzeLive only fires on whole hops, so the last few seconds of every
  // recording used to reach no window at all — measured at 0.0 / 2.3 / 2.9 /
  // 4.1s across the four annotated sessions, and always shorter than one hop.
  // One extra window over the final ANALYSIS_WINDOW_S closes it for live and
  // import alike. It legitimately overlaps its predecessor by more than the
  // usual hop; windowRangeToTime reads real window centres, so an uneven last
  // step needs no special handling there.
  let tailEvents: DetectionEvent[] = [];
  // Not on an engine that failed: it would throw again, and 'stopped' never
  // be sent — what was recognised before still is, and gets saved.
  if (!liveFailed && totalSamples >= ANALYSIS_WINDOW_S * sampleRate && totalSamples > lastAnalysisAt) {
    const windowSamples = ANALYSIS_WINDOW_S * sampleRate;
    const tEnd = totalSamples / sampleRate;
    const { result, abc } = analyzeSignal(tailOfRing(windowSamples), tEnd - ANALYSIS_WINDOW_S, tEnd);
    post({ type: 'window', result, abc });
    // Kept and prepended, not dropped: step() may OPEN a detection that
    // finalize() then only closes, and an orchestrator receiving a `close` for
    // an id it never saw opened would have nothing to close.
    tailEvents = stepSegmenter(result);
  }
  const tFinal = totalSamples / sampleRate;
  const events = [...tailEvents, ...segmenter.finalize()];
  post({ type: 'stopped', events, tFinal });
  // Reset live state for a potential next run (index + WASM stay loaded).
  ringWrite = 0;
  totalSamples = 0;
  lastAnalysisAt = 0;
  liveWallClockAnchorMs = null;
  segmenter = new IncrementalViterbiSegmenter(hopS);
  engine?.reset();
  resetTempo();
}

function onRequest(e: MessageEvent<FFWorkerRequest>): void {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init':
        if (!msg.cards) receiveCards([]);
        void handleInit(msg.sampleRate, msg.hopS, msg.tempo, msg.indexes, msg.sourceOrder)
          .catch(err => post({ type: 'error', message: String(err), network: networkKindOf(err) }));
        break;
      case 'cards':
        receiveCards(msg.tunes);
        break;
      case 'worklet-port':
        // Out of onRequest's try: an error here went up to the page uncaught,
        // and the live screen said nothing of a recognition gone dead
        // (2026-11-02). Said once — every chunk after would fail the same.
        msg.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
          if (liveFailed) return;
          try {
            handleWorkletPcm(ev.data);
          } catch (err) {
            liveFailed = true;
            console.error('[recognition] live analysis stopped:', err instanceof Error ? err.stack ?? err.message : err);
            post({ type: 'error', message: String(err) });
          }
        };
        break;
      case 'pcm':
        handlePcm(msg.buffer);
        // The ack doubles as backpressure: it is sent after any analysis this
        // chunk triggered, so a file import cannot flood the message queue.
        if (msg.ack) post({ type: 'pcm-ack' });
        break;
      case 'live-resume':
        // A deliberate pause/resume must NOT be padded as if it were lost
        // audio — re-anchor so "expected samples" picks up exactly where
        // totalSamples already is, with no gap to catch up on.
        liveWallClockAnchorMs = Date.now() - (totalSamples / sampleRate) * 1000;
        // The music after a pause is not the music before it.
        resetTempo();
        if (DEBUG_LIVE_AUDIO) {
          verboseChunks = 3;   // make the first arrivals after this visible
          post({ type: 'debug', line: `live-resume recu, re-ancre a total=${(totalSamples / sampleRate).toFixed(1)}s` });
        }
        break;
      case 'stop':
        handleStop();
        break;
    }
  } catch (err) {
    post({ type: 'error', message: String(err) });
  }
}

ctx.onmessage = onRequest;
