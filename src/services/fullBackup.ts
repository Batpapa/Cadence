import type { AppState } from '../types';
import { toDateStr } from '../utils';
import { downloadCadenceFile } from './fileTransfer';
import { buildZipBlob, readZipBlob, isZipBlob, audioExtension, ZIP32_MAX_BYTES, type ZipBlobEntry, type ZipBlobItem } from './zip';
import { loadSessionAudio, saveSessionAudio } from '../session/db';
import { analyserModuleOf } from '../session/model';
import { getTranscriptionAudio, getPendingTake, putPendingTake, type PendingTake } from '../transcription/audioDb';
import { transcriptionModuleOf } from '../transcription/model';
import { externalAttachmentBlobs, externalAttachmentBytes, restoreExternalAttachments, type ExportGate } from './attachmentStore';
import { attachmentLists } from './attachmentOwners';
import { SCHEMA_VERSION } from './schemaVersion';
import { NewerVersionError } from './updateRequired';
import { BadFileError } from './badFile';

// ── Backups (.cdb, .cdbf) ────────────────────────────────────────────────────
// Two choices of one format. The .cdbf (full backup) carries the recordings,
// which live in a separate per-user database — the one thing that exists in a
// single copy, and the one thing "export all your data" did not export until a
// user lost every recording on their phone on 2026-09-09. The .cdb leaves them
// out: it is small and quick, what someone wants when moving a library rather
// than archiving a year of sessions.
//
// Both are a zip (zip.ts, STORE): `data.cdb` (the state, JSON), then
// `attachments/<external id>` and, in a .cdbf, `audio/<session id>.<ext>` and,
// since 2026-12-29, `transcription-audio/<transcription id>.<ext>` with the
// take not transcribed yet (PENDING_ENTRY). Until then the recordings
// transcribed were left out without a word. A version from before skips the
// folders it does not know: one more may be added, none renamed.
// Embedding bytes as base64 costs 33% and, worse, has to exist as ONE
// JavaScript string, which throws outright somewhere past half a gigabyte.
// Since 2026-11-15 the archive is a Blob of the stored Blobs, read in pieces
// for the CRC and never held whole; until then it was assembled in memory and
// capped at 1.5 GB, and a .cdb was JSON with its attachments in base64.
//
// LEGACY READ — a .cdb in JSON is still read (parseBackup), with no deadline:
// a backup is a file kept for the long term, and reading an old one is the
// whole point of it (decided 2026-11-26, over the removal planned on
// 2026-11-15 for 2027-01-15). The recovery screen (main.ts, ?mode=recovery)
// still writes one, too.

export const BACKUP_DATA_ENTRY = 'data.cdb';
const AUDIO_DIR = 'audio/';
// Attachments kept out of the blob travel the same way the recordings do: as
// entries beside the state, not as base64 inside it. Measured on the library
// that prompted the externalisation: those ten files are 21.18 MB of bytes and
// would be 28.24 MB of base64, so 7.06 MB saved — and, which matters more,
// `data.cdb` stays a 6.3 MB string instead of a 34.5 MB one. Attachments are
// the category most likely to grow.
const ATTACH_DIR = 'attachments/';
const TRANSCRIPTION_DIR = 'transcription-audio/';
/** The take not transcribed yet (transcription/audioDb.ts, PendingTake): what
 *  the module knows of it, its sound beside it under a name of its own. */
const PENDING_ENTRY = 'transcription-pending.json';
const PENDING_AUDIO = 'transcription-pending-audio';

/** The zip format's own ceiling (ZIP32), less room for its headers. Memory is
 *  no longer the limit: nothing is held whole. */
export const MAX_FULL_BACKUP_BYTES = ZIP32_MAX_BYTES - 64 * 1024 * 1024;

export class BackupTooLarge extends Error {
  constructor(public readonly bytes: number) { super('backup_too_large'); }
}

function sessionsOf(user: AppState): Record<string, { mimeType?: string; name?: string }> {
  const mod = analyserModuleOf(user);
  return (mod?.sessions ?? {}) as Record<string, { mimeType?: string; name?: string }>;
}

function transcriptionsOf(user: AppState): Record<string, { mimeType?: string; name?: string }> {
  return transcriptionModuleOf(user)?.transcriptions ?? {};
}

/** `cadence-backup-2026-12-29_14-32`: with the time, so that a second backup
 *  of the day is not saved over the first — a shorter file written over a
 *  longer one may keep the end of it, on some Androids. */
export function backupFileName(kind: 'backup' | 'snapshot', at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `cadence-${kind}-${toDateStr(at)}_${two(at.getHours())}-${two(at.getMinutes())}`;
}

