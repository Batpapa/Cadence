import { describe, it, expect } from 'vitest';
import { isLfsPointer, rawDataUrl, lfsDataUrl } from './theSessionData';

// The pointer raw.githubusercontent.com gave for json/tune_popularity.json at
// 10a3ce0 (2026-12-13), as it came.
const POINTER = 'version https://git-lfs.github.com/spec/v1\noid sha256:a47d50e0b29f30741f01f6e89d13e1ffc7b42cddba51261e1e0733c9d90d735b\nsize 760244\n';

describe('isLfsPointer', () => {
  it('knows a pointer, as text and as bytes', () => {
    expect(isLfsPointer(POINTER)).toBe(true);
    expect(isLfsPointer(new TextEncoder().encode(POINTER))).toBe(true);
  });

  it('leaves the file itself alone', () => {
    expect(isLfsPointer('[\n{"name":"Drowsy Maggie","tune_id":"27","tunebooks":"8077"}]')).toBe(false);
    expect(isLfsPointer('')).toBe(false);
    // a long answer is never a pointer, whatever it starts with
    expect(isLfsPointer(POINTER + 'x'.repeat(2000))).toBe(false);
  });
});

describe('data URLs', () => {
  it('points raw and media at the same file', () => {
    expect(rawDataUrl('main', 'json/tunes.json')).toBe('https://raw.githubusercontent.com/adactio/TheSession-data/main/json/tunes.json');
    expect(lfsDataUrl('abc', 'json/tunes.json')).toBe('https://media.githubusercontent.com/media/adactio/TheSession-data/abc/json/tunes.json');
  });
});
