// Clément's cello jig (version 6 of The Lounge Bar, played an octave below)
// under the Play-along's octave variants, against the offline alignment of
// the same version (truth.json, the sync's: match 0.77, 2.2-66.4 s).
//   node --experimental-strip-types experiments/score-follow/cello-live-octave.mjs <audio> <truth.json>
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const { featuresOf, decodeSpan } = require(path.join(here, 'lib/engine.js'));
const { LiveFollower, LiveCursor } = await import(pathToFileURL(path.join(here, 'lib/liveFollow-octave.ts')).href);
const [audio, truthFile] = process.argv.slice(2);
const truth = JSON.parse(fs.readFileSync(truthFile, 'utf8'));
const FPS = 48000 / 1024, N = 48, H = 0.15;
const pcm = decodeSpan(audio, 0, 90);
const { oursFeatures } = await import(pathToFileURL(path.join(here, 'lib/oursFeatures.mjs')).href);
// Variant D: our decoder's front-end, live settings.
const topK = (F, k) => { const o = Float32Array.from(F); for (let t = 0; t < o.length / N; t++) { const r = o.subarray(t * N, (t + 1) * N); const kth = Float32Array.from(r).sort().reverse()[k - 1]; for (let p = 0; p < N; p++) if (r[p] < kth) r[p] = 0; } return o; };
const featsBy = { ff: featuresOf(pcm), ff3: topK(featuresOf(pcm), 3), ours: oursFeatures(pcm, { live: true }), ours3: oursFeatures(pcm, { live: true, top: 3 }), ours3s: oursFeatures(pcm, { live: true, top: 3, size: 4096 }), ours6: oursFeatures(pcm, { live: true, top: 6 }) };
const T = Math.floor(featsBy.ff.length / N);
const levels = new Float64Array(T);
for (let t = 0; t < T; t++) { let s = 0; for (let i = 0; i < 1024; i++) { const v = pcm[t * 1024 + i] ?? 0; s += v * v; } levels[t] = s / 1024; }
const at = (t) => {
  const { times, indices } = truth;
  if (t < times[0] || t >= truth.end) return null;
  let k = 0; while (k + 1 < times.length && times[k + 1] <= t) k++;
  const next = k + 1 < times.length ? times[k + 1] : truth.end;
  return indices[k] + (t - times[k]) / (next - times[k]);
};
const variants = [
  ['base', [0], {}],
  ['A octave-free', [0], { octaveFree: true }],
  ['B 0,-12', [0, -12], {}],
  ['B 0,-12,-24', [0, -12, -24], {}],
  ['B 0,-12,+12', [0, -12, 12], {}],
];
for (const F of (process.env.FEATS || 'ff,ours3,ours6').split(',')) for (const [label0, shifts, opts] of variants) {
  const feats = featsBy[F], label = `${F} ${label0}`;
  const fs_ = shifts.map((s) => new LiveFollower(truth.score.map((m) => m + s), { fps: FPS, latencyFrames: F === 'ours3' ? 3.5 : F === 'ours3s' ? 1.5 : 0, ...opts }));
  const cursor = new LiveCursor(truth.score.length);
  const bins = { right: 0, near: 0, wrong: 0, none: 0 }, perWin = [];
  const t0 = performance.now();
  for (let t = 0; t < T; t++) {
    const frame = feats.subarray(t * N, (t + 1) * N);
    let best = null, bv = -Infinity;
    for (const f of fs_) { const e = f.push(frame, levels[t]); if (f.value > bv) { bv = f.value; best = e; } }
    cursor.update(best);
    const now = (t + 1) / FPS + H, q = at(now);
    if (q === null) continue;
    const shown = cursor.position(now);
    const w = Math.floor(now / 10); perWin[w] ??= { r: 0, n: 0 }; perWin[w].n++;
    if (shown === null) { bins.none++; continue; }
    const d = Math.abs(shown - q) % truth.score.length, gap = Math.min(d, truth.score.length - d);
    if (gap <= 1) { bins.right++; perWin[w].r++; } else if (gap <= 4) bins.near++; else bins.wrong++;
  }
  const ms = performance.now() - t0;
  const tot = Object.values(bins).reduce((a, b) => a + b, 0);
  console.log(`${label.padEnd(20)} right ${(100 * bins.right / tot).toFixed(0)}%, near ${(100 * bins.near / tot).toFixed(0)}%, wrong ${(100 * bins.wrong / tot).toFixed(0)}%, none ${(100 * bins.none / tot).toFixed(0)}% | per 10 s: ${perWin.map((x) => (x ? `${Math.round(100 * x.r / x.n)}` : '-')).join(' ')} | ${(ms / (T / FPS)).toFixed(1)} ms CPU per s`);
}
