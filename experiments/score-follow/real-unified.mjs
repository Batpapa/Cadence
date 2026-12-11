// real.js for the unified front-end bench (2026-12-06): the 7 annotated sessions, each tune with
// the setting the engine voted for, 5 s margins, 4 decoys of the same meter — aligned by the
// app's own followScore (src/session/scoreFollow.ts) on
//   - 'current': FolkFriend's cleaned features (lib/engine.js alignFeaturesOf), penalty 1.2;
//   - 'unified': the recogniser's notes (lib/unifiedFeatures.mjs), at each "another tune"
//     penalty of PENALTIES (the outside model is the aligner's own threshold).
// The decoder's notes are cached (output/unified-notes.json) so a rerun only aligns.
//   node --import ./experiments/score-follow/lib/ts-resolve-unified.mjs experiments/score-follow/real-unified.mjs [session] [max]
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const { alignFeaturesOf, decodeSpan } = require('./lib/engine.js');
const { notesOf, rollOf } = await import('./lib/unifiedFeatures.mjs');
const SF = await import(pathToFileURL(path.resolve(HERE, '../../src/session/scoreFollow.ts')).href);

const ROOT = path.resolve(HERE, '../..');
const FPS = 48000 / 1024, N = 48;
const PENALTIES = (process.env.PENALTIES || '1.2,1.5,2,2.5').split(',').map(Number);
const AUDIO = {
  '20260523_1_matin_Anglade': '20260523_1_matin_Anglade.m4a',
  '20260523_2_aprem_tabac': '20260523_2_aprem_tabac.m4a',
  '20260523_5_auberge_fleurie': '20260523_5_auberge_fleurie.m4a',
  '20240721_tocane_2_chapiteau': '20240721_tocane_2_chapiteau.m4a',
  '1Hour_Trad_Irish_Music_Session_in_Korea': '1Hour Trad Irish Music Session in Korea.mp3',
  'One_of_the_Best_Traditional_Irish_Music_Sessions_Longer_Video': 'One_of_the_Best_Traditional_Irish_Music_Sessions_Longer_Video.mp3',
  '13th_Moon_Gravity_Well_-_Irish_Trad_Session_2024_01_24': '13th Moon Gravity Well - Irish Trad Session 2024.01.24.mp3',
};
const secs = (s) => s.split(':').reduce((a, b) => a * 60 + Number(b), 0);
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const idx = JSON.parse(fs.readFileSync(path.resolve(HERE, '../noise-study/.cache/tune-index.json'), 'utf8'));
const byMeter = new Map();
for (const [id, s] of Object.entries(idx.settings)) (byMeter.get(s.meter) || byMeter.set(s.meter, []).get(s.meter)).push(id);
const CACHE = path.join(HERE, 'output', 'unified-notes.json');
const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};

