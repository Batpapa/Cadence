import type { TuneSort, FilterState } from '../../types';
import { hasRecognisedSetting, keyOffsetOf, type Analysis, type Detection } from '../model';
import { transposeMode } from '../keyName';
import { titleOrUnnamed } from '../unnamedTune';
import { knownPauses } from '../pauses';
import { chainsOf } from '../timelineModel';
import { localDayRange } from '../../services/reviewRange';

// ── What this scene actually plays ───────────────────────────────────────────
// Asked for from the field (2026-09-11), and it is the interesting half of the
// request: "faire des paquets de tunes que je ne connais pas, classés par ordre
// de ceux que j'ai le plus entendus, mais que je n'ai pas encore bossés". The
// user was keeping that list in a spreadsheet with colour gradients.
//
// The sessions already hold the answer — every detection carries a tune id —
// it had simply never been read across sessions rather than within one. A leaf
// on purpose: SessionLibrary reaches the store, which reaches the Drive
// client, which touches localStorage on import, so anything with a decision
// in it has to live out here to be testable at all.

/** One tune, seen across every session. */
export interface TuneRankRow {
  tuneId: string;
  /** The newest detection's stored title, left raw — the view resolves the
   *  presentable one through `tuneName()` (card name, else the index, else
   *  this re-cased, else the index and number). A set's: its tunes', joined. */
  title?: string;
  /** Detections in total. A tune played four times in one evening counts four
   *  times: that IS how often it was heard. */
  count: number;
  /** How many different sessions it appeared in. The discriminator the total
   *  cannot give — four passes in one night is a set someone was drilling,
   *  four nights is a tune the scene actually plays. */
  sessions: number;
  /** Whether ANY detection of it was hearted. One heart is the user saying
   *  "this one", and no amount of un-hearted passes elsewhere unsays it. */
  liked: boolean;
  /** Epoch ms of the last time it was actually played — the recording's t=0
   *  plus the detection's own offset into it (see heardAt), not merely the date
   *  of the evening. null when every session it appears in is undated (imports
   *  start with no date). */
  lastHeard: number | null;
}

function sessionTime(session: Analysis): number | null {
  if (!session.date) return null;
  const ms = Date.parse(session.date);
  return Number.isNaN(ms) ? null : ms;
}

/** When a tune was ACTUALLY played: the recording's t=0 plus how far into it
 *  the detection sits.
 *
 *  The offset is not a detail. Without it every tune in one evening carries the
 *  same instant, so "heard most recently" cannot order them at all and the
 *  tie-break decides instead — and worse, across two overlapping evenings it
 *  gets the answer wrong: a tune at 23:30 of a session that began at 20:00 is
 *  more recent than one at 23:05 of a session that began at 23:00, which
 *  comparing the two START times reverses.
 *
 *  null stays null: an offset into an undated recording is still no date. */
function heardAt(sessionStart: number | null, detectionStart: number): number | null {
  return sessionStart === null ? null : sessionStart + detectionStart * 1000;
}

/** Every tune any session recognised, most heard first.
 *
 *  Grouped by `tuneId` and not by name: two spellings of the same reel are one
 *  tune, and the id is the only thing that says so. The name kept is the one
 *  from the most recent detection — where a name was corrected, the correction
 *  is the newer of the two. "Most recent" means the moment the tune was
 *  PLAYED, offset included (see heardAt), so two passes in one evening are
 *  told apart rather than tying.
 *
 *  Ties are broken by session spread, then by name, so the order is total and
 *  the list does not reshuffle under the reader between two identical states. */
