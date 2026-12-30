import { describe, expect, it } from 'vitest';
import type { AppState } from '../types';
import { goesPast, mergedAnalysis, planMerge, soundlessMerge, writeMerge, type MergedSound } from './mergeAnalyses';
import type { Analysis, Detection } from './model';
import { knownPauses } from './pauses';
import { detectionReviewId, wallMs, clockOf } from './reviewLink';

const T0 = Date.parse('2026-12-20T20:00:00Z');
const det = (id: string, tuneId: string, start: number, end: number | null, more: Partial<Detection> = {}): Detection => ({
  id, tuneId, settingId: `${tuneId}:1`, displayName: tuneId, start, end, evidence: [{ t: start, score: 0.9 }], confidence: 0.8, bucket: 'confirmed', ...more,
}) as Detection;
const analysis = (id: string, atS: number, duration: number, annotations: Detection[], more: Partial<Analysis> = {}): Analysis => ({
  id, name: id, date: new Date(T0 + atS * 1000).toISOString(), duration, mimeType: 'audio/webm', source: 'live', annotations, ...more,
});
const sound = (...lengths: number[]): MergedSound => ({
  starts: lengths.map((_, i) => lengths.slice(0, i).reduce((a, b) => a + b, 0)),
  durationS: lengths.reduce((a, b) => a + b, 0), mimeType: 'audio/webm',
});
const ids = () => { let n = 0; return () => `new-${++n}`; };

describe('planMerge', () => {
  it('orders by date and measures what passed in between', () => {
    const plan = planMerge([analysis('b', 400, 50, []), analysis('a', 0, 100, [])]);
    expect(plan.parts.map(p => p.id)).toEqual(['a', 'b']);
    expect(plan.pausesS).toEqual([300]);
    expect(plan.refusal).toBeNull();
  });

  it('counts the pauses inside a recording', () => {
    const plan = planMerge([analysis('a', 0, 100, [], { pauses: [40], pauseDurations: [60] }), analysis('b', 400, 50, [])]);
    expect(plan.pausesS).toEqual([240]);
  });

  it('takes one right after the other, and refuses the least overlap', () => {
    expect(planMerge([analysis('a', 0, 100, []), analysis('b', 100, 50, [])])).toMatchObject({ pausesS: [0], refusal: null });
    // A date is cut to the millisecond.
    expect(planMerge([analysis('a', 0, 100.0004, []), analysis('b', 100, 50, [])]).refusal).toBeNull();
    expect(planMerge([analysis('a', 0, 100, []), analysis('b', 99.5, 50, [])]).refusal).toEqual({ why: 'overlap', name: 'b', byS: 0.5 });
  });

  it('refuses one without a date', () => {
    expect(planMerge([analysis('a', 0, 100, []), analysis('b', 0, 1, [], { date: null })]).refusal).toEqual({ why: 'undated', name: 'b' });
  });
});

describe('goesPast', () => {
  it('tells an analysis that went on elsewhere from one whose length was overestimated', () => {
    expect(goesPast(analysis('a', 0, 240, [det('d', 'x', 0, 118)]), 120)).toBe(false);
    expect(goesPast(analysis('a', 0, 240, [], { pauses: [119.5], pauseDurations: [60] }), 120)).toBe(true);
    expect(goesPast(analysis('a', 0, 240, [det('d', 'x', 0, 200)]), 120)).toBe(true);
    expect(goesPast(analysis('a', 0, 121, [det('d', 'x', 0, 121)], { pauses: [119.8] }), 120)).toBe(false);
  });
});

