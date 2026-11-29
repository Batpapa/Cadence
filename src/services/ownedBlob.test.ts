import { describe, it, expect } from 'vitest';
import { ownedCopy } from './ownedBlob';

// What WebKit then does with it is for an iPhone to tell (ownedBlob.ts); here,
// only that the copy is a Blob of its own carrying the same bytes and type.

describe('ownedCopy', () => {
  it('gives the same bytes and type in a Blob of its own', async () => {
    const parts = [new Blob([new Uint8Array([1, 2, 3])]), new Blob([new Uint8Array([4, 5])])];
    const source = new Blob(parts, { type: 'audio/webm' });
    const copy = await ownedCopy(source);
    expect(copy).not.toBe(source);
    expect(copy.type).toBe('audio/webm');
    expect([...new Uint8Array(await copy.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps an empty type empty', async () => {
    const copy = await ownedCopy(new Blob([new Uint8Array([7])]));
    expect(copy.type).toBe('');
    expect(copy.size).toBe(1);
  });
});
