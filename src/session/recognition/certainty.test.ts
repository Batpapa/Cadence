import { describe, expect, it } from 'vitest';
import { barCertainty, certaintyBlend, certaintyOf, certaintyPercent, levelOf, litBars, variantCertainty } from './certainty';
import type { Detection, DetectionAlternate } from '../model';

// The badge as certainty (certainty.ts): the formula on what a detection stores,
// the rules before it, the variants' shares, the percentage shown, the bars.

const alt = (tuneId: string, meanScore: number): DetectionAlternate => ({ tuneId, settingId: `s${tuneId}`, dance: 'reel', meter: '4/4', meanScore });

function det(meanScore: number, alternates: DetectionAlternate[], n: number, end: number | null = 100, extra: Partial<Detection> = {}): Detection {
  return {
    id: 'd', tuneId: 'A', settingId: 'sA', dance: 'reel', meter: '4/4', start: 0, end,
    confidence: meanScore, bucket: 'high', meanScore,
    evidence: Array.from({ length: n }, (_, i) => ({ t: i * 5, tEnd: i * 5 + 10, score: meanScore, margin: 0 })),
    alternates, viterbiPick: { ...alt('A', meanScore) }, userConfirmed: false, liked: false, finalized: end !== null,
    ...extra,
  };
}

const sig = (x: number) => 1 / (1 + Math.exp(-x));

describe('certaintyOf', () => {
  it('is the fitted logistic on the gap to the best other tune and ln n', () => {
    const d = det(0.6, [alt('B', 0.3), alt('C', 0.1)], 20);
    expect(certaintyOf(d).p).toBeCloseTo(sig(-4.5 + 7 * 0.3 + 2.5 * Math.log(20)), 12);
    expect(certaintyOf(d).level).toBe('high');
  });

  it('doubts a short detection, a close rival more', () => {
    expect(certaintyOf(det(0.5, [alt('B', 0.45)], 2)).level).toBe('low');
    expect(certaintyOf(det(0.5, [alt('B', 0.3)], 4)).level).toBe('medium');
  });

  it('floors n at 10 while the detection is open, at 1 when evidence is empty', () => {
    const open = det(0.5, [alt('B', 0.3)], 2, null);
    expect(certaintyOf(open).p).toBeCloseTo(sig(-4.5 + 7 * 0.2 + 2.5 * Math.log(10)), 12);
    const none = det(0.5, [alt('B', 0.3)], 0);
    expect(certaintyOf(none).p).toBeCloseTo(sig(-4.5 + 7 * 0.2), 12);
  });

  it('is certain when confirmed or added by hand', () => {
    expect(certaintyOf(det(0.2, [alt('B', 0.5)], 2, 100, { userConfirmed: true }))).toEqual({ p: 1, level: 'high' });
    expect(certaintyOf(det(0, [], 0, 100, { manual: true, userConfirmed: true }))).toEqual({ p: 1, level: 'high' });
  });

  it('gives the provisional name (open, no alternate) amber by rule', () => {
    expect(certaintyOf(det(0.9, [], 1, null))).toEqual({ p: 0.5, level: 'medium' });
  });

  it('reads a closed detection with no alternate on its whole score', () => {
    const d = det(0.6, [], 12);
    expect(certaintyOf(d).p).toBeCloseTo(sig(-4.5 + 7 * 0.6 + 2.5 * Math.log(12)), 12);
  });

  it('levels at 0.95 and 0.5', () => {
    expect([levelOf(0.95), levelOf(0.9499), levelOf(0.5), levelOf(0.4999)]).toEqual(['high', 'medium', 'medium', 'low']);
  });
});

describe('variantCertainty', () => {
  const d = det(0.5, [alt('B', 0.4), alt('C', 0.2)], 6);
  const P = certaintyOf(d).p;

  it('gives the pick P and shares the rest by mean score, "none" weighing 1', () => {
    expect(variantCertainty(d, 'A')).toBeCloseTo(P, 12);
    expect(variantCertainty(d, 'B')).toBeCloseTo((1 - P) * 0.4 / 1.6, 12);
    expect(variantCertainty(d, 'C')).toBeCloseTo((1 - P) * 0.2 / 1.6, 12);
    expect(P + variantCertainty(d, 'B')! + variantCertainty(d, 'C')!).toBeLessThan(1);
  });

  it('is the recognition\'s reading, whatever the user ticked', () => {
    const confirmed = { ...d, tuneId: 'B', userConfirmed: true };
    expect(variantCertainty(confirmed, 'A')).toBeCloseTo(P, 12);
    expect(variantCertainty(confirmed, 'B')).toBeCloseTo((1 - P) * 0.4 / 1.6, 12);
  });

  it('has none for a tune named by hand, nor on a detection added by hand', () => {
    expect(variantCertainty(d, 'Z')).toBeNull();
    expect(variantCertainty(det(0, [], 0, 100, { manual: true, userConfirmed: true }), 'A')).toBeNull();
  });
});

describe('certaintyPercent', () => {
  it('floors to whole percents, never 100 %, under 1 % as « < 1% »', () => {
    expect(certaintyPercent(0.9999)).toBe('99%');
    expect(certaintyPercent(1)).toBe('99%');
    expect(certaintyPercent(0.958)).toBe('95%');
    expect(certaintyPercent(0.5)).toBe('50%');
    expect(certaintyPercent(0.0099)).toBe('< 1%');
    expect(certaintyPercent(0)).toBe('< 1%');
  });
});

describe('the live bars', () => {
  it('light at 10, 20, 35, 55', () => {
    expect([0, 9.9, 10, 19.9, 20, 35, 54.9, 55, 90].map(litBars)).toEqual([0, 0, 1, 1, 2, 3, 3, 4, 4]);
  });

  it('read the certainty now through the knots, flat outside', () => {
    expect(barCertainty(-5)).toBe(0.25);
    expect(barCertainty(15)).toBeCloseTo(0.375, 12);
    expect(barCertainty(35)).toBeCloseTo(0.8, 12);
    expect(barCertainty(67.5)).toBeCloseTo(0.965, 12);
    expect(barCertainty(200)).toBe(0.98);
  });

  it('colour grey, then amber, then green', () => {
    expect(certaintyBlend(0.25)).toEqual({ from: 'dim', over: 'warn', amount: 0 });
    expect(certaintyBlend(0.375)).toEqual({ from: 'dim', over: 'warn', amount: 0.5 });
    expect(certaintyBlend(0.5)).toEqual({ from: 'warn', over: 'success', amount: 0 });
    expect(certaintyBlend(0.98)).toEqual({ from: 'warn', over: 'success', amount: 1 });
  });
});
