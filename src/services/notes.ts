import type { Attachment, FileAttachment, FileEntry } from '../types';
import { decodeAbc, isAbcFile } from './abcService';
import { arrayBufferToBase64 } from './fileTransfer';

// ── Notes are text attachments (2026-12-15) ──────────────────────────────────
// A card, a deck and a folder each had one text of notes. A note is now a text
// file in their « Pièces jointes » — markdown or plain — shown unfolded where it
// stands, or folded like any other attachment (the user's design: one list,
// one way to reorder, rename and delete, and the editor every text file
// already had).
//
// Why a file rather than a new kind of attachment: a bundle from before
// 2026-12-06 reads the state as it is, neither stopped by the forced update
// nor by the Drive's format. It knows nothing but files, links and cards, and
// draws anything else as a link with no address. A `.md` it shows, opens and
// edits like any file — nothing of the note is lost on it.
//
// The single text of before: the V12 → V13 step makes it the first attachment,
// « Notes.md », unfolded. `content.notes` stays, always empty, for those same
// bundles, which call `.trim()` on it; what one of them writes there all the
// same is taken back at the next commit as one more note, first in the list.

/** The name of a note made by the « Note » entry, and of the one the single
 *  text of before becomes — the same word in English and French, so that
 *  every device settling its copy names it alike. */
export const NEW_NOTE_NAME = 'Note';
const MIGRATED_NOTE_NAME = 'Notes';

/** Whether an attachment is a note: a text file, markdown or plain, that is
 *  not a score and not something the app builds itself. */
export function isNote(att: Attachment): att is FileAttachment {
  if (att.type !== 'file' || att.generatedBy || isAbcFile(att)) return false;
  return isNoteEntry(att);
}

/** The same test on a bare entry (a viewer's). */
export function isNoteEntry(entry: Pick<FileEntry, 'name' | 'mimeType'>): boolean {
  if (isAbcFile(entry)) return false;
  const name = entry.name.toLowerCase();
  return entry.mimeType === 'text/markdown' || entry.mimeType === 'text/plain'
    || name.endsWith('.md') || name.endsWith('.txt');
}

/** Markdown, rendered; anything else a note may be is plain text. */
export function isMarkdownNote(entry: Pick<FileEntry, 'name' | 'mimeType'>): boolean {
  return entry.mimeType === 'text/markdown' || entry.name.toLowerCase().endsWith('.md');
}

/** Unpinned or not (`collapsed`: a fold at first, a pin since the same day,
 *  the user's — pinned, a note's text shows at the top of its card, deck or
 *  folder). Written both ways by this code; ABSENT reads as unpinned — every
 *  text file attached before notes existed, and what an older bundle
 *  attaches, which must look as it always did. The one reader of the flag. */
export function isCollapsed(att: FileAttachment): boolean {
  return att.collapsed !== false;
}

/** A note's text, from bytes in hand (a note outside the blob has to come
 *  down first: attachmentStore's hydratedEntry). */
export function noteText(entry: Pick<FileEntry, 'data'>): string {
  return entry.data ? decodeAbc(entry as FileEntry) : '';
}

/** A new markdown note. */
export function noteFile(text: string, name: string, collapsed: boolean, itemId?: string): FileAttachment {
  return {
    type: 'file', name: name + '.md', mimeType: 'text/markdown',
    // Chunked (fileTransfer.ts): a long note spread into one call, as
    // encodeAbc does, would run past the engine's argument limit.
    data: text ? arrayBufferToBase64(new TextEncoder().encode(text).buffer as ArrayBuffer) : '', collapsed,
    ...(itemId ? { itemId } : {}),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One holder's single text of notes taken into its list, in place: a card's
 *  `content`, a deck, a folder. `keepText`: a card keeps the field, empty,
 *  for older bundles; a deck or a folder loses it. Also drops `noteList`, the
 *  shape notes had for a few hours on a development server only. */
export function takeTextNotes(holder: Record<string, unknown>, keepText: boolean): void {
  const text = holder['notes'];
  if (typeof text === 'string' && text.trim()) {
    const list = Array.isArray(holder['attachments']) ? holder['attachments'] as Attachment[] : [];
    holder['attachments'] = [noteFile(text, MIGRATED_NOTE_NAME, false), ...list];
  }
  if (keepText) holder['notes'] = ''; else delete holder['notes'];
  delete holder['noteList'];
}

/** Every card's, deck's and folder's single text taken in: the V12 → V13 step
 *  (migration.ts), and every commit for what older bundles still write
 *  (stateNormalise.ts). Ids follow at the same commit (attachmentIds.ts),
 *  derived — the same on every device. */
export function takeAllTextNotes(s: Record<string, unknown>): void {
  const each = (key: string) => Object.values(isRecord(s[key]) ? s[key] : {});
  for (const card of each('cards')) {
    if (isRecord(card) && isRecord(card['content'])) takeTextNotes(card['content'], true);
  }
  for (const deck of each('decks')) if (isRecord(deck)) takeTextNotes(deck, false);
  for (const folder of each('folders')) if (isRecord(folder)) takeTextNotes(folder, false);
}

/** Whether a list has pinned notes — unfolded, shown at the top of their
 *  card, deck or folder (2026-12-15, the user: a pin, more than a fold). */
export function hasPinnedNotes(list: readonly Attachment[] | undefined): boolean {
  return (list ?? []).some(a => isNote(a) && !isCollapsed(a));
}
