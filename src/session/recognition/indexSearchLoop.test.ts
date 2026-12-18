import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { addAliases, addSettings, configureForQuery } from './folkfriendQuery';
import { INDEX_SEARCH_LOOPS } from '../sessionConfig';

// The index search reading settings in a loop (INDEX_SEARCH_LOOPS): the SIMD build's answers
// are the scalar build's, text for text, over the golden index and contours of
// indexSearchGolden.test.ts (which checks FolkFriend's search, the loop off); and a window over
// the end of a tune and its repeat finds the tune. The alignment itself is checked against the
// contour followed by its beginning in the Rust tests (nw.rs).

interface Golden {
  sourceOrder: string[];
  index: { settings: Record<string, unknown>; aliases: Record<string, unknown> };
  cases: Array<{ contour: string; shortlistTunes: string[] }>;
}

const golden = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, '../../../test-fixtures/index-search-golden.json.gz'))).toString('utf8')) as Golden;
const VENDOR = resolve(__dirname, '../../../vendor/cadence-transcriptor');

async function build(wasm: string) {
  // a module of its own: the glue keeps the first build it is given
  vi.resetModules();
  const glue = await import('../../../vendor/cadence-transcriptor/cadence_transcriptor.js');
  await glue.default(readFileSync(resolve(VENDOR, wasm)));
  return glue;
}

describe('the index search in a loop', () => {
  it('is what the search does', () => {
    expect(INDEX_SEARCH_LOOPS).toBe(true);
  });

  it('answers the same in both builds', async () => {
    const answers: string[][] = [];
    for (const wasm of ['cadence_transcriptor_bg_simd.wasm', 'cadence_transcriptor_bg.wasm']) {
      const glue = await build(wasm);
      const search = new glue.TuneSearch();
      configureForQuery(search);
      addSettings(search, golden.index.settings);
      addAliases(search, golden.index.aliases);
      search.set_source_order(golden.sourceOrder);
      search.finish();
      answers.push(golden.cases.flatMap(c => [search.query(c.contour), search.shortlist(c.contour, c.shortlistTunes)]));
      search.free();
    }
    expect(answers[0]!.length).toBeGreaterThan(180);
    expect(answers[0]).toEqual(answers[1]);
  }, 60_000);

  it('finds a tune from a window over its end and its repeat', async () => {
    const glue = await build('cadence_transcriptor_bg_simd.wasm');
    // two parts of 32 quavers, no 4-gram in common; the window: the last 20 of B, the first 20 of A
    const partA = 'abcdefghabcdefghabcdefghabcdefgh', partB = 'lkjihgfelkjihgfelkjihgfelkjihgfe';
    const window = partB.slice(12) + partA.slice(0, 20);
    const settings = { s1: { tune_id: 't1', meter: '4/4', mode: 'Dmajor', abc: '', dance: 'reel', contour: partA + partB } };
    const scoreOf = (loop: boolean) => {
      const search = new glue.TuneSearch();
      configureForQuery(search);
      search.set_circular(loop);
      addSettings(search, settings);
      search.finish();
      const top = JSON.parse(search.query(window)) as Array<{ score: number }>;
      search.free();
      return top[0]?.score ?? 0;
    };
    expect(scoreOf(true)).toBe(1);
    expect(scoreOf(false)).toBeLessThan(0.75);
  });
});
