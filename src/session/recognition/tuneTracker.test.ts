import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TuneTracker, contourSourceOf, scoreOfContour, type TrackedNote } from './tuneTracker';
import { TuneQuery } from './folkfriendQuery';
import type { WindowCandidate } from '../model';

const CONTOUR_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';
const sample = JSON.parse(readFileSync(resolve(__dirname, '../../../test-fixtures/abc-contour-index-sample.json'), 'utf8')) as Record<string, { meter: string; contour: string }>;

/** `contour` played from `at` for `seconds`, a quaver every `q` s (repeated symbols one note), as
 *  the decoder's notes: pitch classes. */
function notesOf(contour: string, at: number, seconds: number, q: number): TrackedNote[] {
  const out: TrackedNote[] = [];
  let t = at, i = 0;
  while (t < at + seconds) {
    let j = i;
    while (j < contour.length && contour[j] === contour[i]) j++;
    const len = (j - i) * q;
    out.push({ cls: CONTOUR_CHARS.indexOf(contour[i]!) % 12, onset: t, offset: t + len * 0.9, power: 1 });
    t += len;
    i = j >= contour.length ? 0 : j;
  }
  return out;
}

const cand = (tuneId: string, score = 0.6): WindowCandidate => ({ tuneId, settingId: tuneId, dance: 'reel', meter: sample[tuneId]!.meter, score });
const contourOf = (_t: string, s: string) => sample[s]?.contour ?? null;

describe('scoreOfContour', () => {
  it('folds the index contour to one octave, transposed', () => {
    expect(scoreOfContour('amy')).toEqual([60, 60, 60]);
    expect(scoreOfContour('ab', 2)).toEqual([62, 63]);
    expect(scoreOfContour('l', 1)).toEqual([60]);
    expect(scoreOfContour('a', -1)).toEqual([71]);
  });
});

describe('TuneTracker', () => {
  // tune 1 (a reel) played for 40 s at a quaver every 0.13 s, then silence
  const played = notesOf(sample['1']!.contour, 2, 40, 0.13);

  function heard(tr: TuneTracker, from: number, to: number, offers: (t: number) => void): void {
    for (let t = from; t <= to + 1e-9; t += 0.25) {
      tr.advance(played.filter(n => n.onset < t && n.offset > t - 30), t);
      if (Math.abs(t / 5 - Math.round(t / 5)) < 1e-9) offers(t);
    }
  }

  it('follows the tune played, not the others offered with it, and says so', () => {
    const tr = new TuneTracker(contourOf);
    // each window offers tune 1 between two others (the index's ranking does not matter here)
    heard(tr, 0.25, 30, t => tr.offer([cand('39'), cand('1'), cand('5')], 7.5 * 10 * 0.82, 10 * 0.82, t));
    const r = tr.ranked();
    expect(r[0]![0]).toBe('1');
    expect(r[0]![1]).toBeGreaterThan(40);
    expect(r[0]![1] - r[1]![1]).toBeGreaterThan(30);
    expect(tr.confirms('1')).toBe(true);
    expect(tr.confirms('39')).toBe(false);
    expect(tr.playing()?.tuneId).toBe('1');
    expect(tr.followers).toBe(3);
  });

  it('lets the tune go once it is no longer played, and forgets the tunes no longer offered', () => {
    const tr = new TuneTracker(contourOf);
    heard(tr, 0.25, 30, t => tr.offer([cand('1'), cand('39')], 7.7 * 8, 8, t));
    expect(tr.playing()?.tuneId).toBe('1');
    // silence after 42 s: still offered (the screen follows it), its evidence falls
    heard(tr, 30.25, 60, t => tr.offer([], 0, 0, t, ['1']));
    expect(tr.evidence('1')!).toBeLessThan(20);
    expect(tr.playing()).toBeNull();
    expect(tr.confirms('1')).toBe(false);
    // tune 39 was not offered for more than keepS: forgotten; tune 1 kept by the screen
    expect(tr.evidence('39')).toBeNull();
    expect(tr.evidence('1')).not.toBeNull();
    heard(tr, 60.25, 75, t => tr.offer([], 0, 0, t));
    expect(tr.followers).toBe(0);
  });

  it('starts a follower on the notes already heard', () => {
    const tr = new TuneTracker(contourOf);
    heard(tr, 0.25, 20, () => {});
    expect(tr.followers).toBe(0);
    // offered at 20 s: the last seconds replayed, the evidence already there
    tr.offer([cand('1')], 7.7 * 8, 8, 20);
    expect(tr.evidence('1')!).toBeGreaterThan(40);
  });

  it('follows a tune in the key it was found in', () => {
    const shifted = played.map(n => ({ ...n, cls: (n.cls + 2) % 12 }));
    const tr = new TuneTracker(contourOf);
    for (let t = 0.25; t <= 25; t += 0.25) tr.advance(shifted.filter(n => n.onset < t && n.offset > t - 30), t);
    tr.offer([{ ...cand('1'), transpose: 2 }, { ...cand('5'), settingId: '1' }], 7.7 * 8, 8, 25);
    expect(tr.evidence('1')!).toBeGreaterThan(40);
    // the same setting as written does not fit
    expect(tr.evidence('5')!).toBeLessThan(10);
  });
});

describe('contourSourceOf', () => {
  it('reads the query\'s contourOf (TuneQuery\'s), else none', () => {
    expect(contourSourceOf({ contourOf: () => 'abc' })!('1', '1')).toBe('abc');
    const engine = { settings_of: (t: string) => JSON.stringify(t === '7' ? [[`${t}-a`, { contour: 'ace' }], [`${t}-b`, { contour: 'bdf' }]] : []) };
    const src = contourSourceOf(new TuneQuery(engine as never, null as never))!;
    expect(src('7', '7-b')).toBe('bdf');
    expect(src('7', '7-z')).toBeNull();
    // a tune the index does not hold: no settings
    expect(src('8', '8-a')).toBeNull();
    expect(contourSourceOf({})).toBeNull();
    expect(contourSourceOf(null)).toBeNull();
  });
});
