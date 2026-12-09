// Cadence diagnostic page (diag.js): the worklet loaded from a real file.
registerProcessor('diag-file-processor', class extends AudioWorkletProcessor {
  process() { return true; }
});
