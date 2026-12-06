// ── A tune's or setting's id, as the merged recognition index names it ───────
// Every index has its own ids, numbers or strings. Merged for a recognition,
// each one is prefixed with its index's id: "{index}:{id in the index}" —
// TheSession's tune 55 is "thesession:55", its setting 12345
// "thesession:12345", a card's tune "card:<guid>" (2026-12-06, the user: so
// that TheSession is treated as any other index). An index id holds no ":",
// so the index is what comes before the FIRST colon; the id in the index may
// hold some ("card:<guid>:<hash>" is a card's version).
//
// Detections, alternates, confirmations and every list built on them store
// these ids. TheSession's is the same string as a card's `externalId` for the
// same tune ("thesession:55"), which is how a card is found for a detection.

/** TheSession's index (indexStore.ts). */
export const THESESSION_INDEX = 'thesession';
/** The user's tune cards (cardIndex.ts). */
export const CARD_INDEX = 'card';

/** `local`, an id of `index`, as the merged index names it. */
export const indexedId = (index: string, local: string | number): string => `${index}:${local}`;

/** The index an id belongs to, null for an id with no prefix (none is made
 *  any more; what was stored before is converted, session/analysisIds.ts). */
export function indexOfId(id: string): string | null {
  const colon = id.indexOf(':');
  return colon > 0 ? id.slice(0, colon) : null;
}

/** The id inside its index: everything after the first colon. */
export function localIdOf(id: string): string {
  const colon = id.indexOf(':');
  return colon > 0 ? id.slice(colon + 1) : id;
}

/** TheSession's number for one of its tune or setting ids ("thesession:55" →
 *  55), null for any other — a card's `externalId` reads the same way. */
export function theSessionNumberOf(id: string | undefined): number | null {
  if (!id?.startsWith(`${THESESSION_INDEX}:`)) return null;
  const rest = id.slice(THESESSION_INDEX.length + 1);
  return /^\d+$/.test(rest) ? Number(rest) : null;
}

/** TheSession's tune or setting `n`, as the merged index names it. */
export const theSessionId = (n: string | number): string => indexedId(THESESSION_INDEX, n);
