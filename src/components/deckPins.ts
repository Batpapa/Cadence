import { appState } from '../store';
import { userKey, type UserKey } from '../userLocalKeys';

// ── Decks pinned in the deck choice, by zone (2026-12-06) ────────────────────
// A pin brings a deck back ticked the next time the deck choice opens
// (deckSelector.tsx). It used to last as long as the page or the dialog that
// held it; a tester filing everything he records into one repertoire asked
// for it to stay (2026-12-05), and the user's rule is:
//
//   • one set of pins per ZONE, the same everywhere in it — the analyser
//     (a saved analysis, a live recording, a file being imported), new cards
//     (the dialog: by hand, TheSession, irishtune.info; and the library's
//     "Create a set", the user: "in the line of adding a card"), the trends,
//     and the transcriptions;
//   • kept on this device, for this local user, until taken off;
//   • no pin at all where it makes no sense: a one-off choice (the linked
//     cards offered after a package import) gets the plain two-state
//     checkbox, its caller passing no pins.
//
// Per device rather than synced: where one files cards is a habit of the
// device as much as of the person, and no other device needs to agree.

export type DeckPinZone = 'analyser' | 'newCard' | 'trending' | 'transcription';

const KEY: Record<DeckPinZone, UserKey> = {
  analyser: 'deckPinsAnalyser',
  newCard: 'deckPinsNewCard',
  trending: 'deckPinsTrending',
  transcription: 'deckPinsTranscription',
};

/** A Set that writes itself to localStorage on every change. The deck choice
 *  mutates the set it is handed (DeckChoiceOptions.pinned), so persisting here
 *  keeps that contract whole: a pin taken or dropped counts at once, the
 *  dialog confirmed or not, as before. */
class StoredPins extends Set<string> {
  constructor(private readonly storageKey: string) {
    super();
    let ids: unknown = [];
    try { ids = JSON.parse(localStorage.getItem(storageKey) ?? '[]'); } catch { /* unreadable: no pins */ }
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') super.add(id);
  }

  override add(id: string): this {
    super.add(id);
    this.save();
    return this;
  }

  override delete(id: string): boolean {
    const had = super.delete(id);
    if (had) this.save();
    return had;
  }

  override clear(): void {
    super.clear();
    this.save();
  }

  private save(): void {
    try {
      if (this.size) localStorage.setItem(this.storageKey, JSON.stringify([...this]));
      else localStorage.removeItem(this.storageKey);
    } catch { /* storage refused: the pin still holds for this visit */ }
  }
}

/** One live set per user and zone, so every screen of a zone sees the same
 *  pins at once. */
const sets = new Map<string, StoredPins>();

/** The pins of `zone` for the current user. A deck deleted since stays in the
 *  set and is simply never shown: the deck choice only lists decks that exist,
 *  and starts ticked only those. */
export function deckPins(zone: DeckPinZone): Set<string> {
  const key = userKey(KEY[zone], appState.value.id);
  let set = sets.get(key);
  if (!set) { set = new StoredPins(key); sets.set(key, set); }
  return set;
}
