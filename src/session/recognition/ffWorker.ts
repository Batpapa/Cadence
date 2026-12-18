import { Analyzer, TuneSearch } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { wasmAnalyser } from '../../../transcriptor/src/unified/index.ts';
import type { TakeLevel } from '../../../transcriptor/src/unified/takeLevel.ts';
import { loadExternalIndex, prefixedIndex, KV_CARD_CONTOURS, KV_CARD_CONTOURS_ABC2MIDI, KV_CARD_CONTOURS_ABC2MIDI_ORNAMENTS, type ContourMaker, type IndexProgress } from './indexStore';
import type { ExternalIndexDescriptor } from './externalIndex';
import { loadTheSessionIndex } from './theSessionIndex';
import { abcVersionHash, buildCardIndex, type CardIndexTune } from './cardIndex';
import { abcContour, initAbcContour, settingContour } from './abcContour';
import { kvDelete, kvGet, kvSet } from '../db';
import { PlayedPitch } from './playedPitch';
import { initTranscriptor } from './transcriptorInit';
import { addAliases, addSettings, configureForQuery, settingsOf, TuneQuery } from './folkfriendQuery';
import { UnifiedRecognition } from './unifiedRecognition';
import { twinsInSearch, type Twin } from './twins';
import type { WindowResult, DetectionEvent } from '../model';
import type { LiveLook } from './screenDetections';
import type { TempoReading } from '../liveTempo';
import { ANALYSIS_HOP_S, ANALYSIS_WINDOW_S, DEBUG_LIVE_AUDIO } from '../sessionConfig';
import { FETCH_FAILURE, HttpError, NetworkFailure, RequestTimeoutError } from '../../services/networkErrors';

// ── Recognition worker ────────────────────────────────────────────────────────
// Owns the tune index and its search, and the recognition
// (unifiedRecognition.ts): the unified decoder, the windows queried in the
// index, the incremental Viterbi detector (viterbiSegmenter.ts). PCM chunks
// arrive (from the audio worklet's MessagePort or the main thread) and go to
// the decoder as they are; windows of ANALYSIS_WINDOW_S end every hop on the
// recording's own clock. Since 2026-12-09 the decoder reads a live
// recording and a file alike, once, nothing past the frame, and each window is
// read at a fixed sample after its end: one segmenter, whose detections are
// shown and saved, so that an import and a live recording of the same audio
// keep the same detections by construction. The index is searched by
// Cadence's own search, derived from FolkFriend's (folkfriendQuery.ts, in the
// transcriptor's WebAssembly module since 2026-12-09: FolkFriend's module
// searched it until then), which also writes a window's contour as ABC for the
// screen.
//
// (Until 2026-12-08: the last 10 s re-decoded whole every hop by
// transcriptor/'s decoder with FolkFriend's cleaned energies as an extra view,
// and the tempo on FolkFriend's features of its own instance.)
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
// which nobody could set right without knowing the session was off. The search
// has been made much faster since, results unchanged (transcriptor/README.md).
// Full record: the research journal (outside the repo) and
// experiments/session-bench.

export type FFWorkerRequest =
  /** `tempo`: follow the tempo of the audio too (liveTempo.ts) — every
   *  analysis, live or file; not the TheSession widget's finder. */
  /** `file`: a file's samples, else a live recording (the live BPM and the
   *  take's level besides: the same reading of the sound either way). */
  /** The indexes to search (recognitionIndexes.ts): `cards` — a `cards`
   *  message follows, to be merged before the index loads; `indexes` — the
   *  downloaded ones (externalIndex.ts), loaded (downloaded the first time)
   *  only when on, TheSession's among them (built here only on a device with
   *  none, else by the page in the background: theSessionRebuild.ts);
   *  `sourceOrder` — the indexes'
   *  sources in the order that wins ties. */
  /** `searchOnly`: the search alone, for the twins (recognitionClient.ts):
   *  no recording made, and TheSession's index never built here. */
  | { type: 'init'; sampleRate: number; hopS?: number; tempo?: boolean; file?: boolean; cards: boolean; indexes: ExternalIndexDescriptor[]; sourceOrder: string[]; searchOnly?: boolean }
  /** The user's tune cards (cardIndex.ts), once the page has gathered them. */
  | { type: 'cards'; tunes: CardIndexTune[] }
  | { type: 'worklet-port'; port: MessagePort }
  | { type: 'pcm'; buffer: ArrayBuffer; ack?: boolean }
  | { type: 'live-resume' }
  | { type: 'stop' }
  /** The twins of a tune's version in the loaded search (twins.ts) — never
   *  asked of a live recording's worker, which would hold its windows meanwhile. */
  | { type: 'twins'; id: number; tuneId: string; settingId: string };

