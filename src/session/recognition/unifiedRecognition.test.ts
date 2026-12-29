import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import init, { TuneSearch } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { addAliases, addSettings, configureForQuery, settingsOf, TuneQuery } from './folkfriendQuery';
import { PlayedPitch } from './playedPitch';
import { UnifiedRecognition, FAST_READ_DELAY_S, type RecognitionOutput, type WindowQuery } from './unifiedRecognition';
import type { RecordingPause } from '../pauses';
import { decodeFile } from '../../../transcriptor/src/unified/index.ts';
import { contourOf } from '../../../transcriptor/src/recognition.ts';
import { resample } from '../../../transcriptor/src/decoder.ts';
import { recomputeDetections } from '../recovery';
import type { Detection, DetectionEvent, WindowResult } from '../model';
import type { TempoReading } from '../liveTempo';

// The recognition on the unified decoder end to end, in Node, as the worker drives it
// (ffWorker.ts): the index search over an index of the sample settings
// (test-fixtures/abc-contour-index-sample.json), a recording of two of them played by harmonic
// tones with silences around, fed live and as a file. What is saved must be the same both ways,
// whatever the chunks: the windows kept, the detections, the novelty their tempo is read in.

const RATE = 48000;
const CONTOUR_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';
const sample = JSON.parse(readFileSync(resolve(__dirname, '../../../test-fixtures/abc-contour-index-sample.json'), 'utf8')) as Record<string, { meter: string; mode: string; contour: string }>;

/** `seconds` of `contour` (one symbol a quaver of `q` s, looped) from `at` s into `out`, harmonic tones. */
function play(out: Float32Array, contour: string, at: number, seconds: number, q: number): void {
  let t = at, i = 0;
  while (t < at + seconds) {
    let j = i;
    while (j < contour.length && contour[j] === contour[i]) j++;
    const pitch = 48 + CONTOUR_CHARS.indexOf(contour[i]!), length = (j - i) * q;
    const f0 = 440 * 2 ** ((pitch - 69) / 12), s = Math.round(t * RATE), n = Math.round(Math.min(length, at + seconds - t) * RATE);
    for (let k = 0; k < n && s + k < out.length; k++) {
      const x = k / RATE, env = Math.min(1, x / 0.005, (length - x) / 0.01);
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * h * f0 * x) / h;
      out[s + k] += 0.2 * env * v;
    }
    t += length;
    i = j >= contour.length ? 0 : j;
  }
}

/** 3 s of room noise, tune 1 for 36 s, 8 s of noise, tune 39 for 36 s, 6 s of noise. */
function session(): Float32Array {
  const out = new Float32Array(89 * RATE);
  let seed = 11;
  for (let i = 0; i < out.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; out[i] = 0.002 * (seed / 0x7fffffff - 0.5); }
  play(out, sample['1']!.contour, 3, 36, 0.13);
  play(out, sample['39']!.contour, 47, 36, 0.15);
  return out;
}

let query: TuneQuery;

beforeAll(async () => {
  await init(readFileSync(resolve(__dirname, '../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm')));
  const search = new TuneSearch();
  configureForQuery(search);
  const settings: Record<string, unknown> = {}, aliases: Record<string, string[]> = {};
  for (const [id, s] of Object.entries(sample)) {
    settings[id] = { tune_id: id, meter: s.meter, mode: s.mode, abc: '', dance: s.meter === '6/8' ? 'jig' : 'reel', contour: s.contour };
    aliases[id] = [`tune ${id}`];
  }
  addSettings(search, settings);
  addAliases(search, aliases);
  search.finish();
  const pp = new PlayedPitch(t => settingsOf<{ contour: string }>(search, t).map(([id, s]) => [id, s.contour] as [string, string]));
  query = new TuneQuery(search, pp);
});

interface Run {
  /** The list the page would hold at the end. */
  detections: Detection[];
  kept: WindowResult[];
  shown: WindowResult[];
  novelty: number[];
  readings: TempoReading[];
  /** The windows' notes made into ABC (WindowQuery.abcOf): only for the windows told to `window`. */
  abcs: number;
  /** Seconds heard when each window was told to `window`. */
  toldAt: number[];
  rec: UnifiedRecognition;
  /** The events the page received, with the seconds heard then. */
  events: [number, DetectionEvent][];
}

/** The detections' list as the page keeps it (detectionState.ts applies the events by id). */
class List {
  readonly byId = new Map<string, Detection>();
  apply(events: readonly DetectionEvent[]): void {
    for (const e of events) {
      if (e.type === 'retract') this.byId.delete(e.id);
      else this.byId.set(e.detection.id, e.detection);
    }
  }
}

/** `pcm` (at `rate`) through the recognition, in chunks of `size` samples (0: random sizes up to 20 000);
 *  `pause`: one the recording had; `trackers`: the index gives its settings' contours (live, the tune trackers' look at the screen). */
