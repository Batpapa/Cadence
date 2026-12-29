import type { AppState, Card, CardRef } from '../types';
import { resolveCardRef } from './cardRefService';
import { breakFolderLoops } from './deckService';
import { isTuneset } from './cardTypeService';
import { stripSourceTag } from './cardSourceService';
import { groupImportTags, settleTagTexts } from './tagGroups';
import { convertAnalyserModule } from '../session/analysisIds';
import { realignCardGuids, mirrorCardGuids } from './cardGuid';
import { takeAllTextNotes } from './notes';
import { settleAllAttachmentIds } from './attachmentIds';
import { TUNE_ANALYSER_MODULE_KEY } from '../session/model';

/** How a set's tunes are strung together into its name. The session
 *  convention, and deliberately not TheSession's own comma — an imported set
 *  is renamed to this form so every set in the library reads the same way. */
export const TUNESET_NAME_SEPARATOR = ' / ';

/** The name a set WOULD carry automatically, or null when there is nothing to
 *  build one from. Deliberately ignores `computedName`, so the card page can
 *  show a live preview of what turning it on would give.
 *
 *  Each tune contributes its resolved card's live name — that is what makes
 *  the set's name follow a rename — falling back to the reference's stored
 *  title when the card is gone, so a deleted tune leaves a legible trace
 *  instead of quietly shortening the title. */
export function tunesetAutoName(card: Card, cards: Record<string, Card>): string | null {
  const parts = (card.tunes ?? [])
    .map(ref => resolveCardRef(ref, cards)?.name ?? ref.title)
    .filter(name => name.trim());
  return parts.length > 0 ? parts.join(TUNESET_NAME_SEPARATOR) : null;
}

/** Every card reference this card stores, whatever role it plays: a mention
 *  among its attachments, or — on a set — one of its tunes.
 *
 *  `tunes` is walked even on a card that is not a set. The list is ignored when
 *  reading (type is the truth), but an ignored list is not a corrupt one, and
 *  a card retyped back to a set should not come back with stale titles. */
function cardRefsOf(card: Card): CardRef[] {
  const refs: CardRef[] = card.content?.attachments?.filter(a => a.type === 'card') ?? [];
  return card.tunes ? [...refs, ...card.tunes] : refs;
}

/** Brings a state's derived fields back in line with what they are derived
 *  from. Pure in effect — same input, same output — and idempotent, so it is
 *  safe to run on every state change however often that is.
 *
 *  Two derived things live here, and they are the same problem — a value that
 *  depends on another card, stored in a field rather than recomputed at every
 *  read, so that everything which already displays, sorts, searches, exports
 *  and snapshots a card name keeps working untouched:
 *
 *  1. A set's `name`, when it has opted into `computedName`.
 *  2. Every `CardRef.title`. That field is a snapshot of the target's name
 *     taken when the reference was created, and nothing ever updated it, so
 *     renaming a card left every reference to it frozen on the old name.
 *     Invisible while the target resolves (rows display the resolved card's
 *     live name and only fall back to `title`), but it silently broke
 *     `resolveLocalCardRefs`, which matches a package's reference titles
 *     against card names on import. Refreshing is always right because the
 *     field's only job is to be a fallback: a fresher fallback is strictly
 *     better, and the historical name is never what you want. */
