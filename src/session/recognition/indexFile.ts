// ── An index file, read and checked ──────────────────────────────────────────
// FolkFriend's format is the norm (externalIndex.ts): `settings` — setting id →
// { tune_id, meter, mode, abc, dance, contour } — and `aliases` — tune id →
// names, the first one shown. What an index from elsewhere may leave out
// (2026-12-07, the user):
//   - `contour`: made here from the ABC by Cadence's reader (abcContour.ts,
//     since 2026-12-18; until then abc2midi, as FolkFriend's builder makes
//     it), without the ornaments — an index of ABC alone is enough;
//   - `aliases`, and any tune's entry in it: a tune with no name is shown as
//     its index and its number (session/unnamedTune.ts);
//   - `meter`, `mode`, `dance`: empty;
// and may add `unit`, the ABC's `L:` (1/8 when absent, as TheSession writes).
// The names may also come in a file of their own (`aliasesUrl` below), as
// FolkFriend's `aliases` or as TheSession-data's aliases.json (rows of
// { tune_id, alias }): added after those of the index file, if it has any.
//
// An index added by the user also says what it is, at the top of the file:
//   { "id": "bede", "name": "Bal (Bédou)",
//     "tuneUrl": "https://…/tunes/{tune}", "settingUrl": "https://…/tunes/{tune}#setting{setting}",
//     "aliasesUrl": "https://…/aliases.json",
//     "settings": { … }, "aliases": { … } }
// `id` and `name` required; the two links and `aliasesUrl` optional. TheSession's file has no
// such header: its descriptor is built in.

import { driveFileIdOf } from '../../services/driveLink';

export interface IndexFileSetting {
  tune_id: string;
  meter: string;
  mode: string;
  abc: string;
  dance: string;
  /** Empty when the file gave none and none could be made. */
  contour: string;
  unit?: string;
  /** TheSession's, when it says one (theSessionIndex.ts), as FolkFriend's
   *  index kept it; read by nothing yet. */
  composer?: string;
}

export interface IndexFileData {
  settings: Record<string, IndexFileSetting>;
  aliases: Record<string, string[]>;
}

export interface IndexFileHeader {
  id: string;
  name: string;
  tuneUrl?: string;
  settingUrl?: string;
  aliasesUrl?: string;
}

/** Why a file is not an index Cadence can use. */
export type IndexFileProblem =
  /** Not an object with `settings` holding at least one setting. */
  | 'no_settings'
  /** No `id`, or not one Cadence can prefix ids with. */
  | 'bad_id'
  /** An `id` Cadence keeps for itself ("card", "set") or already installed. */
  | 'id_taken'
  | 'no_name'
  /** A relative `aliasesUrl` in a file kept on Google Drive: Drive has no
   *  « beside » — each file has its own link (driveLink.ts). */
  | 'drive_relative_aliases';

/** Ids Cadence uses itself: the cards' index, and a set's key (tuneRanking.ts). */
const RESERVED_IDS = new Set(['card', 'cards', 'set']);

/** An index id: what prefixes its tunes' ids (indexedId.ts) — no colon, and
 *  nothing a set's key or a URL would trip over. */
export const isIndexId = (id: string): boolean => /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(id);

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** The settings and names of a parsed file, every field filled as the engine
 *  needs it; null when it holds no setting. Tunes and settings whose ids
 *  could not be ids are left out. */
export function indexFileData(json: unknown): IndexFileData | null {
  if (typeof json !== 'object' || json === null) return null;
  const raw = json as { settings?: unknown; aliases?: unknown };
  if (typeof raw.settings !== 'object' || raw.settings === null) return null;
  const settings: Record<string, IndexFileSetting> = {};
  for (const [id, value] of Object.entries(raw.settings as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null || !id) continue;
    const s = value as Record<string, unknown>;
    const tune = str(s['tune_id']);
    if (!tune) continue;
    settings[id] = {
      tune_id: tune, meter: str(s['meter']), mode: str(s['mode']), abc: str(s['abc']), dance: str(s['dance']),
      contour: str(s['contour']),
      ...(str(s['unit']) ? { unit: str(s['unit']) } : {}),
    };
  }
  if (Object.keys(settings).length === 0) return null;
  const aliases: Record<string, string[]> = {};
  if (typeof raw.aliases === 'object' && raw.aliases !== null) {
    for (const [id, names] of Object.entries(raw.aliases as Record<string, unknown>)) {
      if (Array.isArray(names)) aliases[id] = names.map(str).filter(Boolean);
    }
  }
  return { settings, aliases };
}

