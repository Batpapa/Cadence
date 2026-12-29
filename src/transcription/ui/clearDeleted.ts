import type { TranscriptionLeftover } from '../actions';
import { showBlockingProgress } from '../../session/ui/batchRunner';
import { t } from '../../services/i18nService';

/** Clears the recordings of transcriptions just deleted — behind a dialog that
 *  stays until it is done when Drive has some to put in its trash, as the
 *  analyser's (AnalysisBrowser): those are round trips, and the tab is not
 *  safe to close before. */
export async function clearDeleted(leftovers: TranscriptionLeftover[], names: Map<string, string>): Promise<void> {
  if (!leftovers.some(l => l.onDrive)) {
    for (const l of leftovers) await l.clear();
    return;
  }
  await showBlockingProgress(t('transcription.delete.clearing'), leftovers.map(l => ({
    label: names.get(l.id) ?? '',
    run: async () => { await l.clear(); return { status: 'done' as const }; },
  })));
}