export function normaliseState(state: AppState): void {
  const cards = state.cards ?? {};

  // Before anything walks the folders. Not derived: damage the sidebar did
  // until 2026-12-29, already on some devices and in their Drive copies.
  if (state.folders && state.rootFolderIds) breakFolderLoops(state);

  // Not derived either: a tag that is not a text, let in by an import of
  // before 2026-12-29. Before anything reads the tags as texts, just below.
  for (const card of Object.values(cards)) settleTagTexts(card);

  // Not derived, but the same need for a choke point: the tag naming a card's
  // source, which its externalId carries alone since 2026-11-09, and the type
  // and key an import wrote flat. The V9 → V10 migration settles stored data
  // once (migration.ts); this is for what a build from before 2026-11-09 still
  // writes on import and refresh, arriving by Drive into a state already
  // labelled v10 — which it reads as it is, and no migration runs again.
  // LEGACY until 2027-05-09 — bundles that write source tags and flat type/key tags, not shipped since 2026-11-09 (9521c38, 9a3c56a): this loop (the V9 → V10 step stays).
  for (const card of Object.values(cards)) {
    stripSourceTag(card);
    groupImportTags(card);
  }

  // The same need for the analyses: ids without their index ("55") and
  // `displayName`, as a version from before 2026-12-06 still writes them into
  // a state the V10 → V11 step has already converted (session/analysisIds.ts).
  // LEGACY until 2027-02-06 — tune ids without an index prefix and `displayName` in analyses, not written since 2026-12-06 (2254aa6): this call (the V10 → V11 step stays).
  convertAnalyserModule(state.modules?.[TUNE_ANALYSER_MODULE_KEY]);

  // The same need for the guid (services/cardGuid.ts): a version from before
  // 2026-12-08 gives a card it creates a guid of its own, and names its tune by
  // it, into a state the V11 → V12 step has already settled. Before the
  // references are healed below, which no longer look a card up by its guid.
  // LEGACY until 2027-03-08 — bundles that write a Card.guid apart from the id, not written since 2026-12-08 (dd61598): this call (the V11 → V12 step stays).
  realignCardGuids(state as unknown as Record<string, unknown>);

  // Two passes, in this order, and it provably terminates without iterating to
  // a fixpoint: a set's name is built from TUNE names, which are never
  // computed, so pass one reads nothing pass one writes. Pass two then reads
  // every name including the sets' fresh ones, so a reference pointing AT a
  // set picks up its new title in the same normalisation. The dependency graph
  // is only that deep because a set cannot contain a set (canBeTuneOf).
  for (const card of Object.values(cards)) {
    if (!isTuneset(card) || !card.computedName) continue;
    const auto = tunesetAutoName(card, cards);
    // Never an empty name: a card with no name is unsortable, unsearchable and
    // effectively invisible in the library. A set with no tunes yet simply
    // keeps whatever it was called.
    if (auto && card.name !== auto) card.name = auto;
  }

  for (const card of Object.values(cards)) {
    for (const ref of cardRefsOf(card)) {
      const target = resolveCardRef(ref, cards);
      // An unresolved reference keeps its last known title — that is exactly
      // what the fallback is for, and the alternative would be erasing the
      // only trace of a deleted card.
      if (!target) continue;
      if (ref.title !== target.name) ref.title = target.name;
      // Heal the lookup while we hold the answer. `resolveCardRef` is O(1)
      // through its id fast path but falls back to scanning every card by
      // externalId, which is the normal state of affairs after an import found
      // the card under another id. Writing the resolved id back means each
      // reference pays that scan at most once ever, instead of on every pass —
      // and it cannot change what the reference points at, since id is what
      // the resolver consults first and it is this same card's.
      if (ref.id !== target.id) ref.id = target.id;
      // Same reasoning for the other lookup key, which is the one that can
      // change under a reference that still resolves: migrating a card from
      // IrishTuneInfo to TheSession keeps its id but replaces its externalId,
      // leaving every set that plays it pointing at a source the card no
      // longer has.
      if (ref.externalId !== target.externalId) {
        if (target.externalId) ref.externalId = target.externalId;
        else delete ref.externalId;
      }
    }
  }

  // Last, once every id is settled: the guid every bundle from before still
  // reads, and this one no longer writes anywhere else (services/cardGuid.ts).
  // LEGACY until 2027-03-08 — bundles that read Card.guid and CardRef.guid, not read since 2026-12-08 (dd61598): this call, its twin in migration.ts, and the guid fields of types.ts.
  mirrorCardGuids(state as unknown as Record<string, unknown>);

  // The notes (services/notes.ts): their single text of before, as a version
  // from before 2026-12-15 still writes it into a state the V12 → V13 step has
  // already taken in — one more note, first in the list — and a card's empty
  // text kept for such a version, which calls `.trim()` on it. Before the ids
  // below, which the new note gets like any attachment.
  // LEGACY until 2027-03-11 — bundles that read and write the single text of notes, not read since 2026-12-15 (aad5d99): this call (the V12 → V13 step stays).
  takeAllTextNotes(state as unknown as Record<string, unknown>);

  // Every attachment's own id (attachmentIds.ts): what a version from before
  // 2026-12-15 adds has none, nor what a path of this code adds without
  // drawing one. Derived, so every device settles a copy alike.
  settleAllAttachmentIds(state);
}
