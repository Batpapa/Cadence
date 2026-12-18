import type { TuneSearch } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import type { RawQueryRecord } from './folkfriendQuery';
import { configureForQuery, settingsOf } from './folkfriendQuery';
import { FF_QUERY_REPASS_SIZE } from '../sessionConfig';

// ── Twins: the same tune under another id (2026-12-18) ───────────────────────
// An index holds the same tune more than once: posted twice on TheSession
// under two names, a tune of a card that is not linked to TheSession's, a
// third-party index that has it too. The detection confirmation modal shows,
// for the version a detection names, the tunes the merged search holds for the
// same one (AlternatesPopover.tsx, DetectionTwins.tsx). Display only: nothing
// is merged, nothing stored on a detection, and the recognition never reads it.
//
// Found with the search as it is loaded — every index switched on, the cards
// among them, so a twin may be in another index — and worked out when a
// detection is opened, never during a recognition nor ahead of time over the
// index (the user).
//
// The rule (the user's, 2026-12-18): what is compared is the VERSION the
// detection names — the one the modal shows — not its tune. A tune's other
// versions may be another tune altogether: one posted under the wrong name
// (London Lasses' 15641 is Castlemahon Lasses note for note, its 8 others are
// London Lasses), a set posted as one version. So for the version s:
//   1. candidates: s against the whole index (NEIGHBOURS + 1 tunes, its own
//      among them), the best score kept for each other tune, down to
//      SCAN_FLOOR. A tune of another meter class is none (meterClass): the same
//      melody in another type is a twin only in the same meter (the user).
//   2. a version b of a candidate B matches s when each is found in the other
//      at MATCH at least, each way in a search of the other alone: b against s
//      alone, s against b alone. Both ways: a short version inside a long one
//      is found one way only (0.19 one way, 0.67 the other, between two
//      different tunes).
//   3. B is a twin when at least a third of its versions (rounded up) match s:
//      a tune of one version, that one; a tune of 9, three of them — one
//      version posted under B's name does not make B the same tune.
//   No transitivity: each version has its own twins.
//
// Measured on recordings of real sessions and on an index maintainer's own
// merges, outside the repository: at MATCH 0.6, 25 of 27 pairs found from the
// versions detected are the same tune; a merge is found from 58 % of the
// versions of its two tunes, and from at least one in 95 %. At 0.55, a fifth
// of the pairs added are not (generic jigs).

/** Neighbours asked of the whole index. */
const NEIGHBOURS = 30;
/** Settings re-aligned after the n-gram pass for these whole-setting queries
 *  (the recognition's windows keep FF_QUERY_REPASS_SIZE): set for the twins
 *  alone, and put back before anything else asks the search. */
export const TWINS_REPASS = 1000;
const SCAN_FLOOR = 0.35;
/** The most tunes a query answers (TuneSearch.query_n). */
const QUERY_N_MAX = 100;
const MATCH = 0.6;
/** The share of a candidate's versions that must match. */
const MATCHED_SHARE = 1 / 3;

/** Says which rule a cached answer was made by: a change to the rule above
 *  makes every answer kept again (twinsKey.ts). */
export const TWINS_RULE_VERSION = 2;

/** A tune of the search's answer, as the rule reads it. */
export interface TwinCandidate {
  tuneId: string;
  /** The setting that scored. */
  settingId: string;
  score: number;
  meter: string;
  dance: string;
  /** The tune's name as the index writes it; absent when it has none. */
  title?: string;
}

/** A setting as the rule reads it. */
export interface TwinSetting {
  settingId: string;
  /** In pitch classes (pitchClassContour): what a query is made of. */
  contour: string;
  meter: string;
}

/** What the rule asks of the search. */
export interface TwinSearch {
  /** The best `n` tunes of the whole index for a contour, best first. */
  nearest(contour: string, n: number): TwinCandidate[];
  /** How well `query` is found in each of `contours`, each in a search of
   *  that one alone: one score each, 0 where it is not found. */
  scoresIn(query: string, contours: string[]): number[];
  /** How well each of `queries` is found in `contour` alone. */
  scoresAgainst(queries: string[], contour: string): number[];
  /** A tune's settings in the index's order; none for a tune it does not hold. */
  settings(tuneId: string): TwinSetting[];
}

export interface Twin {
  tuneId: string;
  /** Its version that matches the detection's best: what its score button opens. */
  settingId: string;
  /** As the index writes it ("Kesh, The"); shown through tuneName (tuneNames.ts). */
  title?: string;
  dance: string;
  meter: string;
  /** That version's match, 0-1: the lower of its two ways. */
  score: number;
}

/** A meter's class: its numerator with its factors of 2 removed — a tune
 *  written in 6/8 or in 12/8 is the same thing (the user): 3 = 6 = 12 = 24,
 *  2 = 4 = 8 = 16, 5 = 10 = 20, 7 = 14 = 28. Null when the meter does not
 *  say one ("", "C", "free"). */
