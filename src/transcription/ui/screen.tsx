import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { failureCause, DeviceFullError } from '../../services/networkRequest';
import { appState, mutate, navigate } from '../../store';
import { GearIcon, ExternalLinkIcon, ResetIcon, UploadIcon, CloudUpIcon, TrashIcon, AlignBarIcon } from '../../components/icons';
import { downloadIcon } from '../../components/playbackIcons';
import { hasLibrary } from '../../services/pageMode';
import { alertModal, confirmModal } from '../../components/modal';
import { registerOverlay } from '../../components/overlayStack';
import type { ContextMenuEntry } from '../../components/contextMenu';
import { mountScoreViewer, type ScoreViewer } from '../../components/scoreViewer';
import type { AudioSyncBinding } from '../../components/viewerShared';
import { mountScoreFollow } from '../../session/ui/ScoreFollowView';
import { fmtTime, TitleRow, NotOnDriveBtn, driveAudioStateOf, confirmForgetHere } from '../../session/ui/sessionUiShared';
import { confirmDownload } from '../../session/ui/PassRow';
import { followFrom, followTo, type FollowAudio } from '../../session/scoreFollowClient';
import { fetchRemotePassage } from '../../session/audio/remotePassage';
import { COMPANION_GONE, isDriveConnected, readCompanionRange } from '../../services/driveService';
import { isDriveAuthFailure } from '../../services/driveAuthFailure';
import { downloadBlob } from '../../services/fileTransfer';
import { audioExtension } from '../../services/zip';
import { detectAudioFile } from '../../session/audio/clipExtract';
import { sanitizeFileBase } from '../../services/attachmentNames';
import { fmtDate } from '../../services/dateFormat';
import { formatBytes } from '../../utils';
import { currentAbc, editTranscriptionTree, transcriptionModuleOf, transcriptionTreeOf, type TranscriptionRecord } from '../model';
import { FolderPicker } from '../../components/folderBrowser';
import { placeSession } from '../../session/sessionTree';
import { saveCorrection, revertToDraft, renameTranscription, deleteTranscriptions } from '../actions';
import { clearDeleted } from './clearDeleted';
import { transcriptionAudio, transcriptionDownloads } from '../audioSync';
import { SOURCE_ICON, sourceName, startRedo } from './setup';
import { showExportAbcModal } from './exportModal';
import { showAddToCard } from './cardModals';
import { AddedTo } from './AddedTo';
import { runRealign } from './realign';
import { abcHeader } from './library';

// ── A transcription ──────────────────────────────────────────────────────────
// Laid out as an analysis is (SessionSummary.tsx): its title row — the name,
// renamed by a tap, the ⋯ and the bin — the line that says what it is, then
// its score, in the score viewer itself (components/scoreViewer.ts — the one a
// card's score opens in), editable, its audio sync on the recording it was
// written out of; the draft as the transcriber wrote it kept apart, to go
// back to. Then into the cards (cardModals.tsx).
//
// Its recording as an analysis's (2026-11-28, the user: "comme l'analyse"):
// here, on Drive, or both (audioSync.ts); its ⋯ menu ends with the same
// "Audio" section, and a recording only on Drive is followed from there.

/** A transfer that did not go through, said. */
function alertTransfer(e: unknown): void {
  if (e instanceof Error && e.message === COMPANION_GONE) { alertGone(); return; }
  alertModal(
    t('sessions.syncAudio.failed.title'),
    t('sessions.syncAudio.failed.message', { error: failureCause(e) }),
  );
}

/** A removal from Drive that did not go through: the file is still there. */
function alertRemove(e: unknown): void {
  if (isDriveAuthFailure(e)) return;          // a Google window closed: the user's own answer
  alertModal(
    t('sessions.syncAudio.removeFailed.title'),
    t('sessions.syncAudio.removeFailed.message', { error: failureCause(e) }),
  );
}

function alertGone(): void {
  alertModal(t('sessions.syncAudio.gone.title'), t('transcription.syncAudio.gone.message'));
}

/** The audio sync on the transcription's own recording: its passage. From
 *  this device, or from Drive — the toggle then wearing the cloud. */
