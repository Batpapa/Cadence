// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { signal } from '@preact/signals';
import type { AppContext, AppState } from '../types';

const h = vi.hoisted(() => ({ state: null as unknown as { value: AppState }, writes: 0, lists: 0, sweeps: 0, weighed: 0 }));
vi.mock('../store', () => ({
  get appState() { return h.state; },
  getContext: () => ctx,
}));
vi.mock('../services/snapshotService', async (orig) => ({
  ...await orig<object>(), listSnapshots: () => { h.lists++; return Promise.resolve([]); },
}));
vi.mock('../services/attachmentStore', async (orig) => ({
  ...await orig<object>(),
  sweepLocalAttachments: () => { h.sweeps++; return Promise.resolve(0); },
  conversionPlan: () => Promise.resolve(null),
}));
vi.mock('../services/attachmentDb', async (orig) => ({
  ...await orig<object>(), localAttachmentBytes: () => { h.weighed++; return Promise.resolve({ bytes: 1, count: 1 }); },
}));
vi.mock('../session/db', async (orig) => ({ ...await orig<object>(), localSessionAudioStats: () => Promise.resolve({ bytes: 0 }) }));
vi.mock('../transcription/audioDb', async (orig) => ({ ...await orig<object>(), localTranscriptionAudioStats: () => Promise.resolve({ bytes: 0 }) }));

const mutate = (fn: (s: AppState) => void) => {
  h.writes++;
  const next = structuredClone(h.state.value); fn(next); h.state.value = next;
  return Promise.resolve();
};
const ctx = { get user() { return h.state.value; }, mutate, navigate: () => {} } as unknown as AppContext;

const { showSettingsModal } = await import('./settingsModal');
const { closeTopOverlay } = await import('./overlayStack');
const { emptyState } = await import('../services/migration');

const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const open = (section: 'study' | 'storage' | 'misc') => act(async () => { showSettingsModal(ctx, section); });
const input = (sel: string) => document.querySelector<HTMLInputElement>(sel)!;
const type = (el: HTMLInputElement, value: string) => act(async () => {
  el.value = value; el.dispatchEvent(new Event('input', { bubbles: true }));
});
const leave = (el: HTMLInputElement) => act(async () => { el.focus(); el.blur(); });

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  h.state = signal({ ...emptyState(), id: 'u', availabilityThreshold: 0.9 });
  h.writes = h.lists = h.sweeps = h.weighed = 0;
});
afterEach(async () => { await act(async () => { while (closeTopOverlay()); }); render(null, document.body); vi.unstubAllGlobals(); });

describe('the study settings', () => {
  it('save the forgetting rate once the slider rests, not at each step', async () => {
    await open('study');
    const slider = input('input[type=range]');
    for (const v of ['1.05', '1.1', '1.15', '1.2']) await type(slider, v);
    expect(h.writes).toBe(0);
    expect(document.body.textContent).toContain('×1.20');
    await wait(450);
    expect(h.writes).toBe(1);
    expect(h.state.value.forgettingRate).toBe(1.2);
  });

  it('keep a rate chosen just before the settings are closed', async () => {
    await open('study');
    await type(input('input[type=range]'), '0.8');
    await act(async () => { closeTopOverlay(); });
    expect(h.state.value.forgettingRate).toBe(0.8);
    expect(h.writes).toBe(1);
  });

  it('write nothing when a field is left as it was', async () => {
    h.state.value = { ...h.state.value, availabilityThreshold: 0.855 };
    await open('study');
    await leave(input('input[type=number]'));
    expect(h.writes).toBe(0);
    expect(h.state.value.availabilityThreshold).toBe(0.855);
    await type(input('input[type=number]'), '80');
    await leave(input('input[type=number]'));
    expect(h.state.value.availabilityThreshold).toBe(0.8);
  });
});

it('leaves the default repeat count alone when it has not changed', async () => {
  await open('misc');
  await leave(input('input[type=number]'));
  expect(h.writes).toBe(0);
});

it('reads the snapshots on opening the storage section, not at each change of state', async () => {
  await open('storage');
  await wait(20);
  expect([h.lists, h.sweeps]).toEqual([1, 1]);
  const weighed = h.weighed;
  for (let i = 0; i < 3; i++) await act(async () => { h.state.value = { ...h.state.value }; });
  await wait(20);
  expect([h.lists, h.sweeps]).toEqual([1, 1]);
  expect(h.weighed).toBeGreaterThan(weighed);
});
