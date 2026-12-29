import { useEffect, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { appState } from '../../store';
import { isDriveConnected } from '../../services/driveService';
import { formatBytes } from '../../utils';
import { confirmModal, confirmModalWithOption } from '../../components/modal';
import type { ContextMenuEntry } from '../../components/contextMenu';
import { CloudUpIcon, TrashIcon } from '../../components/icons';
import { downloadIcon } from '../../components/playbackIcons';
import { analyserModuleOf, type SyncedAudio } from '../model';
import {
  loadSessionAudio, uploadSessionAudio, fetchSyncedAudio, forgetSessionAudio, unsyncSessionAudio,
  autoUploadState, audioDownloadProgress, audioArrivals, verifySessionAudioCopies,
} from '../db';
import { afterDriveCheck, confirmForgetHere, type DriveCopies } from './sessionUiShared';
import { wouldFillStorage } from '../audioDownloads';
import { DeviceFullError } from '../../services/networkErrors';
import { showBatchProgress, showBlockingProgress, type BatchStep, type BatchWords } from './batchRunner';

// ── What a selection's recordings can be put through (2026-12-18) ───────────
// The analysis's own ⋯ has an "Audio" block (SessionSummary's titleMenu): keep
// it on this device, copy it to Drive, delete it from either. The selection
// bar's ⋯ (AnalysisBrowser) has the same block, the same words and icons, over
// every analysis picked — and, as there, only what would DO something is
// listed (the user: « toute action qui ne fait rien ne doit pas être
// affichée »), with how many it would touch. Downloading the files is left
// out: exporting the selection already carries its recordings.
//
// Copies (to Drive, onto this device) run one at a time in a window that can
// be closed: closing stops after the one under way, and the copies made stay —
// undoing a copy would only spend the bandwidth twice, and nothing is lost by
// either. Deletions run behind a window that cannot be closed, as the clearing
// after a deletion does (batchRunner's showBlockingProgress).
//
// Deleting where it would leave NO copy anywhere is never folded silently into
// a deletion that frees space: when a selection mixes the two, the confirmation
// does the safe half and asks for the other with a box left unticked.

export interface SelectedAnalysis { id: string; name: string }

/** Where the selected recordings are: their size on this device, their copy
 *  on Drive. */
export interface SelectionAudio {
  here: ReadonlyMap<string, number>;
  synced: Readonly<Record<string, SyncedAudio>>;
}

/** The facts above for `ids`, read again when the selection changes, when a
 *  Drive copy of one of them is recorded or dropped, when a recording arrives,
 *  and on `refresh` — a deletion on this device changes nothing in the state. */
export function useSelectionAudio(ids: string[]): [SelectionAudio | null, () => void] {
  const [tick, setTick] = useState(0);
  const [facts, setFacts] = useState<SelectionAudio | null>(null);
  // Keyed on the records' files, not on the state: every write of the state is
  // a new object, and the recordings would be read again at each one.
  const syncedAll = analyserModuleOf(appState.value)?.syncedAudio ?? {};
  const syncedKey = ids.map(id => syncedAll[id]?.fileId ?? '').join(',');
  const arrivals = audioArrivals.value;
  useEffect(() => {
    let cancelled = false;
    void Promise.all(ids.map(async id => [id, (await loadSessionAudio(id).catch(() => undefined))?.size] as const))
      .then(sizes => {
        if (cancelled) return;
        const now = analyserModuleOf(appState.peek())?.syncedAudio ?? {};
        const synced: Record<string, SyncedAudio> = {};
        for (const id of ids) if (now[id]) synced[id] = now[id];
        const here = new Map<string, number>();
        for (const [id, size] of sizes) if (size !== undefined) here.set(id, size);
        setFacts({ here, synced });
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids.join(','), syncedKey, arrivals, tick]);
  return [facts, () => setTick(n => n + 1)];
}

const RECORDING_WORDS: BatchWords = {
  done: 'sessions.bulkAudio.done', donePlural: 'sessions.bulkAudio.donePlural',
  issues: 'sessions.bulkAudio.issues', issuesPlural: 'sessions.bulkAudio.issuesPlural',
};

/** A transfer of this recording in flight — the automatic copy, or a download:
 *  as on the analysis's page, nothing is offered over one. */
function inFlight(id: string): boolean {
  return autoUploadState.value[id] === 'uploading' || audioDownloadProgress.value[id] !== undefined;
}

/** Only the first transfer may raise a sign-in window: the one the click paid
 *  for (the upload backlog's rule, companionAudio's uploadPending). */
function firstAsks(): () => boolean {
  let asked = false;
  return () => { const first = !asked; asked = true; return first; };
}

const sum = (list: SelectedAnalysis[], size: (id: string) => number) => list.reduce((s, a) => s + size(a.id), 0);

/** The ⋯'s "Audio" block for `analyses`, empty when none of its actions would
 *  do anything. `onDone`: something may have moved — the facts read again. */
export function selectionAudioEntries(
  analyses: SelectedAnalysis[], facts: SelectionAudio | null, onDone: () => void,
): ContextMenuEntry[] {
  if (!facts) return [];
  const driveOn = isDriveConnected();
  const hereSize = (id: string) => facts.here.get(id) ?? 0;
  const driveSize = (id: string) => facts.synced[id]?.bytes ?? 0;
  const here = analyses.filter(a => facts.here.has(a.id));
  // Drive's: only with this device connected to it, the one way to reach it.
  const onDrive = driveOn ? analyses.filter(a => facts.synced[a.id] && !inFlight(a.id)) : [];
  const toKeep = onDrive.filter(a => !facts.here.has(a.id));
  const toUpload = driveOn ? here.filter(a => !facts.synced[a.id] && !inFlight(a.id)) : [];

  const entries: ContextMenuEntry[] = [];
  if (toKeep.length) entries.push({
    label: t('sessions.bulkAudio.keepHere', { n: toKeep.length, size: formatBytes(sum(toKeep, driveSize)) }),
    icon: <span class="flex items-center" dangerouslySetInnerHTML={{ __html: downloadIcon(14) }} />,
    onClick: () => keepHere(toKeep, facts, onDone),
  });
  if (toUpload.length) entries.push({
    label: t('sessions.bulkAudio.upload', { n: toUpload.length, size: formatBytes(sum(toUpload, hereSize)) }),
    icon: <CloudUpIcon size={14} />,
    onClick: () => upload(toUpload, sum(toUpload, hereSize), onDone),
  });
  // The space each deletion frees, as the copies say what they take (the user).
  if (here.length) entries.push({
    label: t('sessions.bulkAudio.forgetHere', { n: here.length, size: formatBytes(sum(here, hereSize)) }),
    icon: <TrashIcon size={14} />, danger: true,
    onClick: () => forgetHere(here, facts, onDone),
  });
  if (onDrive.length) entries.push({
    label: t('sessions.bulkAudio.removeDrive', { n: onDrive.length, size: formatBytes(sum(onDrive, driveSize)) }),
    icon: <TrashIcon size={14} />, danger: true,
    onClick: () => removeFromDrive(onDrive, facts, onDone),
  });
  return entries.length ? [{ heading: t('sessions.menu.audio') }, ...entries] : [];
}

/** Brings them here, not asked — the size is in the entry's words, as on the
 *  analysis's page. Stops where "download all" stops: before a recording that
 *  would fill the storage. */
function keepHere(list: SelectedAnalysis[], facts: SelectionAudio, onDone: () => void): void {
  const asks = firstAsks();
  let full = false;
  const steps: BatchStep[] = list.map(a => ({
    label: a.name,
    run: async () => {
      // Arrived meanwhile (the automatic pass): nothing left to do.
      if (await loadSessionAudio(a.id)) return { status: 'done' };
      if (full || await wouldFillStorage(facts.synced[a.id]?.bytes ?? 0)) {
        full = true;
        return { status: 'skipped', reason: t('sessions.bulkAudio.space') };
      }
      let blob: Blob | null;
      try { blob = await fetchSyncedAudio(a.id, asks()); }
      catch (e) {
        if (!(e instanceof DeviceFullError)) throw e;
        full = true;
        return { status: 'skipped', reason: t('sessions.bulkAudio.space') };
      }
      return blob ? { status: 'done' } : { status: 'skipped', reason: t('sessions.bulkAudio.gone') };
    },
  }));
  showBatchProgress(t('sessions.bulkAudio.keepHere.title'), steps, onDone, undefined, RECORDING_WORDS);
}

/** Copies them to Drive, asked first, as one is: it spends the user's
 *  bandwidth and their Drive space. Wi-Fi only or not, as the analysis's own
 *  button: a request, not the automatic copy. */
function upload(list: SelectedAnalysis[], bytes: number, onDone: () => void): void {
  const only = list.length === 1;
  confirmModal(
    t('sessions.syncAudio.confirm.title'),
    only
      ? t('sessions.syncAudio.confirm.message', { size: formatBytes(bytes) })
      : t('sessions.bulkAudio.upload.message', { n: list.length, size: formatBytes(bytes) }),
    t('sessions.syncAudio.confirm.ok'),
    () => {
      const asks = firstAsks();
      const steps: BatchStep[] = list.map(a => ({
        label: a.name,
        run: async () => { await uploadSessionAudio(a.id, asks()); return { status: 'done' }; },
      }));
      showBatchProgress(t('sessions.syncAudio.confirm.title'), steps, onDone, undefined, RECORDING_WORDS);
    },
    { destructive: false },
  );
}

/** Two halves that are not the same act: a recording whose copy on Drive is
 *  there is freed here, and comes back on demand; one without is gone. "There"
 *  is asked of Drive first (2026-12-18, the user — companionAudio's
 *  verifyCopies): a record may outlive its file, and a copy that cannot be
 *  checked counts as absent, said. One recording is asked as its page asks
 *  (confirmForgetHere); a selection of one kind as one; a mix frees the first
 *  kind and deletes the second only with the box ticked. */
function forgetHere(list: SelectedAnalysis[], facts: SelectionAudio, onDone: () => void): void {
  const run = (chosen: SelectedAnalysis[]) => {
    void showBlockingProgress(t('sessions.forgetAudio.title'), chosen.map(a => ({
      label: a.name,
      run: async () => { await forgetSessionAudio(a.id); return { status: 'done' as const }; },
    })), RECORDING_WORDS).then(onDone);
  };
  if (list.length === 1) {
    const id = list[0]!.id;
    confirmForgetHere({
      synced: !!facts.synced[id],
      verify: () => verifySessionAudioCopies([id]),
      noCopy: t('sessions.forgetAudio.message'),
      onConfirm: () => run(list),
    });
    return;
  }
  const size = (l: SelectedAnalysis[]) => formatBytes(l.reduce((s, a) => s + (facts.here.get(a.id) ?? 0), 0));
  const recorded = list.filter(a => facts.synced[a.id]).map(a => a.id);
  const ask = ({ proven, gone, outdated, checked }: DriveCopies) => {
    const freeable = list.filter(a => proven.has(a.id));
    const lastCopy = list.filter(a => !proven.has(a.id));
    // Why some count as without a copy though a record said otherwise.
    const note = !checked ? t('sessions.bulkAudio.note.unchecked') : [
      ...(gone.length ? [t('sessions.bulkAudio.note.gone', { n: gone.length })] : []),
      ...(outdated.length ? [t('sessions.bulkAudio.note.outdated', { n: outdated.length })] : []),
    ].join(' ');
    const noted = (message: string) => (note ? `${note} ${message}` : message);
    if (freeable.length && lastCopy.length) {
      confirmModalWithOption(
        t('sessions.forgetAudio.title'),
        noted(t('sessions.bulkAudio.forget.messageMixed', { synced: freeable.length, size: size(freeable), only: lastCopy.length })),
        t('sessions.forgetAudio'),
        t('sessions.bulkAudio.forget.alsoLastCopy', { n: lastCopy.length }),
        (also) => run(also ? list : freeable),
      );
      return;
    }
    const message = freeable.length
      ? t('sessions.bulkAudio.forget.messageSynced', { n: list.length, size: size(list) })
      : noted(t('sessions.bulkAudio.forget.message', { n: list.length, size: size(list) }));
    confirmModal(t('sessions.forgetAudio.title'), message, t('sessions.forgetAudio'), () => run(list));
  };
  if (recorded.length === 0) { ask({ proven: new Set(), gone: [], outdated: [], checked: true }); return; }
  afterDriveCheck(verifySessionAudioCopies(recorded), ask);
}

/** The mirror of forgetHere: a copy on Drive whose recording is also here is
 *  only a copy; one that is not here is the last. "Here" read again at the
 *  click, the one fact this device knows for certain — and here AS LARGE as
 *  Drive's (the review of 2026-12-18): a smaller copy here is an older one,
 *  Drive's being a repair made elsewhere (refreshIfStale's case), so Drive's
 *  is the last of THAT recording. */
function removeFromDrive(list: SelectedAnalysis[], facts: SelectionAudio, onDone: () => void): void {
  void Promise.all(list.map(a => loadSessionAudio(a.id).catch(() => undefined))).then(blobs => {
    const hereNow = new Set<string>();
    const older = new Set<string>();
    list.forEach((a, i) => {
      const blob = blobs[i];
      if (!blob) return;
      if (blob.size >= (facts.synced[a.id]?.bytes ?? 0)) hereNow.add(a.id); else older.add(a.id);
    });
    confirmRemoveFromDrive(list, hereNow, older, facts, onDone);
  });
}

function confirmRemoveFromDrive(list: SelectedAnalysis[], hereNow: Set<string>, older: Set<string>, facts: SelectionAudio, onDone: () => void): void {
  const copies = list.filter(a => hereNow.has(a.id));
  const lastCopy = list.filter(a => !hereNow.has(a.id));
  // Why some count as only on Drive though this device has a recording.
  const noted = (message: string) => (older.size ? `${t('sessions.bulkAudio.note.newerOnDrive', { n: older.size })} ${message}` : message);
  const size = (l: SelectedAnalysis[]) => formatBytes(l.reduce((s, a) => s + (facts.synced[a.id]?.bytes ?? 0), 0));
  const run = (chosen: SelectedAnalysis[]) => {
    void showBlockingProgress(t('sessions.syncAudio.remove.title'), chosen.map(a => ({
      label: a.name,
      run: async () => {
        // Started since the menu was drawn: removing under it would be undone
        // by the copy landing (the analysis's page never offers it then).
        if (inFlight(a.id)) return { status: 'skipped' as const, reason: t('sessions.bulkAudio.busy') };
        await unsyncSessionAudio(a.id);
        return { status: 'done' as const };
      },
    })), RECORDING_WORDS).then(onDone);
  };
  if (copies.length && lastCopy.length) {
    confirmModalWithOption(
      t('sessions.syncAudio.remove.title'),
      noted(t('sessions.bulkAudio.remove.messageMixed', { both: copies.length, size: size(copies), only: lastCopy.length })),
      t('sessions.syncAudio.remove.ok'),
      t('sessions.bulkAudio.remove.alsoLastCopy', { n: lastCopy.length }),
      (also) => run(also ? list : copies),
    );
    return;
  }
  const one = list.length === 1;
  const message = copies.length
    ? (one ? t('sessions.syncAudio.remove.message', { size: size(list) }) : t('sessions.bulkAudio.remove.message', { n: list.length, size: size(list) }))
    : one && older.size ? t('sessions.syncAudio.remove.messageNewer', { size: size(list) })
      : noted(one ? t('sessions.syncAudio.remove.messageOnly', { size: size(list) }) : t('sessions.bulkAudio.remove.messageOnly', { n: list.length, size: size(list) }));
  confirmModal(t('sessions.syncAudio.remove.title'), message, t('sessions.syncAudio.remove.ok'), () => run(list));
}
