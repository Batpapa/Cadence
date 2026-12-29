// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { render } from 'preact';
import type { AppState } from '../types';

// A backup restored, whole (2026-12-29): the real stores under it, their
// writes refused where a full device would refuse them. What did not come back
// is named and can be tried again, a library that could not be written leaves
// the one before, and nothing of it can be left half-way without a word.

vi.stubGlobal('Blob', NodeBlob);
vi.stubGlobal('File', NodeFile);

const { pushed } = vi.hoisted(() => ({ pushed: { n: 0 } }));
vi.mock('../services/driveService', async (orig) => ({
  ...(await orig<typeof import('../services/driveService')>()),
  syncToCloud: () => { pushed.n++; },
}));

const db = await import('../db');
const store = await import('../store');
const { emptyState } = await import('../services/migration');
const { ensureCurrentUser, ensureCurrentProfile } = await import('../services/userService');
const sessionDb = await import('../session/db');
const { initAttachmentDbForUser, getAttachmentBlob, putAttachmentBlob } = await import('../services/attachmentDb');
const takes = await import('../transcription/audioDb');
const { buildBackup } = await import('../services/fullBackup');
const { listSnapshots } = await import('../services/snapshotService');
const { saveFailure } = await import('../services/saveHealth');
const { updateHeld } = await import('../services/updateRequired');
const { ModalHost, closeAllModals } = await import('./modal');
const { importBackup } = await import('./restoreBackup');

const wait = (ms = 60) => new Promise(r => setTimeout(r, ms));
const text = () => document.body.textContent ?? '';
/** For what must come, however busy the machine: `wait` is for what must not. */
const comes = (check: () => unknown) => vi.waitFor(check, 5000);
const press = async (label: string) => {
  Array.from(document.querySelectorAll('button')).filter(b => b.textContent === label).at(-1)!.click();
  await wait();
};
const bytes = (n: number) => new Blob([new Uint8Array(n).fill(7)], { type: 'audio/webm' });
const analysis = (id: string, name: string) =>
  ({ id, name, date: '2026-01-01T20:00:00Z', duration: 1, mimeType: 'audio/webm', source: 'import', annotations: [] });

const realPut = IDBObjectStore.prototype.put;
/** Writes refused as a full device refuses them, where `where` says so. */
const refuse = (where: (s: IDBObjectStore, key: unknown) => boolean) => {
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
    if (where(this, k)) throw new DOMException('full', 'QuotaExceededError');
    return k === undefined ? realPut.call(this, v) : realPut.call(this, v, k);
  } as typeof realPut;
};

let n = 0;
/** A new user, open, with an empty library. */
async function open(): Promise<AppState> {
  const s = emptyState();
  s.id = 'user-' + ++n;
  ensureCurrentUser(s); ensureCurrentProfile(s);
  await db.saveUser(s);
  store.commitState(s);
  await sessionDb.initSessionDbForUser(s.id);
  initAttachmentDbForUser(s.id);
  takes.initTranscriptionDbForUser(s.id);
  return s;
}

/** A backup of two analyses, one attachment, one transcription and a take,
 *  read on a device that has none of it. */
async function backupOfAll(): Promise<File> {
  const s = structuredClone(await open());
  s.cards = { c1: { id: 'c1', name: 'Cooley', defaultImportance: 1, tags: [], content: { attachments: [
    { type: 'file', id: 'a1', name: 'reel.mp3', mimeType: 'audio/mpeg', data: '', external: { id: 'x1', bytes: 900_000 } },
  ] } } } as unknown as AppState['cards'];
  s.modules = {
    'tune-analyser': { sessions: { s1: analysis('s1', 'Mardi'), s2: analysis('s2', 'Jeudi') } },
    'transcription': { transcriptions: { t1: { id: 't1', name: 'Untitled reel', mimeType: 'audio/webm' } } },
  };
  await sessionDb.saveSessionAudio('s1', bytes(500), false);
  await sessionDb.saveSessionAudio('s2', bytes(600), false);
  await putAttachmentBlob('x1', bytes(900));
  await takes.putTranscriptionAudio('t1', bytes(700));
  await takes.putPendingTake({ audio: bytes(800), label: 'Microphone', source: 'mic', duration: 3, mimeType: 'audio/webm' });
  const zip = await buildBackup(s, async () => true, true);
  await open();
  return new File([zip!], 'b.cdbf');
}
const inLibrary = () => Object.keys((store.appState.value.modules?.['tune-analyser'] as { sessions?: object } | undefined)?.sessions ?? {});

beforeAll(async () => {
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  await db.initDb();
  render(<ModalHost />, document.body.appendChild(document.createElement('div')));
});
beforeEach(() => { closeAllModals(); saveFailure.value = null; pushed.n = 0; });
afterEach(() => { IDBObjectStore.prototype.put = realPut; });

