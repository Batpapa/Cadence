import type { AppState, Attachment, Card, FileAttachment, FileEntry, ExternalFile, ResolvableFile } from '../types';
import { generateId } from '../utils';
import {
  getAttachmentBlob, putAttachmentBlob, deleteAttachmentBlob, heldAttachmentIds,
  condemnDriveFile, condemnedFiles, forgetCondemned,
} from './attachmentDb';
import { isQuotaError } from './saveHealth';
import { appState, mutate } from '../store';
import { loadUser } from '../db';
import { snapshotStates, pruneExpiredSnapshots } from './snapshotService';
import * as drive from './driveService';
import { afterBootIdle } from '../bootSettled';
import { signal } from '@preact/signals';
import { isDriveAuthFailure, NEEDS_AUTH } from './driveAuthFailure';
import { NetworkFailure, DriveFullError } from './networkErrors';
import { isOffline } from './networkRequest';
import { arrayBufferToBase64 } from './fileTransfer';
import { attachmentLists, attachmentListOf, asLists, ownerKey, type AttachmentList, type AttachmentOwner } from './attachmentOwners';

// ── Resolving an attachment's bytes ──────────────────────────────────────────
// One module owns two questions, and nothing else may answer them by hand:
//
//   • does a file being attached belong in the synced blob, or outside it?
//   • given an attachment, where are its bytes right now?
//
// The measurements behind this: on one real backup, ten audio files were 82%
// of a 34.6 MB state. Every `mutate()` structuredClones that state AND rewrites
// it to IndexedDB, and every Drive push serialises it whole — so those bytes
// were paid for on every single rating given, and sent again on every sync,
// while never changing. Out of the blob, the same state weighs 6.3 MB.
//
// ── The rule, and why Drive is part of it ────────────────────────────────────
// Size alone does not decide: an attachment only moves out when Drive is
// connected, because out of the blob it is no longer backed up by the sync.
// Externalising without Drive would quietly turn a backed-up file into one
// copy on one device — which is precisely the loss this app has already lived
// through (2026-09-09). Under that condition, `data` stays where it is.
//
// ── The state is the field, not an enum ──────────────────────────────────────
// `external` present = bytes outside; absent = bytes in `data`. No mode string
// to keep in step. Within `external`, `driveFileId` absent means the upload has
// not happened yet and these bytes exist HERE AND NOWHERE ELSE.

/** 50 KB. Deliberately well below the smallest thing worth moving (the audio
 *  files measured start at 1.2 MB) and well above the largest thing that must
 *  stay put (the biggest ABC in that library is 30 KB): the population is
 *  strongly bimodal, and any threshold between 64 KB and 1 MB externalised
 *  exactly the same ten files out of 1307. So this number is not a delicate
 *  trade-off, and it does not need to be tuned to be right. */
export const DEFAULT_THRESHOLD_KB = 50;

/** Zero is a real answer, not a mistake: "keep nothing in the blob". Someone
 *  who wants their library to stay small whatever it holds is entitled to say
 *  so, and every reader now waits for bytes that are elsewhere rather than
 *  assuming they are at hand. A NEGATIVE number is still not a size, and
 *  anything that is not a number at all is the field being absent. */
export function attachmentThresholdBytes(user: { attachmentThresholdKb?: number }): number {
  const kb = user.attachmentThresholdKb;
  return (typeof kb === 'number' && kb >= 0 ? kb : DEFAULT_THRESHOLD_KB) * 1024;
}

/** Size half of the rule, on its own so it can be reasoned about and tested
 *  without a browser, a user account or a network.
 *
 *  A file with no bytes is above NO threshold, zero included. Without that
 *  guard `0 >= 0` is true, and a threshold of zero — "keep nothing in the
 *  blob" — sent every empty attachment out: one 0-byte Drive file per set,
 *  since a set's score is stored as an empty placeholder and rebuilt at
 *  display time (abcService's tunesetAbcPlaceholder). There is nothing to
 *  externalise about no bytes, so the question never arises. */
export function isAboveThreshold(bytes: number, user: { attachmentThresholdKb?: number }): boolean {
  return bytes > 0 && bytes >= attachmentThresholdBytes(user);
}

async function driveConnected(): Promise<boolean> {
  try { return drive.isDriveConnected(); }
  catch { return false; }
}

/** THE rule, stated once, as a test a caller can apply to many files: asking
 *  Drive is a module load and a localStorage read, and a library has thousands
 *  of attachments.
 *
 *  Everything that decides where bytes belong goes through this — the file
 *  picker, the analyser's clips, an imported package, and the conversion of an
 *  existing library. Two expressions of one rule is how a threshold comes to
 *  mean one thing on the way in and another on the way out. */
async function attachmentRule(
  user: { attachmentThresholdKb?: number },
): Promise<(bytes: number) => boolean> {
  const driveOn = await driveConnected();
  return (bytes: number) => isAboveThreshold(bytes, user) && driveOn;
}

/** The same rule, for a caller weighing a single file. Both halves matter —
 *  see this file's header for why Drive is not an optimisation here but a
 *  condition. */
export async function shouldExternalise(
  bytes: number, user: { attachmentThresholdKb?: number },
): Promise<boolean> {
  if (!isAboveThreshold(bytes, user)) return false;   // no need to ask Drive
  return (await attachmentRule(user))(bytes);
}

/** The attachment to store for a file the user just attached — externalised or
 *  not, according to the rule. THE way to build a file attachment: the three
 *  places that produce one (the device picker, and the analyser's two clip
 *  extractions) all come through here, so the rule cannot be applied in two
 *  and a half places and drift.
 *
 *  Falling back to inline on any failure is deliberate. Whatever went wrong —
 *  no quota for the local row, a database that will not open — attaching the
 *  file must still work; the worst case is a big attachment in the blob, which
 *  is exactly what the app did until today. */
export async function attachmentFor(
  entry: FileEntry, user: { attachmentThresholdKb?: number },
): Promise<FileAttachment> {
  const bytes = Math.floor(entry.data.length * 3 / 4);
  if (!(await shouldExternalise(bytes, user))) return { type: 'file', ...entry };
  try { return await externaliseEntry(entry); }
  catch (e) {
    console.warn('[attachments] keeping ' + entry.name + ' in the blob — could not store it locally', e);
    return { type: 'file', ...entry };
  }
}

export function isExternal(f: ResolvableFile): f is ResolvableFile & { external: ExternalFile } {
  return !!f.external;
}

/** Moves `entry`'s bytes out of the blob: writes them to this device and
 *  returns the attachment to store, its `data` emptied.
 *
 *  Does NOT upload — the caller does that, and may fail at it: an attachment
 *  whose `driveFileId` is still absent is the upload backlog, deducible from
 *  the state itself rather than journalled (the shape that makes the analyser's
 *  audio backlog work). */
export async function externaliseEntry(entry: FileEntry): Promise<FileAttachment> {
  const blob = base64ToBlobLocal(entry.data, entry.mimeType);
  const external: ExternalFile = { id: generateId(), bytes: blob.size };
  // Reserved BEFORE the write, not after: the sweep only has to land between
  // the two for the protection to be worth nothing. A reservation whose write
  // then fails names no row and costs nothing.
  reserveUnfiled(external.id);
  await putAttachmentBlob(external.id, blob);
  return { type: 'file', name: entry.name, mimeType: entry.mimeType, data: '', external };
}

/** Bytes written to this device that the state does not name YET.
 *
 *  Every externalisation is two steps — write the blob, then mutate the state
 *  to point at it — and between them those bytes are referenced by nothing.
 *  Which is exactly what `sweepLocalAttachments` deletes. For one attached
 *  file the window is milliseconds; for `externaliseIncoming` it is a whole
 *  import, and for `applyConversion` it is the whole conversion, minutes
 *  included when files have to come down from Drive. A sweep landing in that
 *  window — the eight-second boot timer, or the storage panel opening because
 *  any other mutation re-rendered it — deleted the bytes, and the mutate that
 *  followed then pointed the attachments at nothing. Silently, and for good:
 *  `data` had just been emptied.
 *
 *  In memory on purpose. After a reload nothing is in flight any more, so
 *  bytes whose mutate never happened are collected by the next sweep instead
 *  of being protected for ever — the leak is bounded by one page lifetime,
 *  and it errs towards keeping someone's file. */
const _unfiled = new Set<string>();

function reserveUnfiled(id: string): void { _unfiled.add(id); }

