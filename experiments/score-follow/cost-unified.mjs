// Cost of the unified front-end's parts (JS analysis, as Node runs it; the app's Rust analysis is
// about twice as fast): FolkFriend's features (current), its cleaned class view, our analysis, the
// decoding — on a 60 s span and on 2/4 s windows (the live scheme's unit of work).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { featuresOf, alignFeaturesOf, decodeSpan } = require('./lib/engine.js');
const { viewOf } = await import('./lib/unifiedFeatures.mjs');
const { analyseAudio, decode, withView } = await import('../../transcriptor/src/decoder.ts');
const pcm = decodeSpan(process.argv[2], 0, 60);
const time = (f, n = 3) => { f(); const t0 = performance.now(); for (let i = 0; i < n; i++) f(); return (performance.now() - t0) / n; };
for (const secs of [60, 4, 2]) {
  const x = pcm.subarray(0, secs * 48000);
  const ff = time(() => featuresOf(x)), ffc = time(() => alignFeaturesOf(x)), v = time(() => viewOf(x));
  let a;
  const an = time(() => { a = analyseAudio(x, 48000, { gridSize: 0 }); });
  const de = time(() => decode(withView(analyseAudio(x, 48000, { gridSize: 0 }), viewOf(x)))) - an - v;
  console.log(`${String(secs).padStart(2)} s: take_features ${(ff / secs).toFixed(1)} ms/s, cleaned ${(ffc / secs).toFixed(1)}, class view ${(v / secs).toFixed(1)}, our analysis ${(an / secs).toFixed(1)}, decode ${(de / secs).toFixed(1)} ms/s  (window total ${(v + an + de).toFixed(0)} ms)`);
}
