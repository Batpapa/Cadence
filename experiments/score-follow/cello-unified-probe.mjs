// Where the jig alignment starts and stops, current vs unified, and what the decoder heard
// before it starts.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { alignFeaturesOf, decodeSpan } = require('./lib/engine.js');
const { unifiedFeatures, notesOf } = await import('./lib/unifiedFeatures.mjs');
const SF = await import(pathToFileURL('C:/Perso/IrishMusicExperiments/Cadence/src/session/scoreFollow.ts').href);
const idx = JSON.parse(fs.readFileSync(new URL('../noise-study/.cache/tune-index.json', import.meta.url), 'utf8'));
const FPS = 48000 / 1024;
const pcm = decodeSpan(process.argv[2], 0, 90);
const score = SF.contourToMidi(idx.settings['46560'].contour);
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
console.log('score', score.map((m) => NAMES[m % 12]).join(' '));
for (const [F, feats] of [['current', alignFeaturesOf(pcm)], ['unified', unifiedFeatures(pcm)]]) {
  for (const otherPenalty of [1.2, 1.5, 2]) {
    const r = SF.followScore(feats, score, { fps: FPS, otherPenalty });
    console.log(F, 'other', otherPenalty, 'from', r.times[0].toFixed(1), 'to', r.end.toFixed(1), 'bpm', r.bpm, 'match', r.match.toFixed(2), 'perFrame', r.perFrame.toFixed(3));
  }
}
const { notes } = notesOf(pcm);
console.log(notes.filter((n) => n.onset < 30).map((n) => `${n.onset.toFixed(2)} ${NAMES[n.cls]}`).join(' | '));
