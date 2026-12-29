import { describe, it, expect, afterEach, vi } from 'vitest';
import { driveFileIdOf, driveContentUrl, readableUrl, driveFileName } from './driveLink';

const ID = '1--C1FaXnyAlw5JfOZPhHPe--QLJDrLcP';

afterEach(() => { vi.unstubAllGlobals(); });

describe('driveFileIdOf', () => {
  it('reads the id of every form a Drive file link takes', () => {
    expect(driveFileIdOf(`https://drive.google.com/file/d/${ID}/view?usp=sharing`)).toBe(ID);
    expect(driveFileIdOf(`https://drive.google.com/file/d/${ID}/view`)).toBe(ID);
    expect(driveFileIdOf(`https://drive.google.com/file/d/${ID}`)).toBe(ID);
    expect(driveFileIdOf(`https://drive.google.com/open?id=${ID}`)).toBe(ID);
    expect(driveFileIdOf(`https://drive.google.com/uc?export=download&id=${ID}`)).toBe(ID);
    expect(driveFileIdOf(`https://drive.usercontent.google.com/download?id=${ID}&export=download`)).toBe(ID);
    expect(driveFileIdOf(`  https://drive.google.com/file/d/${ID}/view  `)).toBe(ID);
    expect(driveFileIdOf(`https://drive.google.com/file/u/1/d/${ID}/view`)).toBe(ID);
    expect(driveFileIdOf(`https://drive.google.com/u/1/uc?id=${ID}&export=download`)).toBe(ID);
  });

  it('gives none for a folder, a Google Docs document, another site or no URL at all', () => {
    expect(driveFileIdOf(`https://drive.google.com/drive/folders/${ID}`)).toBeNull();
    expect(driveFileIdOf(`https://docs.google.com/document/d/${ID}/edit`)).toBeNull();
    expect(driveFileIdOf(`https://example.org/file/d/${ID}/view`)).toBeNull();
    expect(driveFileIdOf(`https://drive.google.com/uc?export=download`)).toBeNull();
    expect(driveFileIdOf('not a url')).toBeNull();
  });

  it('gives none for an id that cannot be one', () => {
    expect(driveFileIdOf('https://drive.google.com/file/d/short/view')).toBeNull();
    expect(driveFileIdOf('https://drive.google.com/open?id=a%20b%20c%20d%20e%20f')).toBeNull();
  });
});

describe('readableUrl', () => {
  it('sends a Drive link through the API, with the key, and leaves any other as it is', () => {
    const read = readableUrl(`https://drive.google.com/file/d/${ID}/view?usp=sharing`);
    expect(read).toBe(driveContentUrl(ID));
    expect(read).toMatch(new RegExp(`^https://www\\.googleapis\\.com/drive/v3/files/${ID}\\?alt=media&`));
    expect(read).toMatch(/[?&]key=[^&]+/);
    const other = 'https://la-bede.github.io/cadence-databases/index.json';
    expect(readableUrl(other)).toBe(other);
  });
});

describe('driveFileName', () => {
  it('takes the name Drive gives', async () => {
    const fetchMock = vi.fn(async (_url: string) => Response.json({ name: 'Transcriptions.zip' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await driveFileName(ID)).toBe('Transcriptions.zip');
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/fields=name/);
  });

  it('calls a file Drive will not show "private" — not shared, or gone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    expect(await driveFileName(ID)).toBe('private');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
    expect(await driveFileName(ID)).toBe('private');
  });

  it('gives none when Drive could not be asked, or said no name', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await driveFileName(ID)).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    expect(await driveFileName(ID)).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    expect(await driveFileName(ID)).toBeNull();
  });
});
