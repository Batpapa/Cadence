import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  probeRemoteFile, fetchRemoteFile, remoteDisplayName, typeFromUrl,
  RemoteFileError, MAX_REMOTE_FILE_BYTES, type RemoteRefusal,
} from './remoteFile';
import { checkEmbed, checkLink, isFileEmbed } from './embedService';

// A Uint8Array body on purpose: a string one makes Node label the response
// text/plain by itself, which is exactly the header these tests vary.
function serve(bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}, status = 200) {
  const fetchMock = vi.fn(async () => new Response(bytes, { status, headers }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const MP3_HEAD = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]); // "ID3"
const PDF_HEAD = new TextEncoder().encode('%PDF-1.7\n');

async function refusal(p: Promise<unknown>): Promise<RemoteRefusal> {
  try { await p; } catch (e) {
    if (e instanceof RemoteFileError) return e.refusal;
    throw e;
  }
  throw new Error('expected a refusal');
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('probeRemoteFile', () => {
  it('takes a labelled audio file at its word', async () => {
    serve(MP3_HEAD, { 'content-type': 'audio/mpeg' });
    const head = await probeRemoteFile('https://box.tail.ts.net/sets/silver-spear.mp3');
    expect(head).toEqual({ name: 'silver-spear.mp3', mimeType: 'audio/mpeg' });
  });

  it('refuses a web page even when it passes CORS', async () => {
    serve(new TextEncoder().encode('<!doctype html>'), { 'content-type': 'text/html; charset=utf-8' });
    expect(await refusal(probeRemoteFile('https://thesession.org/discussions/1'))).toEqual({ why: 'unsupported' });
  });

  it('reads the extension when the server labels everything as binary', async () => {
    serve(MP3_HEAD, { 'content-type': 'application/octet-stream' });
    expect((await probeRemoteFile('https://x.org/a.mp3')).mimeType).toBe('audio/mpeg');
  });

  it('turns an ABC or markdown file served as plain text into what the viewers pick out', async () => {
    serve(new TextEncoder().encode('X:1'), { 'content-type': 'text/plain; charset=utf-8' });
    expect((await probeRemoteFile('https://x.org/reel.abc')).mimeType).toBe('text/vnd.abc');
    serve(new TextEncoder().encode('# hi'), { 'content-type': 'text/plain' });
    expect((await probeRemoteFile('https://x.org/notes.md')).mimeType).toBe('text/markdown');
  });

  it('recognises a file by its first bytes when neither label nor name says anything', async () => {
    serve(PDF_HEAD, { 'content-type': 'application/octet-stream' });
    expect((await probeRemoteFile('https://dl.example.org/s/abc123')).mimeType).toBe('application/pdf');
  });

  it('refuses an unlabelled file whose bytes are nothing a viewer opens', async () => {
    serve(new Uint8Array([1, 2, 3, 4, 5, 6]), {});
    expect(await refusal(probeRemoteFile('https://dl.example.org/s/abc123'))).toEqual({ why: 'unsupported' });
  });

  it('calls a fetch that nothing answers "nowhere"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await refusal(probeRemoteFile('https://x.org/a.mp3'))).toEqual({ why: 'nowhere' });
  });

  it('calls a CORS refusal from a server that DID answer "cors" — told apart by a no-cors request', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.mode === 'no-cors') return new Response(null, { status: 200 });
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    // Whether a file is there stays unknown — the message says "inaccessible",
    // not "refused", for that reason.
    expect(await refusal(probeRemoteFile('https://x.org/a.mp3'))).toEqual({ why: 'cors' });
    expect(fetchMock.mock.calls.map(c => c[1]?.mode ?? 'cors')).toEqual(['cors', 'no-cors']);
  });

  it('reads 404 as "nowhere" and 401/403 as "forbidden"', async () => {
    serve(new Uint8Array(0), { 'content-type': 'text/html' }, 404);
    expect(await refusal(probeRemoteFile('https://x.org/a.mp3'))).toEqual({ why: 'nowhere' });
    serve(new Uint8Array(0), { 'content-type': 'text/html' }, 403);
    expect(await refusal(probeRemoteFile('https://x.org/a.mp3'))).toEqual({ why: 'forbidden' });
    serve(new Uint8Array(0), { 'content-type': 'text/html' }, 401);
    expect(await refusal(probeRemoteFile('https://x.org/a.mp3'))).toEqual({ why: 'forbidden' });
  });

  it('refuses a file announced as too large, before reading it', async () => {
    serve(MP3_HEAD, { 'content-type': 'audio/mpeg', 'content-length': String(MAX_REMOTE_FILE_BYTES + 1) });
    expect(await refusal(probeRemoteFile('https://x.org/a.mp3')))
      .toEqual({ why: 'too-big', bytes: MAX_REMOTE_FILE_BYTES + 1 });
  });

  it('takes the name the server gives when it lets the page read it', async () => {
    serve(MP3_HEAD, {
      'content-type': 'audio/mpeg',
      'content-disposition': "attachment; filename*=UTF-8''Le%20Bal%20%C3%A0%20Jo.mp3",
    });
    expect((await probeRemoteFile('https://x.org/dl?id=7')).name).toBe('Le Bal à Jo.mp3');
  });
});

