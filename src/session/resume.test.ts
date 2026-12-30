import { describe, expect, it } from 'vitest';
import { leftAtMs, mergedAnalysis, planMerge } from './mergeAnalyses';
import type { Analysis, Detection } from './model';
import { leadStart, wholeOf, wholeSoFar, withoutLead } from './resume';
import { clockOf, detectionReviewId, wallMs } from './reviewLink';

const T0 = Date.parse('2026-12-20T20:00:00Z');
const det = (id: string, tuneId: string, start: number, end: number | null, more: Partial<Detection> = {}): Detection => ({
  id, tuneId, settingId: `${tuneId}:1`, displayName: tuneId, start, end, evidence: [{ t: start + 1, score: 0.9 }], confidence: 0.8, bucket: 'confirmed', ...more,
}) as Detection;
const analysis = (id: string, atS: number, duration: number, annotations: Detection[], more: Partial<Analysis> = {}): Analysis => ({
  id, name: id, date: new Date(T0 + atS * 1000).toISOString(), duration, mimeType: 'audio/webm', source: 'live', annotations, ...more,
});
const ids = () => { let n = 0; return () => `new-${++n}`; };

describe('leadStart', () => {
  const old = (end: number) => analysis('a', 0, 300, [det('d1', 'x', 0, 90), det('d2', 'y', 100, end)]);
  it('goes back to before the last tune, when it can still go on', () => {
    expect(leadStart(old(300), 300, 10)).toBe(70);
    expect(leadStart(old(280), 300, 10)).toBe(70);
    expect(leadStart(analysis('a', 0, 300, [det('d', 'x', 5, 300)]), 300, 0)).toBe(0);
  });
  it('otherwise hears what was heard since, for a tune that had no name yet', () => {
    expect(leadStart(old(220), 300, 10)).toBe(250);
    expect(leadStart(analysis('a', 0, 300, []), 300, 10)).toBe(250);
    expect(leadStart(analysis('a', 0, 20, []), 20, 10)).toBe(0);
  });
  it('hears nothing again after 50 s', () => {
    expect(leadStart(old(300), 300, 49.9)).toBe(70);
    expect(leadStart(old(300), 300, 50)).toBe(300);
  });
});

// `a`, 300 s long, taken up again 20 s after its stop, its last 230 s heard again.
const LEAD = 230, resumes = { id: 'a', at: 300, leadS: LEAD, durationS: 300 };
const part = (annotations: Detection[], more: Partial<Analysis> = {}) =>
  analysis('p', 70, LEAD + 120, annotations, { pauses: [LEAD], pauseDurations: [20], ...more });
const old = (last: Partial<Detection> = {}, more: Partial<Analysis> = {}) =>
  analysis('a', 0, 300, [det('d1', 'x', 0, 95), { ...det('d2', 'y', 100, 300), ...last }], more);
const whole = (a: Analysis, p: Analysis) => wholeOf(a, p, resumes, ids());
const spans = (a: Analysis) => a.annotations.map(d => [d.id, d.tuneId, d.start, d.end]);

describe('withoutLead', () => {
  it('gives what the part\'s own recording holds, every second keeping its date', () => {
    const p = part([det('p0', 'x', 5, 25), det('p1', 'y', 30, 260), det('p2', 'z', 270, 340)], { pauses: [LEAD, 280], pauseDurations: [20, 5] });
    const own = withoutLead(p, LEAD);
    expect(spans(own)).toEqual([['p1', 'y', 0, 30], ['p2', 'z', 40, 110]]);
    expect(own).toMatchObject({ duration: 120, pauses: [50], pauseDurations: [5] });
    expect(wallMs(clockOf(own)!, 0)).toBe(T0 + 320_000);
    expect(wallMs(clockOf(own)!, 60)).toBe(wallMs(clockOf(p)!, LEAD + 60));
    expect(own.annotations[0]!.evidence).toEqual([]);
  });
  it('leaves one without a lead alone', () => {
    const p = analysis('p', 0, 10, []);
    expect(withoutLead(p, 0)).toBe(p);
  });
});