export type FFWorkerResponse =
  | { type: 'init-progress'; progress: IndexProgress }
  /** The index is waiting for the cards the page is still reading. */
  | { type: 'cards-wait' }
  | { type: 'ready'; version: string }
  /** A window read, in order, and its notes as ABC for the screen. */
  | { type: 'window'; result: WindowResult; abc: string | null }
  /** Live: the same window by its index — what the recording keeps, and what
   *  a crash recovery replays. */
  | { type: 'kept-window'; result: WindowResult; index: number }
  | { type: 'annotations'; events: DetectionEvent[] }
  /** Live: what the tune trackers' look said (screenDetections.ts's LiveLook), for the cards
   *  only; before the `annotations` of the same look. */
  | { type: 'look'; look: LiveLook }
  | { type: 'pcm-ack' }
  | { type: 'stopped'; events: DetectionEvent[]; tFinal: number }
  | { type: 'live-gap'; seconds: number }
  | { type: 'tempo'; reading: TempoReading }
  /** The novelty each detection's tempo is read in, from frame `at` (1024
   *  samples at 48 kHz) of the recording on. */
  | { type: 'novelty'; values: Float32Array; at: number }
  /** Live: the take's sound level so far, now and then (micLevel.ts). */
  | { type: 'level'; take: TakeLevel }
  | { type: 'debug'; line: string }
  /** `network`: what kind of network failure it was, when it was one (the
   *  index download) — an Error does not cross to the page as itself, and
   *  « TypeError: Failed to fetch » reached the screen (2026-12-06). */
  | { type: 'error'; message: string; network?: WorkerNetworkFailure }
  /** `twins` null when they could not be worked out (`error` says why). */
  | { type: 'twins'; id: number; twins: Twin[] | null; error?: string };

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

let sampleRate = 48000;
let hopS = ANALYSIS_HOP_S;
/** What `init` asked for: a file (else a live recording), the tempo. */
let fileMode = false;
let tempoOn = false;
/** The index search, made once the index is loaded; whether the WebAssembly analysis loaded. */
let query: TuneQuery | null = null;
/** The same search, for the twins (twins.ts). */
let loadedSearch: TuneSearch | null = null;
let native = false;
/** What `init` asked for: the search alone (the twins'), no recording. */
let searchOnly = false;
/** Said in `ready`: whose search answers (FolkFriend's version until 2026-12-09). */
const SEARCH_VERSION = 'cadence 2026-12-09';
/** The recording being heard (unifiedRecognition.ts), made again after each stop. */
let recognition: UnifiedRecognition | null = null;
let totalSamples = 0;     // global sample counter since start (time source of truth)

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

/** A new recognition for the next recording, on the loaded index. */
function newRecognition(): void {
  if (!query) return;
  totalSamples = 0;
  liveWallClockAnchorMs = null;
  liveFailed = false;
  recognition = new UnifiedRecognition({
    rate: sampleRate,
    live: !fileMode,
    query,
    hopS,
    windowS: ANALYSIS_WINDOW_S,
    tempo: tempoOn,
    ...(native ? { analyser: wasmAnalyser(Analyzer) } : {}),
    out: {
      window: (result, abc) => post({ type: 'window', result, abc }),
      ...(fileMode ? {} : { kept: (result: WindowResult, index: number) => post({ type: 'kept-window', result, index }) }),
      events: events => post({ type: 'annotations', events }),
      look: look => post({ type: 'look', look }),
      tempo: reading => post({ type: 'tempo', reading }),
      novelty: (values, at) => ctx.postMessage({ type: 'novelty', values, at }, [values.buffer]),
      level: take => post({ type: 'level', take }),
    },
  });
}

