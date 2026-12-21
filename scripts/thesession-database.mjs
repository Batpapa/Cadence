// ── TheSession's tunes in one file, database.json (2026-12-21) ──────────────
// Built by the deploy (publish-thesession-data.mjs) from four files of
// adactio/TheSession-data's weekly export — json/tunes.json,
// json/aliases.json, json/setting_popularity.json, json/tune_popularity.json —
// and published beside the app. Devices read this file alone
// (src/services/theSessionDatabase.ts) and make from it everything they keep
// of TheSession: the copy that imports a tune when TheSession cannot be
// reached, the tune-name and alias indexes the search reads, the recognition
// index. One download, one reading, where each of them read the files apart.
//
// What it holds, per tune, in the order tunes.json first names it:
//   { id, name, type, tunebooks, aliases, settings }
//   - name and type as tunes.json writes them ("Kesh, The"): every reader
//     turns them as it needs;
//   - tunebooks: tune_popularity.json's count, null when it does not list the
//     tune (fewer than 10 tunebooks);
//   - aliases: aliases.json's, in its order, duplicates kept;
//   - settings: [id, mode, abc, username, date, popularity, composer, meter],
//     in tunes.json's order, arrays rather than objects so that the names of
//     the fields are not written 56 000 times. popularity: how many tunebooks
//     hold this setting OF THIS TUNE — setting_popularity.json has one row per
//     tune, setting and tunebook name (the name the member's tunebook uses),
//     summed here; a row naming a setting since merged into another tune does
//     not count for the tune it now belongs to, as the API does not count it.
// tunes.json repeats a setting whose tune has two composers, one row each
// (17 rows, 2026-12-20): the first row is kept, as every reader kept it.
//
// Measured on the 2026-12-20 export: 20.6 MB, 6.2 MB as GitHub Pages sends it,
// where the four files were 30.7 MB and 7.1 MB.

/** Raised when the shape changes: a device reading another format keeps what
 *  it has rather than read it wrong. */
export const DATABASE_FORMAT = 1;

const str = v => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const int = v => { const n = parseInt(str(v), 10); return Number.isFinite(n) ? n : NaN; };

function rows(json, name) {
  if (!Array.isArray(json) || json.length === 0) throw new Error(`Not TheSession-data's ${name}.json`);
  return json.filter(r => typeof r === 'object' && r !== null);
}

/** database.json's content from the four files, parsed. Throws on a file that
 *  is not what it should be. */
export function buildDatabase(tunesJson, aliasesJson, settingPopularityJson, tunePopularityJson) {
  const tuneRows = rows(tunesJson, 'tunes');
  const aliasRows = rows(aliasesJson, 'aliases');
  const settingPopRows = rows(settingPopularityJson, 'setting_popularity');
  const tunePopRows = rows(tunePopularityJson, 'tune_popularity');

  const popularity = new Map();
  for (const r of settingPopRows) {
    const tune = int(r.tune_id), setting = int(r.setting_id), n = int(r.popularity);
    if (Number.isNaN(tune) || Number.isNaN(setting) || Number.isNaN(n)) continue;
    const key = `${tune}/${setting}`;
    popularity.set(key, (popularity.get(key) ?? 0) + n);
  }

  const tunebooks = new Map();
  for (const r of tunePopRows) {
    const tune = int(r.tune_id), n = int(r.tunebooks);
    if (!Number.isNaN(tune) && !Number.isNaN(n)) tunebooks.set(tune, n);
  }

  const aliases = new Map();
  for (const r of aliasRows) {
    const tune = int(r.tune_id), alias = str(r.alias);
    if (Number.isNaN(tune) || !alias) continue;
    let list = aliases.get(tune);
    if (!list) aliases.set(tune, list = []);
    list.push(alias);
  }

  const tunes = new Map();
  const seen = new Set();
  for (const r of tuneRows) {
    const tune = int(r.tune_id), setting = int(r.setting_id);
    if (Number.isNaN(tune) || Number.isNaN(setting) || seen.has(setting)) continue;
    seen.add(setting);
    let entry = tunes.get(tune);
    if (!entry) {
      entry = { id: tune, name: str(r.name), type: str(r.type), tunebooks: tunebooks.get(tune) ?? null, aliases: aliases.get(tune) ?? [], settings: [] };
      tunes.set(tune, entry);
    }
    entry.settings.push([setting, str(r.mode), str(r.abc), str(r.username), str(r.date), popularity.get(`${tune}/${setting}`) ?? 0, str(r.composer), str(r.meter)]);
  }
  if (tunes.size === 0) throw new Error('Not TheSession-data\'s tunes.json: no tunes');
  return { format: DATABASE_FORMAT, tunes: [...tunes.values()] };
}
