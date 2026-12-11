import { describe, it, expect, beforeAll } from 'vitest';
import { synthSignal, SYNTH_RATE, SYNTH_LAYOUT } from '../../../transcriptor/src/unified/test/synthSignal.ts';
import { decodeFile, syncRoll } from '../../../transcriptor/src/unified/index.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import init from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { MATCH_GOOD } from '../scoreFollow';
import { followScore } from './followScore';
import { Novelty, tempoInside, insideRate } from '../liveTempo';
import { notesOfPcm, notesScanner, rollOf, locate, TempoNovelty, SYNC_FPS, LOCATE_WRONG_SHARE, type SyncNote } from './syncNotes';

// The audio sync's notes (syncNotes.ts) on the unified decoder's synthetic test signal: a reel in D
// from 3 s to 22.2 s, a pause, a jig in G from 27 s to 50.04 s over a drone, noise to 60 s.

// The two tunes as written in synthSignal.ts ([MIDI, quavers]), one MIDI pitch per quaver: the
// contour a score gives the aligner, repeats unfolded.
const REEL_A = [[74, 1], [69, 1], [66, 1], [69, 1], [74, 1], [76, 1], [78, 1], [76, 1], [74, 1], [71, 1], [69, 1], [66, 1], [64, 1], [66, 1], [67, 1], [69, 1],
  [74, 1], [69, 1], [66, 1], [69, 1], [74, 1], [76, 1], [78, 1], [81, 1], [79, 1], [78, 1], [76, 1], [74, 1], [76, 2], [74, 1], [74, 1]];
const REEL_B = [[78, 1], [79, 1], [81, 1], [78, 1], [79, 1], [78, 1], [76, 1], [74, 1], [76, 1], [78, 1], [79, 1], [76, 1], [74, 1], [73, 1], [71, 1], [69, 1],
  [78, 1], [79, 1], [81, 2], [79, 1], [78, 1], [76, 1], [74, 1], [71, 1], [73, 1], [74, 1], [76, 1], [74, 2], [73, 1], [74, 1]];
const JIG_A = [[67, 1], [71, 1], [74, 1], [74, 1], [71, 1], [74, 1], [72, 1], [76, 1], [74, 1], [72, 1], [71, 1], [69, 1],
  [67, 1], [71, 1], [74, 1], [79, 1], [78, 1], [76, 1], [74, 1], [71, 1], [69, 1], [67, 2], [67, 1]];
const JIG_B = [[79, 1], [78, 1], [79, 1], [81, 1], [79, 1], [78, 1], [76, 1], [74, 1], [72, 1], [71, 1], [72, 1], [74, 1],
  [79, 1], [78, 1], [79, 1], [81, 1], [83, 1], [81, 1], [79, 1], [74, 1], [71, 1], [67, 1], [69, 1], [71, 1]];
const contour = (...parts: number[][][]) => parts.flatMap(p => p.flatMap(([m, q]) => Array<number>(q!).fill(m!)));
const REEL = contour(REEL_A, REEL_A, REEL_B, REEL_B);
const JIG = contour(JIG_A, JIG_A, JIG_B, JIG_B);

const REEL_END = SYNTH_LAYOUT.pause[0]!;
const JIG_START = SYNTH_LAYOUT.tuneB.start;
const JIG_END = JIG_START + 6 * 24 * SYNTH_LAYOUT.tuneB.quaver;

let pcm: Float32Array;
let notes: SyncNote[];
beforeAll(async () => {
  // the alignment (followScore, locate) runs in the WebAssembly module
  await init(readFileSync(resolve(__dirname, '../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm')));
  pcm = synthSignal();
  notes = notesOfPcm(pcm, SYNTH_RATE);
});

describe('the audio sync\'s notes', () => {
  it('are a file\'s notes, whatever the chunks they are fed in', () => {
    // (the first 30 s: two decodings of the whole would double the test's time)
    const part = pcm.subarray(0, 30 * SYNTH_RATE);
    const want = decodeFile(part, SYNTH_RATE, { opinion: false }).notes.map(n => [n.cls, n.onset, n.offset]);
    expect(notesOfPcm(part, SYNTH_RATE).map(n => [n.cls, n.onset, n.offset])).toEqual(want);
    const s = notesScanner(SYNTH_RATE);
    for (let i = 0; i < part.length; i += 12_345) s.push(part.subarray(i, Math.min(part.length, i + 12_345)));
    expect(s.finish().map(n => [n.cls, n.onset, n.offset])).toEqual(want);
  }, 60_000);

  it('hear both tunes and little in the silences', () => {
    expect(notes.length).toBeGreaterThan(200);
    const within = (a: number, b: number) => notes.filter(n => n.onset >= a && n.onset < b).length;
    expect(within(0, 2.5)).toBeLessThanOrEqual(2);
    expect(within(51, 60)).toBeLessThanOrEqual(5);
  });

  it('are written as the followers\' roll, from any instant of the recording', () => {
    expect(rollOf(notes, 0, 60)).toEqual(syncRoll(notes, Math.floor(60 * SYNC_FPS)));
    // A span: frame 0 at its start, the notes clipped to it — the whole roll's frames from there,
    // but where a note's edge falls on a half frame (rounded either way once shifted).
    const at = 640 / SYNC_FPS;
    const span = rollOf(notes, at, 20);
    const whole = syncRoll(notes, Math.floor(60 * SYNC_FPS));
    expect(span.length).toBe(Math.floor(20 * SYNC_FPS) * 48);
    let same = 0;
    for (let i = 0; i < span.length; i++) if (span[i] === whole[640 * 48 + i]) same++;
    expect(same / span.length).toBeGreaterThan(0.995);
  });
});

