// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { DetectionAlternate } from '../model';

vi.mock('./BoundEditor', () => ({
  resetAction: () => ({ label: 'Reset', onClick: () => {} }),
  BoundEditor: ({ identitySlot, onDraft }: { identitySlot: (d: object) => preact.ComponentChildren; onDraft: (d: object) => void }) => (
    <div><button class="move" onClick={() => onDraft({ start: 12, end: 60, twins: [] })} />{identitySlot({ start: 10, end: 60 })}</div>
  ),
}));
vi.mock('./abcPreview', () => ({ TuneFacts: () => null }));
const tune = { tuneId: 'thesession:1', settingId: 'thesession:1', dance: 'reel', meter: '4/4', meanScore: 0 } as DetectionAlternate;
vi.mock('./ManualTunePick', () => ({
  TuneLookupField: ({ onResolved }: { onResolved: (d: DetectionAlternate) => void }) => <button class="pick" onClick={() => onResolved(tune)} />,
}));

const { showAddDetection } = await import('./AddDetection');
const { ModalHost } = await import('../../components/modal');
const { closeTopOverlay, overlayCount } = await import('../../components/overlayStack');

const onAdd = vi.fn();
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const labels = () => Array.from(document.querySelectorAll('button')).map(b => b.textContent);
const last = (label: string) => Array.from(document.querySelectorAll('button')).filter(b => b.textContent === label).pop()!;
const escape = () => act(async () => { closeTopOverlay(); });

let host: HTMLElement;
beforeEach(async () => {
  onAdd.mockClear();
  host = document.createElement('div'); document.body.append(host);
  await act(async () => { render(<ModalHost />, host); });
  await act(async () => { showAddDetection({ seed: { start: 10, end: 60 }, anns: [], duration: 100, getAudio: async () => undefined, onAdd }); });
});
afterEach(async () => { await act(async () => { render(null, host); }); host.remove(); });

it('closes at once when nothing was done', async () => {
  await escape();
  expect(overlayCount()).toBe(0);
});

it('asks before dropping bounds already set, with nothing to add yet', async () => {
  await click(document.querySelector('.move')!);
  await escape();
  expect(overlayCount()).toBe(2);
  expect(labels().filter(l => l === 'Add')).toHaveLength(1); // the dialog's own
  await click(last('Discard'));
  expect(overlayCount()).toBe(0);
  expect(onAdd).not.toHaveBeenCalled();
});

it('offers to add once a tune is chosen', async () => {
  await click(document.querySelector('.pick')!);
  await escape();
  await click(last('Add'));
  expect(overlayCount()).toBe(0);
  expect(onAdd).toHaveBeenCalledTimes(1);
});
