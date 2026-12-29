// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { closeAllModals, closeModal, confirmModal, ModalHost, promptModal, showModal } from './modal';
import { closeTopOnEscape } from './overlayStack';
import { holdInert } from './dialogLayer';

let touch = false;
let app: HTMLElement;

beforeEach(async () => {
  touch = false;
  // focusIfDesktop and the give-back ask the same question: a mouse, or a finger.
  vi.stubGlobal('matchMedia', () => ({ matches: !touch }));
  document.body.innerHTML = '<div id="app"><button id="bin">bin</button><input id="name"><div id="host"></div></div>';
  app = document.getElementById('app')!;
  await act(() => render(<ModalHost />, document.getElementById('host')!));
});
afterEach(async () => { await act(() => closeAllModals()); render(null, $('host')); vi.useRealTimers(); vi.unstubAllGlobals(); });

const $ = (id: string) => document.getElementById(id)!;
const frames = () => Array.from(document.querySelectorAll<HTMLElement>('[role=dialog]'));
const inert = (el: Element) => el.hasAttribute('inert');
const open = (title: string, body = document.createElement('p')) => act(() => showModal(title, body, []));

describe('a dialog', () => {
  it('is announced by its title, and takes the focus from the button under it', async () => {
    $('bin').focus();
    await act(() => confirmModal('Delete the card?', 'gone', 'Delete', () => {}));
    const [frame] = frames();
    expect(frame!.getAttribute('aria-label')).toBe('Delete the card?');
    expect(document.activeElement).toBe(frame);
    expect(inert(app)).toBe(true);
  });

  it('never scrolls to what it focuses', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    $('bin').focus({ preventScroll: true });
    await open('t');
    await act(() => closeModal());
    expect(focus.mock.calls.every(([o]) => o?.preventScroll)).toBe(true);
    focus.mockRestore();
  });

  it('gives the focus back as it closes, before anything else runs', async () => {
    $('bin').focus();
    await open('t');
    closeModal();
    expect(inert(app)).toBe(false);
    expect(document.activeElement).toBe($('bin'));
  });

  it('leaves the focus where its action put it', async () => {
    $('bin').focus();
    await open('t');
    $('name').focus();
    await act(() => closeModal());
    expect(document.activeElement).toBe($('name'));
  });

  it('does not go back to a button the mouse had pressed: Space would open it again', async () => {
    $('bin').focus();
    const matches = vi.spyOn($('bin'), 'matches').mockReturnValue(false);
    await open('t');
    await act(() => closeModal());
    expect(document.activeElement).toBe(document.body);
    matches.mockRestore();
  });

  it('goes back to a field, but not on a phone, whose keyboard would come up', async () => {
    for (const phone of [false, true]) {
      touch = phone;
      $('name').focus();
      await open('t');
      await act(() => closeModal());
      expect(document.activeElement).toBe(phone ? document.body : $('name'));
    }
  });

  it('never takes the focus from a field of its own', async () => {
    vi.useFakeTimers();
    $('bin').focus();
    await act(() => promptModal('Rename', 'Name', 'old', () => {}));
    vi.advanceTimersByTime(30);
    const field = document.activeElement as HTMLInputElement;
    expect(field.value).toBe('old');
    expect(field.labels![0]!.textContent).toBe('Name');
    await open('over it');
    await act(() => closeModal());
    expect(document.activeElement).toBe(field);
  });
});

describe('dialogs over one another', () => {
  it('leave only the one on top awake, and what is laid on the body alone', async () => {
    const list = document.body.appendChild(document.createElement('div'));
    await open('a');
    await open('b');
    const [a, b] = frames();
    expect([a, b].map(f => inert(f!.parentElement!))).toEqual([true, false]);
    expect(inert(list)).toBe(false);
    await act(() => closeModal());
    expect(inert(a!.parentElement!)).toBe(false);
    expect(document.activeElement).toBe(a);
    expect(inert(app)).toBe(true);
  });

  it('go back to what opened them all when they close together', async () => {
    $('bin').focus();
    await open('a');
    await open('b');
    await act(() => closeAllModals());
    expect(document.activeElement).toBe($('bin'));
    expect(inert(app)).toBe(false);
  });

  it('go back there too when one hands over to the next', async () => {
    $('bin').focus();
    await open('a');
    await act(() => { closeModal(); showModal('b', document.createElement('p'), []); });
    expect(frames()).toHaveLength(1);
    await act(() => closeModal());
    expect(document.activeElement).toBe($('bin'));
  });
});

it('Escape closes the dialog that has the focus, and only that one', async () => {
  closeTopOnEscape();
  await open('a');
  await open('b');
  await act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  expect(frames().map(f => f.getAttribute('aria-label'))).toEqual(['a']);
});

it('what two hold inert wakes with the last', () => {
  const [first, second] = [holdInert(app), holdInert(app)];
  first(); first();
  expect(inert(app)).toBe(true);
  second();
  expect(inert(app)).toBe(false);
});
