// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';

// The row itself: its ▸ while the sound is being made, and a score kept
// outside the state that could not be had.

const io = vi.hoisted(() => ({ made: [] as Array<() => void>, log: [] as string[], offline: true, asked: 0 }));
vi.mock('abcjs', () => {
  let n = 0;
  class CreateSynth {
    id = ++n;
    async init() {}
    prime() { return new Promise<void>(r => io.made.push(r)); }
    start() { io.log.push(`start ${this.id}`); }
    stop() { io.log.push(`stop ${this.id}`); }
  }
  const visual = { getMeterFraction: () => ({ num: 4, den: 4 }), getPickupLength: () => 0 };
  const api = { renderAbc: () => [visual], parseOnly: () => [visual], synth: { CreateSynth, supportsAudio: () => true, activeAudioContext: () => null } };
  return { default: api, ...api };
});
vi.mock('../services/soundSamples', () => ({ keepInstrument: async () => {}, soundFailure: (e: unknown) => e }));
vi.mock('../services/attachmentStore', async (original) => ({
  ...(await original<object>()),
  hydratedEntry: async (a: unknown) => { io.asked++; if (io.offline) throw new Error('offline'); return a; },
}));

import { IncipitRow } from './incipit';
import { encodeAbc } from '../services/abcService';
import { appState } from '../store';
import type { Card } from '../types';

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
const wait = (ms = 30) => new Promise(r => setTimeout(r, ms));
const ABC = 'X: 1\nT: A\nR: reel\nM: 4/4\nL: 1/8\nK: D\nABcd efga|abcd efga|\n';
const card = (external = false) => ({
  id: 'c', guid: 'c', name: 'c', tags: [], type: 'tune',
  content: { notes: '', attachments: [{ type: 'file', name: 'c.abc', mimeType: 'text/vnd.abc', data: encodeAbc(ABC), ...(external ? { external: { id: 'e1', bytes: 60000 } } : {}) }] },
}) as unknown as Card;

let host: HTMLElement;
beforeEach(() => {
  appState.value = { ...appState.value, cards: {}, incipitDisplay: 'card' };
  host = document.body.appendChild(document.createElement('div'));
  io.log.length = io.made.length = 0;
});
afterEach(() => { render(null, host); host.remove(); });
const show = async (c: Card) => { render(<IncipitRow card={c} where="card" />, host); await wait(80); };
const button = () => Array.from(host.querySelectorAll('button')).at(-1)!;
/** The sounds being made, made. */
const ready = async () => { for (const r of io.made.splice(0)) r(); await wait(); };

describe('its play button, while the sound is being made', () => {
  it('starts one sound for two presses, which the third stops', async () => {
    await show(card());
    button().click(); await wait();
    button().click(); await wait();
    await ready();
    expect(io.log.filter(l => l.startsWith('start'))).toHaveLength(1);
    button().click(); await wait();
    expect(io.log.at(-1)).toBe(io.log[0]!.replace('start', 'stop'));
  });

  it('starts nothing once the row is gone', async () => {
    await show(card());
    button().click(); await wait();
    render(null, host);
    await ready();
    expect(io.log).toEqual([]);
  });

  it('is stopped by another player, and by another incipit', async () => {
    const { takeSound } = await import('../services/audioSession');
    await show(card());
    button().click(); await wait(); await ready();
    takeSound(() => {});
    expect(io.log.at(-1)).toMatch(/^stop/);
  });
});

it('asks again for a score that could not be had, once the network is back and not before', async () => {
  await show(card(true));
  expect(io.asked).toBe(1);
  render(null, host);
  await show(card(true));
  expect(io.asked).toBe(1);
  io.offline = false;
  window.dispatchEvent(new Event('online'));
  await wait(80);
  expect(io.asked).toBe(2);
  expect(host.querySelector('.incipit')).not.toBeNull();
});
