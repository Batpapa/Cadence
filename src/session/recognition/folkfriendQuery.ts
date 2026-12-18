import type { TuneSearch } from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import type { PlayedPitch } from './playedPitch';
import { pitchClassesForDisplay } from './contourShift';
import { signedKeyOffset, type WindowCandidate } from '../model';
import { FF_QUERY_REPASS_SIZE, FF_MIN_QUERY_LENGTH, INDEX_SEARCH_LOOPS } from '../sessionConfig';

// ── Querying the tune index ───────────────────────────────────────────────────
// Cadence's own index search (transcriptor/rust/src/search/, in the
// transcriptor's WebAssembly module since 2026-12-09), derived from FolkFriend's
// query engine, whose answers it gives byte for byte with Cadence's settings
// (indexSearchGolden.test.ts): the contour the unified decoder's notes make
// (unifiedRecognition.ts, transcriptor/src/recognition.ts), one pitch class a
// quaver, searched in every key against the index folded to pitch classes. The
// answers are FolkFriend's JSON, so what reads them did not change.

export interface RawQueryRecord {
  setting_id: string;
  setting: { tune_id: string; meter: string; mode: string; abc: string; dance: string; contour: string };
  display_name: string;
  score: number;
  /** The key it was found in: semitones above the written key, 0-11. */
  transpose?: number;
  /** The tune's other aligned (setting, transposition 0-11, score), best first
   *  (2026-11-08) — read by PlayedPitch. */
  other_keys?: [string, number, number][];
}

/** Query the tune index with a contour; empty list when the query errors out. */
// The Viterbi detector builds a per-tune score timeline across the whole
// recording, so it needs more headroom than a single online winner would.
// Started at 20 (2026-08-11); dropped to 10 the same day once a real dump
// showed a noisy window can put 8 different tuneIds above threshold at once —
// more candidates just means more of them clear the floor, not more signal
// (minCandidateProbability + the Viterbi decode itself handle whatever gets
// through regardless, but there's no reason to feed either more noise than
// needed).
export const TOP_N_CANDIDATES = 10;

/** A search set up to query as Cadence does: the tuned search (sessionConfig.ts,
 *  with the measurements), settings read in a loop. Pitch classes and every key are
 *  what the engine is: the index is folded as it is added. Before the settings go in
 *  (the loop's grams are made when the search is finished). */
export function configureForQuery(s: TuneSearch): void {
  s.set_num_repass(FF_QUERY_REPASS_SIZE);
  s.set_min_query_length(FF_MIN_QUERY_LENGTH);
  s.set_circular(INDEX_SEARCH_LOOPS);
}

// ── The index in, setting by setting ─────────────────────────────────────────
// One call a setting rather than the index as one JSON text: the module's
// memory never shrinks, and the whole index as one text took twice the memory
// the index itself does. A field reads as it would from the index's JSON text
// (the engine's add_index_json): a string as itself, a number or a boolean as
// its text, anything else as empty — a setting with no tune left out.

/** A field as the engine reads it from JSON text; undefined for none. */
function fieldText(v: unknown): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
}

/** An index's settings into the search; of two settings with the same id, the
 *  last added is kept (as Object.assign would). `finish` once every index is in. */
export function addSettings(s: TuneSearch, settings: Record<string, unknown>): void {
  for (const id in settings) {
    const v = settings[id];
    if (!v || typeof v !== 'object') continue;
    const x = v as Record<string, unknown>;
    const tune = fieldText(x.tune_id);
    if (tune === undefined) continue;
    s.add_setting(id, tune, fieldText(x.meter) ?? '', fieldText(x.mode) ?? '', fieldText(x.abc) ?? '',
      fieldText(x.dance) ?? '', fieldText(x.contour) ?? '', fieldText(x.source));
  }
}

/** The tunes' names into the search (a tune named before: replaced). */
export function addAliases(s: TuneSearch, aliases: Record<string, unknown>): void {
  for (const tune in aliases) {
    const names = aliases[tune];
    s.set_aliases(tune, Array.isArray(names) ? names.map(fieldText).filter((n): n is string => n !== undefined) : []);
  }
}

