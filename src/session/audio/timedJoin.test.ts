import { describe, it, expect } from 'vitest';
import { withLostSound } from './timedJoin';

// Silence where the packets say sound was lost (2026-12-13): nothing else
// moves — the timestamps' millisecond rounding and an overlap alike.

const R = 48000;
/** 60 ms packets at these timestamps, decoded end to end: packet k's samples all k + 1. */
function decoded(ts: number[]) {
  const pcm = new Float32Array(ts.length * 2880);
  ts.forEach((_, k) => pcm.fill(k + 1, k * 2880, (k + 1) * 2880));
  return { pcm, packets: ts.map(t => ({ t, d: 0.06 })) };
}

describe('withLostSound', () => {
  it('leaves a stretch without holes as it is, whatever the rounding of its timestamps', () => {
    const { pcm, packets } = decoded([10, 10.06, 10.12, 10.179, 10.24]);
    expect(withLostSound(pcm, R, packets)).toBe(pcm);
  });

  it('puts silence where packets were lost, the packets after it where their timestamps say', () => {
    // the third packet lost: the fourth at 10.18 s
    const { pcm, packets } = decoded([10, 10.06, 10.18]);
    const out = withLostSound(pcm, R, packets);
    expect(out.length).toBe(4 * 2880);
    expect(out[2 * 2880 - 1]).toBe(2);
    expect(out.subarray(2 * 2880, 3 * 2880).every(v => v === 0)).toBe(true);
    expect(out[3 * 2880]).toBe(3);
  });

  it('reads an overlap as a player does: the packet right after the previous one', () => {
    const { pcm, packets } = decoded([0, 0.03, 0.09]);
    expect(withLostSound(pcm, R, packets)).toBe(pcm);
  });

  it('fills every hole, each where it is', () => {
    const { pcm, packets } = decoded([0, 0.1, 0.16, 0.5]);
    const out = withLostSound(pcm, R, packets);
    expect(out.length).toBe(Math.round(0.56 * R));
    expect(out[Math.round(0.1 * R)]).toBe(2);
    expect(out[Math.round(0.5 * R)]).toBe(4);
    expect(out[Math.round(0.3 * R)]).toBe(0);
  });
});
