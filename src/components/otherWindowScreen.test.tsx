// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act } from 'preact/test-utils';

const win = vi.hoisted(() => ({ claimIfFree: vi.fn(), takeUserWindow: vi.fn() }));
vi.mock('../services/userWindow', () => win);

import { waitForUserWindow } from './otherWindowScreen';
import { t } from '../services/i18nService';

let root: HTMLElement;
let taken: ReturnType<typeof vi.fn>;
const button = (key: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent === t(key as never));

async function show(onOtherUser: (() => void) | null = null): Promise<void> {
  root = document.createElement('div');
  document.body.append(root);
  taken = vi.fn();
  await act(() => { void waitForUserWindow(root, 'u', onOtherUser).then(taken as () => void); });
}
/** And the answer it waits for, drawn. */
const click = (key: string) => act(async () => {
  button(key)!.click();
  await new Promise(r => setTimeout(r, 0));
});

beforeEach(() => {
  win.claimIfFree.mockReset().mockResolvedValue(false);
  win.takeUserWindow.mockReset().mockResolvedValue(true);
});

describe('the notice of a user open in another window', () => {
  it('says so, and opens nothing by itself', async () => {
    await show();
    expect(root.textContent).toContain(t('otherWindow.title'));
    expect(button('otherWindow.otherUser')).toBeUndefined();
    expect(taken).not.toHaveBeenCalled();
  });

  it('« use here » takes the user', async () => {
    await show();
    await click('otherWindow.useHere');
    expect(win.takeUserWindow).toHaveBeenCalledWith('u');
    expect(taken).toHaveBeenCalledTimes(1);
    expect(button('otherWindow.useHere')!.disabled).toBe(true);
  });

  it('says why when the other window is busy, and can be asked again', async () => {
    win.takeUserWindow.mockResolvedValueOnce(false);
    await show();
    await click('otherWindow.useHere');
    expect(root.textContent).toContain(t('otherWindow.busy'));
    expect(taken).not.toHaveBeenCalled();
    await click('otherWindow.useHere');
    expect(taken).toHaveBeenCalledTimes(1);
  });

  it('opens on coming back to it once the other window is closed', async () => {
    await show();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(taken).not.toHaveBeenCalled();
    win.claimIfFree.mockResolvedValue(true);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(taken).toHaveBeenCalledTimes(1);
  });

  it('leaves for the welcome screen when there is another user', async () => {
    const other = vi.fn();
    await show(other);
    await click('otherWindow.otherUser');
    expect(other).toHaveBeenCalledTimes(1);
    expect(taken).not.toHaveBeenCalled();
  });
});
