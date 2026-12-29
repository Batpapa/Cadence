import { GOOGLE_API_KEY } from '../config';

// ── A public Google Drive file behind a link ─────────────────────────────────
// A file shared on Drive "to anyone with the link" cannot be read by a page at
// the address Drive gives: drive.google.com/file/d/<id>/view is a web page, and
// its download address (uc?export=download) answers with a redirect, then a
// page or the bytes — never with the header that lets another site read them
// (Access-Control-Allow-Origin). Measured 2026-12-07 on a public file. Drive's
// API reads the same file, and does send that header — for a public file it
// asks only for an API key, Cadence's (config.ts), no sign-in.
//
// So a Drive link is read through the API, wherever Cadence reads a file
// behind a link: a recognition index (indexStore.ts), a card's linked file
// (remoteFile.ts). Asked for so that an index — Bédou's — can live on its
// author's Drive, made public there (the user, 2026-12-07).
//
// Through the page's own fetch, also in the Android app, which reads other
// links through native HTTP: the key admits pages of Cadence's origins only,
// and a native request has no origin to show.

const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';

/** A Drive file id: what Drive puts in its links. */
const ID = /^[A-Za-z0-9_-]{10,}$/;

/** The Drive file a link names — a share link (…/file/d/<id>/view), an "open"
 *  or download link (…?id=<id>) — or null for any other URL, a folder's or a
 *  Google Docs document's included (neither is a file to read). */
export function driveFileIdOf(url: string): string | null {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (host !== 'drive.google.com' && host !== 'docs.google.com' && host !== 'drive.usercontent.google.com') return null;
  // `/u/<n>`: which of the browser's Google accounts, in an address copied from
  // its bar when it has several.
  const inPath = /^\/file(?:\/u\/\d+)?\/d\/([^/]+)/.exec(u.pathname)?.[1];
  const id = inPath ?? (/^(?:\/u\/\d+)?\/(open|uc|download)\/?$/.test(u.pathname) ? u.searchParams.get('id') : null);
  return id && ID.test(id) ? id : null;
}

/** The address a page reads a public Drive file's bytes at. */
export const driveContentUrl = (id: string): string =>
  `${DRIVE_API}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true&key=${GOOGLE_API_KEY}`;

/** The address of what Drive says of the file: its name. */
const driveMetaUrl = (id: string): string =>
  `${DRIVE_API}/${encodeURIComponent(id)}?fields=name&supportsAllDrives=true&key=${GOOGLE_API_KEY}`;

/** `url` as a page can read it: through Drive's API for a Drive link, as it is
 *  for any other. */
export function readableUrl(url: string): string {
  const id = driveFileIdOf(url);
  return id ? driveContentUrl(id) : url;
}

/** What Drive says of a public file: its name, or, when it answers that there
 *  is no such file for Cadence — not shared publicly, or gone, which it does
 *  not tell apart — 'private'. Null when it could not be asked. */
export async function driveFileName(id: string, signal?: AbortSignal): Promise<string | 'private' | null> {
  try {
    const res = await fetch(driveMetaUrl(id), { signal });
    if (res.status === 404 || res.status === 403) return 'private';
    if (!res.ok) return null;
    const meta = await res.json() as { name?: unknown };
    return typeof meta.name === 'string' && meta.name ? meta.name : null;
  } catch {
    return null;
  }
}
