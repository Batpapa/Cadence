import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Analysis } from '../session/model';

// Analyses brought from the standalone page (2026-12-29): on a full device,
// each launch added one more copy of the first, without its sound, and the
// ones behind it never came in.

const lib = vi.hoisted(() => ({
  sessions: new Map<string, { id: string; name: string }>(), audio: new Map<string, Blob>(), log: [] as string[], full: '' as string,
}));
vi.mock('../session/db', () => ({
  loadSessionMeta: async (id: string) => lib.sessions.get(id),
  saveSessionMeta: async (s: { id: string; name: string }) => { lib.log.push('meta'); lib.sessions.set(s.id, s); },
  saveSessionAudio: async (id: string, b: Blob, sync?: boolean) => {
    if (lib.full && (await b.text()) === lib.full) throw new DOMException('full', 'QuotaExceededError');
    lib.log.push(`audio ${sync}`); lib.audio.set(id, b);
  },
  saveImportedAnalyses: async () => {}, undoImportedAnalyses: async () => {},
  analyserAudio: { queueUpload: async () => { lib.log.push('upload'); } },
}));
vi.mock('./extensions', () => ({ tuneAnalyserOffered: () => true }));
vi.mock('../session/keepRecordings', () => ({ keepRecordings: { peek: () => true } }));

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
const { stageAnalyses, importStagedAnalyses, hasStagedAnalyses } = await import('./standaloneHandoff');
const { saveFailure } = await import('./saveHealth');

const made = (name: string) => ({ session: { id: 'page-' + name, name, duration: 60, annotations: [] } as unknown as Analysis, audio: new Blob([name], { type: 'audio/webm' }) });
const names = () => [...lib.sessions.values()].map(s => s.name);
const launch = () => importStagedAnalyses({} as never);

beforeEach(() => { lib.sessions.clear(); lib.audio.clear(); lib.log.length = 0; lib.full = ''; saveFailure.value = null; });
afterEach(async () => { lib.full = ''; await launch(); });

it('each comes in with its sound, once, and is copied to Drive after', async () => {
  await stageAnalyses([made('p1')]);
  await launch(); await launch();
  expect(names()).toEqual(['p1']);
  expect(lib.log).toEqual(['audio false', 'meta', 'upload']);
  expect(await hasStagedAnalyses()).toBe(false);
});

it('one whose sound is refused waits, alone, and is told', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await stageAnalyses([made('p1'), made('p2')]);
  lib.full = 'p1';
  for (let i = 0; i < 3; i++) await launch();
  expect(names()).toEqual(['p2']);
  expect(saveFailure.value).toMatchObject({ kinds: ['handoff'], quota: true });
  lib.full = '';
  await launch();
  expect(names()).toEqual(['p2', 'p1']);
  expect(lib.audio.size).toBe(2);
});

it('cut before it left the waiting list: not taken in twice', async () => {
  await stageAnalyses([made('p1')]);
  const cut = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(() => { throw new Error('killed'); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await launch();
  cut.mockRestore();
  expect(await hasStagedAnalyses()).toBe(true);
  await launch();
  expect(names()).toEqual(['p1']);
  expect(await hasStagedAnalyses()).toBe(false);
});