describe('wholeOf', () => {
  it('goes on with the tune the recording was stopped in, as after a pause', () => {
    const a = old({ liked: true, notes: 'n' }, { notes: 'mine', pauses: [40], pauseDurations: [3], tunesets: [{ id: 's', detectionIds: ['d1', 'd2'], liked: true }] });
    const { analysis: w, reviews } = whole(a, part([det('p1', 'y', 30, 270), det('p2', 'z', 272, 350)]));
    expect(spans(w)).toEqual([['d1', 'x', 0, 95], ['d2', 'y', 100, 340], ['p2', 'z', 342, 420]]);
    expect(w).toMatchObject({ id: 'a', name: 'a', date: a.date, notes: 'mine', duration: 420, pauses: [40, 300], pauseDurations: [3, 17] });
    expect(w.annotations[1]).toMatchObject({ liked: true, notes: 'n' });
    expect(w.tunesets?.[0]).toMatchObject({ id: 's', liked: true });
    expect(reviews.get(detectionReviewId('p', 'p1'))).toBe(detectionReviewId('a', 'd2'));
    expect(reviews.get(detectionReviewId('a', 'd1')) ?? detectionReviewId('a', 'd1')).toBe(detectionReviewId('a', 'd1'));
  });

  it('gives it the name heard now, unless the user had confirmed theirs', () => {
    const heard = part([det('p1', 'other', 30, 270)]);
    expect(spans(whole(old(), heard).analysis)).toEqual([['d1', 'x', 0, 95], ['d2', 'other', 100, 340]]);
    expect(spans(whole(old({ userConfirmed: true }), heard).analysis)).toEqual([['d1', 'x', 0, 95], ['d2', 'y', 100, 340]]);
  });

  it('gives its start to a tune that had no name yet at the stop', () => {
    expect(spans(whole(old({ end: 270 }), part([det('p1', 'z', 205, 300)])).analysis))
      .toEqual([['d1', 'x', 0, 95], ['d2', 'y', 100, 270], [expect.any(String), 'z', 275, 370]]);
  });

  it('keeps two when another tune was played after the pause', () => {
    expect(spans(whole(old(), part([det('p0', 'y', 30, LEAD), det('p1', 'z', LEAD + 2, 340)])).analysis))
      .toEqual([['d1', 'x', 0, 95], ['d2', 'y', 100, 300], ['p1', 'z', 302, 410]]);
  });

  it('is one with the pause the recording was stopped in', () => {
    const a = old({}, { pauses: [299.8], pauseDurations: [15] });
    expect(leftAtMs(a, 300)).toBe(T0 + 300_000);
    expect(whole(a, part([])).analysis).toMatchObject({ pauses: [300], pauseDurations: [20] });
    const next = analysis('b', 330, 50, []);
    expect(planMerge([a, next]).pausesS).toEqual([30]);
    expect(mergedAnalysis([a, next], { starts: [0, 300], durationS: 350, mimeType: '' }, 'm', ids()).analysis).toMatchObject({ pauses: [300], pauseDurations: [30] });
  });

  it('changes nothing of what it is given', () => {
    const a = old(), p = part([det('p1', 'y', 30, 270)]), before = structuredClone([a, p]);
    whole(a, p);
    expect([a, p]).toEqual(before);
  });
});

describe('wholeSoFar', () => {
  it('shows the tune playing as still playing, and whose each detection is', () => {
    const { analysis: w, own } = wholeSoFar(old(), part([det('p1', 'y', 30, null), ]), resumes, ids());
    expect(spans(w)).toEqual([['d1', 'x', 0, 95], ['d2', 'y', 100, null]]);
    expect([...own].map(([id, d]) => [id, d.id])).toEqual([['d2', 'p1']]);
    const later = wholeSoFar(old(), part([det('p1', 'y', 30, 260), det('p2', 'z', 262, null)]), resumes, ids());
    expect(spans(later.analysis).slice(1)).toEqual([['d2', 'y', 100, 330], ['p2', 'z', 332, null]]);
  });
});
