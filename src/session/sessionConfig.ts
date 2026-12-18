// ── Session feature configuration ─────────────────────────────────────────────

/** TheSession's index looks for a newer copy of TheSession-data this many days
 *  after the last look (theSessionIndex.ts): TheSession-data exports once a
 *  week, and the deploy copies it every Monday (the user, 2026-12-18; 28 days
 *  for FolkFriend's build, downloaded until then). */
export const INDEX_MAX_AGE_DAYS = 7;

/** Recognition analysis: hop and window, in seconds. The very first analysis
 *  also waits for a full ANALYSIS_WINDOW_S of signal (2026-08-15) — no
 *  separate "minimum" below the window size, so every window (including the
 *  first) has the same true span.
 *
 *  THE HOP DECIDES EVERYTHING; THE WINDOW ONLY PAYS (2026-09-01 study).
 *  A window costs about 8ms + 29.5ms per second of window, so the total cost of
 *  analysing a recording is proportional to the overlap ratio WINDOW/HOP and to
 *  nothing else. What each of the two buys is completely different:
 *
 *   - The HOP sets boundary precision (half a hop) and how much evidence the
 *     decode gets. It is already at the knee of its curve at 5s: raising it to
 *     10s costs 11 real detections out of 284 at an equal false-positive
 *     budget, and LOWERING it to 2.5s buys none for twice the windows. Leave it
 *     alone. Rescale the per-transition costs and sameTuneMergeGapWindows in
 *     detectionTemporalConfig.ts if you ever do change it — both are durations
 *     in disguise.
 *   - The WINDOW buys neither detection nor precision. Measured at hop 5s with
 *     the operating point chosen on three sessions and scored on a fourth it
 *     never saw: 15s -> 92/117 recall, 12s -> 97, 10s -> 96, 8s -> 96. Shorter
 *     is simply cheaper, until the boundaries give (8s drops to 18/23 within
 *     +/-5s where 10s, 12s and 15s all hold 22/24 — a shorter window flips
 *     between tunes more nervously, so the flip point jitters).
 *
 *  15 -> 10 is therefore x1.49 with slightly better detection, identical
 *  boundaries and identical coverage. 8s would be x1.84 but breaks the +/-5s
 *  requirement. Full report: the 2026-09-01 study in project memory. */
export const ANALYSIS_HOP_S = 5;
/** Import-mode hop — same default as live, tunable separately to speed up imports later. */
export const HOP_S_IMPORT = 5;
export const ANALYSIS_WINDOW_S = 10;

/** Sample rate for imported-file analysis (FolkFriend accepts 3952–66974 Hz).
 *  A/B tested 2026-07 on a real pub recording: 22050 (which would halve memory
 *  on long files) degrades transcription badly — about a third of the set
 *  drops below SCORE_FLOOR and whole tunes vanish. Keep 48000; the RAM cost
 *  (~700 MB/h decoded) is what IMPORT_WARN_MINUTES guards against. */
export const ANALYSIS_SAMPLE_RATE = 48000;

/** The rates FolkFriend accepts (`set_sample_rate` refuses anything else). Its
 *  engine no longer hears the audio (2026-12-08), and the app ships none of it
 *  since 2026-12-09 (transcriptor/README.md); a capture outside this range
 *  still gets a 48 kHz context (sources.ts, playAlongClient.ts). */
export const FF_SAMPLE_RATE_MIN = 3952;
export const FF_SAMPLE_RATE_MAX = 66974;

// ── The whole-file decode, and when to warn about it ─────────────────────────
// Only ever reached when StreamingFileSource cannot handle the file: the
// chunked decoder holds a few seconds at a time and does not care how long the
// recording is. The fallback (`FileSource.fromFile` → one decodeAudioData over
// the whole file) is the one that scales with duration, and the one that kills
// a tab.
//
// Reported from the field (2026-09-11): an import died at ~20 minutes on a
// phone, with NO warning at all, because the threshold was a single hand-picked
// 90 minutes — a desktop number. Hence a budget divided by a measured cost,
// rather than a constant: the same formula that yields 15 minutes on a phone
// reproduces the old 90 on a desktop, which is where that number came from.

