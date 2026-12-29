import { cardsByExternalTuneId } from '../detections';
import { getContext } from '../../store';
import type { Card } from '../../types';

/** The card of a detection's tune, for DRAWING it: cardOfTuneId on the library
 *  on screen, through a table built once per library. An analysis asks six to
 *  nine times per detection at every draw, and searched every card each time —
 *  over 300 ms with 3000 cards and 100 detections, on a PC (2026-12-28).
 *
 *  Never stale: any change of the library is a new `cards` object (store.ts,
 *  mutate, works on a copy), and the table is only ever built from the current
 *  one. Which is why this takes no library to search: inside a `mutate`, use
 *  cardOfTuneId on the draft — a table made of it would miss the cards added
 *  to it after, once it is the library on screen. */
export function shownCardOf(tuneId: string): Card | undefined {
  const { cards } = getContext().user;
  if (kept?.cards !== cards) kept = { cards, cardOf: cardsByExternalTuneId(cards) };
  return kept.cardOf(tuneId);
}

let kept: { cards: Record<string, Card>; cardOf: (tuneId: string) => Card | undefined } | null = null;
