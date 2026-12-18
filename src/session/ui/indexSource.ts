import { t } from '../../services/i18nService';
import { getContext } from '../../store';
import { hasLibrary } from '../../services/pageMode';
import { CARD_INDEX, THESESSION_INDEX, indexOfId } from '../recognition/indexedId';
import { externalIndexOf } from '../recognition/externalIndex';
import { recognitionIndexesOf, type RecognitionIndexId } from '../recognition/recognitionIndexes';

// ── Which index a tune line comes from (2026-12-18) ──────────────────────────
// Each line naming a tune in the detection confirmation modal — the variants,
// the twins, the suggestions of "Another tune…" — says the index it comes
// from after its facts ("reel · 4/4 · Dmajor · TheSession"), but only when the
// analyser searches more than one: two lines of the same name may then be two
// indexes' tunes. With TheSession's alone, the word on every line says nothing
// (the user).

/** The indexes the analyser searches, in its order: one switched off there
 *  is not offered either. A page without a library has no cards. TheSession's
 *  is searched through its own name index and site; an index added from a
 *  link, by the names in the copy this device keeps (2026-12-07) — none
 *  before a recognition has downloaded it. */
export function indexesSwitchedOn(): RecognitionIndexId[] {
  if (!hasLibrary()) return [THESESSION_INDEX];
  return recognitionIndexesOf(getContext().user)
    .filter(c => c.on && (c.id === CARD_INDEX || externalIndexOf(c.id) !== undefined)).map(c => c.id);
}

/** Whether a tune line says its index: more than one is searched. */
export const linesSayIndex = (): boolean => indexesSwitchedOn().length > 1;

/** An index's word: "Card", or a downloaded index's name (externalIndex.ts). */
export const sourceLabel = (id: RecognitionIndexId): string =>
  id === CARD_INDEX ? t('sessions.tunePick.source.cards') : externalIndexOf(id)?.name ?? id;

/** What a line naming this tune ends with after its facts (" · TheSession"),
 *  '' when lines say no index (linesSayIndex) or the ids name none. Its
 *  version's index first: a card's version of a TheSession tune was heard in
 *  the card. */
export function lineSource(tuneId: string, settingId?: string): string {
  if (!linesSayIndex()) return '';
  const index = (settingId ? indexOfId(settingId) : null) ?? indexOfId(tuneId);
  return index ? ` · ${sourceLabel(index)}` : '';
}