/** RAM a whole-file decode needs per second of audio.
 *
 *  Two copies exist at once: the mono PCM we keep at the analysis rate, and the
 *  decoder's own copy of the original before it is resampled and mixed down.
 *  The second is assumed to be 44.1 kHz stereo — the common case for anything
 *  recorded on a phone, and the conservative direction. */
export const WHOLE_FILE_BYTES_PER_S = ANALYSIS_SAMPLE_RATE * 4 + 44100 * 2 * 4;   // ≈ 545 kB/s, ≈ 1.9 GB/h

/** What a renderer can allocate before it is killed. Not a measurement of this
 *  device — no API reports it — but the order of magnitude that separates a
 *  phone from a desktop, and the two numbers this app has actually observed
 *  failing and succeeding. */
const MEMORY_BUDGET_SMALL = 500_000_000;     // a phone tab
const MEMORY_BUDGET_LARGE = 3_000_000_000;   // a desktop browser

/** Bytes a whole-file decode of `durationS` is expected to need. Shown to the
 *  user, so it must stay a number they can check against the file they picked. */
export function wholeFileDecodeBytes(durationS: number): number {
  return Math.max(0, durationS) * WHOLE_FILE_BYTES_PER_S;
}

/** Minutes of audio beyond which that decode is expected to fail here.
 *
 *  `smallMemory` is the caller's reading of the device (mobile), kept as a
 *  parameter so this stays a pure function of its inputs. */
export function importWarnMinutes(smallMemory: boolean): number {
  const budget = smallMemory ? MEMORY_BUDGET_SMALL : MEMORY_BUDGET_LARGE;
  return Math.round(budget / WHOLE_FILE_BYTES_PER_S / 60);
}

/** Reject imported files shorter than this. Deliberately left at 20s when the
 *  window shrank to 10s (2026-09-01): it now admits two full windows rather
 *  than one, and nothing was gained by letting even shorter files through. */
export const IMPORT_MIN_S = 20;

/** Signal seconds per chunk streamed from FileSource to the worker. */
export const FILE_CHUNK_S = 1;

// ── Index search parameters ──────────────────────────────────────────────────
// The index search is Cadence's own since 2026-12-09, derived from FolkFriend's
// WASM engine, which only searched the index from 2026-12-08 (the unified
// decoder hears the audio); FolkFriend's defaults are upstream's, and the
// values that suit Cadence are set HERE, by the caller (folkfriendQuery.ts's
// configureForQuery; experiments/noise-study reads the same constants).
// Measured when FolkFriend still decoded the windows too.
//
// CURRENT OPTIMUM, from the 2026-09-13 ranking study
// (the ranking study's campaign notes (outside the repo)). Together with
// absentObservationRatio in detectionTemporalConfig.ts, on 7 annotated sessions
// (341 tunes), with windows regenerated by the production engine itself: 318
// found, 12 false positives, mean IoU 88.0 %, 90th-percentile boundary errors
// 16 s / 15 s — against 311, 20, 79.5 %, 25 s / 43 s before. Chosen on six
// sessions and scored on the seventh (study harness), the same choices gave
// 318-320 found, 12.5-13.5 false positives, IoU 88.2 %. Re-run that study
// (and its held-out validation) before moving any of these.

/** Tempo search range in crotchets per minute (upper bound exclusive, step 5).
 *  Engine default 60-240. FolkFriend's tempo selector measures rounding error in
 *  FRAMES, so a faster candidate tempo (a finer grid) always fits better: it
 *  overshoots. Same audio, when allowed to go faster the right tune's rank got
 *  worse 97 times for 20 better (p ≈ 1e-13). Capping at 180 gained 70 net rank-1
 *  windows. Widening to 320 was measured too: no effect.
 *  FolkFriend's own decoder only: the app no longer sets it (the FolkFriend
 *  module it shipped had no decoder from 2026-12-08, and it ships none since
 *  2026-12-09); kept for
 *  experiments/noise-study, which reads it from this file. */
