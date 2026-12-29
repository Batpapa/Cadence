// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { Detection } from '../model';
import type { BoundEdit } from './BoundEditor';

vi.mock('./tuneNames', () => ({ tuneName: (d: { title?: string }) => ({ text: d.title ?? '' }), useTuneNames: () => {} }));
vi.mock('./abcPreview', () => ({ TuneFacts: () => null }));
vi.mock('../boundSuggestClient', () => ({ suggestBounds: async () => null }));
vi.mock('../../components/useMediaVolume', () => ({ useMediaVolume: () => {} }));
vi.mock('../audio/localWaveform', async (orig) => ({ ...(await orig<object>()), readInto: () => ({ cancel() {} }), isRead: () => false }));
vi.mock('../../store', () => ({ getContext: () => ({ user: { cards: {}, preferences: {} } }), navigate: () => {}, appState: { value: { cards: {}, preferences: {} } } }));

// What jsdom has not got: object URLs, a canvas, a media element, a layout.
const WIDTH = 350;
Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
const media = { paused: true, plays: 0 };
Object.defineProperty(HTMLMediaElement.prototype, 'paused', { configurable: true, get: () => media.paused });
Object.assign(HTMLMediaElement.prototype, {
  pause: () => { media.paused = true; }, load: () => {}, play: async () => { media.paused = false; media.plays++; },
});
const canvas = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : () => {}), set: () => true });
Object.assign(HTMLCanvasElement.prototype, { getContext: () => canvas });
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => WIDTH });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 84 });
HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: WIDTH, bottom: 84, width: WIDTH, height: 84, x: 0, y: 0, toJSON() {} });
// What is on top (onTop.ts): the editor, nothing being open over it here.
document.elementFromPoint = () => document.querySelector('canvas');
// `onpointerdown`: Preact names an event by the handler the element has.
Object.assign(HTMLElement.prototype, { setPointerCapture: () => {}, onpointerdown: null });

const { ModalHost, closeAllModals } = await import('../../components/modal');
const { showBoundEditor } = await import('./BoundEditor');

const det = (id: string, start: number, end: number) => ({
  id, title: `T${id}`, tuneId: 'thesession:1', settingId: 'thesession:1', dance: 'reel', meter: '4/4', start, end, evidence: [], alternates: [], finalized: true,
}) as unknown as Detection;
const button = (re: RegExp) => {
  const b = Array.from(document.querySelectorAll('button')).filter(x => re.test(x.textContent ?? '') || re.test(x.title)).at(-1);
  if (!b) throw new Error(`no button ${re}`);
  return b;
};
const click = (re: RegExp) => act(async () => { button(re).click(); });
const key = (k: string) => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
let saved: BoundEdit | null;
const open = async (ann: Detection, anns: Detection[], getAudio: () => Promise<Blob | undefined> = async () => new Blob(['x'])) => {
  await act(async () => { showBoundEditor({ ann, anns, duration: 1000, getAudio, onSave: e => { saved = e; } }); });
  await act(async () => { await new Promise(r => setTimeout(r, 40)); });
};

beforeEach(async () => {
  saved = null;
  media.paused = true;
  media.plays = 0;
  await act(async () => { closeAllModals(); });
  document.body.innerHTML = '';
  const host = document.createElement('div');
  document.body.append(host);
  await act(async () => { render(<ModalHost />, host); });
});

describe('the bound editor', () => {
  it('Reset lets go of a neighbour linked meanwhile', async () => {
    const a = det('a', 10, 60);
    await open(a, [det('n', 0, 8), a]);
    await click(/Snap to the end/);
    await click(/Leaves Tn/);
    await click(/^Reset$/);
    expect(button(/^Save$/).disabled).toBe(true);
    await click(/^End/);
    await key('ArrowRight');
    await click(/^Save$/);
    expect(saved).toEqual({ start: 10, end: 60.25, twins: [] });
  });

  it('Reset puts back a link there was at the opening', async () => {
    const a = det('a', 10, 60);
    await open(a, [det('n', 0, 10), a]);
    await click(/^End/);
    await key('ArrowRight');
    await click(/^Start/);
    await click(/Tn/);
    await click(/^Reset$/);
    await key('ArrowLeft');
    await click(/^Save$/);
    expect(saved).toEqual({ start: 9.75, end: 60, twins: [{ id: 'n', edge: 'end', t: 9.75 }] });
  });

  it('keeps a dragged handle under the finger, and centres the strip again on release', async () => {
    const a = det('a', 50, 100);
    await open(a, [a]);
    const end = document.querySelectorAll<HTMLElement>('.cursor-ew-resize')[1]!;
    const at = (type: string, x: number) => act(async () => {
      end.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: x, pointerId: 1 }));
    });
    // the strip shows 20 s to 130 s
    const finger = (120 - 20) / 110 * WIDTH;
    await at('pointerdown', (100 - 20) / 110 * WIDTH);
    await at('pointermove', finger);
    expect(parseFloat(end.style.left)).toBeCloseTo(finger, 0);
    await at('pointerup', finger);
    // 20 s to 150 s now
    expect(parseFloat(end.style.left)).toBeCloseTo((120 - 20) / 130 * WIDTH, 0);
  });

  it('loops on when the recording ends before the loop does', async () => {
    const a = det('a', 900, 999.5);
    await open(a, [a]);
    const audio = document.querySelector('audio')!;
    const ended = () => act(async () => { media.paused = true; audio.dispatchEvent(new Event('ended')); });
    await click(/^End/);
    await ended();
    expect(media.plays).toBe(0);
    await act(async () => { document.querySelector<HTMLElement>('.chip')!.click(); });
    expect(media.plays).toBe(1);
    await ended();
    expect(media.plays).toBe(2);
    expect(audio.currentTime).toBeCloseTo(997.5);
    // A recording cut short, over before the loop begins: nothing to go round.
    Object.defineProperty(audio, 'duration', { configurable: true, value: 990 });
    await ended();
    expect(media.plays).toBe(2);
  });

  it('says a recording that cannot be read is unreadable, not absent', async () => {
    const a = det('a', 50, 100);
    await open(a, [a], async () => { throw new Error('storage broken'); });
    expect(document.body.textContent).toContain('could not be read on this device (storage broken)');
    expect(document.body.textContent).not.toContain('Recording is not on this device');
  });
});
