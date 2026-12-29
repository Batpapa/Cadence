// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeAll, expect, it, vi } from 'vitest';
import * as db from '../db';
import { getSettingAbcMeta, getSettingAbcMetaSync, noteTuneIndexCached, onTuneIndexCached } from './indexStore';
import { THESESSION_INDEX_DESCRIPTOR, indexStorageKey } from './externalIndex';

// The table of ABC a page reads once and keeps, when the index is built again
// under it.

const { kvSet, initSessionDbForUser } = db;
const setting = (tune: string) => ({ tune_id: tune, meter: '4/4', mode: 'Edorian', dance: 'reel', contour: 'abc' });
const key = indexStorageKey(THESESSION_INDEX_DESCRIPTOR);
const store = async (abcs: Record<string, string>, at: number, nextCheck = 0) => {
  await kvSet(key, { indexData: { settings: Object.fromEntries(Object.keys(abcs).map(id => [id, setting(id)])), aliases: {} }, abcStrings: abcs });
  await kvSet(`${key}Meta`, { built: { tunes: 't', aliases: 'a', reader: 1, at }, nextCheck });
};
const abc = (n: number) => getSettingAbcMetaSync(`thesession:${n}`)?.abc;

beforeAll(() => initSessionDbForUser('u'));

it('looks again after a read that failed', async () => {
  await store({ 1: 'old' }, 100);
  const broken = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => { throw new Error('storage broken'); });
  await expect(getSettingAbcMeta('thesession:1')).rejects.toThrow('storage broken');
  broken.mockRestore();
  expect((await getSettingAbcMeta('thesession:1'))?.abc).toBe('old');
});

it('reads a rebuilt index again, the old table answering meanwhile', async () => {
  let told = 0;
  const off = onTuneIndexCached(() => { told++; });
  await store({ 1: 'corrected', 2: 'new' }, 200);
  noteTuneIndexCached();
  expect(abc(1)).toBe('old');
  await vi.waitFor(() => expect(told).toBe(1));
  expect(abc(1)).toBe('corrected');
  expect((await getSettingAbcMeta('thesession:2'))?.abc).toBe('new');
  off();
});

it('does not read the whole index again for a copy that did not change', async () => {
  const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
  // Looked at, found current: only the date of the next look moved.
  await kvSet(`${key}Meta`, { built: { tunes: 't', aliases: 'a', reader: 1, at: 200 }, nextCheck: 9 });
  noteTuneIndexCached();
  await new Promise(r => setTimeout(r, 30));
  expect(reads.mock.calls.map(c => c[0])).toContain(`${key}Meta`);
  expect(reads.mock.calls.map(c => c[0])).not.toContain(key);
  reads.mockRestore();
});
