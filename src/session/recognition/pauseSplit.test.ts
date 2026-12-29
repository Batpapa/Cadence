import { describe, expect, it } from 'vitest';
import { pauseEdges } from './pauseSplit';
import { knownPauses, type RecordingPause } from '../pauses';
import { IncrementalViterbiSegmenter } from './viterbiSegmenter';
import { DETECTION_TEMPORAL_CONFIG } from './detectionTemporalConfig';
import { recomputeDetections } from '../recovery';
import type { Detection, DetectionEvent, WindowResult } from '../model';

// The pauses of a recording, with the shipped configuration: the same tune on
// either side of one is one detection under 50 s in all, two from there on.

const HOP = 5, WINDOW = 10;
/** A window every 5 s: each letter the tune it names clearly, '.' nothing. */
const windows = (tunes: string): WindowResult[] => [...tunes].map((c, i) => ({
  tWindowStart: i * HOP, tWindowEnd: i * HOP + WINDOW, empty: c === '.',
  candidates: c === '.' ? [] : [
    { tuneId: c, settingId: `s${c}`, title: c, dance: 'reel', meter: '4/4', score: 0.9 },
    ...['x', 'y', 'z'].map((id, k) => ({ tuneId: id, settingId: `s${id}`, title: id, dance: 'jig', meter: '6/8', score: 0.4 - k * 0.02 })),
  ],
}));

function apply(list: Map<string, Detection>, events: DetectionEvent[]): void {
  for (const e of events) if (e.type === 'retract') list.delete(e.id); else list.set(e.detection.id, e.detection);
}
const rows = (ds: Iterable<Detection>) => [...ds].sort((a, b) => a.start - b.start).map(d => [d.tuneId, d.start, d.end]);
/** All at once, the pauses known from the start: a re-analysis. */
const read = (ws: WindowResult[], pauses: RecordingPause[]) => rows(recomputeDetections(ws, HOP, [], pauses));
/** A window at a time, each pause told once it is over: the live. */
function live(ws: WindowResult[], pauses: RecordingPause[]) {
  const seg = new IncrementalViterbiSegmenter(HOP), list = new Map<string, Detection>();
  const left = [...pauses];
  for (const w of ws) {
    while (left.length && w.tWindowEnd > left[0]!.at) seg.addPause(left.shift()!);
    apply(list, seg.step(w));
  }
  apply(list, seg.finalize());
  return { rows: rows(list.values()), list: [...list.values()] };
}

