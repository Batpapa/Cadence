import type { User, Card, Deck, DeckEntry, CardWork, AppState } from '../types';
import {
  cardGain, totalDeckImportance, isAvailable,
} from './knowledgeService';

// ── Picking strategies ────────────────────────────────────────────────────────

/** Cards eligible for study: the not-yet-mastered ones, or every card when
 *  `excludeMastered` is off (study as if the mastery threshold were 100%). */
function candidateEntries(
  user: User,
  profileId: string,
  deck: Deck,
  cardWorks: Record<string, CardWork>,
  excludeMastered: boolean
): DeckEntry[] {
  if (!excludeMastered) return [...deck.entries];
  return deck.entries.filter(entry => {
    const work = cardWorks[`${profileId}:${entry.cardId}`];
    return !isAvailable(user, work);
  });
}

/** Uniform random pick among eligible cards. */
export function pickRandom(
  user: User,
  profileId: string,
  deck: Deck,
  cardWorks: Record<string, CardWork>,
  excludeMastered = true
): DeckEntry | null {
  const candidates = candidateEntries(user, profileId, deck, cardWorks, excludeMastered);
  if (candidates.length === 0) return null;
  return candidates[Math.floor(Math.random() * candidates.length)] ?? null;
}

/** Deterministic: eligible entry with highest marginal gain. */
export function pickOptimal(
  user: User,
  profileId: string,
  deck: Deck,
  cards: Record<string, Card>,
  cardWorks: Record<string, CardWork>,
  weighted = true,
  excludeMastered = true
): DeckEntry | null {
  const candidates = candidateEntries(user, profileId, deck, cardWorks, excludeMastered);
  if (candidates.length === 0) return null;
  const total = totalDeckImportance(deck, cards, weighted);
  let best: DeckEntry | null = null;
  let bestGain = -Infinity;
  for (const entry of candidates) {
    const card = cards[entry.cardId];
    if (!card) continue;
    const work = cardWorks[`${profileId}:${entry.cardId}`];
    const g = cardGain(user, card, entry, total, work, weighted);
    if (g > bestGain) { bestGain = g; best = entry; }
  }
  return best ?? candidates[0] ?? null;
}

/** Weighted random by marginal gain among eligible cards. */
export function pickStochastic(
  user: User,
  profileId: string,
  deck: Deck,
  cards: Record<string, Card>,
  cardWorks: Record<string, CardWork>,
  weighted = true,
  excludeMastered = true
): DeckEntry | null {
  const candidates = candidateEntries(user, profileId, deck, cardWorks, excludeMastered);
  if (candidates.length === 0) return null;
  const total = totalDeckImportance(deck, cards, weighted);
  const gains = candidates.map(e => {
    const card = cards[e.cardId];
    if (!card) return 0;
    const work = cardWorks[`${profileId}:${e.cardId}`];
    return Math.max(0, cardGain(user, card, e, total, work, weighted));
  });
  const totalGain = gains.reduce((s, g) => s + g, 0);
  if (totalGain === 0) return candidates[Math.floor(Math.random() * candidates.length)] ?? null;
  let r = Math.random() * totalGain;
  for (let i = 0; i < gains.length; i++) {
    r -= gains[i]!;
    if (r <= 0) return candidates[i] ?? null;
  }
  return candidates[candidates.length - 1] ?? null;
}

/** Next entry in the deck's own order, wrapping around at the end.
 *
 *  `afterCardId` is the card currently on screen — the position is *derived*
 *  from it rather than kept in a cursor, so the walk survives a reload, a
 *  reorder, or a deletion mid-session with nothing to resynchronise.
 *
 *  The position is read from the FULL entry list, never from the eligible
 *  subset: rating a card "Easy" can master it and drop it out of that subset,
 *  and looking the position up there would then silently restart at the top of
 *  the deck. Mastery only decides where we land, never where we are.
 *
 *  Returns the current card again when it is the only eligible one left (same
 *  as the other pickers), and null when none is. */
export function pickSequential(
  user: User,
  profileId: string,
  deck: Deck,
  cardWorks: Record<string, CardWork>,
  excludeMastered = true,
  afterCardId?: string | null,
): DeckEntry | null {
  const entries = deck.entries;
  if (entries.length === 0) return null;
  // -1 when there is no current card, or when it just left the deck: `from + 1`
  // then starts the walk at index 0.
  const from = afterCardId ? entries.findIndex(e => e.cardId === afterCardId) : -1;
  for (let i = 1; i <= entries.length; i++) {
    const entry = entries[(from + i) % entries.length];
    if (!entry) continue;
    if (!excludeMastered) return entry;
    if (!isAvailable(user, cardWorks[`${profileId}:${entry.cardId}`])) return entry;
  }
  return null;
}