// ts-prune-ignore-next
export const FF_TEMPO_MIN_BPM = 60;
// ts-prune-ignore-next
export const FF_TEMPO_MAX_BPM = 180;

/** Settings re-aligned by Needleman-Wunsch after the n-gram pass.
 *  FolkFriend's default 2000. A tune with many settings is reported with its BEST one, so
 *  aligning more settings raises the right tune's score: +58 net rank-1 windows
 *  for 7 lost, no effect on noise, query ×1.5 (scalar build). 8000 gains 2 more
 *  tunes for 1 more false positive at ×2.4 — not worth it yet. Lowering it loses
 *  real detections (see ff_config.rs). */
export const FF_QUERY_REPASS_SIZE = 4000;

/** Contours shorter than this many symbols (quavers) are not queried.
 *  FolkFriend's default 0. Scores are normalised by the shorter sequence, so a very short
 *  contour finds a chance alignment somewhere in 55 000 settings; a slower tempo
 *  cap makes noise transcribe to such contours (lower quartile 37 → 12 symbols).
 *  At 20, not one window carrying the right tune was emptied, and noise scored
 *  lower than with no cap at all. 30 starts losing real rank-1 windows. */
export const FF_MIN_QUERY_LENGTH = 20;

/** Settings read in a LOOP by the index search: after its last symbol a setting's contour
 *  starts again, as the tune does when it is played round (transcriptor/rust/src/search/,
 *  `set_circular`). Read once, as FolkFriend reads it, a window over the end of a tune and its
 *  repeat (the end of B, then A again) matches nowhere — for every tune, every round.
 *  Measured 2026-12-16 (bench outside the repository, 18 sessions, the index of 2026-11-28,
 *  the loop simulated by contours followed by their beginning): tunes found 690 → 692 of 703,
 *  false positives 13 → 10, brief wrong names 22 → 19, the right tune first in 93.85 → 95.03 %
 *  of the windows inside tunes (218 better, 47 worse); detections' starts and ends nearer the
 *  annotations (ends 23 better, 7 worse); 171 solo recordings: 168 → 169 found, wrong names 5 → 5,
 *  windows 78 better, 29 worse. Looping only the candidates the plain search found gains the
 *  windows but not the detections (690, 14 false positives). */
export const INDEX_SEARCH_LOOPS = true;

/** Samples per chunk posted from the audio worklet to the recognition worker (~340 ms @48kHz). */
export const WORKLET_CHUNK_SAMPLES = 16384;

/** Verbose console tracing of the live capture chain: worklet input presence
 *  and forwarding, pause/resume steps, chunk arrivals at the worker, gaps the
 *  worker padded. Every line is prefixed `[live]`, so the whole trace comes out
 *  of a console filtered on that one word.
 *
 *  Left switchable rather than deleted, and it earned that: the chain crosses
 *  three threads (page, audio, worker) and the 2026-09-08 pause bug was only
 *  pinned down by a trace spanning all three — the context said `running` and
 *  the worklet said it was being called, while its input had been empty since
 *  the resume. No single vantage point showed it. */
export const DEBUG_LIVE_AUDIO = false;

/** MediaRecorder timeslice (ms) — one chunk every 5 s appended to IndexedDB. */
export const RECORDER_TIMESLICE_MS = 5000;

/** How often a live recording copies itself to Drive on its own (phase 2 of the
 *  live backup, 2026-09-17). Ten minutes is the agreed trade between what a
 *  crash costs and what the upload costs: about 4.8 MB of audio per round at
 *  64 kbit/s, on someone's mobile data.
 *
 *  Here, alone and named, because it is the one number of this feature anybody
 *  will want to change. The countdown only advances while the recording is
 *  actually running — a pause freezes it (see liveBackup.ts). */
export const LIVE_BACKUP_INTERVAL_MS = 10 * 60_000;
