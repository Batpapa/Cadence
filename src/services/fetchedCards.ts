import type { AppState, Card } from '../types';
import { addCardsToDecks } from './deckService';
import { mutateWithRule } from './attachmentStore';

// ── Cards just fetched, written to the library ───────────────────────────────
// Every import from an online source fetches first and writes once, at the end,
// after asking for the decks (feedback of 2026-09-06, and all or nothing since
// 2026-11-06). Between the two the library moves on: a batch takes minutes, and
// the same one started twice — its dialog closed, taken for a cancel, then
// opened again — wrote every tune twice, each with its own progress
// (2026-12-28). So what the library already holds is looked up here, in the
// write itself, and never taken from a list made when the fetch started.

/** Puts `fetched` in the library and files them in `deckIds`, with the cards of
 *  `owned` (already there, by id). A card whose externalId the library already
 *  holds is not added again: the one it holds is filed in its place.
 *
 *  Returns the id each fetched card has in the library — its own when it was
 *  added, the other's when not: a set points at its tunes by that id. */
export function addOrLinkCards(
  s: AppState, fetched: Card[], deckIds: Iterable<string>, owned: Iterable<string> = [],
): Map<string, string> {
  const held = new Map<string, string>();
  for (const card of Object.values(s.cards)) {
    // The first one wins, as findByExternalId does.
    if (card.externalId && !held.has(card.externalId)) held.set(card.externalId, card.id);
  }
  const ids = new Map<string, string>();
  for (const card of fetched) {
    const known = card.externalId ? held.get(card.externalId) : undefined;
    if (known === undefined) {
      s.cards[card.id] = card;
      if (card.externalId) held.set(card.externalId, card.id);
    }
    ids.set(card.id, known ?? card.id);
  }
  // A card deleted while the batch was fetching is not filed: the deck would
  // list a card that does not exist.
  addCardsToDecks(s, deckIds, [...ids.values(), ...[...owned].filter(id => s.cards[id])]);
  return ids;
}

/** addOrLinkCards as a write of its own. */
export async function fileFetchedCards(
  fetched: Card[], deckIds: Iterable<string>, owned: Iterable<string> = [],
): Promise<Map<string, string>> {
  let ids = new Map<string, string>();
  await mutateWithRule(s => { ids = addOrLinkCards(s, fetched, deckIds, owned); });
  return ids;
}

/** How many of `cards` were really added, the rest having been found there. */
export function addedCount(cards: Card[], ids: Map<string, string>): number {
  return cards.filter(c => ids.get(c.id) === c.id).length;
}