export function rankDetectedTunes(sessions: Analysis[]): TuneRankRow[] {
  const byTune = new Map<string, { row: TuneRankRow; sessionIds: Set<string>; newest: number }>();

  for (const session of sessions) {
    const sessionAt = sessionTime(session);
    for (const ann of session.annotations ?? []) {
      if (!ann.tuneId) continue;
      const at = heardAt(sessionAt, ann.start);
      const found = byTune.get(ann.tuneId);
      if (!found) {
        byTune.set(ann.tuneId, {
          row: {
            tuneId: ann.tuneId,
            title: ann.title,
            count: 1,
            sessions: 1,
            liked: ann.liked,
            lastHeard: at,
          },
          sessionIds: new Set([session.id]),
          // Undated sessions must not win the "newest name" contest against a
          // dated one, but they have to beat nothing at all.
          newest: at ?? -Infinity,
        });
        continue;
      }
      found.row.count++;
      found.row.liked ||= ann.liked;
      found.sessionIds.add(session.id);
      found.row.sessions = found.sessionIds.size;
      if (at !== null && (found.row.lastHeard === null || at > found.row.lastHeard)) {
        found.row.lastHeard = at;
      }
      if ((at ?? -Infinity) >= found.newest) {
        found.newest = at ?? -Infinity;
        found.row.title = ann.title;
      }
    }
  }

  return [...byTune.values()]
    .map(v => v.row)
    .sort((a, b) =>
      b.count - a.count
      || b.sessions - a.sessions
      || titleOrUnnamed(a).localeCompare(titleOrUnnamed(b)));
}

// `TuneSort` lives in types.ts, beside `LibrarySort`, because it travels in
// the route. `alpha` is its default — the ranking by occurrences is what this
// screen is FOR, but a list you cannot find a name in is a report rather than
// a tool, and the count is one click away.

/** Every criterion starts in its natural order, which `sortTuneRows` now
 *  builds directly — so the useful direction is simply "not reversed", for all
 *  three. Same default as the card library's (`?? false`), and the reason the
 *  per-criterion table this used to be no longer has anything to say. */
export const TUNE_SORT_DEFAULT_ASC = false;

/** Orders the rows, and never leaves two of them interchangeable.
 *
 *  Every comparator falls through to the same total order — count, then
 *  spread, then name — so a list cannot quietly reshuffle between two renders
 *  of identical data. The name is passed in rather than read here: it comes
 *  from the card, else the index, else a re-casing, and none of that belongs
 *  in a pure function. */
export function sortTuneRows<T extends { row: TuneRankRow; name: string }>(
  rows: T[], mode: TuneSort, asc: boolean,
): T[] {
  const tiebreak = (a: T, b: T) =>
    b.row.count - a.row.count
    || b.row.sessions - a.row.sessions
    || a.name.localeCompare(b.name);

  // Each criterion's NATURAL order — the one worth landing on: names A→Z,
  // and for the two questions ("most heard", "heard most recently") the answer
  // at the top. `asc` then flips the whole thing.
  const primary = (a: T, b: T): number => {
    switch (mode) {
      case 'alpha':
        return a.name.localeCompare(b.name);
      case 'count':
        return b.row.count - a.row.count;
      case 'lastHeard':
        // A tune nobody has dated sorts as the oldest thing there is — an
        // unknown date is not a recent one, the same call "Detected in" makes.
        // Reversing the list does carry it to the top, exactly as the card
        // library's never-reviewed cards travel with theirs.
        return (b.row.lastHeard ?? -Infinity) - (a.row.lastHeard ?? -Infinity);
    }
  };

  // Sorted, THEN reversed — never a flipped comparator. This is the card
  // library's own shape (views/library.tsx: `if (sortAsc) filtered.reverse()`)
  // and it matters twice over. It keeps the tie-break travelling with the
  // primary key rather than staying put while everything else turns over; and
  // it makes `sortAsc: false` mean the same thing on both screens. It did not:
  // this used to flip the comparator instead, so at an identical arrow the two
  // lists ran opposite ways (2026-09-12).
  const sorted = [...rows].sort((a, b) => primary(a, b) || tiebreak(a, b));
  return asc ? sorted.reverse() : sorted;
}

/** Every detection of one tune, newest session first, each with where it is.
 *
 *  The same shape the search results already use, for the same reason: two
 *  passes through a tune are two moments in a recording and two places to
 *  land, never one row saying "3 times". */
