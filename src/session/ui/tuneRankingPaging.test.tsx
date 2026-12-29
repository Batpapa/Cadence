// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import type { Analysis, Detection } from '../model';
import type { TuneViewState } from './TuneRankingPanel';

const user = vi.hoisted(() => ({ cards: {}, decks: {}, folders: {}, cardWorks: {}, modules: {} }));
vi.mock('../../store', async (actual) => ({
  ...await actual<object>(), getContext: () => ({ user, mutate: async () => {} }), navigate: () => {}, appState: { value: user, peek: () => user },
}));
vi.mock('./PassRow', () => ({ PassRow: () => null, useSlicePlayer: () => ({ audioProps: {}, probe: () => {}, stop: () => {} }) }));
vi.mock('./TuneDeckButton', () => ({ TuneDeckButton: () => null }));
vi.mock('./tunesetShared', () => ({ TunesetDeckButton: () => null }));
vi.mock('../recognition/indexStore', () => ({ getSettingAbcMeta: async () => null, getSettingAbcMetaSync: () => null, onTuneIndexCached: () => () => {} }));
vi.mock('./tuneNames', () => ({ tuneName: (d: Detection) => ({ text: d.title ?? d.tuneId }), useTuneNames: () => {} }));

let endInSight: () => void = () => {};
globalThis.IntersectionObserver = class {
  constructor(cb: (entries: unknown[]) => void) { endInSight = () => cb([{ isIntersecting: true }]); }
  observe() {} disconnect() {}
} as unknown as typeof IntersectionObserver;

const { TuneRankingPanel } = await import('./TuneRankingPanel');

const heard = Array.from({ length: 400 }, (_, i) => ({
  id: 'd' + i, tuneId: 'thesession:' + (1000 + i), settingId: 'thesession:' + i, title: 'Tune ' + String(i).padStart(3, '0'),
  dance: 'reel', meter: '4/4', start: i * 100, end: i * 100 + 90, evidence: [], alternates: [], finalized: true,
}) as unknown as Detection);
const session = { id: 's1', name: 'S', date: '2026-01-01T20:00:00Z', duration: 40000, annotations: heard } as unknown as Analysis;

function Panel() {
  const [view, setView] = useState<TuneViewState>(() => ({
    sort: 'alpha', sortAsc: false, analyses: new Map(), analysesOr: true, others: new Map(), othersOr: false, tags: new Map(), tagsOr: false,
    kinds: new Map(), detectedFrom: '', detectedTo: '', decks: new Map(), decksOr: false, cardTags: new Map(), cardTagsOr: false, open: null,
  }));
  return <>
    <button id="turn" onClick={() => setView(v => ({ ...v, sortAsc: !v.sortAsc }))} />
    <TuneRankingPanel sessions={[session]} query="" view={view} onView={p => setView(v => ({ ...v, ...p }))} filtersShown={false} />
  </>;
}

// The open row is part of the view, which the paging took for another list.
it('keeps the rows drawn when one past the first page is opened', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const rows = () => host.querySelectorAll('.space-y-1 > .group');
  const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });
  await act(async () => { render(<Panel />, host); });
  expect(rows().length).toBe(150);
  await act(() => { endInSight(); });
  expect(rows().length).toBe(300);

  const last = rows()[299]!;
  await click(last.firstElementChild!);
  expect(rows().length).toBe(300);
  expect(rows()[299]).toBe(last);

  await click(host.querySelector('#turn')!);
  expect(rows().length).toBe(150);
});