/** Pads the recording with silence if totalSamples has fallen behind real
 *  wall-clock time since the anchor — called once per worklet message, before
 *  the new chunk is fed, never for file-import PCM. */
function padToWallClock(): void {
  if (liveWallClockAnchorMs === null) {
    liveWallClockAnchorMs = Date.now() - (totalSamples / sampleRate) * 1000;
    return;
  }
  const expectedSamples = Math.round(((Date.now() - liveWallClockAnchorMs) / 1000) * sampleRate);
  const deficit = expectedSamples - totalSamples - Math.round(LIVE_DEFICIT_SAFETY_MARGIN_S * sampleRate);
  if (deficit > 0) {
    // A second of silence at a time: the decoder takes any chunking, and a
    // gap of minutes in one array was hundreds of MB at once on a phone.
    for (let left = deficit; left > 0; left -= sampleRate) feed(new Float32Array(Math.min(left, sampleRate)));
    // Not fed as silence to the tempo shown: it starts again after the hole.
    recognition?.restartTempo();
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

/** The contours a downloaded index leaves out, made by Cadence's reader
 *  (abcContour.ts), as the cards' — its WebAssembly fetched only then. A
 *  contour the file gives is never touched. TheSession's index, built here
 *  (theSessionIndex.ts), has all of its own made by it.
 *  Nothing is forced on a copy kept from before 2026-12-18, its contours made
 *  by abc2midi (and before 2026-12-17 with the ornaments): they are made again
 *  at its next download, which, for an index added from a link — the only
 *  kind a file leaves contours out of — is at the first recognition a day
 *  after the copy was made, in the background, for the one after. Telling
 *  such a copy apart would take a mark stored with every copy, for contours
 *  that still recognise their tunes (the two readings differ on one setting in
 *  nine of TheSession's: repeats, voices, chords) for a day or two. */
const indexContours: ContourMaker = async () => {
  await initAbcContour();
  return settingContour;
};

/** The cards' versions into the search, after the downloaded indexes (abc
 *  emptied like TheSession's), their names into `aliases`. Only versions not
 *  converted before go through Cadence's reader (abcContour.ts: the notes as
 *  they are heard, ornaments out) — its WebAssembly is not even fetched when
 *  there are none — and the contour cache keeps exactly the versions still on
 *  the cards. A TheSession tune keeps its own names. */
async function mergeCardIndex(search: TuneSearch, aliases: Record<string, string[]>, tunes: CardIndexTune[]): Promise<void> {
  // the caches of before, their contours made by abc2midi (indexStore.ts)
  void kvDelete(KV_CARD_CONTOURS_ABC2MIDI_ORNAMENTS).catch(() => { /* a cache: nothing lost */ });
  void kvDelete(KV_CARD_CONTOURS_ABC2MIDI).catch(() => { /* a cache: nothing lost */ });
  if (!tunes.length) return;
  const cached = (await kvGet<Record<string, string>>(KV_CARD_CONTOURS).catch(() => undefined)) ?? {};
  // Every version not in the cache: buildCardIndex converts each of them.
  const total = tunes.reduce((n, t) => n + t.versions.filter(v => !(abcVersionHash(v.abc) in cached)).length, 0);
  const missing = total > 0;
  if (missing) {
    post({ type: 'init-progress', progress: { phase: 'contours', done: 0, total } });
    await initAbcContour();
  }
  let done = 0;
  let saidAt = Date.now();
  const built = buildCardIndex(tunes, cached, abc => {
    const contour = missing ? abcContour(abc) : null;
    done++;
    // Posted from inside a synchronous loop: delivered all the same, the page
    // is not the one busy.
    if (Date.now() - saidAt >= PROGRESS_EVERY_MS) {
      saidAt = Date.now();
      post({ type: 'init-progress', progress: { phase: 'contours', done, total } });
    }
    return contour;
  });
  addSettings(search, built.settings);
  for (const [tuneId, names] of Object.entries(built.aliases)) {
    if (!aliases[tuneId]) aliases[tuneId] = names;
  }
  if (missing || Object.keys(cached).length !== Object.keys(built.contours).length) {
    await kvSet(KV_CARD_CONTOURS, built.contours).catch(() => { /* a cache: converted again next time */ });
  }
}

async function handleInit(msg: Extract<FFWorkerRequest, { type: 'init' }>): Promise<void> {
  sampleRate = msg.sampleRate;
  hopS = msg.hopS ?? ANALYSIS_HOP_S;
  fileMode = msg.file === true;
  tempoOn = msg.tempo === true;
  searchOnly = msg.searchOnly === true;
  const { indexes, sourceOrder } = msg;
  // The decoder's analysis in WebAssembly where it loads (else in TypeScript),
  // SIMD where the browser has it (transcriptorInit.ts). The index search is in
  // the same module, and has no TypeScript of its own: without the module,
  // nothing can be recognised — as when FolkFriend's module, which searched
  // the index until 2026-12-09, did not load.
  native = await initTranscriptor();
  if (!native) throw new Error('The index search could not be loaded (WebAssembly)');
  const search = new TuneSearch();
  configureForQuery(search);

  // The downloaded indexes searched — one off is not even downloaded — one
  // after the other, then the cards' versions, each into the search as it
  // comes (the module's memory never shrinks: one index at a time is held
  // here, never all of them). Each one's ids prefixed with its own
  // (indexedId.ts). Each setting says which index it comes from, so that the
  // search can be told their order; the cards' own say so already
  // (buildCardIndex). Not when no order is given (the TheSession widget):
  // nothing would read it. The names are merged here and given last: a card's
  // name only for a tune with none (an empty list is a name list).
  const aliases: Record<string, string[]> = {};
  for (const d of indexes) {
    // TheSession's: the copy kept, at once — built here, before `ready`, only
    // on a device with none at all; a newer one is built in the background
    // (theSessionIndex.ts, theSessionRebuild.ts), never swapped in under a
    // running recognition.
    const load = d.build === 'thesession-data' ? loadTheSessionIndex : loadExternalIndex;
    // The twins' search: TheSession's copy kept, never one built for a line
    // in a modal (without a contour maker, loadTheSessionIndex throws).
    const contours = searchOnly && d.build === 'thesession-data' ? undefined : indexContours;
    const loaded = await load(d, progress => post({ type: 'init-progress', progress }), contours);
    const merged = prefixedIndex(loaded.indexData, d.id, sourceOrder.length ? d.id : undefined);
    addSettings(search, merged.settings);
    Object.assign(aliases, merged.aliases);
  }
  // Nothing of its own to say while it waits: the page's count of the cards
  // read is what the line then says (recognitionClient.ts).
  if (!cardsArrived) post({ type: 'cards-wait' });
  await mergeCardIndex(search, aliases, await cardsReceived);
  post({ type: 'init-progress', progress: { phase: 'merging' } });
  addAliases(search, aliases);
  // On equal scores, the earlier index's tune wins — by default the cards'
  // before TheSession's: a card copying a TheSession setting is named for the
  // card, and represents the tune when it is one (the user, 2026-11-16).
  search.set_source_order(sourceOrder);
  search.finish();
  // The candidates' played pitch (playedPitch.ts), from the loaded index's
  // settings — one per index load, it caches the tunes it has met.
  const playedPitch = new PlayedPitch(tuneId =>
    settingsOf<{ contour: string }>(search, tuneId).map(([id, s]) => [id, s.contour] as [string, string]));
  query = new TuneQuery(search, playedPitch);
  loadedSearch = search;
  if (!searchOnly) newRecognition();

  post({ type: 'ready', version: SEARCH_VERSION });
}

/** Samples into the recognition — counted first: totalSamples is the clock
 *  the wall-clock padding compares with. */
function feed(chunk: Float32Array): void {
  totalSamples += chunk.length;
  recognition?.push(chunk);
}

function handlePcm(buffer: ArrayBuffer): void {
  feed(new Float32Array(buffer));
}

/** Worklet (live) path only — file import never calls this, see padToWallClock(). */
let workletChunks = 0;
/** The analysis threw (live, or a file's): its decoder is not to be fed
 *  again. A new recording starts clear (newRecognition). */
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
        + `decoded=${(recognition?.heard ?? 0).toFixed(1)}s anchor=${liveWallClockAnchorMs === null ? 'null' : 'set'}`,
    });
  }
  padToWallClock();
  handlePcm(buffer);
}