export interface TuneOccurrence {
  /** The whole analysis, not just its id: the row's own controls need its
   *  name, its duration and its date — extracting a clip and attaching it are
   *  done from here now, exactly as inside the analysis itself. */
  session: Analysis;
  detection: Detection;
}

export function occurrencesOf(sessions: Analysis[], tuneId: string): TuneOccurrence[] {
  const out: Array<TuneOccurrence & { at: number | null }> = [];
  for (const session of sessions) {
    const at = sessionTime(session);
    for (const ann of session.annotations ?? []) {
      if (ann.tuneId === tuneId) out.push({ session, detection: ann, at });
    }
  }
  // Newest session first — and an undated one last rather than first, the same
  // call "Detected in" makes: an unknown date is not a very old one.
  return out
    .sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.detection.start - b.detection.start)
    .map(({ at: _at, ...rest }) => rest);
}

/** One section of chips that reads values off each PASS: the analysis it is
 *  in, its tune type, its key. */
export interface PassFacet {
  chips: ReadonlyMap<string, FilterState>;
  /** Several included chips: any of them (true), or all of them (false). */
  or: boolean;
  /** Every chip key the pass answers to. Usually one — a type, a key — but a
   *  pass is in its analysis AND in every folder above that analysis, so the
   *  analyses section hands back all of them. Empty when nothing is known. */
  valuesOf: (d: Detection, session: Analysis) => readonly string[];
}

/** The same analyses holding only the passes the chips let through — new
 *  objects, so an analysis's own list, the one its summary screen shows, is
 *  never touched.
 *
 *  Filtering PASSES rather than tunes is what keeps the numbers honest
 *  (decided with the user, 2026-09-13). A key belongs to a pass, not to a tune:
 *  two passes through one reel can match settings in two different keys. So
 *  "heard in D major" has to count only what was heard in D major — and the
 *  ranking, the last-heard date and the heart all follow from what is left,
 *  with nothing of their own to adjust. The analyses section follows the same
 *  rule, for the same reason: a tune pinned to one evening counts that evening.
 *
 *  "All of" is not asked of a pass: no pass is in D major AND G major. It is
 *  asked of the TUNE. The passes kept are the same as for "any of", and a tune
 *  stays only if, between them, its passes carry every value included. "D major
 *  and G major" is then the tunes heard in both, counted over those passes —
 *  and "Winter and Summer", two folders, the tunes heard in both seasons. */
export function filterByFacets(sessions: Analysis[], facets: readonly PassFacet[]): Analysis[] {
  const kept = sessions.map(s => ({
    ...s,
    annotations: (s.annotations ?? []).filter(d => facets.every(f => passesChips(f.valuesOf(d, s), f.chips))),
  }));

  // One included chip reads the same either way; only two or more can differ.
  const strict = facets
    .map(facet => ({ facet, needed: [...facet.chips].filter(([, st]) => st === 'include').map(([k]) => k) }))
    .filter(({ facet, needed }) => !facet.or && needed.length > 1);
  if (strict.length === 0) return kept;

  const carried = new Map<string, Set<string>[]>();
  for (const s of kept) {
    for (const d of s.annotations) {
      let sets = carried.get(d.tuneId);
      if (!sets) { sets = strict.map(() => new Set<string>()); carried.set(d.tuneId, sets); }
      strict.forEach(({ facet }, i) => {
        for (const v of facet.valuesOf(d, s)) sets[i]!.add(v);
      });
    }
  }
  const hasAll = (tuneId: string) => {
    const sets = carried.get(tuneId);
    return !!sets && strict.every(({ needed }, i) => needed.every(k => sets[i]!.has(k)));
  };
  return kept.map(s => ({ ...s, annotations: s.annotations.filter(d => hasAll(d.tuneId)) }));
}

/** Whether one pass gets through a section of chips, on its own.
 *
 *  An excluded chip removes every pass that answers to it — whatever else that
 *  pass also answers to, so a folder included with one evening in it excluded
 *  is that folder without that evening. Once any chip is included, a pass has
 *  to answer to at least one of them; "all of" is the tune's business, see
 *  filterByFacets. A pass with no value — its key, on a device without the
 *  recognition index — matches no chip at all: it survives an exclusion and
 *  fails an inclusion, since nothing says it is, or is not, what was asked for. */
