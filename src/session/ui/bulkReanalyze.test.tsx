// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';

// The bulk re-analysis (2026-12-29): one analysis that fails anywhere is
// passed over like any other failure, and a tap beside the window asks before
// it ends an hour's work.

const work = vi.hoisted(() => ({
  unreadable: '',
  /** Set: an analysis goes on until called. */
  finish: null as null | (() => void),
  hangs: false,
  cancelled: 0,
}));
vi.mock('../db', () => ({
  loadSessionMeta: async (id: string) => ({ id, name: id }),
  loadLatestSessionAudio: async (id: string) => { if (id === work.unreadable) throw new Error('read failed'); return new Blob(['x']); },
  probeSyncedAudio: async () => null, downloadSyncedAudioOnce: async () => null,
}));
vi.mock('./sessionModule', () => ({
  recognitionRunning: () => false,
  reanalysisOf: async () => ({
    setCallbacks() {},
    start: () => (work.hangs ? new Promise(r => { work.finish = () => r({}); }) : Promise.resolve({})),
    cancel: () => { work.cancelled++; work.finish?.(); },
  }),
}));
vi.mock('../sessionStore', () => ({ setBulkReanalysisRunning: () => {} }));

const { ModalHost, closeAllModals } = await import('../../components/modal');
const { closeTopOverlay } = await import('../../components/overlayStack');
const { showBulkReanalyze } = await import('./bulkReanalyze');
const { t } = await import('../../services/i18nService');

const wait = () => act(async () => { await new Promise(r => setTimeout(r, 30)); });
const press = async (key: string) => {
  await act(async () => { Array.from(document.querySelectorAll('button')).filter(b => b.textContent === t(key)).pop()!.click(); });
  await wait();
};
const text = () => document.body.textContent!;
let host: HTMLElement;

beforeEach(async () => {
  Object.assign(work, { unreadable: '', finish: null, hangs: false, cancelled: 0 });
  host = document.createElement('div');
  document.body.append(host);
  await act(async () => { render(<ModalHost />, host); });
});
afterEach(async () => { await act(async () => { closeAllModals(); }); render(null, host); host.remove(); });

async function start(n: number) {
  const items = Array.from({ length: n }, (_, i) => ({ id: 'a' + i, name: 'Evening ' + i }));
  await act(async () => { showBulkReanalyze(items, () => {}); });
  await press('sessions.reanalyze.confirm');
}
const dismiss = () => act(async () => { closeTopOverlay(); });

it('one that cannot be read does not stop the next ones', async () => {
  work.unreadable = 'a1';
  await start(4);
  expect(text()).not.toContain(t('sessions.bulkReanalyze.waiting'));
  expect(text()).toContain('read failed');
  expect(text()).toContain(t('sessions.bulkReanalyze.tallyPlural', { n: 3 }));
});

it('closing the window asks first, and stops only on a yes', async () => {
  work.hangs = true;
  await start(2);
  await dismiss();
  expect(text()).toContain(t('sessions.bulkReanalyze.stopTitle'));
  expect(work.cancelled).toBe(0);
  await press('sessions.bulkReanalyze.goOn');
  expect(text()).toContain('Evening 1');
  await dismiss();
  await press('sessions.bulkReanalyze.stop');
  expect(work.cancelled).toBe(1);
  expect(text()).not.toContain('Evening 1');
});

it('done while the question is up: it goes, and nothing is asked any more', async () => {
  work.hangs = true;
  await start(1);
  await dismiss();
  await act(async () => { work.finish!(); });
  await wait();
  expect(text()).not.toContain(t('sessions.bulkReanalyze.stopTitle'));
  expect(text()).toContain(t('sessions.bulkReanalyze.tally', { n: 1 }));
  await dismiss();
  expect(text()).not.toContain('Evening 0');
});