/** What a full backup would weigh, so the button can say so before it is
 *  pressed and the refusal above can happen before anything is read. */
export async function fullBackupSize(user: AppState): Promise<{ audioBytes: number; attachmentBytes: number; count: number }> {
  let audioBytes = 0, count = 0;
  for (const id of Object.keys(sessionsOf(user))) {
    const blob = await loadSessionAudio(id);
    if (!blob) continue;
    audioBytes += blob.size;
    count++;
  }
  for (const id of Object.keys(transcriptionsOf(user))) {
    const blob = await getTranscriptionAudio(id);
    if (!blob) continue;
    audioBytes += blob.size;
    count++;
  }
  const take = await getPendingTake();
  if (take) { audioBytes += take.audio.size; count++; }
  // Read from the state rather than from the local database: the figure must
  // be what the archive will hold, and that includes attachments another
  // device uploaded which this one will fetch on the way out.
  return { audioBytes, attachmentBytes: externalAttachmentBytes(user), count };
}

/** The archive of `user`'s state, its attachments and, `withAudio`, its
 *  recordings. Null if the gate refused an export missing some attachments. */
export async function buildBackup(user: AppState, gate: ExportGate, withAudio: boolean): Promise<Blob | null> {
  // Every list, the decks' and folders' too (attachmentOwners.ts).
  const { blobs, missing } = await externalAttachmentBlobs(attachmentLists(user));
  if (missing.length > 0 && !(await gate(missing))) return null;

  // The state written into the archive KEEPS `external`: the bytes are in the
  // archive too, beside it, so there is nothing to put back inline. What it
  // must not keep is `driveFileId` — that names a file in the Drive of
  // whoever made the backup, which a restore may well not be. Dropping it
  // leaves the attachment in the upload backlog, so the restoring device
  // sends its own copy up and every other device of theirs can reach it.
  //
  // The cost, paid knowingly: restoring onto the SAME Drive re-uploads what
  // is already there and leaves the old copies as orphans. A restore is a
  // once-in-a-library event, and the alternative — a pointer that silently
  // resolves to nothing on every other device — is the failure this whole
  // chantier exists to avoid.
  //
  // Only for the ones actually archived. An attachment whose bytes could not
  // be fetched (and which the gate let through) keeps its `driveFileId`: it
  // is the one chance left of ever seeing that file again.
  const state = structuredClone(user);
  for (const list of attachmentLists(state)) {
    for (const att of list.attachments) {
      if (att.type === 'file' && att.external && blobs.has(att.external.id)) delete att.external.driveFileId;
    }
  }

  const { id: _id, ...data } = state;
  const json = JSON.stringify(data);

  const entries: ZipBlobEntry[] = [{ name: BACKUP_DATA_ENTRY, data: json }];
  let total = json.length;

  for (const [extId, blob] of blobs) {
    total += blob.size;
    if (total > MAX_FULL_BACKUP_BYTES) throw new BackupTooLarge(total);
    // Named by external id, and by nothing else: the id is what the state
    // points at, the attachment's own name is neither unique nor safe as a
    // path, and the mime type is read back from the state — the same
    // reasoning the audio entries below spell out.
    entries.push({ name: ATTACH_DIR + extId, data: blob });
  }

  if (withAudio) {
    for (const [id, meta] of Object.entries(sessionsOf(user))) {
      const blob = await loadSessionAudio(id);
      if (!blob) continue;   // recorded on another device, or freed here
      total += blob.size;
      if (total > MAX_FULL_BACKUP_BYTES) throw new BackupTooLarge(total);
      // Named by session id, not by the session's title: the id is what the
      // metadata points at, and two sessions may legitimately share a name.
      entries.push({ name: `${AUDIO_DIR}${id}.${audioExtension(blob.type || meta.mimeType)}`, data: blob });
    }
    for (const [id, meta] of Object.entries(transcriptionsOf(user))) {
      const blob = await getTranscriptionAudio(id);
      if (!blob) continue;
      total += blob.size;
      if (total > MAX_FULL_BACKUP_BYTES) throw new BackupTooLarge(total);
      entries.push({ name: `${TRANSCRIPTION_DIR}${id}.${audioExtension(blob.type || meta.mimeType)}`, data: blob });
    }
    const take = await getPendingTake();
    if (take) {
      const { audio, ...info } = take;
      total += audio.size;
      if (total > MAX_FULL_BACKUP_BYTES) throw new BackupTooLarge(total);
      entries.push({ name: PENDING_ENTRY, data: JSON.stringify(info) }, { name: PENDING_AUDIO, data: audio });
    }
  }

  return buildZipBlob(entries);
}

