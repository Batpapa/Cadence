import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('signalsmith-stretch.mjs?raw', () => ({ default: '' }));

import { AudioEngine } from './audioEngine';

// The engine's arithmetic — where playback is, and what the node is told —
// against a clock moved by hand and a node that only records.

interface Schedule { output?: number; active?: boolean; input?: number }

function setup({ repeat = true } = {}) {
  const told: boolean[] = [];
  const engine = new AudioEngine(p => told.push(p));
  const calls: Schedule[] = [];
  const ctx = {
    currentTime: 100, state: 'running', outputLatency: 0, baseLatency: 0,
    suspend: async () => {}, resume: async () => {},
  };
  const stretch = { schedule: async (c: Schedule) => { calls.push(c); }, disconnect() {} };
  Object.assign(engine, { audioCtx: ctx, stretch, buffer: {}, lead: 0.1, duration: 180 });
  engine.setRepeat(repeat);
  return { engine, ctx, calls, told };
}

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('window', globalThis); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('a loop changed while it plays', () => {
  /** Looping 10-20, on its `turn`-th time round, 13 heard. */
  const looping = async (turn: number) => {
    const s = setup();
    s.engine.setRegionBounds(10, 20);
    s.engine.seek(10);
    await s.engine.play();
    s.ctx.currentTime = 100.1 + turn * 10 + 3;
    expect(s.engine.position()).toBeCloseTo(13, 5);
    return s;
  };

  for (const turn of [0, 1, 3]) {
    it(`goes on from where it is heard, on turn ${turn + 1}`, async () => {
      const off = await looping(turn);
      off.engine.setRepeat(false);
      expect(off.calls.at(-1)!.input).toBeCloseTo(13.1, 5);
      vi.advanceTimersByTime(300);
      expect(off.engine.isPlaying()).toBe(true);

      const longer = await looping(turn);
      longer.engine.setRegionBounds(10, 40);
      expect(longer.engine.position()).toBeCloseTo(13, 5);
      longer.engine.applyRegion();
      expect(longer.calls.at(-1)!.input).toBeCloseTo(13.1, 5);

      const shorter = await looping(turn);
      shorter.engine.setRegionBounds(10, 19);
      shorter.engine.applyRegion();
      expect(shorter.calls.at(-1)!.input).toBeCloseTo(13.1, 5);
    });
  }

  it('tells the node nothing while a bound is only being dragged', async () => {
    const { engine, calls } = await looping(1);
    const before = calls.length;
    for (const end of [21, 22, 23]) engine.setRegionBounds(10, end);
    expect(calls).toHaveLength(before);
  });
});

describe('a play taken back while it starts', () => {
  /** The context's resume() held until `wake`. */
  const starting = () => {
    const s = setup();
    const waits: Array<() => void> = [];
    s.ctx.resume = () => new Promise<void>(r => { waits.push(r); });
    return { ...s, wake: () => { for (const r of waits.splice(0)) r(); } };
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('stays silent after a pause', async () => {
    const { engine, calls, wake } = starting();
    void engine.play();
    await settle();
    engine.pause();
    wake();
    await settle();
    expect(engine.isPlaying()).toBe(false);
    expect(calls.filter(c => c.active)).toHaveLength(0);
  });

  it('stays silent after a second press on the button, and plays at the third', async () => {
    const { engine, calls, wake } = starting();
    engine.toggle();
    await settle();
    engine.toggle();
    wake();
    await settle();
    expect(engine.isPlaying()).toBe(false);
    engine.toggle();
    await settle();
    wake();
    await settle();
    expect(engine.isPlaying()).toBe(true);
    expect(calls.filter(c => c.active)).toHaveLength(1);
  });

  it('wakes its context whatever the state it reads', async () => {
    const { engine, ctx } = setup();
    const resume = vi.fn(async () => {});
    ctx.resume = resume;
    await engine.play();
    expect(resume).toHaveBeenCalledOnce();
  });

  it('gives way to the next player, its place kept', async () => {
    const first = setup(), second = setup();
    first.engine.setRegionBounds(0, 60);
    await first.engine.play();
    first.ctx.currentTime = 105.1;
    await second.engine.play();
    expect(first.engine.isPlaying()).toBe(false);
    expect(first.engine.position()).toBeCloseTo(5, 5);
    expect(second.engine.isPlaying()).toBe(true);
  });
});
