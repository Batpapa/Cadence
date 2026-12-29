// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { useContextMenu } from './contextMenu';

vi.mock('../services/zoomService', async (orig) => ({ ...await orig<object>(), getZoom: () => 125 }));

const picked = vi.fn();
function Host() {
  const { menu, openFrom } = useContextMenu([{ label: 'One', onClick: () => picked(1) }, { label: 'Two', onClick: () => picked(2) }]);
  return <><button id="more" onClick={openFrom}>more</button>{menu}</>;
}
const box = document.body.appendChild(document.createElement('div'));
afterEach(() => { render(null, box); picked.mockClear(); });

const menu = () => document.querySelector<HTMLElement>('[data-tour="context-menu"]');
const more = () => document.getElementById('more')!;
/** A pointer's click counts from 1, the keyboard's is 0. */
const press = (x: number, y: number, detail = 1) => act(async () => {
  more().dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y, detail }));
});
const key = (k: string) => act(async () => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
});

it('never grows past the edge of the screen it opens towards', async () => {
  Object.assign(window, { innerWidth: 800, innerHeight: 500 });
  await act(async () => { render(<Host />, box); });
  const style = () => menu()!.style;
  await press(100, 100);
  // 400 laid-out pixels high at 125 %, the point 80 down from the top.
  expect([style().top, style().maxHeight]).toEqual(['80px', '312px']);
  await press(100, 450);
  expect([style().bottom, style().maxHeight]).toEqual(['40px', '352px']);
});

it('opened with the keyboard, hangs under its button and is gone through with the arrows', async () => {
  await act(async () => { render(<Host />, box); });
  more().getBoundingClientRect = () => ({ left: 50, bottom: 100 }) as DOMRect;
  more().focus();
  await press(0, 0, 0);
  expect([menu()!.style.left, menu()!.style.top]).toEqual(['40px', '80px']);
  expect(document.activeElement!.textContent).toBe('One');
  await key('ArrowUp');
  expect(document.activeElement!.textContent).toBe('Two');
  await act(async () => { (document.activeElement as HTMLElement).click(); });
  expect(picked).toHaveBeenCalledWith(2);
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(more());
});

it('leaves the focus alone when a pointer opened it', async () => {
  await act(async () => { render(<Host />, box); });
  await press(10, 10);
  expect(menu()!.contains(document.activeElement)).toBe(false);
  await act(async () => { menu()!.querySelector('button')!.click(); });
  expect(document.activeElement).toBe(document.body);
});
