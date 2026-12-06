import { HttpError } from './networkRequest';
import { isValidUserId, ONE_IDENTITY_PER_ACCOUNT, type DriveLocation, type AccountContents } from './identityPolicy';

// ── The Drive's layout, one identity per folder ──────────────────────────────
//
//   cadence/                     properties { cadenceRole: 'root' }
//     {user id}/                 properties { cadenceRole: 'identity', cadenceUserId }
//       cadence-data.json        the synced user blob (driveService.ts)
//       cadence-data-ext/        its companion files (recordings, attachments…)
//
// Until 2026-12 both lived at the Drive's root, and one person had an id per
// device. identityPolicy.ts says why and what is decided; this module only
// reads and moves things on the Drive, through the `DriveIo` driveService
// hands it (its authorised, bounded request).
//
// MOVED, never copied: a file keeps its id when its parent changes, and every
// device already bound to it — old code included, which reads and writes the
// data file by id after its first connection and has no idea of folders —
// carries on as if nothing happened. The names and the content are unchanged
// for the same reason: the old code finds the file by NAME at a first
// connection, anywhere in the Drive.
//
// The identity is read from `properties` (visible to every client of the app:
// `appProperties` would be private to one OAuth client, and the web and the
// Android app are two), never from a folder name, which a person can edit.

export const DATA_FILE_NAME   = 'cadence-data.json';
export const EXT_FOLDER_NAME  = 'cadence-data-ext';
export const ROOT_FOLDER_NAME = 'cadence';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3/files';

/** driveService's authorised request. A 403 that is a rate limit must come
 *  back as a 429 (driveService's asRateLimit): here a 403 means a refusal. */
export interface DriveIo {
  request(url: string, init?: RequestInit): Promise<Response>;
}

interface DriveItem {
  id: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  properties?: Record<string, string>;
  trashed?: boolean;
  createdTime?: string;
}

const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const isFolder = (i: DriveItem) => i.mimeType === FOLDER_MIME;
const identityOf = (i: DriveItem): string | null => {
  const p = i.properties;
  return p?.cadenceRole === 'identity' && isValidUserId(p.cadenceUserId) ? p.cadenceUserId : null;
};

/** A failed read says `drive_unreadable`, a failed creation
 *  `drive_create_failed`: the words a failed connection is told by
 *  (components/driveFailure.ts), whichever step it was. */
async function json<T>(resp: Response, what: string): Promise<T> {
  if (!resp.ok) {
    const kind = what === 'create' ? 'drive_create_failed' : what === 'search' || what === 'get' ? 'drive_unreadable' : 'drive_layout';
    throw new HttpError(resp.status, `${kind}: layout ${what} ${resp.status}`);
  }
  return await resp.json() as T;
}

/** Every item a query matches, page after page. Only items Cadence created
 *  are ever visible (`drive.file`). */
async function search(io: DriveIo, query: string): Promise<DriveItem[]> {
  const all: DriveItem[] = [];
  let page: string | undefined;
  do {
    // Oldest first: where several match and the first is taken (two `cadence`
    // folders made at once), every device takes the same one.
    const url = `${API}?q=${encodeURIComponent(query)}&fields=nextPageToken,files(id,name,mimeType,parents,properties,createdTime)`
      + `&orderBy=createdTime&pageSize=1000&spaces=drive${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`;
    const body = await json<{ files?: unknown; nextPageToken?: string }>(await io.request(url), 'search');
    // An answer that is no list is not "nothing found" (driveService's findOrCreateFile).
    const files = body.files ?? [];
    if (!Array.isArray(files)) throw new Error('drive_layout: search without a list');
    all.push(...files as DriveItem[]);
    page = body.nextPageToken;
  } while (page);
  return all;
}

/** One item's metadata, or null when this app may not see it (a folder of the
 *  person's own, the Drive's root itself) or it is gone. Any other failure
 *  throws: unknown is not "not ours" — read as "not an identity", a failing
 *  answer would let another identity's companion folder be taken. */
async function getItem(io: DriveIo, id: string): Promise<DriveItem | null> {
  const resp = await io.request(`${API}/${encodeURIComponent(id)}?fields=id,name,mimeType,parents,properties,trashed`);
  if (resp.status === 404) return null;
  if (resp.status === 403 && /appNotAuthorizedToFile|insufficientFilePermissions/.test(await resp.clone().text().catch(() => ''))) return null;
  const item = await json<DriveItem>(resp, 'get');
  return item.trashed ? null : item;
}

