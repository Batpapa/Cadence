// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppState, Attachment, FileAttachment, FileEntry } from '../types';
import type { PreviewModalOpts } from './viewerShared';

// A file opened from a card's list is written where it stands by the time of
// the write, not where it stood at the opening (2026-12-29): the list may lose
// or move an attachment under an open viewer, when a Drive pull arrives. The
// text of a score then replaced an MP3.

interface Opened { entry: FileEntry; save?: (data: string) => unknown; opts?: PreviewModalOpts }
const h = vi.hoisted(() => ({ opened: [] as unknown[] }));
vi.mock('./fileViewer', () => ({
  showPreviewModal: (entry: unknown, save: unknown, opts: unknown) => { h.opened.push({ entry, save, opts }); },
}));

const { appState, mutate, openEphemeralUser } = await import('../store');
const { AttachmentList, openCardScore } = await import('./attachmentList');
const { ownedContentOptions } = await import('./ownedContent');
const { updateCardFile, updateOwnedFile } = await import('../services/cardFiles');
const { ModalHost, closeAllModals } = await import('./modal');

const file = (itemId: string, name: string, mimeType: string, text: string): FileAttachment =>
  ({ type: 'file', itemId, name, mimeType, data: btoa(text) });
const list = (): Attachment[] => [
  file('N', 'note.md', 'text/markdown', 'words'),
  file('A', 'tune.abc', 'text/vnd.abc', 'X: 1\nK: D\nabc|'),
  file('M', 'take.mp3', 'audio/mpeg', 'ID3'),
];
const files = () => (appState.value.decks['d']!.attachments ?? []) as FileAttachment[];
const named = () => files().map(a => a.name + '=' + atob(a.data));
const drop = (itemId: string) => mutate(s => { const d = s.decks['d']!; d.attachments = d.attachments!.filter(a => a.itemId !== itemId); });
const last = () => h.opened.at(-1) as Opened;
const options = () => ownedContentOptions('deck', 'd', files());

let box: HTMLElement;
beforeEach(() => {
  h.opened.length = 0;
  openEphemeralUser({
    id: 'u', name: 'u', currentProfileId: 'p', profileIds: ['p'], profiles: { p: { id: 'p', name: 'p' } },
    cards: { c: { id: 'c', name: 'c', tags: [], defaultImportance: 1, content: { attachments: list() } } },
    decks: { d: { id: 'd', name: 'D', entries: [], attachments: list() } },
    cardWorks: {}, folders: {}, rootDeckIds: ['d'], rootFolderIds: [],
  } as unknown as AppState, { view: 'library' });
  box = document.createElement('div');
  document.body.append(box);
});
afterEach(async () => { await act(async () => { closeAllModals(); render(null, box); }); box.remove(); });

describe('a file whose place changed since it was opened', () => {
  it('is saved, renamed and starred where it stands now', async () => {
    openCardScore(options());
    await vi.waitFor(() => expect(h.opened).toHaveLength(1));
    await drop('N');

    await last().save!(btoa('EDITED'));
    last().opts!.onRename!('renamed.abc');
    last().opts!.onSetPreferredIndex!(2);
    await vi.waitFor(() => expect(files()[0]!.preferredIndex).toBe(2));
    expect(named()).toEqual(['renamed.abc=EDITED', 'take.mp3=ID3']);
  });

  it('is not saved over another once it is gone, and says so', async () => {
    openCardScore(options());
    await vi.waitFor(() => expect(h.opened).toHaveLength(1));
    await drop('A');

    expect(await last().save!(btoa('EDITED'))).toBe('failed');
    last().opts!.onRename!('renamed.abc');
    last().opts!.onSetPreferredIndex!(2);
    await Promise.resolve();
    expect(named()).toEqual(['note.md=words', 'take.mp3=ID3']);
    expect(files()[1]!.preferredIndex).toBeUndefined();
  });

  it('is the one removed, by a question answered after the list moved', async () => {
    await act(async () => { render(<><AttachmentList options={options()} /><ModalHost /></>, box); });
    const bins = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter(b => /remove|delete/i.test(b.title));
    await act(async () => { bins[1]!.click(); });
    await drop('N');
    const yes = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).at(-1)!;
    await act(async () => { yes.click(); });
    await vi.waitFor(() => expect(named()).toEqual(['take.mp3=ID3']));
  });
});

describe('a write into a file by its id', () => {
  it('finds it on a card too, and rejects when it is gone', async () => {
    await mutate(s => { s.cards['c']!.content.attachments.shift(); });
    await updateCardFile('c', 1, btoa('EDITED'), 'A');
    const now = () => (appState.value.cards['c']!.content.attachments as FileAttachment[]).map(a => atob(a.data));
    expect(now()).toEqual(['EDITED', 'ID3']);

    await mutate(s => { s.cards['c']!.content.attachments.shift(); });
    await expect(updateCardFile('c', 0, btoa('AGAIN'), 'A')).rejects.toThrow('attachment_gone');
    expect(now()).toEqual(['ID3']);
    await expect(updateOwnedFile({ kind: 'deck', id: 'gone' }, 0, btoa('x'))).rejects.toThrow('attachment_gone');
  });
});