/** Applies the rule to attachments arriving from OUTSIDE — an imported card
 *  package, a shared library — whose files are inline by construction, since
 *  that is the only shape a package travels in. Mutates them in place and
 *  returns the ones that moved out, for the caller to upload.
 *
 *  This is not the retroactive conversion that was deliberately refused: these
 *  attachments are being created here and now, exactly as the file picker
 *  creates one, so they go through the same constructor. What is already in
 *  the library stays where it is until the user asks otherwise.
 *
 *  Call it BEFORE the mutate that files the cards away. Bytes written for a
 *  card the import then skips as a duplicate are left for the local sweep,
 *  which is what it is for — nothing points at them, so nothing uploads them
 *  either. Not on THIS page's sweep, mind: they are reserved as unfiled until
 *  a reload clears the set (see `_unfiled`), which is the safe direction. */
export async function externaliseIncoming(
  cards: Iterable<Card | AttachmentList>, user: { attachmentThresholdKb?: number },
): Promise<FileAttachment[]> {
  const moved: FileAttachment[] = [];
  // A package's decks and folders bring lists of their own (2026-12-18).
  for (const list of asLists(cards)) {
    for (const att of list.attachments) {
      if (att.type !== 'file' || att.external || !att.data) continue;
      // Built from the entry rather than replacing the attachment: a file
      // attachment carries more than the three fields of a FileEntry
      // (`preferredIndex`, `clipOf`, `generatedBy`…) and an import must not
      // quietly drop them.
      const built = await attachmentFor({ name: att.name, data: att.data, mimeType: att.mimeType }, user);
      if (!built.external) continue;
      att.external = built.external;
      att.data = '';
      moved.push(att);
    }
  }
  return moved;
}

/** `mutate`, for recipes that create cards or replace their files: every
 *  import, every refresh from a source, every migration between sources, the
 *  copy of a file. The rule is applied to what THIS recipe changed, and to
 *  nothing else:
 *
 *   - a file attachment it added inline — present after, absent from the same
 *     card before, compared on name and bytes — goes out if the rule says so,
 *     exactly as the file picker would have sent it;
 *   - an external file it dropped — named before, named by no card after — has
 *     its Drive copy condemned, exactly as deleting the attachment would.
 *
 *  Until 2026-10-01 each of those sites built its attachment inline whatever
 *  its size, and a refresh that replaced an externalised score left its Drive
 *  file behind for good. A dozen places, each of which would have had to
 *  remember two steps; this is the one place that does.
 *
 *  Scoped to the diff on purpose. Applied to the whole library it would be the
 *  retroactive conversion that was refused, and applied to a state that came
 *  from Drive it would rewrite what another device wrote — neither goes
 *  through here.
 *
 *  The two snapshots are taken INSIDE the recipe, where mutate is still
 *  synchronous: `appState.value` is the state before, `s` the one about to be
 *  committed, and no other write can land between them. Externalising then
 *  happens after the commit, anchored like applyConversion — a file edited or
 *  removed in the meantime is left alone. Between the two writes the new file
 *  sits inline, which is where it always sat before this existed. */
export async function mutateWithRule(recipe: (s: AppState) => void): Promise<void> {
  let before: AppState | undefined;
  let after: AppState | undefined;
  await mutate(s => { before = appState.value; recipe(s); after = s; });
  if (!before || !after) return;

  const externalIds = (st: AppState) => {
    const ids = new Set<string>();
    for (const { att } of externalAttachments(st)) ids.add(att.external.id);
    return ids;
  };
  const still = externalIds(after);
  void condemnFiles(externalAttachments(before).map(x => x.att).filter(att => !still.has(att.external.id)));

  const belongsOut = await attachmentRule(after);
  const changes: PlannedChange[] = [];
  // Every list, the decks' and folders' too (attachmentOwners.ts), each
  // compared with the same owner's list before.
  const beforeLists = new Map(attachmentLists(before).map(l => [ownerKey(l.owner), l.attachments]));
  for (const { owner, attachments: atts } of attachmentLists(after)) {
    const old = new Set((beforeLists.get(ownerKey(owner)) ?? [])
      .flatMap(a => a.type === 'file' && !a.external ? [a.name + '\0' + a.data] : []));
    for (let index = 0; index < atts.length; index++) {
      const att = atts[index];
      if (!att || att.type !== 'file' || att.external || !att.data) continue;
      if (old.has(att.name + '\0' + att.data) || !belongsOut(inlineBytes(att))) continue;
      try {
        const built = await externaliseEntry({ name: att.name, data: att.data, mimeType: att.mimeType });
        if (!built.external) continue;
        changes.push({ owner, index, name: att.name, was: { data: att.data }, data: '', external: built.external, att: built });
      } catch (e) {
        // No room for the local row: it stays inline, as attachmentFor keeps it.
        console.warn('[attachments] keeping ' + att.name + ' in the blob — could not store it locally', e);
      }
    }
  }
  if (changes.length === 0) return;
  const filed: PlannedChange[] = [];
  await mutate(s => {
    filed.length = 0;
    for (const ch of changes) {
      const att = attachmentListOf(s, ch.owner)?.[ch.index];
      if (!stillTheOneRead(att, ch)) continue;
      att.data = ch.data;
      att.external = ch.external;
      filed.push(ch);
    }
  });
  uploadAttachmentsSoon(filed.map(ch => ch.att));
}

/** Why an attachment's bytes could not be produced. Three distinct situations,
 *  told apart by the state alone — no extra bookkeeping:
 *
 *   'not-uploaded' — no `driveFileId`: another device attached it and has not
 *                    sent it up yet. There is nothing to fetch; waiting is the
 *                    answer, and saying "connect to the internet" would be a
 *                    lie the user cannot act on.
 *   'offline'      — there is a file, we just cannot reach it right now.
 *   'gone'         — Drive answered 404. The file was deleted from the Drive
 *                    itself, which the user is entitled to do. */
export type MissingReason = 'not-uploaded' | 'offline' | 'gone';

/** Raised when the bytes are nowhere this device can get them. */
export class AttachmentNotHere extends Error {
  /** `cause`: what Drive's request really threw, for 'offline' — a token not
   *  held (no failure at all) reads differently from the network. */
  constructor(
    public readonly file: ResolvableFile & { external: ExternalFile },
    public readonly reason: MissingReason,
    cause?: unknown,
  ) { super('attachment_not_here:' + reason, cause === undefined ? undefined : { cause }); }
}

/** The bytes, wherever they are: this device first, then Drive — and what came
 *  down is cached locally, so the next read (and the clip, and the player)
 *  costs nothing. Same shape as `fetchSyncedAudio` next door.
 *
 *  `interactive` is passed on to Drive: opening an attachment IS a user
 *  gesture, so it may legitimately raise a token window — unlike the
 *  background work, which never may (see driveService's token rules).
 *  `onProgress`: how much of a Drive download has come down (a card's audio
 *  sync shows it); nothing is said of bytes already on this device. */
export async function attachmentBlob(
  f: ResolvableFile, interactive = false,
  onProgress?: (loaded: number, total: number | null) => void,
): Promise<Blob> {
  if (!f.external) return base64ToBlobLocal(f.data, f.mimeType);
  const external = f.external;
  const typed = (b: Blob) =>
    // The stored Blob keeps whatever type it was written with; the attachment's
    // declared mimeType is the one the rest of the app agreed on (see the
    // container sniffing of 2026-09-18), so it wins.
    b.type === f.mimeType ? b : new Blob([b], { type: f.mimeType });

  const held = await getAttachmentBlob(external.id);
  if (held) return typed(held);

  const missing = (reason: MissingReason, cause?: unknown) =>
    new AttachmentNotHere(f as ResolvableFile & { external: ExternalFile }, reason, cause);
  if (!external.driveFileId) throw missing('not-uploaded');

  let fetched: Blob | null;
  try {
    fetched = await drive.downloadCompanionFile(external.driveFileId, interactive, onProgress);
  } catch (e) {
    console.warn('[attachments] could not fetch ' + f.name + ' from Drive', e);
    throw missing('offline', e);
  }
  if (!fetched) throw missing('gone');
  // A page where the file should be — a Wi-Fi login page answering in Drive's
  // place — is not the file: neither shown nor cached under its id, where it
  // would have stood for the file for good, editable and saved over it (the
  // tester, 2026-12-06). Unless the file is a web page itself.
  if (fetched.type.startsWith('text/html') && !f.mimeType.startsWith('text/html')) {
    throw missing('offline', new NetworkFailure('not_drive'));
  }
  // Cached under the SAME id, which is safe precisely because an id names one
  // immutable set of bytes: an edit elsewhere lands under a new id and misses
  // this row rather than being masked by it.
  try { await putAttachmentBlob(external.id, fetched); }
  catch (e) { console.warn('[attachments] fetched but could not cache ' + f.name, e); }
  return typed(fetched);
}

