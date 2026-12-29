import type { AppState } from '../types';
import { t } from '../services/i18nService';
import { applyExternalData, replaceState } from '../services/migration';
import { parseBackup, type BackupFile, type FullBackup } from '../services/fullBackup';
import { applyConversion, uploadPendingAttachments } from '../services/attachmentStore';
import { saveSnapshot } from '../services/snapshotService';
import { isQuotaError } from '../services/saveHealth';
import { analyserModuleOf } from '../session/model';
import { transcriptionModuleOf } from '../transcription/model';
import { showBlockingProgress, type BatchStep } from '../session/ui/batchRunner';
import { appState, getContext, mutateOrNothing } from '../store';
import { alertModal, closeModalOf, confirmModal, renderModalBody, showModal, MODAL_W } from './modal';
import { describeFailure } from '../services/networkRequest';

// ── A backup restored (.cdb, .cdbf) ──────────────────────────────────────────
// Out of the settings since 2026-12-29, when it became more than a write: a
// safety copy of the library about to be replaced, a dialog that stays until
// every recording is back — a page left meanwhile kept the analyses and lost
// their sound, without a word — and a report of what did not come back.
//
// The state goes in first, then the files, one at a time: they are written
// under ids the state has to know about already, and the sweep of the
// attachments drops what it does not name.

/** Asked for and confirmed. `leave`: closes the settings, once the file has
 *  been read. */
export async function importBackup(file: File, leave: () => void): Promise<void> {
  let backup: FullBackup;
  try { backup = await parseBackup(file); }
  catch (e) { refused(e); return; }
  // Before anything is replaced, as every other replacement of the library
  // (snapshotService.ts). It could not be made: the question is asked again,
  // with what it means this time.
  const now = appState.value;
  if (!isBlank(now) && !await saveSnapshot(now.id, 'import', now)) {
    confirmModal(t('settings.import.title'), t('settings.import.noSnapshot'), t('settings.import.confirm'),
      () => { leave(); void restore(backup); });
    return;
  }
  leave();
  await restore(backup);
}

/** Nothing in it to set aside: a device just set up, whose first act is to
 *  bring its library back. */
function isBlank(s: AppState): boolean {
  return [s.cards, s.decks, s.folders, s.cardWorks, analyserModuleOf(s)?.sessions, transcriptionModuleOf(s)?.transcriptions]
    .every(records => Object.keys(records ?? {}).length === 0);
}

function refused(e: unknown): void {
  alertModal(t('settings.import.failed.title'), describeFailure(e, words => words));
}

async function restore(backup: FullBackup): Promise<void> {
  const outcome = newOutcome();
  let failure: { error: unknown } | null = null;
  const library: BatchStep = {
    label: t('settings.import.step.library'),
    run: async () => {
      try {
        // Worked out first: a backup that cannot be read this far must leave
        // the library as it is.
        const next = applyExternalData(backup.raw, appState.value.id);
        await mutateOrNothing(s => replaceState(s, next));
      } catch (error) { failure = { error }; }
      return { status: 'done' };
    },
  };
  const conversion: BatchStep = {
    label: t('settings.import.step.attachments'),
    run: async () => {
      // An import replaces the whole library, so everything in it has just
      // arrived from outside — which makes this the one moment the rule applies
      // to all of it at once, and not the retroactive conversion that was
      // refused. It runs in both directions, which is what closes the two holes
      // this had: a JSON .cdb carries its attachments inline whatever their size,
      // and an archive restored on a device with no Drive would otherwise leave
      // them outside the blob with nothing backing them up.
      if (!failure) await applyConversion().catch(e => console.warn('[import] the rule could not be applied', e));
      return { status: 'done' };
    },
  };
  const files = backup.files.map(f => fileStep(f, outcome, () => failure !== null));
  await showBlockingProgress(t('settings.import.title'), [library, ...files, conversion]);
  if (failure) { refused((failure as { error: unknown }).error); return; }
  // The archive's attachments arrive with no `driveFileId` (see buildBackup),
  // which IS the upload backlog — but nothing would look at it again until the
  // next launch, and a restore is exactly the moment someone wants their
  // library whole on their own Drive.
  void uploadPendingAttachments();   // counts the backlog shown on the cloud as it goes
  getContext().navigate({ view: 'folder', folderId: null });
  report(outcome);
}

interface Outcome {
  /** Not written: tried again from the report. */
  failed: Array<{ file: BackupFile; error: unknown }>;
  /** Written, with bytes that are not the ones saved. */
  damaged: BackupFile[];
}
const newOutcome = (): Outcome => ({ failed: [], damaged: [] });

function fileStep(file: BackupFile, outcome: Outcome, skip: () => boolean = () => false): BatchStep {
  return {
    label: file.name,
    // One refused does not stop the others: a smaller one may still fit.
    run: async () => {
      if (skip()) return { status: 'done' };
      try { if (await file.restore() === 'damaged') outcome.damaged.push(file); }
      catch (error) {
        console.warn('[import] could not restore ' + file.name, error);
        outcome.failed.push({ file, error });
      }
      return { status: 'done' };
    },
  };
}

/** What did not come back, or came back altered. Nothing to say: nothing is
 *  shown. « Try again » writes the missing files alone — importing the backup
 *  again would replace the whole library a second time, with what was done in
 *  it since. */
function report(outcome: Outcome): void {
  const { failed, damaged } = outcome;
  if (failed.length === 0 && damaged.length === 0) return;
  const { el, cleanup } = renderModalBody(
    <div class="space-y-3 text-sm text-muted leading-relaxed">
      {failed.length > 0 && <>
        <p>{t(failed.length === 1 ? 'settings.import.report.failedOne' : 'settings.import.report.failed', { n: failed.length })}</p>
        <FileList lines={failed.map(f => lineOf(f.file, f.error))} />
        <p>{t(failed.some(f => isQuotaError(f.error)) ? 'settings.import.report.full' : 'settings.import.report.keep')}</p>
      </>}
      {damaged.length > 0 && <>
        <p>{t(damaged.length === 1 ? 'settings.import.report.damagedOne' : 'settings.import.report.damaged', { n: damaged.length })}</p>
        <FileList lines={damaged.map(f => lineOf(f))} />
      </>}
    </div>,
  );
  const close = () => { closeModalOf(el); cleanup(); };
  const retry = async () => {
    close();
    const again = newOutcome();
    await showBlockingProgress(t('settings.import.title'), failed.map(f => fileStep(f.file, again)));
    void uploadPendingAttachments();
    report(again);
  };
  showModal(t('settings.import.report.title'), el, failed.length > 0
    ? [{ label: t('common.close'), onClick: close }, { label: t('settings.import.report.retry'), primary: true, onClick: () => void retry() }]
    : [{ label: t('common.close'), primary: true, onClick: close }],
  { maxWidth: MODAL_W.m, onDismiss: cleanup });
}

function lineOf(file: BackupFile, error?: unknown): string {
  // The one refusal trying again does not lift (fullBackup.ts, pendingTakeOf).
  if (error instanceof Error && error.message === 'pending_take_kept') return t('settings.import.report.takeKept', { name: file.name });
  return t(file.kind === 'recording' ? 'settings.import.report.recording' : 'settings.import.report.attachment', { name: file.name });
}

function FileList({ lines }: { lines: string[] }) {
  return (
    <ul class="text-xs list-disc pl-4 max-h-32 overflow-y-auto">
      {lines.map((line, i) => <li key={i}>{line}</li>)}
    </ul>
  );
}