describe('a backup restored', () => {
  it('brings everything back, the transcriptions\' recordings and the take included, and says nothing', async () => {
    const file = await backupOfAll();
    await importBackup(file, () => {});
    await wait();
    expect(inLibrary()).toEqual(['s1', 's2']);
    expect((await sessionDb.loadSessionAudio('s1'))!.size).toBe(500);
    expect((await getAttachmentBlob('x1'))!.size).toBe(900);
    expect((await takes.getTranscriptionAudio('t1'))!.size).toBe(700);
    expect((await takes.getPendingTake())!.audio.size).toBe(800);
    expect((await takes.getPendingTake())!.label).toBe('Microphone');
    expect(text()).toBe('');
  });

  it('names what a full device refused, and « Try again » writes it alone', async () => {
    const file = await backupOfAll();
    refuse((s, key) => s.name === 'audio' && key === 's2');
    await importBackup(file, () => {});
    await wait();
    expect(inLibrary()).toEqual(['s1', 's2']);
    await comes(() => expect(text()).toContain('Recording: Jeudi'));
    expect(text()).not.toContain('Mardi');
    await comes(() => expect(text()).toContain('out of room'));

    // Changed since: trying again must not bring the backup's library back over it.
    await store.mutate(s => { s.name = 'Changed since'; });
    IDBObjectStore.prototype.put = realPut;
    await press('Try again');
    await comes(async () => { expect((await sessionDb.loadSessionAudio('s2'))?.size).toBe(600); });
    await comes(() => expect(text()).toBe(''));
    expect(store.appState.value.name).toBe('Changed since');
  });

  it('stays on screen, and holds a required update, until the recordings are there', async () => {
    const file = await backupOfAll();
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const spy = vi.spyOn(sessionDb.analyserAudio, 'save').mockImplementation(async () => { await held; });
    const done = importBackup(file, () => {});
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await comes(() => expect(text()).toContain('Import backup'));
    expect(updateHeld.value).toBe(true);
    release();
    await done;
    spy.mockRestore();
    await comes(() => expect(updateHeld.value).toBe(false));
  });

  it('keeps an altered recording, and says so', async () => {
    const file = await backupOfAll();
    const raw = new Uint8Array(await file.arrayBuffer());
    // The first recording's bytes: 500 sevens after its entry's name.
    const at = Buffer.from(raw).indexOf('audio/s1.webm') + 'audio/s1.webm'.length + 100;
    expect(raw[at]).toBe(7);
    raw[at] = 8;
    await importBackup(new File([raw], 'b.cdbf'), () => {});
    await wait();
    expect((await sessionDb.loadSessionAudio('s1'))!.size).toBe(500);
    await comes(() => expect(text()).toContain('damaged in the backup'));
    await comes(() => expect(text()).toContain('Mardi'));
  });

  it('sets the library it replaces aside, and drops what the backup does not name', async () => {
    const file = await backupOfAll();
    await store.mutate(s => { s.cards = { mine: { id: 'mine', name: 'Mine', defaultImportance: 1, tags: [], content: { attachments: [] } } } as never; s.abcTempoPercent = 80; });
    await importBackup(file, () => {});
    await wait();
    expect(Object.keys(store.appState.value.cards)).toEqual(['c1']);
    expect(store.appState.value.abcTempoPercent).toBeUndefined();
    const [snap] = await listSnapshots(store.appState.value.id);
    expect(snap).toMatchObject({ reason: 'import', cards: 1 });
  });

  it('asks again when the library could not be set aside, and does nothing until answered', async () => {
    const file = await backupOfAll();
    await store.mutate(s => { s.cards = { mine: { id: 'mine', name: 'Mine', defaultImportance: 1, tags: [], content: { attachments: [] } } } as never; });
    refuse(s => s.name === 'snapshots');
    const left = vi.fn();
    await importBackup(file, left);
    await wait();
    await comes(() => expect(text()).toContain('could not be set aside'));
    expect(left).not.toHaveBeenCalled();
    expect(Object.keys(store.appState.value.cards)).toEqual(['mine']);
    await press('Replace');
    await comes(() => expect(Object.keys(store.appState.value.cards)).toEqual(['c1']));
  });

  it('leaves the library as it was when it could not be replaced, with nothing to come later', async () => {
    const file = await backupOfAll();
    await store.mutate(s => { s.cards = { mine: { id: 'mine', name: 'Mine', defaultImportance: 1, tags: [], content: { attachments: [] } } } as never; });
    pushed.n = 0;
    refuse(s => s.name === 'user');
    await importBackup(file, () => {});
    await wait();
    await comes(() => expect(text()).toContain('Import failed'));
    expect(Object.keys(store.appState.value.cards)).toEqual(['mine']);
    expect(saveFailure.value).toBeNull();
    expect(pushed.n).toBe(0);
    expect(await sessionDb.loadSessionAudio('s1')).toBeUndefined();
  });

  it('never puts a take over the one waiting here', async () => {
    const file = await backupOfAll();
    await takes.putPendingTake({ audio: bytes(50), label: 'Mine', source: 'mic', duration: 1, mimeType: 'audio/webm' });
    await importBackup(file, () => {});
    await wait();
    expect((await takes.getPendingTake())!.label).toBe('Mine');
    await comes(() => expect(text()).toContain('already waiting to be transcribed'));
  });
});