/** The attachment as the viewer and the players want it: a FileEntry whose
 *  `data` is filled, whatever it took to get there.
 *
 *  Re-encoding to base64 for a file that was kept out of the blob looks like
 *  undoing the work — it is not. What costs is holding those bytes in the state
 *  that is cloned on every mutation and serialised on every sync; a string that
 *  lives for as long as one modal is open is the same cost the app already paid
 *  on every single open, since `data` WAS base64. It keeps every branch of
 *  fileViewer, audioPlayer and pdfCanvas working unchanged, which is worth far
 *  more here than shaving one conversion. If a big file ever feels slow to
 *  open, the way out is to hand those three a Blob instead — not to put the
 *  bytes back in the blob. */
export async function hydratedEntry(f: ResolvableFile, interactive = false): Promise<FileEntry> {
  if (!f.external) return f;
  const blob = await attachmentBlob(f, interactive);
  return { name: f.name, mimeType: f.mimeType, data: arrayBufferToBase64(await blob.arrayBuffer()) };
}

/** Stores edited content for an externalised attachment, under a **new id**.
 *
 *  The id names the BYTES, not the attachment — and editing makes new bytes.
 *  Reusing it would leave every OTHER device holding a local row under that
 *  same id, with no way to know it had gone stale: it would go on serving the
 *  old content for ever, since the whole point of the local row is that it is
 *  read without asking Drive anything. A new id simply misses on those devices,
 *  and they fetch, which is the behaviour we want and costs no bookkeeping — no
 *  revision counter, no checksum, no invalidation message.
 *
 *  The caller drops the old bytes once the new id is in the state (and, from
 *  phase 2, condemns the old Drive file). `driveFileId` is naturally absent
 *  here: these bytes have never been uploaded, which is what the upload
 *  backlog looks for. */
export async function replaceExternalBytes(
  f: ResolvableFile & { external: ExternalFile }, data: string,
): Promise<ExternalFile> {
  const blob = base64ToBlobLocal(data, f.mimeType);
  const external: ExternalFile = { id: generateId(), bytes: blob.size };
  // Same two-step as externaliseEntry, same window, same protection: these
  // bytes are the user's edit and nothing names them until the caller's mutate.
  reserveUnfiled(external.id);
  await putAttachmentBlob(external.id, blob);
  return external;
}

// ── Walking a library's externalised attachments ─────────────────────────────

interface ExternalHit {
  /** The card, deck or folder it hangs on. Carried along because a message
   *  about a file the user has to go and find says nothing useful without it. */
  owner: AttachmentOwner;
  att: FileAttachment & { external: ExternalFile };
}

function externalFilesIn(lists: Iterable<AttachmentList>): ExternalHit[] {
  const out: ExternalHit[] = [];
  for (const { owner, attachments } of lists) {
    for (const att of attachments) {
      if (att.type === 'file' && att.external) {
        out.push({ owner, att: att as FileAttachment & { external: ExternalFile } });
      }
    }
  }
  return out;
}

/** The same, over a whole state: its cards', decks' and folders' lists
 *  (attachmentOwners.ts) — what the sweeps, the backlog and the purge count
 *  as referenced. */
function externalAttachments(user: AppState): ExternalHit[] {
  return externalFilesIn(attachmentLists(user));
}

/** What this library's externalised attachments weigh, read straight from the
 *  state: a figure that would otherwise be counted nowhere, since those bytes
 *  are in neither the blob nor the recordings. */
export function externalAttachmentBytes(user: AppState): number {
  let bytes = 0;
  for (const { att } of externalAttachments(user)) bytes += att.external.bytes;
  return bytes;
}


// ── Putting the bytes back, for an export ────────────────────────────────────
// An export that names an attachment without carrying its bytes is a file that
// points at somebody else's device. So every export resolves first — and what
// it cannot resolve is announced rather than quietly dropped: the .cdbf exists
// precisely because a backup that looked complete was not (2026-09-09).
//
// Resolution is interactive throughout: an export IS a user gesture, so
// raising a token window to fetch a file back is legitimate here, in a way it
// never is in the background passes further down.

/** A file an export could not put back together. */
export interface UnresolvedAttachment {
  /** The name of the card — or deck, or folder — it hangs on, so the message
   *  can say where to look. */
  card: string;
  name: string;
  reason: MissingReason;
}

/** Asked before an export that cannot be complete; `true` writes it anyway.
 *
 *  A parameter rather than a call into the UI: no service here opens a modal,
 *  and passing it makes "what happens when bytes are missing" something each
 *  export states out loud rather than inherits. */
export type ExportGate = (missing: UnresolvedAttachment[]) => Promise<boolean>;

/** Whether a failure condemns the REST of the pass as well as this file.
 *
 *  'gone' and 'not-uploaded' are facts about ONE file: the next one may well
 *  be fine, so the walk carries on. 'offline' is a fact about the network or
 *  the token, and it is expensive to learn — a rejected token sends
 *  driveService asking for a new one, which waits a full OAUTH_TIMEOUT_MS
 *  before giving up, and `requestTokenOnce` clears itself afterwards so the
 *  next file starts its own sixty-second wait. Measured on 2026-09-28
 *  against a real Drive answering 401: exactly 60 s per attachment, three of
 *  them costing 180 s of a frozen button — a library of ten would freeze for
 *  ten minutes, and a threshold of zero over 1299 attachments for a day.
 *
 *  So the first 'offline' IS the answer. Everything still waiting is reported
 *  as unreachable without being asked, which is both the truth and instant. */
function pastRecovery(e: unknown): boolean {
  return e instanceof AttachmentNotHere && e.reason === 'offline';
}

function unresolved(hit: ExternalHit, e: unknown): UnresolvedAttachment {
  return {
    card: hit.owner.name,
    name: hit.att.name,
    // Anything that is not one of the three known situations is reported as a
    // network failure: of the three it is the one the user can act on.
    reason: e instanceof AttachmentNotHere ? e.reason : 'offline',
  };
}

/** Puts every externalised attachment of `cards` (or of any lists,
 *  attachmentOwners.ts) back inline, IN PLACE — so the caller passes a copy,
 *  this being the state the app is still running on.
 *
 *  `external` is dropped as well as `data` refilled, which is the point: what
 *  comes out is a card in the shape every reader has always understood, so an
 *  older build, another person's device and the hand-crafted-file path all read
 *  it without having to know that externalisation exists. */
export async function inlineExternalAttachments(cards: Iterable<Card | AttachmentList>): Promise<UnresolvedAttachment[]> {
  const missing: UnresolvedAttachment[] = [];
  const hits = externalFilesIn(asLists(cards));
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    try {
      const entry = await hydratedEntry(hit.att, true);
      hit.att.data = entry.data;
      delete (hit.att as FileAttachment).external;
    } catch (e) {
      missing.push(unresolved(hit, e));
      // See pastRecovery: asking the next one costs another minute and
      // cannot succeed. The gate names them all just the same.
      if (pastRecovery(e)) {
        for (const rest of hits.slice(i + 1)) missing.push(unresolved(rest, e));
        break;
      }
    }
  }
  return missing;
}

/** The bytes of every externalised attachment of `cards` (or of any lists:
 *  a backup gives them all, attachmentOwners.ts), by external id — for a
 *  format that carries them beside the state instead of inside it (.cdbf).
 *
 *  Keyed by id rather than by card: an id names one immutable set of bytes, so
 *  two references to it are one entry in the archive rather than two. */
export async function externalAttachmentBlobs(
  cards: Iterable<Card | AttachmentList>,
): Promise<{ blobs: Map<string, Blob>; missing: UnresolvedAttachment[] }> {
  const blobs = new Map<string, Blob>();
  const missing: UnresolvedAttachment[] = [];
  const hits = externalFilesIn(asLists(cards));
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    if (blobs.has(hit.att.external.id)) continue;
    try { blobs.set(hit.att.external.id, await attachmentBlob(hit.att, true)); }
    catch (e) {
      missing.push(unresolved(hit, e));
      if (pastRecovery(e)) {            // see pastRecovery
        for (const rest of hits.slice(i + 1)) {
          if (!blobs.has(rest.att.external.id)) missing.push(unresolved(rest, e));
        }
        break;
      }
    }
  }
  return { blobs, missing };
}

