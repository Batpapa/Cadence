// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { InlineStatus, RowCheckbox } from './ui';
import { PRESSABLE } from './pressable';

let host: HTMLElement;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); });
afterEach(() => { render(null, host); host.remove(); vi.useRealTimers(); });

const mouse = (el: Element, type: string, init: MouseEventInit = {}) =>
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));

describe('RowCheckbox', () => {
  const row = () => {
    const opened = vi.fn(), toggled = vi.fn();
    act(() => render(
      <div onClick={opened}><RowCheckbox checked={false} label="The Kesh" onToggle={toggled} /></div>, host));
    const box = host.querySelector('input')!;
    return { opened, toggled, box, around: box.parentElement! };
  };

  it('ticks the row, once, from a press just beside the box', () => {
    const { opened, toggled, around } = row();
    mouse(around, 'mousedown'); mouse(around, 'click');
    expect(toggled.mock.calls).toEqual([[false]]);
    expect(opened).not.toHaveBeenCalled();
  });

  it('says when Shift was held, and only for that press', () => {
    const { toggled, box, around } = row();
    mouse(around, 'mousedown', { shiftKey: true }); mouse(around, 'click', { shiftKey: true });
    box.click();
    expect(toggled.mock.calls).toEqual([[true], [false]]);
  });
});

describe('InlineStatus', () => {
  const region = () => document.querySelector('body > [role="status"]');

  it('has a success said, not a progress', () => {
    vi.useFakeTimers();
    act(() => render(<InlineStatus>3 / 10</InlineStatus>, host));
    vi.runAllTimers();
    expect(region()?.textContent ?? '').toBe('');
    act(() => render(<InlineStatus tone="success">10 cards</InlineStatus>, host));
    // The region is there before its text.
    expect(region()?.textContent).toBe('');
    vi.runAllTimers();
    expect(region()?.textContent).toBe('10 cards');
  });
});

describe('PRESSABLE', () => {
  it('gives Enter and Space the click of the row, and keeps no focus from the mouse', () => {
    const opened = vi.fn(), page = vi.fn();
    act(() => render(<div onKeyDown={page} onClick={opened}><span {...PRESSABLE}>The Kesh</span></div>, host));
    const name = host.querySelector('span')!;
    name.focus();
    for (const key of ['Enter', ' ', 'a'])
      name.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(opened).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenCalledTimes(1);
    mouse(name, 'mouseup');
    expect(document.activeElement).toBe(document.body);
  });
});
