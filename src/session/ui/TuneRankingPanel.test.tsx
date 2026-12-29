// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import type { Analysis } from '../model';

const h = vi.hoisted(() => {
  const card = (n: number) => ({ id: `c${n}`, name: `Tune ${n}`, tags: [], type: 'tune', externalId: `thesession:${n}`, content: { attachments: [] } });
  return { user: { cards: { c1: card(1), c2: card(2) }, decks: {}, deckFolders: {}, cardWorks: {}, modules: {}, preferences: {} } };
});
vi.mock('../../store', () => ({ getContext: () => ({ user: h.user, mutate: async () => {} }), navigate: () => {}, appState: { value: h.user }, mutate: async () => {} }));
vi.mock('./PassRow', () => ({ PassRow: () => null, useSlicePlayer: () => ({ audioProps: {}, probe: () => {}, stop: () => {} }) }));
vi.mock('./DetectedIn', () => ({ SetHearingRow: () => null }));
vi.mock('./TuneDeckButton', () => ({ TuneDeckButton: () => null }));
vi.mock('./tunesetShared', () => ({ TunesetDeckButton: () => null, prepareSetClip: null, fileSetClip: null, isSetClipAttached: () => false }));
vi.mock('../recognition/indexStore', () => ({ getSettingAbcMeta: async () => null, getSettingAbcMetaSync: () => null, onTuneIndexCached: () => () => {} }));
vi.mock('./tuneNames', () => ({ tuneName: (d: { title?: string; tuneId: string }) => ({ text: d.title ?? d.tuneId }), useTuneNames: () => {} }));
vi.mock('../../components/scrollRestoration', () => ({ offsetToRestore: () => 0 }));
vi.mock('./batchRunner', () => ({ showBatchProgress: () => {} }));
vi.mock('../db', () => ({ loadSessionAudio: async () => undefined }));
vi.mock('./clips', () => ({ prepareClip: async () => ({}), fileClip: () => {}, isClipAttached: () => false }));
Object.assign(globalThis, { IntersectionObserver: class { observe() {} disconnect() {} } });
const { TuneRankingPanel } = await import('./TuneRankingPanel');

type View = Parameters<typeof TuneRankingPanel>[0]['view'];
const analysis = (n: number) => ({
  id: `s${n}`, name: `s${n}`, date: '2026-01-01T20:00:00Z', duration: 100, mimeType: 'audio/webm', source: 'import',
  annotations: [{ id: `d${n}`, tuneId: `thesession:${n}`, settingId: `thesession:${n}`, title: `Tune ${n}`, dance: 'reel', meter: '4/4', start: 10, end: 90,
    confidence: 1, bucket: 'high', meanScore: .8, evidence: [], alternates: [], viterbiPick: {}, userConfirmed: false, liked: false, finalized: true }],
}) as unknown as Analysis;
const sessions = [analysis(1), analysis(2)];
let filterOn: (sessionId: string) => void;
function Panel() {
  const m = () => new Map();
  const [view, setView] = useState({
    sort: 'alpha', sortAsc: true, analyses: m(), analysesOr: true, others: m(), othersOr: false, tags: m(), tagsOr: false, kinds: m(),
    detectedFrom: '', detectedTo: '', decks: m(), decksOr: false, cardTags: m(), cardTagsOr: false, open: null,
  } as unknown as View);
  filterOn = id => setView(v => ({ ...v, analyses: new Map([[id, 'include']]) }) as View);
  return <TuneRankingPanel sessions={sessions} query="" view={view} onView={p => setView(v => ({ ...v, ...p }))} filtersShown={false} />;
}

it('the box above the list speaks of the rows shown, not of a tune a filter hides', async () => {
  const box = document.createElement('div');
  document.body.append(box);
  await act(async () => { render(<Panel />, box); });
  const boxes = () => Array.from(box.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));
  const press = (i: number) => act(async () => { boxes()[i]!.click(); });
  expect([...box.textContent!.matchAll(/Tune \d/g)].map(m => m[0])).toEqual(['Tune 2', 'Tune 1']);
  await press(1);
  expect(boxes()[0]!.indeterminate).toBe(true);
  await act(async () => { filterOn('s1'); });
  // Tune 1 alone is shown, unticked; tune 2 is still selected.
  expect(boxes().map(b => b.checked)).toEqual([false, false]);
  expect(boxes()[0]!.indeterminate).toBe(false);
  expect(box.textContent).toContain('1 of 2 selected');
  await press(0);
  expect(boxes().map(b => b.checked)).toEqual([true, true]);
  expect(box.textContent).toContain('1 of 1 selected');
  await press(0);
  expect(boxes().map(b => b.checked)).toEqual([false, false]);
});