/** Writes an archive's attachment bytes onto this device, once the state that
 *  names them is in place.
 *
 *  Counted rather than thrown, exactly like restoreFullBackupAudio next door:
 *  the library is already restored by the time this runs, and one attachment
 *  that will not land must not read as the whole import having failed. */
export async function restoreExternalAttachments(
  blobs: Map<string, Blob>,
): Promise<{ ok: number; failed: number }> {
  let ok = 0, failed = 0;
  for (const [id, blob] of blobs) {
    try { await putAttachmentBlob(id, blob); ok++; }
    catch (e) { console.warn('[attachments] could not restore the bytes of ' + id, e); failed++; }
  }
  return { ok, failed };
}

// ── Getting the bytes up to Drive ────────────────────────────────────────────
// The backlog is not a list anyone keeps: it is every attachment in the state
// carrying `external` without a `driveFileId`, whose bytes this device holds.
// So it survives a crash, a refused token and a closed tab for free, and it
// cannot disagree with reality — the same property that makes the analyser's
// audio backlog reliable.

const ATTACHMENTS_DIR = 'attachments';

/** The attachments waiting for Drive, as the header cloud and Settings show
 *  them (2026-12-06): until then the backlog had no sign anywhere — a green
 *  cloud spoke of the data file only, and a file attached offline sat on this
 *  device alone without a word. `failed`: the last attempt did not go
 *  through. `needsToken`: it stopped for want of a token, so nothing will
 *  send them before a click (red too — the user, 2026-12-06: gold only while
 *  a send is on its way). Null until first counted. */
export const attachmentBacklog = signal<{ count: number; bytes: number; failed: boolean; needsToken: boolean } | null>(null);

/** How the attempt that just ran went. */
type BacklogOutcome = 'sent' | 'failed' | 'needsToken';

/** Counts the backlog again. `outcome` says how the attempt that just ran
 *  went; left out, the previous answer stands while anything is waiting. */
export async function refreshAttachmentBacklog(outcome?: BacklogOutcome): Promise<void> {
  try {
    const { ids, bytes } = await pendingAttachmentUploads(appState.value);
    const before = attachmentBacklog.value;
    const waiting = ids.length > 0;
    const failed = waiting && (outcome ? outcome === 'failed' : before?.failed ?? false);
    const needsToken = waiting && (outcome ? outcome === 'needsToken' : before?.needsToken ?? false);
    attachmentBacklog.value = { count: ids.length, bytes, failed, needsToken };
  } catch { /* counted at the next pass */ }
}

/** What has not reached Drive yet, and how much it weighs. */
export async function pendingAttachmentUploads(user: AppState): Promise<{ ids: string[]; bytes: number }> {
  const held = new Set(await heldAttachmentIds());
  const ids: string[] = [];
  let bytes = 0;
  for (const { att } of externalAttachments(user)) {
    if (att.external.driveFileId) continue;
    // Bytes we do not have are somebody else's job — this device cannot upload
    // what another one attached.
    if (!held.has(att.external.id)) continue;
    ids.push(att.external.id);
    bytes += att.external.bytes;
  }
  return { ids, bytes };
}

/** Ids being uploaded right now.
 *
 *  `driveFileId` is only written when the upload RETURNS, so it cannot keep two
 *  attempts apart while one is in flight — and there are two callers who
 *  legitimately fire close together: the one that just attached the file, and
 *  the periodic backlog pass. Observed on 2026-09-24 against a real Drive: one
 *  attachment, two identical files uploaded, the second orphaned the moment
 *  the first won the write. The set closes that window.
 *
 *  The set is per tab; across tabs it is a Web Lock per file (2026-10-01). A
 *  lock alone would not do: each tab holds its own copy of the state, so the
 *  tab that waited still believes the file unsent once the other is done.
 *  Under the lock the SAVED state is read too, and a Drive id another tab got
 *  for these same bytes is adopted instead of uploading them again. */
const _uploading = new Set<string>();

/** How many files go up at once. A whole library converted, or a package of
 *  a thousand files imported, used to send them all together: Drive limits the
 *  rate, and the last ones ran out of time in the browser's own queue. */
const UPLOADS_AT_ONCE = 3;
let _sending = 0;
const _queue: Array<() => void> = [];

/** Runs `send` once fewer than UPLOADS_AT_ONCE others are at it. */
async function inTurn<T>(send: () => Promise<T>): Promise<T> {
  // A place given up goes straight to the next in line, never back to zero.
  if (_sending >= UPLOADS_AT_ONCE) await new Promise<void>(resolve => { _queue.push(resolve); });
  else _sending++;
  try { return await send(); }
  finally {
    const next = _queue.shift();
    if (next) next(); else if (--_sending === 0) { _folders.clear(); _saved = null; }
  }
}

/** The folder they go to, asked for once per run of uploads rather than per
 *  file — by whether a token window may open, which one asker answers for all.
 *  Asked again after a failure: it may have been deleted meanwhile. */
const _folders = new Map<boolean, Promise<string>>();

function attachmentsFolder(interactive: boolean): Promise<string> {
  let folder = _folders.get(interactive);
  if (!folder) { folder = drive.companionPathId([ATTACHMENTS_DIR], interactive); _folders.set(interactive, folder); }
  return folder;
}

/** What was sent and is not in the state yet, written there together: each
 *  write is the whole library, cloned, saved and redrawn. */
interface SentGroup { files: Map<string, string>; write: () => void; written: Promise<void> }
let _group: SentGroup | null = null;
const GROUP_MAX = 10;
/** A page killed before the write sends those files again: not for long. */
const GROUP_WAIT_MS = 3_000;

/** Records `driveFileId` in the state; resolves once it is there. At once when
 *  nothing else is on its way, else with the next ones. */
function fileInState(externalId: string, driveFileId: string): Promise<void> {
  const group = _group ??= newGroup();
  group.files.set(externalId, driveFileId);
  if (_sending === 0 || group.files.size >= GROUP_MAX) group.write();
  return group.written;
}

function newGroup(): SentGroup {
  const files = new Map<string, string>();
  let done!: (written: Promise<void>) => void;
  const written = new Promise<void>(resolve => { done = resolve; });
  const write = () => {
    if (_group !== group) return;   // already being written
    _group = null;
    clearTimeout(timer);
    done((async () => {
      const filed = new Set<string>();
      await mutate(s => {
        for (const { attachments } of attachmentLists(s)) {
          for (const att of attachments) {
            const id = att.type === 'file' && att.external ? files.get(att.external.id) : undefined;
            if (!id || att.type !== 'file' || !att.external) continue;
            att.external.driveFileId = id;
            filed.add(att.external.id);
          }
        }
      });
      // Deleted, or edited, while it was on its way: the file just made names
      // nothing, and nothing else will ever know its id.
      const unnamed = [...files].filter(([id]) => !filed.has(id));
      for (const [id, driveFileId] of unnamed) {
        try { await condemnDriveFile(driveFileId, id, _replacedMeanwhile.get(id)); }
        catch (e) { console.warn('[attachments] could not record a file deletion', e); }
      }
      for (const id of files.keys()) _replacedMeanwhile.delete(id);
      void refreshAttachmentBacklog();
    })());
  };
  const timer = setTimeout(write, GROUP_WAIT_MS);
  const group: SentGroup = { files, write, written };
  return group;
}

/** What several files sent as one share: whether Google's window may still
 *  open, and whether it was declined — read as each one's turn comes. */
interface Pass { interactive: boolean; refused: boolean }

/** Uploads one attachment's bytes and writes the resulting file id into the
 *  state, found by `external.id` rather than by position: the list may have
 *  been reordered, and the card renamed, while this was in flight. */
export async function uploadAttachment(externalId: string, interactive = false): Promise<void> {
  return uploadWithin({ interactive, refused: false }, externalId);
}

