import { describe, expect, it, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import init, { TuneSearch } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { addAliases, addSettings, configureForQuery, settingsOf, TuneQuery } from './folkfriendQuery';
import { PlayedPitch } from './playedPitch';
import { prefixedIndex } from './indexStore';

// The index search in Node, as the worker sets it up: the transcriptor's module and its search
// over an index of the sample settings (test-fixtures/abc-contour-index-sample.json), asked with
// a window's worth of one of them as the recogniser writes it — one pitch class a quaver. (Moved
// here from the test of the recognition engine it served, removed with the decoder unification,
// 2026-12-08: the recognition end to end is unifiedRecognition.test.ts; FolkFriend's answers,
// byte for byte, indexSearchGolden.test.ts.)

const CONTOUR_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';
const sample = JSON.parse(readFileSync(resolve(__dirname, '../../../test-fixtures/abc-contour-index-sample.json'), 'utf8')) as Record<string, { meter: string; mode: string; contour: string }>;

/** The setting's first `quavers` quavers as the recogniser's query: each MIDI symbol (MIDI 48 =
 *  'a') to its pitch class ('a' = C ... 'l' = B). About 10 s of a reel. */
function query(contour: string, quavers = 80): string {
  let s = '';
  for (const c of contour.slice(0, quavers)) s += String.fromCharCode(97 + (CONTOUR_CHARS.indexOf(c) % 12));
  return s;
}

const TUNES = ['1', '39'];

beforeAll(async () => {
  await init(readFileSync(resolve(__dirname, '../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm')));
});

/** A search over `index`, set up as the worker sets it up. */
function searchOf(index: { settings: Record<string, unknown>; aliases: Record<string, unknown> }): TuneSearch {
  const s = new TuneSearch();
  configureForQuery(s);
  addSettings(s, index.settings);
  addAliases(s, index.aliases);
  s.finish();
  return s;
}

// The index as the worker merges it since 2026-12-06 (indexedId.ts): every id
// with its index's prefix — and an index from elsewhere may give a tune no
// name, which FolkFriend's engine used to panic on (`aliases.get(..).unwrap()[0]`).
describe('a merged index, prefixed ids', () => {
  let merged: TuneQuery;
  let search: TuneSearch;
  beforeAll(() => {
    const raw: { settings: Record<string, IndexSettingLike>; aliases: Record<string, string[]> } = { settings: {}, aliases: {} };
    for (const [id, s] of Object.entries(sample)) {
      raw.settings[id] = { tune_id: id, meter: s.meter, mode: s.mode, abc: '', dance: 'reel', contour: s.contour };
      // Tune 39 has no names at all, tune 1 an empty list.
      if (id === '1') raw.aliases[id] = [];
      else if (id !== '39') raw.aliases[id] = [`tune ${id}`];
    }
    // Two more settings of tune 1, out of order: the engine keeps a tune's
    // settings by their number, the first being the tune's main one.
    raw.settings['100'] = { ...raw.settings['1']!, tune_id: '1' };
    raw.settings['20'] = { ...raw.settings['1']!, tune_id: '1' };
    search = searchOf(prefixedIndex(raw, 'thesession'));
    const pp = new PlayedPitch(t => settingsOf<{ contour: string }>(search, t).map(([id, s]) => [id, s.contour] as [string, string]));
    merged = new TuneQuery(search, pp);
  });

  // FolkFriend's engine panicked on either, and a panicked module answered
  // nothing ever after: each test queries again.
  it('leaves out of the shortlist a tune the index does not hold, and still answers', () => {
    const list = merged.shortlist(query(sample['1']!.contour), ['thesession:1', 'thesession:999999', 'elsewhere:1'], 0);
    expect(list.map(c => c.tuneId)).toEqual(['thesession:1']);
    expect(merged.shortlist(query(sample['1']!.contour), ['nowhere:5'], 0)).toEqual([]);
    expect(merged.query(query(sample['1']!.contour), 0)[0]!.tuneId).toBe('thesession:1');
  });

  it('answers no settings for a tune the index does not hold, and still answers', () => {
    expect(settingsOf(search, 'nowhere:1')).toEqual([]);
    expect(settingsOf(search, 'thesession:999999')).toEqual([]);
    expect(JSON.parse(search.aliases_of('nowhere:1'))).toEqual([]);
    expect(search.has_tune('nowhere:1')).toBe(false);
    expect(settingsOf(search, 'thesession:1').map(([id]) => id)).toEqual(['thesession:1', 'thesession:20', 'thesession:100']);
    expect(merged.query(query(sample['39']!.contour), 0)[0]!.tuneId).toBe('thesession:39');
  });

  it('writes no ABC for a contour with no note, and still answers', () => {
    expect(merged.abcOf('')).toBeNull();
    // no pitch-class symbol in it: nothing left to show
    expect(merged.abcOf('zzzz')).toBeNull();
    expect(merged.abcOf(query(sample['1']!.contour))).toMatch(/^K:/);
    expect(merged.query(query(sample['39']!.contour), 0)[0]!.tuneId).toBe('thesession:39');
  });

  it.each(TUNES)('names tune %s first, by its prefixed id, with no title when it has no name', id => {
    const candidates = merged.query(query(sample[id]!.contour), 0);
    expect(candidates[0]!.tuneId).toBe(`thesession:${id}`);
    expect(candidates[0]!.settingId.startsWith('thesession:')).toBe(true);
    expect(candidates[0]!.title).toBeUndefined();
    expect(JSON.parse(search.aliases_of(`thesession:${id}`))).toEqual([]);
  });

  it('scores the tunes asked for alone (the shortlist), one candidate a tune', () => {
    const list = merged.shortlist(query(sample['1']!.contour), ['thesession:1', 'thesession:39', 'thesession:1'], 0);
    expect(list.map(c => c.tuneId).sort()).toEqual(['thesession:1', 'thesession:39']);
    expect(list.find(c => c.tuneId === 'thesession:1')!.score).toBeGreaterThan(list.find(c => c.tuneId === 'thesession:39')!.score);
  });

  it('keeps a tune\'s settings in TheSession\'s order', () => {
    const ids = (JSON.parse(search.settings_of('thesession:1')) as Array<[string, unknown]>).map(([sid]) => sid);
    expect(ids).toEqual(['thesession:1', 'thesession:20', 'thesession:100']);
  });
});

describe('the index fed setting by setting', () => {
  it('reads every field as the index\'s JSON text gives it', () => {
    // a number for a tune id, a missing field, null, an object where a string was expected, a
    // setting with no tune (left out), a setting that is not an object, names that are not all
    // strings, a name list that is not a list
    const c = sample['1']!.contour;
    const index = {
      settings: {
        a: { tune_id: 7, meter: '4/4', mode: null, abc: { x: 1 }, dance: true, contour: c, source: 'x' },
        b: { tune_id: '7', meter: 3, contour: c.slice(40), source: null },
        c: { meter: '4/4', contour: c },
        d: null,
        e: 'nothing',
        f: { tune_id: 'eight', contour: sample['39']!.contour, source: 5 },
      },
      aliases: { 7: ['Seven', 7, null, { a: 1 }, false], eight: 'Eight' },
    };
    const bySetting = searchOf(index);
    const byText = new TuneSearch();
    configureForQuery(byText);
    expect(byText.add_index_json(JSON.stringify(index))).toBe(3);
    byText.finish();
    expect(bySetting.len()).toBe(3);
    for (const t of ['7', 'eight', 'nowhere']) {
      expect(bySetting.settings_of(t)).toBe(byText.settings_of(t));
      expect(bySetting.aliases_of(t)).toBe(byText.aliases_of(t));
    }
    expect(JSON.parse(bySetting.aliases_of('7'))).toEqual(['Seven', '7', 'false']);
    for (const q of [query(c), query(sample['39']!.contour, 60)]) {
      expect(bySetting.query(q)).toBe(byText.query(q));
      expect(bySetting.shortlist(q, ['7', 'eight'])).toBe(byText.shortlist(q, ['7', 'eight']));
    }
  });
});

interface IndexSettingLike { tune_id: string; meter: string; mode: string; abc: string; dance: string; contour: string }
