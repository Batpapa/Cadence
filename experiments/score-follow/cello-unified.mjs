// Clément's cello take (jig 8853 version 46560, then the A minor march 5252): the app's own
// followScore on the current features (FolkFriend cleaned) against the unified front-end
// (lib/unifiedFeatures.mjs: the recogniser's notes). Key found by keyOf on each feature set.
//   node experiments/score-follow/cello-unified.mjs "<take.mp4>"
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { alignFeaturesOf, decodeSpan } = require('./lib/engine.js');
const { unifiedFeatures } = await import('./lib/unifiedFeatures.mjs');
const SF = await import(pathToFileURL('C:/Perso/IrishMusicExperiments/Cadence/src/session/scoreFollow.ts').href);
const idx = JSON.parse(fs.readFileSync(new URL('../noise-study/.cache/tune-index.json', import.meta.url), 'utf8'));
const FPS = 48000 / 1024;
for (const [label, from, to, sid] of [['jig', 0, 90, '46560'], ['march', 88, 142, '5252']]) {
  const pcm = decodeSpan(process.argv[2], from, to - from);
  const score = SF.contourToMidi(idx.settings[sid].contour);
  let t0 = performance.now();
  const ff = alignFeaturesOf(pcm); const msF = performance.now() - t0;
  t0 = performance.now();
  const un = unifiedFeatures(pcm); const msU = performance.now() - t0;
  for (const [F, feats, ms] of [['current', ff, msF], ['unified', un, msU]]) {
    const r = SF.followScore(feats, score, { fps: FPS });
    console.log(`${label.padEnd(6)} ${F.padEnd(8)} key ${SF.keyOf(feats, score)} covers ${r ? (r.end - r.times[0]).toFixed(0) : 0} of ${to - from} s, match ${r ? (100 * r.match).toFixed(0) : '-'}%, bpm ${r?.bpm}, front-end ${(ms / (to - from)).toFixed(1)} ms per s of audio`);
  }
}
