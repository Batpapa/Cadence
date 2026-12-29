// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppContext } from '../../types';
import type { Detection } from '../model';

// The clip button of a detection, given to another tune after a clip was
// attached — or after it failed to be: the row is the same (keyed by the
// detection), so it kept the state of the previous card.

const h = vi.hoisted(() => {
  const card = (id: string, n: number) => ({ id, name: id, tags: [], content: { attachments: [] as unknown[] }, externalId: `thesession:${n}`, type: 'tune' });
  return { user: { cards: { a: card('a', 1), b: card('b', 2) }, modules: {}, preferences: {} }, fails: false };
});
const mutate = async (fn: (s: typeof h.user) => void) => { fn(h.user); };
vi.mock('../../store', () => ({ getContext: () => ({ user: h.user, mutate }), navigate: () => {}, appState: { value: h.user } }));
vi.mock('../detections', () => ({
  clipPadding: () => 0,
  cardOfTuneId: (id: string, cards: typeof h.user.cards) => Object.values(cards).find(c => c.externalId === id),
  cardsByExternalTuneId: (cards: typeof h.user.cards) => (id: string) => Object.values(cards).find(c => c.externalId === id),
}));
vi.mock('../audio/clipExtract', async (orig) => ({
  ...(await orig<object>()),
  extractClip: async (_a: Blob, _s: number, _e: number, _p: number, onProgress?: (r: number) => void) => {
    onProgress?.(1);
    if (h.fails) throw new Error('unreadable');
    return { blob: new Blob(['x']), extension: 'mp3' };
  },
}));
vi.mock('../../services/attachmentStore', () => ({
  attachmentFor: async (e: object) => ({ type: 'file', ...e }), uploadAttachmentSoon: () => {}, condemnAttachmentFile: async () => {},
}));
const { ClipControls } = await import('./clips');

const session = { id: 'session-1234', name: 'S', date: null, duration: 100 } as unknown as Parameters<typeof ClipControls>[0]['session'];
let box: HTMLElement;
const draw = (tune: string) => act(async () => {
  render(<ClipControls ann={{ id: 'd1', tuneId: tune, settingId: tune, title: 't', start: 10, end: 20 } as unknown as Detection}
    session={session} audioAvailable getAudio={async () => new Blob(['x'])} ctx={{ user: h.user, mutate } as unknown as AppContext} />, box);
});
const attach = () => box.querySelectorAll('button')[1] as HTMLButtonElement;
const press = async () => {
  await act(async () => { attach().click(); });
  await act(async () => { await new Promise(r => setTimeout(r, 150)); });
};

describe('a detection given to another tune', () => {
  beforeEach(() => { box = document.createElement('div'); h.fails = false; h.user.cards.a.content.attachments = []; });

  it('can have its clip attached again, to the other card', async () => {
    await draw('thesession:1');
    await press();
    expect(h.user.cards.a.content.attachments).toHaveLength(1);
    await draw('thesession:2');
    expect(attach().disabled).toBe(false);
    expect(attach().textContent).toBe('');
  });

  it('no longer shows the failure of the previous one, which stays locked until then', async () => {
    h.fails = true;
    await draw('thesession:1');
    await press();
    expect(attach().disabled).toBe(true);
    expect(attach().textContent).toContain('unreadable');
    await draw('thesession:2');
    expect(attach().disabled).toBe(false);
    expect(attach().textContent).toBe('');
  });
});