async function uploadWithin(pass: Pass, externalId: string): Promise<void> {
  if (_uploading.has(externalId)) return;
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return uploadAttachmentHere(externalId, pass);
  // ifAvailable: another tab is sending it this very moment, so leave it be —
  // this tab's next pass adopts the result from the saved state.
  await locks.request('cadence-upload-' + externalId, { ifAvailable: true }, async lock => {
    if (lock) await uploadAttachmentHere(externalId, pass);
  });
}

/** The Drive id another tab already recorded for these bytes, if any. The
 *  whole library is read for it: once per run of uploads, since no other
 *  window has this user meanwhile (userWindow.ts). */
async function uploadedElsewhere(userId: string, externalId: string): Promise<string | undefined> {
  _saved ??= (async () => {
    const ids = new Map<string, string>();
    try {
      const saved = await loadUser(userId);
      for (const { att } of saved ? externalAttachments(saved) : []) {
        if (att.external.driveFileId) ids.set(att.external.id, att.external.driveFileId);
      }
    } catch { /* sent again then */ }
    return ids;
  })();
  return (await _saved).get(externalId);
}
let _saved: Promise<Map<string, string>> | null = null;

async function uploadAttachmentHere(externalId: string, pass: Pass): Promise<void> {
  if (_uploading.has(externalId)) return;
  _uploading.add(externalId);
  try {
    const driveFileId = await inTurn(async () => {
      if (pass.refused) throw new Error(NEEDS_AUTH);
      try { return await sendAttachment(externalId, pass.interactive); }
      catch (e) {
        // Declined once is declined for the lot: asking again per file would
        // bring Google's window back for each (the consent screen, on Android).
        if (isDriveAuthFailure(e)) pass.refused = true;
        // A click has had its answer: the others as big are not sent just to
        // be refused in their turn (driveService's _filesFull).
        if (e instanceof DriveFullError) pass.interactive = false;
        throw e;
      }
    });
    // Held as being uploaded until the state says it is sent.
    if (driveFileId) await fileInState(externalId, driveFileId);
    else return;
  } finally {
    _uploading.delete(externalId);
  }
  // An edit's old version may have been waiting for exactly this.
  void purgeCondemnedFiles();
}

/** Sends the bytes and returns their Drive id — the one another window already
 *  got for them, if any. Null when there is nothing to send. */
async function sendAttachment(externalId: string, interactive: boolean): Promise<string | null> {
  const found = externalAttachments(appState.value).find(x => x.att.external.id === externalId);
  if (!found || found.att.external.driveFileId) return null;
  const adopted = await uploadedElsewhere(appState.value.id, externalId);
  if (adopted) return adopted;
  const blob = await getAttachmentBlob(externalId);
  if (!blob) return null;

  try {
    // Named after the file, so the Drive folder reads like a folder of files
    // rather than a wall of uuids. Nothing depends on the name — `driveFileId`
    // is the link — so two attachments may share one and it costs nothing.
    return await drive.uploadCompanionFileInto(await attachmentsFolder(interactive), found.att.name, blob, interactive);
  } catch (e) {
    _folders.clear();
    throw e;
  }
}

/** Sends whatever is waiting. Not interactive when it runs on its own;
 *  `interactive` for a click that asked (the cloud, Settings' « Envoyer »),
 *  which may then raise a token window. `error`: the last failure, for that
 *  click to say why. */
export async function uploadPendingAttachments(interactive = false): Promise<{ ok: number; failed: number; error?: unknown }> {
  const { ids } = await pendingAttachmentUploads(appState.value);
  const { ok, failed, error, outcome } = await sendAll(ids, interactive);
  void refreshAttachmentBacklog(outcome);
  return failed > 0 ? { ok, failed, error } : { ok, failed };
}

/** Sends these, and says how it went as a whole. */
async function sendAll(ids: string[], interactive: boolean): Promise<{ ok: number; failed: number; error?: unknown; outcome?: BacklogOutcome }> {
  let ok = 0, failed = 0;
  let error: unknown;
  const pass: Pass = { interactive, refused: false };
  const send = async (id: string) => {
    if (pass.refused) return;
    try { await uploadWithin(pass, id); ok++; }
    catch (e) {
      console.warn('[attachments] upload of ' + id + ' failed', e);
      if (!isDriveAuthFailure(e)) failed++;
      // A real failure outranks a declined window as the reason to give: a
      // later closed window must not silence an earlier network failure.
      if (error === undefined || isDriveAuthFailure(error)) error = e;
    }
  };
  // The first one alone when a window may open: its answer is for them all.
  let next = 0;
  if (interactive && ids.length > 0) await send(ids[next++]!);
  // As many in hand as one write of the state takes (fileInState), and those
  // on their way meanwhile: the run never stops for a write.
  const lane = async () => { while (next < ids.length) await send(ids[next++]!); };
  await Promise.all(Array.from({ length: GROUP_MAX + UPLOADS_AT_ONCE }, lane));
  const waitingForToken = ids.length - ok - failed;
  // A real failure first; else stopped for want of a token (red as well, but
  // said as waiting for a click, not as a failure).
  const outcome = ids.length === 0 ? undefined : failed > 0 ? 'failed' : waitingForToken > 0 ? 'needsToken' : 'sent';
  return { ok, failed: failed + waitingForToken, error, outcome };
}


// ── Applying the rule to a library that already exists ──────────────────────
// The rule decides where a file being attached NOW belongs. It is never
// applied behind the user's back to what is already there: raising the
// threshold converts nothing, and neither does connecting Drive (arbitrated
// 2026-09-23). This is the button that does it, on request — and it goes both
// ways, because "belongs outside the blob" and "belongs back inside it" are
// the same question answered by the same test.
//
// Coming back in matters as much as going out. A file that no longer meets
// the threshold, or one that is externalised on a device where Drive has been
// disconnected, sits outside the blob with nothing backing it up — the very
// situation the rule's Drive condition exists to prevent.

function inlineBytes(att: FileAttachment): number {
  return Math.floor(att.data.length * 3 / 4);
}

export interface ConversionPlan {
  /** Inline today, belongs outside the blob. */
  out: { count: number; bytes: number };
  /** Outside today, belongs back in. */
  back: { count: number; bytes: number };
}

/** What the rule would change, without changing anything. */
export async function conversionPlan(user: AppState): Promise<ConversionPlan> {
  const belongsOut = await attachmentRule(user);
  const out = { count: 0, bytes: 0 };
  const back = { count: 0, bytes: 0 };
  for (const { attachments } of attachmentLists(user)) {
    for (const att of attachments) {
      if (att.type !== 'file') continue;
      if (att.external) {
        if (belongsOut(att.external.bytes)) continue;
        back.count++; back.bytes += att.external.bytes;
      } else {
        const bytes = inlineBytes(att);
        if (!belongsOut(bytes)) continue;
        out.count++; out.bytes += bytes;
      }
    }
  }
  return { out, back };
}

/** One attachment's move, pinned to where it was found.
 *
 *  Position AND name, checked again at the moment of writing: this walk can
 *  take minutes when files have to come down from Drive, and a card edited
 *  meanwhile must not have a stranger's bytes written into it. A change whose
 *  anchor no longer matches is dropped rather than applied to whatever is
 *  there now.
 *
 *  And the bytes themselves (2026-10-01): position and name are not enough
 *  against an import or a restore landing mid-walk — a refreshed score, a
 *  backup of the same library, keep both and carry other bytes. The walk then
 *  wrote the bytes it had read before over the ones just imported. So the
 *  attachment must still be the one that was read: same external id (ids name
 *  immutable bytes), or, inline, the same data. */
interface PlannedChange {
  /** Whose list: a card's, a deck's or a folder's (attachmentOwners.ts). */
  owner: Pick<AttachmentOwner, 'kind' | 'id'>;
  index: number;
  name: string;
  /** What was there when the walk read it: its external id, or its inline data. */
  was: { externalId: string } | { data: string };
  external?: ExternalFile;
  data: string;
  /** For the steps that follow the write: the upload to start, or the Drive
   *  copy to condemn — only for a change that was actually applied. */
  att: FileAttachment;
}

function stillTheOneRead(att: Attachment | undefined, ch: PlannedChange): att is FileAttachment {
  if (!att || att.type !== 'file' || att.name !== ch.name) return false;
  return 'externalId' in ch.was
    ? att.external?.id === ch.was.externalId
    : !att.external && att.data === ch.was.data;
}

/** Applies the rule to every attachment of the current library.
 *
 *  Interactive: this runs off a button, so fetching bytes back from Drive may
 *  legitimately raise a token window. */
