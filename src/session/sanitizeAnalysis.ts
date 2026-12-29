import { generateId } from '../utils';
import type { Analysis } from './model';
import { BadFileError } from '../services/badFile';

// ── An analysis from a file, made safe before it is saved (2026-12-29) ───────
// The analyser's pages read an analysis as Cadence writes it. One that is not
// — a .cds retouched by hand, a package made by a program — was saved as it
// was and sent to Drive: a detection with no tune, or no list of detections,
// then broke the analysis's page at every start and emptied the list of the
// good ones. What importExport.ts's sanitizeCard is to a card.
//
// Only shapes: an analysis Cadence wrote, of any version, comes out as it went
// in. Runs before the ids get their index (analysisIds.ts), so on the names of
// every version, and leaves any field it does not know as it is.

type Raw = Record<string, unknown>;

const isRaw = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const numberOr = (v: unknown, otherwise: number): number => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : otherwise;
};
/** Drops the optional fields of `o` whose value is not of their type. */
function dropUnless(o: Raw, fields: string[], ok: (v: unknown) => boolean): void {
  for (const f of fields) if (f in o && !ok(o[f])) delete o[f];
}
const isText = (v: unknown): boolean => typeof v === 'string';
const isNumber = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);

/** A tune as a detection or an alternate names it; null when it names none. */
function tune(raw: unknown): Raw | null {
  if (!isRaw(raw) || !text(raw['tuneId'])) return null;
  const o: Raw = {
    ...raw, tuneId: text(raw['tuneId']), settingId: text(raw['settingId']),
    dance: text(raw['dance']), meter: text(raw['meter']), meanScore: numberOr(raw['meanScore'], 0),
  };
  dropUnless(o, ['title', 'displayName'], isText);
  dropUnless(o, ['transpose', 'pitch'], isNumber);
  return o;
}

const tunes = (raw: unknown): Raw[] => (Array.isArray(raw) ? raw.map(tune).filter(o => o !== null) : []);

function detection(raw: unknown, seen: Set<string>): Raw | null {
  const named = tune(raw);
  if (!named) return null;
  const { viterbiPick, manualAlternates, ...rest } = named;
  const own = { tuneId: named['tuneId'], settingId: named['settingId'], dance: named['dance'], meter: named['meter'], meanScore: named['meanScore'], ...('title' in named ? { title: named['title'] } : {}) };
  let id = text(rest['id']);
  if (!id || seen.has(id)) id = generateId();
  seen.add(id);
  let start = numberOr(rest['start'], 0);
  // `null` is an end not known, which every reader expects.
  let end = rest['end'] === null ? null : numberOr(rest['end'], NaN);
  if (end !== null && Number.isNaN(end)) end = null;
  if (end !== null && end < start) [start, end] = [end, start];
  const o: Raw = {
    ...rest, id, start, end,
    confidence: numberOr(rest['confidence'], 0),
    bucket: ['high', 'medium', 'low'].includes(rest['bucket'] as string) ? rest['bucket'] : 'low',
    evidence: Array.isArray(rest['evidence']) ? rest['evidence'].filter(isRaw) : [],
    alternates: tunes(rest['alternates']),
    // What the detection itself says, when nothing else does: as on one added
    // by hand (manualDetection).
    viterbiPick: tune(viterbiPick) ?? own,
    userConfirmed: rest['userConfirmed'] === true,
    liked: rest['liked'] === true,
    ...(Array.isArray(manualAlternates) ? { manualAlternates: tunes(manualAlternates) } : {}),
  };
  dropUnless(o, ['notes'], isText);
  dropUnless(o, ['opensSet', 'finalized'], v => typeof v === 'boolean');
  dropUnless(o, ['quaverRate'], isNumber);
  dropUnless(o, ['detected'], v => isRaw(v) && isNumber(v['start']) && isNumber(v['end']));
  return o;
}

/** `raw` as an analysis every page can read — a copy, nothing changed in
 *  place. Throws for what is not an analysis at all: neither detections nor
 *  a length. */
export function sanitizeAnalysis(raw: unknown): Omit<Analysis, 'id'> {
  if (!isRaw(raw) || (!Array.isArray(raw['annotations']) && !isNumber(raw['duration']))) {
    throw new BadFileError('unreadable', 'Not a valid session package');
  }
  const seen = new Set<string>();
  const annotations = (Array.isArray(raw['annotations']) ? raw['annotations'] : []).map(d => detection(d, seen)).filter(d => d !== null);
  const lastEnd = Math.max(0, ...annotations.map(d => (d['end'] ?? d['start']) as number));
  const date = typeof raw['date'] === 'string' || typeof raw['date'] === 'number' ? new Date(raw['date']) : null;
  const o: Raw = {
    ...raw, annotations,
    name: text(raw['name']),
    // As written when it is a date: only one that is not would be shown as
    // « Invalid Date ».
    date: !date || Number.isNaN(date.getTime()) ? null : typeof raw['date'] === 'string' ? raw['date'] : date.toISOString(),
    duration: Math.max(0, numberOr(raw['duration'], lastEnd)),
    mimeType: text(raw['mimeType']),
    source: ['live', 'device', 'import'].includes(raw['source'] as string) ? raw['source'] : 'import',
  };
  dropUnless(o, ['notes'], isText);
  dropUnless(o, ['confirmations', 'indexes'], v => Array.isArray(v) && v.every(isRaw));
  dropUnless(o, ['pauses'], v => Array.isArray(v) && v.every(isNumber));
  dropUnless(o, ['pauseDurations'], v => Array.isArray(v) && v.every(p => p === null || isNumber(p)));
  dropUnless(o, ['tunesets'], v => Array.isArray(v) && v.every(s => isRaw(s) && isText(s['id']) && Array.isArray(s['detectionIds'])));
  dropUnless(o, ['cardVersions'], v => isRaw(v) && Object.values(v).every(isText));
  dropUnless(o, ['indexVersions'], v => isRaw(v) && Object.values(v).every(isRaw));
  return o as unknown as Omit<Analysis, 'id'>;
}
