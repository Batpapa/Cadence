import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildDatabase } from '../../scripts/thesession-database.mjs';
import { databaseAliasRows, databaseTuneRows, readDatabase } from './theSessionDatabase';
import { tunesFromDump, aliasesFromDump } from './tuneIndexDb';

// ── database.json: made by the deploy, read on the device ────────────────────

const TUNES = [
  { tune_id: '55', setting_id: '55', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Gmajor', abc: 'GAG', date: '2001-08-12 10:00:00', username: 'Jeremy', composer: '' },
  { tune_id: '7192', setting_id: '7192', name: 'John Donald Of Coullie', type: 'reel', meter: '4/4', mode: 'Dmajor', abc: 'a', date: '2007-01-01 00:00:00', username: 'A', composer: 'Trad' },
  // a tune's rows need not follow each other
  { tune_id: '55', setting_id: '12493', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Amixolydian', abc: 'ABA', date: '2003-01-01 00:00:00', username: 'Dreamer', composer: 'Niel Gow' },
  // the dump repeats a setting whose tune has two composers: the first row is kept
  { tune_id: '55', setting_id: '12493', name: 'Kesh, The', type: 'jig', meter: '6/8', mode: 'Amixolydian', abc: 'ABA', date: '2003-01-01 00:00:00', username: 'Dreamer', composer: 'Jenna Reid' },
];
const ALIASES = [
  { tune_id: '55', alias: 'Kesh, The', name: 'Kesh, The' },
  { tune_id: '7192', alias: 'Coullie', name: 'John Donald Of Coullie' },
  { tune_id: '55', alias: 'Kesh Jig, The', name: 'Kesh, The' },
  { tune_id: '55', alias: 'Kesh Jig, The', name: 'Kesh, The' },
];
const SETTING_POPULARITY = [
  { name: 'Kesh, The', tune_id: '55', setting_id: '55', popularity: '669' },
  // the same setting under another tunebook name: summed
  { name: 'Off To California', tune_id: '55', setting_id: '55', popularity: '1' },
  // a setting since merged into tune 55, counted under its old tune: not 55's
  { name: 'Other', tune_id: '999', setting_id: '12493', popularity: '500' },
];
const TUNE_POPULARITY = [{ name: 'Kesh, The', tune_id: '55', tunebooks: '7859' }];

describe('buildDatabase (scripts/thesession-database.mjs)', () => {
  it('holds each tune once, its settings in order, popularity counted for this tune, the first of repeated rows', () => {
    expect(buildDatabase(TUNES, ALIASES, SETTING_POPULARITY, TUNE_POPULARITY)).toEqual({
      format: 1,
      tunes: [
        {
          id: 55, name: 'Kesh, The', type: 'jig', tunebooks: 7859, aliases: ['Kesh, The', 'Kesh Jig, The', 'Kesh Jig, The'],
          settings: [
            [55, 'Gmajor', 'GAG', 'Jeremy', '2001-08-12 10:00:00', 670, '', '6/8'],
            [12493, 'Amixolydian', 'ABA', 'Dreamer', '2003-01-01 00:00:00', 0, 'Niel Gow', '6/8'],
          ],
        },
        {
          id: 7192, name: 'John Donald Of Coullie', type: 'reel', tunebooks: null, aliases: ['Coullie'],
          settings: [[7192, 'Dmajor', 'a', 'A', '2007-01-01 00:00:00', 0, 'Trad', '4/4']],
        },
      ],
    });
  });

  it('refuses files that are not TheSession-data\'s', () => {
    expect(() => buildDatabase([], ALIASES, SETTING_POPULARITY, TUNE_POPULARITY)).toThrow();
    expect(() => buildDatabase(TUNES, ALIASES, '<html>', TUNE_POPULARITY)).toThrow();
    expect(() => buildDatabase([{ nothing: 1 }], ALIASES, SETTING_POPULARITY, TUNE_POPULARITY)).toThrow();
  });
});

describe('readDatabase', () => {
  const db = buildDatabase(TUNES, ALIASES, SETTING_POPULARITY, TUNE_POPULARITY);

  it('reads the file the deploy makes', () => {
    expect(readDatabase(JSON.parse(JSON.stringify(db)))).toEqual(db.tunes);
  });

  it('refuses anything else: another format, not this file, a tune not as it should be', () => {
    expect(() => readDatabase({ ...db, format: 2 })).toThrow(/format 2/);
    expect(() => readDatabase(TUNES)).toThrow();
    expect(() => readDatabase({ format: 1, tunes: [] })).toThrow();
    expect(() => readDatabase({ format: 1, tunes: [{ ...db.tunes[0], settings: [[55, 'Gmajor']] }] })).toThrow();
    expect(() => readDatabase(null)).toThrow();
  });
});

// The indexes built from tunes.json's and aliases.json's rows are built from
// the rows database.json gives back: what they keep must not change by a byte.
describe('the rows given back', () => {
  it('are those of the files, each setting once (the first), every field the readers read', () => {
    const db = buildDatabase(TUNES, ALIASES, SETTING_POPULARITY, TUNE_POPULARITY);
    const rows = databaseTuneRows(db.tunes);
    expect(rows).toEqual([TUNES[0], TUNES[2], TUNES[1]]);
    expect(tunesFromDump(rows)).toEqual(tunesFromDump(TUNES));
    expect(aliasesFromDump(databaseAliasRows(db.tunes))).toEqual(aliasesFromDump(ALIASES));
  });

  it('are those of a real tune (thesession:4041, the export of 2026-12-20)', () => {
    const fx = JSON.parse(readFileSync(new URL('./theSessionOffline.fixture.json', import.meta.url), 'utf8')) as Record<string, Array<Record<string, string>>>;
    const db = buildDatabase(fx['tunes'], fx['aliases'], fx['setting_popularity'], fx['tune_popularity']);
    const byId = (a: { setting_id?: string }, b: { setting_id?: string }) => Number(a.setting_id) - Number(b.setting_id);
    expect([...databaseTuneRows(db.tunes)].sort(byId)).toEqual([...fx['tunes']!].sort(byId));
    expect(aliasesFromDump(databaseAliasRows(db.tunes))).toEqual(aliasesFromDump(fx['aliases'] as Array<{ tune_id: string; alias: string }>));
  });
});