describe('aligning a score on the notes', () => {
  it('follows the reel over its playing, in its key', () => {
    const r = followScore(rollOf(notes, 0, 60), REEL, { fps: SYNC_FPS })!;
    expect(r).not.toBeNull();
    expect(r.transpose).toBe(0);
    expect(Math.abs(r.times[0]! - SYNTH_LAYOUT.tuneA.start)).toBeLessThan(0.5);
    expect(Math.abs(r.end - REEL_END)).toBeLessThan(0.5);
    expect(r.match).toBeGreaterThanOrEqual(MATCH_GOOD);
  }, 30_000);

  it('follows the jig on a passage cut round it, in passage time', () => {
    // Played A A B B A B: the score's pass (A A B B) then its first part again — the second B is
    // not the score's next part (A), where the alignment stops.
    const from = JIG_START - 3;
    const r = followScore(rollOf(notes, from, JIG_END + 3 - from), JIG, { fps: SYNC_FPS })!;
    expect(r).not.toBeNull();
    expect(Math.abs(from + r.times[0]! - JIG_START)).toBeLessThan(0.5);
    expect(Math.abs(from + r.end - (JIG_START + 5 * 24 * SYNTH_LAYOUT.tuneB.quaver))).toBeLessThan(0.5);
    expect(r.match).toBeGreaterThanOrEqual(MATCH_GOOD);
  }, 30_000);
});

describe('locate', () => {
  it('finds each tune\'s stretch, with the margins, within the recording', () => {
    expect(LOCATE_WRONG_SHARE).toBe(0.75);
    const jig = locate(notes, 60, JIG, () => {})!;
    expect(jig).not.toBeNull();
    expect(jig.from).toBeLessThanOrEqual(JIG_START);
    expect(jig.from).toBeGreaterThan(JIG_START - 16);
    expect(jig.to).toBeGreaterThanOrEqual(JIG_START + 5 * 24 * SYNTH_LAYOUT.tuneB.quaver);
    expect(jig.to).toBeLessThanOrEqual(60);
    const reel = locate(notes, 60, REEL, () => {})!;
    expect(reel).not.toBeNull();
    expect(reel.from).toBe(0);
    expect(reel.to).toBeGreaterThanOrEqual(REEL_END - 0.5);
    expect(reel.to).toBeLessThan(JIG_START + 16);
  }, 30_000);

  it('finds nothing where nothing was played', () => {
    expect(locate([], 600, REEL, () => {})).toBeNull();
  });
});

describe('a detection\'s tempo curve (TempoNovelty)', () => {
  it('gives, fed as the notes settle, the novelty of the whole roll at once', () => {
    const frames = Math.floor(60 * SYNC_FPS);
    const whole = new Novelty().of(syncRoll(notes, frames, { gap: 1 }));
    const tempo = new TempoNovelty(frames);
    const parts: Float32Array[] = [];
    for (let k = 10; k <= notes.length; k += 37) { const v = tempo.feed(notes.slice(0, k)); if (v) parts.push(v); }
    parts.push(tempo.feed(notes, true)!);
    const got = new Float32Array(frames);
    let at = 0;
    for (const p of parts) { got.set(p, at); at += p.length; }
    expect(at).toBe(frames);
    expect(got).toEqual(whole);
  });

  it('reads the reel\'s quaver rate from a stretch decoded alone', () => {
    // as the worker does: the stretch decoded on its own, its notes from its start
    const from = SYNTH_LAYOUT.tuneA.start - 1, to = SYNTH_LAYOUT.pause[0]!;
    const span = notesOfPcm(pcm.subarray(from * SYNTH_RATE, to * SYNTH_RATE), SYNTH_RATE);
    const values = new TempoNovelty(Math.floor((to - from) * SYNC_FPS)).feed(span, true)!;
    const inside = insideRate(tempoInside(values, SYNC_FPS, from, from, to))!;
    expect(Math.abs(inside.rate * SYNTH_LAYOUT.tuneA.quaver - 1)).toBeLessThan(0.04);
  }, 30_000);
});
