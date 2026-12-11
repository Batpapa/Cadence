import { describe, expect, it } from 'vitest';
import { synthSignal } from './test/synthSignal.ts';
import { createUnifiedDecoder } from './stream.ts';
import { TakeLevelMeter, meterFront, type TakeLevel } from './takeLevel.ts';
import { RATE } from './recipe.ts';

// A take's level is learned from the frames heard as music (the front's music hold): a long silence
// before the music must not be read as the device's music level.

/** The take the decoder measures on pcm, as a live recording does (`everyFrame`: every frame read
 *  as music, the meter as it was before the music hold). */
function take(pcm: Float32Array, everyFrame = false): TakeLevel | null {
  const meter = new TakeLevelMeter();
  const d = createUnifiedDecoder({
    opinion: false, settled: false,
    onFront: front => { if (everyFrame) front.tap = { emit: (_t, vx) => meter.add(vx) }; else meterFront(front, meter); },
  });
  for (let i = 0; i < pcm.length; i += 4800) d.push(pcm.subarray(i, i + 4800));
  d.finish();
  return meter.result();
}

describe('a take\'s music level', () => {
  it('reads only the frames heard as music; the background reads them all', () => {
    const m = new TakeLevelMeter();
    // 30 s of background at 0.01, then 1 s of music at 1: the background is 97 % of the take
    const second = RATE / 256;
    for (let k = 0; k < 30 * second; k++) m.add(0.01, false);
    expect(m.result()).toBeNull();
    for (let k = 0; k < second; k++) m.add(k % 4 ? 1 : 0.5);
    const r = m.result()!;
    expect(r.M).toBeCloseTo(0, 0);
    expect(r.F).toBeCloseTo(-40, 0);
    expect(r.seconds).toBeCloseTo(31, 1);
  });

  it('is not lowered by a long silent opening, and a take of silence alone has none', { timeout: 120_000 }, () => {
    // 200 s of the synthetic session's noise floor, then 8 s of its reel: the music is 4 % of the take
    const s = synthSignal(), O = 200, reel = s.subarray(3 * RATE, 11 * RATE), pcm = new Float32Array(O * RATE + reel.length);
    for (let i = 0; i < O * RATE; i++) pcm[i] = s[i % (3 * RATE)]!;
    pcm.set(reel, O * RATE);
    const alone = take(reel)!, opened = take(pcm)!, before = take(pcm, true)!;
    // read as a level, the opening took M down to the noise floor's (the 95th percentile of a take
    // that is 96 % silence); from the music only, M is the reel's, the background F the silence's
    expect(alone.M - before.M).toBeGreaterThan(30);
    expect(Math.abs(opened.M - alone.M)).toBeLessThan(1);
    expect(opened.F).toBeLessThan(alone.F - 20);
    expect(opened.seconds).toBeCloseTo(pcm.length / RATE, 0);
    expect(take(pcm.subarray(0, 60 * RATE))).toBeNull();
  });
});