function followRecording(record: TranscriptionRecord, getAudio: () => Promise<FollowAudio | undefined>, fromDrive: boolean): AudioSyncBinding {
  return {
    fromDrive,
    // Followed whatever the verdict (viewerShared.ts): the score was written
    // from this very recording.
    forcedByDefault: true,
    plays: (version) => /^K:/m.test(version),
    mount: (host, version, face, expanded, onState, forced, transpose, below, editor) =>
      mountScoreFollow(host, {
        target: { kind: 'passage', start: record.from, end: record.to, home: true, loose: true },
        version, face, expanded, onState, forced, transpose, below, editor,
        getAudio,
      }),
  };
}

/** The passage a score follows when its recording is only on Drive: fetched
 *  on its own, as a detection's is (PassRow's followAudioFromDrive); the whole
 *  recording only for a format no passage can be read from — asked first in
 *  the manual mode, and kept here then. Undefined when it could not be had,
 *  the user told why. */
async function followFromDrive(r: TranscriptionRecord): Promise<FollowAudio | undefined> {
  const entry = transcriptionModuleOf(appState.value)?.syncedAudio?.[r.id];
  if (!entry) return undefined;
  const from = followFrom(r.from);
  const to = followTo(r.to);
  try {
    const clip = await fetchRemotePassage(
      (s, e) => readCompanionRange(entry.fileId, s, e, true),
      { bytes: entry.bytes, duration: r.duration },
      from, to, entry.fileId,
    );
    if (clip) return { blob: clip.blob, start: from, id: `transcription:${r.id}:${from}` };
  } catch (e) {
    alertTransfer(e);
    return undefined;
  }
  if (transcriptionDownloads.mode.value === 'manual' && !await confirmDownload(entry.bytes)) return undefined;
  try {
    const blob = await transcriptionAudio.fetch(r.id);
    if (!blob) { alertGone(); return undefined; }
    return { blob, start: 0, id: `transcription:${r.id}` };
  } catch (e) {
    // No room to keep it: it is here all the same, for this time.
    if (e instanceof DeviceFullError) return { blob: e.blob, start: 0, id: `transcription:${r.id}` };
    alertTransfer(e);
    return undefined;
  }
}

/** What it is, in a line, as an analysis's detail: where it came from, when,
 *  the passage, the dance said, and the metre and key the score has now. */
function detailLine(r: TranscriptionRecord): string {
  const abc = currentAbc(r);
  const whole = r.from <= 0.05 && r.to >= r.duration - 0.05;
  return [
    r.origin && r.origin !== r.name ? r.origin : sourceName(r.source),
    fmtDate(r.createdAt),
    whole ? fmtTime(r.duration) : t('transcription.info.passage', { from: fmtTime(r.from), to: fmtTime(r.to) }),
    r.settings.dance,
    abcHeader(abc, 'M'),
    abcHeader(abc, 'K'),
  ].filter(Boolean).join(' · ');
}

/** The recording saved as a file, named after the transcription; its
 *  extension from its type, or its head when the type says nothing (the
 *  analysis's download, SessionSummary.tsx). */
async function downloadRecording(r: TranscriptionRecord, audio: Blob): Promise<void> {
  let ext = audioExtension(audio.type || r.mimeType);
  if (ext === 'bin') ext = (await detectAudioFile(audio))?.extension ?? ext;
  downloadBlob(audio, `${sanitizeFileBase(r.name) || 'transcription'}.${ext}`);
}