function run(pcm: Float32Array, live: boolean, size: number, seed0 = 3, rate = RATE, trackers = false, pause?: RecordingPause): Run {
  const list = new List(), kept: WindowResult[] = [], shown: WindowResult[] = [], novelty: number[] = [], readings: TempoReading[] = [], toldAt: number[] = [];
  let abcs = 0;
  const counted: WindowQuery = {
    query: (c, t) => query.query(c, t),
    shortlist: (c, ids, t) => query.shortlist(c, ids, t),
    abcOf: c => { abcs++; return query.abcOf(c); },
    ...(trackers ? { contourOf: (_tuneId: string, settingId: string) => sample[settingId]?.contour ?? null } : {}),
  };
  const events: [number, DetectionEvent][] = [];
  const out: RecognitionOutput = {
    window: r => { shown.push(r); toldAt.push(rec.heard); },
    kept: (r, k) => {
      expect(k).toBe(kept.length);
      // (the window shown is the window kept: one reading, one segmenter)
      expect(r).toBe(shown[k]);
      kept.push(r);
    },
    events: es => { for (const e of es) events.push([rec.heard, e]); list.apply(es); },
    tempo: r => readings.push(r),
    novelty: (v, at) => { for (let i = 0; i < v.length; i++) novelty[at + i] = v[i]!; },
  };
  const rec = new UnifiedRecognition({ rate, live, query: counted, hopS: 5, windowS: 10, tempo: true, out, ...(pause && !live ? { pauses: [pause] } : {}) });
  let i = 0, seed = seed0, told = !live || !pause;
  while (i < pcm.length) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    // (live, the pause is told when it ends)
    if (!told && i >= pause!.at * rate) { told = true; rec.pausedAt(pause!); }
    const n = Math.min(pcm.length - i, size || 1 + (seed % 20000), told ? Infinity : pause!.at * rate - i);
    rec.push(pcm.slice(i, i + n));
    i += n;
  }
  list.apply(rec.finish());
  const detections = [...list.byId.values()].sort((a, b) => a.start - b.start);
  return { detections, kept, shown, novelty, readings, abcs, toldAt, rec, events };
}

const strip = (ds: Detection[]) => ds.map(({ id: _id, ...d }) => d);