async function create(io: DriveIo, meta: Record<string, unknown>): Promise<string> {
  const resp = await io.request(`${API}?fields=id`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta),
  });
  const { id } = await json<{ id?: string }>(resp, 'create');
  if (!id) throw new Error('drive_create_failed: no id');
  return id;
}

/** Moves `id` from `from` into `to`. Its id, and everything inside a folder,
 *  stay as they are. */
async function move(io: DriveIo, id: string, from: readonly string[], to: string): Promise<void> {
  const remove = from.filter(p => p !== to);
  const url = `${API}/${encodeURIComponent(id)}?addParents=${encodeURIComponent(to)}`
    + (remove.length ? `&removeParents=${encodeURIComponent(remove.join(','))}` : '') + '&fields=id';
  await json(await io.request(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' }), 'move');
}

async function trash(io: DriveIo, id: string): Promise<void> {
  const resp = await io.request(`${API}/${encodeURIComponent(id)}?fields=id`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }),
  });
  if (!resp.ok && resp.status !== 404) throw new HttpError(resp.status, `drive_layout: trash ${resp.status}`);
}

// ── Reading where the data file is ───────────────────────────────────────────

/** Where the data file `fileId`, whose parents are `parents`, lives. */
export async function classifyLocation(io: DriveIo, fileId: string, parents: readonly string[]): Promise<DriveLocation> {
  const parent = parents[0];
  if (!parent) return { kind: 'elsewhere' };
  const folder = await getItem(io, parent);
  const id = folder && isFolder(folder) ? identityOf(folder) : null;
  if (folder && id) return { kind: 'identity', id, folderId: folder.id };
  // Not an identity folder of ours: the Drive's root (which this app cannot
  // read as an item) or a folder of the person's. Only a search can tell.
  const atRoot = await search(io, `'root' in parents and name='${DATA_FILE_NAME}' and trashed=false`);
  return atRoot.some(f => f.id === fileId) ? { kind: 'root' } : { kind: 'elsewhere' };
}

/** Everything a first connection decides on, and the migration checks. */
export async function readAccount(io: DriveIo): Promise<AccountContents & { allDataFiles: string[] }> {
  const folders = (await search(io, `mimeType='${FOLDER_MIME}' and properties has { key='cadenceRole' and value='identity' } and trashed=false`))
    .filter(f => identityOf(f) !== null);
  const dataFiles = await search(io, `name='${DATA_FILE_NAME}' and trashed=false`);
  // One entry per data file: two in one folder (a creation retried after its
  // answer was lost) are two candidates to choose between, never "the first".
  const identities = folders.flatMap(f => {
    const id = identityOf(f)!;
    const files = dataFiles.filter(d => d.parents?.includes(f.id));
    return files.length ? files.map(d => ({ id, fileId: d.id as string | null })) : [{ id, fileId: null }];
  });
  const rootFiles = (await search(io, `'root' in parents and name='${DATA_FILE_NAME}' and trashed=false`)).map(f => f.id);
  return { identities, rootFiles, allDataFiles: dataFiles.map(f => f.id) };
}

// ── Making the layout ────────────────────────────────────────────────────────

/** Cadence's own `cadence` folder at the root, made if there is none. `made`
 *  collects what this call created, so that a lost race can take it back. */
async function rootFolder(io: DriveIo, made: string[]): Promise<string> {
  const found = await search(io, `'root' in parents and mimeType='${FOLDER_MIME}' and properties has { key='cadenceRole' and value='root' } and trashed=false`);
  if (found.length) return found[0]!.id;
  const id = await create(io, { name: ROOT_FOLDER_NAME, mimeType: FOLDER_MIME, properties: { cadenceRole: 'root' } });
  made.push(id);
  return id;
}

async function identityFolder(io: DriveIo, root: string, userId: string, made: string[]): Promise<string> {
  // Anywhere, not only under `root`: with two `cadence` folders (made at
  // once by two devices), this identity's may be in the other one.
  const found = (await search(io, `mimeType='${FOLDER_MIME}' and properties has { key='cadenceUserId' and value='${q(userId)}' } and trashed=false`))
    .filter(f => identityOf(f) === userId);
  if (found.length) return found[0]!.id;
  const id = await create(io, {
    name: userId, mimeType: FOLDER_MIME, parents: [root],
    properties: { cadenceRole: 'identity', cadenceUserId: userId },
  });
  made.push(id);
  return id;
}

