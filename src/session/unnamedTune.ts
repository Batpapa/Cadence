import { t } from '../services/i18nService';
import { CARD_INDEX, THESESSION_INDEX, indexOfId, localIdOf } from './recognition/indexedId';

// ── A tune nothing names ─────────────────────────────────────────────────────
// An index may have no name for a tune (2026-12-06: one from elsewhere), and a
// detection then keeps no title (Detection.title). What is shown instead is
// made where it is shown, never stored (the user): the index, and the tune's
// id in it — "TheSession n° 55". Out of ui/tuneNames.ts so that the exports
// (services/analysisExport.ts) say the same without the app's state.

export function unnamedTuneLabel(tuneId: string): string {
  const index = indexOfId(tuneId);
  const label = index === THESESSION_INDEX ? t('sessions.indexes.thesession')
    : index === CARD_INDEX ? t('sessions.indexes.cardsShort')
    : index ?? '';
  return t('sessions.indexes.unnamedTune', { index: label, id: localIdOf(tuneId) }).trim();
}

/** A detection's stored title, or the label above when it has none — the name
 *  for whatever has no lookup of its own (session/ui/tuneNames.ts has one). */
export const titleOrUnnamed = (d: { tuneId: string; title?: string }): string =>
  d.title || unnamedTuneLabel(d.tuneId);