describe('mergedAnalysis', () => {
  it('moves everything of each part to its place, every second keeping its date', () => {
    const parts = [
      analysis('a', 0, 100, [det('d1', 'x', 10, 90)], { notes: 'one', pauses: [50], pauseDurations: [30] }),
      analysis('b', 430, 60, [det('d2', 'y', 5, null, { detected: { start: 5, end: 60 } })], { notes: 'two', pauses: [20, 40], pauseDurations: [7] }),
    ];
    const { analysis: m, reviews, clips } = mergedAnalysis(parts, sound(100, 60), 'm', ids());
    expect(m).toMatchObject({ id: 'm', name: 'a', date: parts[0]!.date, duration: 160, source: 'live', notes: 'a:\none\n\nb:\ntwo', pauses: [50, 100, 120, 140], pauseDurations: [30, 300, 7, null] });
    expect(m.annotations.map(d => [d.id, d.start, d.end])).toEqual([['d1', 10, 90], ['d2', 105, 160]]);
    expect(m.annotations[1]).toMatchObject({ detected: { start: 105, end: 160 }, evidence: [{ t: 105 }] });
    expect(wallMs(clockOf(m)!, 105)).toBe(wallMs(clockOf(parts[1]!)!, 5));
    expect(reviews.get(detectionReviewId('b', 'd2'))).toBe(detectionReviewId('m', 'd2'));
    expect(clips.get('b·5')).toBe('m·105');
  });

  it('without recordings, goes by the lengths of the analyses', () => {
    const parts = [analysis('a', 0, 100, [det('d1', 'x', 10, 90)]), analysis('b', 430, 60, [det('d2', 'y', 5, 60)]), analysis('c', 600, 40, [det('d3', 'z', 0, null)])];
    expect(soundlessMerge(parts)).toEqual({ starts: [0, 100, 160], durationS: 200, mimeType: 'audio/webm' });
    const { analysis: m } = mergedAnalysis(parts, soundlessMerge(parts), 'm', ids());
    expect(m).toMatchObject({ duration: 200, pauses: [100, 160], pauseDurations: [330, 110] });
    expect(m.annotations.map(d => [d.start, d.end])).toEqual([[10, 90], [105, 160], [160, 200]]);
  });

  it('gives a new id to what two copies share', () => {
    const { analysis: m, reviews } = mergedAnalysis([analysis('a', 0, 100, [det('d', 'x', 0, 90)]), analysis('b', 1000, 100, [det('d', 'x', 0, 90)])], sound(100, 100), 'm', ids());
    expect(m.annotations.map(d => d.id)).toEqual(['d', 'new-1']);
    expect(reviews.get(detectionReviewId('b', 'd'))).toBe(detectionReviewId('m', 'new-1'));
  });

  const joint = (pauseS: number, more: Partial<Detection> = {}, tune = 'x') => mergedAnalysis([
    analysis('a', 0, 100, [det('d1', 'x', 10, 95, { liked: true })]),
    analysis('b', 100 + pauseS, 100, [det('d2', tune, 5, 80, { notes: 'n', ...more })]),
  ], sound(100, 100), 'm', ids());

  it('makes one of a tune taken up again within 50 s', () => {
    const { analysis: m, reviews, joined } = joint(39);
    expect(m.annotations).toHaveLength(1);
    expect(m.annotations[0]).toMatchObject({ id: 'd1', start: 10, end: 180, liked: true, notes: 'n' });
    expect(reviews.get(detectionReviewId('b', 'd2'))).toBe(detectionReviewId('m', 'd1'));
    expect(joined).toHaveLength(1);
    expect(joined[0]!.previous).toEqual({ start: 10, end: 95 });
  });

  it('leaves two when it was longer, another tune, or a set opened there', () => {
    expect(joint(41).analysis.annotations).toHaveLength(2);
    expect(joint(5, {}, 'y').analysis.annotations).toHaveLength(2);
    expect(joint(5, { opensSet: true }).analysis.annotations).toHaveLength(2);
  });

  it('follows a tune through a whole part', () => {
    const { analysis: m, reviews, joined } = mergedAnalysis([
      analysis('a', 0, 100, [det('d1', 'x', 10, 100)]),
      analysis('b', 110, 40, [det('d2', 'x', 0, 40)]),
      analysis('c', 160, 100, [det('d3', 'x', 0, 50)]),
    ], sound(100, 40, 100), 'm', ids());
    expect(m.annotations.map(d => [d.id, d.start, d.end])).toEqual([['d1', 10, 190]]);
    expect(new Set(reviews.values())).toEqual(new Set([detectionReviewId('m', 'd1')]));
    expect(joined).toHaveLength(1);
  });

  it('ends a set at the pause between two, and keeps each one\'s heart and note', () => {
    const parts = [
      analysis('a', 0, 100, [det('d1', 'x', 0, 50), det('d2', 'y', 50, 100)], { tunesets: [{ id: 's1', detectionIds: ['d1', 'd2'], liked: true }] }),
      analysis('b', 120, 100, [det('d3', 'z', 0, 50), det('d4', 'w', 50, 100)], { tunesets: [{ id: 's2', detectionIds: ['d3', 'd4'], notes: 'n' }] }),
    ];
    const { analysis: m, reviews } = mergedAnalysis(parts, sound(100, 100), 'm', ids());
    expect(knownPauses(m)).toEqual([{ at: 100, lengthS: 20 }]);
    expect(m.tunesets).toEqual([{ id: 's1', detectionIds: ['d1', 'd2'], liked: true }, { id: 's2', detectionIds: ['d3', 'd4'], notes: 'n' }]);
    expect(reviews.get(detectionReviewId('b', 's2'))).toBe(detectionReviewId('m', 's2'));
  });
});

