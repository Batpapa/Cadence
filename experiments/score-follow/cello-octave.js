'use strict';
// Clément's cello take (2026-12-06) under the octave variants of the sync
// (lib/align-octave.js): the jig one octave below its score, the march two.
//   node experiments/score-follow/cello-octave.js <audio>     (from Cadence/)
const path = require('node:path');
const fs = require('node:fs');
const { alignFeaturesOf, decodeSpan } = require('./lib/engine');
const { align, FPS, MIDI_LOW, MIDI_NUM } = require('./lib/align-octave');
const idx = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../noise-study/.cache/tune-index.json'), 'utf8'));
const CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';
const toMidi = (c) => [...c].map((x) => MIDI_LOW + CHARS.indexOf(x));
const file = process.argv[2];

function matchRate(feats, score, r) {
  let hit = 0, n = 0;
  for (let k = 0; k < r.onsets.length; k++) {
    const a = r.onsets[k].frame, b = k + 1 < r.onsets.length ? r.onsets[k + 1].frame : r.end;
    const pc = (((score[r.onsets[k].index] + r.transpose) % 12) + 12) % 12;
    for (let t = a; t < b; t++) {
      let best = 0, arg = 0;
      for (let p = 0; p < MIDI_NUM; p++) if (feats[t * MIDI_NUM + p] > best) { best = feats[t * MIDI_NUM + p]; arg = p; }
      if (best <= 0) continue;
      n++;
      if ((arg + MIDI_LOW) % 12 === pc) hit++;
    }
  }
  return n ? hit / n : 0;
}

for (const [label, from, to, sid] of [['jig', 0, 90, '46560'], ['march', 88, 142, '5252']]) {
  const pcm = decodeSpan(file, from, to - from);
  // Variant D: our decoder's front-end (lib/oursFeatures.mjs), with each octave variant.
  const featsBy = { ff: alignFeaturesOf(pcm), ours: require('./lib/oursFeatures.mjs').oursFeatures(pcm) };
  const score = toMidi(idx.settings[sid].contour);
  for (const F of ['ff', 'ours']) for (const V of ['base', 'A', 'B', 'C']) {
    const feats = featsBy[F];
    const t0 = Date.now();
    const r = align(feats, score, { findKey: true, octaveFree: V === 'A', octaves: V === 'B' ? 'search' : V === 'C' ? 'guess' : undefined });
    const covered = r.onsets.length ? (r.end - r.onsets[0].frame) / FPS : 0;
    console.log(`${label.padEnd(6)} ${F.padEnd(4)} ${V.padEnd(4)} covers ${covered.toFixed(0)} of ${to - from} s, match ${(100 * matchRate(feats, score, r)).toFixed(0)}%, transpose ${r.transpose}, bpm ${r.bpm} (${Date.now() - t0} ms)`);
  }
}
