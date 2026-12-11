import { learnedLevel, takeCounts, SILENT_DB, type TakeLevel } from '../../transcriptor/src/unified/takeLevel.ts';
import type { LevelHistory } from '../../transcriptor/src/unified/recipe.ts';

// ── The device's sound level, learned (2026-12-08, decoder unification) ──────
// The unified decoder starts each listening with a guess of how loud the
// music will be (its level prior): without it, the first seconds are judged
// against what little has been heard — a silent opening heard as notes. The
// guess is the device's own: its recent takes' music level and background
// (transcriptor/src/unified/takeLevel.ts), the median of each. Until there is
// one, the decoder's 24 dB.
//
// Per DEVICE, in localStorage, never synced: a microphone's level is the
// device's (and its distance to the player), not the user's — the same as the
// Play-along's capture latency. And per kind of source: the device's own
// sound (a captured tab, a video) has nothing to do with its microphone.
// Only takes of 20 s or more count (takeCounts).

const KEY = 'cadence_sound_level';
/** Takes kept per kind of source: the median of the recent ones. */
const KEEP = 9;

export type LevelSource = 'mic' | 'device';

interface StoredTake extends TakeLevel { id: string; at: number }
type Stored = Partial<Record<LevelSource, StoredTake[]>>;

function read(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' ? v as Stored : {};
  } catch {
    return {};
  }
}

/** A take that can be read: its numbers finite, and levels a frame with sound has. A level under
 *  SILENT_DB is digital silence measured as a level (takes kept before 08-12-2026 counted the
 *  zeros of a live gap or of a lost microphone: an F of -240 dB): the take is not read, and the
 *  next take recorded leaves it out — the stored shape unchanged. */
const valid = (t: StoredTake): boolean => !!t && typeof t === 'object'
  && Number.isFinite(t.M) && Number.isFinite(t.F) && Number.isFinite(t.seconds)
  && t.M >= SILENT_DB && t.F >= SILENT_DB;

/** What the decoder is told for `source` on this device: {} without history. */
export function learnedSoundLevel(source: LevelSource): LevelHistory {
  const takes = read()[source];
  return Array.isArray(takes) ? learnedLevel(takes.filter(valid)) : {};
}

/** The take `id` of `source` as measured so far — again as it goes on, the
 *  same take replaced: a page closed mid-take keeps what it had measured.
 *  Ignored while it is too short to count. */
export function recordSoundLevel(source: LevelSource, id: string, take: TakeLevel): void {
  if (!takeCounts(take) || !valid({ ...take, id, at: 0 })) return;
  const all = read();
  const list = (Array.isArray(all[source]) ? all[source]! : []).filter(t => valid(t) && t.id !== id);
  list.push({ id, at: Date.now(), M: take.M, F: take.F, seconds: take.seconds });
  all[source] = list.slice(-KEEP);
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch { /* private mode, or full: the next take tries again */ }
}
