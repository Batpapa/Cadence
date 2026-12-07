import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aliasesFileData, indexFileData, indexFileHeader, isIndexId, withAliases } from './indexFile';
import { loadExternalIndex, getSettingAbcMeta, getSettingAbcMetaSync, indexTunes, noteTuneIndexCached } from './indexStore';
import { installUserIndexes, externalIndexOf, tuneLinkOf, type ExternalIndexDescriptor } from './externalIndex';
import { recognitionIndexesOf, recognitionPlan } from './recognitionIndexes';
import { TUNE_ANALYSER_MODULE_KEY } from '../model';
import { kvGet, kvSet } from '../db';

// ── An index added from a link (2026-12-07) ──────────────────────────────────

const FILE = {
  id: 'bede', name: 'Bal (Bédou)',
  tuneUrl: 'https://example.org/tunes/{tune}', settingUrl: 'https://example.org/tunes/{tune}#setting{setting}',
  settings: {
    '1': { tune_id: '1', meter: '3/4', unit: '1/8', mode: 'Eminor', abc: 'e3 d c2|', dance: 'Fandango' },
    '2': { tune_id: 2, abc: 'A2 B2|' },
    '3': { tune_id: '3', meter: '2/4', mode: 'Dmajor', abc: 'DE FG|', dance: 'Polka', contour: 'stored' },
    'bad': { abc: 'no tune' },
  },
  aliases: { '1': ['Huriondo'], '9': 'not a list' },
};

describe('reading an index file', () => {
  it('fills what a setting leaves out, keeps `unit`, and drops what is no setting', () => {
    const data = indexFileData(FILE)!;
    expect(Object.keys(data.settings)).toEqual(['1', '2', '3']);
    expect(data.settings['1']).toEqual({ tune_id: '1', meter: '3/4', mode: 'Eminor', abc: 'e3 d c2|', dance: 'Fandango', contour: '', unit: '1/8' });
    expect(data.settings['2']).toEqual({ tune_id: '2', meter: '', mode: '', abc: 'A2 B2|', dance: '', contour: '' });
    expect(data.settings['3']!.contour).toBe('stored');
    expect(data.aliases).toEqual({ '1': ['Huriondo'] });
  });

  it('reads TheSession\'s shape as it is: no header, every field there', () => {
    const ts = { settings: { '10': { tune_id: '5', meter: '6/8', mode: 'Gmajor', abc: 'GAG', dance: 'jig', contour: 'abc' } }, aliases: { '5': ['kesh, the'] } };
    expect(indexFileData(ts)).toEqual(ts);
  });

  it('is no index without settings', () => {
    expect(indexFileData(null)).toBeNull();
    expect(indexFileData({ settings: {} })).toBeNull();
    expect(indexFileData({ aliases: {} })).toBeNull();
  });
});

describe('what an added index says it is', () => {
  it('takes its id, name and links', () => {
    expect(indexFileHeader(FILE, ['thesession'])).toEqual({
      id: 'bede', name: 'Bal (Bédou)', tuneUrl: FILE.tuneUrl, settingUrl: FILE.settingUrl,
    });
  });

  it('says what is wrong', () => {
    expect(indexFileHeader({ id: 'x', name: 'X' }, [])).toBe('no_settings');
    expect(indexFileHeader({ ...FILE, id: undefined }, [])).toBe('bad_id');
    expect(indexFileHeader({ ...FILE, id: 'a:b' }, [])).toBe('bad_id');
    expect(indexFileHeader({ ...FILE, id: 'thesession' }, ['thesession'])).toBe('id_taken');
    expect(indexFileHeader({ ...FILE, id: 'card' }, [])).toBe('id_taken');
    expect(indexFileHeader({ ...FILE, id: 'set' }, [])).toBe('id_taken');
    expect(indexFileHeader({ ...FILE, name: '  ' }, [])).toBe('no_name');
  });

  it('keeps only web links', () => {
    expect(indexFileHeader({ ...FILE, tuneUrl: 'javascript:alert(1)' }, [])).not.toHaveProperty('tuneUrl');
    expect(isIndexId('bal-trad.fr')).toBe(true);
    expect(isIndexId('-x')).toBe(false);
  });
});