export async function exportFullBackup(user: AppState, gate: ExportGate): Promise<void> {
  const zip = await buildBackup(user, gate, true);
  if (zip) downloadCadenceFile(zip, `${backupFileName('backup', new Date())}.cdbf`);
}

export interface FullBackup {
  /** The same object a .cdb has always given, so the caller applies it
   *  through the one existing path rather than a second one. */
  raw: Record<string, unknown>;
  /** What the archive holds beside the state: attachments, then the
   *  recordings, the smallest and the hardest to replace first. Nothing of
   *  them is read yet. Restored only AFTER the state is applied, one at a
   *  time: the state has to name them before they are worth writing, and the
   *  sweep of the attachments would drop the ones it does not name. */
  files: BackupFile[];
}

/** One file of an archive, to be written back onto this device. */
export interface BackupFile {
  kind: 'attachment' | 'recording';
  /** What the user knows it by, to be told when it did not come back: the
   *  analysis's or the transcription's name, or the card's and the file's. */
  name: string;
  /** Writes it. 'damaged': written, but its bytes are not the ones that were
   *  saved — kept all the same, a recording with a few wrong bytes still
   *  plays. Rejects when it could not be read or written. */
  restore(): Promise<'ok' | 'damaged'>;
}

/** A .cdb or a .cdbf, whichever it is: an archive, or (LEGACY READ) a .cdb
 *  in JSON. */
export async function parseBackup(file: File): Promise<FullBackup> {
  const name = file.name.toLowerCase();
  if (!name.endsWith('.cdb') && !name.endsWith('.cdbf')) throw new BadFileError('kind', 'Expected a .cdb or .cdbf file', '.cdb, .cdbf');
  if (!(await isZipBlob(file))) {
    if (!name.endsWith('.cdb')) throw new BadFileError('unreadable', 'not_a_zip');
    const raw = parseJsonBackup(await file.text());
    refuseNewer(raw);
    return { raw, files: [] };
  }

  const entries = await readZipBlob(file);
  const dataEntry = entries.find(e => e.name === BACKUP_DATA_ENTRY);
  if (!dataEntry) throw new BadFileError('unreadable', 'backup_missing_data');

  let raw: unknown;
  try { raw = JSON.parse(await dataEntry.text()); }
  catch { throw new BadFileError('unreadable', 'Invalid file'); }
  if (!isRecord(raw)) throw new BadFileError('unreadable', 'Invalid file');
  refuseNewer(raw);
  // The same check as a JSON one's: with no card and no profile in it, an
  // import would only empty the library.
  if (!isValidBackup(raw)) throw new BadFileError('unreadable', 'File is not a valid Cadence backup');
  return { raw, files: await filesOf(entries, raw as unknown as AppState) };
}

/** The entries beside the state, each with its name and the way to write it.
 *
 *  A recording's type comes from the metadata, not from the extension: the
 *  extension is a lossy rendering of it, and <audio> is fussier than the file
 *  system about the difference. An attachment's is left out: the declared
 *  mimeType is the one the app agreed on (the container sniffing of
 *  2026-09-18), and attachmentBlob re-wraps whatever it finds with it. All are
 *  copies, never slices of the archive: they go into IndexedDB (zip.ts). */
async function filesOf(entries: ZipBlobItem[], state: AppState): Promise<BackupFile[]> {
  const sessions = sessionsOf(state);
  const transcriptions = transcriptionsOf(state);
  const attachmentNames = new Map<string, string>();
  for (const { owner, attachments } of attachmentLists(state)) {
    for (const att of attachments) {
      if (att?.type === 'file' && att.external) attachmentNames.set(att.external.id, `${owner.name} / ${att.name}`);
    }
  }
  const idIn = (dir: string, name: string) => name.slice(dir.length).replace(/\.[^.]+$/, '');
  const written = (e: ZipBlobItem) => e.damaged ? 'damaged' as const : 'ok' as const;

  const attachments: BackupFile[] = [], recordings: BackupFile[] = [];
  for (const e of entries) {
    if (e.name.startsWith(ATTACH_DIR)) {
      const id = e.name.slice(ATTACH_DIR.length);
      attachments.push({
        kind: 'attachment', name: attachmentNames.get(id) ?? id,
        restore: async () => {
          const { failed } = await restoreExternalAttachments(new Map([[id, await e.copy()]]));
          if (failed > 0) throw new Error('attachment_not_written');
          return written(e);
        },
      });
    } else if (e.name.startsWith(TRANSCRIPTION_DIR)) {
      const id = idIn(TRANSCRIPTION_DIR, e.name);
      recordings.push({
        kind: 'recording', name: transcriptions[id]?.name || id,
        restore: async () => {
          // On demand: the companion copies bring the store and Drive along.
          const { transcriptionAudio } = await import('../transcription/audioSync');
          await transcriptionAudio.save(id, await e.copy(transcriptions[id]?.mimeType || 'audio/webm'), NO_UPLOAD);
          return written(e);
        },
      });
    } else if (e.name.startsWith(AUDIO_DIR)) {
      const id = idIn(AUDIO_DIR, e.name);
      recordings.push({
        kind: 'recording', name: sessions[id]?.name || id,
        restore: async () => {
          await saveSessionAudio(id, await e.copy(sessions[id]?.mimeType || 'audio/webm'), NO_UPLOAD);
          return written(e);
        },
      });
    }
  }
  const take = await pendingTakeOf(entries);
  return [...attachments, ...recordings, ...(take ? [take] : [])];
}

