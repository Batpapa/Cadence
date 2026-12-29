// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { Analysis } from '../model';

// The export windows when the browser's storage fails to give the recording:
// they stayed on "checking" for good, the formats without sound included.

vi.mock('../db', () => ({
  loadSessionAudio: async () => { throw new Error('storage broken'); },
  probeSyncedAudio: async () => null,
  downloadSyncedAudioOnce: async () => null,
}));
const sent = vi.hoisted(() => ({ file: async () => {} }));
vi.mock('../../services/sessionShareService', () => ({
  shareAnalyses: async () => ({}), exportAnalysesFile: () => sent.file(), packageSize: () => 1,
  singleContent: (session: Analysis, audio: Blob | null) => ({ folders: [], analyses: [{ session, folderId: null, audio }] }),
}));
vi.mock('./tuneNames', () => ({ tuneName: () => ({ text: 't' }), useTuneNames: () => {} }));
vi.mock('../../store', () => ({ getContext: () => ({ user: { cards: {}, preferences: {}, modules: {} } }), navigate: () => {}, appState: { value: { cards: {}, preferences: {}, modules: {} } } }));
const { ModalHost, closeAllModals } = await import('../../components/modal');
const { showShareSessionModal } = await import('./ShareSessionModal');
const { showExportAnalysesModal } = await import('./ExportAnalysesModal');

const session = { id: 's1', name: 'Evening', duration: 100, annotations: [{ id: 'd1' }] } as unknown as Analysis;
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 30)); });
const press = async (re: RegExp) => {
  const b = Array.from(document.querySelectorAll('button')).find(x => re.test(x.textContent ?? ''));
  if (!b) throw new Error(`no button ${re} in ${document.body.textContent}`);
  await act(async () => { b.click(); });
  await settle();
};
beforeEach(async () => {
  sent.file = async () => {};
  await act(async () => { closeAllModals(); });
  document.body.innerHTML = '';
  const host = document.createElement('div');
  document.body.append(host);
  await act(async () => { render(<ModalHost />, host); });
});

describe('a recording the storage fails to give', () => {
  it('leaves one analysis its other formats, and says why the sound is not there', async () => {
    await act(async () => { showShareSessionModal(session); });
    await settle();
    expect(document.body.textContent).toContain('CSV');
    expect(document.body.textContent).toContain('could not be read on this device (storage broken)');
    sent.file = async () => { throw new Error('too large'); };
    await press(/^Cadence Analysis/);
    expect(document.body.textContent).toContain('storage broken');
    await press(/^File/);
    // A file that could not be made is said too.
    expect(document.body.textContent).toContain('too large');
  });

  it('leaves several analyses their export, without the sound', async () => {
    await act(async () => { showExportAnalysesModal({ folders: [], analyses: [{ session, folderId: null }] }, 'x'); });
    await settle();
    expect(document.body.textContent).toContain('1 analysis will go without audio: its recording could not be read');
    expect(document.body.textContent).not.toContain('No recording available');
  });
});
