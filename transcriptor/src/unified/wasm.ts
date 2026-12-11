// The app's WebAssembly analysis (rust/, vendor/cadence-transcriptor: Analyzer with push / take /
// finish) as the unified decoder's AnalyserFactory. Typed structurally, so that transcriptor/ does
// not import the vendored module: the caller hands its Analyzer class over. Its numbers are within
// float rounding of spectrum.ts' (the transcendental functions differ in their last bits), so the
// notes may differ where a decision sits on a knife's edge; the exactness tests use spectrum.ts.

import type { AnalysisOptions, PeaksChunk, StreamAnalyser } from '../spectrum.ts';
import type { AnalyserFactory } from './stream.ts';

/** What the vendored Spectrum offers (each must be freed). */
export interface WasmSpectrum {
  first(): number; frames(): number; start(): Uint32Array; freq(): Float32Array; mag(): Float32Array;
  energy(): Float32Array; flux(): Float32Array; acf(): Float32Array; free(): void;
}
export interface WasmAnalyzer { push(chunk: Float32Array): void; take(): WasmSpectrum; finish(): WasmSpectrum }
/** The vendored Analyzer's constructor: rate, size, hop, floor_db, fmin, fmax, hpss_time, hpss_freq,
 *  acf, acf_every, want_peaks, flux_lag, max_peaks, want_energy. */
export type WasmAnalyzerClass = new (rate: number, size: number, hop: number, floorDb: number, fmin: number, fmax: number, hpssTime: number, hpssFreq: number,
  acf: boolean, acfEvery: number, peaks: boolean, fluxLag: number, maxPeaks: number, energy: boolean) => WasmAnalyzer;

/** An AnalyserFactory over the WebAssembly Analyzer (spectrum.ts' defaults for what is not given). */
export function wasmAnalyser(Analyzer: WasmAnalyzerClass): AnalyserFactory {
  return (rate: number, o: AnalysisOptions): StreamAnalyser => {
    const a = new Analyzer(rate, o.size ?? 2048, o.hop ?? 256, o.floorDb ?? 50, o.fmin ?? 60, o.fmax ?? 8000, o.hpssTime ?? 0, o.hpssFreq ?? 9,
      !!o.acf, o.acfEvery ?? 1, o.peaks ?? true, o.fluxLag ?? 1, o.maxPeaks ?? 0, o.energy ?? true);
    const chunk = (s: WasmSpectrum): PeaksChunk => {
      try {
        const frames = s.frames();
        return {
          rate, hop: o.hop ?? 256, frames, start: s.start(), freq: s.freq(), mag: s.mag(), energy: s.energy(), flux: s.flux(),
          ...(o.acf ? { acf: s.acf(), acfLow: 40, acfNotes: 61 } : {}), firstFrame: s.first(),
        };
      } finally {
        s.free();
      }
    };
    return {
      push: (x) => a.push(x),
      take: () => chunk(a.take()),
      // (finish() consumes the Analyzer: nothing left to free)
      finish: () => chunk(a.finish()),
    };
  };
}
