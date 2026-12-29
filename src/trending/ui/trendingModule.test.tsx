// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { TrendingModule, type TrendingRouteParams } from './trendingModule';

const week = (n: number) => new Date(Date.UTC(2026, 9, 5) + n * 7 * 86_400_000).toISOString();
const history = (weeks: number) => ({
  snapshots: Array.from({ length: weeks }, (_, i) => week(i)),
  tunes: { '1': Array.from({ length: weeks }, (_, i) => 400 + i) }, names: { '1': 'The Kesh' },
});

const host = document.body.appendChild(document.createElement('div'));
afterEach(() => { render(null, host); vi.unstubAllGlobals(); });

/** Opens the module on so many weeks, and gives what it keeps for next time. */
async function visit(weeks: number, initial?: TrendingRouteParams): Promise<TrendingRouteParams> {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  render(null, host);
  const saveParams = vi.fn<(p: TrendingRouteParams) => void>();
  await act(async () => { render(<TrendingModule initial={initial} env={{ load: async () => history(weeks), saveParams, library: false }} />, host); });
  await vi.waitFor(() => expect(saveParams).toHaveBeenCalled());
  return saveParams.mock.lastCall![0];
}

it('keeps no date that nobody chose: "up to now" stays so three weeks later', async () => {
  const kept = await visit(6);
  expect(kept.from).toBeUndefined();
  expect(kept.to).toBeUndefined();
});

it('keeps a period that was chosen', async () => {
  const chosen = { from: week(1).slice(0, 10), to: week(3).slice(0, 10) };
  expect(await visit(6, chosen)).toMatchObject(chosen);
  expect(await visit(9, chosen)).toMatchObject(chosen);
});
