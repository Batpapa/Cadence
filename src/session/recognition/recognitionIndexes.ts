// ── Which indexes a recognition searches, in what order (2026-11-16) ─────────
// The user's tune cards (cardIndex.ts) and the downloaded indexes
// (externalIndex.ts, TheSession's among them), chosen and ordered in the
// analyser's options. Off, an index is not loaded at all — a downloaded one is
// not even downloaded. On, its settings are tagged with
// its id as their `source` when the worker merges the indexes, and the order
// goes to the engine as is (set_source_order): on equal scores, the earlier
// index's tune wins.
//
// Stored on the analyser's own slice (TuneAnalyserModuleData.recognitionIndexes),
// read through recognitionIndexesOf() alone: absent means the default order,
// both on (the user, 2026-11-16).

import { analyserModuleOf } from '../model';
import { CARD_INDEX } from './indexedId';
import { BUILT_IN_INDEXES, userIndexesOf, type ExternalIndexDescriptor } from './externalIndex';

/** An index, the `source` its settings carry in the merged index, and the
 *  prefix of their ids there (indexedId.ts): the cards' ("card", "cards"
 *  until 2026-12-06 — migration.ts, step 10) or a downloaded one's. */
export type RecognitionIndexId = string;

/** The downloaded indexes a user has: the built-in ones, then those added. */
const downloadedOf = (user: { modules?: Record<string, unknown> }): ExternalIndexDescriptor[] =>
  [...BUILT_IN_INDEXES, ...userIndexesOf(user)];

/** Every index this user has, in the default order: the cards, then the
 *  downloaded ones — the built-in ones, then those added, in the order added. */
const knownOf = (user: { modules?: Record<string, unknown> }): RecognitionIndexId[] =>
  [CARD_INDEX, ...downloadedOf(user).map(d => d.id)];

/** The cards' index id before 2026-12-06, as a device on an older version may
 *  still write it after the migration.
 *  LEGACY until 2027-02-06 — the cards' index stored as "cards", not written since 2026-12-06 (uncommitted): this and its use in storedId. */
const LEGACY_CARDS = 'cards';
const storedId = (id: string): string => (id === LEGACY_CARDS ? CARD_INDEX : id);

export interface RecognitionIndexChoice { id: RecognitionIndexId; on: boolean }


/** The indexes in the user's order, each on or off: the stored list's known
 *  entries as stored, then any index it does not name yet, on, in the default
 *  order. Never all off — a list with nothing on reads as the default. */
export function recognitionIndexesOf(user: { modules?: Record<string, unknown> }): RecognitionIndexChoice[] {
  const stored = analyserModuleOf(user)?.recognitionIndexes ?? [];
  const known = knownOf(user);
  const out: RecognitionIndexChoice[] = [];
  for (const entry of stored) {
    const id = storedId(entry.id);
    if (known.includes(id) && !out.some(o => o.id === id)) out.push({ id, on: entry.on !== false });
  }
  for (const id of known) if (!out.some(o => o.id === id)) out.push({ id, on: true });
  return out.some(o => o.on) ? out : known.map(id => ({ id, on: true }));
}

/** The list to store: `choices` in their order, and every entry the stored list
 *  holds that this version does not know, after them — a newer version's index
 *  is not dropped by an older one saving its own. */
export function storedRecognitionIndexes(
  user: { modules?: Record<string, unknown> },
  choices: readonly RecognitionIndexChoice[],
): { id: string; on: boolean }[] {
  const stored = analyserModuleOf(user)?.recognitionIndexes ?? [];
  const known = knownOf(user);
  const unknown = stored.filter(e => !known.includes(storedId(e.id)));
  return [...choices.map(c => ({ id: c.id, on: c.on })), ...unknown.map(e => ({ id: e.id, on: e.on }))];
}

/** What a recognition is started with: which indexes to load, and the order of
 *  their sources among equal scores. */
export function recognitionPlan(choices: readonly RecognitionIndexChoice[], user: { modules?: Record<string, unknown> }): { cards: boolean; indexes: ExternalIndexDescriptor[]; sourceOrder: RecognitionIndexId[] } {
  const on = choices.filter(c => c.on).map(c => c.id);
  const downloaded = downloadedOf(user);
  const indexes = on.map(id => downloaded.find(d => d.id === id)).filter((d): d is ExternalIndexDescriptor => d !== undefined);
  return { cards: on.includes(CARD_INDEX), indexes, sourceOrder: on };
}
