// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { useEffect, useState } from 'preact/hooks';

// The first version not found in the recording, another one is (2026-12-29):
// the player loads once, and kept the first one's error for good.

const work = vi.hoisted(() => ({ results: [] as unknown[], decodes: 0 }));
vi.mock('../scoreFollowClient', () => ({
  followFrom: () => 0,
  followAudio: async (...a: unknown[]) => {
    const result = work.results.shift();
    const onSamples = a[6] as undefined | ((s: unknown) => void);
    if (typeof result !== 'string' && onSamples) { work.decodes++; onSamples({ pcm: new Float32Array(1), rate: 1, from: 0 }); }
    return result;
  },
}));
vi.mock('../drawnScore', () => ({ scoreContour: async () => [1], bareScore: (s: string) => s, meterOf: () => '4/4' }));
vi.mock('../scoreFollow', async o => ({ ...await o<object>(), withPickup: (f: unknown) => f }));
/** Loads once, as the real one does. */
vi.mock('../../components/audioPlayer', () => ({
  stopCurrentAudio: () => {},
  AudioPlayer: ({ hooks }: { hooks: { load: (e: unknown) => Promise<unknown> } }) => {
    const [state, setState] = useState('loading');
    useEffect(() => { hooks.load({ loadSamples: async () => ({}) }).then(() => setState('plays'), () => setState('error')); }, []);
    return <p>{state}</p>;
  },
}));

const { mountScoreFollow } = await import('./ScoreFollowView');
const follow = { times: [0], end: 10, seconds: 10, quavers: 20, bpm: 60, match: 1, transpose: 0 };
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 10)); });
let host: HTMLElement;
afterEach(() => { render(null, host); });

async function open(results: unknown[]) {
  Object.assign(work, { results, decodes: 0 });
  host = document.createElement('div');
  let view!: ReturnType<typeof mountScoreFollow>;
  await act(async () => {
    view = mountScoreFollow(host, {
      target: { kind: 'recording' }, version: 'one', getAudio: async () => ({}) as never, face: 'sheet',
      expanded: false, onState: () => {}, forced: false, transpose: 0,
    });
  });
  await settle();
  return async (v: string) => { await act(async () => { view.setVersion(v); }); await settle(); };
}

it('another version, found, plays', async () => {
  const show = await open(['no_alignment', 'no_alignment', follow]);
  expect(host.textContent).toBe('error');
  await show('two');
  expect(host.textContent).toBe('error');
  await show('three');
  expect(host.textContent).toBe('plays');
});

it('once it plays, no other version stops it', async () => {
  const show = await open([follow, 'no_alignment', follow]);
  await show('two');
  await show('three');
  expect(host.textContent).toBe('plays');
  expect(work.decodes).toBe(1);
});
