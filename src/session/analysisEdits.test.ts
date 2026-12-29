import { describe, it, expect } from 'vitest';
import type { Analysis, Detection, DetectionAlternate } from './model';
import { addDetection, mergeDetections, setDetectionBounds, sortDetections } from './analysisEdits';

const KESH: DetectionAlternate = { tuneId: '1', settingId: '1', title: 'the kesh', dance: 'jig', meter: '6/8', meanScore: .8 };
const NAMED: DetectionAlternate = { tuneId: '99', settingId: '99', title: 'morrison’s', dance: 'jig', meter: '6/8', meanScore: 0 };

function det(id: string, start: number, end: number | null, over: Partial<Detection> = {}): Detection {
  return {
    id, ...KESH, start, end, confidence: .8, bucket: 'high', evidence: [], alternates: [], viterbiPick: KESH,
    userConfirmed: false, liked: false, finalized: true, ...over,
  };
}
const analysis = (...annotations: Detection[]): Analysis =>
  ({ id: 's', name: 's', date: null, duration: 300, mimeType: 'audio/webm', source: 'live', annotations });

describe('mergeDetections', () => {
  it('keeps the heart, the confirmation, the tunes named by hand and the notes of both', () => {
    const a = analysis(
      det('a', 0, 60, { notes: 'one', manualAlternates: [NAMED] }),
      det('b', 60, 120, { liked: true, userConfirmed: true, notes: 'two', manualAlternates: [NAMED, { ...NAMED, tuneId: '5' }] }),
    );
    const moved = mergeDetections(a, 'a', 'b');
    expect(moved).toMatchObject({ ann: { id: 'a' }, previous: { start: 0, end: 60 } });
    expect(a.annotations).toHaveLength(1);
    expect(a.annotations[0]).toMatchObject({ id: 'a', start: 0, end: 120, liked: true, userConfirmed: true, notes: 'one\n\ntwo' });
    expect(a.annotations[0]!.manualAlternates?.map(x => x.tuneId)).toEqual(['99', '5']);
  });

  it('adds nothing neither of them had', () => {
    const a = analysis(det('a', 0, 60), det('b', 60, 120));
    mergeDetections(a, 'a', 'b');
    expect(a.annotations[0]).toMatchObject({ liked: false, userConfirmed: false });
    expect(a.annotations[0]).not.toHaveProperty('notes');
    expect(a.annotations[0]).not.toHaveProperty('manualAlternates');
  });

  it('reaches as far as the one reaching furthest', () => {
    const inside = analysis(det('a', 0, 120), det('b', 30, 60));
    mergeDetections(inside, 'a', 'b');
    expect(inside.annotations[0]!.end).toBe(120);
    const open = analysis(det('a', 0, null), det('b', 30, 60));
    mergeDetections(open, 'a', 'b');
    expect(open.annotations[0]!.end).toBeNull();
  });

  it('does nothing when one of them is gone', () => {
    const a = analysis(det('a', 0, 60));
    expect(mergeDetections(a, 'a', 'b')).toBeNull();
    expect(a.annotations).toHaveLength(1);
  });
});

describe('sortDetections', () => {
  it('puts a detection moved before its neighbour back in its place', () => {
    const a = analysis(det('a', 60, 90), det('b', 40, 120), det('c', 60, 130));
    sortDetections(a);
    expect(a.annotations.map(d => d.id)).toEqual(['b', 'a', 'c']);
  });
});

describe('setDetectionBounds', () => {
  it('moves the detection and the neighbour linked to it, and says where both were', () => {
    const a = analysis(det('a', 0, 60), det('b', 60, null));
    const moved = setDetectionBounds(a, 'b', { start: 55, end: 200, twins: [{ id: 'a', edge: 'end', t: 55 }] });
    expect(moved.map(m => [m.ann.id, m.previous])).toEqual([['b', { start: 60, end: null }], ['a', { start: 0, end: 60 }]]);
    expect(a.annotations).toMatchObject([{ id: 'a', end: 55, boundsByHand: true }, { id: 'b', start: 55, end: 200, boundsByHand: true }]);
  });

  it('marks nothing as moved by hand that stayed where it was', () => {
    const a = analysis(det('a', 0, 60), det('b', 60, 120));
    expect(setDetectionBounds(a, 'b', { start: 60, end: 120, twins: [{ id: 'a', edge: 'end', t: 60 }] })).toEqual([]);
    for (const d of a.annotations) expect(d).not.toHaveProperty('boundsByHand');
  });

  it('puts the list back in playing order, and does nothing for a detection that is gone', () => {
    const a = analysis(det('a', 0, 60), det('b', 60, 120));
    setDetectionBounds(a, 'a', { start: 70, end: 90, twins: [] });
    expect(a.annotations.map(d => d.id)).toEqual(['b', 'a']);
    expect(setDetectionBounds(a, 'z', { start: 0, end: 1, twins: [] })).toEqual([]);
  });
});

describe('addDetection', () => {
  it('goes to its place, after one starting at the same instant, with the neighbours linked to it', () => {
    const a = analysis(det('a', 0, 60), det('b', 100, 160));
    const moved = addDetection(a, det('new', 55, 100), [{ id: 'a', edge: 'end', t: 55 }]);
    expect(a.annotations.map(d => d.id)).toEqual(['a', 'new', 'b']);
    expect(a.annotations[1]!.boundsByHand).toBe(true);
    expect(moved.map(m => m.ann.id)).toEqual(['a']);
    addDetection(a, det('same', 55, 70), []);
    expect(a.annotations.map(d => d.id)).toEqual(['a', 'new', 'same', 'b']);
  });
});
