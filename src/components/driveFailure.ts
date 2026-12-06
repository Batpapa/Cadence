import { t } from '../services/i18nService';
import { describeFailure } from '../services/networkRequest';
import { isLikelyInAppBrowser } from '../services/driveService';

// ── Why a Drive connection failed, in words (2026-12-06) ─────────────────────
// Shared by the two places a connection is asked for — Settings' Drive row and
// the welcome screen's « Retrouver mes données » — so both say the same thing
// for the same failure. Until that day Settings said nothing at all outside
// chat apps' browsers, and a Drive that answered with an error was read as an
// empty account.

/** Null when the user cancelled (closed Google's window, refused): nothing to
 *  tell. Otherwise what went wrong, most actionable cause first. */
export function connectFailureMessage(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('popup_closed') || msg.includes('access_denied')) return null;
  if (msg === 'drive_update_required') return t('settings.sync.updateRequired');
  // Offline, timed out, unreachable, a server busy (5xx, 429): the network's
  // kind of failure, whatever step it hit — retrying later is the answer.
  const network = describeFailure(e, () => '');
  if (network) return network;
  // The data file could not be looked for, or made: nothing was bound. Before
  // the chat-browser guess — Drive did answer, so consent went through.
  if (msg.startsWith('drive_unreadable') || msg.startsWith('drive_create_failed')) return t('settings.sync.readFailed');
  // The account could not be identified: connecting would skip the guards.
  if (msg.startsWith('drive_identity')) return t('settings.sync.identityFailed');
  // Chat apps' built-in browsers render Google's consent screen blank.
  if (isLikelyInAppBrowser()) return t('settings.sync.inAppBrowserError');
  // Google's sign-in script never arrived (blocked, or the network gave up).
  if (msg === 'gis_unavailable' || msg === 'Drive client not ready') return t('settings.sync.connectFailed.message');
  // The window could not open: a popup blocker.
  if (msg.includes('popup_failed_to_open')) return t('settings.sync.popupBlocked');
  // Google's window stayed open without an answer past OAUTH_TIMEOUT_MS.
  if (msg.includes('oauth_timeout')) return t('settings.sync.oauthTimeout');
  return t('settings.sync.connectFailed.other', { message: msg });
}
