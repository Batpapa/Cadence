// Bounds bench, step one, for the unified front-end bench (2026-12-06): a copy of
// recognition-research/bounds/align.test.ts (08-11) — every production detection of the seven
// annotated sessions, aligned as the app aligns it (both scores, the better perFrame, key search)
// with the 15 s margins — on
//   - 'cur': FolkFriend's cleaned features (as the app);
//   - 'u<p>': the recogniser's notes (lib/unifiedFeatures.mjs), "another tune" penalty p.
// The decoder's notes are cached per span (output/bounds-unified-notes.json).
//   (PowerShell, from C:\Perso\IrishMusicExperiments\Cadence)
//   npx vitest run --config experiments/score-follow/vitest-unified.config.mjs bounds-align
import { it, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { IncrementalViterbiSegmenter } from '../../src/session/recognition/viterbiSegmenter';
import { DetectionTracker } from '../../src/session/detectionState';
import { SESSIONS, loadWindows } from '../ranking-study/pipeline';
import { contourToMidi, withPickup, type FollowResult } from '../../src/session/scoreFollow';
import { followScore } from '../../src/session/recognition/followScore';
import init from '../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { passGeometry, alignmentPlan } from '../../src/session/boundSuggest';
// @ts-ignore
import { notesOf, rollOf } from './lib/unifiedFeatures.mjs';

const require = createRequire(import.meta.url);
const CAD = 'C:/Perso/IrishMusicExperiments/Cadence';
const OUT = `${CAD}/experiments/score-follow/output`;
const { alignFeaturesOf, decodeSpan } = require(`${CAD}/experiments/score-follow/lib/engine`);
const ffmpegPath = require(`${CAD}/node_modules/ffmpeg-static`);
const idx = JSON.parse(fs.readFileSync(`${CAD}/experiments/noise-study/.cache/tune-index.json`, 'utf8'));
const drawn = JSON.parse(fs.readFileSync(`${CAD}/experiments/score-follow/output/drawn-contours.json`, 'utf8'));
const AUDIO: Record<string, string> = {
  '20260523_1_matin_Anglade': '20260523_1_matin_Anglade.m4a',
  '20260523_2_aprem_tabac': '20260523_2_aprem_tabac.m4a',
  '20260523_5_auberge_fleurie': '20260523_5_auberge_fleurie.m4a',
  '20240721_tocane_2_chapiteau': '20240721_tocane_2_chapiteau.m4a',
  '1Hour_Trad_Irish_Music_Session_in_Korea': '1Hour Trad Irish Music Session in Korea.mp3',
  'One_of_the_Best_Traditional_Irish_Music_Sessions_Longer_Video': 'One_of_the_Best_Traditional_Irish_Music_Sessions_Longer_Video.mp3',
  '13th_Moon_Gravity_Well_-_Irish_Trad_Session_2024_01_24': '13th Moon Gravity Well - Irish Trad Session 2024.01.24.mp3',
};
const FPS = 48000 / 1024;
// followScore's programme runs in the WebAssembly module since 2026-12-11
beforeAll(async () => { await init(fs.readFileSync(`${CAD}/vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm`)); });
const PENALTIES = (process.env.PENALTIES || '1.2,1.3,1.4,1.5').split(',').map(Number);

function durationOf(file: string): number {
  const r = spawnSync(ffmpegPath, ['-i', file], { encoding: 'utf8' });
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(r.stderr);
  if (!m) throw new Error('no duration for ' + file);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function followBoth(feats: Float32Array, settingId: string, otherPenalty: number): FollowResult | null {
  const s = idx.settings[settingId];
  const scores = [drawn[settingId], s && contourToMidi(s.contour)].filter((x: unknown) => Array.isArray(x) && (x as number[]).length >= 2) as number[][];
  let best: FollowResult | null = null;
  for (const sc of scores) {
    const r = followScore(feats, sc, { fps: FPS, otherPenalty });
    if (r && (!best || r.perFrame > best.perFrame)) best = r;
  }
  return best;
}

it('bounds-align', () => {
  const file = `${OUT}/bounds-aligned-unified.json`;
  const cacheFile = `${OUT}/bounds-unified-notes.json`;
  const out: Record<string, any> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cache: Record<string, [number, number, number][]> = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  for (const s of SESSIONS) {
    if (out[s]?.done) continue;
    const t0 = performance.now();
    const audio = `${CAD}/test-fixtures/audio/${AUDIO[s]}`;
    const duration = durationOf(audio);
    const seg = new IncrementalViterbiSegmenter(5);
    const tr = new DetectionTracker();
    tr.apply(seg.feedAll(loadWindows(s)));
    tr.finish(seg.finalize());
    const jobs: any[] = [];
    for (let list = tr.toAlign(); list.length > 0; list = tr.toAlign()) {
      for (const j of list) {
        const span = alignmentPlan(j.start, j.end, duration)[0]!;
        const pcm: Float32Array = decodeSpan(audio, span.from, span.to - span.from);
        const frames = Math.floor(pcm.length / 1024);
        const job: any = { ...j, span, by: {} };
        const cur = followBoth(alignFeaturesOf(pcm), j.settingId, 1.2);
        job.by.cur = { g: cur && passGeometry(withPickup(cur, j.meter), span.from), perFrame: cur?.perFrame ?? null };
        const key = `${s}|${span.from.toFixed(3)}|${span.to.toFixed(3)}`;
        if (!cache[key]) cache[key] = notesOf(pcm).notes.map((n: any) => [n.cls, +n.onset.toFixed(4), +n.offset.toFixed(4)]);
        const uni = rollOf(cache[key]!.map(([cls, onset, offset]) => ({ cls, onset, offset })), frames);
        for (const p of PENALTIES) {
          const r = followBoth(uni, j.settingId, p);
          job.by[`u${p}`] = { g: r && passGeometry(withPickup(r, j.meter), span.from), perFrame: r?.perFrame ?? null };
        }
        jobs.push(job);
        tr.setSuggestion(j.key, null);
      }
    }
    out[s] = { duration, jobs, done: true };
    fs.writeFileSync(file, JSON.stringify(out));
    fs.writeFileSync(cacheFile, JSON.stringify(cache));
    console.log(s, `${jobs.length} aligned, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }
});
