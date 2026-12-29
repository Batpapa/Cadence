// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { CustomSelect } from './customSelect';
import { closeTopOverlay } from './overlayStack';

const box = document.body.appendChild(document.createElement('div'));
afterEach(() => render(null, box));

const list = () => document.querySelector('[role=listbox]');
const trigger = () => box.querySelector('button')!;
const open = async (detail: number) => {
  const onChange = vi.fn();
  const options = ['a', 'b', 'c'].map(v => ({ value: v, label: v }));
  await act(async () => { render(<CustomSelect value="b" options={options} onChange={onChange} />, box); });
  trigger().focus();
  await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail })); });
  return onChange;
};
const key = (k: string) => act(async () => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
});

it('opened with the keyboard, starts on the value and gives the focus back', async () => {
  const onChange = await open(0);
  expect(document.activeElement!.getAttribute('aria-selected')).toBe('true');
  const page = vi.fn();
  document.addEventListener('keydown', page);
  await key('ArrowDown');
  await key('ArrowDown');
  await key('End');
  await key('Home');
  expect(page).not.toHaveBeenCalled();
  document.removeEventListener('keydown', page);
  await act(async () => { (document.activeElement as HTMLElement).click(); });
  expect(onChange).toHaveBeenCalledWith('a');
  expect(document.activeElement).toBe(trigger());
});

it('closes on Escape and on Tab, back on its button', async () => {
  for (const close of [() => act(async () => { closeTopOverlay(); }), () => key('Tab')]) {
    await open(0);
    await close();
    expect(list()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    render(null, box);
  }
});

it('leaves the focus alone under a pointer', async () => {
  await open(1);
  expect(list()).not.toBeNull();
  expect(document.activeElement).toBe(trigger());
});
