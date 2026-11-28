import type { AppState, Attachment, FileAttachment, TranscribedVersion } from '../types';
import { appState, mutate, navigate } from '../store';
import { decodeAbc, encodeAbc, isAbcFile, splitAbcTunes, abcVersionNumber, maxVersionNumber } from '../services/abcService';
import { hydratedEntry, condemnAttachmentFile } from '../services/attachmentStore';
import { updateCardFile } from '../services/cardFiles';
import { transcriptionOffered } from '../services/extensions';
import { currentAbc, retitled, transcriptionModuleOf, type TranscriptionRecord } from './model';

// ── A transcription and the cards it went to (2026-11-28, the user) ─────────
// A version of a card's ABC file made from a transcription carries a mark
// (Attachment.transcribed): which transcription, its `X:` number, and a
// fingerprint of the text written. From it:
//   - the transcription lists where it was added ("Added to"), and for each,
//     whether the card's version is the transcription as it is now, as it was
//     added (the transcription corrected since — it may replace it), or edited
//     on the card (then only added again, as a new version: the card's edit is
//     never written over);
//   - the score's viewer, on a card, leads back to the transcription of the
//     version it shows.
// Nothing is followed automatically either way: the card's copy is the card's.
// Before 2026-11-28 the two knew nothing of each other, by choice (the user):
// a corrected transcription added again made a second file.

/** A version's text as compared: its `X:` line out (its place in the file,
 *  not its content), the line ends and the spaces closing a line as typed. */
function comparable(block: string): string {
  return block.replace(/\r/g, '').split('\n')
    .filter(l => !/^X:/.test(l))
    .map(l => l.replace(/[ \t]+$/, ''))
    .join('\n').trim();
}

/** The fingerprint of a version's text (cyrb53): equal for the same text, as
 *  compared. Not a secret, not a proof — only whether it changed. */
