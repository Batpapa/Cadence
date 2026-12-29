import { describe, it, expect } from 'vitest';
import { buildZip, audioExtension, buildZipBlob, readZipBlob, isZipBlob, zipSize } from './zip';

const u8 = (...b: number[]) => new Uint8Array(b);
const rd16 = (a: Uint8Array, o: number) => a[o]! | (a[o + 1]! << 8);
const rd32 = (a: Uint8Array, o: number) => (a[o]! | (a[o + 1]! << 8) | (a[o + 2]! << 16)) + a[o + 3]! * 0x1000000;

describe('buildZip', () => {
  it('produces a well-formed STORE archive whose payloads round-trip', () => {
    const files = [
      { name: 'one.webm', data: u8(1, 2, 3, 4, 5) },
      { name: 'sous/deux.mp3', data: u8(0xde, 0xad, 0xbe, 0xef) },
    ];
    const zip = buildZip(files, new Date(2026, 7, 31, 12, 0, 0));

    // Magic + EOCD bookkeeping.
    expect(rd32(zip, 0)).toBe(0x04034b50);
    const eocd = zip.length - 22;
    expect(rd32(zip, eocd)).toBe(0x06054b50);
    expect(rd16(zip, eocd + 10)).toBe(2);                      // entry count
    const cdOffset = rd32(zip, eocd + 16);
    expect(rd32(zip, cdOffset)).toBe(0x02014b50);

    // Walk local headers and extract each payload back, byte-identical.
    let pos = 0;
    for (const f of files) {
      expect(rd32(zip, pos)).toBe(0x04034b50);
      expect(rd16(zip, pos + 8)).toBe(0);                      // STORE
      const size = rd32(zip, pos + 22);
      const nameLen = rd16(zip, pos + 26);
      expect(size).toBe(f.data.length);
      expect(new TextDecoder().decode(zip.slice(pos + 30, pos + 30 + nameLen))).toBe(f.name);
      expect([...zip.slice(pos + 30 + nameLen, pos + 30 + nameLen + size)]).toEqual([...f.data]);
      pos += 30 + nameLen + size;
    }
    expect(pos).toBe(cdOffset);                                // no gaps, no overlap
  });

  it('a known CRC32 lands in the header (the field unzip tools verify)', () => {
    // CRC32 of "123456789" is the classic check value 0xCBF43926.
    const zip = buildZip([{ name: 'x', data: new TextEncoder().encode('123456789') }]);
    expect(rd32(zip, 14) >>> 0).toBe(0xcbf43926);
  });

  it('empty archive is still valid (EOCD only)', () => {
    const zip = buildZip([]);
    expect(zip.length).toBe(22);
    expect(rd32(zip, 0)).toBe(0x06054b50);
  });
});

describe('audioExtension', () => {
  it('maps common mimes, ignores codec suffixes, falls back to bin', () => {
    expect(audioExtension('audio/webm;codecs=opus')).toBe('webm');
    expect(audioExtension('audio/mpeg')).toBe('mp3');
    expect(audioExtension('audio/mp4')).toBe('m4a');
    expect(audioExtension(undefined)).toBe('bin');
    expect(audioExtension('application/x-whatever')).toBe('bin');
  });
});

describe('readZipBlob on an archive buildZip made', () => {
  const bytes = (...n: number[]) => new Uint8Array(n);
  const read = (z: Uint8Array<ArrayBuffer>) => readZipBlob(new Blob([z]));
  const bytesOf = async (blob: Blob) => Array.from(new Uint8Array(await blob.arrayBuffer()));

  it('reads back exactly what buildZip wrote', async () => {
    const entries = [
      { name: 'data.cdb', data: new TextEncoder().encode('{"cards":{}}') },
      { name: 'audio/s1.webm', data: bytes(1, 2, 3, 4, 5) },
    ];
    const round = await read(buildZip(entries));
    expect(round.map(e => e.name)).toEqual(['data.cdb', 'audio/s1.webm']);
    expect(await round[0]!.text()).toBe('{"cards":{}}');
    expect(await bytesOf(await round[1]!.copy())).toEqual([1, 2, 3, 4, 5]);
    expect(round.some(e => e.damaged)).toBe(false);
  });

  it('keeps UTF-8 names intact', async () => {
    const round = await read(buildZip([{ name: 'audio/Si Bheag, Si Mhór.webm', data: bytes(9) }]));
    expect(round[0]!.name).toBe('audio/Si Bheag, Si Mhór.webm');
  });

  it('handles an empty entry, which a zero-byte recording would produce', async () => {
    const round = await read(buildZip([{ name: 'empty.bin', data: new Uint8Array(0) }]));
    expect(round).toHaveLength(1);
    expect(await bytesOf(await round[0]!.copy())).toEqual([]);
  });

  it('refuses something that is not a zip rather than returning nothing', async () => {
    await expect(readZipBlob(new Blob(['this is a .cdb, not an archive']))).rejects.toThrow('not_a_zip');
  });

  it('refuses a compressed entry by name instead of skipping it', async () => {
    // A backup that quietly restores nine files out of ten is worse than one
    // that fails, so the method field is checked rather than assumed.
    const z = buildZip([{ name: 'audio/s1.webm', data: bytes(1, 2, 3) }]);
    // Flip the central directory's compression method to DEFLATE (8).
    const view = new DataView(z.buffer, z.byteOffset, z.byteLength);
    let central = -1;
    for (let i = 0; i < z.length - 4; i++) if (view.getUint32(i, true) === 0x02014b50) { central = i; break; }
    expect(central).toBeGreaterThan(-1);
    view.setUint16(central + 10, 8, true);
    await expect(read(z)).rejects.toThrow('zip_compressed_unsupported:audio/s1.webm');
  });
});

