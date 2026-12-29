// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

// A take the browser gives no length for (2026-12-29): refused, it was lost —
// it is in memory only until it is kept.

const probe = vi.hoisted(() => ({ duration: null as number | null }));
const kept = vi.hoisted(() => [] as Array<{ duration: number }>);
const said = vi.hoisted(() => ({ alerts: 0 }));
vi.mock('../../session/audio/sources', () => ({ probeAudioDuration: async () => probe.duration }));
vi.mock('../audioDb', () => ({
  putPendingTake: async (t: { duration: number }) => { kept.push(t); },
  getPendingTake: async () => undefined, deletePendingTake: async () => {},
}));
vi.mock('../../components/modal', () => ({ alertModal: () => { said.alerts++; } }));

const { startSetup, setup } = await import('./state');
const take = () => new Blob(['x'], { type: 'audio/webm' });

beforeEach(() => { probe.duration = null; kept.length = 0; said.alerts = 0; setup.value = null; });

it('is kept, with the length its recorder counted', async () => {
  expect(await startSetup(take(), 'take', 'mic', null, { duration: 120 })).toBe(true);
  expect(kept).toMatchObject([{ duration: 120 }]);
  expect(setup.value).toMatchObject({ from: 0, to: 120 });
});

it('the file\'s own length, when it is known, comes first', async () => {
  probe.duration = 119.4;
  await startSetup(take(), 'take', 'mic', null, { duration: 120 });
  expect(setup.value!.source.duration).toBe(119.4);
});

it('a file of no known length is still refused', async () => {
  expect(await startSetup(take(), 'file', 'file')).toBe(false);
  expect(said.alerts).toBe(1);
});
