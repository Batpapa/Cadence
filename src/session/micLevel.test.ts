// @vitest-environment jsdom
// The device's learned sound level lives in localStorage: jsdom supplies it.
import { describe, expect, it, beforeEach } from 'vitest';
import { learnedSoundLevel, recordSoundLevel } from './micLevel';
import { learnedLevel, takeCounts, TakeLevelMeter } from '../../transcriptor/src/unified/takeLevel.ts';
import { seedDb } from '../../transcriptor/src/unified/recipe.ts';

describe('the device\'s sound level', () => {
  beforeEach(() => localStorage.clear());

  it('has no history until a take of 20 s or more, and the decoder then starts at 24 dB', () => {
    expect(learnedSoundLevel('mic')).toEqual({});
    recordSoundLevel('mic', 'a', { M: 40, F: 5, seconds: 19.9 });
    expect(learnedSoundLevel('mic')).toEqual({});
    expect(seedDb(learnedSoundLevel('mic'))).toBe(24);
    recordSoundLevel('mic', 'a', { M: 40, F: 5, seconds: 20 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 40, F: 5 });
  });

  it('is the median of the recent takes, a take measured again replacing itself', () => {
    recordSoundLevel('mic', 'a', { M: 30, F: 0, seconds: 25 });
    recordSoundLevel('mic', 'b', { M: 50, F: 10, seconds: 25 });
    recordSoundLevel('mic', 'c', { M: 36, F: 4, seconds: 25 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 36, F: 4 });
    // Take c, longer: still one take.
    recordSoundLevel('mic', 'c', { M: 44, F: 8, seconds: 60 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 44, F: 8 });
    // Only the last nine takes count.
    for (let k = 0; k < 9; k++) recordSoundLevel('mic', `n${k}`, { M: 20, F: -10, seconds: 30 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 20, F: -10 });
  });

  it('is kept per kind of source, on the device only', () => {
    recordSoundLevel('device', 'a', { M: 60, F: 20, seconds: 30 });
    expect(learnedSoundLevel('mic')).toEqual({});
    expect(learnedSoundLevel('device')).toEqual({ M: 60, F: 20 });
    expect(Object.keys(localStorage)).toEqual(['cadence_sound_level']);
  });

  it('survives what it cannot read', () => {
    localStorage.setItem('cadence_sound_level', '{not json');
    expect(learnedSoundLevel('mic')).toEqual({});
    recordSoundLevel('mic', 'a', { M: 40, F: 5, seconds: 30 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 40, F: 5 });
    recordSoundLevel('mic', 'b', { M: NaN, F: 5, seconds: 30 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 40, F: 5 });
  });

  it('does not read a take whose background is digital silence, nor anything not a number', () => {
    // As kept before the meter left digital silence out: a take a tenth zeros, F at -240 dB.
    localStorage.setItem('cadence_sound_level', JSON.stringify({ mic: [
      { id: 'old', at: 1, M: 38, F: -240, seconds: 60 },
      { id: 'nan', at: 2, M: null, F: 3, seconds: 60 },
      null,
      { id: 'ok', at: 3, M: 42, F: 6, seconds: 30 },
    ] }));
    expect(learnedSoundLevel('mic')).toEqual({ M: 42, F: 6 });
    // The next take recorded leaves them out, in the same shape.
    recordSoundLevel('mic', 'new', { M: 44, F: 8, seconds: 30 });
    const stored = JSON.parse(localStorage.getItem('cadence_sound_level')!) as { mic: { id: string }[] };
    expect(stored.mic.map(t => t.id)).toEqual(['ok', 'new']);
    expect(learnedSoundLevel('mic')).toEqual({ M: 43, F: 7 });
    // and one measured that low is not kept
    recordSoundLevel('mic', 'low', { M: 30, F: -200, seconds: 30 });
    expect(learnedSoundLevel('mic')).toEqual({ M: 43, F: 7 });
  });
});

describe('a take\'s level', () => {
  it('is the 95th and the 10th percentiles of its frames, in dB', () => {
    const m = new TakeLevelMeter();
    expect(m.result()).toBeNull();
    // 1000 frames: 900 of background at 0.01, 100 of music at 1.
    for (let k = 0; k < 900; k++) m.add(0.01);
    for (let k = 0; k < 100; k++) m.add(1);
    const r = m.result()!;
    expect(r.M).toBeCloseTo(0, 0);
    expect(r.F).toBeCloseTo(-40, 0);
    expect(r.seconds).toBeCloseTo((1000 * 256) / 48000);
  });

  it('leaves digital silence out: its level, and its seconds', () => {
    const m = new TakeLevelMeter();
    // Zeros alone (a padded gap, a lost microphone): no take.
    for (let k = 0; k < 5000; k++) m.add(0);
    expect(m.result()).toBeNull();
    expect(m.seconds).toBe(0);
    // Then 1000 frames as above, and half as many again of zeros and frames under the floor:
    // the same levels, the same length.
    for (let k = 0; k < 900; k++) m.add(0.01);
    for (let k = 0; k < 100; k++) m.add(1);
    for (let k = 0; k < 400; k++) m.add(0);
    for (let k = 0; k < 100; k++) m.add(1e-9);
    const r = m.result()!;
    expect(r.M).toBeCloseTo(0, 0);
    expect(r.F).toBeCloseTo(-40, 0);
    expect(r.seconds).toBeCloseTo((1000 * 256) / 48000);
  });

  it('needs 20 s of sound to count, whatever silence pads it', () => {
    const m = new TakeLevelMeter();
    const second = 48000 / 256;
    for (let k = 0; k < 19 * second; k++) m.add(k % 10 ? 0.05 : 2);
    for (let k = 0; k < 60 * second; k++) m.add(0);
    expect(takeCounts(m.result()!)).toBe(false);
    for (let k = 0; k < 2 * second; k++) m.add(0.05);
    expect(takeCounts(m.result()!)).toBe(true);
    expect(m.result()!.F).toBeGreaterThan(-30);
  });

  it('makes a history of the takes that count', () => {
    expect(learnedLevel([{ M: 40, F: 0, seconds: 10 }])).toEqual({});
    expect(learnedLevel([{ M: 40, F: 0, seconds: 30 }, { M: 30, F: 6, seconds: 30 }])).toEqual({ M: 35, F: 3 });
  });
});