/** The folders a lost race left behind, if they hold nothing: only the ones
 *  THIS call created (`drive.file` hides what a person may have put in any
 *  other, so "looks empty" proves nothing there). Best-effort. */
async function takeBack(io: DriveIo, made: readonly string[]): Promise<void> {
  for (const id of [...made].reverse()) {
    try {
      const inside = await search(io, `'${q(id)}' in parents and trashed=false`);
      if (!inside.length) await trash(io, id);
    } catch { /* a leftover empty folder is harmless */ }
  }
}

/** A first connection on an account with nothing on it: this user's
 *  identity, and an empty data file in it.
 *  `made`: the data file was created by this call — empty by construction.
 *  False when one was found there (a creation retried after its answer was
 *  lost, or this user's own identity that a search did not show): that one
 *  must be READ before anything is pushed over it. */
export async function createIdentity(io: DriveIo, userId: string): Promise<{ fileId: string; folderId: string; made: boolean } | 'lost'> {
  const made: string[] = [];
  const folderId = await identityFolder(io, await rootFolder(io, made), userId, made);
  // A creation retried after its answer was lost finds the file it made.
  const existing = await search(io, `'${q(folderId)}' in parents and name='${DATA_FILE_NAME}' and trashed=false`);
  const fileId = existing[0]?.id ?? await create(io, { name: DATA_FILE_NAME, mimeType: 'application/json', parents: [folderId] });
  if (!existing.length) made.push(fileId);
  // Two devices restoring onto an empty account at the same moment would
  // each make an identity: the younger gives way — both see the same dates,
  // so exactly one does — and its first connection is decided again on what
  // the account now holds.
  if (ONE_IDENTITY_PER_ACCOUNT) {
    const account = await readAccount(io);
    const dataFiles = await search(io, `name='${DATA_FILE_NAME}' and trashed=false`);
    const born = (id: string | null) => dataFiles.find(f => f.id === id)?.createdTime ?? '';
    const mine = born(fileId);
    const older = account.identities.filter(i => i.fileId !== null && i.fileId !== fileId
      && (born(i.fileId) < mine || (born(i.fileId) === mine && i.fileId! < fileId)));
    if (older.length) { await takeBack(io, made); return 'lost'; }
  }
  return { fileId, folderId, made: !existing.length };
}

const sameParents = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(x => b.includes(x));

export type MigrateOutcome =
  | { outcome: 'done'; folderId: string }
  /** Another identity or another data file on the account: for the person
   *  to settle (identityPolicy.mayMigrate). Nothing was touched. */
  | { outcome: 'blocked' }
  /** Another device moved it first: read the location again. */
  | { outcome: 'lost' };

/** Takes the data file `fileId`, now in `parents`, into `cadence/{userId}/`.
 *  Every step can be run again after an interruption: what exists is found
 *  rather than made twice. `mayMigrate` is the policy's verdict on what the
 *  account holds. */
export async function migrateFile(
  io: DriveIo, fileId: string, parents: readonly string[], userId: string,
  mayMigrate: (account: { identities: number; otherDataFiles: number }) => boolean,
): Promise<MigrateOutcome> {
  const account = await readAccount(io);
  // Already in an identity: another device moved it after this one read where
  // it was. Its location is the answer, not a second move.
  if (account.identities.some(i => i.fileId === fileId)) return { outcome: 'lost' };
  const identities = account.identities.filter(i => i.fileId !== null).length;
  const otherDataFiles = account.allDataFiles.filter(id => id !== fileId).length;
  if (!mayMigrate({ identities, otherDataFiles })) return { outcome: 'blocked' };

  const made: string[] = [];
  const folderId = await identityFolder(io, await rootFolder(io, made), userId, made);
  // Read again just before moving: another device may have moved it since
  // the location was read (its search did not show it yet). Moving from
  // parents it no longer has is a case Drive does not document.
  const now = await getItem(io, fileId);
  if (!now) throw new Error('drive_layout: data file gone');
  if (!sameParents(now.parents ?? [], parents)) { await takeBack(io, made); return { outcome: 'lost' }; }
  try {
    await move(io, fileId, parents, folderId);
  } catch (e) {
    // Refused (a second device's move, once the first has taken it away from
    // the parents both read): the location says who won. Anything else — a
    // rate limit, an expired token, a server error — is a failure to report.
    if (!(e instanceof HttpError) || (e.status !== 403 && e.status !== 404)) throw e;
  }
  const after = await getItem(io, fileId);
  if (after?.parents?.[0] === folderId) return { outcome: 'done', folderId };
  await takeBack(io, made);
  // Still where it was: nobody won, the move simply did not happen.
  if (after && sameParents(after.parents ?? [], parents)) throw new Error('drive_layout: move refused');
  return { outcome: 'lost' };
}

