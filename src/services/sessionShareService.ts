import type { Analysis, CarriedIndexSetting } from '../session/model';
import { generateId, toDateStr } from '../utils';
import { base64ToBlob, downloadCadenceFile } from './fileTransfer';
import { uploadShare, downloadShareBlob, type ShareUploadResult, type UploadShareOptions } from './shareService';
import { analyserAudio, saveSessionMeta, saveSessionAudio, saveImportedAnalyses, undoImportedAnalyses } from '../session/db';
import { keepRecordings } from '../session/keepRecordings';
import { buildZipBlob, readZipBlob, isZipBlob, zipSize, audioExtension, type ZipBlobEntry, type ZipBlobItem } from './zip';
import { isCardId } from '../session/recognition/cardIndex';
import { indexOfId } from '../session/recognition/indexedId';
import { BUILT_IN_INDEXES, externalIndexOf } from '../session/recognition/externalIndex';
import { convertAnalysis } from '../session/analysisIds';
import { sanitizeAnalysis } from '../session/sanitizeAnalysis';
import { getSettingAbcMeta } from '../session/recognition/indexStore';
import { createFolder, placeSession, type PackageFolder } from '../session/sessionTree';
import { SCHEMA_VERSION as STATE_SCHEMA_VERSION } from './schemaVersion';
import { NewerVersionError } from './updateRequired';
import { BadFileError } from './badFile';

// ── Session sharing ────────────────────────────────────────────────────────────
// Two ways in, two ways out — same choice the card package (.cdc) flow already
// offers: a downloaded file (no size limit beyond the user's own disk) or a
// short-lived share key (shareService.ts: 6-char key, 10 min TTL, as large as
// the share server has room for). Both carry the same bytes.
//
// Since 2026-11-15 a .cds is a zip (zip.ts, STORE) — the same container as
// every other Cadence file. Until then it was one JSON text with the audio in
// base64: a third larger, and built in memory as four or five copies of a
// string that size — a 3 h 30 recording (99.8 MB) came to 133 MB, over the
// share server's cap, and past roughly 380 MB of audio a JavaScript string
// cannot hold it at all. The zip points at the stored recording instead of
// copying it.
//
// Since 2026-12-16 one format for one analysis or many (the user: "format
// unifié"), with the folders they were picked in: `analyses.json` and each
// recording as `audio/<n>.<ext>`. Written for a single analysis too. A folder
// picked stands for everything under it (sessionTree.ts's selectionContent).
//
// LEGACY READ — both earlier formats are still read, for the files people
// keep, with no deadline: a shared analysis is a file kept for the long term
// (decided 2026-11-26, over the removal planned on 2026-11-15 for 2027-05-15).
//   · the JSON text (until 2026-11-15);
//   · the zip of one analysis, `analysis.json` and `audio.<ext>` (schema 2,
//     until 2026-12-16).

const SCHEMA_VERSION = 3;
const SET_ENTRY = 'analyses.json';
const AUDIO_DIR = 'audio/';
/** Schema 2's entries. */
const DATA_ENTRY = 'analysis.json';
const AUDIO_PREFIX = 'audio.';

/** One analysis in a package: where it goes, and its recording's entry. */
interface PackageAnalysis {
  session: Omit<Analysis, 'id'>;
  /** One of the package's folders (PackageFolder.id), or null: at the top of
   *  wherever the package is imported. */
  folderId: string | null;
  /** Its recording's entry in the archive, when it carries one. */
  audio: string | null;
  audioMimeType: string | null;
}

interface SetData {
  schemaVersion: number;
  /** The state version of the Cadence that wrote it (schemaVersion.ts): an
   *  analysis is stored in that format. */
  stateSchemaVersion: number;
  folders: PackageFolder[];
  analyses: PackageAnalysis[];
}

/** Schema 2: one analysis. */
interface PackageData {
  schemaVersion: number;
  /** Since 2026-12-11; a package from before has none, and is read as it
   *  always was. */
  stateSchemaVersion?: number;
  session: Omit<Analysis, 'id'>;
  audioMimeType: string | null;
}

/** The JSON format, written until 2026-11-16 and still read. */
interface LegacyPackage {
  schemaVersion: number;
  session: Omit<Analysis, 'id'>;
  audioBase64: string | null;
  audioMimeType: string | null;
}