export function passesChips(values: readonly string[], chips: ReadonlyMap<string, FilterState>): boolean {
  let anyInclude = false;
  let included = false;
  for (const [key, state] of chips) {
    const carried = values.includes(key);
    if (state === 'include') { anyInclude = true; included ||= carried; }
    else if (carried) return false;
  }
  return !anyInclude || included;
}

/** Whether a row whose values are ALL these gets through a section of chips,
 *  "all of" included: the card library's grammar (excludes a hard AND, the
 *  includes any or all of them). For what a row carries as a whole — a card's
 *  decks, a card's tags, a set's tunes between them. */
export function passesChipsAll(values: readonly string[], chips: ReadonlyMap<string, FilterState>, or: boolean): boolean {
  if (!passesChips(values, chips)) return false;
  if (or) return true;
  return [...chips].every(([k, st]) => st !== 'include' || values.includes(k));
}

/** The one chip of the date facet below — never shown, never in a route. */
const IN_RANGE = 'in';

/** "Detected between" (2026-11-05): a section with one implicit chip, so it
 *  filters PASSES like the analyses do — the counts, the last-heard date and
 *  the heart are then those of the period, and the other sections grey out
 *  what it has removed (availOf) with no code of their own. null when no day
 *  is set, so an empty range costs nothing.
 *
 *  A pass is dated when it was PLAYED, offset included (heardAt), as the
 *  "last heard" sort reads it. A pass of an undated analysis has no date and so
 *  falls outside as soon as either end is set — said in the help. A set is in
 *  the period when one of its tunes is (rankDetectedSets asks its tunes). */
export function detectedRangeFacet(from: string, to: string): PassFacet | null {
  const { fromTs, toTs } = localDayRange(from, to);
  if (fromTs === null && toTs === null) return null;
  return {
    chips: new Map([[IN_RANGE, 'include']]),
    or: true,
    valuesOf: (d, s) => {
      const at = heardAt(sessionTime(s), d.start);
      return at !== null && (fromTs === null || at >= fromTs) && (toTs === null || at <= toTs) ? [IN_RANGE] : [];
    },
  };
}

// ── Sets, beside the tunes (2026-10-19) ──────────────────────────────────────
// A set heard is a chain (timelineModel.ts's withChains): tunes played with no
// silence between them. Two chains are the SAME set when they hold the same
// tunes in the same order — the rule that also ties one to a set card. A set
// row reuses TuneRankRow whole, its `tuneId` being the set's key, so every
// sort, selection and open/close below works on it unchanged.

/** Whether a set gets through a section of chips: its tunes' values taken
 *  together, as a tune's passes are (filterByFacets) — "all of" asks the set
 *  to carry every value included, between its tunes. */
function chainPasses(values: readonly string[], facet: PassFacet): boolean {
  return passesChipsAll(values, facet.chips, facet.or);
}

/** A set row's key: never a TheSession id, so nothing mistakes one for a tune. */
export const SET_KEY_PREFIX = 'set:';

export function setKeyOf(tuneIds: readonly string[]): string {
  return SET_KEY_PREFIX + tuneIds.join(',');
}

/** The tune ids of a set key, or null for a tune's. */
export function tuneIdsOfSetKey(key: string): string[] | null {
  return key.startsWith(SET_KEY_PREFIX) ? key.slice(SET_KEY_PREFIX.length).split(',') : null;
}

/** One time a set was played, and where. */
export interface SetOccurrence {
  session: Analysis;
  chain: Detection[];
}

/** Every chain of every analysis, kept when it gets through the chips — a set
 *  answers to a chip when one of its tunes does (a jig set with a slide in it
 *  is under both) — then grouped into sets.
 *
 *  Read off the analyses as they ARE, never off the pass-filtered copies the
 *  tunes are ranked from: taking a tune out of an analysis would cut its set
 *  in two and invent two sets nobody played. */