/** What a file says it is — for an index the user adds. `taken`: the ids
 *  already installed (TheSession's, the other added ones). `base`: the file's
 *  own address, which a relative `aliasesUrl` is read from ("aliases.json",
 *  beside it) — except on Google Drive, where it must be the names file's own
 *  share link. */
export function indexFileHeader(json: unknown, taken: readonly string[], base?: string): IndexFileHeader | IndexFileProblem {
  if (indexFileData(json) === null) return 'no_settings';
  const raw = json as Record<string, unknown>;
  const id = str(raw['id']).trim();
  if (!isIndexId(id)) return 'bad_id';
  if (RESERVED_IDS.has(id.toLowerCase()) || taken.includes(id)) return 'id_taken';
  const name = str(raw['name']).trim();
  if (!name) return 'no_name';
  const link = (v: unknown) => (typeof v === 'string' && /^https?:\/\//.test(v) ? v : undefined);
  const tuneUrl = link(raw['tuneUrl']), settingUrl = link(raw['settingUrl']);
  // Resolved against a Drive share link, « aliases.json » would name the
  // index file itself (…/file/d/<its id>/aliases.json), read again as names.
  if (typeof raw['aliasesUrl'] === 'string' && !link(raw['aliasesUrl']) && base && driveFileIdOf(base)) return 'drive_relative_aliases';
  const relative = typeof raw['aliasesUrl'] === 'string' && base ? (() => { try { return new URL(raw['aliasesUrl'] as string, base).href; } catch { return undefined; } })() : undefined;
  const aliasesUrl = link(relative ?? raw['aliasesUrl']);
  return { id, name, ...(tuneUrl ? { tuneUrl } : {}), ...(settingUrl ? { settingUrl } : {}), ...(aliasesUrl ? { aliasesUrl } : {}) };
}

/** A file of names: tune id → names (FolkFriend's `aliases`), or rows of
 *  { tune_id, alias } (TheSession-data's aliases.json; `name` read when there
 *  is no `alias`). Empty when it is neither. */
export function aliasesFileData(json: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (tune: string, name: string) => { if (tune && name) (out[tune] ??= []).push(name); };
  if (Array.isArray(json)) {
    for (const row of json) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as Record<string, unknown>;
      add(str(r['tune_id']), str(r['alias']) || str(r['name']));
    }
  } else if (typeof json === 'object' && json !== null) {
    for (const [tune, names] of Object.entries(json as Record<string, unknown>)) {
      if (Array.isArray(names)) for (const n of names) add(tune, str(n));
    }
  }
  return out;
}

/** The names of an index file, with those of its names' file after them —
 *  each once. */
export function withAliases(aliases: Record<string, string[]>, more: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = { ...aliases };
  for (const [tune, names] of Object.entries(more)) {
    const have = out[tune] ?? [];
    out[tune] = [...have, ...names.filter(n => !have.includes(n))];
  }
  return out;
}

/** A setting's ABC as a whole tune, for drawing it (boundSuggestClient.ts): a
 *  header made up from its meter and mode, as FolkFriend's index builder makes
 *  it (`generate_midi_contour`), then its body without backslashes or CRs.
 *  `L:1/8` unless the index says another `unit` — TheSession writes every tune
 *  in quavers, and without it a 2/4 tune would be read in semiquavers. (The
 *  contour reader makes the same header itself: abcContour.ts.) */
export function builderAbc(setting: { abc: string; meter: string; mode: string; unit?: string }): string {
  const header = ['X:1', 'T:', `M:${setting.meter.trim()}`, `L:${setting.unit?.trim() || '1/8'}`, `K:${setting.mode.trim()}`];
  return header.concat(setting.abc.replace(/\\/g, '').replace(/\r/g, '').split('\n')).join('\n');
}
