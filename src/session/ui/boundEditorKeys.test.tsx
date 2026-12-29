// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { Detection } from '../model';

vi.mock('../boundSuggestClient', () => ({ suggestBounds: async () => null }));
vi.mock('../audio/localWaveform', () => ({ makePeakBuffer: () => null, readInto: () => ({ cancel() {} }) }));
vi.mock('./abcPreview', () => ({ TuneFacts: () => null }));
URL.createObjectURL = () => 'blob:x';
URL.revokeObjectURL = () => {};
HTMLMediaElement.prototype.pause = () => {};

const { showBoundEditor } = await import('./BoundEditor');
const { ModalHost } = await import('../../components/modal');
const { closeTopOverlay } = await import('../../components/overlayStack');

const key = (k: string, init: KeyboardEventInit = {}) => act(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
});

// jsdom lays nothing out: every box is given a size, and what is on top is the
// last dialog drawn (onTop.ts reads it with elementFromPoint).
it('moves the bound with the arrows, but not under its own question', async () => {
  HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }) as DOMRect;
  let covered = false;
  document.elementFromPoint = () => covered ? document.body : document.querySelector('canvas');

  const host = document.createElement('div');
  document.body.append(host);
  await act(async () => { render(<ModalHost />, host); });
  const onSave = vi.fn();
  const ann = { id: 'd1', tuneId: 'thesession:1', settingId: 'thesession:1', title: 'Kesh', start: 100, end: 160, evidence: [], alternates: [] } as unknown as Detection;
  await act(async () => { showBoundEditor({ ann, anns: [ann], duration: 600, getAudio: async () => new Blob(['x']), onSave }); });
  await key('ArrowRight');
  await key('ArrowLeft', { altKey: true }); // the browser's own Back

  await act(async () => { closeTopOverlay(); }); // Escape: "unsaved changes"
  covered = true;
  for (let i = 0; i < 4; i++) await key('ArrowRight', { shiftKey: true });
  const save = Array.from(document.querySelectorAll('button')).filter(b => b.textContent === 'Save').pop()!;
  await act(async () => { save.click(); });
  expect(onSave.mock.calls[0]?.[0].start).toBe(100.25);
});
