// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';

// A dialog waiting for an answer (a file from Drive, a link being checked) may
// be left before it comes, and another opened since. The answer then closes
// neither that one nor its question, and does nothing of what was abandoned
// (2026-12-29: a note being written went, unsaved and unasked).

const pend: { shared?: (v: unknown) => void; write?: () => void; check?: (v: unknown) => void; bytes?: (v: unknown) => void; fail?: (e: unknown) => void } = {};
vi.mock('../services/embedService', async (orig) => ({
  ...(await orig<typeof import('../services/embedService')>()),
  checkEmbed: () => new Promise(r => { pend.check = r; }),
}));
vi.mock('../services/attachmentStore', async (orig) => ({
  ...(await orig<typeof import('../services/attachmentStore')>()),
  hydratedEntry: () => new Promise((r, no) => { pend.bytes = r; pend.fail = no; }),
}));

const imports = vi.hoisted(() => ({ n: 0 }));
vi.mock('../services/sessionShareService', () => ({
  downloadSharedPackage: () => new Promise(r => { pend.shared = r; }),
  importSharedPackage: () => new Promise(r => {
    imports.n++;
    pend.write = () => r({ sessions: [], soundless: [], damagedSounds: [], damaged: false });
  }),
  importSessionFile: vi.fn(),
}));

const { ModalHost, showModal, closeAllModals } = await import('./modal');
const { showAddLinkModal } = await import('./addLinkModal');
const { withResolvedEntry } = await import('./attachmentList');
const { showImportSessionModal } = await import('../session/ui/importSessionModal');

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));
const text = () => document.body.textContent ?? '';
const button = (label: string) => Array.from(document.querySelectorAll('button')).filter(b => b.textContent === label).at(-1);
const press = async (label: string) => { button(label)!.click(); await wait(); };
const dismissTop = async () => { Array.from(document.querySelectorAll<HTMLElement>('[aria-label="Close"], [title="Close"]')).at(-1)!.click(); await wait(); };

beforeAll(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const root = document.body.appendChild(document.createElement('div'));
  render(<ModalHost />, root);
});
beforeEach(async () => { closeAllModals(); await wait(); });

/** A window with something to lose, opened once the wait was left. */
async function openEditor() {
  const guard = vi.fn(() => true);
  const body = document.createElement('p');
  body.textContent = 'NOTE BEING WRITTEN';
  showModal('Note', body, [], { guardDismiss: guard });
  await wait();
  return guard;
}

describe('a file coming down from Drive, the wait left', () => {
  const entry = { name: 'x.pdf', mimeType: 'application/pdf', data: '' };
  const left = async () => {
    const used = vi.fn();
    const done = withResolvedEntry(entry as never, used);
    await wait(1100);
    expect(text()).toContain('x.pdf');
    await dismissTop();
    expect(text()).not.toContain('x.pdf');
    await openEditor();
    return { used, done };
  };

  it('opens nothing over what was opened since', async () => {
    const { used, done } = await left();
    pend.bytes!(entry);
    await done; await wait();
    expect(text()).toContain('NOTE BEING WRITTEN');
    expect(used).not.toHaveBeenCalled();
  });

  it('says nothing of a failure either', async () => {
    const { done } = await left();
    pend.fail!(new Error('gone'));
    await done; await wait();
    expect(text()).toContain('NOTE BEING WRITTEN');
    expect(text()).not.toContain('x.pdf');
  });

  it('opens it when the wait was not left', async () => {
    const used = vi.fn();
    const done = withResolvedEntry(entry as never, used);
    await wait(1100);
    pend.bytes!(entry);
    await done; await wait();
    expect(used).toHaveBeenCalledOnce();
    expect(text()).not.toContain('x.pdf');
  });
});

describe('analyses shared by a key, being downloaded', () => {
  const asking = async () => {
    imports.n = 0;
    const done = vi.fn();
    showImportSessionModal({ navigate: vi.fn() } as never, null, done);
    await wait();
    Array.from(document.querySelectorAll('button')).find(b => b.textContent?.startsWith('Share key'))!.click();
    await wait();
    const input = document.querySelector<HTMLInputElement>('input[maxlength="6"]')!;
    input.value = 'abc123';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
    await press('Import');
    return done;
  };

  it('come in behind a window that cannot be left, once downloaded', async () => {
    const done = await asking();
    expect(imports.n).toBe(0);
    pend.shared!(new Blob());
    await vi.waitFor(() => expect(imports.n).toBe(1), 5000);
    expect(document.querySelector('input[maxlength="6"]')).toBeNull();
    expect(document.querySelectorAll('[aria-label="Close"], [title="Close"]')).toHaveLength(0);
    pend.write!();
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
  });

  it('do not come in when the window was closed, nor close what was opened since', async () => {
    const done = await asking();
    await dismissTop();
    await openEditor();
    pend.shared!(new Blob());
    await wait(50);
    expect(imports.n).toBe(0);
    expect(done).not.toHaveBeenCalled();
    expect(text()).toContain('NOTE BEING WRITTEN');
  });
});

describe('a link being checked', () => {
  const adding = async () => {
    const added: unknown[] = [];
    showAddLinkModal(a => added.push(a));
    await wait();
    const input = document.querySelector<HTMLInputElement>('input[type=url]')!;
    input.value = 'https://example.org/a.mp3';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
    await press('Add');
    return added;
  };
  const answer = async () => { pend.check!({ ok: true, title: 'a', embedUrl: 'https://example.org/a.mp3' }); await wait(); };

  it('adds nothing once Cancel was pressed, and closes nothing else', async () => {
    const added = await adding();
    await press('Cancel');
    await openEditor();
    await answer();
    expect(added).toEqual([]);
    expect(text()).toContain('NOTE BEING WRITTEN');
  });

  it('waits for the answer to "Unsaved changes?" when the ✕ was pressed', async () => {
    const added = await adding();
    await dismissTop();
    expect(text()).toContain('Unsaved changes');
    await answer();
    expect(added).toEqual([]);
    expect(text()).toContain('Unsaved changes');
    await press('Add');
    expect(added).toHaveLength(1);
    expect(document.querySelector('input[type=url]')).toBeNull();
  });

  it('adds it, and closes, when nothing was left', async () => {
    const added = await adding();
    await answer();
    expect(added).toHaveLength(1);
    expect(document.querySelector('input[type=url]')).toBeNull();
  });
});