export function abcSum(block: string): string {
  const s = comparable(block);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The first `T:` of a block, or null. */
function titleOf(block: string): string | null {
  const m = /^T:[ \t]*(.*)$/m.exec(block);
  return m ? m[1]!.trim() : null;
}

/** The transcription as a card's version: titled `title` where its title is
 *  still the transcription's name (retitled), with an `X:` line. */
export function versionText(record: TranscriptionRecord, title: string): string {
  const abc = retitled(currentAbc(record), record.name, title);
  return abcVersionNumber(abc) === null ? `X: 1\n${abc}` : abc;
}

/** The mark of `text` — a version just written from `record`. */
export function markOf(record: TranscriptionRecord, text: string): TranscribedVersion {
  return { transcriptionId: record.id, x: abcVersionNumber(text) ?? 1, sum: abcSum(text) };
}

/** A version of a card's file that came from a transcription. */
export interface Placement {
  cardId: string;
  cardName: string;
  /** The file's place among the card's attachments — checked again, with its
   *  name, before anything is written there. */
  index: number;
  fileName: string;
  mark: TranscribedVersion;
}

/** Where transcription `id` went: every marked version, in the cards' order.
 *  From the marks alone, nothing read — a version deleted since is pruned
 *  with its mark (cardFiles.ts). */
export function placementsOf(user: Pick<AppState, 'cards'>, id: string): Placement[] {
  const out: Placement[] = [];
  for (const card of Object.values(user.cards)) {
    card.content.attachments.forEach((a, index) => {
      if (a.type !== 'file') return;
      for (const mark of a.transcribed ?? []) {
        if (mark.transcriptionId === id) out.push({ cardId: card.id, cardName: card.name, index, fileName: a.name, mark });
      }
    });
  }
  return out;
}

/** The card's file of a placement, if it is still that file. */
export function placementFile(p: Placement): FileAttachment | null {
  const a = appState.value.cards[p.cardId]?.content.attachments[p.index];
  return a?.type === 'file' && a.name === p.fileName && isAbcFile(a) ? a : null;
}

/** A file's text: as stored, or read in from where its bytes are. Throws when
 *  they cannot be had (offline, say). */
async function textOf(a: FileAttachment, interactive: boolean): Promise<string> {
  return decodeAbc(a.external ? await hydratedEntry(a, interactive) : a);
}

/** Where a placement's version stands against the transcription:
 *  `current` — it is the transcription as it is now;
 *  `untouched` — as it was added, the transcription corrected since;
 *  `edited` — changed on the card since it was added;
 *  `gone` — not there any more (the file renamed, moved or removed). */
export type PlacementState = 'current' | 'untouched' | 'edited' | 'gone';

export interface PlacementRead {
  state: PlacementState;
  /** The version's position in its file (splitAbcTunes), to open it on. */
  version: number;
  /** How many versions the file has. */
  count: number;
}

/** The version of `x` in `blocks`, or -1. */
const blockOf = (blocks: string[], x: number): number => blocks.findIndex(b => abcVersionNumber(b) === x);

/** Reads a placement's version and says where it stands. Throws when the
 *  file's bytes cannot be had. */
export async function readPlacement(record: TranscriptionRecord, p: Placement, interactive = false): Promise<PlacementRead> {
  const file = placementFile(p);
  if (!file) return { state: 'gone', version: -1, count: 0 };
  const blocks = splitAbcTunes(await textOf(file, interactive));
  const version = blockOf(blocks, p.mark.x);
  const count = blocks.length;
  if (version < 0) return { state: 'gone', version, count };
  return { state: stateOf(record, blocks[version]!, p.mark), version, count };
}

/** Where a card's version `block`, marked `mark`, stands against the
 *  transcription as it is now — compared under the version's own title, the
 *  one it was given on the card. */
export function stateOf(record: TranscriptionRecord, block: string, mark: TranscribedVersion): Exclude<PlacementState, 'gone'> {
  const sum = abcSum(block);
  if (sum === abcSum(versionText(record, titleOf(block) ?? record.name))) return 'current';
  return sum === mark.sum ? 'untouched' : 'edited';
}

/** The file's text with block `i` replaced by `text`, under its own `X:`
 *  line, the blank lines after it kept. */
export function withBlock(blocks: string[], i: number, text: string): string {
  const old = blocks[i]!;
  const xLine = old.split('\n')[0]!;
  const trailing = /\s*$/.exec(old)![0];
  const body = text.split('\n').filter(l => !/^X:/.test(l)).join('\n').trimEnd();
  const next = blocks.slice();
  next[i] = `${xLine}\n${body}${trailing}`;
  return next.join('\n');
}

/** Writes `text` as the file's content and the mark of version `x` — added,
 *  or its fingerprint renewed. */
async function write(p: Placement, text: string, x: number, sum: string): Promise<void> {
  await updateCardFile(p.cardId, p.index, encodeAbc(text));
  await mutate(s => {
    const a = s.cards[p.cardId]?.content.attachments[p.index];
    if (a?.type !== 'file' || a.name !== p.fileName) return;
    const marks = (a.transcribed ?? []).filter(m => !(m.transcriptionId === p.mark.transcriptionId && m.x === x));
    a.transcribed = [...marks, { transcriptionId: p.mark.transcriptionId, x, sum }];
  });
}

/** The card's version replaced by the transcription as it is now — only while
 *  it is still as it was added (read again here: it may have been edited
 *  meanwhile). False when it no longer is, nothing written. */
export async function replaceVersion(record: TranscriptionRecord, p: Placement): Promise<boolean> {
  const file = placementFile(p);
  if (!file) return false;
  const blocks = splitAbcTunes(await textOf(file, true));
  const i = blockOf(blocks, p.mark.x);
  if (i < 0 || abcSum(blocks[i]!) !== p.mark.sum) return false;
  const text = versionText(record, titleOf(blocks[i]!) ?? record.name);
  const next = withBlock(blocks, i, text);
  await write(p, next, p.mark.x, abcSum(text));
  return true;
}

/** The transcription as it is now, added to the placement's file as a new
 *  version — after the others, numbered past the highest, titled as the
 *  placement's version. Its position in the file, to open it on; -1 when the
 *  file is no longer there. */
export async function addVersion(record: TranscriptionRecord, p: Placement): Promise<number> {
  const file = placementFile(p);
  if (!file) return -1;
  const blocks = splitAbcTunes(await textOf(file, true));
  const at = blockOf(blocks, p.mark.x);
  const text = versionText(record, (at >= 0 ? titleOf(blocks[at]!) : null) ?? record.name);
  const added = withVersion(blocks, text);
  await write(p, added.text, added.x, abcSum(text));
  return added.index;
}

/** The placement's version taken off the card (2026-11-28, the user: from
 *  "Added to" too): out of its file as the score viewer's bin takes one out —
 *  the ★ cleared when it was on it, moved down one when after — or, when it
 *  was the file's only version, the file itself, as the card's own bin removes
 *  one. What went; null when the file or the version is no longer there. */
export async function removePlacement(p: Placement): Promise<'version' | 'file' | null> {
  const file = placementFile(p);
  if (!file) return null;
  const blocks = splitAbcTunes(await textOf(file, true));
  const i = blockOf(blocks, p.mark.x);
  if (i < 0) return null;
  const same = (a: Attachment | undefined): a is FileAttachment => a?.type === 'file' && a.name === p.fileName;
  if (blocks.length <= 1) {
    const gone: { att?: FileAttachment } = {};
    await mutate(s => {
      const atts = s.cards[p.cardId]?.content.attachments;
      const a = atts?.[p.index];
      if (!atts || !same(a)) return;
      gone.att = a;
      atts.splice(p.index, 1);
    });
    if (!gone.att) return null;
    // Its Drive copy condemned, its bytes here left to the sweep — as the
    // card's own removal (views/card.tsx).
    condemnAttachmentFile(gone.att).catch(() => {});
    return 'file';
  }
  const next = blocks.slice();
  next.splice(i, 1);
  // The mark goes with its version (cardFiles.ts's keepLiveMarks).
  await updateCardFile(p.cardId, p.index, encodeAbc(next.join('\n')));
  await mutate(s => {
    const a = s.cards[p.cardId]?.content.attachments[p.index];
    if (!same(a) || a.preferredIndex === undefined || a.preferredIndex < i) return;
    if (a.preferredIndex === i) delete a.preferredIndex; else a.preferredIndex -= 1;
  });
  return 'version';
}

/** The file's text with `text` added as its last version, numbered past the
 *  highest; that number and the version's position. */
export function withVersion(blocks: string[], text: string): { text: string; x: number; index: number } {
  const x = maxVersionNumber(blocks) + 1;
  const body = text.split('\n').filter(l => !/^X:/.test(l)).join('\n').trimEnd();
  const last = blocks.length - 1;
  const next = blocks.slice();
  // A blank line between the versions, as the viewer leaves them.
  if (last >= 0 && !/\n\s*$/.test(next[last]!)) next[last] = `${next[last]}\n`;
  next.push(`X: ${x}\n${body}`);
  return { text: next.join('\n'), x, index: next.length - 1 };
}

/** A placement's identity — the transcription's "Added to" row, ringed when
 *  the transcription is reached from it (Route's `target`). */
export function placementKey(cardId: string, index: number, x: number): string {
  return `${cardId}:${index}:${x}`;
}

/** The transcription a card's version came from, to go to — null when the
 *  version carries no mark, when its transcription is not in this user's data
 *  (deleted, or a card received from someone else) or the module is off.
 *  `at`: the card's file it is read from — its "Added to" row ringed on
 *  arrival, and the card's row (`from`) lit on the way back (navOrigin.ts). */
export function transcriptionOfVersion(
  a: FileAttachment, block: string, at?: { cardId: string; index: number; from?: string },
): (() => void) | null {
  const x = abcVersionNumber(block);
  if (x === null || !transcriptionOffered()) return null;
  const mark = a.transcribed?.find(m => m.x === x);
  if (!mark || !transcriptionModuleOf(appState.value)?.transcriptions[mark.transcriptionId]) return null;
  return () => navigate(
    { view: 'transcriptions', id: mark.transcriptionId, ...(at ? { target: placementKey(at.cardId, at.index, x) } : {}) },
    at?.from,
  );
}
