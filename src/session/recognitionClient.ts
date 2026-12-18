import type { FFWorkerRequest, FFWorkerResponse, WorkerNetworkFailure } from './recognition/ffWorker';
import { describeFailure, HttpError, NetworkFailure, RequestTimeoutError } from '../services/networkRequest';
import { noteTuneIndexCached, type IndexProgress } from './recognition/indexStore';
import type { WindowResult, DetectionEvent } from './model';
import type { TempoReading } from './liveTempo';
import type { TakeLevel } from '../../transcriptor/src/unified/takeLevel.ts';
import type { RecognitionSink } from './audio/sources';
import { DEBUG_LIVE_AUDIO } from './sessionConfig';
import type { CardIndexTune } from './recognition/cardIndex';
import type { LiveLook } from './recognition/screenDetections';
import { BUILT_IN_INDEXES, type ExternalIndexDescriptor } from './recognition/externalIndex';
import { freshTheSessionIndex } from './recognition/theSessionRebuild';

// ── Main-thread wrapper around the recognition worker (ffWorker.ts) ───────────
// Implements RecognitionSink: PCM sources (mic worklet, decoded file) feed it
// interchangeably — the worker only ever sees a stream of chunks.

// The indexes a recognition searches (recognitionIndexes.ts): the user's tune
// cards (cardIndex.ts) and the downloaded ones (externalIndex.ts), on or off,
// in the user's order. Installed by the app (cardIndexSource.ts's
// installCardRecognition); a page without cards — the standalone analyser,
// the TheSession widget — never installs it and recognises from the built-in
// indexes alone (TheSession's), as before.
export interface RecognitionSources {
  cards: boolean;
  /** The downloaded indexes searched, in order. */
  indexes: ExternalIndexDescriptor[];
  /** The indexes' sources in the order that wins ties among equal scores
   *  (set_source_order). */
  sourceOrder: string[];
  /** The tune cards' versions — called only when `cards` is on. `onRead`:
   *  after each file or link read, `done` of `total`. `onUnreachable`: once
   *  read, how many cards were left out because Drive could not be reached. */
  gatherCards: (onRead?: (done: number, total: number) => void, onUnreachable?: (count: number) => void) => Promise<CardIndexTune[]>;
}

let recognitionSources: (() => RecognitionSources) | null = null;

/** The count of cards read, said at most this often. */
const CARDS_READ_EVERY_MS = 150;

export function setRecognitionSources(sources: () => RecognitionSources): void {
  recognitionSources = sources;
}

export interface RecognitionCallbacks {
  /** What the start is doing, one step per thing under way at once: the
   *  worker's (engine, index), and beside it the page reading the cards. */
  onIndexProgress?: (steps: IndexProgress[]) => void;
  /** Once the cards are read: how many were left out of this recognition
   *  because their ABC is on Drive, out of reach (0 when none). */
  onCardsUnreachable?: (count: number) => void;
  /** A window read, in order, and its notes as ABC for the screen. */
  onWindow?: (result: WindowResult, abc: string | null) => void;
  /** Live: the same window by its index — what the recording keeps, and what
   *  a crash recovery replays (unifiedRecognition.ts). */
  onKeptWindow?: (result: WindowResult, index: number) => void;
  onDetections?: (events: DetectionEvent[]) => void;
  /** Live: what the tune trackers' look said, about once a second, before
   *  the detections of the same look — for the cards only, never stored. */
  onLook?: (look: LiveLook) => void;
  onError?: (message: string) => void;
  /** #17: a real live-capture gap was caught up on (worklet path only) — how
   *  many seconds of silence got padded in to keep pace with wall-clock time. */
  onLiveGap?: (seconds: number) => void;
  /** About once a second, with `tempo` on (liveTempo.ts). */
  onTempo?: (reading: TempoReading) => void;
  /** With `tempo` on: the novelty each detection's tempo is read in, from
   *  frame `at` (1024 samples at 48 kHz) on. */
  onNovelty?: (values: Float32Array, at: number) => void;
  /** Live: the take's sound level so far, every few seconds (micLevel.ts). */
  onLevel?: (take: TakeLevel) => void;
}