function handleStop(): void {
  // The end, as the end of a file: the decoder closes its last seconds, the
  // windows still to read are read on its final notes — the trailing partial
  // hop in a window of its own (2026-09-01: the last few seconds of every
  // recording used to reach no window at all) — and every detection is
  // finalized (unifiedRecognition.ts's finish). An engine that failed is not
  // fed again: what the segmenter had is finalized as it stands, and saved.
  let events: DetectionEvent[] = [];
  if (recognition) {
    try {
      events = liveFailed ? recognition.abandon() : recognition.finish();
    } catch (err) {
      console.error('[recognition] the end could not be decoded:', err instanceof Error ? err.stack ?? err.message : err);
      events = recognition.abandon();
    }
  }
  const tFinal = totalSamples / sampleRate;
  post({ type: 'stopped', events, tFinal });
  // A new recording for a potential next run (index + WASM stay loaded).
  newRecognition();
}

/** Between two chunks of a file, or in the twins' own search; refused to a
 *  live recording (recognitionClient.ts never asks it). */
function handleTwins(id: number, tuneId: string, settingId: string): void {
  if (!loadedSearch || (!searchOnly && !fileMode)) {
    post({ type: 'twins', id, twins: null, error: loadedSearch ? 'live' : 'not ready' });
    return;
  }
  try {
    post({ type: 'twins', id, twins: twinsInSearch(loadedSearch, tuneId, settingId, () => new TuneSearch()) });
  } catch (err) {
    post({ type: 'twins', id, twins: null, error: String(err) });
  }
}

