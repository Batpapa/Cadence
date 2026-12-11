// The unified decoder (one decoder, one parameter set, one reading of the sound, FolkFriend-free):
// see stream.ts for what it hands out, recipe.ts for the constants and the reading, front.ts / dp.ts
// for the streamed front and the incremental programme.

export { createUnifiedDecoder, decodeFile, syncRoll, frameTime } from './stream.ts';
export type { UnifiedDecoder, UnifiedConfig, UnifiedNote, PlayChunk, BpmChunk, AnalyserFactory } from './stream.ts';
export { RATE, LEVEL_PRIOR, VIEW_WEIGHT, OPINION, F5, BPM_FEED, seedDb } from './recipe.ts';
export type { LevelHistory } from './recipe.ts';
export { createResampler } from './resample.ts';
export { detectKey, detectKeyFromChroma, KEY_PROFILES } from './key.ts';
export type { Key, Mode } from './key.ts';
export { wasmAnalyser } from './wasm.ts';
export type { WasmAnalyzerClass } from './wasm.ts';