export async function applyConversion(): Promise<{ out: number; back: number; failed: number; full: boolean }> {
  const user = appState.value;
  const belongsOut = await attachmentRule(user);

  const changes: PlannedChange[] = [];
  let failed = 0;
  /** Some failure was this device running out of room — which the user can
   *  act on, and must not be told is a file that could not be fetched. */
  let full = false;

  /** Set by the first failure that condemns the rest of the pass too — see
   *  pastRecovery. Everything after it is counted as failed without being
   *  asked, which is what the user is told at the end. */
  let doomed = false;

  for (const { owner, attachments: atts } of attachmentLists(user)) {
    for (let index = 0; index < atts.length; index++) {
      const att = atts[index];
      if (!att || att.type !== 'file') continue;
      if (doomed) {
        // Only the ones that would have needed Drive: an attachment going OUT
        // is written locally and never asks the network.
        if (att.external && !belongsOut(att.external.bytes)) failed++;
        continue;
      }
      try {
        if (att.external) {
          if (belongsOut(att.external.bytes)) continue;
          // The bytes have to be in hand before the reference is dropped —
          // the whole point of coming back in is that the blob carries them.
          const entry = await hydratedEntry(att, true);
          // `att` keeps the reference the state is about to lose: once the
          // bytes are back in the blob, nothing remembers which Drive file
          // they came from.
          changes.push({ owner, index, name: att.name, was: { externalId: att.external.id }, data: entry.data, att });
        } else {
          if (!belongsOut(inlineBytes(att))) continue;
          const built = await externaliseEntry({ name: att.name, data: att.data, mimeType: att.mimeType });
          if (!built.external) continue;
          changes.push({ owner, index, name: att.name, was: { data: att.data }, external: built.external, data: '', att: built });
        }
      } catch (e) {
        failed++;
        full ||= isQuotaError(e);
        console.warn('[attachments] could not convert ' + att.name, e);
        if (pastRecovery(e)) {
          doomed = true;
          console.warn('[attachments] Drive is unreachable — abandoning the rest of the conversion');
        }
      }
    }
  }

  const applied: PlannedChange[] = [];
  if (changes.length > 0) {
    // A write that fails (disk full) rejects here, and nothing below runs —
    // on purpose: what came home must not be condemned while the state on
    // disk still points at it. Its Drive copy stays; the orphan sweep has it
    // once the write finally lands.
    await mutate(s => {
      applied.length = 0;   // the recipe may run more than once
      for (const ch of changes) {
        const att = attachmentListOf(s, ch.owner)?.[ch.index];
        if (!stillTheOneRead(att, ch)) continue;
        att.data = ch.data;
        if (ch.external) att.external = ch.external;
        else delete att.external;
        applied.push(ch);
      }
    });
  }
  // What came home no longer has anything pointing at its Drive copy, so that
  // copy is condemned — exactly as an edit condemns the bytes it replaced.
  // Leaving it was the first instinct ("one trigger only for deleting a
  // companion file") and it was wrong in a way a single afternoon of use makes
  // obvious: every trip out and back leaves a full copy behind for ever, and
  // nothing but the 30-day orphan sweep would ever collect it.
  //
  // Safe for the same reason every other condemnation is: purgeCondemnedFiles
  // re-checks the live state before deleting, so a file that came back into
  // use in the meantime is spared.
  //
  // Only for what was applied: a change dropped because the attachment moved
  // on leaves nothing to condemn, and nothing to upload — its freshly written
  // local bytes are unreferenced, and the local sweep collects them.
  uploadAttachmentsSoon(applied.filter(ch => ch.external).map(ch => ch.att));
  void condemnFiles(applied.filter(ch => !ch.external).map(ch => ch.att));

  return {
    out: applied.filter(c => c.external).length,
    back: applied.filter(c => !c.external).length,
    failed,
    full,
  };
}

// ── Freeing local space that Drive already holds ────────────────────────────

/** The externalised attachments this device holds a copy of AND whose Drive
 *  copy is proven. Anything without a `driveFileId` exists here and nowhere
 *  else in the world, so it is never offered.
 *
 *  Nor is anything a snapshot names WITHOUT a `driveFileId` (2026-10-01, found
 *  by the property test): a snapshot taken while the file waited in the upload
 *  backlog records no Drive id, and never will — it is a frozen state. The
 *  live state learning the id later proves the copy exists, not that the
 *  snapshot can find it; freed here, that snapshot would restore a card whose
 *  file reads "not uploaded yet" for ever, with the bytes sitting on Drive
 *  under an id nothing it holds can name. Snapshots unreadable: nothing is
 *  offered, the rule the sweep follows. */
export async function freeableAttachments(user: AppState): Promise<{ ids: string[]; bytes: number }> {
  const held = new Set(await heldAttachmentIds());
  let pinned: Set<string>;
  try { pinned = (await snapshotReferences(user.id)).withoutDriveId; }
  catch { return { ids: [], bytes: 0 }; }
  const seen = new Set<string>();
  const ids: string[] = [];
  let bytes = 0;
  for (const { att } of externalAttachments(user)) {
    const { id, driveFileId, bytes: size } = att.external;
    if (!driveFileId || !held.has(id) || seen.has(id) || pinned.has(id)) continue;
    seen.add(id);
    ids.push(id);
    bytes += size;
  }
  return { ids, bytes };
}

/** Frees them — those whose copy Drive confirms now; the others stay here and
 *  are counted in `kept`. Undone by opening the attachment, which downloads it
 *  again. From a click: a sign-in window may open. */
export async function freeUploadedAttachments(user: AppState): Promise<{ count: number; bytes: number; kept: number }> {
  const { ids } = await freeableAttachments(user);
  const sizes = new Map(externalAttachments(user).map(x => [x.att.external.id, x.att.external.bytes]));
  const proven = await copiesOnDrive(user, ids);
  let count = 0, bytes = 0, kept = 0;
  for (const id of ids) {
    if (!proven.has(id)) { kept++; continue; }
    try { await deleteAttachmentBlob(id); count++; bytes += sizes.get(id) ?? 0; }
    catch (e) { console.warn('[attachments] could not free ' + id, e); }
  }
  return { count, bytes, kept };
}

/** Which of `ids` Drive really holds, asked of it before this device's copy is
 *  deleted on the strength of that — as the recordings' verifyCopies
 *  (session/companionAudio.ts). A `driveFileId` only remembers an upload: the
 *  user may have emptied their Drive since, or connected another account, and
 *  the copy freed here was then the last one Cadence could read.
 *
 *  One listing of the folder; a file missing from it is asked for by its id,
 *  since the user may have moved it. Gone for certain, its id is dropped: the
 *  bytes are here, and the backlog sends them again. Anything short of an
 *  answer proves nothing and changes nothing. */
async function copiesOnDrive(user: AppState, ids: string[]): Promise<Set<string>> {
  const proven = new Set<string>();
  if (ids.length === 0) return proven;
  if (!drive.isDriveConnected() || isOffline()) return proven;
  const driveIds = new Map(externalAttachments(user).map(x => [x.att.external.id, x.att.external.driveFileId]));
  const listed = new Map<string, number>();
  try {
    const folder = await drive.findCompanionPath([ATTACHMENTS_DIR], true);
    for (const f of folder ? await drive.listCompanionChildren(folder, true) : []) listed.set(f.id, Number(f.size));
  } catch (e) {
    console.warn('[attachments] could not check the copies on Drive', e);
    return proven;
  }
  const gone = new Map<string, string>();
  await Promise.all(ids.map(id => inTurn(async () => {
    const driveFileId = driveIds.get(id);
    if (!driveFileId) return;
    try {
      const there = listed.get(driveFileId) ?? await drive.companionFileSize(driveFileId, false);
      if (there === 'gone') gone.set(id, driveFileId);
      else if (there >= ((await getAttachmentBlob(id))?.size ?? 0)) proven.add(id);
    } catch (e) { console.warn('[attachments] could not check ' + id + ' on Drive', e); }
  })));
  if (gone.size > 0) await sendAnew(gone).catch((e: unknown) => { console.warn('[attachments] could not queue the missing files', e); });
  return proven;
}

/** Drive no longer has these files, whose bytes are here: back in the backlog,
 *  which sends them under a new id. By external id, with the dead one. */
