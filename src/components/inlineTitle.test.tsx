// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { InlineTitle } from './inlineTitle';

let box: HTMLElement;
let saved: string[];
let editing: boolean[];
beforeEach(async () => {
  document.body.innerHTML = '';
  box = document.createElement('div');
  document.body.append(box);
  saved = [];
  editing = [];
  await act(async () => { render(<InlineTitle value="Kesh" onSave={n => saved.push(n)} onEditing={e => editing.push(e)} />, box); });
  await act(async () => { box.querySelector('h1')!.click(); });
});
const field = () => box.querySelector('input')!;
const type = (text: string) => act(async () => { field().value = text; field().dispatchEvent(new Event('input', { bubbles: true })); });
const press = (key: string) => act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });

it('opens on a click with the focus in it, and saves on Enter', async () => {
  expect(document.activeElement).toBe(field());
  await type('  The Kesh ');
  await press('Enter');
  expect(saved).toEqual(['The Kesh']);
  expect(box.querySelector('h1')).not.toBeNull();
  expect(editing).toEqual([true, false]);
});

it('saves neither an empty name nor the same one', async () => {
  await type('   ');
  await press('Enter');
  await act(async () => { box.querySelector('h1')!.click(); });
  await press('Enter');
  expect(saved).toEqual([]);
});

it('cancels on Escape, even where removing the field blurs it', async () => {
  await type('Other');
  await act(async () => {
    const f = field();
    f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    f.dispatchEvent(new Event('blur'));
  });
  expect(saved).toEqual([]);
  // The next edit saves as usual.
  await act(async () => { box.querySelector('h1')!.click(); });
  await type('Other');
  await press('Enter');
  expect(saved).toEqual(['Other']);
});
