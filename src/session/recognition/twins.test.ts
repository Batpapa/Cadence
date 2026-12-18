import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findTwins, meterClass, pitchClassContour, twinsInSearch, TWINS_REPASS, type TwinCandidate, type TwinSearch } from './twins';
import { addAliases, addSettings, configureForQuery } from './folkfriendQuery';
import { FF_QUERY_REPASS_SIZE } from '../sessionConfig';

// The rule of twins.ts on small indexes made up for it: each tune's settings,
// and how well each setting is found in each other one. A setting's contour
// is a name for it in pitch classes ('a'..'l'), which the rule takes as is;
// setting i of tune X is "X#i".

interface FakeTune { meter: string; settings: number }

/** `sims`: how well a setting is found in another — "X#i>Y#j" that one way,
 *  "X#i|Y#j" both ways, "X|Y" every setting of either in every one of the
 *  other; the most precise says. */
function fakeSearch(tunes: Record<string, FakeTune>, sims: Record<string, number>) {
  const contours = new Map<string, string>();
  const byName = new Map<string, string>();
  const contourOf = (name: string) => {
    const n = contours.size;
    const c = 'abcdefghijkl'[Math.floor(n / 144) % 12]! + 'abcdefghijkl'[Math.floor(n / 12) % 12]! + 'abcdefghijkl'[n % 12]!;
    contours.set(c, name);
    byName.set(name, c);
    return c;
  };
  const settings = new Map(Object.entries(tunes).map(([id, t]) =>
    [id, Array.from({ length: t.settings }, (_, i) => ({ settingId: `${id}#${i}`, contour: contourOf(`${id}#${i}`), meter: t.meter }))]));
  const tuneOf = (name: string) => name.split('#')[0]!;
  /** How well setting `q` is found in setting `s`. */
  const sim = (q: string, s: string): number => {
    if (q === s) return 1;
    const [x, y] = [tuneOf(q), tuneOf(s)];
    return sims[`${q}>${s}`] ?? sims[`${q}|${s}`] ?? sims[`${s}|${q}`] ?? sims[`${x}|${y}`] ?? sims[`${y}|${x}`] ?? 0;
  };
  const calls = { nearest: 0 };
  const search: TwinSearch = {
    nearest: (contour, n) => {
      calls.nearest++;
      const q = contours.get(contour)!;
      return Object.keys(tunes)
        .map((id): TwinCandidate => {
          const best = settings.get(id)!.reduce((p, s) => (sim(q, s.settingId) > sim(q, p.settingId) ? s : p));
          return { tuneId: id, settingId: best.settingId, score: sim(q, best.settingId), meter: tunes[id]!.meter, dance: 'reel', title: `Tune ${id}` };
        })
        .filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, n);
    },
    scoresIn: (query, cs) => cs.map(c => sim(contours.get(query)!, contours.get(c)!)),
    scoresAgainst: (queries, c) => queries.map(q => sim(contours.get(q)!, contours.get(c)!)),
    settings: id => settings.get(id) ?? [],
  };
  return { search, calls };
}

const ids = (twins: ReturnType<typeof findTwins>) => twins.map(t => t.tuneId);
const one = (meter = '4/4') => ({ meter, settings: 1 });

