// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { useRef } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { ShrinkLabel, useHiddenHeaderLabels } from './studyModal';

// A layout of its own, jsdom having none: a 340 px row, a 100 px title, 100 px
// a label and 40 px for the rest of its button.
const box = (width: number) => ({ left: 0, width }) as DOMRect;
const shownLabels = (el: Element) => Array.from(el.querySelectorAll('[data-shrink-label]')).filter(l => !l.classList.contains('absolute')).length;
const observed = new Map<Element, () => void>();

vi.stubGlobal('ResizeObserver', class {
  constructor(private cb: () => void) {}
  observe(el: Element) { observed.set(el, this.cb); }
  disconnect() { for (const [el, cb] of observed) if (cb === this.cb) observed.delete(el); }
});
Range.prototype.getClientRects = () => [box(100)] as unknown as DOMRectList;
Element.prototype.getBoundingClientRect = function () {
  if (this.matches('[data-shrink-label]')) return box(100);
  if (this.matches('[data-actions]')) return box(this.children.length * 40 + shownLabels(this) * 100);
  return box(this.matches('[data-row]') ? 340 : 0);
};

function Header({ actions }: { actions: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const hidden = useHiddenHeaderLabels(ref, []);
  return (
    <div ref={ref} data-row style={{ width: '340px' }}>
      <div><h1>Home</h1></div>
      <div data-actions>
        {actions.map((a, i) => <button key={a}><ShrinkLabel shown={i >= hidden}>{a}</ShrinkLabel></button>)}
      </div>
    </div>
  );
}

const host = document.createElement('div');
document.body.append(host);
afterEach(() => act(() => { render(null, host); }));

it('makes room again when an action comes to a header already on screen', async () => {
  await act(() => { render(<Header actions={['Smart edit']} />, host); });
  expect(shownLabels(host)).toBe(1);

  // The first cards bring the Study button: the row keeps its size, only the
  // actions grow.
  await act(() => { render(<Header actions={['Smart edit', 'Study all']} />, host); });
  await act(() => { observed.get(host.querySelector('[data-actions]')!)?.(); });
  expect(shownLabels(host)).toBe(1);

  // Asked again with one label gone, the answer is the same.
  await act(() => { observed.get(host.querySelector('[data-actions]')!)?.(); });
  expect(shownLabels(host)).toBe(1);
});
