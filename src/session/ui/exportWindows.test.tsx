// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'preact/test-utils';
import type { AppState } from '../../types';
import type { Analysis } from '../model';

// The export window closed while the recording comes down from Drive: nothing
// goes to the share server, no file is saved, and the window opened since stays
// (2026-12-29).

const { calls, drive } = vi.hoisted(() => ({
  calls: [] as string[],
  drive: { arrive: (_b: Blob) => {}, signal: undefined as AbortSignal | undefined },
}));
const user = { cards: {}, modules: {}, preferences: {} } as unknown as AppState;
vi.mock('../../store', () => ({ getContext: () => ({ user }), navigate: () => {}, appState: { value: user }, mutate: async () => {}, navEntry: { peek: () => null, value: null } }));
vi.mock('../db', async (orig) => ({
  ...(await orig<typeof import('../db')>()),
  loadSessionAudio: async () => undefined,
  probeSyncedAudio: async () => ({ status: 'ok', bytes: 1000 }),
  downloadSyncedAudioOnce: (_id: string, _p: unknown, signal?: AbortSignal) => {
    drive.signal = signal;
    return new Promise<Blob>(r => { drive.arrive = r; });
  },
}));
vi.mock('../../services/sessionShareService', async (orig) => ({
  ...(await orig<typeof import('../../services/sessionShareService')>()),
  shareAnalyses: async () => { calls.push('key'); return { key: 'ABCDEF', secondsRemaining: 60 }; },
  exportAnalysesFile: async () => { calls.push('file'); },
}));
vi.mock('./tuneNames', () => ({ tuneName: () => ({ text: 'x' }), useTuneNames: () => {} }));

const modal = await import('../../components/modal');
const { showShareSessionModal } = await import('./ShareSessionModal');
const { showExportAnalysesModal } = await import('./ExportAnalysesModal');
const session = { id: 's1', name: 'S', date: null, duration: 100, annotations: [], mimeType: 'audio/webm', source: 'import' } as unknown as Analysis;
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 40)); });

/** Opens the window and returns its body — detached, no ModalHost here. */
async function opened(show: () => void): Promise<HTMLElement> {
  const made: HTMLElement[] = [];
  const create = document.createElement.bind(document);
  const spy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = create(tag); made.push(el); return el;
  }) as typeof document.createElement);
  await act(async () => { show(); });
  spy.mockRestore();
  await settle();
  return made.find(e => e.tagName === 'DIV' && !e.parentElement)!;
}
const press = (body: HTMLElement, i: number) => act(async () => { Array.from(body.querySelectorAll('button'))[i]!.click(); });

beforeEach(() => { modal.closeAllModals(); calls.length = 0; });

describe.each([['file', 0], ['key', 1]] as const)('export to a %s, the window closed while Drive answers', (_what, choice) => {
  async function leftFor(body: HTMLElement) {
    await press(body, choice);
    await settle();
    await act(async () => { modal.dismissTopModal(); });
    modal.showModal('Another', document.createElement('div'), [], { guardDismiss: () => true });
    expect(drive.signal!.aborted).toBe(true);
    await act(async () => { drive.arrive(new Blob(['a'])); });
    await settle();
    expect(calls).toEqual([]);
    expect(modal.guardedModalOpen.value).toBe(true);
  }

  it('of one analysis: does nothing', async () => {
    const body = await opened(() => showShareSessionModal(session));
    await press(body, 0);   // the package, then its two destinations
    await settle();
    await leftFor(body);
  });

  it('of a selection: does nothing', async () => {
    await leftFor(await opened(() => showExportAnalysesModal({ folders: [], analyses: [{ session, folderId: null }] }, 'x')));
  });
});

it('goes through when the window stays open, and closes it', async () => {
  const body = await opened(() => showShareSessionModal(session));
  await press(body, 0);
  await settle();
  await press(body, 0);
  await settle();
  await act(async () => { drive.arrive(new Blob(['a'])); });
  await settle();
  expect(calls).toEqual(['file']);
  expect(modal.isTopModal(body)).toBe(false);
});
