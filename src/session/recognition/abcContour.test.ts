import { readFileSync } from 'node:fs';
import nodePath from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initSync } from '../../../vendor/abccontour/abccontour.js';
import { abcContour, settingContour } from './abcContour';

// transcriptor/abccontour/tests/thesession-settings.json: settings of
// TheSession (2026-12-13) and the contours the reader's Rust source gives them
// (its `cargo test` holds the source to them) — every meter, rolls, endings, a
// tie into a repeat, `||1`, a part's `|:` left out, a `|:` never closed, `A/3`,
// a body that starts on a blank line, two voices, chords. Here, the WebAssembly
// shipped: built from that source, not from an older one.
const sample = JSON.parse(readFileSync(nodePath.resolve(__dirname, '../../../transcriptor/abccontour/tests/thesession-settings.json'), 'utf8')) as
  Record<string, { meter: string; mode: string; abc: string; contour: string }>;

/** A body in C major, 4/4, L:1/8. Contour symbols: C4 'm', D4 'o', E4 'q', F4 'r', G4 't', A4 'v', B4 'x'. */
const c = (abc: string) => settingContour({ abc, meter: '4/4', mode: 'Cmajor' });

beforeAll(() => {
  initSync({ module: readFileSync(nodePath.resolve(__dirname, '../../../vendor/abccontour/abccontour_bg.wasm')) });
});

describe('settingContour', () => {
  it.each(Object.entries(sample))('gives setting %s the contour of the reader\'s source', (_id, s) => {
    expect(settingContour(s)).toBe(s.contour);
  });

  it('takes the unit note length the index says', () => {
    expect(settingContour({ abc: 'C2D2|', meter: '4/4', mode: 'Cmajor', unit: '1/16' })).toBe('mo');
    expect(settingContour({ abc: 'CD|', meter: '4/4', mode: 'Cmajor', unit: ' ' })).toBe('mo');
  });

  it('unfolds the repeats, and repeats a |: never closed when its end is certain', () => {
    expect(c('|:CD|1E:|2F|')).toBe('moqmor');
    expect(c('|:CD|EF|:GA:|')).toBe('moqrmoqrtvtv');
    expect(c('|:CD|EF||GA|')).toBe('moqrtv');
  });

  it('plays the first voice, and the highest note of a chord', () => {
    expect(c('V:1\nCD|EF|\nV:2\nGA|Bc|\n')).toBe('moqr');
    expect(c('[CE]2 [EC]2|[G,C]D|')).toBe('qqqqmo');
  });

  it('reads any note length denominator', () => {
    expect(c('A/3A/3A/3 B|')).toBe('vx');
  });

  it('skips the blank lines before the body', () => {
    expect(c('\r\n\r\nCD|EF|')).toBe('moqr');
  });

  it('leaves the ornaments out', () => {
    expect(c('~A3 {g}B !trill!c2 d|')).toBe(c('A3 B c2 d|'));
  });
});

describe('abcContour', () => {
  it('takes a whole ABC file as the index takes its setting', () => {
    const s = sample['1']!;
    const file = ['X: 1', 'T: The Kesh', 'R: reel', `M: ${s.meter}`, 'L: 1/8', `K: ${s.mode}`, s.abc.replace(/\r/g, '')].join('\n');
    expect(abcContour(file)).toBe(s.contour);
  });

  it('reads a hornpipe as a reel of the same notes', () => {
    const tune = (r: string) => abcContour(`X:1\nT:t\nR: ${r}\nM:4/4\nL:1/8\nK:C\nCDEF GABc|cBAG FEDC|`);
    expect(tune('hornpipe')).toBe('moqrtvxyyxvtrqom');
    expect(tune('hornpipe')).toBe(tune('reel'));
  });

  // What abcjs draws and plays with less of a header than the reader wants.
  it('reads a tune without its X:, without its K:, or whose key cannot be read, as abcjs does', () => {
    const head = 'T:t\nM:4/4\nL:1/8\n', music = 'CDEF GABc|';
    expect(abcContour(`${head}K:G\n${music}`)).toBe(abcContour(`X:1\n${head}K:G\n${music}`));
    for (const abc of [`X:1\n${head}${music}`, `${head}${music}`, music, `X:1\n${head}K:g\n${music}`, `${head}K:\r\n${music}`]) {
      expect(abcContour(abc), abc).toBe('moqrtvxy');
    }
    // the key written in the music is read
    expect(abcContour(`${head}[K:G]${music}`)).toBe('moqstvxy');
  });

  it('leaves the ornaments out of a file, not its header', () => {
    const head = 'X:1\nT:Tom~Jerry {x}\nM:4/4\nL:1/8\nK:D\n';
    expect(abcContour(head + 'dBAF ~A3 f|{g}e2 !roll!d2|')).toBe(abcContour(head + 'dBAF A3 f|e2 d2|'));
  });

  it('gives nothing for text that is not music', () => {
    expect(abcContour('hello')).toBeNull();
    expect(abcContour('T:notes\nPlayed at the cafe | in D, then in G |')).toBeNull();
  });
});