describe('fetchRemoteFile', () => {
  it('returns the bytes as a typed Blob, with progress along the way', async () => {
    serve(MP3_HEAD, {
      'content-type': 'audio/mpeg', 'content-length': String(MP3_HEAD.length),
      'last-modified': 'Mon, 13 Oct 2026 20:41:00 GMT',
    });
    const seen: Array<[number, number | null]> = [];
    const file = await fetchRemoteFile('https://x.org/sets/silver-spear.mp3', {
      onProgress: (r, t) => seen.push([r, t]),
    });
    expect(file.name).toBe('silver-spear.mp3');
    expect(file.blob.type).toBe('audio/mpeg');
    expect(new Uint8Array(await file.blob.arrayBuffer())).toEqual(MP3_HEAD);
    expect(file.lastModified).toBe(Date.UTC(2026, 9, 13, 20, 41));
    expect(seen.at(-1)).toEqual([MP3_HEAD.length, MP3_HEAD.length]);
  });

  it('types a file the server says nothing about by its first bytes', async () => {
    serve(MP3_HEAD, { 'content-type': 'application/octet-stream' });
    const file = await fetchRemoteFile('https://x.org/dl?id=7');
    expect(file.blob.type).toBe('audio/mpeg');
    expect(file.lastModified).toBeNull();
  });

  it('keeps every byte, in order, across many pieces and past a fold', async () => {
    // 10 MB in 1 MB pieces: the Blob is folded at 8 MB along the way.
    const piece = (i: number) => { const p = new Uint8Array(1024 * 1024); p.fill(i); if (i === 0) p.set(MP3_HEAD); return p; };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(c) { for (let i = 0; i < 10; i++) c.enqueue(piece(i)); c.close(); },
    }), { headers: { 'content-type': 'audio/mpeg' } })));
    const bytes = new Uint8Array(await (await fetchRemoteFile('https://x.org/long.mp3', { maxBytes: 20 * 1024 * 1024 })).blob.arrayBuffer());
    expect(bytes.length).toBe(10 * 1024 * 1024);
    for (let i = 1; i < 10; i++) expect(bytes[i * 1024 * 1024 + 5]).toBe(i);
    expect(bytes.subarray(0, MP3_HEAD.length)).toEqual(MP3_HEAD);
  });

  it('stops at the size the caller allows, said or not said by the server', async () => {
    serve(new Uint8Array(100), { 'content-type': 'audio/mpeg', 'content-length': '100' });
    expect(await refusal(fetchRemoteFile('https://x.org/a.mp3', { maxBytes: 50 }))).toEqual({ why: 'too-big', bytes: 100 });
    serve(new Uint8Array(100), { 'content-type': 'audio/mpeg' });
    expect(await refusal(fetchRemoteFile('https://x.org/a.mp3', { maxBytes: 50 }))).toMatchObject({ why: 'too-big' });
  });

  it('stops the download itself when cancelled halfway, not only the wait', async () => {
    // A server like fetch's: its body errors once the request's signal aborts.
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(MP3_HEAD);
        init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
      },
    }), { headers: { 'content-type': 'audio/mpeg' } })));
    const ctrl = new AbortController();
    const p = fetchRemoteFile('https://x.org/long.mp3', { signal: ctrl.signal, onProgress: () => ctrl.abort() });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('lets a cancel through as a cancel, not as a refusal', async () => {
    serve(MP3_HEAD, { 'content-type': 'audio/mpeg' });
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(fetchRemoteFile('https://x.org/a.mp3', { signal: ctrl.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('a Google Drive link', () => {
  const ID = '1--C1FaXnyAlw5JfOZPhHPe--QLJDrLcP';
  const LINK = `https://drive.google.com/file/d/${ID}/view?usp=sharing`;
  /** Drive's API: the name at ?fields=name, the bytes at ?alt=media. */
  function drive(name: string | null, bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
    const fetchMock = vi.fn(async (url: string) => {
      if (!url.startsWith(`https://www.googleapis.com/drive/v3/files/${ID}?`)) return new Response(null, { status: 599 });
      if (url.includes('fields=name')) return name === null ? new Response('{}', { status: 404 }) : Response.json({ name });
      return new Response(bytes, { status: 200, headers });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('reads the file through the API, named and typed by the name Drive gives', async () => {
    const fetchMock = drive('The Silver Spear.abc', new TextEncoder().encode('X:1'), { 'content-type': 'application/octet-stream' });
    expect(await probeRemoteFile(LINK)).toEqual({ name: 'The Silver Spear.abc', mimeType: 'text/vnd.abc' });
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('https://www.googleapis.com/'))).toBe(true);
    const file = await fetchRemoteFile(LINK);
    expect(file.name).toBe('The Silver Spear.abc');
    expect(await file.blob.text()).toBe('X:1');
  });

  it('says a file Drive will not show must be shared, without asking for its bytes', async () => {
    const fetchMock = drive(null, MP3_HEAD);
    expect(await refusal(probeRemoteFile(LINK))).toEqual({ why: 'drive-private' });
    expect(await refusal(fetchRemoteFile(LINK))).toEqual({ why: 'drive-private' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('alt=media'))).toBe(false);
  });

  it('still reads the bytes when Drive gives no name, by what they are', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('fields=name')
      ? new Response('{}', { status: 500 })
      : new Response(MP3_HEAD, { status: 200, headers: { 'content-type': 'audio/mpeg' } })));
    expect((await probeRemoteFile(LINK)).mimeType).toBe('audio/mpeg');
  });

  it('is offline when the device is, before asking Drive anything', async () => {
    const fetchMock = drive('a.mp3', MP3_HEAD);
    vi.stubGlobal('navigator', { onLine: false });
    expect(await refusal(probeRemoteFile(LINK))).toEqual({ why: 'offline' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('names and guesses', () => {
  it('adds the file extension to a label that has none', () => {
    expect(remoteDisplayName('Silver Spear', 'https://x.org/sets/s1.mp3')).toBe('Silver Spear.mp3');
    expect(remoteDisplayName('Silver Spear.mp3', 'https://x.org/sets/s1.mp3')).toBe('Silver Spear.mp3');
    expect(remoteDisplayName(undefined, 'https://x.org/sets/s%201.mp3')).toBe('s 1.mp3');
  });

  it('reads a type off the extension alone, for the row icon', () => {
    expect(typeFromUrl('https://x.org/a.MP3?x=1')).toBe('audio/mpeg');
    expect(typeFromUrl('https://x.org/a.pdf')).toBe('application/pdf');
    expect(typeFromUrl('https://thesession.org/tunes/2')).toBe('');
    expect(typeFromUrl('https://x.org/page.html')).toBe('');
  });
});

describe('checkEmbed and isFileEmbed', () => {
  it('probes a URL no platform claims, and stores the file URL as its own iframe src', async () => {
    serve(MP3_HEAD, { 'content-type': 'audio/mpeg' });
    const url = 'https://box.tail.ts.net/a.mp3';
    expect(await checkEmbed(url)).toEqual({ ok: true, title: 'a.mp3', embedUrl: url });
  });

  it('passes the refusal on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await checkEmbed('https://x.org/a.mp3')).toEqual({ ok: false, refusal: { why: 'nowhere' } });
  });

  it('refuses a scheme that is not http(s), on both sides, without fetching', async () => {
    const fetchMock = serve(MP3_HEAD, { 'content-type': 'audio/mpeg' });
    expect(await checkEmbed('javascript:alert(1)')).toEqual({ ok: false, refusal: { why: 'scheme' } });
    expect(await checkLink('ftp://x.org/a.mp3')).toEqual({ ok: false, refusal: { why: 'scheme' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks a platform through oEmbed, and reads its refusals the same way', async () => {
    serve(new Uint8Array(0), {}, 404);
    expect(await checkEmbed('https://youtu.be/nope')).toEqual({ ok: false, refusal: { why: 'nowhere' } });
    serve(new Uint8Array(0), {}, 401);
    expect(await checkEmbed('https://youtu.be/private')).toEqual({ ok: false, refusal: { why: 'forbidden' } });
    serve(new TextEncoder().encode(JSON.stringify({ title: 'A profile' })), { 'content-type': 'application/json' });
    expect(await checkEmbed('https://open.spotify.com/user/x')).toEqual({ ok: false, refusal: { why: 'unsupported' } });
    serve(new TextEncoder().encode(JSON.stringify({ title: 'Nightride', html: '<iframe src="https://www.youtube.com/embed/x">' })),
      { 'content-type': 'application/json' });
    expect(await checkEmbed('https://youtu.be/x')).toEqual({ ok: true, title: 'Nightride', embedUrl: 'https://www.youtube.com/embed/x' });
  });

  it('asks an external link only whether anything answers', async () => {
    serve(new Uint8Array(0), { 'content-type': 'text/html' });
    expect(await checkLink('https://thesession.org/discussions/1')).toEqual({ ok: true, title: '', embedUrl: '' });
  });

  it('lets through, with a doubt, a link nothing can be learnt about', async () => {
    // Both requests failing is a dead host — or a server sending
    // Cross-Origin-Resource-Policy: same-origin, which fails the no-cors one
    // too (Cloudflare's bot check, folktunefinder.com, 2026-10-13). A page
    // cannot tell which, so it does not refuse.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await checkLink('https://www.folktunefinder.com/tunes/63035')).toEqual({ ok: true, title: '', embedUrl: '', unverified: true });
  });

  it('reads a 404 when the server lets it be read, and lets a login page through', async () => {
    serve(new Uint8Array(0), { 'content-type': 'text/html' }, 404);
    expect(await checkLink('https://x.org/typo')).toEqual({ ok: false, refusal: { why: 'nowhere' } });
    serve(new Uint8Array(0), { 'content-type': 'text/html' }, 403);
    expect(await checkLink('https://x.org/members')).toEqual({ ok: true, title: '', embedUrl: '' });
  });

  it('without CORS, a tab only needs something to answer — its 404 cannot be seen', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.mode === 'no-cors') return new Response(null, { status: 200 });
      throw new TypeError('Failed to fetch');
    }));
    expect(await checkLink('https://www.google.com/sdgsegergqtsbsb')).toEqual({ ok: true, title: '', embedUrl: '' });
  });

  it('tells a file from a platform by the URL, whatever embedUrl holds', () => {
    expect(isFileEmbed({ id: 'e', url: 'https://x.org/a.mp3', embedUrl: 'https://x.org/a.mp3', mode: 'embed' })).toBe(true);
    expect(isFileEmbed({ id: 'e', url: 'https://youtu.be/x', embedUrl: 'https://www.youtube.com/embed/x' })).toBe(false);
    expect(isFileEmbed({ id: 'e', url: 'https://x.org/a.mp3', mode: 'link' })).toBe(false);
  });
});
