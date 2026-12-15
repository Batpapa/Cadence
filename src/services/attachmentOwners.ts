import type { AppState, Attachment, Card } from '../types';

// ── What holds attachments ───────────────────────────────────────────────────
// A card's content, until 2026-12-15; a deck and a folder as well since (their
// « Pièces jointes », the user: notes became attachments, and a repertoire wants its
// files beside its notes).
//
// Every walk over "the library's attachments" goes through attachmentLists, or
// it misses the decks' and the folders'. And a file whose owner a walk misses
// is an orphan to it: the local sweep drops its bytes, the Drive sweep offers
// its file to the bin, a backup leaves it out. So no walk of its own over
// `cards` for attachments, anywhere.

export type AttachmentOwnerKind = 'card' | 'deck' | 'folder';

/** Who a list of attachments hangs on. */
export interface AttachmentOwner {
  kind: AttachmentOwnerKind;
  id: string;
  /** Its name, for a message about a file the user has to go and find. */
  name: string;
}

/** One owner's attachments — the state's own array, written in place. */
export interface AttachmentList {
  owner: AttachmentOwner;
  attachments: Attachment[];
}

/** The lists of some cards alone: an export of cards, a package. */
export function cardLists(cards: Iterable<Card>): AttachmentList[] {
  const out: AttachmentList[] = [];
  for (const card of cards) {
    out.push({ owner: { kind: 'card', id: card.id, name: card.name }, attachments: card.content?.attachments ?? [] });
  }
  return out;
}

/** Every list of a state: the cards', then the decks', then the folders'.
 *  Each owner is named by its KEY in the state, which is what attachmentListOf
 *  looks it up by — the anchored writes found their card that way before
 *  decks had lists, and must go on finding it. */
export function attachmentLists(state: Pick<AppState, 'cards' | 'decks' | 'folders'>): AttachmentList[] {
  const out: AttachmentList[] = [];
  for (const [id, card] of Object.entries(state.cards ?? {})) {
    out.push({ owner: { kind: 'card', id, name: card.name }, attachments: card.content?.attachments ?? [] });
  }
  for (const [id, deck] of Object.entries(state.decks ?? {})) {
    if (deck.attachments) out.push({ owner: { kind: 'deck', id, name: deck.name }, attachments: deck.attachments });
  }
  for (const [id, folder] of Object.entries(state.folders ?? {})) {
    if (folder.attachments) out.push({ owner: { kind: 'folder', id, name: folder.name }, attachments: folder.attachments });
  }
  return out;
}

/** One owner's list in a state, for a write anchored on it — undefined when
 *  the owner, or its list, is gone. */
export function attachmentListOf(
  state: Pick<AppState, 'cards' | 'decks' | 'folders'>, owner: Pick<AttachmentOwner, 'kind' | 'id'>,
): Attachment[] | undefined {
  switch (owner.kind) {
    case 'card': return state.cards?.[owner.id]?.content?.attachments;
    case 'deck': return state.decks?.[owner.id]?.attachments;
    case 'folder': return state.folders?.[owner.id]?.attachments;
  }
}

/** An owner as one string, to key a map by. */
export function ownerKey(owner: Pick<AttachmentOwner, 'kind' | 'id'>): string {
  return owner.kind + ':' + owner.id;
}

/** Lists, or cards taken as theirs: what the export walks accept. */
export function asLists(items: Iterable<AttachmentList | Card>): AttachmentList[] {
  const out: AttachmentList[] = [];
  for (const item of items) out.push('owner' in item ? item : cardLists([item])[0]!);
  return out;
}