export function meterClass(meter: string): number | null {
  let n = parseInt(meter, 10);
  if (!(n > 0)) return null;
  while (n % 2 === 0) n /= 2;
  return n;
}

/** Two meters a twin may join. A meter that says no number filters nothing:
 *  TheSession gives every tune one, an index or a card may not. */
const sameMeterClass = (a: number | null, b: string): boolean => {
  const c = meterClass(b);
  return a === null || c === null || a === c;
};

const CONTOUR_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV';

/** A contour folded to pitch classes ('a'..'l'), as the search folds the
 *  index — what a query is made of. */
export function pitchClassContour(contour: string): string {
  let out = '';
  for (const ch of contour) {
    const i = CONTOUR_CHARS.indexOf(ch);
    if (i >= 0) out += CONTOUR_CHARS[i % 12];
  }
  return out;
}

/** The twins of the version `settingId` of `tuneId` in `search` (see the
 *  header), best first. None for a version the search does not hold. */
export function findTwins(search: TwinSearch, tuneId: string, settingId: string): Twin[] {
  const s = search.settings(tuneId).find(x => x.settingId === settingId);
  if (!s) return [];
  const cls = meterClass(s.meter);
  const best = new Map<string, TwinCandidate>();
  for (const r of search.nearest(s.contour, NEIGHBOURS + 1)) {
    if (r.tuneId === tuneId || r.score < SCAN_FLOOR || !sameMeterClass(cls, r.meter)) continue;
    if (r.score > (best.get(r.tuneId)?.score ?? 0)) best.set(r.tuneId, r);
  }
  const out: Twin[] = [];
  for (const r of best.values()) {
    const versions = search.settings(r.tuneId);
    if (versions.length === 0) continue;
    // s in each of B's versions alone, and each of them in s alone.
    const contours = versions.map(b => b.contour);
    const back = search.scoresIn(s.contour, contours);
    const matches = search.scoresAgainst(contours, s.contour).map((m, i) => Math.min(m, back[i] ?? 0));
    if (matches.filter(m => m >= MATCH).length < Math.ceil(MATCHED_SHARE * versions.length)) continue;
    const top = matches.indexOf(Math.max(...matches));
    out.push({
      tuneId: r.tuneId, settingId: versions[top]!.settingId, ...(r.title ? { title: r.title } : {}),
      dance: r.dance, meter: r.meter, score: matches[top]!,
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The rule on a loaded search (the recognition worker's, ffWorker.ts): its
 *  repass set to TWINS_REPASS for these queries alone, and put back to the
 *  recognition's before returning — synchronous, so no window's query can come
 *  in between. `newSearch`: an empty search of the same engine, for the
 *  searches of one side alone (a few versions each, let go at once). */
export function twinsInSearch(s: TuneSearch, tuneId: string, settingId: string, newSearch: () => TuneSearch): Twin[] {
  /** `ask` of a search of these contours alone, each a tune of its own
   *  named by its place, set up as the loaded search is (the loop, the
   *  shortest query); let go after. */
  const withSearchOf = <T>(contours: string[], ask: (alone: TuneSearch) => T): T => {
    const alone = newSearch();
    try {
      configureForQuery(alone);
      alone.set_num_repass(TWINS_REPASS);
      contours.forEach((c, i) => alone.add_setting(String(i), String(i), '', '', '', '', c, undefined));
      alone.finish();
      return ask(alone);
    } finally {
      alone.free();
    }
  };
  const search: TwinSearch = {
    nearest: (contour, n) => (JSON.parse(s.query_n(contour, n)) as RawQueryRecord[]).map(r => ({
      tuneId: r.setting.tune_id, settingId: r.setting_id, score: r.score,
      meter: r.setting.meter, dance: r.setting.dance, ...(r.display_name ? { title: r.display_name } : {}),
    })),
    scoresIn: (query, contours) => {
      const out: number[] = [];
      // The search answers QUERY_N_MAX tunes at most.
      for (let at = 0; at < contours.length; at += QUERY_N_MAX) {
        const part = contours.slice(at, at + QUERY_N_MAX);
        out.push(...withSearchOf(part, alone => {
          const found = new Map((JSON.parse(alone.query_n(query, part.length)) as RawQueryRecord[]).map(r => [r.setting_id, r.score]));
          return part.map((_, i) => found.get(String(i)) ?? 0);
        }));
      }
      return out;
    },
    scoresAgainst: (queries, contour) => withSearchOf([contour], alone =>
      queries.map(q => (JSON.parse(alone.query_n(q, 1)) as RawQueryRecord[])[0]?.score ?? 0)),
    settings: id => settingsOf<{ contour?: string; meter?: string }>(s, id)
      .map(([sid, x]) => ({ settingId: sid, contour: pitchClassContour(x.contour ?? ''), meter: x.meter ?? '' })),
  };
  s.set_num_repass(TWINS_REPASS);
  try {
    return findTwins(search, tuneId, settingId);
  } finally {
    s.set_num_repass(FF_QUERY_REPASS_SIZE);
  }
}
