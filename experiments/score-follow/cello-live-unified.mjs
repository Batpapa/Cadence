// Clément's cello jig (version 46560, an octave below) under the Play-along, current
// (take_features) against the unified front-end live (lib/unifiedFeatures.mjs unifiedLive: the
// recogniser's decoder on the last W s every S frames). Causal: the frame t labelled with audio up
// to t + D (D = delay + step - 1 frames) is fed D frames late and the follower told (latencyFrames
// = D), the cursor carrying it to now + H. Truth: the offline alignment (truth json).
//   node experiments/score-follow/cello-live-unified.mjs <audio> <truth.json>
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const { featuresOf, decodeSpan } = require(path.join(here, 'lib/engine.js'));
const { LiveFollower, LiveCursor } = await import(pathToFileURL(path.join(here, 'lib/liveFollow-octave.ts')).href);
const { unifiedLive } = await import(pathToFileURL(path.join(here, 'lib/unifiedFeatures.mjs')).href);
const [audio, truthFile] = process.argv.slice(2);
const truth = JSON.parse(fs.readFileSync(truthFile, 'utf8'));
const FPS = 48000 / 1024, N = 48, H = 0.15;
const pcm = decodeSpan(audio, 0, 90);
const T = Math.floor(pcm.length / 1024);
const levels = new Float64Array(T);
for (let t = 0; t < T; t++) { let s = 0; for (let i = 0; i < 1024; i++) { const v = pcm[t * 1024 + i] ?? 0; s += v * v; } levels[t] = s / 1024; }
const at = (t) => {
  const { times, indices } = truth;
  if (t < times[0] || t >= truth.end) return null;
  let k = 0; while (k + 1 < times.length && times[k + 1] <= t) k++;
  const next = k + 1 < times.length ? times[k + 1] : truth.end;
  return indices[k] + (t - times[k]) / (next - times[k]);
};
const runs = [['current', featuresOf(pcm), 0, 0]];
for (const [W, S, del] of [[4, 4, 2], [4, 4, 4], [4, 4, 8], [2, 4, 4], [3, 8, 4]]) {
  const { feats, ms } = unifiedLive(pcm, { window: W, step: S, delay: del });
  runs.push([`unified W${W} S${S} d${del}`, feats, del + S - 1, ms]);
}
for (const [label, feats, D, msFront] of runs) {
  const f = new LiveFollower(truth.score, { fps: FPS, latencyFrames: D });
  const cursor = new LiveCursor(truth.score.length);
  const bins = { right: 0, near: 0, wrong: 0, none: 0 }, perWin = [];
  const zero = new Float32Array(N);
  const t0 = performance.now();
  for (let u = 0; u < T; u++) {
    const t = u - D;
    const frame = t >= 0 ? feats.subarray(t * N, (t + 1) * N) : zero;
    cursor.update(f.push(frame, t >= 0 ? levels[t] : 0));
    const now = (u + 1) / FPS + H, q = at(now);
    if (q === null) continue;
    const shown = cursor.position(now);
    const w = Math.floor(now / 10); perWin[w] ??= { r: 0, n: 0 }; perWin[w].n++;
    if (shown === null) { bins.none++; continue; }
    const d = Math.abs(shown - q) % truth.score.length, gap = Math.min(d, truth.score.length - d);
    if (gap <= 1) { bins.right++; perWin[w].r++; } else if (gap <= 4) bins.near++; else bins.wrong++;
  }
  const ms = performance.now() - t0;
  const tot = Object.values(bins).reduce((a, b) => a + b, 0);
  console.log(`${label.padEnd(22)} latency ${String(D).padStart(2)} fr  right ${(100 * bins.right / tot).toFixed(0)}%, near ${(100 * bins.near / tot).toFixed(0)}%, wrong ${(100 * bins.wrong / tot).toFixed(0)}%, none ${(100 * bins.none / tot).toFixed(0)}% | per 10 s: ${perWin.map((x) => (x ? `${Math.round(100 * x.r / x.n)}` : '-')).join(' ')} | follower ${(ms / (T / FPS)).toFixed(1)} + front-end ${(msFront / (T / FPS)).toFixed(0)} ms CPU per s`);
}