describe('twins', () => {
  it('finds a tune whose version and the detected one are each found in the other at 0.6, and leaves the others', () => {
    const { search } = fakeSearch({ a: one(), b: one(), c: one() }, { 'a|b': 0.65, 'a|c': 0.55 });
    const twins = findTwins(search, 'a', 'a#0');
    expect(ids(twins)).toEqual(['b']);
    expect(twins[0]).toEqual({ tuneId: 'b', settingId: 'b#0', title: 'Tune b', score: 0.65, dance: 'reel', meter: '4/4' });
  });

  it('has none for a version with no twin, and for a version or a tune the search does not hold', () => {
    const { search } = fakeSearch({ a: one(), b: one() }, { 'a|b': 0.3 });
    expect(findTwins(search, 'a', 'a#0')).toEqual([]);
    expect(findTwins(search, 'a', 'a#7')).toEqual([]);
    expect(findTwins(search, 'nowhere', 'nowhere#0')).toEqual([]);
  });

  it('wants both ways: a short version inside a long one is found one way only', () => {
    const { search } = fakeSearch({ a: one(), b: one() }, { 'a#0>b#0': 0.9, 'b#0>a#0': 0.4 });
    expect(findTwins(search, 'a', 'a#0')).toEqual([]);
    // and the lower of the two is the score
    const both = fakeSearch({ a: one(), b: one() }, { 'a#0>b#0': 0.9, 'b#0>a#0': 0.7 });
    expect(findTwins(both.search, 'a', 'a#0')[0]!.score).toBe(0.7);
  });

  it('compares the detected version, not its tune: one version posted under the wrong name', () => {
    // a's first version is b note for note; its 3 others are another tune.
    const { search } = fakeSearch({ a: { meter: '4/4', settings: 4 }, b: one() }, { 'a#0|b#0': 0.85, 'a|b': 0.4 });
    expect(ids(findTwins(search, 'a', 'a#0'))).toEqual(['b']);
    expect(findTwins(search, 'a', 'a#2')).toEqual([]);
  });

  it('wants a third of the other tune\'s versions, rounded up', () => {
    const tunes = { a: one(), b: { meter: '4/4', settings: 4 } };
    // 1 of 4: not enough (2 needed)
    expect(findTwins(fakeSearch(tunes, { 'a#0|b#1': 0.9, 'a|b': 0.3 }).search, 'a', 'a#0')).toEqual([]);
    // 2 of 4: a twin, on its version that matches best
    const twins = findTwins(fakeSearch(tunes, { 'a#0|b#1': 0.7, 'a#0|b#3': 0.9, 'a|b': 0.3 }).search, 'a', 'a#0');
    expect(twins).toMatchObject([{ tuneId: 'b', settingId: 'b#3', score: 0.9 }]);
    // 1 of 3: enough
    expect(ids(findTwins(fakeSearch({ a: one(), b: { meter: '4/4', settings: 3 } }, { 'a#0|b#2': 0.6, 'a|b': 0.3 }).search, 'a', 'a#0'))).toEqual(['b']);
  });

  it('looks at no candidate the whole index puts under 0.35', () => {
    // b's first version matches a, but the search finds a's version in b at 0.3 at best
    const { search } = fakeSearch({ a: one(), b: one() }, { 'a#0>b#0': 0.3, 'b#0>a#0': 0.9 });
    expect(findTwins(search, 'a', 'a#0')).toEqual([]);
  });

  it('keeps a tune of another meter out, but not one of the same meter class', () => {
    const { search } = fakeSearch(
      { a: one('6/8'), b: one('4/4'), c: one('12/8'), d: one('3/4') },
      { 'a|b': 0.95, 'a|c': 0.8, 'a|d': 0.75 },
    );
    expect(ids(findTwins(search, 'a', 'a#0'))).toEqual(['c', 'd']);
    expect([meterClass('6/8'), meterClass('12/8'), meterClass('3/4'), meterClass('3/2')]).toEqual([3, 3, 3, 3]);
    expect([meterClass('2/4'), meterClass('4/4'), meterClass('9/8'), meterClass('C'), meterClass('')]).toEqual([1, 1, 9, null, null]);
  });

  it('asks the whole index once', () => {
    const { search, calls } = fakeSearch({ a: one(), b: one(), c: one() }, { 'a|b': 0.65, 'a|c': 0.62, 'b|c': 0.9 });
    expect(ids(findTwins(search, 'a', 'a#0'))).toEqual(['b', 'c']);
    expect(calls.nearest).toBe(1);
  });

  it('folds a contour to pitch classes as the search does', () => {
    expect(pitchClassContour('abcmnoABxyz')).toBe('abcabccdlab');
  });
});

describe('twins in the loaded search', () => {
  it('sets the repass for its own queries and puts the recognition\'s back, even when it throws', () => {
    const repass: number[] = [];
    const s = {
      set_num_repass: (n: number) => { repass.push(n); },
      settings_of: () => { throw new Error('boom'); },
    };
    expect(() => twinsInSearch(s as never, 'x', 'x', () => { throw new Error('none'); })).toThrow('boom');
    expect(repass).toEqual([TWINS_REPASS, FF_QUERY_REPASS_SIZE]);
  });

  it('finds the same tune in two indexes, and not another, with the shipped search', async () => {
    vi.resetModules();
    const glue = await import('../../../vendor/cadence-transcriptor/cadence_transcriptor.js');
    await glue.default(readFileSync(resolve(__dirname, '../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm')));
    const search = new glue.TuneSearch();
    configureForQuery(search);
    const tune = 'dfaafdefgfedcdefdfaafdefgecdedcbdfaafdefgfedcdefgfedcbaagfedcbaa';
    const other = 'lkjihgfelkjihgfelkjihgfeabababababcdcdcdcdcefefefefeghghghghgijij';
    addSettings(search, {
      'thesession:1': { tune_id: 'thesession:10', meter: '4/4', mode: 'Dmajor', abc: '', dance: 'reel', contour: tune, source: 'thesession' },
      'thesession:4': { tune_id: 'thesession:10', meter: '4/4', mode: 'Dmajor', abc: '', dance: 'reel', contour: other, source: 'thesession' },
      'bede:7': { tune_id: 'bede:70', meter: '2/2', mode: 'Dmajor', abc: '', dance: 'reel', contour: tune.slice(0, 48) + 'gfedcbaa', source: 'bede' },
      'thesession:2': { tune_id: 'thesession:20', meter: '4/4', mode: 'Dmajor', abc: '', dance: 'reel', contour: other.split('').reverse().join(''), source: 'thesession' },
      'thesession:3': { tune_id: 'thesession:30', meter: '6/8', mode: 'Dmajor', abc: '', dance: 'jig', contour: tune, source: 'thesession' },
    });
    addAliases(search, { 'bede:70': ['Kesh, The'] });
    search.set_source_order(['thesession', 'bede']);
    search.finish();
    const made: number[] = [];
    const newSearch = () => { made.push(1); return new glue.TuneSearch(); };
    const twins = twinsInSearch(search, 'thesession:10', 'thesession:1', newSearch);
    // the jig, the same notes in 6/8, is of another meter class
    expect(twins.map(t => t.tuneId)).toEqual(['bede:70']);
    expect(twins[0]).toMatchObject({ settingId: 'bede:7', title: 'Kesh, The' });
    expect(twins[0]!.score).toBeGreaterThanOrEqual(0.6);
    expect(made.length).toBeGreaterThan(0);
    // from the tune's other version: not the Kesh
    expect(twinsInSearch(search, 'thesession:10', 'thesession:4', newSearch).map(t => t.tuneId)).not.toContain('bede:70');
    search.free();
  });
});
