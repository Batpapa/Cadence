import { describe, it, expect } from 'vitest';
import { peaksFromSamples, joinFrom, joinRewind, JOIN_PRE_S, JOIN_POST_S } from './loopEditorModel';
import { isRead, levelOver } from '../session/audio/localWaveform';

describe('peaksFromSamples', () => {
  it('reads the whole sound, the loudest channel in each 10 ms bucket', () => {
    const rate = 1000; // 10 samples a bucket
    const left = new Float32Array(50), right = new Float32Array(50);
    left[3] = 0.2; right[5] = -0.8; // bucket 0: 0.8
    left[27] = 0.4;                  // bucket 2: 0.4
    const buf = peaksFromSamples([left, right], rate);
    expect(buf.peaks.length).toBe(5);
    expect(Array.from(buf.peaks).map(v => Math.round(v * 100) / 100)).toEqual([0.8, 0, 0.4, 0, 0]);
    expect(buf.max).toBeCloseTo(0.8);
    // all of it read: silence is drawn as silence, not as unread
    expect(isRead(buf, 0.045)).toBe(true);
    expect(levelOver(buf, 0.02, 0.03)).toBeCloseTo(0.5);
  });

  it('survives a silent sound', () => {
    const buf = peaksFromSamples([new Float32Array(100)], 1000);
    expect(buf.max).toBe(0);
    expect(levelOver(buf, 0, 0.1)).toBe(0);
  });
});

describe('listening to the join', () => {
  const loop = { start: 10, end: 30 };

  it('starts the lead-in before the end, or at the start of a short loop', () => {
    expect(joinFrom(loop)).toBe(30 - JOIN_PRE_S);
    expect(joinFrom({ start: 10, end: 11 })).toBe(10);
  });

  it('lets the end, the join and the start play, then goes back', () => {
    expect(joinRewind(28.5, loop)).toBeNull();               // the lead-in
    expect(joinRewind(10.5, loop)).toBeNull();               // past the join, into the start
    expect(joinRewind(10 + JOIN_POST_S + 0.1, loop)).toBe(28); // the middle: back to the lead-in
    expect(joinRewind(27.97, loop)).toBeNull();              // already at the lead-in
  });

  it('plays a loop with no middle whole', () => {
    const short = { start: 10, end: 13.5 };
    for (const p of [10, 11, 12, 13]) expect(joinRewind(p, short)).toBeNull();
  });
});
