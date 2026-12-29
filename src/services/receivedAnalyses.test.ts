// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import type { Analysis } from '../session/model';

// Analyses received on a device whose storage refuses a write, through the
// real store and databases (2026-12-29): an import said to have failed leaves
// nothing, now or thirty seconds later; and the recordings nothing names any
// more, which a restored backup leaves on purpose.

vi.stubGlobal('Blob', NodeBlob);
vi.stubGlobal('File', NodeFile);

const { pushed } = vi.hoisted(() => ({ pushed: { n: 0 } }));
vi.mock('./driveService', async (orig) => ({
  ...(await orig<typeof import('./driveService')>()),
  syncToCloud: () => { pushed.n++; },
}));

const db = await import('../db');
const store = await import('../store');
const sessionDb = await import('../session/db');
const { emptyState } = await import('./migration');
const { ensureCurrentUser, ensureCurrentProfile } = await import('./userService');
const { buildZipBlob } = await import('./zip');
const { importSessionFile } = await import('./sessionShareService');
const { stageAnalyses, importStagedAnalyses } = await import('./standaloneHandoff');
const { saveFailure } = await import('./saveHealth');
const { saveSnapshot } = await import('./snapshotService');
const { orphanRecordings, deleteOrphans } = await import('./orphanRecordings');
const { setActiveImport } = await import('../session/sessionStore');
const takes = await import('../transcription/audioDb');

const realPut = IDBObjectStore.prototype.put;
const refuse = (where: (s: IDBObjectStore) => boolean) => {
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
    if (where(this)) throw new DOMException('full', 'QuotaExceededError');
    return k === undefined ? realPut.call(this, v) : realPut.call(this, v, k);
  } as typeof realPut;
};

const sound = (n: number) => new Blob([new Uint8Array(n)], { type: 'audio/webm' });
const analysis = (name: string) =>
  ({ id: name, name, date: '2026-01-01T20:00:00Z', duration: 1, mimeType: 'audio/webm', source: 'import', annotations: [] }) as unknown as Analysis;
const mod = () => store.appState.value.modules?.['tune-analyser'] as { sessions?: Record<string, Analysis>; folders?: object } | undefined;
const names = () => Object.values(mod()?.sessions ?? {}).map(s => s.name);

/** A package of one analysis with its recording, in a folder. */
async function packageOfOne(): Promise<File> {
  const { id: _id, ...session } = analysis('Received');
  const zip = await buildZipBlob([
    { name: 'analyses.json', data: JSON.stringify({ schemaVersion: 3, stateSchemaVersion: 13, folders: [{ id: 'f', name: 'Pubs', parentId: null }],
      analyses: [{ session, folderId: 'f', audio: 'audio/0.webm', audioMimeType: 'audio/webm' }] }) },
    { name: 'audio/0.webm', data: sound(10) },
  ]);
  return new File([zip], 'x.cds');
}

let n = 0;
beforeAll(async () => { await db.initDb(); });
beforeEach(async () => {
  const s = emptyState();
  s.id = 'user-' + ++n;
  ensureCurrentUser(s); ensureCurrentProfile(s);
  s.extensions = { music: true, irishTrad: true };
  s.extensionOptions = { irishTrad: { tuneAnalyser: true } };
  await db.saveUser(s);
  store.commitState(s);
  await sessionDb.initSessionDbForUser(s.id);
  takes.initTranscriptionDbForUser(s.id);
  saveFailure.value = null;
  pushed.n = 0;
});
afterEach(() => { IDBObjectStore.prototype.put = realPut; });

describe('an analysis no page could read', () => {
  const packageWith = async (sessions: unknown[]) => new File([await buildZipBlob([
    { name: 'analyses.json', data: JSON.stringify({ schemaVersion: 3, stateSchemaVersion: 13, folders: [],
      analyses: sessions.map(session => ({ session, folderId: null, audio: null, audioMimeType: null })) }) },
  ])], 'x.cds');

  it('is made safe before it is saved', async () => {
    await importSessionFile(await packageWith([{ name: 'No list', duration: 5 }]), true, null);
    expect(Object.values(mod()!.sessions!)[0]).toMatchObject({ name: 'No list', annotations: [], date: null, source: 'import' });
  });

  it('refuses the whole package when it is no analysis', async () => {
    await expect(importSessionFile(await packageWith([analysis('Good'), 'hello']), true, null)).rejects.toThrow('Not a valid session package');
    expect(names()).toEqual([]);
    expect(pushed.n).toBe(0);
  });
});

