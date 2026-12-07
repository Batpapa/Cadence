import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { THESESSION_INDEX_DESCRIPTOR, indexedTuneIdOf, tuneLinkOf, type ExternalIndexDescriptor } from './externalIndex';
import { getSettingAbcMeta, getSettingContour, loadExternalIndex, noteTuneIndexCached, prefixedIndex } from './indexStore';
import { kvGet } from '../db';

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
  it('keeps TheSession\'s under the key it always had, so that no device downloads it again', async () => {
    const { calls } = serve();
    const loaded = await loadExternalIndex(THESESSION_INDEX_DESCRIPTOR);
    expect(loaded.indexData.settings['1']!.abc).toBe('');
    expect(loaded.abcStrings['1']).toBe('|:DFA dAF:|');
    expect((await kvGet<{ abcStrings: Record<string, string> }>('tuneIndex'))?.abcStrings['7']).toBe('|:dAF DFA:|');
    // Loaded again: from the copy kept, not downloaded a second time.
    await loadExternalIndex(THESESSION_INDEX_DESCRIPTOR);
    expect(calls.filter(u => u === THESESSION_INDEX_DESCRIPTOR.url).length).toBe(1);
  });

  it('keeps any other under its own key, and says which index it is loading', async () => {
    serve();
    const other: ExternalIndexDescriptor = { id: 'bede', name: 'Bal (Bédou)', url: 'https://example.org/bede.json' };
    const steps: string[] = [];
    await loadExternalIndex(other, p => steps.push(`${p.phase}:${'index' in p ? p.index : ''}`));
    expect(await kvGet('externalIndex:bede')).toBeDefined();
    expect(steps[0]).toBe('loading:Bal (Bédou)');
    expect(steps).toContain('processing:Bal (Bédou)');
  });

  it('names every id of the merged index with the index\'s prefix', () => {
    const merged = prefixedIndex(structuredClone(INDEX), 'bede', 'bede');
    expect(Object.keys(merged.settings)).toEqual(['bede:1', 'bede:7']);
    expect(merged.settings['bede:7']).toMatchObject({ tune_id: 'bede:1', source: 'bede' });
    expect(merged.aliases).toEqual({ 'bede:1': ['the first'] });
  });
});

describe('reading a setting off the copy kept', () => {
  it('finds the ABC and the contour by the merged index\'s id', async () => {
    serve();
    await loadExternalIndex(THESESSION_INDEX_DESCRIPTOR);
    noteTuneIndexCached();
    expect(await getSettingAbcMeta('thesession:7')).toMatchObject({ abc: '|:dAF DFA:|', tune_id: 'thesession:1', mode: 'Dmajor' });
    expect(await getSettingAbcMeta('thesession:999')).toBeNull();
    expect(await getSettingAbcMeta('nowhere:7')).toBeNull();
    expect(await getSettingContour('thesession:7')).toBe('cba');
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
