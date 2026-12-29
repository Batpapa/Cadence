// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { signal } from '@preact/signals';

// Renamed while its score is open (2026-12-29): the viewer holds the text it
// was mounted with, and the next edit wrote the old title back over the new.

const store = vi.hoisted(() => ({ full: false, state: null as unknown as { value: { modules: Record<string, unknown> } } }));
vi.mock('../../store', () => ({
  get appState() { return store.state; },
  // As the real one: on screen at once, whatever the device then answers.
  mutate: async (fn: (s: unknown) => void) => {
    const next = structuredClone(store.state.value); fn(next); store.state.value = next;
    if (store.full) throw new DOMException('full', 'QuotaExceededError');
  },
  navigate: () => {}, routeSignal: { value: {} }, navEntry: { value: 0 }, getContext: () => ({}),
}));
const audio = vi.hoisted(() => ({ transcriptionAudio: null as unknown, transcriptionDownloads: {} }));
vi.mock('../audioSync', () => audio);

interface Mounted { text: string; typed: string | null; save: (text: string) => Promise<string> }
const mounted = vi.hoisted(() => [] as Mounted[]);
vi.mock('../../components/scoreViewer', () => ({
  mountScoreViewer: (_host: HTMLElement, o: { text: string; save: Mounted['save'] }) => {
    const m: Mounted = { text: o.text, typed: null, save: o.save };
    mounted.push(m);
    return { pendingText: () => m.typed, guardLeave: () => false, dispose: () => {} };
  },
}));
vi.mock('../../session/ui/ScoreFollowView', () => ({ mountScoreFollow: () => {} }));
vi.mock('./setup', () => ({ SOURCE_ICON: { mic: () => null }, sourceName: () => '', startRedo: () => {} }));
vi.mock('./library', () => ({ abcHeader: () => '' }));
vi.mock('./cardModals', () => ({ showAddToCard: () => {} }));
vi.mock('./AddedTo', () => ({ AddedTo: () => null }));
vi.mock('./realign', () => ({ runRealign: () => {} }));
vi.mock('./exportModal', () => ({ showExportAbcModal: () => {} }));
vi.mock('../../services/driveService', () => ({ COMPANION_GONE: 'gone', isDriveConnected: () => false, readCompanionRange: () => {}, trashCompanionFile: () => {} }));

const record = () => (store.state.value.modules['transcription'] as { transcriptions: Record<string, { name: string; draft: string; abc?: string }> }).transcriptions.t1!;
const tick = () => act(async () => { await new Promise(r => setTimeout(r, 10)); });
let host: HTMLElement;

beforeEach(async () => {
  mounted.length = 0;
  store.full = false;
  store.state = signal({ modules: { transcription: { transcriptions: { t1: {
    id: 't1', name: 'Recording 1', createdAt: 0, source: 'mic', origin: '', duration: 12, mimeType: 'audio/webm', from: 0, to: 12, settings: {},
    draft: 'X: 1\nT: Recording 1\nM: 4/4\nK: Gmaj\nGABc|',
  } } } } }) as never;
  audio.transcriptionAudio = { load: async () => undefined, autoUploadState: signal({}), downloadProgress: signal({}), arrivals: signal(new Set()) };
  const { TranscriptionScreen } = await import('./screen');
  host = document.createElement('div');
  document.body.appendChild(host);
  await act(async () => { render(<TranscriptionScreen id="t1" />, host); });
  await tick();
});
afterEach(() => { render(null, host); host.remove(); });

async function rename(name: string) {
  await act(async () => { host.querySelector('h1')!.click(); });
  const input = host.querySelector('input')!;
  await act(async () => { input.value = name; input.dispatchEvent(new Event('input', { bubbles: true })); });
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await tick();
}
const viewer = () => mounted[mounted.length - 1]!;

it('the score opens again under the new title, and an edit keeps it', async () => {
  await rename('The Kesh');
  expect(viewer().text).toContain('T: The Kesh');
  await act(async () => { await viewer().save(viewer().text.replace('GABc', 'GABd')); });
  expect(record()).toMatchObject({ name: 'The Kesh', abc: expect.stringMatching(/T: The Kesh[^]*GABd/) });
});

it('what was typed and not saved yet is kept', async () => {
  viewer().typed = viewer().text.replace('GABc', 'GABd');
  await rename('The Kesh');
  expect(viewer().text).toContain('T: The Kesh');
  expect(viewer().text).toContain('GABd');
  expect(record().abc).toBe(viewer().text);
});

it('a score titled otherwise is left as it is', async () => {
  await act(async () => { await viewer().save(viewer().text.replace('T: Recording 1', 'T: Kesh Jig')); });
  await rename('My recording');
  expect(mounted).toHaveLength(1);
  expect(record().abc).toContain('T: Kesh Jig');
});

it.each([true, false])('renamed on a full device, what is typed next is still written (something pending: %s)', async typing => {
  if (typing) viewer().typed = viewer().text.replace('GABc', 'GABe');
  store.full = true;
  await rename('The Kesh');
  store.full = false;
  expect(viewer().text).toContain('T: The Kesh');
  if (typing) expect(viewer().text).toContain('GABe');
  await act(async () => { await viewer().save(viewer().text.replace(/GAB./, 'GABd')); });
  expect(record()).toMatchObject({ name: 'The Kesh', abc: expect.stringMatching(/T: The Kesh[^]*GABd/) });
});
