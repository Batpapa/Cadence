import { t } from '../services/i18nService';
import { shownIndexName } from '../services/tuneDisplayName';
import { CARD_INDEX, indexOfId, localIdOf } from './recognition/indexedId';
import { externalIndexOf } from './recognition/externalIndex';

// ── A tune nothing names ─────────────────────────────────────────────────────
// An index may have no name for a tune (2026-12-06: one from elsewhere), and a
// detection then keeps no title (Detection.title). What is shown instead is
// made where it is shown, never stored (the user): the index, and the tune's
// id in it — "TheSession n° 55". Out of ui/tuneNames.ts so that the exports
// (services/analysisExport.ts) say the same without the app's state.

export function unnamedTuneLabel(tuneId: string): string {
  const index = indexOfId(tuneId);
  // A downloaded index by its descriptor's name; one this device does not
  // know by its id.
  const label = index === CARD_INDEX ? t('sessions.indexes.cardsShort')
    : externalIndexOf(index)?.name ?? index ?? '';
  return t('sessions.indexes.unnamedTune', { index: label, id: localIdOf(tuneId) }).trim();
}

/** A detection's stored title as it is shown (shownIndexName: stored as the
 *  index wrote it, "Kesh, The", or in lower case before 2026-12-18), or the
 *  label above when it has none — the name for whatever has no lookup of its
 *  own (session/ui/tuneNames.ts has one). */
export const titleOrUnnamed = (d: { tuneId: string; title?: string }): string =>
  d.title ? shownIndexName(d.title) : unnamedTuneLabel(d.tuneId);