/** The companion folder beside the data file, in the identity folder
 *  `folderId`: the one already there, else the one this device had in use
 *  (`knownId`), else one an old device made at the root. Others found at the
 *  root (two devices once each made one, an old device made another later)
 *  are emptied into it — their files keep their ids, and every reference to
 *  them is by id, so only listings (the orphan sweep) notice. An emptied
 *  folder is left in place: whether it is really empty cannot be seen. Null
 *  when there is none anywhere yet. */
export async function convergeCompanionFolder(io: DriveIo, folderId: string, knownId: string | null): Promise<string | null> {
  const named = `name='${EXT_FOLDER_NAME}' and mimeType='${FOLDER_MIME}' and trashed=false`;
  const inside = await search(io, `'${q(folderId)}' in parents and ${named}`);
  // Those at the root belong to nobody in particular — to this identity only
  // while an account holds one. Once several can share it, they could be
  // anyone's, and stay where they are.
  // Nor while another data file is around (duplicates of an old bug): a
  // companion folder at the root may be that one's, and swept in here its
  // files would read as this identity's orphans.
  const otherData = (await search(io, `name='${DATA_FILE_NAME}' and trashed=false`)).filter(f => !f.parents?.includes(folderId));
  const strays = ONE_IDENTITY_PER_ACCOUNT && !otherData.length ? await search(io, `'root' in parents and ${named}`) : [];
  const known = knownId && knownId !== folderId && !inside.some(f => f.id === knownId) && !strays.some(f => f.id === knownId)
    ? await getItem(io, knownId) : null;
  // The device's own, if it is neither here nor at the root: only a companion
  // folder, and only when it is not inside another identity's folder.
  if (known && isFolder(known) && known.name === EXT_FOLDER_NAME && known.parents?.length) {
    const parent = await getItem(io, known.parents[0]!);
    if (!parent || !identityOf(parent)) strays.unshift(known);
  }

  let main = inside[0]?.id ?? null;
  const loose = [...inside.slice(1), ...strays];
  if (!main) {
    const first = loose.shift();
    if (!first) return null;
    await move(io, first.id, first.parents ?? [], folderId);
    main = first.id;
  }
  for (const other of loose) await mergeInto(io, other.id, main);
  return main;
}

/** Everything in `src` into `dst`, folders merged by name. */
async function mergeInto(io: DriveIo, src: string, dst: string): Promise<void> {
  const children = await search(io, `'${q(src)}' in parents and trashed=false`);
  if (!children.length) return;
  const existing = await search(io, `'${q(dst)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`);
  for (const child of children) {
    const twin = isFolder(child) ? existing.find(e => e.name === child.name) : undefined;
    if (twin) await mergeInto(io, child.id, twin.id);
    else await move(io, child.id, [src], dst);
  }
}

/** The companion folder inside the identity folder `folderId`, made if
 *  asked. For driveService's resolution, once the layout is known. */
export async function companionFolderIn(io: DriveIo, folderId: string, createIt: boolean): Promise<string | null> {
  const found = await search(io, `'${q(folderId)}' in parents and name='${EXT_FOLDER_NAME}' and mimeType='${FOLDER_MIME}' and trashed=false`);
  if (found.length) return found[0]!.id;
  if (!createIt) return null;
  return create(io, { name: EXT_FOLDER_NAME, mimeType: FOLDER_MIME, parents: [folderId] });
}

/** A data file's name, read from its content — what a person recognises
 *  their data by when choosing. Null when it cannot be read. */
export async function readUserName(io: DriveIo, fileId: string): Promise<string | null> {
  try {
    const resp = await io.request(`${API}/${encodeURIComponent(fileId)}?alt=media`);
    if (!resp.ok) return null;
    const data = JSON.parse(await resp.text()) as { name?: unknown };
    return typeof data.name === 'string' && data.name.trim() ? data.name : null;
  } catch {
    return null;
  }
}