describe('buildZipBlob / readZipBlob', () => {
  const pattern = (n: number) => new Uint8Array(n).map((_, i) => (i * 31 + 7) % 256);

  it('writes what buildZip writes, byte for byte', async () => {
    const files = [
      { name: 'one.webm', data: u8(1, 2, 3, 4, 5) },
      { name: 'sous/deux.mp3', data: u8(0xde, 0xad, 0xbe, 0xef) },
    ];
    const when = new Date(2026, 7, 31, 12, 0, 0);
    const blob = await buildZipBlob([
      { name: 'one.webm', data: new Blob([files[0]!.data]) },
      { name: 'sous/deux.mp3', data: files[1]!.data },
    ], when);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(buildZip(files, when));
  });

  it('says its size before it is built', async () => {
    const big = pattern(9 * 1024 * 1024);
    const entries = [{ name: 'data.cdb', data: '{"cards":{}}' }, { name: 'audio/é.webm', data: new Blob([big]) }];
    const blob = await buildZipBlob(entries);
    expect(zipSize([{ name: 'data.cdb', bytes: 12 }, { name: 'audio/é.webm', bytes: big.length }])).toBe(blob.size);
  });

  it('reads back text and bytes, across more than one copy piece', async () => {
    const big = pattern(8 * 1024 * 1024 + 4321);
    const blob = await buildZipBlob([{ name: 'data.cdb', data: '{"a":1}' }, { name: 'audio/x.webm', data: new Blob([big]) }]);
    expect(await isZipBlob(blob)).toBe(true);
    const items = await readZipBlob(blob);
    expect(items.map(i => i.name)).toEqual(['data.cdb', 'audio/x.webm']);
    expect(await items[0]!.text()).toBe('{"a":1}');
    const copy = await items[1]!.copy('audio/webm');
    expect(copy.type).toBe('audio/webm');
    expect(copy.size).toBe(big.length);
    const got = new Uint8Array(await copy.arrayBuffer());
    expect(got.findIndex((b, i) => b !== big[i])).toBe(-1);
  });

  it('tells JSON from an archive', async () => {
    expect(await isZipBlob(new Blob(['{"cards":[]}']))).toBe(false);
    expect(await isZipBlob(new Blob([]))).toBe(false);
  });

  it('tells an entry whose bytes are not the ones written, and still gives them', async () => {
    const zip = await buildZipBlob([{ name: 'a', data: u8(1, 2, 3, 4) }, { name: 'b', data: 'text' }]);
    const bytes = new Uint8Array(await zip.arrayBuffer());
    bytes[31 + 2] = 9; // the third byte of 'a': 30 of header, 1 of name
    const [a, b] = await readZipBlob(new Blob([bytes]));
    expect(Array.from(new Uint8Array(await (await a!.copy()).arrayBuffer()))).toEqual([1, 2, 9, 4]);
    expect(a!.damaged).toBe(true);
    await a!.text();
    expect(a!.damaged).toBe(true);
    expect(await b!.text()).toBe('text');
    expect(b!.damaged).toBe(false);
  });

  it('refuses a truncated archive rather than giving a short entry', async () => {
    const blob = await buildZipBlob([{ name: 'a.bin', data: pattern(5000) }]);
    // The end kept (directory and end record), the middle of the data gone.
    const cut = new Blob([blob.slice(0, 2000), blob.slice(blob.size - 22 - 46 - 5)]);
    await expect((async () => { await (await readZipBlob(cut))[0]!.copy(); })()).rejects.toThrow();
  });
});