describe('the pauses of a recording', () => {
  const A20 = windows('A'.repeat(20)); // 105 s of A

  it('the same tune after a pause of 50 s or more: two detections, cut at the pause', () => {
    expect(read(A20, [{ at: 50, lengthS: 50 }])).toEqual([['A', 0, 50], ['A', 50, 105]]);
    expect(read(A20, [{ at: 52, lengthS: 1800 }])).toEqual([['A', 0, 52], ['A', 52, 105]]);
  });

  it('under 50 s: one, as before', () => {
    const one = [['A', 0, 105]];
    expect(read(A20, [])).toEqual(one);
    expect(read(A20, [{ at: 50, lengthS: 10 }])).toEqual(one);
    expect(read(A20, [{ at: 50, lengthS: 49.9 }])).toEqual(one);
  });

  it('the blanks on either side of the pause count with it', () => {
    // 5 windows without a tune: joined without a pause, or with a short one...
    const ws = windows('A'.repeat(8) + '.....' + 'A'.repeat(8));
    expect(read(ws, [])).toHaveLength(1);
    expect(read(ws, [{ at: 55, lengthS: 20 }])).toHaveLength(1);
    // ...not with 30 s, though neither the blank nor the pause reaches 50 s
    expect(read(ws, [{ at: 55, lengthS: 30 }])).toHaveLength(2);
  });

  it('a pause elsewhere changes nothing', () => {
    const ws = windows('A'.repeat(10) + '.....' + 'A'.repeat(10) + 'B'.repeat(10));
    const without = read(ws, []);
    expect(without.map(r => r[0])).toEqual(['A', 'B']);
    // before the tune, or once it is over
    expect(read(ws, [{ at: 0, lengthS: 600 }])).toEqual(without);
    expect(read(ws, [{ at: 160, lengthS: 600 }]).filter(r => r[0] === 'A')).toEqual(without.filter(r => r[0] === 'A'));
  });

  it('two pauses with next to nothing between them are one', () => {
    expect(read(A20, [{ at: 50, lengthS: 30 }, { at: 54, lengthS: 30 }])).toEqual([['A', 0, 50], ['A', 54, 105]]);
    // far apart, each is its own
    expect(read(A20, [{ at: 30, lengthS: 30 }, { at: 70, lengthS: 30 }])).toHaveLength(1);
  });

  it('three parts for two long pauses', () => {
    expect(read(windows('A'.repeat(30)), [{ at: 50, lengthS: 60 }, { at: 100, lengthS: 60 }]))
      .toEqual([['A', 0, 50], ['A', 50, 100], ['A', 100, 155]]);
  });

  it('a tune the decoder only holds on to after the pause is not one more detection', () => {
    // one window after the pause still names A, then B
    const ws = windows('A'.repeat(11) + 'B'.repeat(10));
    expect(read(ws, [{ at: 50, lengthS: 600 }]).map(r => r[0])).toEqual(['A', 'B']);
  });

  it('a tune heard on one side only does not reach over a long pause', () => {
    const ws = windows('A'.repeat(10) + 'B'.repeat(10)); // from A to B at 52.5 s
    expect(read(ws, [])).toEqual([['A', 0, 52.5], ['B', 52.5, 105]]);
    expect(read(ws, [{ at: 51, lengthS: 600 }])).toEqual([['A', 0, 51], ['B', 52.5, 105]]);
    expect(read(ws, [{ at: 57, lengthS: 600 }])).toEqual([['A', 0, 52.5], ['B', 57, 105]]);
    expect(read(ws, [{ at: 57, lengthS: 30 }])).toEqual(read(ws, []));
  });

  it('live, the pause told when it ends: what a re-analysis reads', () => {
    for (const lengthS of [10, 49, 50, 1800]) {
      for (const at of [31, 50, 52.5, 74]) {
        const p = [{ at, lengthS }];
        expect(live(A20, p).rows).toEqual(read(A20, p));
      }
    }
  });

  it('live, a short pause then a few windows of nothing: not cut while the tune can still come back', () => {
    const ws = windows('A'.repeat(10) + '...' + 'A'.repeat(8));
    const seg = new IncrementalViterbiSegmenter(HOP), list = new Map<string, Detection>();
    ws.forEach((w, i) => {
      if (i === 10) seg.addPause({ at: 55, lengthS: 10 });
      apply(list, seg.step(w));
      expect(list.size).toBe(1);
    });
    apply(list, seg.finalize());
    expect(rows(list.values())).toEqual(read(ws, []));
  });

  it('live, the detection from before the pause keeps its id and its end', () => {
    const seg = new IncrementalViterbiSegmenter(HOP), list = new Map<string, Detection>();
    for (const w of A20.slice(0, 9)) apply(list, seg.step(w));
    const [before] = [...list.values()];
    expect(before!.end).toBeNull();
    seg.addPause({ at: 50, lengthS: 600 });
    for (const w of A20.slice(9)) apply(list, seg.step(w));
    expect(list.get(before!.id)).toMatchObject({ tuneId: 'A', start: 0, end: 50 });
    expect([...list.values()].filter(d => d.id !== before!.id)).toMatchObject([{ tuneId: 'A', start: 50, end: null }]);
  });

  it('the windows holding both sides are no evidence of either', () => {
    const { list } = live(A20, [{ at: 52, lengthS: 600 }]);
    const [a, b] = list.sort((x, y) => x.start - y.start);
    expect(a!.evidence.every(e => e.t + WINDOW <= 52)).toBe(true);
    expect(b!.evidence.every(e => e.t >= 52)).toBe(true);
  });

  it('a length not known counts for nothing', () => {
    expect(knownPauses({})).toEqual([]);
    expect(knownPauses({ pauses: [10, 20, 30] })).toEqual([]);
    expect(knownPauses({ pauses: [10, 20, 30], pauseDurations: [null, 5] })).toEqual([{ at: 20, lengthS: 5 }]);
  });

  it('the merge gap is the one an uninterrupted recording has', () => {
    expect(DETECTION_TEMPORAL_CONFIG.sameTuneMergeGapWindows * HOP).toBe(50);
    expect(pauseEdges([{ at: 50, lengthS: 1 }], A20)).toEqual([{ from: 50, to: 50, lengthS: 1, before: 8, after: 10 }]);
  });
});
