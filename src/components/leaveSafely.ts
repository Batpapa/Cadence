import { t } from '../services/i18nService';
import { settleLocalSaves } from '../store';
import { confirmModal } from './modal';

// ── Leaving the page without losing what it holds ────────────────────────────
// Everything that reloads the page at the user's request — an update, a pull
// to refresh, a logout — goes through here. A change the device refused to
// write (a full phone) lives only on the screen: reloading threw it away, a
// logout while saying « your data is not deleted » (audit of 2026-12-28).
// The screen of a required update asks the same thing in its own words, above
// every dialog (updateRequiredScreen.tsx).

/** Leaves once everything is on this device, or once the user has accepted to
 *  lose what is not. `anyway`: the words of that button. */
export async function saveThenLeave(anyway: string, leave: () => void): Promise<void> {
  if (await settleLocalSaves()) leave();
  else confirmLosingChanges(anyway, leave);
}

export function confirmLosingChanges(anyway: string, leave: () => void): void {
  confirmModal(t('saveFailure.leave.title'), t('saveFailure.leave.message'), anyway, leave);
}