async function sendAnew(gone: Map<string, string>): Promise<void> {
  _pendingHint = true;
  await mutate(s => {
    for (const { attachments } of attachmentLists(s)) {
      for (const a of attachments) {
        if (a.type === 'file' && a.external?.driveFileId && gone.get(a.external.id) === a.external.driveFileId) delete a.external.driveFileId;
      }
    }
  });
  _saved = null;   // what was read before still names the dead ids
  void uploadPendingAttachments();
}

// ── Deleting, and the one journal this design needs ─────────────────────────

/** Marks an attachment's Drive file for deletion and tries straight away.
 *
 *  Recorded BEFORE trying: the attempt may fail, the tab may close, and after
 *  the attachment leaves the state nothing else remembers that a file out
 *  there is now pointless. Trying first and recording only on failure would
 *  lose exactly the cases that matter. */
export async function condemnAttachmentFile(att: Attachment | ResolvableFile, replacedBy?: string): Promise<void> {
  await condemnFiles([att], replacedBy);
}

/** The version that replaced a file still on its way to Drive: its copy there
 *  goes once this one is up, like any other edit's (newGroup). */
const _replacedMeanwhile = new Map<string, string>();

/** Several at once: all recorded first, for a single purge to take. */
async function condemnFiles(atts: Array<Attachment | ResolvableFile>, replacedBy?: string): Promise<void> {
  let any = false;
  for (const att of atts) {
    const external = 'external' in att ? att.external : undefined;
    if (external && !external.driveFileId && replacedBy && _uploading.has(external.id)) _replacedMeanwhile.set(external.id, replacedBy);
    if (!external?.driveFileId) continue;
    any = true;
    try { await condemnDriveFile(external.driveFileId, external.id, replacedBy); }
    catch (e) { console.warn('[attachments] could not record a file deletion', e); }
  }
  if (any) void purgeCondemnedFiles();
}

/** Deletes what is waiting to be deleted — on a schedule of its own, whenever
 *  Drive is reachable again.
 *
 *  Re-checks that nothing in the state points at the file before deleting it.
 *  That single check is what makes the order of writes irrelevant (record then
 *  mutate, or the reverse, both become safe) AND covers the case where a
 *  conflict resolution brought the attachment back between the condemnation
 *  and now.
 *
 *  And spares — without forgetting — every file a snapshot still names
 *  (2026-09-29). Until then the check stopped at the live state, which left one
 *  real way to gut a snapshot: free an attachment's local bytes (Storage →
 *  free space), then delete it. Its only copy was the Drive one, this deleted
 *  it, and restoring a snapshot from before handed back a card whose
 *  attachment existed nowhere. The row stays in the journal, so the file goes
 *  once the last snapshot naming it expires or is deleted.
 *
 *  Returns how many files are still waiting on DRIVE — the ones a snapshot
 *  holds are not: counted as pending, they would keep the token renewal asking
 *  for a token on every tap, for a month, to do nothing.
 *
 *  One at a time: each reads every snapshot (five whole libraries at most) and
 *  settles on its own list of files, so fifty deletions sent 1 275 requests
 *  for fifty files. Asked for during another, it goes over the list once more
 *  at its end. */
export function purgeCondemnedFiles(): Promise<number> {
  if (_purge) { _purgeAgain = true; return _purge; }
  _purge = (async () => {
    try {
      let left: number;
      do { _purgeAgain = false; left = await purgeOnce(); } while (_purgeAgain);
      return left;
    } finally { _purge = null; }
  })();
  return _purge;
}

let _purge: Promise<number> | null = null;
let _purgeAgain = false;

async function purgeOnce(): Promise<number> {
  let rows;
  try { rows = await condemnedFiles(); } catch { return 0; }
  if (!rows.length) return 0;

  const named = (state: AppState) => new Set(
    externalAttachments(state)
      .map(x => x.att.external.driveFileId)
      .filter((id): id is string => !!id),
  );
  let seen = appState.value;
  let live = named(seen);
  let held: SnapshotReferences;
  try { held = await snapshotReferences(appState.value.id); }
  catch (e) {
    // Same rule as the local sweep: unable to read the net, delete nothing.
    console.warn('[attachments] skipping the Drive purge — snapshots unreadable', e);
    return rows.length;
  }

  // Edits whose new version has not reached Drive yet. Until it has, the old
  // copy is the only one any OTHER device can fetch — and, should this device
  // never manage the upload (lost, wiped), the only one left anywhere. An
  // online edit used to lose that race: the condemnation purged at once while
  // the new version was still on its way up (found 2026-10-01).
  const notYetUp = new Set(
    externalAttachments(appState.value).filter(x => !x.att.external.driveFileId).map(x => x.att.external.id),
  );
  const due: typeof rows = [];
  for (const row of rows) {
    if (live.has(row.driveFileId)) { await forgetCondemned(row.driveFileId); continue; }
    if (row.replacedBy && notYetUp.has(row.replacedBy)) continue;
    // Either id will do: a snapshot taken before the upload finished names
    // the attachment but not yet its Drive file.
    if (held.driveFileIds.has(row.driveFileId) || held.ids.has(row.attachmentId)) continue;
    due.push(row);
  }
  if (!due.length) return 0;
  if (!drive.isDriveConnected() || !drive.hasDriveToken()) return due.length;

  let left = 0;
  for (const row of due) {
    // Asked again when the library has changed since: a copy taken from Drive
    // during a long purge brings back what is still on the list.
    if (appState.value !== seen) { seen = appState.value; live = named(seen); }
    if (live.has(row.driveFileId)) { await forgetCondemned(row.driveFileId); continue; }
    // To the user's Drive trash, never deleted outright (2026-10-01). The
    // snapshots that hold a file back above are THIS device's: another
    // device's snapshot may still name it, and nothing here can know. Trashed,
    // it stays readable for thirty days — the span a snapshot lives — and
    // reuploadResurrected can bring it back.
    // Best-effort, like every companion deletion: a file that cannot be
    // removed right now stays an orphan in the user's own Drive, visible and
    // deletable by them — a far better failure than blocking anything here.
    if (await drive.trashCompanionFile(row.driveFileId, false)) await forgetCondemned(row.driveFileId);
    else left++;
  }
  return left;
}

interface SnapshotReferences {
  ids: Set<string>;
  driveFileIds: Set<string>;
  /** Named by some snapshot that records no Drive copy: for that snapshot the
   *  local bytes are the only way back. */
  withoutDriveId: Set<string>;
}

/** Every external attachment `userId`'s snapshots name, by both of its ids.
 *  Throws when the snapshots cannot be read; the callers then delete nothing. */
async function snapshotReferences(userId: string): Promise<SnapshotReferences> {
  const ids = new Set<string>();
  const driveFileIds = new Set<string>();
  const withoutDriveId = new Set<string>();
  for await (const state of snapshotStates(userId)) {
    for (const { att } of externalAttachments(state)) {
      ids.add(att.external.id);
      if (att.external.driveFileId) driveFileIds.add(att.external.driveFileId);
      else withoutDriveId.add(att.external.id);
    }
  }
  return { ids, driveFileIds, withoutDriveId };
}

/** Drops bytes this device holds for attachments nothing points at any more.
 *
 *  Safe in a way the Drive sweep is not: a local row can only have been
 *  written by THIS device, and the state carries the reference before the
 *  write even finishes — so "unreferenced here" is the truth, not a guess
 *  about what another device may be doing.
 *
 *  Snapshots count as references. They hold a STATE, not the bytes, so
 *  restoring one that names an id this swept away would hand back a card whose
 *  attachment is dead — and the snapshots are the app's only safety net. */
export async function sweepLocalAttachments(): Promise<number> {
  const referenced = new Set(externalAttachments(appState.value).map(x => x.att.external.id));
  try {
    // The strict reader, since 2026-09-29. The catch below never fired before:
    // listSnapshots and getSnapshotState answer a failure with an empty list
    // and a null, so an unreadable snapshot store read as "no snapshot" and
    // the sweep went ahead.
    for (const id of (await snapshotReferences(appState.value.id)).ids) referenced.add(id);
  } catch (e) {
    // Could not read the snapshots: delete nothing rather than risk gutting
    // one. An unused blob costs space; a broken snapshot costs the net.
    console.warn('[attachments] skipping the local sweep — snapshots unreadable', e);
    return 0;
  }
  let dropped = 0;
  for (const id of await heldAttachmentIds()) {
    // Filed away at last: it is the state's business now, not the reservation's.
    if (referenced.has(id)) { _unfiled.delete(id); continue; }
    // Written a moment ago by an externalisation whose mutate has not landed
    // yet — see _unfiled. Unreferenced, and not an orphan.
    if (_unfiled.has(id)) continue;
    try { await deleteAttachmentBlob(id); dropped++; } catch { /* next boot */ }
  }
  return dropped;
}

