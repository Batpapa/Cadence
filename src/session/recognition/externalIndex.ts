import { THESESSION_INDEX, indexOfId, localIdOf } from './indexedId';
import { INDEX_MAX_AGE_DAYS } from '../sessionConfig';
import { PUBLISHED_DATA } from '../../services/theSessionData';
import { analyserModuleOf, type CarriedIndexSetting, type UserIndexEntry } from '../model';

// ── A recognition index from elsewhere, in FolkFriend's format ───────────────
// FolkFriend's index format is the norm for every index Cadence downloads
// (2026-12-07, the user): `settings` (setting id → tune_id, meter, mode, abc,
// dance, contour) and `aliases` (tune id → names, the first one shown).
// What differs from one index to the next is said here, in its descriptor.
// TheSession's is one such index; until 2026-12-18 FolkFriend's build of it,
// downloaded from its repository, since then built on the device from
// TheSession-data (theSessionIndex.ts, `build` below).
//
// The user's tune cards are another kind of index (cardIndex.ts): made from
// the library, not downloaded.

export interface ExternalIndexDescriptor {
  /** The prefix of its ids once merged ("thesession:55", indexedId.ts): no ":". */
  id: string;
  /** Its name on screen ("TheSession"): the settings' list, the loading line,
   *  a tune with no name ("TheSession n° 55"). */
  name: string;
  /** Where the index is (a JSON file in FolkFriend's format) — or, for one
   *  built here (`build`), where what it is built from is published. */
  url: string;
  /** Built on the device rather than downloaded: TheSession's, from
   *  TheSession-data's tunes and aliases (theSessionIndex.ts). `metaUrl` and
   *  `aliasesUrl` are not read for it; `maxAgeDays` is how often it looks for
   *  a newer copy of them. */
  build?: 'thesession-data';
  /** A small JSON `{ v: number }` saying the index's version, in days: a copy
   *  this many days behind (`maxAgeDays`) is downloaded again, in the
   *  background, for the next time. Absent: a copy downloaded `maxAgeDays`
   *  ago or more is (the server's cache headers saying whether anything
   *  changed); without `maxAgeDays` either, never. */
  metaUrl?: string;
  maxAgeDays?: number;
  /** Under which key of this device's storage the index is kept. Absent:
   *  `externalIndex:<id>`. */
  storageKey?: string;
  /** A key a copy of it was kept under before, read when there is none under
   *  `storageKey` yet (indexStore.ts's keptIndex). */
  legacyStorageKey?: string;
  /** A tune's page, `{tune}` its id in the index; a setting's, `{setting}` too.
   *  Absent: no link. */
  tuneUrl?: string;
  settingUrl?: string;
  /** A file of the tunes' names apart from the index (indexFile.ts's
   *  aliasesFileData). Absent: the index's own `aliases`. */
  aliasesUrl?: string;
}

/** TheSession's tunes, built on the device from the copy of TheSession-data
 *  the deploy publishes beside the app (theSessionIndex.ts). Its id, and with
 *  it every id analyses store ("thesession:55"), are FolkFriend's index's:
 *  TheSession's own numbers, in both. */
export const THESESSION_INDEX_DESCRIPTOR: ExternalIndexDescriptor = {
  id: THESESSION_INDEX,
  name: 'TheSession',
  url: PUBLISHED_DATA,
  build: 'thesession-data',
  maxAgeDays: INDEX_MAX_AGE_DAYS,
  // A key of its own: a tab still on a bundle of before, which downloads
  // FolkFriend's build under 'tuneIndex', can neither overwrite it nor be
  // mixed with it.
  storageKey: 'theSessionIndex',
  // LEGACY until 2027-06-18 — FolkFriend's build of TheSession's index kept under 'tuneIndex' (and its version under 'tuneIndexMeta'), not written since 2026-12-18 (535ec86): this key, its reading in indexStore.ts's keptIndex and in theSessionIndex.ts (loadTheSessionIndex, theSessionBuildDue), and their deletion in theSessionIndex.ts's dropLegacyCopy.
  legacyStorageKey: 'tuneIndex',
  tuneUrl: 'https://thesession.org/tunes/{tune}',
  settingUrl: 'https://thesession.org/tunes/{tune}#setting{setting}',
};

/** The indexes every user has, in their default order after the cards. */
export const BUILT_IN_INDEXES: readonly ExternalIndexDescriptor[] = [THESESSION_INDEX_DESCRIPTOR];

/** How often an index added from a link is looked at again: once a day, at
 *  the first recognition — a file that has not changed costs the server's
 *  "not modified". */