/** What goes into a package: the analyses, each with its folder and its
 *  recording (null: none sent), and the folders. */
export interface PackageContent {
  folders: PackageFolder[];
  analyses: Array<{ session: Analysis; folderId: string | null; audio: Blob | null }>;
}

/** A recording of a package, read only when asked for. */
interface PackageAudio {
  read: () => Promise<Blob>;
  /** Once read: whether its bytes are not the ones that were written. */
  damaged: () => boolean;
}

/** What a package holds. */
interface OpenedPackage {
  folders: PackageFolder[];
  /** `audio`: null when none was sent, 'missing' when one was announced and
   *  is not in the file, or is empty. */
  analyses: Array<{ session: Omit<Analysis, 'id'>; folderId: string | null; audio: PackageAudio | 'missing' | null }>;
  /** The description itself is not what was written, and still reads. */
  damaged: boolean;
}

/** What came in, and what the file lacked of it. */
export interface ImportedPackage {
  sessions: Analysis[];
  /** The analyses whose recording was announced and is not there. */
  soundless: string[];
  /** Those whose recording came in with altered bytes. */
  damagedSounds: string[];
  damaged: boolean;
}

/** An entry as a recording. An empty one is no recording: kept, it would pass
 *  for one everywhere. Said, never refused — nothing stops an empty recording
 *  from being written into a package (setEntries), and its analysis is good. */
function packageAudio(item: ZipBlobItem | undefined, mimeType: string): PackageAudio | 'missing' {
  if (!item || item.size === 0) return 'missing';
  // A copy, not a slice of the package: it goes into IndexedDB (zip.ts).
  return { read: () => item.copy(mimeType), damaged: () => item.damaged };
}

function hasSession(data: unknown): data is { session: Omit<Analysis, 'id'> } {
  return typeof data === 'object' && data !== null && 'session' in data;
}

function isSetData(data: unknown): data is SetData {
  return typeof data === 'object' && data !== null
    && Array.isArray((data as SetData).analyses) && Array.isArray((data as SetData).folders)
    && (data as SetData).folders.every(f => typeof f?.id === 'string' && typeof f.name === 'string');
}

/** The archive's entries: the description, then the recordings. `audioMime`
 *  is each one's type, null where none goes; `audio` gives its bytes (or, to
 *  weigh the package, its size). */
function setEntries<A>(
  analyses: Array<{ session: Analysis; folderId: string | null }>,
  folders: PackageFolder[],
  audio: Array<{ mime: string; data: A } | null>,
): { data: string; files: Array<{ name: string; data: A }> } {
  const files: Array<{ name: string; data: A }> = [];
  const described: PackageAnalysis[] = analyses.map(({ session, folderId }, i) => {
    const { id: _id, ...rest } = session;
    const a = audio[i];
    const name = a ? `${AUDIO_DIR}${i}.${audioExtension(a.mime)}` : null;
    if (a && name) files.push({ name, data: a.data });
    return { session: rest, folderId, audio: name, audioMimeType: a?.mime ?? null };
  });
  const data: SetData = { schemaVersion: SCHEMA_VERSION, stateSchemaVersion: STATE_SCHEMA_VERSION, folders, analyses: described };
  return { data: JSON.stringify(data), files };
}

async function buildPackage(content: PackageContent): Promise<Blob> {
  const { data, files } = setEntries(
    content.analyses,
    content.folders,
    content.analyses.map(a => (a.audio ? { mime: a.audio.type || a.session.mimeType, data: a.audio } : null)),
  );
  const entries: ZipBlobEntry[] = [{ name: SET_ENTRY, data }, ...files];
  return buildZipBlob(entries);
}

/** The size of the package `buildPackage` would make, from the recordings'
 *  sizes alone (null: none sent) — they may still be on Drive, fetched only at
 *  the click. Their types, unknown until then, change the size by a few bytes
 *  at most. */