/** A tune's settings in the loaded index, as [settingId, setting]; none for a
 *  tune it does not hold. */
export function settingsOf<S>(s: TuneSearch, tuneId: string): Array<[string, S]> {
  return JSON.parse(s.settings_of(tuneId)) as Array<[string, S]>;
}

/** The loaded index, asked for windows' candidates. */
export class TuneQuery {
  constructor(
    private readonly s: TuneSearch,
    private readonly playedPitch: PlayedPitch,
  ) {}

  private readonly contours = new Map<string, Map<string, string>>();

  /** A setting's contour in the loaded index, null when it has none: the score
   *  tuneTracker.ts follows. The tracker asks the same few tunes every window,
   *  so the last 256 tunes are kept. */
  contourOf(tuneId: string, settingId: string): string | null {
    let m = this.contours.get(tuneId);
    if (!m) {
      const list = settingsOf<{ contour?: string }>(this.s, tuneId);
      m = new Map(list.map(([id, s]) => [id, s.contour ?? ''] as [string, string]));
      this.contours.set(tuneId, m);
      if (this.contours.size > 256) this.contours.delete(this.contours.keys().next().value!);
    }
    return m.get(settingId) || null;
  }

  private candidates(raw: RawQueryRecord[], tuning: number | undefined): WindowCandidate[] {
    return raw.map(r => {
      const c: WindowCandidate = {
        tuneId: r.setting.tune_id,
        settingId: r.setting_id,
        dance: r.setting.dance,
        meter: r.setting.meter,
        score: r.score,
      };
      // Empty when the index has no name for the tune. As the index writes it
      // ("Kesh, The"): put in natural order where it is shown
      // (tuneDisplayName.ts's shownIndexName), not here — until 2026-12-18 it
      // was, on FolkFriend's names, in lower case.
      if (r.display_name) c.title = r.display_name;
      // Stored only when off the written key: most windows are not, and every
      // window of an analysis is kept.
      const transpose = signedKeyOffset(r.transpose ?? 0);
      if (transpose !== 0) c.transpose = transpose;
      this.playedPitch.annotate(c, r, tuning);
      return c;
    });
  }

  /** Candidate query (2026-08-18): the engine's first 20 tunes (FolkFriend's
   *  `run_transcription_query`, not its `_debug` variant), then sliced to
   *  TOP_N_CANDIDATES below. The untruncated ~100-candidate `_debug` query was
   *  tried first and dropped (explicit user call, "c'est un peu beaucoup") — it roughly
   *  doubled per-window IndexedDB storage for no feature the 2026-08-17/18
   *  noise study actually needed (every feature there — margin,
   *  candidatesAbove20/30/40/50, sum_top5/10 — only ever looks at the top 10). */
  query(contour: string, tuning: number | undefined): WindowCandidate[] {
    const raw = JSON.parse(this.s.query(contour)) as RawQueryRecord[];
    // cut before mapping: the played pitch reads the engine's settings of each tune
    return this.candidates(raw.slice(0, TOP_N_CANDIDATES), tuning);
  }

  /** `contour` queried against these tunes alone, as if the index held nothing
   *  else (no source order), one candidate a tune — what FolkFriend answered from
   *  a short-lived instance loaded with their settings and names. A tune the
   *  index does not hold is left out. */
  shortlist(contour: string, tuneIds: string[], tuning: number | undefined): WindowCandidate[] {
    return this.candidates(JSON.parse(this.s.shortlist(contour, tuneIds)) as RawQueryRecord[], tuning);
  }

  /** The contour written as ABC, for display (FolkFriend's contour_to_abc); null
   *  when it cannot be, a contour with no note. */
  abcOf(contour: string): string | null {
    // only pitch-class symbols survive, each mapped to a symbol the engine reads
    return this.s.contour_to_abc(pitchClassesForDisplay(contour)) ?? null;
  }
}
