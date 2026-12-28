import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { onLiveFrame } from './liveFrames';
import { runLevelMeter } from './levelMeter';
import { pulseOpacity } from './pulseDot';

// The screen's frames by hand; one that is off gives none.
let waiting: Map<number, (ms: number) => void>;
let nextId: number;
let now = 0;
let stops: (() => void)[];
const screenOn = (ms: number, hz = 90) => {
  for (const end = now + ms; now < end;) {
    now += 1000 / hz;
    const due = [...waiting.values()];
    waiting.clear();
    due.forEach(f => f(now));
  }
};
const live = (...args: Parameters<typeof onLiveFrame>) => {
  const stop = onLiveFrame(...args);
  stops.push(stop);
  return stop;
};

beforeEach(() => {
  waiting = new Map();
  nextId = 1;
  now += 1000;
  stops = [];
  vi.stubGlobal('performance', { now: () => now });
  vi.stubGlobal('requestAnimationFrame', (cb: (ms: number) => void) => { waiting.set(nextId, cb); return nextId++; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { waiting.delete(id); });
});
afterEach(() => { stops.forEach(s => s()); vi.unstubAllGlobals(); });

describe('onLiveFrame', () => {
  it.each([[60, 30, 15], [90, 45, 15], [120, 40, 13.3], [144, 48, 16]])(
    'on a %i Hz screen, draws the bar %d times a second and the dots %d, evenly', (hz, barRate, dotRate) => {
      const bar: number[] = [], dot: number[] = [];
      live('bar', ms => bar.push(ms));
      live('dot', ms => dot.push(ms));
      screenOn(200, hz);
      bar.length = dot.length = 0;
      screenOn(4000, hz);
      expect(Math.abs(bar.length / 4 - barRate)).toBeLessThan(1);
      expect(Math.abs(dot.length / 4 - dotRate)).toBeLessThan(1);
      const gaps = bar.slice(1).map((ms, i) => ms - bar[i]!);
      expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(0.01);
    });

  it('draws every dot on the same frames, which are frames of the bar', () => {
    const bar: number[] = [], dot: number[] = [], ring: number[] = [];
    live('dot', ms => dot.push(ms));
    screenOn(50);
    live('bar', ms => bar.push(ms));
    screenOn(70);
    live('dot', ms => ring.push(ms));
    bar.length = dot.length = ring.length = 0;
    screenOn(2000);
    expect(dot.length).toBeGreaterThan(25);
    expect(ring).toEqual(dot);
    expect(bar).toEqual(expect.arrayContaining(dot));
  });

  it('asks for no more frames once the last one is stopped', () => {
    const a = live('bar', () => {}), b = live('dot', () => {});
    screenOn(100);
    a();
    expect(waiting.size).toBe(1);
    b();
    expect(waiting.size).toBe(0);
    b();
    live('dot', () => {});
    expect(waiting.size).toBe(1);
  });
});

describe('runLevelMeter', () => {
  const fakeBar = () => ({ style: { width: '' } }) as unknown as HTMLElement;

  it('comes to the level little by little', () => {
    const bar = fakeBar();
    stops.push(runLevelMeter(() => bar, () => 0.4));
    screenOn(100);
    expect(parseFloat(bar.style.width)).toBeGreaterThan(3);
    expect(parseFloat(bar.style.width)).toBeLessThan(20);
    screenOn(2000);
    expect(bar.style.width).toBe('40.0%');
  });

  it('stopped, empties the bar and never writes again', () => {
    const bar = fakeBar();
    const stop = runLevelMeter(() => bar, () => 0.5);
    screenOn(200);
    stop();
    expect(bar.style.width).toBe('0%');
    screenOn(200);
    expect(bar.style.width).toBe('0%');
  });

  it('does without a bar not on screen', () => {
    stops.push(runLevelMeter(() => null, () => 1));
    expect(() => screenOn(100)).not.toThrow();
  });
});

it('the dots go from full to half and back in two seconds', () => {
  expect([0, 1000, 2000].map(pulseOpacity)).toEqual([1, 0.5, 1]);
});
