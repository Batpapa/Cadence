'use strict';
// The march under our front-end with the key forced to the written one (the key found was a fifth off).
const fs = require('node:fs'), path = require('node:path');
const { alignFeaturesOf, decodeSpan } = require('./lib/engine');
const { align, keyOf, FPS, MIDI_LOW } = require('./lib/align-octave');
const { oursFeatures } = require('./lib/oursFeatures.mjs');
const idx = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../noise-study/.cache/tune-index.json'), 'utf8'));
const CH = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';
const score = [...idx.settings['5252'].contour].map((c) => MIDI_LOW + CH.indexOf(c));
function matchRate(feats, score, r) {
  let hit = 0, n = 0;
  for (let k = 0; k < r.onsets.length; k++) {
    const a = r.onsets[k].frame, b = k + 1 < r.onsets.length ? r.onsets[k + 1].frame : r.end;
    const pc = (((score[r.onsets[k].index] + r.transpose) % 12) + 12) % 12;
    for (let t = a; t < b; t++) {
      let best = 0, arg = 0;
      for (let p = 0; p < 48; p++) if (feats[t * 48 + p] > best) { best = feats[t * 48 + p]; arg = p; }
      if (best <= 0) continue;
      n++;
      if ((arg + MIDI_LOW) % 12 === pc) hit++;
    }
  }
  return n ? hit / n : 0;
}

const pcm = decodeSpan(process.argv[2], 88, 54);
for (const [F, feats] of [['ff', alignFeaturesOf(pcm)], ['ours', oursFeatures(pcm)]]) {
  console.log(F, 'keyOf', keyOf(feats, score));
  for (const tr of [0, -12, -24]) for (const octaveFree of [false, true]) {
    const r = align(feats, score, { transposes: [tr], octaveFree });
    console.log(`  ${F} transpose ${tr} octaveFree ${octaveFree}: covers ${r.onsets.length ? ((r.end - r.onsets[0].frame) / FPS).toFixed(0) : 0} s bpm ${r.bpm} match ${(100*matchRate(feats, score, r)).toFixed(0)}%`);
  }
}