describe('writeMerge', () => {
  const user = (parts: Analysis[]) => ({
    modules: { 'tune-analyser': {
      sessions: Object.fromEntries(parts.map(p => [p.id, p])),
      folders: { f: { id: 'f', name: 'F', folderIds: [], sessionIds: ['a'] } }, rootFolderIds: ['f'], rootSessionIds: ['b'],
    } },
    cards: { c: { id: 'c', content: { attachments: [
      { type: 'file', name: 'clip', clipOf: 'b·5' }, { type: 'file', name: 'x', clipOf: 'other·1' }, { type: 'file', name: 'first', clipOf: 'a·10' },
    ] } } },
    cardWorks: { w: { history: [
      { id: 'typed', ts: 1, rating: 3 },
      { id: detectionReviewId('a', 'd1'), ts: T0 + 95_000, rating: 3 },
      { id: detectionReviewId('b', 'd2'), ts: T0 + 190_000, rating: 4 },
    ] } },
  }) as unknown as AppState;
  const parts = (pauseS: number) => [
    analysis('a', 0, 100, [det('d1', 'x', 10, 95)]), analysis('b', 100 + pauseS, 100, [det('d2', 'x', 5, 80)]),
  ];
  const run = (u: AppState) => writeMerge(u, ['a', 'b'], sound(100, 100), 'm', ids());

  it('files it where the first one was, with the ratings and the clips', () => {
    const u = user(parts(300));
    expect(run(u)).not.toBeNull();
    const mod = (u.modules as Record<string, { sessions: Record<string, Analysis>; folders: Record<string, { sessionIds: string[] }> }>)['tune-analyser']!;
    expect(mod.sessions.m!.annotations).toHaveLength(2);
    expect(mod.folders.f!.sessionIds).toContain('m');
    expect(u.cardWorks.w!.history.map(e => [e.id, e.ts])).toEqual([
      ['typed', 1], [detectionReviewId('m', 'd1'), T0 + 95_000], [detectionReviewId('m', 'd2'), T0 + 190_000],
    ]);
    expect(u.cards.c!.content.attachments.map(a => a.type === 'file' && a.clipOf)).toEqual(['m·105', 'other·1', 'm·10']);
  });

  it('keeps one rating for a tune that ran on, dated from its end', () => {
    const u = user(parts(10));
    run(u);
    const history = u.cardWorks.w!.history;
    expect(history.map(e => e.id)).toEqual(['typed', detectionReviewId('m', 'd1')]);
    expect(history[1]).toMatchObject({ rating: 3, ts: T0 + 190_000 });
  });

  it('writes nothing when one is gone', () => {
    const u = user([parts(10)[0]!]);
    const before = structuredClone(u);
    expect(run(u)).toBeNull();
    expect(u).toEqual(before);
  });
});
