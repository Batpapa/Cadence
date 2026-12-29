import type { Attachment } from '../types';
import { generateId } from '../utils';
import { attachmentLists } from './attachmentOwners';
import type { AppState } from '../types';

// ── Every attachment's own id (2026-12-15) ───────────────────────────────────
// `itemId` (types.ts, ItemIdentity): what a merge of shared packages will
// match attachments by. A link takes the id it already had; anything else
// without one — everything stored before, what an older bundle adds, what a
// path of this code adds without drawing one — gets one DERIVED from its
// owner's id at the next commit: `<owner id>:a<n>`, n past the highest one
// the list holds — never the smallest free one, which would hand a deleted
// attachment's id to a later one (the review, 2026-12-15).
//
// Derived and not drawn at random, because every device settles its own copy
// of the state: drawn, the same attachment would get a different id on each,
// and the Drive's comparison would see a conflict in every one. Derived, the
// same state gives the same ids everywhere.
//
// Derived ids are unique within their owner, and so across a library; NOT
// across libraries: a card shared before this date has the same id in both,
// and its attachments may then share derived ids without being the same. A
// merge must compare more than the id for those (chantier notes, 2026-12-15).

/** A fresh id, for an attachment this code creates. */
export function newItemId(): string {
  return generateId();
}

/** Where `att` stands in `list` now, whatever position it was opened at: a
 *  viewer or a question stays open while a Drive pull may take out or reorder
 *  what is under it, and a position kept from before would then write into
 *  another file (2026-12-29). By its id; at `i` for one that has none yet (a
 *  list not settled). -1: gone. */
export function placeOf(list: Attachment[] | undefined, att: Pick<Attachment, 'itemId'>, i: number): number {
  if (!list) return -1;
  return att.itemId ? list.findIndex(a => a.itemId === att.itemId) : i < list.length ? i : -1;
}

/** Gives every attachment of `list` an id, in place: kept when it has one not
 *  already taken in the list, a link's own `id` otherwise, else derived. A
 *  repeated id — a copy made by hand, a file pasted twice — is the second
 *  one's to give up. Changes nothing on a list already settled. */
export function settleAttachmentIds(list: Attachment[], ownerId: string): void {
  const taken = new Set<string>();
  const missing: Attachment[] = [];
  for (const att of list) {
    const own = typeof att.itemId === 'string' && att.itemId ? att.itemId : null;
    if (own && !taken.has(own)) { taken.add(own); continue; }
    missing.push(att);
  }
  if (missing.length === 0) return;
  const prefix = ownerId + ':a';
  let n = 0;
  for (const id of taken) {
    if (id.startsWith(prefix)) { const k = Number(id.slice(prefix.length)); if (Number.isInteger(k) && k >= n) n = k + 1; }
  }
  for (const att of missing) {
    if (att.type === 'embed' && typeof att.id === 'string' && att.id && !taken.has(att.id)) {
      att.itemId = att.id;
    } else {
      while (taken.has(prefix + n)) n++;
      att.itemId = prefix + n++;
    }
    taken.add(att.itemId);
  }
}

/** Every list of a state settled (the V12 → V13 step, and every commit). */
export function settleAllAttachmentIds(state: Pick<AppState, 'cards' | 'decks' | 'folders'>): void {
  for (const { owner, attachments } of attachmentLists(state)) settleAttachmentIds(attachments, owner.id);
}