const user = {
  modules: { [TUNE_ANALYSER_MODULE_KEY]: {
    sessions: {},
    externalIndexes: [{ id: 'bede', name: 'Bal (Bédou)', url: 'https://example.org/bede.json', tuneUrl: FILE.tuneUrl, settingUrl: FILE.settingUrl }],
  } },
};

describe('an added index among the others', () => {
  it('comes after the built-in ones, on, and is loaded when on', () => {
    expect(recognitionIndexesOf(user)).toEqual([{ id: 'card', on: true }, { id: 'thesession', on: true }, { id: 'bede', on: true }]);
    const plan = recognitionPlan(recognitionIndexesOf(user), user);
    expect(plan.indexes.map(d => d.id)).toEqual(['thesession', 'bede']);
    expect(plan.indexes[1]).toMatchObject({ url: 'https://example.org/bede.json', maxAgeDays: 1 });
  });

  it('is known to the page once installed: its name and its links', () => {
    expect(externalIndexOf('bede')).toBeUndefined();
    installUserIndexes(() => user);
    expect(externalIndexOf('bede')?.name).toBe('Bal (Bédou)');
    expect(tuneLinkOf('bede:1', 'bede:1')).toBe('https://example.org/tunes/1#setting1');
    installUserIndexes(() => ({}));
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('downloading an index of ABC alone', () => {
  const d: ExternalIndexDescriptor = { id: 'bede', name: 'Bal (Bédou)', url: 'https://example.org/bede.json', maxAgeDays: 1 };

  it('makes the contours it lacks once, and keeps them with it', async () => {
    let fetched = 0;
    vi.stubGlobal('fetch', async () => { fetched++; return new Response(JSON.stringify(FILE)); });
    const made: string[] = [];
    const steps: string[] = [];
    const loaded = await loadExternalIndex(d, p => steps.push(p.phase), async () => s => { made.push(s.abc); return `c(${s.unit ?? '-'})`; });
    expect(made).toEqual(['e3 d c2|', 'A2 B2|']);
    expect(loaded.indexData.settings['1']!.contour).toBe('c(1/8)');
    expect(loaded.indexData.settings['3']!.contour).toBe('stored');
    expect(steps).toContain('contours');
    // Kept: the next recognition reads the copy, contours and all.
    await loadExternalIndex(d, undefined, async () => () => { throw new Error('made again'); });
    expect(fetched).toBe(1);
    noteTuneIndexCached();
    installUserIndexes(() => user);
    expect(await getSettingAbcMeta('bede:1')).toMatchObject({ abc: 'e3 d c2|', unit: '1/8', tune_id: 'bede:1' });
    installUserIndexes(() => ({}));
  });

  it('is downloaded again, in the background, once its copy is a day old', async () => {
    let fetched = 0;
    vi.stubGlobal('fetch', async () => { fetched++; return new Response(JSON.stringify(FILE)); });
    // A copy made two days ago.
    await kvSet('externalIndex:bedeOldMeta', { v: Math.floor(Date.now() / 86_400_000) - 2 });
    const old: ExternalIndexDescriptor = { ...d, id: 'bedeOld' };
    await kvSet('externalIndex:bedeOld', { indexData: { settings: {}, aliases: {} }, abcStrings: {} });
    await loadExternalIndex(old);
    await vi.waitFor(async () => expect(Object.keys((await kvGet<{ indexData: { settings: object } }>('externalIndex:bedeOld'))!.indexData.settings).length).toBe(3));
    expect(fetched).toBe(1);
  });
});

describe('names in a file of their own', () => {
  it('reads FolkFriend\'s shape and TheSession-data\'s rows', () => {
    expect(aliasesFileData({ '1': ['Huriondo', 'Fandango de X'], '2': 'no' })).toEqual({ '1': ['Huriondo', 'Fandango de X'] });
    expect(aliasesFileData([{ tune_id: '1', alias: 'Huriondo' }, { tune_id: 1, name: 'Fandango de X' }, { alias: 'lost' }]))
      .toEqual({ '1': ['Huriondo', 'Fandango de X'] });
    expect(aliasesFileData('nonsense')).toEqual({});
  });

  it('adds them after the index\'s own, each once', () => {
    expect(withAliases({ '1': ['Huriondo'] }, { '1': ['Huriondo', 'Other'], '2': ['Two'] })).toEqual({ '1': ['Huriondo', 'Other'], '2': ['Two'] });
  });

  it('may be given beside the index, by a relative address', () => {
    const header = indexFileHeader({ ...FILE, aliasesUrl: 'aliases.json' }, [], 'https://example.org/data/bede.json');
    expect(header).toMatchObject({ aliasesUrl: 'https://example.org/data/aliases.json' });
  });

  it('must be its own share link for an index kept on Google Drive', () => {
    const base = 'https://drive.google.com/file/d/1--C1FaXnyAlw5JfOZPhHPe--QLJDrLcP/view?usp=sharing';
    expect(indexFileHeader({ ...FILE, aliasesUrl: 'aliases.json' }, [], base)).toBe('drive_relative_aliases');
    const own = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456/view?usp=sharing';
    expect(indexFileHeader({ ...FILE, aliasesUrl: own }, [], base)).toMatchObject({ aliasesUrl: own });
  });

  it('reads a Drive index and its names through Drive\'s API', async () => {
    const index = 'https://drive.google.com/file/d/1--C1FaXnyAlw5JfOZPhHPe--QLJDrLcP/view?usp=sharing';
    const names = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456/view?usp=sharing';
    const d: ExternalIndexDescriptor = { id: 'ondrive', name: 'On Drive', url: index, aliasesUrl: names };
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(url.includes('1AbCd')
        ? { '1': ['From Drive'] }
        : { settings: FILE.settings }));
    });
    const loaded = await loadExternalIndex(d);
    expect(asked.every(u => u.startsWith('https://www.googleapis.com/drive/v3/files/') && u.includes('alt=media'))).toBe(true);
    expect(asked).toHaveLength(2);
    expect(loaded.indexData.aliases['1']).toEqual(['From Drive']);
  });

  it('is downloaded with the index', async () => {
    const d: ExternalIndexDescriptor = { id: 'named', name: 'Named', url: 'https://example.org/named.json', aliasesUrl: 'https://example.org/names.json' };
    vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify(
      url.endsWith('names.json') ? [{ tune_id: '2', alias: 'The Second' }] : { settings: FILE.settings, aliases: { '1': ['Huriondo'] } })));
    const loaded = await loadExternalIndex(d);
    expect(loaded.indexData.aliases).toEqual({ '1': ['Huriondo'], '2': ['The Second'] });
  });
});