export function packageSize(
  content: { folders: PackageFolder[]; analyses: Array<{ session: Analysis; folderId: string | null }> },
  audioBytes: Array<number | null>,
): number {
  const { data, files } = setEntries(
    content.analyses,
    content.folders,
    content.analyses.map((a, i) => (audioBytes[i] ? { mime: a.session.mimeType, data: audioBytes[i]! } : null)),
  );
  return zipSize([
    { name: SET_ENTRY, bytes: new TextEncoder().encode(data).length },
    ...files.map(f => ({ name: f.name, bytes: f.data })),
  ]);
}

async function openPackage(pkg: Blob): Promise<OpenedPackage> {
  if (!(await isZipBlob(pkg))) return openLegacyPackage(await pkg.text());
  const items = await readZipBlob(pkg);
  const setItem = items.find(i => i.name === SET_ENTRY);
  if (setItem) {
    let data: unknown;
    try { data = JSON.parse(await setItem.text()); } catch { throw new BadFileError('unreadable', 'Invalid session package'); }
    refuseNewer(data as Partial<SetData>);
    if (!isSetData(data) || !data.analyses.every(hasSession)) throw new BadFileError('unreadable', 'Not a valid session package');
    const folderIds = new Set(data.folders.map(f => f.id));
    return {
      folders: data.folders,
      damaged: setItem.damaged,
      analyses: data.analyses.map(a => {
        return {
          session: a.session,
          // A folder the package does not describe: at the top, rather than
          // lost.
          folderId: a.folderId !== null && folderIds.has(a.folderId) ? a.folderId : null,
          audio: a.audio ? packageAudio(items.find(i => i.name === a.audio), a.audioMimeType ?? a.session.mimeType) : null,
        };
      }),
    };
  }
  // Schema 2: one analysis.
  const dataItem = items.find(i => i.name === DATA_ENTRY);
  if (!dataItem) throw new BadFileError('unreadable', 'Not a valid session package');
  let data: unknown;
  try { data = JSON.parse(await dataItem.text()); } catch { throw new BadFileError('unreadable', 'Invalid session package'); }
  refuseNewer(data as Partial<PackageData>);
  if (!hasSession(data)) throw new BadFileError('unreadable', 'Not a valid session package');
  const { session, audioMimeType } = data as PackageData;
  const audioItem = items.find(i => i.name.startsWith(AUDIO_PREFIX));
  return {
    folders: [],
    damaged: dataItem.damaged,
    analyses: [{
      session,
      folderId: null,
      // Its type is written only with a recording: the one sign it had one.
      audio: audioItem || audioMimeType ? packageAudio(audioItem, audioMimeType ?? session.mimeType) : null,
    }],
  };
}

/** A package written by a newer Cadence — its own format, or the analyses'
 *  inside it: refused, with its reason (updateRequired.ts). */
function refuseNewer(data: { schemaVersion?: unknown; stateSchemaVersion?: unknown }): void {
  if (typeof data.schemaVersion === 'number' && data.schemaVersion > SCHEMA_VERSION) throw new NewerVersionError(data.schemaVersion);
  const state = data.stateSchemaVersion;
  if (typeof state === 'number' && state > STATE_SCHEMA_VERSION) throw new NewerVersionError(state);
}

/** LEGACY READ — kept with no deadline (a file kept for the long term). */
function openLegacyPackage(text: string): OpenedPackage {
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new BadFileError('unreadable', 'Invalid session package'); }
  if (!hasSession(data)) throw new BadFileError('unreadable', 'Not a valid session package');
  const pkg = data as LegacyPackage;
  const base64 = pkg.audioBase64;
  return {
    folders: [],
    damaged: false,
    analyses: [{
      session: pkg.session,
      folderId: null,
      audio: base64 ? { read: async () => base64ToBlob(base64, pkg.audioMimeType ?? pkg.session.mimeType), damaged: () => false } : null,
    }],
  };
}

/** Saves the package's analyses as new ones — fresh ids always (the
 *  original's mean nothing on this device) — in the folder `into` (null: the
 *  top), its folders made there as new folders. `withAudio`: the import
 *  window's box (2026-11-04); unticked, the recordings it carries are not even
 *  read.
 *
 *  All or nothing (the user's rule for every bulk operation, 2026-11-06): the
 *  analyses and the folders go into the library in ONE write, then the
 *  recordings are kept one by one; one that cannot be read or kept takes the
 *  whole import back out, and the failure is thrown. One the file does not
 *  hold is no failure of this device's: its analysis comes in, and the caller
 *  is told. */
