import { describe, expect, it } from 'vitest';
import { CaptureClock } from './captureClock';

// What is taken for lost sound on a live recording (2026-12-29): only what
// never came, and each hole once.

const RATE = 48000;
const CHUNK = 16384;
const CHUNK_MS = (CHUNK / RATE) * 1000;

/** A recording's chunks as the worklet captures them, `drift` the slowness of
 *  the sound card's clock; what is missing is counted as filled at once. */
function feeder(drift = 0) {
  const clock = new CaptureClock(RATE);
  let at = 1_000_000, heard = 0;
  const fills: number[] = [];
  return {
    clock, fills,
    get at() { return at; },
    lose(ms: number) { at += ms; },
    chunks(n: number, jitterMs = 0) {
      for (let i = 0; i < n; i++) {
        at += CHUNK_MS * (1 + drift);
        const missing = clock.missing(at + (i % 2 ? jitterMs : 0), heard);
        if (missing) { fills.push(missing / RATE); heard += missing; }
        heard += CHUNK;
      }
    },
  };
}

describe('CaptureClock', () => {
  it('finds nothing missing in jitter', () => {
    const f = feeder();
    f.chunks(1000, 300);
    expect(f.fills).toEqual([]);
  });

  it('fills a hole whole and once, an hour of drift after it included', () => {
    const f = feeder(50e-6);
    f.chunks(10);
    f.lose(5000);
    f.chunks(Math.round(3_600_000 / CHUNK_MS), 20);
    expect(f.fills).toHaveLength(1);
    expect(f.fills[0]).toBeCloseTo(5, 1);
  });

  it('takes no pause for a hole, however long the microphone took to come back', () => {
    const f = feeder();
    f.chunks(10);
    f.lose(60_000);
    f.clock.resume(f.at);
    f.lose(4000);
    f.chunks(10);
    expect(f.fills).toEqual([]);
    f.lose(3000);
    f.chunks(10);
    expect(f.fills).toHaveLength(1);
    expect(f.fills[0]).toBeCloseTo(3, 1);
  });

  it('is not anchored on a chunk still waiting from before the pause', () => {
    const f = feeder();
    f.chunks(10);
    const before = f.at;
    f.clock.resume(before + 60_000);
    f.chunks(1);
    f.lose(60_000);
    f.chunks(10);
    expect(f.fills).toEqual([]);
  });
});
