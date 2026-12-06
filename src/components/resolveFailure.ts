import { t } from '../services/i18nService';
import { AttachmentNotHere } from '../services/attachmentStore';
import { alertModal } from './modal';
import { isDriveAuthFailure } from '../services/driveAuthFailure';

/** Why an attachment could not be had, in a dialog — for an opening the user
 *  pressed. Out of attachmentList.tsx (2026-12-06) so the score copy's two
 *  gestures (theSessionCopy.ts, abcPreview.tsx) say it too, rather than end
 *  in silence, without an import cycle. */
export function showResolveFailure(e: unknown, name: string): void {
  // A Google window closed or refused: the user's own answer, nothing to say.
  if (e instanceof AttachmentNotHere && isDriveAuthFailure(e.cause)) return;
  if (e instanceof AttachmentNotHere) {
    alertModal(t(`attachment.missing.${e.reason}.title`), t(`attachment.missing.${e.reason}.message`, { name }));
    return;
  }
  console.warn('[attachments] could not resolve ' + name, e);
  alertModal(t('attachment.failed.title'), t('attachment.failed.message', { name }));
}