// ── Skipping, and the round it defines ────────────────────────────────────────

/** The skip marks a study session carries into its next pick.
 *
 *  A skipped card is set aside for the rest of the round rather than left in
 *  the draw — without that, a random strategy hands it straight back and the
 *  gesture means nothing. When every card still to study has been skipped the
 *  round is over: the marks all come off and the same cards are offered again,
 *  which is what skipping has to mean in a deck one is working through.
 *
 *  Marks are dropped for cards that have left the deck or the context. Mastery
 *  is deliberately not one of those reasons: a card mastered mid-session simply
 *  stops being a candidate, and the round ends when no candidate is unmarked.
 *
 *  `deck` is the CONTEXTUAL deck — the same list the pickers are given — so a
 *  card the context excludes cannot hold a round open.
 *
 *  Pure: returns the new list, never mutates the one given. */
export function advanceSkips(
  user: User,
  profileId: string,
  deck: Deck,
  cardWorks: Record<string, CardWork>,
  excludeMastered: boolean,
  skipped: readonly string[],
  skipCardId?: string | null,
): string[] {
  const inDeck = new Set(deck.entries.map(e => e.cardId));
  const marks  = new Set(skipped.filter(id => inDeck.has(id)));
  if (skipCardId && inDeck.has(skipCardId)) marks.add(skipCardId);
  const candidates  = candidateEntries(user, profileId, deck, cardWorks, excludeMastered);
  const roundIsOpen = candidates.some(e => !marks.has(e.cardId));
  return roundIsOpen ? [...marks] : [];
}

// ── Navigation helpers ────────────────────────────────────────────────────────

export function findParentFolder(
  targetId: string,
  type: 'folder' | 'deck',
  user: AppState
): string | null {
  for (const folder of Object.values(user.folders)) {
    const list = type === 'folder' ? folder.folderIds : folder.deckIds;
    if (list.includes(targetId)) return folder.id;
  }
  return null;
}

/** Full breadcrumb path for a deck, e.g. "Folk / Reels / My deck". */
export function deckPath(deckId: string, user: AppState): string {
  const deck = user.decks[deckId];
  if (!deck) return '';
  const above = folderChainIds(findParentFolder(deckId, 'deck', user), user);
  return [...above.map(id => user.folders[id]!.name), deck.name].join(' / ');
}

/** Full breadcrumb path for a folder, e.g. "Folk / Reels". */
export function folderPath(folderId: string, user: AppState): string {
  return folderChainIds(folderId, user).map(id => user.folders[id]!.name).join(' / ');
}

/** A folder and every folder above it, outermost first. Empty for `null` (the
 *  root) and for an id whose record is gone. Stops on a cycle rather than
 *  trusting there is none: this walks user data that has been through a Drive
 *  merge, and it runs on every render of the library. */
export function folderChainIds(folderId: string | null, user: AppState): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current = folderId;
  while (current && !seen.has(current) && user.folders[current]) {
    seen.add(current);
    chain.unshift(current);
    current = findParentFolder(current, 'folder', user);
  }
  return chain;
}

export function isFolderDescendant(user: AppState, ancestorId: string, targetId: string): boolean {
  const folder = user.folders[ancestorId];
  if (!folder) return false;
  if (folder.folderIds.includes(targetId)) return true;
  return folder.folderIds.some(subId => isFolderDescendant(user, subId, targetId));
}

/** Undoes folders that hold themselves, directly or through their sub-folders
 *  — what the sidebar made of a folder dropped on a deck it contains, until
 *  2026-12-29. Such a folder had left the root: it and all it held were out
 *  of the sidebar, still counted everywhere, and every walk up or down the
 *  folders that met it never ended.
 *
 *  Run on every state (stateNormalise.ts): no one can have wanted a folder
 *  inside itself. It touches nothing else — a folder merely found nowhere
 *  stays so. The link that closes the loop is cut, and the folder it pointed
 *  at goes back to the root unless something else holds it. Oldest folder
 *  first: a folder is usually older than its sub-folders, so the outer one is
 *  the one put back, with its own content as it was. */
