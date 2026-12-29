import { describe, it, expect } from 'vitest';
import { sanitizeAnalysis } from './sanitizeAnalysis';
import type { Detection } from './model';

// An analysis received in a file, made safe before it is saved: what a page
// cannot read used to break it at every start (2026-12-29).

const pick = { tuneId: 'thesession:1', settingId: 'thesession:1', title: 'cooley\'s', dance: 'reel', meter: '4/4', meanScore: 0.7 };
const det = (over: Record<string, unknown> = {}) => ({
  id: 'd1', ...pick, start: 10, end: 70, confidence: 0.9, bucket: 'high', evidence: [{ t: 1, score: 0.5, margin: 0.1 }], alternates: [{ ...pick, tuneId: 'thesession:2' }],
  viterbiPick: { ...pick }, userConfirmed: true, liked: true, finalized: true, ...over,
});
const base = { name: 'Mardi', date: '2026-11-11T20:00:00.000Z', duration: 600, mimeType: 'audio/webm', source: 'live' };
const without = (o: Record<string, unknown>, k: string) => { const c = { ...o }; delete c[k]; return c; };
const read = (over: Record<string, unknown>) => sanitizeAnalysis({ ...base, ...over });
const one = (d: unknown): Detection => read({ annotations: [d] }).annotations[0]!;

describe('sanitizeAnalysis', () => {
  it('gives back as it is what Cadence wrote, optional fields and old names included', () => {
    const whole = {
      ...base, notes: 'a good evening', pauses: [12], pauseDurations: [null], tunesets: [{ id: 's', detectionIds: ['d1'], liked: true }],
      cardVersions: { 'card:c:h': 'X: 1' }, indexVersions: { 'bede:1': { tune_id: 'bede:1' } }, indexes: [{ id: 'bede', name: 'Bede', url: 'u' }],
      annotations: [
        det({ manual: true, notes: 'n', opensSet: false, detected: { start: 1, end: 2 }, boundsByHand: true, quaverRate: 7.2, manualAlternates: [pick] }),
        // Before 2026-12-06: bare numbers and `displayName`; before that, no `finalized`.
        without({ ...det({ id: 'd2', tuneId: '55', settingId: '55', displayName: 'the banshee', end: null }) }, 'finalized'),
      ],
    };
    expect(sanitizeAnalysis(whole)).toEqual(whole);
    expect(sanitizeAnalysis({ ...base, date: null, annotations: [] })).toEqual({ ...base, date: null, annotations: [] });
  });

  it('refuses what is not an analysis', () => {
    for (const raw of [null, 'hello', 12, [], {}, { name: 'x' }]) expect(() => sanitizeAnalysis(raw)).toThrow('Not a valid session package');
  });

  it('gives an analysis without detections an empty list', () => {
    expect(read({}).annotations).toEqual([]);
    expect(read({ annotations: null }).annotations).toEqual([]);
  });

  it('drops a detection that is nothing, or names no tune', () => {
    expect(read({ annotations: [null, 'x', without(det(), 'tuneId'), det()] }).annotations.map(d => d.id)).toEqual(['d1']);
  });

  it('fills what a detection lacks', () => {
    expect(one(without(det(), 'alternates')).alternates).toEqual([]);
    expect(one(without(det(), 'evidence')).evidence).toEqual([]);
    expect(one(without(det(), 'viterbiPick')).viterbiPick).toEqual(pick);
    expect(one(without(det(), 'settingId')).settingId).toBe('');
    expect(one(det({ alternates: [null, { ...pick, settingId: undefined }, {}] })).alternates).toEqual([{ ...pick, settingId: '' }]);
    const twins = read({ annotations: [det(), det()] }).annotations;
    expect(new Set(twins.map(d => d.id)).size).toBe(2);
  });

  it('puts the bounds right', () => {
    expect(one(det({ start: 70, end: 10 }))).toMatchObject({ start: 10, end: 70 });
    expect(one(det({ start: '10', end: '70' }))).toMatchObject({ start: 10, end: 70 });
    expect(one(det({ start: null, end: null }))).toMatchObject({ start: 0, end: null });
  });

  it('puts the date, the length, the source and the name right', () => {
    const annotations = [det()];
    expect(read({ annotations, date: 'not a date' }).date).toBeNull();
    expect(read({ annotations, date: Date.parse(base.date) }).date).toBe(base.date);
    expect(sanitizeAnalysis({ ...without(base, 'duration'), annotations }).duration).toBe(70);
    expect(read({ annotations, source: 'cassette' }).source).toBe('import');
    expect(read({ annotations, name: 42 }).name).toBe('42');
  });
});
