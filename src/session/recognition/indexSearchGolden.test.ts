import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { addAliases, addSettings, configureForQuery, TuneQuery } from './folkfriendQuery';
import { FF_MIN_QUERY_LENGTH, FF_QUERY_REPASS_SIZE } from '../sessionConfig';

// Cadence's own index search (transcriptor/rust/src/search/) against FolkFriend's answers, as
// TEXT, byte for byte. FolkFriend's module searched the index until 2026-12-09; before it was
// removed, its answers were recorded once (test-fixtures/index-search-golden.json.gz, `recorded`
// says which module) with Cadence's configuration, over an index made like the worker's merged
// one (prefixed ids, sources and their order, cards on TheSession tunes and of their own,
// unnamed tunes, non-numeric ids, contours with symbols the fold drops) and 95 contours (windows
// of the sample settings, moved, noisy, random; queries too short, of foreign bytes, past the
// 8-bit kernel's 84 symbols, longer than settings). Every query answer (the first 20 tunes,
// scores, keys, other keys, names), every shortlist (FolkFriend's: a fresh instance loaded with
// the tunes' settings and names), every tune's settings and names, every contour's ABC. Both
// builds of the module. Any change to the search that moves one byte here moves the recognition.

interface Golden {
  recorded: string;
  config: { numRepass: number; minQueryLength: number };
  sourceOrder: string[];
  index: { settings: Record<string, unknown>; aliases: Record<string, unknown> };
  tunes: Record<string, { settings: string; aliases: string }>;
  cases: Array<{ contour: string; query: string; shortlistTunes: string[]; shortlist: string; abc: string | null }>;
}

const golden = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, '../../../test-fixtures/index-search-golden.json.gz'))).toString('utf8')) as Golden;
const VENDOR = resolve(__dirname, '../../../vendor/cadence-transcriptor');

describe.each([['SIMD', 'cadence_transcriptor_bg_simd.wasm'], ['scalar', 'cadence_transcriptor_bg.wasm']])('the %s build', (_build, wasm) => {
  it('answers what FolkFriend answered, byte for byte', async () => {
    // a module of its own: the glue keeps the first build it is given
    vi.resetModules();
    const glue = await import('../../../vendor/cadence-transcriptor/cadence_transcriptor.js');
    await glue.default(readFileSync(resolve(VENDOR, wasm)));
    expect(golden.config).toEqual({ numRepass: FF_QUERY_REPASS_SIZE, minQueryLength: FF_MIN_QUERY_LENGTH });

    const search = new glue.TuneSearch();
    configureForQuery(search);
    // FolkFriend read each setting once: the loop (INDEX_SEARCH_LOOPS) off, its answers to the byte
    search.set_circular(false);
    addSettings(search, golden.index.settings);
    addAliases(search, golden.index.aliases);
    search.set_source_order(golden.sourceOrder);
    search.finish();
    const q = new TuneQuery(search, null as never);

    for (const [tune, { settings, aliases }] of Object.entries(golden.tunes)) {
      expect(search.settings_of(tune), tune).toBe(settings);
      expect(search.aliases_of(tune), tune).toBe(aliases);
    }
    expect(golden.cases.length).toBeGreaterThan(90);
    for (const c of golden.cases) {
      expect(search.query(c.contour), c.contour).toBe(c.query);
      expect(search.shortlist(c.contour, c.shortlistTunes), c.contour).toBe(c.shortlist);
      expect(q.abcOf(c.contour), c.contour).toBe(c.abc);
    }
    search.free();
  }, 60_000);
});