export function TranscriptionScreen({ id, target }: { id: string; target?: string }) {
  const record = transcriptionModuleOf(appState.value)?.transcriptions[id];
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<ScoreViewer | null>(null);
  /** The recording on this device: undefined while it is looked for, null
   *  when this device does not hold it. */
  const [audio, setAudio] = useState<Blob | null | undefined>(undefined);
  /** Bumped to show the score afresh (back to the draft): the viewer reads
   *  its text once, at its mounting. */
  const [epoch, setEpoch] = useState(0);
  /** Set while going back to the draft, or renaming: the text on screen is
   *  dropped, not written over the one just stored. */
  const dropPending = useRef(false);
  const present = !!record;
  /** "Align the bars": a note being chosen on the score (realign.tsx) — read
   *  by the viewer at each tap, through refs: it is mounted once. */
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  pickingRef.current = picking;
  const onPickRef = useRef<(rank: number) => void>(() => {});
  /** The tool as the viewer holds it (ViewerTool), its work done by the
   *  page's latest render; and how to tell the viewer it has ended. */
  const alignRef = useRef<{ start: (end: () => void) => void; stop: () => void }>({ start: () => {}, stop: () => {} });
  const pickEndRef = useRef<(() => void) | null>(null);
  /** The viewer remounted for the tool — a corrected score gone back to the
   *  draft (the tool then running again), or the bars just aligned: opened on
   *  the editor's face, where the tool was. */
  const reopen = useRef<{ tool?: string } | null>(null);
  // A note being chosen is a layer: Escape and Back end it, not the page.
  useEffect(() => (picking ? registerOverlay(() => alignRef.current.stop()) : undefined), [picking]);

  /** Its Drive copy, read live: it arrives with a sync from the device that
   *  made it (SessionSummary's `synced`, for the same reason). */
  const synced = transcriptionModuleOf(appState.value)?.syncedAudio?.[id] ?? null;
  const driveOn = isDriveConnected();
  /** A copy on a Drive this device is connected to — the only kind it can
   *  reach without having it. */
  const reachable = !!synced && driveOn;
  /** An upload, removal or download of this page's in flight. */
  const [busySync, setBusySync] = useState(false);
  /** The last one failed: the cloud stays red afterwards. */
  const [syncFailed, setSyncFailed] = useState(false);
  /** The recording brought down from Drive for THIS visit — a file to save,
   *  a transcription done again — not kept here: keeping it is "Keep on this
   *  device" (the analysis's rule, 2026-11-05). */
  const [temp, setTemp] = useState<Blob | null>(null);
  /** That download's progress, 0–1, while it runs. */
  const [tempProgress, setTempProgress] = useState<number | null>(null);
  const [downloading, setDownloading] = useState(false);

  const driveState = driveAudioStateOf({
    busy: busySync, failed: syncFailed, synced: !!synced, auto: transcriptionAudio.autoUploadState.value[id],
  });
  // Brought here in the background meanwhile (audioDownloads.ts), or kept
  // from this page: picked up without a reload.
  const downloadProgress = transcriptionAudio.downloadProgress.value[id];
  const arrived = transcriptionAudio.arrivals.value.has(id);

  useEffect(() => {
    let live = true;
    void transcriptionAudio.load(id).then(b => { if (live) setAudio(b ?? null); }, () => { if (live) setAudio(null); });
    return () => { live = false; };
  }, [id, arrived]);

  /** Whether the recording can be had at all, here or from Drive: what the
   *  viewer is mounted afresh for — not for the recording merely moving. One
   *  brought here while its audio sync is on (the whole file the sync asked
   *  to download) remounted the viewer, and turned the sync off under the
   *  user's finger (seen 2026-11-28). */
  const ready = audio !== undefined;
  const available = !!audio || reachable;

  // The viewer, mounted once the recording is known (its audio sync needs
  // it), afresh at each epoch; its corrections written as they are saved. Gone
  // with the transcription (deleted elsewhere): its sound and its keys too.
  useEffect(() => {
    const host = hostRef.current;
    const r = transcriptionModuleOf(appState.value)?.transcriptions[id];
    if (!host || !r || !ready) return;
    // The recording each time the sync is turned on: this device's when it
    // has it now, else Drive's — fetched once for the viewer. The cloud on
    // the tab says where it was when the viewer opened.
    let fromDriveOnce: Promise<FollowAudio | undefined> | null = null;
    const follow = available
      ? followRecording(r, async () => {
        const blob = await transcriptionAudio.load(id).catch(() => undefined);
        if (blob) return { blob, start: 0, id: `transcription:${r.id}` };
        fromDriveOnce ??= followFromDrive(r).then(a => { if (!a) fromDriveOnce = null; return a; });
        return fromDriveOnce;
      }, !audio)
      : undefined;
    const viewer = mountScoreViewer(host, {
      text: currentAbc(r),
      name: `${sanitizeFileBase(r.name) || 'transcription'}.abc`,
      save: async (text) => {
        if (dropPending.current) return 'saved';   // about to be shown afresh
        try { return (await saveCorrection(id, text)) ? 'saved' : 'failed'; } catch { return 'failed'; }
      },
      // On the face the user's preferences open a score on, as a card's: the
      // editor's face (the pencil) is one tap away, and opened on it the stave
      // had a line of room under the audio sync (tried 2026-11-28).
      // Offered, not switched on: switched on, the audio sync plays at once
      // (ScoreFollowView's autoplay) — at every opening of the page, looping,
      // which nobody asked for (seen 2026-11-28). One tap on its tab, as on a
      // card. No Play-along: of no use here (the user, 2026-11-28).
      ...(follow ? { audioSync: follow } : {}),
      playAlong: false,
      // One tune, saved as it is typed (2026-11-28, the user): no versions,
      // no Save — the transcriber's draft is kept apart, one tap away.
      autoSave: true,
      notePick: { active: () => pickingRef.current, pick: (rank) => onPickRef.current(rank) },
      // The editor's tools (viewerTools.tsx): "Align the bars", with the
      // recording to be had — the transcription is done again.
      ...(available ? {
        tools: [{
          id: 'align', label: t('transcription.align.title'), icon: AlignBarIcon, hint: t('transcription.align.pick'),
          start: (end: () => void) => alignRef.current.start(end), stop: () => alignRef.current.stop(),
        }],
      } : {}),
      ...(reopen.current ? { initialFace: 'both' as const, ...(reopen.current.tool ? { initialTool: reopen.current.tool } : {}) } : {}),
    });
    reopen.current = null;
    viewerRef.current = viewer;
    return () => {
      // Left by a way that asks nothing (the header, the drawer, back): the
      // edit is written, not lost — the transcriber's draft is kept apart
      // whatever happens, "Back to the draft" one tap away (the review of
      // 2026-11-28).
      const pending = dropPending.current ? null : viewer.pendingText();
      dropPending.current = false;
      if (pending !== null) void saveCorrection(id, pending);
      viewer.dispose();
      viewerRef.current = null;
    };
    // eslint-disable-next-line
  }, [id, ready, available, epoch, present]);

  /** A write the device refused (full): on screen all the same, said and tried
   *  again by the app (saveHealth.ts). The viewer still has to be shown afresh:
   *  until it is, what is typed in it goes nowhere (dropPending). */
  const evenRefused = (write: Promise<unknown>) => write.catch(() => {});

  /** Renamed: the score's title with it (renameTranscription), so the viewer
   *  too, which holds the text it was mounted with and would write the old
   *  title back at the next edit (2026-12-29). What is typed and not written
   *  yet goes first. */
  const rename = async (name: string) => {
    const pending = viewerRef.current?.pendingText() ?? null;
    dropPending.current = true;   // from here on, the viewer's text is the old one
    if (pending !== null) await evenRefused(saveCorrection(id, pending));
    const text = () => { const r = transcriptionModuleOf(appState.value)?.transcriptions[id]; return r && currentAbc(r); };
    const before = text();
    await evenRefused(renameTranscription(id, name));
    if (pending === null && text() === before) { dropPending.current = false; return; }
    if (pending !== null) reopen.current = {};   // being written in: the editor's face again
    setEpoch(e => e + 1);
  };

  /** Leaving: an edit not saved asks first (the viewer's own question). */
  const leave = (go: () => void) => { if (!viewerRef.current?.guardLeave(go)) go(); };

  if (!record) return <p class="text-sm text-dim p-6">{t('transcription.notFound')}</p>;

  /** The recording for this visit, from Drive: the one already brought down,
   *  else a download whose progress the page shows. Null when it could not be
   *  had — the user told why — or while one is already coming. Asked from a
   *  click only: Drive's token cannot be renewed outside one. */
  const fetchTemp = (): Promise<Blob | null> => {
    if (temp) return Promise.resolve(temp);
    if (tempProgress !== null || busySync || !synced) return Promise.resolve(null);
    setTempProgress(0);
    return transcriptionAudio.downloadOnce(id, setTempProgress)
      .then(blob => {
        if (!blob) { alertGone(); return null; }
        setTemp(blob);
        return blob;
      })
      .catch((e: unknown) => { alertTransfer(e); return null; })
      .finally(() => setTempProgress(null));
  };

  /** Copies the recording to Drive — asked first: it spends the user's
   *  bandwidth and their Drive space; not red, nothing is lost by it. */
  const uploadToDrive = () => {
    if (busySync || synced || !audio) return;
    setSyncFailed(false);
    confirmModal(
      t('sessions.syncAudio.confirm.title'),
      t('sessions.syncAudio.confirm.message', { size: formatBytes(audio.size) }),
      t('sessions.syncAudio.confirm.ok'),
      () => {
        setBusySync(true);
        void transcriptionAudio.upload(id)
          .catch((e: unknown) => { setSyncFailed(true); alertTransfer(e); })
          .finally(() => setBusySync(false));
      },
      { destructive: false },
    );
  };

  /** Removes the Drive copy — red: with nothing here, the last copy there is. */
  const removeFromDrive = () => {
    if (busySync || !synced) return;
    setSyncFailed(false);
    confirmModal(
      t('sessions.syncAudio.remove.title'),
      // A smaller copy here is an older one: Drive's is the last of it.
      t(!audio ? 'transcription.syncAudio.remove.messageOnly'
        : audio.size < synced.bytes ? 'transcription.syncAudio.remove.messageNewer' : 'sessions.syncAudio.remove.message', { size: formatBytes(synced.bytes) }),
      t('sessions.syncAudio.remove.ok'),
      () => {
        setBusySync(true);
        void transcriptionAudio.unsync(id).catch(alertRemove).finally(() => setBusySync(false));
      },
    );
  };

  /** This device's copy, freed: undone by a download with a copy on Drive,
   *  the end of the recording without one — two messages. */
  const forgetHere = () => confirmForgetHere({
    synced: !!synced,
    // Drive asked first: the record may outlive the file (2026-12-18).
    verify: () => transcriptionAudio.verifyCopies([id], true),
    noCopy: t('transcription.forgetAudio.message'),
    onConfirm: () => { void transcriptionAudio.forget(id).then(() => setAudio(null)); },
  });

  /** Keeps a recording only on Drive on this device: the one brought down for
   *  this visit, else a download. Never on its own from here — that is the
   *  automatic mode's to decide, where the user decided it. */
  const keepHere = () => {
    if (busySync) return;
    if (temp) { void transcriptionAudio.keepHere(id, temp).catch(alertTransfer); return; }
    setBusySync(true);
    void transcriptionAudio.fetch(id)
      .then(blob => { if (!blob) alertGone(); })
      .catch(alertTransfer)
      .finally(() => setBusySync(false));
  };

  /** The file, from wherever it is: here, or from Drive for this visit. */
  const saveAudioFile = () => {
    if (downloading) return;
    setDownloading(true);
    void (audio ? Promise.resolve(audio) : fetchTemp())
      .then(blob => (blob ? downloadRecording(record, blob) : undefined))
      .finally(() => setDownloading(false));
  };

  /** "Align the bars" (realign.tsx) — the editor's tool (2026-11-28, the
   *  user: a wrench there, in view, where it was in the ⋯ menu): a note is
   *  tapped on the score. On whatever ABC is on screen since 2026-12-08 — the
   *  draft, a correction, an edit being typed: nothing is transcribed again,
   *  its own bar lines are laid out again. */
  alignRef.current = {
    start: (end) => { pickEndRef.current = end; setPicking(true); },
    stop: () => { const end = pickEndRef.current; pickEndRef.current = null; end?.(); setPicking(false); },
  };
  // The note tapped: the bars laid out through it, timed on the recording
  // here, else from Drive for this once (a tap is a gesture: the token can be
  // had) — in the ABC the score tapped was drawn from: an edit being typed,
  // else the one stored.
  onPickRef.current = (rank) => {
    alignRef.current.stop();
    // A transfer under way: Drive's copy cannot be had for now — said, not a
    // tap that does nothing.
    if (!audio && !temp && (busySync || tempProgress !== null)) { alertModal(t('transcription.align.title'), t('transcription.align.wait')); return; }
    const now = transcriptionModuleOf(appState.value)?.transcriptions[id];
    if (!now) return;
    const abc = viewerRef.current?.pendingText() ?? currentAbc(now);
    void (audio ? Promise.resolve(audio) : fetchTemp()).then(blob => {
      // the ABC on screen replaced: the edit it was drawn from not written back
      if (blob) runRealign(id, blob, abc, rank, () => { dropPending.current = true; reopen.current = {}; setEpoch(e => e + 1); });
    });
  };

  /** Nothing is offered that would start a second transfer over one in
   *  flight: this page's own, the automatic copy, or a download. */
  const transferring = busySync || driveState === 'uploading' || tempProgress !== null || downloadProgress !== undefined;
  const comingFromDrive = !audio ? (tempProgress ?? downloadProgress ?? null) : null;

  const corrected = record.abc !== undefined;
  const Icon = SOURCE_ICON[record.source];
  const fileName = `${sanitizeFileBase(record.name) || 'transcription'}.abc`;
  const audioIcon = <span class="flex items-center" dangerouslySetInnerHTML={{ __html: downloadIcon(14) }} />;
  // The analysis's order (SessionSummary's title menu), the export aside: it
  // is a button under the score since 2026-11-28 (the user: "le plus
  // important", and hidden in here). First the two that replace what is written, as re-analysing
  // is — its icon, not red, asked first, the question not red either: nothing
  // is deleted (2026-11-28, the user); then the score's own; then, under a
  // heading, what can be done with the recording — the analysis's section,
  // only what applies NOW (2026-11-28, the user), the two deletions red.
  const menu: ContextMenuEntry[] = [
    ...(corrected ? [{ label: t('transcription.menu.revert'), icon: <ResetIcon size={14} />, onClick: () => confirmModal(
      t('transcription.menu.revert'), t('transcription.revert.message'), t('transcription.revert.confirm'),
      () => { dropPending.current = true; void evenRefused(revertToDraft(id)).then(() => setEpoch(e => e + 1)); },
      { destructive: false },
    ) }] : []),
    // Again, other settings or another passage (2026-11-28, the user: a
    // button for it after all) — the edit on screen settled first; from Drive
    // for this once when the recording is only there.
    ...(audio || temp || (reachable && !transferring) ? [{
      label: t('transcription.menu.redo'), icon: <ResetIcon size={14} />,
      onClick: () => leave(() => void startRedo(id, audio ? undefined : fetchTemp)),
    }] : []),
    { label: t('transcription.menu.prefs'), icon: <GearIcon size={14} />, onClick: () => viewerRef.current?.openPrefs() },
    { label: t('fileViewer.abc.openInAbcTools'), icon: <ExternalLinkIcon size={12} />, onClick: () => viewerRef.current?.openInAbcTools() },
    ...(audio || reachable ? [{ heading: t('sessions.menu.audio') }] : []),
    ...((audio || reachable) && !downloading && (audio || !transferring) ? [{
      label: t('sessions.menu.download'), icon: audioIcon, onClick: saveAudioFile,
    }] : []),
    ...(!audio && reachable && !transferring ? [{
      label: t('sessions.menu.keepHere', { size: formatBytes(synced!.bytes) }), icon: audioIcon, onClick: keepHere,
    }] : []),
    ...(audio && driveOn && !synced && !transferring ? [{
      label: t('sessions.menu.upload'), icon: <CloudUpIcon size={14} />, onClick: uploadToDrive,
    }] : []),
    ...(audio ? [{
      label: t('sessions.menu.forgetHere', { size: formatBytes(audio.size) }), icon: <TrashIcon size={14} />, danger: true, onClick: forgetHere,
    }] : []),
    ...(reachable && !transferring ? [{
      label: t('sessions.menu.removeDrive', { size: formatBytes(synced!.bytes) }), icon: <TrashIcon size={14} />, danger: true, onClick: removeFromDrive,
    }] : []),
  ];

  return (
    <div class="h-full flex flex-col p-6 gap-3 view-enter">
      <div class="shrink-0">
        <TitleRow
          getName={() => record.name}
          getDefaultName={() => record.name}
          onRename={(name) => { void rename(name); }}
          onDelete={() => {
            // Left first: this page has nothing to show for a record gone.
            navigate({ view: 'transcriptions' });
            void deleteTranscriptions([id]).then(leftovers => clearDeleted(leftovers, new Map([[id, record.name]])));
          }}
          deleteTexts={{
            label: t('transcription.delete.title'),
            title: t('transcription.delete.title'),
            message: t('transcription.delete.message', { name: record.name }),
          }}
          menu={menu}
        />
        {/* Where it lives, as an analysis's (AnalysisFolderPicker): nothing
            while there are no folders. */}
        <FolderPicker
          tree={transcriptionTreeOf(appState.value)}
          itemId={id}
          onPlace={(folderId) => { void mutate(s => editTranscriptionTree(s, tr => placeSession(tr, id, folderId))); }}
        />
        {/* The analyses' line under a name (AnalysisBrowser's Card): the
            source's glyph, what it is; corrected or not, in a word. At its
            end, the analysis's struck cloud: here but not on Drive, the one
            state of the recording nothing else on the page says. */}
        <div class="mt-1 text-xs text-dim flex items-start gap-1.5">
          <span class="shrink-0 flex items-center h-4" title={sourceName(record.source)}><Icon size={12} /></span>
          <span class="min-w-0 flex-1">
            {detailLine(record)}
            {corrected && <span class="text-warn"> · {t('transcription.corrected')}</span>}
          </span>
          {audio && driveOn && driveState !== 'on' && (
            <span class="shrink-0 -my-1.5"><NotOnDriveBtn state={driveState} onClick={uploadToDrive} /></span>
          )}
        </div>
        {comingFromDrive !== null && (
          <p class="text-xs text-accent mt-1 tabular-nums">{t('sessions.playFromDrive.downloading', { percent: Math.round(comingFromDrive * 100) })}</p>
        )}
        {audio === null && !reachable && <p class="text-xs text-warn mt-1">{t('transcription.audioElsewhere')}</p>}
      </div>

      {/* The viewer lays itself out in this box (scoreViewer.ts): its host
          is its own, this wrapper is what has the height. */}
      <div class="flex-1 min-h-0 flex flex-col">
        <div ref={hostRef} />
      </div>

      {/* Where it went, and a correction taken there (AddedTo.tsx). */}
      {hasLibrary() && <AddedTo record={record} act={leave} target={target} />}

      {/* What a transcription is for, under it: the .abc out — a file or the
          clipboard, the edit on screen included — and one way into the cards,
          a new one or an existing one (cardModals.tsx). The export alone, and
          primary, without a library (the standalone page): no card to add to.
          Side by side when both fit on one line, one under the other else —
          never a label cut in two (a phone at 125 %, 2026-11-28). */}
      <div class="flex flex-wrap gap-2 shrink-0">
        <button
          type="button"
          class={`${hasLibrary() ? 'btn-outline' : 'btn-primary'} grow basis-40 whitespace-nowrap inline-flex items-center justify-center gap-1.5`}
          data-tour="transcription-export"
          onClick={() => showExportAbcModal(viewerRef.current?.pendingText() ?? currentAbc(record), fileName)}
        >
          <UploadIcon size={14} />
          {t('transcription.menu.export')}
        </button>
        {hasLibrary() && (
          <button type="button" class="btn-primary grow basis-40 whitespace-nowrap inline-flex items-center justify-center" data-tour="transcription-to-card" onClick={() => leave(() => showAddToCard(record))}>
            {t('transcription.toCard.add')}
          </button>
        )}
      </div>
    </div>
  );
}
