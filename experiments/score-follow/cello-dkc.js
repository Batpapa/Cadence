'use strict';
// Clément's take, sync variant D+K+C/B: our front-end, key from FolkFriend's cleaned energies, octave guessed (C) or searched (B).
const fs = require('node:fs'), path = require('node:path');
const { alignFeaturesOf, decodeSpan } = require('./lib/engine');
const { align, FPS, MIDI_LOW } = require('./lib/align-octave');
const { oursFeatures } = require('./lib/oursFeatures.mjs');
const idx = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../noise-study/.cache/tune-index.json'), 'utf8'));
const CH = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';
function matchRate(feats, score, r) {
  let hit = 0, n = 0;
  for (let k = 0; k < r.onsets.length; k++) {
    const a = r.onsets[k].frame, b = k + 1 < r.onsets.length ? r.onsets[k + 1].frame : r.end;
    const pc = (((score[r.onsets[k].index] + r.transpose) % 12) + 12) % 12;
    for (let t = a; t < b; t++) { let best = 0, arg = 0; for (let p = 0; p < 48; p++) if (feats[t * 48 + p] > best) { best = feats[t * 48 + p]; arg = p; } if (best <= 0) continue; n++; if ((arg + MIDI_LOW) % 12 === pc) hit++; }
  }
  return n ? hit / n : 0;
}
for (const [label, from, to, sid] of [['jig', 0, 90, '46560'], ['march', 88, 142, '5252']]) {
  const pcm = decodeSpan(process.argv[2], from, to - from);
  const ff = alignFeaturesOf(pcm), ours = oursFeatures(pcm);
  const score = [...idx.settings[sid].contour].map((c) => MIDI_LOW + CH.indexOf(c));
  for (const oct of ['guess', 'search']) {
    const r = align(ours, score, { findKey: true, keyFrom: ff, octaves: oct });
    console.log(`${label} D+K+${oct === 'guess' ? 'C' : 'B'}: covers ${r.onsets.length ? ((r.end - r.onsets[0].frame) / FPS).toFixed(0) : 0} of ${to - from} s, match ${(100 * matchRate(ours, score, r)).toFixed(0)}%, transpose ${r.transpose}`);
  }
}