export function breakFolderLoops(s: Pick<AppState, 'folders' | 'rootFolderIds'>): void {
  const done = new Set<string>();
  const above = new Set<string>();
  const cut = new Set<string>();
  const visit = (id: string): void => {
    const folder = s.folders[id];
    if (!folder || done.has(id)) return;
    above.add(id);
    const kept = folder.folderIds.filter(sub => {
      if (above.has(sub)) { cut.add(sub); return false; }
      visit(sub);
      return true;
    });
    if (kept.length !== folder.folderIds.length) folder.folderIds = kept;
    above.delete(id);
    done.add(id);
  };
  for (const id of s.rootFolderIds) visit(id);
  for (const id of Object.keys(s.folders)) visit(id);
  for (const id of cut) {
    if (s.rootFolderIds.includes(id) || Object.values(s.folders).some(f => f.folderIds.includes(id))) continue;
    s.rootFolderIds.push(id);
  }
}

/** Reparents a folder, appending it at the end of the new parent's children.
 *  No-op if the move would create a cycle (moving a folder into itself or a descendant). */
export function moveFolderToParent(s: AppState, folderId: string, newParentId: string | null): void {
  if (newParentId === folderId) return;
  if (newParentId && isFolderDescendant(s, folderId, newParentId)) return;
  s.rootFolderIds = s.rootFolderIds.filter(id => id !== folderId);
  for (const f of Object.values(s.folders)) f.folderIds = f.folderIds.filter(id => id !== folderId);
  if (newParentId) s.folders[newParentId]!.folderIds.push(folderId);
  else s.rootFolderIds.push(folderId);
}

/** Reparents a deck, appending it at the end of the new parent's children. */
export function moveDeckToParent(s: AppState, deckId: string, newParentId: string | null): void {
  s.rootDeckIds = s.rootDeckIds.filter(id => id !== deckId);
  for (const f of Object.values(s.folders)) f.deckIds = f.deckIds.filter(id => id !== deckId);
  if (newParentId) s.folders[newParentId]!.deckIds.push(deckId);
  else s.rootDeckIds.push(deckId);
}

/** Files each card into each deck: appended at the end, with no deck-specific
 *  importance, and only where the deck does not already hold it. A deck id
 *  that no longer exists (deleted on another device while a picker was open)
 *  is skipped. Says whether anything was added.
 *
 *  The one place this rule lives — it had been written out by hand at some
 *  twenty sites (imports, analyser, trending, library), each free to drift. */
export function addCardsToDecks(s: AppState, deckIds: Iterable<string>, cardIds: Iterable<string>): boolean {
  const cards = [...cardIds];
  let added = false;
  for (const deckId of deckIds) {
    const deck = s.decks[deckId];
    if (!deck) continue;
    for (const cardId of cards) {
      if (deck.entries.some(e => e.cardId === cardId)) continue;
      deck.entries.push({ cardId });
      added = true;
    }
  }
  return added;
}

export function decksContainingCard(cardId: string, user: AppState): string[] {
  return Object.values(user.decks)
    .filter(d => d.entries.some(e => e.cardId === cardId))
    .map(d => d.id);
}

/** `decksContainingCard` for every card at once, from one pass over the decks:
 *  the same decks in the same order. A card in no deck has no key. For a list
 *  asking it per row — the library and the analyser's Detections tab did, and
 *  with 1500 cards and 3800 deck entries that was half of every render
 *  (bench, 2026-11-10). Built from the state it is given, per render: it
 *  keeps nothing, so a sync or another tab is read as it lands. */
export function deckIdsByCard(user: AppState): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const d of Object.values(user.decks)) {
    const seen = new Set<string>();
    for (const e of d.entries) {
      if (seen.has(e.cardId)) continue;
      seen.add(e.cardId);
      const list = out.get(e.cardId);
      if (list) list.push(d.id); else out.set(e.cardId, [d.id]);
    }
  }
  return out;
}

/** Cards that would end up in no deck at all if the given decks were removed. */
export function orphanedCardsAfterDeckRemoval(deckIds: string[], user: AppState): string[] {
  const removing = new Set(deckIds);
  const candidateIds = new Set<string>();
  for (const deckId of deckIds) {
    for (const e of user.decks[deckId]?.entries ?? []) candidateIds.add(e.cardId);
  }
  return [...candidateIds].filter(cardId =>
    decksContainingCard(cardId, user).every(dId => removing.has(dId))
  );
}