async function applyPackage(pkg: OpenedPackage, withAudio: boolean, into: string | null): Promise<ImportedPackage> {
  // A package written before 2026-12-06: its ids get their index and its names
  // become titles, as the V10 → V11 step converts a state — at the border, with
  // no deadline: a .cds is a file kept for the long term.
  // Made safe first, all of them before anything is written: one that is no
  // analysis refuses the package.
  const sessions: Analysis[] = pkg.analyses.map(a => {
    const { id: _id, ...rest } = sanitizeAnalysis(a.session) as Analysis;
    convertAnalysis(rest);
    return { ...rest, id: generateId() };
  });
  const folderIds = new Map(pkg.folders.map(f => [f.id, generateId()]));
  await saveImportedAnalyses(sessions, tree => {
    // Parents before children, whatever order the package lists them in: a
    // parent not yet made would put its child at the top.
    const made = new Set<string>();
    const make = (f: PackageFolder, seen: Set<string>) => {
      if (made.has(f.id) || seen.has(f.id)) return;
      seen.add(f.id);
      // Itself as its parent (no Cadence writes that): at the top, never a
      // folder holding itself, which every walk of the tree would loop on.
      const parent = f.parentId !== null && f.parentId !== f.id ? pkg.folders.find(p => p.id === f.parentId) : undefined;
      if (parent) make(parent, seen);
      made.add(f.id);
      createFolder(tree, folderIds.get(f.id)!, f.name, parent ? folderIds.get(parent.id)! : into);
    };
    for (const f of pkg.folders) make(f, new Set());
    pkg.analyses.forEach((a, i) => {
      placeSession(tree, sessions[i]!.id, a.folderId !== null ? folderIds.get(a.folderId) ?? into : into);
    });
  });
  const done: ImportedPackage = { sessions, soundless: [], damagedSounds: [], damaged: pkg.damaged };
  if (!withAudio) return done;
  try {
    for (const [i, a] of pkg.analyses.entries()) {
      if (!a.audio) continue;
      const session = sessions[i]!;
      if (a.audio === 'missing') { done.soundless.push(session.name); continue; }
      await saveSessionAudio(session.id, await a.audio.read());
      if (a.audio.damaged()) done.damagedSounds.push(session.name);
    }
  } catch (e) {
    // What is thrown is why the import failed, not what its undoing met.
    await undoImportedAnalyses(sessions.map(s => s.id), [...folderIds.values()]).catch(() => {});
    throw e;
  }
  return done;
}

/** An analysis from elsewhere — the standalone analyser (standaloneHandoff.ts)
 *  — saved into the open user's analyser as a new one, at the root of its
 *  list. `id`: the one it gets here. "Keep the recordings" on this device
 *  (keepRecordings.ts) off, the detections come in, the sound does not.
 *
 *  The sound first (2026-12-29): refused — a full device — it leaves no
 *  analysis behind, which the next try would double. Its copy to Drive waits
 *  for the analysis, which the upload looks for. */
export async function importAnalysis(from: Analysis, audio: Blob | null, id: string): Promise<void> {
  const kept = audio !== null && keepRecordings.peek();
  if (kept) await saveSessionAudio(id, audio, false);
  await saveSessionMeta({ ...sanitizeAnalysis(from), id });
  if (kept) void analyserAudio.queueUpload(id).catch(e => console.warn('[sessions] could not queue the copy to Drive', e));
}

// ── Out ───────────────────────────────────────────────────────────────────────

/** Every card version the analysis's detections name (cardIndex.ts) — the
 *  identity shown, the decoder's own pick, its alternates, the tunes named by
 *  hand — with its ABC, on a copy of the analysis: whoever receives it has not
 *  got the sender's cards (Analysis.cardVersions). Versions it already carries,
 *  from an analysis received the same way, are passed on. One the sender can
 *  no longer read goes without: that detection then shows no score, as before.
 *  packageSize does not count these few kilobytes. */
