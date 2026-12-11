// Variant D sanity check: our front-end vs FolkFriend's on Clément's take —
// loudest note per 10 s, and CPU per second of audio.
import { createRequire } from 'node:module';
import { oursFeatures } from './lib/oursFeatures.mjs';
const require = createRequire(import.meta.url);
const { featuresOf, alignFeaturesOf, decodeSpan } = require('./lib/engine.js');
const pcm = decodeSpan(process.argv[2], 0, 600);
const sec = pcm.length / 48000;
const NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const nm = (m) => NAMES[m % 12] + (Math.floor(m / 12) - 1);
const time = (f) => { const t0 = performance.now(); const r = f(); return [r, (performance.now() - t0) / sec]; };
const [ff, cff] = time(() => featuresOf(pcm));
const [ffc, cffc] = time(() => alignFeaturesOf(pcm));
const [ol, col] = time(() => oursFeatures(pcm, { live: true }));
const [oo, coo] = time(() => oursFeatures(pcm));
console.log(`CPU ms per s of audio: take_features ${cff.toFixed(1)}, FF cleaned ${cffc.toFixed(1)}, ours live ${col.toFixed(1)}, ours offline ${coo.toFixed(1)}`);
for (const [label, F] of [['FF take', ff], ['FF clean', ffc], ['ours live', ol], ['ours off', oo]]) {
  const T = Math.floor(F.length / 48), line = [];
  for (let s = 0; s < T / 46.875; s += 10) {
    const h = new Map();
    for (let t = Math.floor(s * 46.875); t < Math.min(T, (s + 10) * 46.875); t++) { let b = -1, bv = 0; for (let p = 0; p < 48; p++) if (F[t * 48 + p] > bv) { bv = F[t * 48 + p]; b = p; } if (b >= 0) h.set(b, (h.get(b) ?? 0) + 1); }
    line.push([...h.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([p]) => nm(p + 48)).join(','));
  }
  console.log(label.padEnd(10), line.join(' | '));
}