describe('analyses received on a full device', () => {
  it('leaves nothing on screen, nor to be written later, when the library refuses them', async () => {
    const file = await packageOfOne();
    refuse(s => s.name === 'user');
    await expect(importSessionFile(file, true, null)).rejects.toThrow('full');
    expect(names()).toEqual([]);
    expect(saveFailure.value).toBeNull();
    IDBObjectStore.prototype.put = realPut;
    await store.retrySave();
    expect(pushed.n).toBe(0);
    await importSessionFile(file, true, null);
    expect(names()).toEqual(['Received']);
  });

  it('takes analyses, folders and recordings back out, even when that write is refused', async () => {
    const file = await packageOfOne();
    // The recording is refused, and from then on the library too.
    let sounds = 0;
    refuse(s => (s.name === 'audio' ? ++sounds > 0 : sounds > 0 && s.name === 'user'));
    // Why the import failed, not what its undoing met.
    await expect(importSessionFile(file, true, null)).rejects.toThrow('full');
    expect(names()).toEqual([]);
    expect(mod()?.folders).toBeUndefined();
    IDBObjectStore.prototype.put = realPut;
    expect(await store.retrySave()).toBe(true);
    const disk = (await db.loadUser(store.appState.value.id))!.modules!['tune-analyser'] as { sessions: object; folders?: object };
    expect(disk.sessions).toEqual({});
    expect(disk.folders).toBeUndefined();
  });

  it('does not add an analysis of the standalone page at each launch its recording is refused', async () => {
    await stageAnalyses([{ session: analysis('From the page'), audio: sound(5) }]);
    refuse(s => s.name === 'audio');
    for (let i = 0; i < 3; i++) await importStagedAnalyses(store.getContext()).catch(() => {});
    expect(names()).toEqual([]);
    IDBObjectStore.prototype.put = realPut;
    await importStagedAnalyses(store.getContext());
    expect(names()).toEqual(['From the page']);
  });

  it('keeps an ordinary edit that could not be written, to be tried again', async () => {
    refuse(s => s.name === 'user');
    await store.mutate(s => { s.name = 'Typed'; }).catch(() => {});
    expect(store.appState.value.name).toBe('Typed');
    // What came with it and is taken back out leaves that failure as it was.
    await expect(store.mutateOrNothing(s => { s.abcTempoPercent = 70; })).rejects.toThrow('full');
    expect(store.appState.value.name).toBe('Typed');
    expect(store.appState.value.abcTempoPercent).toBeUndefined();
    expect(saveFailure.value?.kinds).toEqual(['library']);
    IDBObjectStore.prototype.put = realPut;
    await store.retrySave();
  });
});

describe('the recordings nothing names any more', () => {
  it('are those of no analysis, transcription, snapshot or draft, and are deleted only when asked', async () => {
    const id = store.appState.value.id;
    await sessionDb.saveSessionMeta(analysis('kept'));
    await sessionDb.saveSessionMeta({ ...analysis('draft'), status: 'recording' } as Analysis);
    const before = structuredClone(store.appState.value);
    before.modules = { 'tune-analyser': { sessions: { 'in-snapshot': analysis('in-snapshot') } } };
    await saveSnapshot(id, 'import', before);
    for (const [i, a] of ['kept', 'draft', 'in-snapshot', 'orphan'].entries()) await sessionDb.saveSessionAudio(a, sound(i + 1), false);
    await takes.putTranscriptionAudio('orphan-t', sound(9));
    await takes.putPendingTake({ audio: sound(8), label: 'Take', source: 'mic', duration: 1, mimeType: 'audio/webm' });

    const found = await orphanRecordings();
    expect(found.map(o => o.id)).toEqual(['orphan', 'orphan-t']);
    // While one is recorded or imported, its sound may be there before its analysis.
    setActiveImport({} as never);
    expect(await orphanRecordings()).toEqual([]);
    setActiveImport(null);

    // An analysis back since the list was made keeps its sound.
    await sessionDb.saveSessionMeta(analysis('orphan'));
    await deleteOrphans(found);
    expect(await sessionDb.loadSessionAudio('orphan')).toBeDefined();
    expect(await takes.getTranscriptionAudio('orphan-t')).toBeUndefined();
    expect(await takes.getPendingTake()).toBeDefined();
    expect(await sessionDb.loadSessionAudio('in-snapshot')).toBeDefined();
  });
});