/** Said out loud at each write. Copying to Drive defaults to on, and a restore
 *  would otherwise push every recording back up — spending someone's bandwidth
 *  and quota on files that, if they came from a full backup, they already
 *  have. */
const NO_UPLOAD = false;

/** The take not transcribed yet — undefined when the archive has none, or one
 *  this version cannot make out. */
async function pendingTakeOf(entries: ZipBlobItem[]): Promise<BackupFile | undefined> {
  const info = entries.find(e => e.name === PENDING_ENTRY);
  const sound = entries.find(e => e.name === PENDING_AUDIO);
  if (!info || !sound) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(await info.text()); } catch { return undefined; }
  if (!isRecord(raw)) return undefined;
  const take: Omit<PendingTake, 'audio'> = {
    label: typeof raw['label'] === 'string' ? raw['label'] : '',
    source: raw['source'] === 'device' ? 'device' : 'mic',
    duration: typeof raw['duration'] === 'number' ? raw['duration'] : 0,
    mimeType: typeof raw['mimeType'] === 'string' ? raw['mimeType'] : 'audio/webm',
    ...(typeof raw['folder'] === 'string' || raw['folder'] === null ? { folder: raw['folder'] } : {}),
  };
  return {
    kind: 'recording', name: take.label || PENDING_AUDIO,
    restore: async () => {
      // One at a time, and never over one waiting here: it exists nowhere
      // else. The same one still here is nothing to say.
      const here = await getPendingTake();
      if (here && here.audio.size === sound.size) return 'ok';
      if (here) throw new Error('pending_take_kept');
      await putPendingTake({ ...take, audio: await sound.copy(take.mimeType) });
      return sound.damaged ? 'damaged' : 'ok';
    },
  };
}

/** What `file` has to say before anyone is asked to replace their library
 *  with it. Throws NewerVersionError for a backup made by a newer Cadence
 *  (measured 2026-12-11: « Replace? », then « cannot be imported »);
 *  `damaged` when its data still reads but is not what was written, byte for
 *  byte. Anything else wrong with the file is left for the import itself. */
export async function checkBackup(file: File): Promise<{ damaged: boolean }> {
  let raw: unknown;
  let damaged = false;
  try {
    if (await isZipBlob(file)) {
      const data = (await readZipBlob(file)).find(e => e.name === BACKUP_DATA_ENTRY);
      raw = data ? JSON.parse(await data.text()) : null;
      damaged = data?.damaged ?? false;
    } else {
      raw = JSON.parse(await file.text());
    }
  } catch { return { damaged: false }; }
  if (isRecord(raw)) refuseNewer(raw);
  return { damaged };
}

/** A backup made by a newer Cadence: refused, with its reason, before anything
 *  else is read or the import's window closed (updateRequired.ts). */
function refuseNewer(raw: Record<string, unknown>): void {
  const found = raw['schemaVersion'];
  if (typeof found === 'number' && found > SCHEMA_VERSION) throw new NewerVersionError(found);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidBackup(data: unknown): data is Record<string, unknown> {
  if (!isRecord(data)) return false;
  // Cards and profiles directly (id may be absent — stripped on export). The
  // multi-user AppState of before 2026-06-01 is no longer converted (gone
  // 2026-11-26, its users known and long migrated): one from before profiles
  // is "not a backup" here, a later one is refused by its version
  // (migration.ts's OLDEST_SCHEMA).
  return isRecord(data['cards']) && isRecord(data['profiles']);
}

/** LEGACY READ — a .cdb as it was written until 2026-11-15. */
function parseJsonBackup(text: string): Record<string, unknown> {
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new BadFileError('unreadable', 'Invalid file'); }
  if (!isValidBackup(data)) throw new BadFileError('unreadable', 'File is not a valid Cadence backup');
  return data;
}