export interface RecognitionOptions {
  /** Analysis hop in seconds — HOP_S_IMPORT for file imports, default for live. */
  hopS?: number;
  /** Follow the tempo of the audio too (liveTempo.ts): a reading a second of
   *  signal, through `onTempo`. */
  tempo?: boolean;
  /** A file's samples (an import, a re-analysis); else a live recording —
   *  the same reading of the sound either way (unifiedRecognition.ts). */
  file?: boolean;
}

/** The worker's failure as an error of this page: typed again when it was the
 *  network's (the index download), so that it is worded like any other. */
function workerFailure(message: string, network: WorkerNetworkFailure | undefined): Error {
  if (network?.kind === 'timeout') return new RequestTimeoutError(message);
  if (network?.kind === 'unreachable') return new NetworkFailure(message);
  if (network?.kind === 'http') return new HttpError(network.status, message);
  return new Error(message);
}

export class RecognitionClient implements RecognitionSink {
  private worker: Worker;
  private cb: RecognitionCallbacks;
  /** Resolves with the index search's version once WASM + index are loaded. */
  readonly ready: Promise<string>;
  private ackQueue: (() => void)[] = [];
  private stopDone: ((r: { events: DetectionEvent[]; tFinal: number }) => void) | null = null;
  /** The worker's step, null while it only waits for the cards. */
  private workerStep: IndexProgress | null = { phase: 'engine' };
  /** The page's reading of the cards, null before it starts or once it is
   *  over and the worker has moved on. */
  private cardsStep: IndexProgress | null = null;
  private cardsRead = false;
  /** A live recording's: TheSession's index, looked at once it has ended
   *  (theSessionRebuild.ts), nothing competing with it meanwhile. */
  private freshAfter: ExternalIndexDescriptor | null = null;

  constructor(sampleRate: number, callbacks: RecognitionCallbacks = {}, options: RecognitionOptions = {}) {
    this.cb = callbacks;
    this.worker = new Worker(new URL('./recognition/ffWorker.ts', import.meta.url), { type: 'module' });

    let resolveReady!: (v: string) => void;
    let rejectReady!: (e: Error) => void;
    this.ready = new Promise<string>((res, rej) => { resolveReady = res; rejectReady = rej; });

    // A worker that fails to load or crashes outside a message handler never
    // posts anything — surface it instead of hanging on `ready` forever.
    this.worker.onerror = (e: ErrorEvent) => {
      // Handled: not to go on up to the page as uncaught — a worker's error
      // not cancelled is reported again in the page's scope (2026-11-02, a
      // WASM "unreachable" over the whole screen in development).
      e.preventDefault();
      const msg = `Recognition worker error: ${e.message || 'failed to load'}`;
      this.cb.onError?.(msg);
      rejectReady(new Error(msg));
    };
    this.worker.onmessageerror = () => {
      const msg = 'Recognition worker message deserialization failed';
      this.cb.onError?.(msg);
      rejectReady(new Error(msg));
    };

    this.worker.onmessage = (e: MessageEvent<FFWorkerResponse>) => {
      const msg = e.data;
      switch (msg.type) {
        case 'init-progress':
          this.workerStep = msg.progress;
          if (this.cardsRead) this.cardsStep = null;
          this.sayInit();
          break;
        case 'cards-wait':    this.workerStep = null; this.sayInit(); break;
        case 'ready':         noteTuneIndexCached(); resolveReady(msg.version); break;
        case 'window':        this.cb.onWindow?.(msg.result, msg.abc); break;
        case 'kept-window':   this.cb.onKeptWindow?.(msg.result, msg.index); break;
        case 'annotations':   this.cb.onDetections?.(msg.events); break;
        case 'look':          this.cb.onLook?.(msg.look); break;
        case 'pcm-ack':       this.ackQueue.shift()?.(); break;
        case 'stopped':       this.stopDone?.({ events: msg.events, tFinal: msg.tFinal }); this.stopDone = null; break;
        case 'live-gap':      if (DEBUG_LIVE_AUDIO) console.log(`[live] gap comble par le worker : ${msg.seconds.toFixed(1)}s de silence`);
          this.cb.onLiveGap?.(msg.seconds); break;
        case 'tempo':         this.cb.onTempo?.(msg.reading); break;
        case 'novelty':       this.cb.onNovelty?.(msg.values, msg.at); break;
        case 'level':         this.cb.onLevel?.(msg.take); break;
        // The worker cannot write to the page console usefully on its own (its
        // lines land in a separate context), so it ships them here.
        case 'debug':         console.log(`[live] worker: ${msg.line}`); break;
        case 'error': {
          // The network's failures, typed again and said in words (2026-12-06):
          // « TypeError: Failed to fetch » used to be the status line.
          const err = workerFailure(msg.message, msg.network);
          this.cb.onError?.(describeFailure(err, words => words));
          rejectReady(err);
          break;
        }
      }
    };

    // `init` goes first, so that it is the worker's first message whatever
    // the caller sends next; the cards follow when gathered (some ABC may come
    // off this device's database), and the worker waits for them before it
    // loads the index. A failure to gather sends none rather than stalling.
    const sources = recognitionSources?.() ?? null;
    const indexes = sources?.indexes ?? [...BUILT_IN_INDEXES];
    // TheSession's index made fresh first for a file — an import, a
    // re-analysis: a build under way, or one due, is waited for (seconds,
    // next to the analysis), its steps on the loading line. Never for a live
    // recording, which starts on the copy kept, keeps it to its end, and looks
    // for a newer one once over (dispose). (theSessionRebuild.ts)
    const theSession = indexes.find(d => d.build === 'thesession-data');
    const fresh = theSession && options.file
      ? freshTheSessionIndex(theSession, p => { this.workerStep = p; this.sayInit(); })
      : Promise.resolve();
    if (theSession && !options.file) this.freshAfter = theSession;
    const initSent = fresh.then(() => this.send({
      type: 'init', sampleRate, hopS: options.hopS, tempo: options.tempo, file: options.file,
      cards: sources?.cards ?? false, indexes, sourceOrder: sources?.sourceOrder ?? [],
    }));
    if (sources?.cards) {
      // On a line of its own beside the worker's step (the user, 2026-11-16):
      // both go on at once. Once read, the count stays only while the worker
      // waits for the cards — until it says its next step.
      let saidAt = 0;
      const onRead = (done: number, total: number) => {
        this.cardsStep = { phase: 'cards', done, total };
        if (done === total) {
          this.cardsRead = true;
          if (this.workerStep) this.cardsStep = null;
        } else if (Date.now() - saidAt < CARDS_READ_EVERY_MS) return;
        saidAt = Date.now();
        this.sayInit();
      };
      void sources.gatherCards(onRead, count => this.cb.onCardsUnreachable?.(count)).catch((e: unknown) => { console.warn('[recognition] cards not gathered', e); return []; })
        .then(tunes => initSent.then(() => this.send({ type: 'cards', tunes })));
    }
  }