const filter = process.argv[2] || '';
const maxTunes = Number(process.argv[3] || 1e9);
const out = [];
let msCur = 0, msUni = 0, audioS = 0;
for (const [fixture, audioName] of Object.entries(AUDIO)) {
  if (!fixture.includes(filter)) continue;
  const csv = path.join(ROOT, 'test-fixtures/sessions', fixture + '-timings.csv');
  const winFile = path.join(ROOT, 'test-fixtures/sessions', fixture + '-windows.json');
  const audio = path.join(ROOT, 'test-fixtures/audio', audioName);
  if (!fs.existsSync(csv) || !fs.existsSync(audio)) continue;
  const windows = JSON.parse(fs.readFileSync(winFile, 'utf8'));
  const rows = fs.readFileSync(csv, 'utf8').trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
  let done = 0;
  for (const [a, b, tuneId] of rows) {
    if (done >= maxTunes) break;
    if (!(Number(tuneId) > 0)) continue;
    const start = secs(a), end = secs(b);
    const votes = new Map();
    for (const w of windows) {
      if (w.tWindowEnd <= start || w.tWindowStart >= end) continue;
      for (const c of w.candidates) if (c.tuneId === tuneId) votes.set(c.settingId, (votes.get(c.settingId) || 0) + c.score);
    }
    if (!votes.size) continue;
    const settingId = [...votes.entries()].sort((x, y) => y[1] - x[1])[0][0];
    const setting = idx.settings[settingId];
    if (!setting) continue;
    done++;
    const M = 5, from = Math.max(0, start - M);
    const pcm = decodeSpan(audio, from, end + M - from);
    const frames = Math.floor(pcm.length / 1024);
    audioS += pcm.length / 48000;
    let t0 = performance.now();
    const cur = alignFeaturesOf(pcm);
    msCur += performance.now() - t0;
    const key = `${fixture}|${start}|${end}`;
    if (!cache[key]) {
      t0 = performance.now();
      cache[key] = notesOf(pcm).notes.map((n) => [n.cls, +n.onset.toFixed(4), +n.offset.toFixed(4)]);
      msUni += performance.now() - t0;
    }
    const uni = rollOf(cache[key].map(([cls, onset, offset]) => ({ cls, onset, offset })), frames);
    const score = SF.contourToMidi(setting.contour);
    const pool = (byMeter.get(setting.meter) || []).filter((id) => idx.settings[id].tune_id !== tuneId
      && Math.abs(idx.settings[id].contour.length - score.length) <= score.length * 0.25);
    const decoyIds = [];
    for (let k = 0; k < 4 && pool.length; k++) decoyIds.push(pool[Math.floor(rnd() * pool.length)]);
    const measure = (feats, otherPenalty) => {
      const r = SF.followScore(feats, score, { fps: FPS, otherPenalty });
      if (!r) return null;
      const a0 = from + r.times[0], a1 = from + r.end;
      const covered = Math.max(0, Math.min(a1, end) - Math.max(a0, start)) / (end - start);
      const decoys = decoyIds.map((id) => {
        const d = SF.followScore(feats, SF.contourToMidi(idx.settings[id].contour), { fps: FPS, otherPenalty, bpms: [r.bpm - 10, r.bpm, r.bpm + 10] });
        return d ? { claimed: (d.end - d.times[0]) / (end - start), match: d.match, perFrame: d.perFrame } : { claimed: 0, match: 0, perFrame: -Infinity };
      });
      return {
        covered, startErr: a0 - start, endErr: a1 - end, match: r.match, perFrame: r.perFrame, bpm: r.bpm, transpose: r.transpose,
        decoyClaimed: Math.max(...decoys.map((d) => d.claimed)), decoyMatch: Math.max(...decoys.map((d) => d.match)),
        decoyMatches: decoys.map((d) => d.match), beats: decoys.every((d) => r.perFrame > d.perFrame),
      };
    };
    const row = { fixture, tuneId, settingId, name: (idx.aliases[tuneId] || ['?'])[0], span: end - start, current: measure(cur, 1.2), unified: {} };
    for (const p of PENALTIES) row.unified[p] = measure(uni, p);
    out.push(row);
    const f = (m) => (m ? `${(100 * m.covered).toFixed(0)}% m${(100 * m.match).toFixed(0)} d${(100 * m.decoyClaimed).toFixed(0)}` : '-');
    console.log(`${row.name.slice(0, 24).padEnd(24)} ${String(Math.round(row.span)).padStart(4)}s cur ${f(row.current)} | ${PENALTIES.map((p) => `u${p} ${f(row.unified[p])}`).join(' | ')}`);
  }
  fs.writeFileSync(CACHE, JSON.stringify(cache));
}
fs.writeFileSync(path.join(HERE, 'output', `real-unified${filter ? '-' + filter : ''}.json`), JSON.stringify(out));
console.log(`front-end: current ${(msCur / audioS).toFixed(1)} ms/s, unified (decoder, JS analysis) ${msUni ? (msUni / audioS).toFixed(1) : 'cached'} ms/s over ${audioS.toFixed(0)} s`);
