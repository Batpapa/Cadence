import { describe, it, expect } from 'vitest';
import { detectionReviewId, isAnalysisReviewId, reviewEntryTs, clockOf, wallMs } from './reviewLink';

const SESSION = '9f1c2d3e-0000-4000-8000-000000000001';
const OTHER = '9f1c2d3e-0000-4000-8000-000000000002';
const DETECTION = 'ab12cd34-0000-4000-8000-00000000000a';

describe('detectionReviewId', () => {
  it('names the analysis and the detection a rating came from', () => {
    expect(detectionReviewId(SESSION, DETECTION)).toBe(`analysis:${SESSION}:${DETECTION}`);
  });

  it('gives two detections of one analysis different ids', () => {
    expect(detectionReviewId(SESSION, DETECTION)).not.toBe(detectionReviewId(SESSION, 'other-detection'));
  });
});

describe('isAnalysisReviewId', () => {
  it('recognises its own analysis', () => {
    expect(isAnalysisReviewId(detectionReviewId(SESSION, DETECTION), SESSION)).toBe(true);
  });

  it('leaves another analysis alone', () => {
    expect(isAnalysisReviewId(detectionReviewId(OTHER, DETECTION), SESSION)).toBe(false);
  });

  // Whatever else may come to file ratings one day, this module answers for
  // its own ids and no others.
  it('leaves an id from somewhere else alone', () => {
    expect(isAnalysisReviewId(`something-else:${SESSION}:x`, SESSION)).toBe(false);
  });
});

describe('reviewEntryTs', () => {
  it('files the rating at the wall-clock instant the tune ended', () => {
    const start = Date.parse('2026-09-12T20:30:00.000Z');
    expect(reviewEntryTs({ startMs: start }, 754.5)).toBe(start + 754_500);
  });

  // The recording's seconds leave its pauses out (2026-12-13): the instant
  // puts back those before it.
  it('adds the pauses before the end, and only those', () => {
    const startMs = Date.parse('2026-09-12T20:30:00.000Z');
    const clock = { startMs, pauses: [600, 1200], pauseDurations: [300, 1800] };
    expect(reviewEntryTs(clock, 500)).toBe(startMs + 500_000);
    expect(reviewEntryTs(clock, 600)).toBe(startMs + 600_000);
    expect(reviewEntryTs(clock, 700)).toBe(startMs + 1_000_000);
    expect(reviewEntryTs(clock, 1300)).toBe(startMs + 3_400_000);
  });

  it('counts a pause whose length is not known as none (an analysis from before, a crash)', () => {
    const startMs = 0;
    expect(reviewEntryTs({ startMs, pauses: [600, 1200] }, 1300)).toBe(1_300_000);
    expect(reviewEntryTs({ startMs, pauses: [600, 1200], pauseDurations: [300] }, 1300)).toBe(1_600_000);
  });

  it('dates an instant right on a pause before it as an end, after it as a start', () => {
    const clock = { startMs: 0, pauses: [600], pauseDurations: [300] };
    expect(wallMs(clock, 600)).toBe(600_000);
    expect(wallMs(clock, 600, true)).toBe(900_000);
    expect(wallMs(clock, 500, true)).toBe(500_000);
  });

  it('counts a pause whose length was never read (null) as none', () => {
    expect(wallMs({ startMs: 0, pauses: [600, 1200], pauseDurations: [null, 100] }, 1300)).toBe(1_400_000);
  });
});

describe('clockOf', () => {
  it('reads an analysis: its date and its pauses; nothing without a date', () => {
    expect(clockOf({ date: null })).toBeNull();
    expect(clockOf({ date: 'not a date' })).toBeNull();
    expect(clockOf({ date: '1970-01-01T00:00:10.000Z', pauses: [5], pauseDurations: [2] })).toEqual({ startMs: 10_000, pauses: [5], pauseDurations: [2] });
  });
});
