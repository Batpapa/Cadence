// ── Ids with their index, and titles: converting what was stored before ──────
// Until 2026-12-06 an analysis stored TheSession's tune and setting ids as bare
// numbers ("55") and each tune's name as `displayName`. Since, every id carries
// its index ("thesession:55", recognition/indexedId.ts) and the name is
// `title`, a fallback only (Detection.title). The cards' index was "cards"; it
// is "card", the prefix its ids always had.
//
// The conversion of one stored shape, written once here and used twice:
//   - by the schema migration (services/migration.ts, step 10) — for good, as
//     every migration of data kept for the long term;
//   - on reading, for what a device still on an older version writes after it,
//     and for the recordings in progress this device kept from before — two
//     months only, the user's call (2026-12-06: whoever is left on an old
//     version reloads); each call site carries its LEGACY marker.
// Raw shapes (`Record<string, unknown>`): what is read may be anything an older
// version wrote. Everything is changed in place, and converting twice changes
// nothing the second time.

import { CARD_ID_PREFIX } from './recognition/cardIndex';

type Raw = Record<string, unknown>;

const isRaw = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

/** "55" → "thesession:55"; any other id as it is. */
function prefixed(id: unknown): unknown {
  return typeof id === 'string' && /^\d+$/.test(id) ? `thesession:${id}` : id;
}

/** One tune as a detection, an alternate or a window's candidate names it. */
function convertTune(o: unknown): void {
  if (!isRaw(o)) return;
  o['tuneId'] = prefixed(o['tuneId']);
  o['settingId'] = prefixed(o['settingId']);
  if ('displayName' in o) {
    const name = o['displayName'];
    // Kept only when it says something: an empty one is no name.
    if (!('title' in o) && typeof name === 'string' && name) o['title'] = name;
    delete o['displayName'];
  }
}

const eachOf = (list: unknown, fn: (o: unknown) => void): void => {
  if (Array.isArray(list)) list.forEach(fn);
};

/** Every tune a detection holds: its own, its algorithm's pick, its
 *  alternates and the ones named by hand. */
function eachTuneOfDetection(d: unknown, fn: (o: unknown) => void): void {
  if (!isRaw(d)) return;
  fn(d);
  fn(d['viterbiPick']);
  eachOf(d['alternates'], fn);
  eachOf(d['manualAlternates'], fn);
}

/** Every tune an analysis holds: its detections', and its confirmations' (their
 *  pick, their hand-named tunes, the detection they were made on). */
function eachTuneOfAnalysis(a: unknown, fn: (o: unknown) => void): void {
  if (!isRaw(a)) return;
  eachOf(a['annotations'], d => eachTuneOfDetection(d, fn));
  eachOf(a['confirmations'], c => {
    if (!isRaw(c)) return;
    fn(c['pick']);
    eachOf(c['manualAlternates'], fn);
    eachTuneOfDetection(c['last'], fn);
  });
}

/** A window's candidates. */
export function convertWindow(w: unknown): void {
  if (isRaw(w)) eachOf(w['candidates'], convertTune);
}

/** An analysis: every tune it holds. Its `cardVersions` are keyed by cards'
 *  setting ids, which had their prefix already. */
export function convertAnalysis(a: unknown): void {
  eachTuneOfAnalysis(a, convertTune);
}

/** The analyser's slice of the state: every analysis, and the indexes' order
 *  with the cards' new id. */
export function convertAnalyserModule(mod: unknown): void {
  if (!isRaw(mod)) return;
  const sessions = mod['sessions'];
  if (isRaw(sessions)) Object.values(sessions).forEach(convertAnalysis);
  const indexes = mod['recognitionIndexes'];
  if (Array.isArray(indexes)) {
    for (const entry of indexes) if (isRaw(entry) && entry['id'] === 'cards') entry['id'] = 'card';
    // A device that wrote both before and after: the first one stands.
    const seen = new Set<unknown>();
    mod['recognitionIndexes'] = indexes.filter(e => !isRaw(e) || (seen.has(e['id']) ? false : (seen.add(e['id']), true)));
  }
}

// ── Cards named by their id, not their guid (2026-12-08) ─────────────────────
// A card's own tune was "card:<guid>" and each of its versions
// "card:<guid>:<hash>" (recognition/cardIndex.ts). The guid was a second UUID,
// born with the card's id and never apart from it; the id names the card since
// (services/cardGuid.ts). `ids` maps a guid to its card's id: an id naming a
// guid it does not hold is left as it is.

function renamedCardId(id: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof id !== 'string' || !id.startsWith(CARD_ID_PREFIX)) return id;
  const rest = id.slice(CARD_ID_PREFIX.length);
  const colon = rest.indexOf(':');
  const to = ids.get(colon === -1 ? rest : rest.slice(0, colon));
  return to === undefined ? id : CARD_ID_PREFIX + to + (colon === -1 ? '' : rest.slice(colon));
}

/** Every card tune and setting id of an analysis, and the keys of the card
 *  versions it carries (Analysis.cardVersions), named by the card's id. */
export function renameCardIdsInAnalysis(a: unknown, ids: ReadonlyMap<string, string>): void {
  eachTuneOfAnalysis(a, o => {
    if (!isRaw(o)) return;
    for (const field of ['tuneId', 'settingId']) {
      const to = renamedCardId(o[field], ids);
      if (to !== o[field]) o[field] = to;
    }
  });
  const versions = isRaw(a) ? a['cardVersions'] : undefined;
  if (!isRaw(versions)) return;
  const renamed: Raw = {};
  for (const [key, abc] of Object.entries(versions)) {
    const to = renamedCardId(key, ids) as string;
    if (!(to in renamed)) renamed[to] = abc;
  }
  (a as Raw)['cardVersions'] = renamed;
}

/** The same for every analysis of the analyser's slice of the state. */
export function renameCardIdsInModule(mod: unknown, ids: ReadonlyMap<string, string>): void {
  const sessions = isRaw(mod) ? mod['sessions'] : undefined;
  if (isRaw(sessions)) for (const a of Object.values(sessions)) renameCardIdsInAnalysis(a, ids);
}
