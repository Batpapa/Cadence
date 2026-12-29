// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';

const h = vi.hoisted(() => ({ index: null as object | null, listeners: new Set<() => void>() }));
vi.mock('../recognition/indexStore', () => ({
  getSettingAbcMeta: async () => h.index,
  getSettingAbcMetaSync: () => h.index ?? undefined,
  onTuneIndexCached: (f: () => void) => { h.listeners.add(f); return () => { h.listeners.delete(f); }; },
}));
vi.mock('../../components/fileViewer', () => ({ showPreviewModal: () => {} }));
vi.mock('../../components/theSessionCopy', () => ({ theSessionEditGate: () => null }));
vi.mock('../../store', () => ({ getContext: () => ({ user: { cards: {} } }), navigate: () => {}, appState: { value: { cards: {} } } }));
const { HeardSetAbc } = await import('./abcPreview');

it('lights the score of a set once the index arrives, and stops listening', async () => {
  const box = document.createElement('div');
  const settle = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
  await act(async () => { render(<HeardSetAbc title="s" tunes={[{ label: 'a', settingId: 'thesession:1' }, { label: 'b', settingId: null }]} />, box); });
  await settle();
  expect(box.querySelector('button')!.disabled).toBe(true);
  h.index = { abc: 'GABc|', meter: '4/4', mode: 'Gmajor', dance: 'reel', tune_id: 'thesession:1' };
  await act(async () => { h.listeners.forEach(f => f()); });
  await settle();
  expect(box.querySelector('button')!.disabled).toBe(false);
  expect(h.listeners.size).toBe(0);
});