describe('the recognition on the unified decoder', () => {
  const pcm = session();
  let fileRun: Run;

  it('from a file: the two tunes named, in their places', { timeout: 300_000 }, () => {
    fileRun = run(pcm, false, 5 * RATE);
    const named = fileRun.detections.map(d => [d.tuneId, Math.round(d.start), Math.round(d.end ?? -1)]);
    expect(fileRun.detections.map(d => d.tuneId)).toEqual(['1', '39']);
    expect(fileRun.detections.every(d => d.finalized && d.end !== null)).toBe(true);
    const [a, b] = fileRun.detections;
    expect(a!.start).toBeLessThan(15);
    expect(b!.start).toBeGreaterThan(30);
    expect(b!.start).toBeLessThan(60);
    // the grid: windows ending at 10, 15, ... and the last seconds in a window of their own
    expect(fileRun.kept.map(w => w.tWindowEnd)).toEqual([...Array.from({ length: 16 }, (_, k) => 10 + 5 * k), 89]);
    // a tempo on the tunes, from the settled notes' roll
    expect(fileRun.novelty.length).toBe(Math.floor((89 * RATE) / 1024));
    expect(fileRun.readings.some(r => r.state === 'pulse')).toBe(true);
    expect(named.length).toBe(2);
    expect(fileRun.abcs).toBe(fileRun.shown.filter(w => w.debug?.contour).length);
  });

  it('from a file, in other chunks: the same', { timeout: 300_000 }, () => {
    const other = run(pcm, false, 0, 9);
    expect(other.kept).toEqual(fileRun.kept);
    expect(strip(other.detections)).toEqual(strip(fileRun.detections));
    expect(other.novelty).toEqual(fileRun.novelty);
    expect(other.readings).toEqual(fileRun.readings);
  });

  it('live: each window read FAST_READ_DELAY_S after its end, shown and kept alike — exactly the import', { timeout: 300_000 }, () => {
    const live = run(pcm, true, 0, 5);
    // what is kept, and what the page holds at the end: the import's, to the bit
    expect(live.kept).toEqual(fileRun.kept);
    expect(strip(live.detections)).toEqual(strip(fileRun.detections));
    expect(live.novelty).toEqual(fileRun.novelty);
    // the tunes named while they were played, from the segmenter's events as they came
    const firstNamed = (tune: string) => live.events.find(([, e]) => e.type !== 'retract' && e.detection.tuneId === tune)?.[0] ?? Infinity;
    expect(firstNamed('1')).toBeLessThan(39);
    expect(firstNamed('39')).toBeGreaterThan(47);
    expect(firstNamed('39')).toBeLessThan(83);
    // the tempo shown live comes from the decoder's own BPM feed
    expect(live.readings.length).toBeGreaterThan(70);
    // each window read at its own sample, FAST_READ_DELAY_S after its end (the last seconds' at the stop)
    live.kept.slice(0, -1).forEach((w, j) => expect(live.toldAt[j]! - w.tWindowEnd).toBeCloseTo(FAST_READ_DELAY_S, 9));
    // nothing left over
    expect(live.rec.held()['tunings']).toBe(0);
    // a crash recovery replays the windows kept (recovery.ts): the same tunes over the same stretches
    const bounds = (ds: Detection[]) => ds.map(d => [d.tuneId, d.start, d.end, d.finalized]);
    expect(bounds(recomputeDetections([...live.kept], 5))).toEqual(bounds(fileRun.detections));
  });

  it('a long pause inside a tune: two detections, live, from the file and in a recovery alike', { timeout: 300_000 }, () => {
    const pause = { at: 20, lengthS: 600 };
    const bounds = (ds: Detection[]) => ds.map(d => [d.tuneId, d.start, d.end]);
    const file = run(pcm, false, 0, 9, RATE, false, pause);
    const live = run(pcm, true, 0, 5, RATE, false, pause);
    expect(file.detections.map(d => d.tuneId)).toEqual(['1', '1', '39']);
    expect(file.detections[0]!.end).toBe(20);
    expect(file.detections[1]!.start).toBe(20);
    expect(live.kept).toEqual(file.kept);
    expect(strip(live.detections)).toEqual(strip(file.detections));
    expect(bounds(recomputeDetections([...live.kept], 5, [], [pause]))).toEqual(bounds(file.detections));
  });

  it('live with the tune trackers: the screen names the tunes, what is kept is still the import', { timeout: 300_000 }, () => {
    const plain = run(pcm, true, 0, 5);
    const tracked = run(pcm, true, 0, 5, RATE, true);
    // the trackers followed the shortlisted tunes...
    expect(tracked.rec.held()['followers']).toBeGreaterThan(0);
    expect(plain.rec.held()['followers']).toBe(0);
    // ... and never reach what is kept, nor the list at the end
    expect(tracked.kept).toEqual(fileRun.kept);
    expect(strip(tracked.detections)).toEqual(strip(fileRun.detections));
    // the screen named each tune while it was played, no later than without them by more than a
    // few seconds (a name waits for the trackers to rank its tune first), and named nothing else
    const firstNamed = (r: Run, tune: string) => r.events.find(([, e]) => e.type !== 'retract' && e.detection.tuneId === tune)?.[0] ?? Infinity;
    for (const [tune, from, to] of [['1', 3, 39], ['39', 47, 83]] as const) {
      const t = firstNamed(tracked, tune);
      expect(t).toBeGreaterThan(from);
      expect(t).toBeLessThan(to);
      expect(t).toBeLessThanOrEqual(firstNamed(plain, tune) + 3);
    }
    const names = new Set(tracked.events.flatMap(([, e]) => (e.type === 'retract' ? [] : [e.detection.tuneId])));
    expect([...names].sort()).toEqual(['1', '39']);
  });

  it('live and from a file at another rate (44.1 kHz): the same windows, read at the same samples', { timeout: 300_000 }, () => {
    const at44 = resample(pcm, RATE, 44100);
    const file = run(at44, false, 7 * 44100, 3, 44100), live = run(at44, true, 0, 11, 44100);
    expect(live.kept).toEqual(file.kept);
    expect(strip(live.detections)).toEqual(strip(file.detections));
    expect(file.detections.map(d => d.tuneId)).toEqual(['1', '39']);
  });

  it('the last seconds\' window reads every note of its 10 s, wherever the recording ends', { timeout: 300_000 }, () => {
    // 86 s: the grid's last window ends at 85, the last seconds' at 86 over [76, 86] — whose notes
    // ending before 79 a window store once trimmed after the window ending at 85 (2026-12-08 review)
    const cut = pcm.slice(0, 86 * RATE);
    const kept: WindowResult[] = [];
    const none: WindowQuery = { query: () => [], shortlist: () => [], abcOf: () => null };
    const rec = new UnifiedRecognition({ rate: RATE, live: false, query: none, hopS: 5, windowS: 10, out: { kept: r => kept.push(r) } });
    for (let i = 0; i < cut.length; i += 5 * RATE) rec.push(cut.slice(i, i + 5 * RATE));
    rec.finish();
    const last = kept[kept.length - 1]!;
    expect([last.tWindowStart, last.tWindowEnd]).toEqual([76, 86]);
    // the window as the whole recording's notes give it (p0/query.mjs windowNotes over the notes
    // overlapping it: each to the next onset at most 0.25 s past its end, the last to its own end)
    const t0 = 76, T = 86, FPS = RATE / 1024, out: [number, number, number][] = [];
    const notes = decodeFile(cut, RATE).notes.filter(n => n.offset > t0 && n.onset < T);
    notes.forEach((n, i) => {
      const next = i + 1 < notes.length ? notes[i + 1]!.onset : n.offset;
      const end = Math.max(n.offset, Math.min(next, n.offset + 0.25));
      const a = Math.max(n.onset, t0), b = Math.min(end, T);
      if (b > a) out.push([n.cls, (b - a) * FPS, n.power]);
    });
    // (there are notes in what used to be lost)
    expect(notes.some(n => n.offset > t0 && n.offset <= 79)).toBe(true);
    expect(last.debug?.contour).toBe(contourOf(out) || null);
  });
});
