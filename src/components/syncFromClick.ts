import { t } from '../services/i18nService';
import { describeFailure, isOffline } from '../services/networkRequest';
import { isDriveAuthFailure } from '../services/driveAuthFailure';
import {
  getDriveStatus, manualSync, lastDriveSyncError, lastDriveFailureWasRead, hasDriveToken, isConflictPending,
} from '../services/driveService';
import { attachmentBacklog, uploadPendingAttachments } from '../services/attachmentStore';
import { retrySave } from '../store';
import { alertModal } from './modal';
import { showSaveFailureModal } from './saveFailureModal';

// ── « Sync now », pressed ─────────────────────────────────────────────────────
// The header's cloud and Settings' Drive row in its red state (2026-12-06: it
// offered « Reconnecter », a whole new connect — the merge base wiped, Google's
// consent asked, and a token that only needed a click ending on the conflict
// modal). Out of header.tsx so both press the same thing.

/** Why a sync failed, for the click that asked: the network or a busy server
 *  in their words, Google's sign-in script that never came as Settings says
 *  it, and Drive's own internal codes (« drive_unreadable: no version »,
 *  « upload failed: … ») as an unexpected answer — never raw (the tester,
 *  2026-12-06). */
function syncFailureText(err: unknown, read: boolean): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw === 'gis_unavailable' || raw === 'Drive client not ready') return t('settings.sync.connectFailed.message');
  if (raw === 'drive_update_required') return t('settings.sync.updateRequired');
  return describeFailure(err, message => t(read ? 'sidebar.sync.failed.readMessage' : 'sidebar.sync.failed.message', {
    message: /^(drive_|upload failed)/.test(message) ? t('sidebar.sync.cause.unexpected') : message,
  }));
}

/** A press asked, so it is answered (2026-12-06): offline, it says so at once;
 *  a sync that still fails says why. The automatic syncs only turn the cloud
 *  red — a dialog nobody asked for would be an intrusion. */
export async function syncFromClick(): Promise<void> {
  // Nothing goes to Drive that is not on this device first: that is then what
  // fails, and what to say.
  if (!(await retrySave())) { showSaveFailureModal(); return; }
  if (isOffline()) { alertModal(t('sidebar.sync.failed.title'), t('common.network.offline')); return; }
  const status = getDriveStatus();
  const synced = status === 'pending' || status === 'error';
  if (synced) await manualSync();
  const err = lastDriveSyncError();
  // A conflict raised by this click holds the screen and the answer.
  if (isConflictPending()) return;
  if (getDriveStatus() === 'error' && err) {
    alertModal(t('sidebar.sync.failed.title'), syncFailureText(err, lastDriveFailureWasRead()));
    return;
  }
  // Google's window closed or refused just now: the attachments would ask
  // again at once. The user answered; the cloud stays as it is.
  if (synced && !hasDriveToken()) return;
  // The attachments waiting for Drive go too: the cloud says they wait.
  if (attachmentBacklog.value?.count) {
    const r = await uploadPendingAttachments(true);
    // A Google window closed: the user's own answer, nothing to report.
    if (r.failed > 0 && !isDriveAuthFailure(r.error)) {
      alertModal(t('sidebar.sync.failed.title'), describeFailure(r.error, message => t('sidebar.sync.attachmentsFailedMessage', { message })));
    }
  }
}
