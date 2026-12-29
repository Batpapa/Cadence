// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { mountUserSelector, type DriveRecovery } from './userSelector';
import { t } from './services/i18nService';
import type { User } from './types';

// The welcome screen: one way in at a time, and never stuck.

const USERS = [{ id: 'u1', name: 'Anne' }] as unknown as User[];
const none = async () => {};
let root: HTMLElement;

beforeAll(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const Observer = class { observe() {} disconnect() {} unobserve() {} };
  vi.stubGlobal('ResizeObserver', Observer);
  vi.stubGlobal('IntersectionObserver', Observer);
});
beforeEach(() => { root = document.createElement('div'); document.body.replaceChildren(root); });

const button = (text: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent!.includes(text))!;
const mount = (select: (id: string) => Promise<void>, create: (name: string) => Promise<void>,
  recover: (() => Promise<DriveRecovery>) | null = null) =>
  act(() => { mountUserSelector(root, USERS, select, create, recover); });

/** Opens the name field and types in it. */
async function typeName(name: string): Promise<HTMLInputElement> {
  await act(() => { button(t('userSelector.new')).click(); });
  const input = root.querySelector('input')!;
  await act(() => { input.value = name; input.dispatchEvent(new Event('input', { bubbles: true })); });
  return input;
}
const enter = (input: HTMLInputElement) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

describe('the welcome screen', () => {
  it('makes one user of two quick presses of Enter', async () => {
    const created: string[] = [];
    await mount(none, name => { created.push(name); return new Promise(() => {}); });
    const input = await typeName('Bob');
    await act(() => { enter(input); enter(input); });
    expect(input.disabled).toBe(true);
    await act(() => { enter(input); });
    expect(created).toEqual(['Bob']);
  });

  it('says why a user could not be made, and lets it be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const create = vi.fn(async () => { throw new Error('no room'); });
    await mount(none, create);
    const input = await typeName('Bob');
    await act(async () => { enter(input); });
    expect(root.textContent).toContain(t('recovery.failed', { message: 'no room' }));
    expect(input.disabled).toBe(false);
    await act(async () => { enter(input); });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('gives the buttons back when the user is no longer there, or the recovery fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount(none, none, async () => { throw new Error('cut'); });
    await act(async () => { button('Anne').click(); });
    expect(button('Anne').disabled).toBe(false);
    await act(async () => { button(t('userSelector.recover')).click(); await new Promise(r => setTimeout(r)); });
    expect(root.textContent).toContain(t('recovery.failed', { message: 'cut' }));
    expect(button('Anne').disabled).toBe(false);
  });

  it('leaves the page alone once the app has taken its place', async () => {
    await mount(async () => { render(<p>the app</p>, root); }, none);
    await act(async () => { button('Anne').click(); });
    expect(root.innerHTML).toBe('<p>the app</p>');
  });
});
