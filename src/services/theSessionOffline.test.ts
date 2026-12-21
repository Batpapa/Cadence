import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { openDB } from 'idb';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUBLISHED_DATA } from './theSessionData';
import { apiAbc, apiAlias, apiName, offlineTuneAnswer, TUNEBOOKS_WHEN_ABSENT } from './theSessionOffline';
import { buildDatabase } from '../../scripts/thesession-database.mjs';
import type { TheSessionDatabase } from './theSessionDatabase';
import { HttpError } from './networkErrors';
import { TuneUnavailableError } from './tuneFetchError';

// ── The copy of TheSession's tunes kept for when TheSession is out of reach ──

const TUNES = [
  { tune_id: '55', setting_id: '55', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor', abc: '|:GAG GAB|ABA ABd|\r\nedd gdd|edB dBA:|\r\n', date: '2001-08-12 10:00:00', username: 'Jeremy', composer: '' },
  { tune_id: '55', setting_id: '12493', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Amixolydian', abc: 'ABA ABd', date: '2003-01-01 00:00:00', username: 'Dreamer', composer: '' },
  // the dump repeats a setting whose tune has two composers
  { tune_id: '55', setting_id: '12493', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Amixolydian', abc: 'ABA ABd', date: '2003-01-01 00:00:00', username: 'Dreamer', composer: 'Someone else' },
  { tune_id: '55', setting_id: '22733', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor', abc: 'GAG', date: '2013-01-01 00:00:00', username: 'Someone', composer: '' },
  { tune_id: '7192', setting_id: '7192', name: 'John Donald Of Coullie', type: 'reel', meter: '4/4', mode: 'Dmajor', abc: 'a', date: '2007-01-01 00:00:00', username: 'A', composer: '' },
  { tune_id: '7192', setting_id: '18737', name: 'John Donald Of Coullie', type: 'reel', meter: '4/4', mode: 'Dmajor', abc: 'b', date: '2011-01-01 00:00:00', username: 'B', composer: '' },
  { tune_id: '7192', setting_id: '18738', name: 'John Donald Of Coullie', type: 'reel', meter: '4/4', mode: 'Dmajor', abc: 'c', date: '2011-01-02 00:00:00', username: 'C', composer: '' },
];
const ALIASES = [
  { tune_id: '55', alias: 'Kesh, The', name: 'Kesh, The' },
  { tune_id: '55', alias: 'Kesh Jig, The', name: 'Kesh, The' },
  { tune_id: '55', alias: 'Capybara , The', name: 'Kesh, The' },
];
const SETTING_POPULARITY = [
  { name: 'Kesh, The', tune_id: '55', setting_id: '55', popularity: '669' },
  // the same setting under another tunebook name: summed
  { name: 'Off To California', tune_id: '55', setting_id: '55', popularity: '1' },
  { name: 'Kesh, The', tune_id: '55', setting_id: '22733', popularity: '114' },
  // a setting since merged into tune 55, counted under its old tune: not 55's
  { name: 'Other', tune_id: '999', setting_id: '12493', popularity: '500' },
];
const TUNE_POPULARITY = [{ name: 'Kesh, The', tune_id: '55', tunebooks: '7859' }];

/** database.json as the deploy makes it from these rows. */
const DATABASE: TheSessionDatabase = buildDatabase(TUNES, ALIASES, SETTING_POPULARITY, TUNE_POPULARITY);
const tuneOf = (db: TheSessionDatabase, id: number) => db.tunes.find(t => t.id === id)!;

/** A published meta.json whose database.json is of export `sha`. */
const meta = (sha: string) => ({ files: { database: { sha, date: '', rows: 2 } } });

describe('a tune from the copy, as the API answers it', () => {
  it('has the API\'s name, url, settings, order, ABC and aliases', () => {
    const answer = offlineTuneAnswer(tuneOf(DATABASE, 55));
    expect(answer).toEqual({
      id: 55,
      name: 'The Kesh',
      type: 'jig',
      url: 'https://thesession.org/tunes/55',
      tunebooks: 7859,
      settings: [
        { id: 55, url: 'https://thesession.org/tunes/55#setting55', key: 'Gmajor', abc: '|:GAG GAB|ABA ABd|! edd gdd|edB dBA:|', member: { name: 'Jeremy' }, date: '2001-08-12 10:00:00' },
        { id: 22733, url: 'https://thesession.org/tunes/55#setting22733', key: 'Gmajor', abc: 'GAG', member: { name: 'Someone' }, date: '2013-01-01 00:00:00' },
        { id: 12493, url: 'https://thesession.org/tunes/55#setting12493', key: 'Amixolydian', abc: 'ABA ABd', member: { name: 'Dreamer' }, date: '2003-01-01 00:00:00' },
      ],
      aliases: ['The Kesh', 'The Kesh Jig', 'The Capybara'],
    });
  });

  it('counts a tune tune_popularity.json does not list as TUNEBOOKS_WHEN_ABSENT, and orders its ties as PHP does', () => {
    const answer = offlineTuneAnswer(tuneOf(DATABASE, 7192));
    expect(answer.tunebooks).toBe(TUNEBOOKS_WHEN_ABSENT);
    expect(answer.settings.map(s => s.id)).toEqual([18737, 18738, 7192]);
  });
});

describe('apiAbc', () => {
  it('writes the line breaks as the API does: trimmed, joined by "! "', () => {
    expect(apiAbc('\r\nFG|:A2 de|\r\n BEF G2E | \r\nx\r\n')).toBe('FG|:A2 de|! BEF G2E |! x');
    // ASCII's control characters go, wherever they are (setting 8217, 12347, 47267)
    expect(apiAbc('dcBA\tGFED|\u0014~A2FA c<A\u007f A')).toBe('dcBAGFED|~A2FA c<A A');
    expect(apiAbc('a\u2028b\u009d')).toBe('a\u2028b\u009d');
    expect(apiAbc('a\nb\rc')).toBe('a! b! c');
    // an empty line stays one
    expect(apiAbc('a\r\n\r\nb')).toBe('a! ! b');
    // PHP's trim() does not take a no-break space off
    expect(apiAbc('a\u00a0\r\nb')).toBe('a\u00a0! b');
    // a "!" already there (a decoration) is left as it is
    expect(apiAbc('!trill!c2')).toBe('!trill!c2');
  });
});

describe('apiName and apiAlias', () => {
  it('turn ", The" round, as the API does, and leave ", A" and ", An" where they are', () => {
    expect(apiName('Kesh, The')).toBe('The Kesh');
    expect(apiName('Clare Jig, A')).toBe('Clare Jig, A');
    expect(apiName('Gallope, An')).toBe('Gallope, An');
    expect(apiName("Cooley's")).toBe("Cooley's");
    expect(apiAlias('Clare Jig, A')).toBe('Clare Jig, A');
  });

  it('keep a name\'s spaces, and trim an alias, as the API does (thesession:24320, :21223, :13976)', () => {
    expect(apiName('Aberdeen , The')).toBe('The Aberdeen ');
    expect(apiName("Father Kelly's Farewell ")).toBe("Father Kelly's Farewell ");
    expect(apiAlias('Capybara , The')).toBe('The Capybara');
    expect(apiAlias(' Drowsey Maggie ')).toBe('Drowsey Maggie');
  });
});

// ── Kept on the device, and read back ────────────────────────────────────────

const API_55 = 'https://thesession.org/tunes/55?format=json&orderby=popular';

function serve(answers: Record<string, unknown>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    asked.push(url);
    if (!(url in answers)) return new Response('', { status: 404 });
    const a = answers[url];
    if (a === 'network') throw new TypeError('Failed to fetch');
    if (typeof a === 'number') return new Response('', { status: a });
    return new Response(JSON.stringify(a));
  });
  return asked;
}

const META = `${PUBLISHED_DATA}meta.json`, DB = `${PUBLISHED_DATA}database.json`;
const PUBLISHED = { [META]: meta('x1'), [DB]: DATABASE };

/** A new tab: the modules afresh (each keeps what it did for the tab's life). */
const tab = async () => {
  vi.resetModules();
  return {
    offline: await import('./theSessionOffline'), sync: await import('./theSessionOfflineSync'), service: await import('./theSessionService'),
    // the same instance the sync writes through: it keeps its database open
    names: await import('./tuneIndexDb'),
  };
};

beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('keeping the copy', () => {
  it('is made from the published database.json, then read back', async () => {
    const asked = serve(PUBLISHED);
    const { offline, sync } = await tab();
    await sync.ensureTheSessionData();
    expect(asked).toEqual([META, DB]);
    expect(await offline.readOfflineTune(55)).toEqual(offlineTuneAnswer(tuneOf(DATABASE, 55)));
    expect(await offline.readOfflineTune(1)).toBeNull();
  });

  it('makes nothing from a copy published before database.json', async () => {
    const asked = serve({ [META]: { files: { tunes: { sha: 't1', date: '', rows: 1 }, aliases: { sha: 'a1', date: '', rows: 1 } } } });
    const { offline, sync, names } = await tab();
    await sync.ensureTheSessionData();
    expect(asked).toEqual([META]);
    expect(await offline.readOfflineTune(55)).toBeNull();
    expect((await names.loadTuneNameIndexDb()).tunes).toEqual([]);
  });

  // A device that never opened the import screen online had no names, and a
  // tune could not be searched for offline (a browser, 2026-12-21): the names
  // and aliases are kept with the copy, as tuneNameIndexService reads them.
  it('keeps the name and alias indexes too, so that the search finds them without downloading anything', async () => {
    serve(PUBLISHED);
    const { sync, names: db } = await tab();
    await sync.ensureTheSessionData();
    expect(await db.loadTuneNameIndexDb()).toEqual({ commitSha: 'x1', tunes: [
      { id: 55, name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor' },
      { id: 7192, name: 'John Donald Of Coullie', type: 'reel', meter: '4/4', mode: 'Dmajor' },
    ] });
    expect(await db.loadTuneAliasIndexDb()).toEqual({ commitSha: 'x1', aliases: { 55: ['Kesh, The', 'Kesh Jig, The', 'Capybara , The'] } });
    vi.resetModules();
    const names = await import('./tuneNameIndexService');
    const asked = serve({ [META]: meta('x1') });
    const found = names.searchLocalTuneIndex(await names.ensureTuneSearchIndex(), 'kesh jig');
    expect(found.map(t => t.name)).toEqual(['The Kesh']);
    // meta.json only — the copy and the names both found up to date
    expect(asked.every(u => u === META)).toBe(true);
  });

  it('is downloaded again only when the export changed, and then replaced whole', async () => {
    serve(PUBLISHED);
    await (await tab()).sync.ensureTheSessionData();

    let asked = serve(PUBLISHED);
    await (await tab()).sync.ensureTheSessionData();
    expect(asked).toEqual([META]);

    const renamed = buildDatabase(TUNES.filter(r => r.tune_id === '7192').map(r => ({ ...r, name: 'Renamed' })), ALIASES, SETTING_POPULARITY, TUNE_POPULARITY);
    asked = serve({ [META]: meta('x2'), [DB]: renamed });
    const { offline, sync, names } = await tab();
    await sync.ensureTheSessionData();
    expect(asked).toEqual([META, DB]);
    expect((await offline.readOfflineTune(7192))!.name).toBe('Renamed');
    expect(await offline.readOfflineTune(55)).toBeNull();
    expect((await names.loadTuneNameIndexDb()).tunes.map(t => t.name)).toEqual(['Renamed']);
  });

  it('keeps what it has when the file does not read — not this file, another format — and never rejects', async () => {
    serve(PUBLISHED);
    await (await tab()).sync.ensureTheSessionData();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of [[], { format: 2, tunes: DATABASE.tunes }, { format: 1, tunes: [{ id: 'x' }] }]) {
      serve({ [META]: meta('x2'), [DB]: bad });
      const { offline, sync, names } = await tab();
      await expect(sync.ensureTheSessionData()).resolves.toBeUndefined();
      expect((await offline.readOfflineTune(55))!.name).toBe('The Kesh');
      expect((await names.loadTuneNameIndexDb()).commitSha).toBe('x1');
    }
  });

  it('reads as none when it is of another format', async () => {
    serve(PUBLISHED);
    await (await tab()).sync.ensureTheSessionData();
    const d = await openDB('cadence-thesession-offline');
    await d.put('meta', { format: 0, sha: 'x1' }, 'meta');
    d.close();
    expect(await (await tab()).offline.readOfflineTune(55)).toBeNull();
  });

  it('is not built when the origin has too little room left: the user\'s own writes come first', async () => {
    vi.stubGlobal('navigator', { onLine: true, storage: { estimate: async () => ({ quota: 1_000_000_000, usage: 900_000_000 }) } });
    const asked = serve(PUBLISHED);
    const { offline, sync, names } = await tab();
    await sync.ensureTheSessionData();
    // the names (~1 MB) are kept all the same, the copy (~20 MB) is not
    expect(asked).toEqual([META, DB]);
    expect(await offline.readOfflineTune(55)).toBeNull();
    expect((await names.loadTuneNameIndexDb()).tunes).toHaveLength(2);
  });

  it('is looked at once a tab, and tried again a minute after the network failed — not on every search', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let asked = serve({ [META]: 'network' });
    const { offline, sync } = await tab();
    await sync.ensureTheSessionData();
    expect(asked).toHaveLength(1);
    asked = serve(PUBLISHED);
    await sync.ensureTheSessionData();
    expect(asked).toEqual([]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await sync.ensureTheSessionData();
    await sync.ensureTheSessionData();
    expect(asked).toEqual([META, DB]);
    expect(await offline.readOfflineTune(55)).not.toBeNull();
  });

  // setting_popularity.json had a commit of its own on 2026-12-19: the copy,
  // which reads it, is made again; the names, which do not, are not.
  it('makes the copy again for a commit of the popularity files alone, not the names', async () => {
    serve({ [META]: { files: { database: { sha: 'x1', date: '', sources: { tunes: 'x1', aliases: 'x1' } } } }, [DB]: DATABASE });
    await (await tab()).sync.ensureTheSessionData();
    const asked = serve({ [META]: { files: { database: { sha: 'x1+p2', date: '', sources: { tunes: 'x1', aliases: 'x1' } } } }, [DB]: DATABASE });
    const { sync, names } = await tab();
    // a mark in what is kept: a rewrite, even of the same names, would take it away
    const marked = { commitSha: 'x1', tunes: [{ id: 1, name: 'MARK', type: '', meter: '', mode: '' }] };
    await names.saveTuneNameIndexDb(marked);
    await sync.ensureTheSessionData();
    expect(asked).toEqual([META, DB]);
    expect(await names.loadTuneNameIndexDb()).toEqual(marked);
    const copy = await openDB('cadence-thesession-offline');
    expect((await copy.get('meta', 'meta') as { sha: string }).sha).toBe('x1+p2');
    copy.close();
  });
});

// ── fetchTuneById: the API, and the copy only when TheSession is out of reach ─

describe('fetchTuneById', () => {
  /** A device that built its copy, in a new tab. */
  const withCopy = async () => {
    serve(PUBLISHED);
    await (await tab()).sync.ensureTheSessionData();
    return (await tab()).service;
  };

  // One tune as TheSession-data gave it and as the API answered for it, both
  // recorded (the fixture says when): six settings, four of them tied, one
  // merged in from another tune whose tunebooks therefore do not count, eleven
  // aliases. The card made offline is the card made online.
  it('makes, from the copy, the very card the API makes (recorded: thesession:4041)', async () => {
    const fx = JSON.parse(readFileSync(new URL('./theSessionOffline.fixture.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const api = 'https://thesession.org/tunes/4041?format=json&orderby=popular';
    serve({ [META]: meta('x1'), [DB]: buildDatabase(fx['tunes'], fx['aliases'], fx['setting_popularity'], fx['tune_popularity']) });
    await (await tab()).sync.ensureTheSessionData();
    const { service } = await tab();
    serve({ [api]: fx['api'] });
    const online = await service.fetchTuneById(4041);
    serve({ [api]: 'network' });
    const offline = await service.fetchTuneById(4041);
    expect(offline.settings.map(x => x.id)).toEqual(online.settings.map(x => x.id));
    const { id: _a, ...onlineCard } = service.tuneResultToCard(online);
    const { id: _b, ...offlineCard } = service.tuneResultToCard(offline);
    expect(offlineCard).toEqual(onlineCard);
  });

  it('reads the copy for a server down or refusing for now, too', async () => {
    const service = await withCopy();
    for (const status of [500, 503, 429]) {
      serve({ [API_55]: status });
      expect((await service.fetchTuneById(55)).name).toBe('The Kesh');
    }
  });

  it('never stands in for a 404: there is no such tune', async () => {
    const service = await withCopy();
    // by name: the modules were loaded afresh, their classes with them
    serve({ [API_55]: 404 });
    await expect(service.fetchTuneById(55)).rejects.toMatchObject({ name: new HttpError(404, '').name, status: 404 });
  });

  it('stands in for a 451 when it has the tune — TheSession publishes it in its data — without going on for the next', async () => {
    const service = await withCopy();
    serve({ [API_55]: 451 });
    expect((await service.fetchTuneById(55)).name).toBe('The Kesh');
    // TheSession answered: the next tune is asked of it, not of the copy
    const asked = serve({ 'https://thesession.org/tunes/7192?format=json&orderby=popular': 'network' });
    await service.fetchTuneById(7192);
    expect(asked).toEqual(['https://thesession.org/tunes/7192?format=json&orderby=popular']);
    // not in the copy: the 451 as before
    serve({ 'https://thesession.org/tunes/5175?format=json&orderby=popular': 451 });
    await expect(service.fetchTuneById(5175)).rejects.toMatchObject({ name: new TuneUnavailableError('').name });
  });

  it('fails as before when the copy does not have the tune, or there is none', async () => {
    let service = await withCopy();
    serve({ 'https://thesession.org/tunes/1?format=json&orderby=popular': 'network' });
    await expect(service.fetchTuneById(1)).rejects.toBeInstanceOf(TypeError);
    vi.stubGlobal('indexedDB', new IDBFactory());
    service = (await tab()).service;
    serve({ [API_55]: 'network' });
    await expect(service.fetchTuneById(55)).rejects.toBeInstanceOf(TypeError);
  });

  it('goes on reading the copy a while once it stood in, without waiting on TheSession for every tune', async () => {
    const service = await withCopy();
    serve({ [API_55]: 'network' });
    await service.fetchTuneById(55);
    const asked = serve({ [API_55]: 'network' });
    expect((await service.fetchTuneById(7192)).name).toBe('John Donald Of Coullie');
    expect((await service.fetchTuneById(55)).name).toBe('The Kesh');
    expect(asked).toEqual([]);
    // a tune the copy does not have is still asked of TheSession
    await expect(service.fetchTuneById(1)).rejects.toBeInstanceOf(Error);
    expect(asked).toHaveLength(1);
    // and once the while is over, TheSession first again
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await service.fetchTuneById(55);
    expect(asked).toHaveLength(2);
  });

  it('fetchLiveTuneById never reads the copy: it is what rewrites cards already there', async () => {
    const service = await withCopy();
    serve({ [API_55]: 'network' });
    await expect(service.fetchLiveTuneById(55)).rejects.toBeInstanceOf(TypeError);
  });
});
