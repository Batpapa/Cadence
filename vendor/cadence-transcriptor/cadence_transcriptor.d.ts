/* tslint:disable */
/* eslint-disable */
/**
* The whole recording at once (the benches): an Analyzer fed it in one chunk.
* @param {Float32Array} pcm
* @param {number} rate
* @param {number} size
* @param {number} hop
* @param {number} floor_db
* @param {number} fmin
* @param {number} fmax
* @param {number} hpss_time
* @param {number} hpss_freq
* @param {boolean} acf
* @param {number} acf_every
* @param {boolean} want_peaks
* @param {number} flux_lag
* @param {number} max_peaks
* @param {boolean} want_energy
* @returns {Spectrum}
*/
export function analyse(pcm: Float32Array, rate: number, size: number, hop: number, floor_db: number, fmin: number, fmax: number, hpss_time: number, hpss_freq: number, acf: boolean, acf_every: number, want_peaks: boolean, flux_lag: number, max_peaks: number, want_energy: boolean): Spectrum;
/**
* The analysis fed a chunk at a time: a frame is analysed as soon as its samples are in, its
* peaks once the frames its harmonic mask reads are (hpss_time / 2 frames later). take()
* hands out the frames completed so far and forgets them (a live session of hours keeps
* only the rings, the frames not yet taken and under a window of samples).
*/
export class Analyzer {
  free(): void;
/**
* @param {number} rate
* @param {number} size
* @param {number} hop
* @param {number} floor_db
* @param {number} fmin
* @param {number} fmax
* @param {number} hpss_time
* @param {number} hpss_freq
* @param {boolean} acf
* @param {number} acf_every
* @param {boolean} want_peaks
* @param {number} flux_lag
* @param {number} max_peaks
* @param {boolean} want_energy
*/
  constructor(rate: number, size: number, hop: number, floor_db: number, fmin: number, fmax: number, hpss_time: number, hpss_freq: number, acf: boolean, acf_every: number, want_peaks: boolean, flux_lag: number, max_peaks: number, want_energy: boolean);
/**
* More samples.
* @param {Float32Array} chunk
*/
  push(chunk: Float32Array): void;
/**
* The frames completed since the previous take (possibly none), forgotten here.
* @returns {Spectrum}
*/
  take(): Spectrum;
/**
* The pending frames completed (their mask reads the frames there are), then as take():
* the analysis of everything pushed when take() was never called.
* @returns {Spectrum}
*/
  finish(): Spectrum;
}
/**
*/
export class ScoreAligner {
  free(): void;
/**
* @param {Float64Array} c
* @param {Float64Array} g
* @param {number} frames
*/
  constructor(c: Float64Array, g: Float64Array, frames: number);
/**
* Runs the alignment up to frame `until` (at most the last); returns the frame reached.
* @param {number} until
* @returns {number}
*/
  run(until: number): number;
/**
* A new alignment: `rows`, each quaver's pitch row (0..48); `pen`, the length penalty by
* length in frames (read at d_min..=d_max).
* @param {Uint32Array} rows
* @param {Float64Array} pen
* @param {number} d_min
* @param {number} d_max
*/
  begin(rows: Uint32Array, pen: Float64Array, d_min: number, d_max: number): void;
/**
* The alignment's total, its last quaver's end frame and index (−1: none), then each onset
* aligned as (frame, quaver index) pairs, in order. Call once `run` has reached the last
* frame.
* @returns {Float64Array}
*/
  finish(): Float64Array;
}
/**
* One analysis: per frame, energy and onset value; the autocorrelation (frames x 61) and
* the peaks (frame t's from start[t] to start[t + 1]) when asked for. From Analyzer::take,
* the frames completed since the previous take, the first of them frame `first` of the
* stream (start[] counted from their own first peak).
*/
export class Spectrum {
  free(): void;
/**
* @returns {Float32Array}
*/
  acf(): Float32Array;
/**
* @returns {Float32Array}
*/
  mag(): Float32Array;
/**
* @returns {Float32Array}
*/
  flux(): Float32Array;
/**
* @returns {Float32Array}
*/
  freq(): Float32Array;
/**
* @returns {number}
*/
  first(): number;
/**
* @returns {Uint32Array}
*/
  start(): Uint32Array;
/**
* @returns {Float32Array}
*/
  energy(): Float32Array;
/**
* @returns {number}
*/
  frames(): number;
}
/**
*/
export class TuneSearch {
  free(): void;
/**
* aliases_from_tune_id's JSON.
* @param {string} tune_id
* @returns {string}
*/
  aliases_of(tune_id: string): string;
/**
* One setting at a time (the other way in).
* @param {string} id
* @param {string} tune_id
* @param {string} meter
* @param {string} mode
* @param {string} abc
* @param {string} dance
* @param {string} contour
* @param {string | undefined} [source]
*/
  add_setting(id: string, tune_id: string, meter: string, mode: string, abc: string, dance: string, contour: string, source?: string): void;
/**
* @param {string} tune_id
* @param {(string)[]} names
*/
  set_aliases(tune_id: string, names: (string)[]): void;
/**
* settings_from_tune_id's JSON; [] for a tune the index does not hold.
* @param {string} tune_id
* @returns {string}
*/
  settings_of(tune_id: string): string;
/**
* Settings read in a loop, from their end back to their start (default off: FolkFriend's
* search). Set before `finish` (after it, `finish` again).
* @param {boolean} on
*/
  set_circular(on: boolean): void;
/**
* Adds an index (JSON text, FolkFriend's format). Call `finish` once every index is in.
* Returns the settings read, -1 when the text is not JSON.
* @param {string} text
* @returns {number}
*/
  add_index_json(text: string): number;
/**
* FolkFriend's contour_to_abc; undefined where it panicked (no note, a foreign character).
* @param {string} contour
* @returns {string | undefined}
*/
  contour_to_abc(contour: string): string | undefined;
/**
* Weighted query (research): one weight per contour symbol, 1.0 = FolkFriend's score.
* @param {string} contour
* @param {Float32Array} weights
* @returns {string}
*/
  query_weighted(contour: string, weights: Float32Array): string;
/**
* Settings re-aligned after the n-gram pass, in the written key (default 4000).
* @param {number} n
*/
  set_num_repass(n: number): void;
/**
* The sources that win ties among equal scores, first first.
* @param {(string)[]} order
*/
  set_source_order(order: (string)[]): void;
/**
* Queries shorter than this many symbols find nothing (default 20).
* @param {number} n
*/
  set_min_query_length(n: number): void;
/**
* @returns {number}
*/
  len(): number;
/**
*/
  constructor();
/**
* run_transcription_query's JSON: the first 20 tunes.
* @param {string} contour
* @returns {string}
*/
  query(contour: string): string;
/**
* Ranks and inverted grams: the index is ready to be asked.
*/
  finish(): void;
/**
* The same, the first `limit` tunes (at most 100).
* @param {string} contour
* @param {number} limit
* @returns {string}
*/
  query_n(contour: string, limit: number): string;
/**
* @param {string} tune_id
* @returns {boolean}
*/
  has_tune(tune_id: string): boolean;
/**
* @returns {boolean}
*/
  is_empty(): boolean;
/**
* Transposed (setting, key) pairs re-aligned besides (default 1000).
* @param {number} n
*/
  set_extra(n: number): void;
/**
* The query against these tunes alone (TuneQuery.shortlist's mini index: no source
* order), the first 20 tunes; unknown tunes left out.
* @param {string} contour
* @param {(string)[]} tune_ids
* @returns {string}
*/
  shortlist(contour: string, tune_ids: (string)[]): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_analyzer_free: (a: number) => void;
  readonly __wbg_scorealigner_free: (a: number) => void;
  readonly __wbg_spectrum_free: (a: number) => void;
  readonly __wbg_tunesearch_free: (a: number) => void;
  readonly analyse: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number) => number;
  readonly analyzer_finish: (a: number) => number;
  readonly analyzer_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => number;
  readonly analyzer_push: (a: number, b: number, c: number) => void;
  readonly analyzer_take: (a: number) => number;
  readonly scorealigner_begin: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly scorealigner_finish: (a: number, b: number) => void;
  readonly scorealigner_new: (a: number, b: number, c: number, d: number, e: number) => number;
  readonly scorealigner_run: (a: number, b: number) => number;
  readonly spectrum_acf: (a: number, b: number) => void;
  readonly spectrum_energy: (a: number, b: number) => void;
  readonly spectrum_first: (a: number) => number;
  readonly spectrum_flux: (a: number, b: number) => void;
  readonly spectrum_frames: (a: number) => number;
  readonly spectrum_freq: (a: number, b: number) => void;
  readonly spectrum_mag: (a: number, b: number) => void;
  readonly spectrum_start: (a: number, b: number) => void;
  readonly tunesearch_add_index_json: (a: number, b: number, c: number) => number;
  readonly tunesearch_add_setting: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => void;
  readonly tunesearch_aliases_of: (a: number, b: number, c: number, d: number) => void;
  readonly tunesearch_contour_to_abc: (a: number, b: number, c: number, d: number) => void;
  readonly tunesearch_finish: (a: number) => void;
  readonly tunesearch_has_tune: (a: number, b: number, c: number) => number;
  readonly tunesearch_is_empty: (a: number) => number;
  readonly tunesearch_len: (a: number) => number;
  readonly tunesearch_new: () => number;
  readonly tunesearch_query: (a: number, b: number, c: number, d: number) => void;
  readonly tunesearch_query_n: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly tunesearch_query_weighted: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly tunesearch_set_aliases: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly tunesearch_set_circular: (a: number, b: number) => void;
  readonly tunesearch_set_extra: (a: number, b: number) => void;
  readonly tunesearch_set_min_query_length: (a: number, b: number) => void;
  readonly tunesearch_set_num_repass: (a: number, b: number) => void;
  readonly tunesearch_set_source_order: (a: number, b: number, c: number) => void;
  readonly tunesearch_settings_of: (a: number, b: number, c: number, d: number) => void;
  readonly tunesearch_shortlist: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {SyncInitInput} module
*
* @returns {InitOutput}
*/
export function initSync(module: SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {InitInput | Promise<InitInput>} module_or_path
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: InitInput | Promise<InitInput>): Promise<InitOutput>;
