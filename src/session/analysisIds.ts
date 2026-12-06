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

/** A detection, with every tune it holds. */
export function convertDetection(d: unknown): void {
  if (!isRaw(d)) return;
  convertTune(d);
  convertTune(d['viterbiPick']);
  eachOf(d['alternates'], convertTune);
  eachOf(d['manualAlternates'], convertTune);
}

/** A window's candidates. */
export function convertWindow(w: unknown): void {
  if (isRaw(w)) eachOf(w['candidates'], convertTune);
}

/** An analysis: its detections, and its confirmations (their pick, their
 *  hand-named tunes, the detection they were made on). Its `cardVersions` are
 *  keyed by cards' setting ids, which had their prefix already. */
export function convertAnalysis(a: unknown): void {
  if (!isRaw(a)) return;
  eachOf(a['annotations'], convertDetection);
  eachOf(a['confirmations'], c => {
    if (!isRaw(c)) return;
    convertTune(c['pick']);
    eachOf(c['manualAlternates'], convertTune);
    convertDetection(c['last']);
  });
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