describe('searching an added index by name', () => {
  it('lists its named tunes, each at its first setting', async () => {
    const d: ExternalIndexDescriptor = { id: 'search', name: 'Search', url: 'https://example.org/search.json' };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      settings: { '10': { tune_id: '1', abc: 'x', meter: '3/4', mode: 'Eminor', dance: 'fandango' }, '2': { tune_id: '1', abc: 'y' }, '3': { tune_id: '3', abc: 'z' } },
      aliases: { '1': ['Huriondo', 'Fandango'] },
    })));
    await loadExternalIndex(d);
    noteTuneIndexCached();
    const tunes = await indexTunes(d);
    // Tune 3 has no name: it cannot be searched for.
    expect(tunes).toEqual([{ tuneId: 'search:1', name: 'Huriondo', aliases: ['Fandango'], settingId: 'search:2', dance: '', meter: '', mode: '' }]);
  });
});

describe('an analysis received with an index this device has not got', () => {
  it('names the index and shows the versions it carries', async () => {
    const received = {
      modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: { a: {
        id: 'a', annotations: [],
        indexVersions: { 'far:1': { tune_id: 'far:1', abc: 'e3 d c2|', meter: '3/4', mode: 'Eminor', dance: 'fandango', unit: '1/8' } },
        indexes: [{ id: 'far', name: 'Far away', url: 'https://example.org/far.json', tuneUrl: 'https://example.org/t/{tune}' }],
      } } } },
    };
    installUserIndexes(() => received);
    expect(externalIndexOf('far')?.name).toBe('Far away');
    expect(tuneLinkOf('far:1')).toBe('https://example.org/t/1');
    // Looked for on this device first (none here), then in what was received.
    expect(getSettingAbcMetaSync('far:1')).toBeUndefined();
    expect(await getSettingAbcMeta('far:1')).toMatchObject({ abc: 'e3 d c2|', unit: '1/8', tune_id: 'far:1' });
    expect(await getSettingAbcMeta('far:2')).toBeNull();
    // Never one to search, nor to load.
    expect(recognitionIndexesOf(received).map(c => c.id)).toEqual(['card', 'thesession']);
    installUserIndexes(() => ({}));
  });
});