function onRequest(e: MessageEvent<FFWorkerRequest>): void {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init':
        if (!msg.cards) receiveCards([]);
        void handleInit(msg)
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
        // The ack doubles as backpressure: it is sent after any analysis this
        // chunk triggered, so a file import cannot flood the message queue —
        // and sent even when the analysis threw: the file's source awaits it,
        // and without it the import hung for good, Cancel included (the
        // review of 2026-12-08). A decoder that threw is not fed again (as
        // live), the error said once; the stop then finalizes what was kept.
        try {
          if (!liveFailed) handlePcm(msg.buffer);
        } catch (err) {
          liveFailed = true;
          console.error('[recognition] file analysis stopped:', err instanceof Error ? err.stack ?? err.message : err);
          post({ type: 'error', message: String(err) });
        } finally {
          if (msg.ack) post({ type: 'pcm-ack' });
        }
        break;
      case 'live-resume':
        // A deliberate pause/resume must NOT be padded as if it were lost
        // audio — re-anchor so "expected samples" picks up exactly where
        // totalSamples already is, with no gap to catch up on.
        liveWallClockAnchorMs = Date.now() - (totalSamples / sampleRate) * 1000;
        // The music after a pause is not the music before it: the tempo shown
        // starts again. (The decoder goes on: the file joins the two.)
        recognition?.restartTempo();
        if (DEBUG_LIVE_AUDIO) {
          verboseChunks = 3;   // make the first arrivals after this visible
          post({ type: 'debug', line: `live-resume recu, re-ancre a total=${(totalSamples / sampleRate).toFixed(1)}s` });
        }
        break;
      case 'stop':
        handleStop();
        break;
      case 'twins':
        handleTwins(msg.id, msg.tuneId, msg.settingId);
        break;
    }
  } catch (err) {
    post({ type: 'error', message: String(err) });
  }
}

ctx.onmessage = onRequest;