// ── Wiring it all to the app's lifecycle ────────────────────────────────────

/** Whether something is waiting for Drive. A hint, kept in memory because
 *  `DrivePendingWork.pending` must answer synchronously and the truth lives in
 *  IndexedDB: set whenever work is created or fails, cleared when a pass
 *  finds nothing left. Wrong in the harmless direction — a stale `true` costs
 *  one pass that finds nothing. */
let _pendingHint = false;
let _wired = false;

/** Called once per user, from the same place as initAttachmentDbForUser.
 *
 *  Three jobs, none of them interactive: resume uploads when a token comes
 *  back, delete what was condemned while offline, and drop local bytes nothing
 *  points at any more. The sweep waits for boot's work with Drive and then a
 *  quiet moment (bootSettled.ts's afterBootIdle): what is "pointed at" is only
 *  known once a newer copy from Drive has been applied or not, and it reads
 *  every snapshot, which is not for the moment the app is being drawn. */
export function initAttachmentSync(): void {
  _pendingHint = true;   // until a pass proves otherwise
  if (!_wired) {
    _wired = true;
    void afterBootIdle().then(() => refreshAttachmentBacklog());
    drive.registerDrivePendingWork({
      pending: () => _pendingHint,
      resume: () => { void runPendingAttachmentWork(); },
    });
    // Until 2026-10-01 the backlog only moved at the next launch or the next
    // token renewal: a file attached or edited offline sat on this device
    // alone, however soon the network came back. Both passes are
    // non-interactive, so without a token they simply wait as before.
    const resume = () => {
      if (_pendingHint && drive.isDriveConnected() && drive.hasDriveToken()) void runPendingAttachmentWork();
    };
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resume(); });
  }
  void afterBootIdle().then(() => expireSnapshotsThenCollect(true));
  // Not only at boot: a tab or an installed app can stay open for weeks, and
  // a snapshot must be gone a month after it was taken, not a month after the
  // last launch. Hourly is plenty for a thirty-day limit, and costs one key
  // listing when nothing has expired.
  _expiryTimer ??= setInterval(() => { void expireSnapshotsThenCollect(false); }, 60 * 60 * 1000);
}

let _expiryTimer: ReturnType<typeof setInterval> | null = null;

/** Snapshots expire first, and here, because what they release is what the
 *  two passes after them are waiting on: the local bytes and the condemned
 *  Drive files only an expired snapshot still named. Here is also the only
 *  kind of place it may run — a user opened, never the recovery screen.
 *
 *  `always`: at boot the two passes run regardless, as they always have. On
 *  the hourly tick only when something expired — otherwise nothing changed
 *  that they could act on, and the sweep reads every snapshot. */
async function expireSnapshotsThenCollect(always: boolean): Promise<void> {
  try {
    const expired = await pruneExpiredSnapshots(appState.value.id);
    if (!always && expired === 0) return;
    void runPendingAttachmentWork();
    void sweepLocalAttachments().then(n => {
      if (n) console.info(`[attachments] freed ${n} local file(s) nothing referenced any more`);
    }).catch(() => {});
  } catch { /* next tick, or next launch */ }
}

async function runPendingAttachmentWork(): Promise<void> {
  try {
    const { failed } = await uploadPendingAttachments();
    const waiting = await purgeCondemnedFiles();
    const { ids } = await pendingAttachmentUploads(appState.value);
    _pendingHint = failed > 0 || ids.length > 0 || waiting > 0;
  } catch {
    _pendingHint = true;
  }
}

/** After a conflict: brings back to Drive the files that the decision
 *  resurrected, whichever side it kept. This device's own deletion goes to the
 *  trash at once, before it is synced: Drive's copy chosen, the attachment was
 *  back in the library and its file still in the trash, readable for the
 *  thirty days Google keeps it (2026-12-28).
 *
 *  The case (measured 2026-10-01 against the real Drive): device A removes an
 *  attachment, which condemns and deletes its Drive file; device B, still on
 *  the older state, keeps its own side of the conflict. The attachment is back
 *  in the library, pointing at a Drive file that no longer exists — B can open
 *  it from its local copy, every other device reads "missing from Drive".
 *
 *  Only the attachments the discarded state no longer had are looked at:
 *  those are the ones another device can have deleted, and asking Drive about
 *  every file of the library after every conflict would be a request per
 *  attachment for nothing. One that is gone is first taken back out of the
 *  trash, where the purge has put it since 2026-10-01 — same id, so nothing
 *  else changes, and it works whether or not this device holds the bytes.
 *  Deleted for good and its bytes HERE: sent again under a new Drive id. Bytes
 *  not here either: cannot be helped.
 *  Drive unreachable: nothing is concluded, nothing is touched. */
export async function reuploadResurrected(discarded: AppState): Promise<number> {
  const there = new Set(externalAttachments(discarded).map(x => x.att.external.id));
  const candidates = externalAttachments(appState.value)
    .filter(x => x.att.external.driveFileId && !there.has(x.att.external.id));
  if (candidates.length === 0) return 0;
  const held = new Set(await heldAttachmentIds());
  const resend = new Set<string>();
  let untrashed = 0;
  for (const { att } of candidates) {
    let size: number | 'gone';
    try { size = await drive.companionFileSize(att.external.driveFileId!, false); }
    catch { return untrashed; }
    if (size !== 'gone') continue;
    if (await drive.untrashCompanionFile(att.external.driveFileId!, false)) { untrashed++; continue; }
    if (held.has(att.external.id)) resend.add(att.external.id);
  }
  if (resend.size === 0) return untrashed;
  await mutate(s => {
    for (const { attachments } of attachmentLists(s)) {
      for (const a of attachments) {
        if (a.type === 'file' && a.external && resend.has(a.external.id)) delete a.external.driveFileId;
      }
    }
  });
  _saved = null;   // what was read before still names the dead ids
  for (const id of resend) {
    try { await uploadAttachment(id, false); }
    catch (e) { _pendingHint = true; console.warn('[attachments] re-upload of ' + id + ' left in the backlog', e); }
  }
  return untrashed + resend.size;
}

/** Sends a freshly attached file up, without ever raising a token window: this
 *  runs off the back of an attachment being added, not of a button that asked
 *  for Drive. A failure just leaves it in the backlog. */
export function uploadAttachmentSoon(att: Attachment): void {
  uploadAttachmentsSoon([att]);
}

/** The same for several: one run of uploads, counted as one. */
function uploadAttachmentsSoon(atts: Attachment[]): void {
  const ids = atts.flatMap(a => a.type === 'file' && a.external && !a.external.driveFileId ? [a.external.id] : []);
  if (ids.length === 0) return;
  void sendAll(ids, false).then(({ failed, outcome }) => {
    if (failed > 0) _pendingHint = true;
    // No token: it waits for a click (red, said as such); else a failure. When
    // all went, what was said of the others still waiting stands.
    void refreshAttachmentBacklog(failed > 0 ? outcome : undefined);
  });
  // Counted at once: the file waits from the moment it is attached.
  void refreshAttachmentBacklog();
}

/** Condemns the Drive copies of everything hanging off `cards` (or any
 *  lists: a deck or a folder being deleted), for a whole card being deleted.
 *  Same act as removing one attachment, in bulk.
 *
 *  Nothing local is dropped here either — the sweep owns that, because it is
 *  the only thing that counts a snapshot as a reference. */
export async function condemnCardAttachments(cards: Iterable<Card | AttachmentList>): Promise<void> {
  await condemnFiles(externalFilesIn(asLists(cards)).map(x => x.att));
}

// There is deliberately no "forget this attachment's bytes" any more. It
// existed, and it was wrong: deleting an attachment dropped its local row at
// once, stepping straight over the protection sweepLocalAttachments is built
// on — a snapshot taken before the deletion still names those bytes, and
// restoring it has to give the file back. One owner for local deletion, and it
// is the one that reads the snapshots.

/** Local copy of utils' base64ToBlob, kept private here so this module does not
 *  drag the whole utils surface into the places that only resolve attachments. */
function base64ToBlobLocal(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
  return new Blob([arr], { type: mimeType });
}
