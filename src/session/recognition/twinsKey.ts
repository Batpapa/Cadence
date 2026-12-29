import { kvGet, kvHas, kvSet } from '../db';
import { indexMetaKey, KV_CARD_CONTOURS, type BuiltIndexMeta } from './indexStore';
import { indexStorageKey, type ExternalIndexDescriptor } from './externalIndex';
import { TWINS_RULE_VERSION, type Twin } from './twins';

// ── Twins kept, and what they were found in (twins.ts) ──────────────────────
// A version's twins depend on every index the search held: kept with a key that
// names each one's copy on this device, and read back only under the same key
// — an index rebuilt, refreshed, switched on or off, moved in the order, a
// card's ABC edited, or the rule changed, and they are worked out again the
// next time the detection is opened. One entry per version (a setting id names
// its index, and its tune within it), the last key's: a device holds the twins
// of the versions it has opened, a few hundred bytes each.

/** What a search is loaded from: recognitionClient.ts's RecognitionSources. */
export interface TwinsPlan {
  cards: boolean;
  indexes: readonly ExternalIndexDescriptor[];
  sourceOrder: readonly string[];
}

/** The version of this device's copy of an index, null when it has none. */
async function copyVersion(d: ExternalIndexDescriptor): Promise<string | null> {
  if (d.build) {
    // Built here (theSessionIndex.ts): each build says when it was made. The
    // copy of before (FolkFriend's) never changes.
    if (await kvHas(indexStorageKey(d))) return `built:${(await kvGet<BuiltIndexMeta>(indexMetaKey(d)))?.built?.at ?? 'unknown'}`;
    return d.legacyStorageKey && await kvHas(d.legacyStorageKey) ? 'legacy' : null;
  }
  // Downloaded (indexStore.ts): its version, a day number, written after the copy.
  if (!(await kvHas(indexStorageKey(d)))) return null;
  return `v:${(await kvGet<{ v?: number }>(indexMetaKey(d)))?.v ?? 'unknown'}`;
}

/** The key of the search a plan loads, null when an index it names has no
 *  copy on this device: no twins then, rather than a download or a build for
 *  a line in a modal. `cardsKey`: the cards' (cardIndexSource.ts's
 *  cardsIndexKey, the contours made of them being told by their cache's own
 *  key: a new one when they are read another way). Read before the search is loaded: a copy is stored before
 *  its version is, so a search never holds an older copy than its key says. */
export async function twinsSearchKey(plan: TwinsPlan, cardsKey: (() => string) | undefined): Promise<string | null> {
  const parts = [`rule:${TWINS_RULE_VERSION}`, `order:${plan.sourceOrder.join(',')}`];
  for (const d of plan.indexes) {
    const v = await copyVersion(d);
    if (v === null) return null;
    parts.push(`${d.id}@${d.url}@${v}`);
  }
  if (plan.cards) parts.push(`${KV_CARD_CONTOURS}@${cardsKey?.() ?? ''}`);
  return parts.join('|');
}

interface KeptTwins { key: string; twins: Twin[] }

const kvKey = (settingId: string) => `twins:${settingId}`;
/** This page's, in front of the database: a modal opened again is drawn
 *  with its twins at once. */
const memory = new Map<string, KeptTwins>();

/** A version's twins as kept under `key`, undefined when none are. */
export async function keptTwins(settingId: string, key: string): Promise<Twin[] | undefined> {
  const mem = memory.get(settingId);
  if (mem?.key === key) return mem.twins;
  const stored = await kvGet<KeptTwins>(kvKey(settingId)).catch(() => undefined);
  if (stored?.key !== key || !Array.isArray(stored.twins)) return undefined;
  memory.set(settingId, stored);
  return stored.twins;
}

export async function keepTwins(settingId: string, key: string, twins: Twin[]): Promise<void> {
  const kept = { key, twins };
  memory.set(settingId, kept);
  await kvSet(kvKey(settingId), kept).catch(() => { /* a cache: worked out again next time */ });
}
