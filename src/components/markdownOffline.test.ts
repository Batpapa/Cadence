// @vitest-environment jsdom
// Apart from markdown.test.ts: the module installs one listener on the
// document, and this one loads it afresh.
import { expect, it, vi } from 'vitest';

it('keeps the hidden passages hidden, and renders the next note once it can be', async () => {
  let offline = true;
  const real = await vi.importActual<typeof import('marked')>('marked');
  vi.doMock('marked', () => ({ get marked() { if (offline) throw new TypeError('Failed to fetch'); return real.marked; } }));
  const { renderNotes } = await import('./markdown');

  const first = renderNotes('In English: ||dog||');
  await vi.waitFor(() => expect(first.textContent).toBe('In English: dog'));
  const hidden = first.querySelector('.spoiler')!;
  expect(hidden.textContent).toBe('dog');
  document.body.append(first);
  (hidden as HTMLElement).click();
  expect(hidden.classList.contains('spoiler-revealed')).toBe(true);

  offline = false;
  const next = renderNotes('**bold**');
  await vi.waitFor(() => expect(next.querySelector('strong')).not.toBeNull());
});
