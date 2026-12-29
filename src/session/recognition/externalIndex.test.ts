import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { THESESSION_INDEX_DESCRIPTOR, indexedTuneIdOf, installUserIndexes, tuneLinkOf, type ExternalIndexDescriptor } from './externalIndex';
import { getSettingAbcMeta, getSettingContour, loadExternalIndex, noteTuneIndexCached, prefixedIndex } from './indexStore';
import { kvDelete, kvGet, kvSet } from '../db';

// ── A downloaded index, whichever it is (2026-12-07) ─────────────────────────
// TheSession's is one entry among others: what differs is its descriptor.

const INDEX = {
  settings: {
    '1': { tune_id: '1', meter: '4/4', mode: 'Dmajor', abc: '|:DFA dAF:|', dance: 'reel', contour: 'abc' },
    '7': { tune_id: '1', meter: '4/4', mode: 'Dmajor', abc: '|:dAF DFA:|', dance: 'reel', contour: 'cba' },
  },
  aliases: { '1': ['the first'] },
};

/** fetch answering `INDEX` for the index's URL, and counting the calls. */
function serve(): { calls: string[] } {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url);
    if (url.endsWith('meta.json')) return new Response(JSON.stringify({ v: 1 }));
    return new Response(JSON.stringify(INDEX));
  });
  return { calls };
}

afterEach(() => vi.unstubAllGlobals());

describe('loading a downloaded index', () => {
  it('keeps it under its own key, ABC apart, and loads it again from there', async () => {
    const { calls } = serve();
    const other: ExternalIndexDescriptor = { id: 'bede', name: 'Bal (Bédou)', url: 'https://example.org/bede.json' };
    const steps: string[] = [];
    const loaded = await loadExternalIndex(other, p => steps.push(`${p.phase}:${'index' in p ? p.index : ''}`));
    expect(loaded.indexData.settings['1']!.abc).toBe('');
    expect(loaded.abcStrings['1']).toBe('|:DFA dAF:|');
    expect((await kvGet<{ abcStrings: Record<string, string> }>('externalIndex:bede'))?.abcStrings['7']).toBe('|:dAF DFA:|');
    expect(steps[0]).toBe('loading:Bal (Bédou)');
    expect(steps).toContain('processing:Bal (Bédou)');
    // Loaded again: from the copy kept, not downloaded a second time.
    await loadExternalIndex(other);
    expect(calls.filter(u => u === other.url).length).toBe(1);
  });

  it('keeps TheSession\'s, built on the device, under a key of its own, apart from FolkFriend\'s build of before', () => {
    expect(THESESSION_INDEX_DESCRIPTOR).toMatchObject({ id: 'thesession', build: 'thesession-data', storageKey: 'theSessionIndex', legacyStorageKey: 'tuneIndex' });
  });

  it('names every id of the merged index with the index\'s prefix', () => {
    const merged = prefixedIndex(structuredClone(INDEX), 'bede', 'bede');
    expect(Object.keys(merged.settings)).toEqual(['bede:1', 'bede:7']);
    expect(merged.settings['bede:7']).toMatchObject({ tune_id: 'bede:1', source: 'bede' });
    expect(merged.aliases).toEqual({ 'bede:1': ['the first'] });
  });
});

/** INDEX as a device keeps it: ABC apart. */
function kept(contours: Record<string, string>): { indexData: typeof INDEX; abcStrings: Record<string, string> } {
  const copy = structuredClone(INDEX);
  const abcStrings: Record<string, string> = {};
  for (const [id, s] of Object.entries(copy.settings)) { abcStrings[id] = s.abc; s.abc = ''; s.contour = contours[id] ?? ''; }
  return { indexData: copy, abcStrings };
}

describe('reading a setting off the copy kept', () => {
  // One test: a page reads an index's ABC once, and keeps it.
  it('finds the ABC and the contour by the merged index\'s id — off FolkFriend\'s build while it is the only copy', async () => {
    // a device that has not built TheSession's index yet
    await kvSet('tuneIndex', kept({ '1': 'abc', '7': 'cba' }));
    noteTuneIndexCached();
    expect(await getSettingAbcMeta('thesession:7')).toMatchObject({ abc: '|:dAF DFA:|', tune_id: 'thesession:1', mode: 'Dmajor' });
    expect(await getSettingAbcMeta('thesession:999')).toBeNull();
    expect(await getSettingAbcMeta('nowhere:7')).toBeNull();
    expect(await getSettingContour('thesession:7')).toBe('cba');
    // kept as FolkFriend's contours always were: a bare string
    expect(await kvGet('tuneContour:thesession:7')).toBe('cba');
  });

  it('reads a contour again from each new build, not from one kept off another', async () => {
    await kvSet('tuneContour:thesession:1', 'abc');
    await kvSet('theSessionIndex', kept({ '1': 'built1' }));
    await kvSet('theSessionIndexMeta', { built: { tunes: 't', aliases: 'a', reader: 1, at: 100 }, nextCheck: 0 });
    expect(await getSettingContour('thesession:1')).toBe('built1');
    expect(await kvGet('tuneContour:thesession:1')).toEqual({ contour: 'built1', of: '100' });
    // the next build
    await kvSet('theSessionIndex', kept({ '1': 'built2' }));
    await kvSet('theSessionIndexMeta', { built: { tunes: 't2', aliases: 'a', reader: 1, at: 200 }, nextCheck: 0 });
    expect(await getSettingContour('thesession:1')).toBe('built2');
    await kvDelete('theSessionIndex');
    // kept now: no need of the index
    expect(await getSettingContour('thesession:1')).toBe('built2');
  });
});

describe('links', () => {
  it('goes to the setting when it is the index\'s own, else to the tune', () => {
    expect(tuneLinkOf('thesession:1', 'thesession:7')).toBe('https://thesession.org/tunes/1#setting7');
    expect(tuneLinkOf('thesession:1', 'card:g:h')).toBe('https://thesession.org/tunes/1');
    expect(tuneLinkOf('thesession:1')).toBe('https://thesession.org/tunes/1');
  });

  it('gives none for a card\'s own tune, a set, or an index this device does not know', () => {
    expect(tuneLinkOf('card:g')).toBeNull();
    expect(tuneLinkOf('set:thesession:1,thesession:2')).toBeNull();
    expect(tuneLinkOf('bede:1')).toBeNull();
  });
});

describe('a card that is a tune of a downloaded index', () => {
  it('is that tune by its external id; a source that is no index is none', () => {
    expect(indexedTuneIdOf('thesession:55')).toBe('thesession:55');
    expect(indexedTuneIdOf('irishtuneinfo:55')).toBeNull();
    expect(indexedTuneIdOf('thesession:')).toBeNull();
    expect(indexedTuneIdOf(undefined)).toBeNull();
  });
});

describe('the links of an index named by a received analysis', () => {
  afterEach(() => installUserIndexes(() => ({})));
  const received = (tuneUrl: string, settingUrl?: string) => installUserIndexes(() => ({ modules: { 'tune-analyser': { sessions: {
    a: { indexes: [{ id: 'bede', name: 'Bal', url: 'https://x.org/i.json', tuneUrl, ...(settingUrl ? { settingUrl } : {}) }] },
  } } } }));

  it('are web pages, or nothing', () => {
    received('https://x.org/{tune}', 'javascript:alert(1)//{setting}');
    expect(tuneLinkOf('bede:1', 'bede:2')).toBe('https://x.org/1');
    received('javascript:alert(1)//{tune}');
    expect(tuneLinkOf('bede:1')).toBeNull();
  });
});