async function withCardVersions(session: Analysis): Promise<Analysis> {
  const ids = new Set<string>();
  const fromIndexes = new Set<string>();
  for (const d of session.annotations ?? []) {
    for (const a of [d, d.viterbiPick, ...d.alternates, ...(d.manualAlternates ?? [])]) {
      if (!a?.settingId) continue;
      if (isCardId(a.settingId)) ids.add(a.settingId);
      else if (isAddedIndex(indexOfId(a.settingId))) fromIndexes.add(a.settingId);
    }
  }
  if (ids.size === 0 && fromIndexes.size === 0) return session;
  const versions: Record<string, string> = { ...(session.cardVersions ?? {}) };
  for (const id of ids) {
    if (versions[id]) continue;
    const meta = await getSettingAbcMeta(id).catch(() => null);
    if (meta?.abc) versions[id] = meta.abc;
  }
  // The versions of indexes added from a link (2026-12-07), and those indexes'
  // name and pages: whoever receives it may not have them (Analysis.indexVersions).
  const indexVersions: Record<string, CarriedIndexSetting> = { ...(session.indexVersions ?? {}) };
  for (const id of fromIndexes) {
    if (indexVersions[id]) continue;
    const meta = await getSettingAbcMeta(id).catch(() => null);
    if (meta?.abc) indexVersions[id] = { tune_id: meta.tune_id, abc: meta.abc, meter: meta.meter, mode: meta.mode, dance: meta.dance, ...(meta.unit ? { unit: meta.unit } : {}) };
  }
  const indexes = new Map((session.indexes ?? []).map(e => [e.id, e]));
  for (const id of Object.keys(indexVersions)) {
    const index = indexOfId(id);
    const d = externalIndexOf(index);
    if (index && d && !indexes.has(index)) {
      indexes.set(index, { id: d.id, name: d.name, url: d.url, ...(d.tuneUrl ? { tuneUrl: d.tuneUrl } : {}), ...(d.settingUrl ? { settingUrl: d.settingUrl } : {}) });
    }
  }
  return {
    ...session,
    ...(Object.keys(versions).length ? { cardVersions: versions } : {}),
    ...(Object.keys(indexVersions).length ? { indexVersions, indexes: [...indexes.values()] } : {}),
  };
}

/** An index added from a link — or one a received analysis named: not a
 *  built-in one, which every user has. */
const isAddedIndex = (index: string | null): boolean =>
  index !== null && externalIndexOf(index) !== undefined && !BUILT_IN_INDEXES.some(d => d.id === index);

/** The package, each analysis carrying the card versions it names. */
async function packageOf(content: PackageContent): Promise<Blob> {
  const analyses = [];
  for (const a of content.analyses) analyses.push({ ...a, session: await withCardVersions(a.session) });
  return buildPackage({ folders: content.folders, analyses });
}

export async function shareAnalyses(content: PackageContent, options?: UploadShareOptions): Promise<ShareUploadResult> {
  return uploadShare(await packageOf(content), options);
}

/** Downloads a `.cds` file — no size limit beyond the browser/disk, and the
 *  zip's own (ZIP32_MAX_BYTES, which the window checks first). `name`: the
 *  file's, without its extension; none, the day's (as the card export). */
export async function exportAnalysesFile(content: PackageContent, name: string): Promise<void> {
  // downloadBlob makes it a valid file name.
  downloadCadenceFile(await packageOf(content), `${name.trim() || `cadence-analysis-${toDateStr(new Date())}`}.cds`);
}

/** One analysis, with its recording or without. */
export function singleContent(session: Analysis, audio: Blob | null): PackageContent {
  return { folders: [], analyses: [{ session, folderId: null, audio }] };
}

// ── In ────────────────────────────────────────────────────────────────────────

/** A package shared by key, downloaded and no more: what follows writes, and is
 *  shown as an import from a file is (importSessionModal.tsx). */
export async function downloadSharedPackage(key: string): Promise<Blob> {
  return downloadShareBlob(key);
}

export async function importSharedPackage(pkg: Blob, withAudio: boolean, into: string | null): Promise<ImportedPackage> {
  return applyPackage(await openPackage(pkg), withAudio, into);
}

export async function importSessionFile(file: File, withAudio: boolean, into: string | null): Promise<ImportedPackage> {
  if (!file.name.toLowerCase().endsWith('.cds')) throw new BadFileError('kind', 'Expected a .cds file', '.cds');
  return applyPackage(await openPackage(file), withAudio, into);
}