const USER_INDEX_MAX_AGE_DAYS = 1;

/** An index the user added (TuneAnalyserModuleData.externalIndexes), as a
 *  descriptor. */
const userIndexDescriptor = (e: UserIndexEntry): ExternalIndexDescriptor => ({ ...e, maxAgeDays: USER_INDEX_MAX_AGE_DAYS });

/** The indexes this user added, in the order added. */
export function userIndexesOf(user: { modules?: Record<string, unknown> }): ExternalIndexDescriptor[] {
  return (analyserModuleOf(user)?.externalIndexes ?? []).map(userIndexDescriptor);
}

/** The user's added indexes, as the page knows them — installed at start
 *  (installUserIndexes, main.ts), before anything is drawn. None in the
 *  recognition worker, which is handed the descriptors it loads, nor on a page
 *  without a library. */
let userIndexes: () => readonly ExternalIndexDescriptor[] = () => [];
let installedState: (() => { modules?: Record<string, unknown> }) | null = null;

export function installUserIndexes(state: () => { modules?: Record<string, unknown> }): void {
  userIndexes = () => userIndexesOf(state());
  installedState = state;
}

/** What the analyses received from elsewhere carry of indexes this device may
 *  not have (Analysis.indexVersions, Analysis.indexes): gathered once per
 *  state, since a list naming a tune per row asks once per row. */
let carried: { state: object; indexes: Map<string, UserIndexEntry>; versions: Map<string, CarriedIndexSetting> } | null = null;
function carriedNow(): NonNullable<typeof carried> | null {
  const state = installedState?.();
  if (!state) return null;
  if (carried?.state === state) return carried;
  const indexes = new Map<string, UserIndexEntry>();
  const versions = new Map<string, CarriedIndexSetting>();
  for (const a of Object.values(analyserModuleOf(state)?.sessions ?? {})) {
    for (const e of a.indexes ?? []) if (!indexes.has(e.id)) indexes.set(e.id, e);
    for (const [id, s] of Object.entries(a.indexVersions ?? {})) if (!versions.has(id)) versions.set(id, s);
  }
  carried = { state, indexes, versions };
  return carried;
}

/** A setting a received analysis carries, for an index this device has no
 *  copy of (indexStore.ts). */
export const carriedSettingOf = (settingId: string): CarriedIndexSetting | undefined => carriedNow()?.versions.get(settingId);

/** The descriptor of an index id, undefined for one this page does not know
 *  (and for the cards'): a built-in one, one the user added, or — for its name
 *  and pages only, never searched — one a received analysis names. */
export function externalIndexOf(id: string | null): ExternalIndexDescriptor | undefined {
  if (id === null) return undefined;
  return BUILT_IN_INDEXES.find(d => d.id === id) ?? userIndexes().find(d => d.id === id) ?? carriedNow()?.indexes.get(id);
}

/** Where the index is kept on this device. */
export const indexStorageKey = (d: ExternalIndexDescriptor): string => d.storageKey ?? `externalIndex:${d.id}`;

/** A link template, when it is a web page's. An index added by its address has
 *  that checked as it is read (indexFile.ts); one named by a received analysis
 *  has not been, and what comes out goes in an `href`. */
const webTemplate = (url: string | undefined): string | undefined => (url && /^https?:\/\//i.test(url) ? url : undefined);

/** The page of a tune — of its setting when it is one of the same index (a
 *  card's version of a TheSession tune has no page there: the tune's then) —
 *  or null when its index gives none. */
export function tuneLinkOf(tuneId: string, settingId?: string): string | null {
  const d = externalIndexOf(indexOfId(tuneId));
  if (!d) return null;
  const tune = encodeURIComponent(localIdOf(tuneId));
  const settingUrl = webTemplate(d.settingUrl);
  if (settingId && settingUrl && indexOfId(settingId) === d.id) {
    return settingUrl.replace('{tune}', tune).replace('{setting}', encodeURIComponent(localIdOf(settingId)));
  }
  return webTemplate(d.tuneUrl)?.replace('{tune}', tune) ?? null;
}

/** The tune a card is in a downloaded index, from its `externalId` — the same
 *  "{index}:{id}" as the merged index's ("thesession:55", indexedId.ts) — or
 *  null when its source is none of them (irishtune.info's, a card of one's
 *  own). Its versions then join that tune when recognised (cardIndex.ts), and
 *  a detection of it finds the card. */
export function indexedTuneIdOf(externalId: string | undefined): string | null {
  if (!externalId || !externalIndexOf(indexOfId(externalId)) || !localIdOf(externalId)) return null;
  return externalId;
}
