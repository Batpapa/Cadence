// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';

const h = vi.hoisted(() => ({ on: [] as string[], asked: [] as number[], fail: false }));
vi.mock('./indexSource', () => ({ indexesSwitchedOn: () => h.on, linesSayIndex: () => true, sourceLabel: (x: string) => x }));
vi.mock('../../store', () => ({ getContext: () => ({ user: { cards: {}, preferences: {} } }), navigate: () => {}, appState: { value: { cards: {}, preferences: {} } } }));
vi.mock('./tuneNames', () => ({ tuneName: (d: { title?: string }) => ({ text: d.title ?? '' }), useTuneNames: () => {} }));
vi.mock('../../services/theSessionService', async (orig) => ({
  ...(await orig<object>()),
  fetchTuneById: async (id: number) => {
    h.asked.push(id);
    if (h.fail) throw new Error('nope');
    return { id, name: 'Kesh', type: 'jig', settings: [{ id: 1, key: 'Gmajor' }] };
  },
}));
const { TuneLookupField } = await import('./ManualTunePick');
const { CARD_INDEX, THESESSION_INDEX } = await import('../recognition/indexedId');

const type55 = async (indexes: string[], fail: boolean) => {
  Object.assign(h, { on: indexes, fail, asked: [] });
  const box = document.createElement('div');
  document.body.append(box);
  await act(async () => { render(<TuneLookupField autoFocus={false} onResolved={() => {}} />, box); });
  const input = box.querySelector('input')!;
  await act(async () => { input.value = '55'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  await act(async () => { await new Promise(r => setTimeout(r, 300)); });
  return h.asked;
};

it('asks TheSession for a number only when its index is on, and once', async () => {
  expect(await type55([CARD_INDEX, 'friend'], false)).toEqual([]);
  expect(await type55([THESESSION_INDEX, 'friend', CARD_INDEX], true)).toEqual([55]);
  expect(await type55(['friend', THESESSION_INDEX], false)).toEqual([55]);
});