  /** Nothing when there is nothing to say: the worker waits, and the cards'
   *  first count has not come yet — the line keeps what it said. */
  private sayInit(): void {
    const steps = [this.workerStep, this.cardsStep].filter((s): s is IndexProgress => s !== null);
    if (steps.length) this.cb.onIndexProgress?.(steps);
  }

  private send(msg: FFWorkerRequest, transfer?: Transferable[]): void {
    this.worker.postMessage(msg, transfer ?? []);
  }

  /** Hand the audio worklet's MessagePort to the worker (live pipeline hot path). */
  connectWorkletPort(port: MessagePort): void {
    this.send({ type: 'worklet-port', port }, [port]);
  }

  /** Tells the worker a manual pause just ended, so its wall-clock drift
   *  correction (#16) doesn't mistake the pause itself for lost audio. */
  notifyLiveResume(): void {
    this.send({ type: 'live-resume' });
  }

  /** Feed a PCM chunk; resolves once the worker has absorbed it (backpressure). */
  feedPcmWithAck(chunk: Float32Array): Promise<void> {
    return new Promise(resolve => {
      this.ackQueue.push(resolve);
      const buffer = chunk.buffer as ArrayBuffer;
      this.send({ type: 'pcm', buffer, ack: true }, [buffer]);
    });
  }

  /** End the stream: flushes the aggregator, returns closing events. */
  stop(): Promise<{ events: DetectionEvent[]; tFinal: number }> {
    return new Promise(resolve => {
      this.stopDone = resolve;
      this.send({ type: 'stop' });
    });
  }

  dispose(): void {
    this.worker.terminate();
    if (this.freshAfter) void freshTheSessionIndex(this.freshAfter);
    this.freshAfter = null;
    // Unblock any source still awaiting an ack.
    this.ackQueue.forEach(fn => fn());
    this.ackQueue = [];
  }
}