export function rankDetectedSets(
  sessions: Analysis[],
  facets: readonly PassFacet[],
  likedOf: (session: Analysis, chain: Detection[]) => boolean,
): { rows: TuneRankRow[]; occurrences: Map<string, SetOccurrence[]> } {
  const byKey = new Map<string, { row: TuneRankRow; sessionIds: Set<string>; list: Array<SetOccurrence & { at: number | null }> }>();
  for (const session of sessions) {
    const sessionAt = sessionTime(session);
    for (const chain of chainsOf(session.annotations ?? [], session.duration, knownPauses(session))) {
      if (!facets.every(f => chainPasses(chain.flatMap(d => f.valuesOf(d, session)), f))) continue;
      const key = setKeyOf(chain.map(d => d.tuneId));
      const at = heardAt(sessionAt, chain[0]!.start);
      const liked = likedOf(session, chain);
      let found = byKey.get(key);
      if (!found) {
        found = {
          row: { tuneId: key, title: chain.map(d => titleOrUnnamed(d)).join(' / '), count: 0, sessions: 0, liked: false, lastHeard: null },
          sessionIds: new Set(),
          list: [],
        };
        byKey.set(key, found);
      }
      found.row.count++;
      found.row.liked ||= liked;
      found.sessionIds.add(session.id);
      found.row.sessions = found.sessionIds.size;
      if (at !== null && (found.row.lastHeard === null || at > found.row.lastHeard)) found.row.lastHeard = at;
      found.list.push({ session, chain, at });
    }
  }
  const occurrences = new Map<string, SetOccurrence[]>();
  for (const [key, v] of byKey) {
    occurrences.set(key, v.list
      .sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.chain[0]!.start - b.chain[0]!.start)
      .map(({ at: _at, ...rest }) => rest));
  }
  return { rows: [...byKey.values()].map(v => v.row), occurrences };
}

// ── What an export says about one row (2026-10-28) ───────────────────────────
// The list shows a count; a file can carry what the screen has no room for.
// Read off the SAME hearings the row was counted from — the passes the chips
// let through — so the file never disagrees with the number beside the name.

export interface HeardFacts {
  /** Every tune type heard, in first-heard order: a set mixing a jig and a
   *  slide carries both. */
  dances: string[];
  /** Every key heard — a key belongs to a pass, so one reel can carry two. */
  keys: string[];
  /** Hearings the user vouched for. A set's counts only when each of its
   *  tunes was confirmed: half a set confirmed is not a confirmed set. */
  confirmed: number;
}

/** A hearing is one pass for a tune, one chain for a set. `keyOf` comes from
 *  the recognition index, which only the view holds. */
export function heardFacts(hearings: readonly Detection[][], keyOf: (d: Detection) => string | undefined): HeardFacts {
  const dances = new Set<string>();
  const keys = new Set<string>();
  let confirmed = 0;
  for (const hearing of hearings) {
    for (const d of hearing) {
      if (d.dance) dances.add(d.dance);
      const key = keyOf(d);
      if (key) keys.add(key);
    }
    if (hearing.length > 0 && hearing.every(d => d.userConfirmed)) confirmed++;
  }
  return { dances: [...dances], keys: [...keys], confirmed };
}

/** The key a pass was PLAYED in: its setting's written mode (`writtenMode`,
 *  from the recognition index, which only the view holds), moved by the key it
 *  was heard in (keyOffsetOf) — the key the detection cards say. None for a
 *  tune named by hand (2026-12-23): its setting is TheSession's first one for
 *  want of any, which nobody heard, and no key is said for it anywhere else
 *  (hasRecognisedSetting, the user's rule of 2026-10-15). Before, the chips and
 *  the TXT/CSV export gave it that setting's written key. */
export function playedModeOf(d: Detection, writtenMode: (settingId: string) => string | undefined): string | undefined {
  if (!hasRecognisedSetting(d)) return undefined;
  const mode = writtenMode(d.settingId);
  return mode ? transposeMode(mode, keyOffsetOf(d) ?? 0) : undefined;
}
