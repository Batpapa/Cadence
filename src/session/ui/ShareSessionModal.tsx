import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, closeModalOf, updateTopModal, renderModalBody } from '../../components/modal';
import type { ComponentType } from 'preact';
import { ArrowRightIcon, UploadIcon, ShareIcon, CsvIcon, NotesIcon, CopyIcon, ScissorsIcon } from '../../components/icons';
import { ChoiceCard, InlineStatus } from '../../components/ui';
import { loadSessionAudio, probeSyncedAudio, downloadSyncedAudioOnce, type SyncedAudioProbe } from '../db';
import { shareAnalyses, exportAnalysesFile, packageSize, singleContent } from '../../services/sessionShareService';
import { ShareTooLargeError, isAbortError, shareFailure } from '../../services/shareService';
import { exportAnalysisCSV, exportAnalysisTXT, exportAnalysisClipsZip, analysisTextReport } from '../../services/analysisExport';
import { isScraperServerWarm } from '../../services/scraperServerStatus';
import { formatBytes } from '../../utils';
import { copyText } from '../../services/fileTransfer';
import type { Analysis, Detection } from '../model';
import { tuneName, useTuneNames } from './tuneNames';
import { setDetectionOn, clipPadding } from '../detections';
import { getContext } from '../../store';

// ── Share a session (annotations + optionally the audio) via a short key —
// same mechanism as card sharing (shareService.ts). showModal/closeModal are
// the shared modal shell (components/modal.tsx); what is inside it is this
// component's own.

// The export windows' icons: icons.tsx's, at the size every dialog's choice
// rows use, and the same the card library's export window shows (library.tsx's
// showExportModal) — 2026-12-22, the user: the two drew their own copies, at
// two sizes, and a TXT's « Fichier » showed the upload arrow here where the
// library shows the written page.
const EXPORT_ICON_SIZE = 20;
export const SHARE_ICON_FILE_UP = () => <UploadIcon size={EXPORT_ICON_SIZE} />;
export const SHARE_ICON_SHARE = () => <ShareIcon size={EXPORT_ICON_SIZE} />;
export const SHARE_ICON_CSV = () => <CsvIcon size={EXPORT_ICON_SIZE} />;
export const SHARE_ICON_TXT = () => <NotesIcon size={EXPORT_ICON_SIZE} />;
export const SHARE_ICON_CLIPBOARD = () => <CopyIcon size={EXPORT_ICON_SIZE} />;
const SHARE_ICON_CLIPS = () => <ScissorsIcon size={EXPORT_ICON_SIZE} />;

/** One way out, as every dialog of the app offers them (ChoiceCard): the
 *  description on screen — it was only a tooltip, which a finger never sees —
 *  and the icon in the accent, where each row had a decorative colour of its
 *  own. */
export function ShareChoiceCard({ icon: Icon, label, desc, onClick, disabled = false }: {
  icon: ComponentType; label: string; desc: string; onClick: () => void; disabled?: boolean;
}) {
  return (
    <ChoiceCard
      icon={<span class="flex items-center"><Icon /></span>}
      label={label}
      desc={desc}
      trailing={<ArrowRightIcon size={16} />}
      // ChoiceCard has no disabled state: greyed, and the click does nothing.
      class={disabled ? 'opacity-40 cursor-not-allowed pointer-events-none' : ''}
      onClick={disabled ? () => {} : onClick}
    />
  );
}

export function ShareKeyResult({ keyValue, secondsRemaining }: { keyValue: string; secondsRemaining: number }) {
  const [copied, setCopied] = useState(false);
  // The key takes the place of the progress line: a screen reader says it only
  // if the focus goes to it.
  const keyRef = useRef<HTMLDivElement>(null);
  useEffect(() => { keyRef.current?.focus({ preventScroll: true }); }, []);
  return (
    <>
      <div ref={keyRef} tabIndex={-1} class="outline-none text-center font-mono text-3xl font-bold tracking-[0.3em] text-primary py-2">{keyValue}</div>
      <button
        class="btn-primary w-full text-sm"
        onClick={() => {
          void copyText(keyValue).then(ok => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          });
        }}
      >
        {copied ? t('common.copied') : t('library.share.copy')}
      </button>
      <p class="text-xs text-muted text-center">{t('library.share.validity', { minutes: Math.floor(secondsRemaining / 60) })}</p>
    </>
  );
}

type UploadState =
  | { phase: 'idle' }
  /** `sent`/`total` once the body has started to go — a 3-hour recording from
   *  a phone takes minutes. */
  | { phase: 'uploading'; sent?: number; total?: number }
  /** In the share server's queue (shareService.ts), `position` counting this
   *  one. */
  | { phase: 'waiting'; position: number }
  | { phase: 'fetchingAudio' }
  | { phase: 'result'; key: string; secondsRemaining: number }
  | { phase: 'error'; message: string };

/** The clips zip, from the click to the download. */
type ClipsState =
  | { phase: 'idle' }
  | { phase: 'fetchingAudio' }
  | { phase: 'cutting'; done: number; total: number }
  | { phase: 'error'; message: string };

/** `close`: this window, wherever it stands — never "the top one", which is
 *  another by the time a recording has come down from Drive, or 900 ms after a
 *  copy (2026-12-29). */
function ShareSessionModal({ session, close }: { session: Analysis; close: () => void }) {
  const [audioBlob, setAudioBlob] = useState<Blob | null | undefined>(undefined); // undefined = still checking
  // When the recording is not on this device: what Drive ACTUALLY says about
  // its copy, asked when the modal opens. The record of an upload is a belief
  // (it once outlived a Drive emptied by hand — 2026-09-24), so the offer
  // follows the answer, never the record: available means sent along,
  // anything else is said as it is.
  const [remote, setRemote] = useState<SyncedAudioProbe | null>(null);
  const [probing, setProbing] = useState(false);
  /** Why the recording kept here could not be read: said as such, never as
   *  "no recording", and the formats that need no sound stay offered. */
  const [audioError, setAudioError] = useState<string | null>(null);
  const [includeAudio, setIncludeAudio] = useState(false);
  const [upload, setUpload] = useState<UploadState>({ phase: 'idle' });
  const [clips, setClips] = useState<ClipsState>({ phase: 'idle' });
  const [view, setView] = useState<'root' | 'package' | 'txt'>('root');
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  const [detailed, setDetailed] = useState(false);
  // Everything started from here, from the recording's download on — then the
  // wait in the queue and the upload after it: cancelled by the button, and by
  // the window closing — a key nobody will see is not worth the room it takes
  // from the next in line.
  const uploadCtrl = useRef<AbortController | null>(null);
  useEffect(() => () => uploadCtrl.current?.abort(), []);
  const begin = (): AbortSignal => {
    const ctrl = new AbortController();
    uploadCtrl.current = ctrl;
    return ctrl.signal;
  };
  // The names as the screen shows them, not the recogniser's lower case. The
  // name index is primed here because nothing guarantees a screen that lists
  // detections ran first (a share from the analysis browser does not).
  useTuneNames();
  const nameOf = (d: Detection) => tuneName(d).text;
  // A blank line between sets, with set detection on (2026-10-19).
  const setBreaks = setDetectionOn(getContext().user);

  // The header belongs to the shell, not to this body, so the two levels are
  // kept in step from here — same title-plus-back-arrow the card export modal
  // shows, rather than a second back link drawn inside the content. The phase
  // matters as much as the view, and for the same reasons the reference modal
  // has: there is nothing to go back TO mid-upload, a generated key must not
  // be one stray click from being lost, and a failed upload belongs back at
  // the two destinations rather than out at the format list.
  useEffect(() => {
    const packageTitle = t('sessions.export.cds');
    // Same rule for the clips: nothing to go back to while they are cut, and
    // a failure goes back to the formats.
    if (clips.phase === 'fetchingAudio' || clips.phase === 'cutting') {
      updateTopModal({ title: t('sessions.export.clips'), onBack: undefined });
    } else if (clips.phase === 'error') {
      updateTopModal({ title: t('sessions.export.clips'), onBack: () => setClips({ phase: 'idle' }) });
    } else if (upload.phase === 'uploading' || upload.phase === 'waiting' || upload.phase === 'result') {
      updateTopModal({ title: packageTitle, onBack: undefined });
    } else if (upload.phase === 'error') {
      updateTopModal({ title: packageTitle, onBack: () => setUpload({ phase: 'idle' }) });
    } else if (view === 'txt') {
      updateTopModal({ title: 'TXT', onBack: () => setView('root') });
    } else if (view === 'package') {
      updateTopModal({ title: packageTitle, onBack: () => setView('root') });
    } else {
      updateTopModal({ title: t('sessions.export.title'), onBack: undefined });
    }
  }, [view, upload.phase, clips.phase]);

  useEffect(() => {
    void (async () => {
      const blob = await loadSessionAudio(session.id).catch((e: unknown) => {
        setAudioError(e instanceof Error ? e.message : String(e));
      }) ?? null;
      const probe = blob ? null : await probeSyncedAudio(session.id).catch(() => null);
      setRemote(probe);
      setAudioBlob(blob);
      const bytes = blob?.size ?? (probe?.status === 'ok' ? probe.bytes : null);
      if (bytes !== null) setIncludeAudio(true);
    })();
    // eslint-disable-next-line
  }, [session.id]);

  /** From the button, so a token window may open: the only way past "the
   *  Google connection needs renewing" that GIS allows. */
  const probeAgain = () => {
    setProbing(true);
    void probeSyncedAudio(session.id, true).then(probe => {
      setRemote(probe);
      if (probe?.status === 'ok') setIncludeAudio(true);
    }).finally(() => setProbing(false));
  };

  if (audioBlob === undefined) {
    return <p class="text-xs text-muted text-center py-2">{t('sessions.share.checking')}</p>;
  }
  if (upload.phase === 'uploading') {
    // No figure until the first bytes have gone: the server may still be
    // waking up.
    const { sent, total } = upload;
    if (sent === undefined || !total) {
      return <p class="text-xs text-muted text-center py-2">{isScraperServerWarm() ? t('sessions.share.uploading') : t('sessions.share.wakingServer')}</p>;
    }
    return (
      <div class="space-y-2 py-2">
        <p class="text-xs text-muted text-center">{t('sessions.share.uploadingProgress', { sent: formatBytes(sent), total: formatBytes(total) })}</p>
        <div class="knowledge-bar"><div class="knowledge-fill bg-accent" style={{ width: `${Math.min(100, Math.floor(sent / total * 100))}%` }} /></div>
      </div>
    );
  }
  if (upload.phase === 'waiting') {
    return (
      <div class="space-y-3 py-2 text-center">
        <p class="text-xs text-muted">{t('sessions.share.waitingInQueue', { position: upload.position })}</p>
        <button class="btn-ghost text-xs" onClick={() => uploadCtrl.current?.abort()}>{t('common.cancel')}</button>
      </div>
    );
  }
  if (upload.phase === 'fetchingAudio') {
    return <p class="text-xs text-muted text-center py-2">{t('sessions.share.fetchingAudio')}</p>;
  }
  if (upload.phase === 'error') {
    return <InlineStatus tone="error" class="justify-center py-2">{upload.message}</InlineStatus>;
  }
  if (upload.phase === 'result') {
    return <ShareKeyResult keyValue={upload.key} secondsRemaining={upload.secondsRemaining} />;
  }
  if (clips.phase === 'fetchingAudio') {
    return <p class="text-xs text-muted text-center py-2">{t('sessions.share.fetchingAudio')}</p>;
  }
  if (clips.phase === 'cutting') {
    return <p class="text-xs text-muted text-center py-2">{t('sessions.export.clipsCutting', { done: clips.done, total: clips.total })}</p>;
  }
  if (clips.phase === 'error') {
    return <InlineStatus tone="error" class="justify-center py-2">{clips.message}</InlineStatus>;
  }

  const doUpload = async (withAudio: Blob | null, signal: AbortSignal) => {
    setUpload({ phase: 'uploading' });
    try {
      const { key, secondsRemaining } = await shareAnalyses(singleContent(session, withAudio), {
        signal,
        onWaiting: position => setUpload({ phase: 'waiting', position }),
        onProgress: (sent, total) => setUpload({ phase: 'uploading', sent, total }),
      });
      setUpload({ phase: 'result', key, secondsRemaining });
    } catch (e) {
      if (isAbortError(e)) { setUpload({ phase: 'idle' }); return; }
      // Said after the click, in the window, as the card export says it
      // (2026-12-17, the user): the server is asked nothing before — a server
      // that cannot be reached, or a package larger than it could ever hold.
      setUpload({ phase: 'error', message: e instanceof ShareTooLargeError
        ? t('sessions.share.tooBigForServer', { max: formatBytes(e.maxBytes), needed: formatBytes(needed) })
        : shareFailure(e) });
    }
  };

  const toFile = async (audio: Blob | null) => {
    try {
      await exportAnalysesFile(singleContent(session, audio), session.name);
      close();
    } catch (e) {
      setUpload({ phase: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  };

  const remoteBytes = remote?.status === 'ok' ? remote.bytes : null;
  const audioBytes = audioBlob?.size ?? remoteBytes;
  // What the key would send — said if the server refuses it as too large.
  const needed = packageSize(singleContent(session, null), [includeAudio ? audioBytes : null]);

  /** The audio to send, fetched from Drive at the moment it is needed when it
   *  is not here. A failure says so and sends nothing: an analysis quietly
   *  shared without the sound the box promised is the defect this replaced.
   *  The window closed meanwhile sends nothing either. */
  const withAudio = async (send: (audio: Blob | null, signal: AbortSignal) => Promise<void> | void) => {
    const signal = begin();
    if (!includeAudio) { await send(null, signal); return; }
    if (audioBlob) { await send(audioBlob, signal); return; }
    setUpload({ phase: 'fetchingAudio' });
    let fetched: Blob | null = null;
    try { fetched = await downloadSyncedAudioOnce(session.id, undefined, signal); } catch { /* reported below */ }
    if (signal.aborted) return;
    if (!fetched) {
      setUpload({ phase: 'error', message: t('sessions.share.fetchAudioFailed') });
      return;
    }
    setUpload({ phase: 'idle' });
    await send(fetched, signal);
  };

  /** Every clip, in one zip — the recording fetched from Drive first when it
   *  is not here, as the package does, and with the same refusal to pretend:
   *  a recording that cannot be had, or a clip that cannot be cut, says so and
   *  downloads nothing. */
  const exportClips = async () => {
    const signal = begin();
    let audio = audioBlob;
    if (!audio) {
      setClips({ phase: 'fetchingAudio' });
      try { audio = await downloadSyncedAudioOnce(session.id, undefined, signal); } catch { /* reported below */ }
      if (signal.aborted) return;
      if (!audio) {
        setClips({ phase: 'error', message: t('sessions.export.clipsFetchFailed') });
        return;
      }
    }
    const total = session.annotations.length;
    setClips({ phase: 'cutting', done: 0, total });
    try {
      await exportAnalysisClipsZip(session, audio, clipPadding(getContext().user), nameOf, (done, n) => {
        // Between two clips, the one place to stop: nothing is downloaded yet.
        if (signal.aborted) throw new Error('aborted');
        setClips({ phase: 'cutting', done, total: n });
      });
      close();
    } catch (e) {
      if (signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      // Worded as the clip window words it (extractClipModal.tsx).
      const shown = msg.startsWith('clip_format_unsupported') || msg.startsWith('clip_cannot_copy') ? t('audioPlayer.clip.unsupported') : msg;
      setClips({ phase: 'error', message: t('sessions.export.clipsFailed', { message: shown }) });
    }
  };

  // TXT has two destinations for the same bytes, so it gets a level of its
  // own — the shape the card export modal already uses for its package.
  // The short setlist unless the box is ticked — for both destinations, which
  // carry the same text whichever it is.
  if (view === 'txt') {
    return (
      <div class="space-y-3">
        <label class="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            class="card-checkbox"
            checked={detailed}
            onChange={(e) => setDetailed((e.target as HTMLInputElement).checked)}
          />
          <span class="text-xs text-muted">{t('sessions.export.txtDetailed')}</span>
        </label>
        <div class="space-y-2">
          <ShareChoiceCard
            icon={SHARE_ICON_TXT}
            label={t('library.export.file')}
            desc={t('sessions.export.txtDesc')}
            onClick={() => { exportAnalysisTXT(session, { detailed, nameOf, setBreaks }); close(); }}
          />
          <ShareChoiceCard
            icon={SHARE_ICON_CLIPBOARD}
            label={copied === 'no' ? t('common.copyToClipboard') : t(copied === 'yes' ? 'common.copied' : 'common.copyFailed')}
            desc={t('common.copyToClipboardDesc')}
            onClick={() => {
              void copyText(analysisTextReport(session, { detailed, nameOf, setBreaks })).then(ok => {
                setCopied(ok ? 'yes' : 'failed');
                // Long enough to read the confirmation, short enough not to
                // feel stuck. A failure keeps the modal open: there is nothing
                // in the clipboard, so closing would look like success.
                if (ok) setTimeout(close, 900);
              });
            }}
          />
        </div>
      </div>
    );
  }

  // Two levels, mirroring the card export modal: the root offers the FORMATS, and the .cds package — whose two destinations (a file, a share
  // key) are the same bytes going to different places — opens underneath.
  // The audio checkbox lives in that sub-view and nowhere else, because audio
  // is a property of the package: offering it beside CSV and TXT, which can
  // never carry it, is the kind of dead control people click and then distrust.
  if (view === 'package') {
    return (
      <div class="space-y-3">
        {audioBytes !== null ? (
          <>
            <label class="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                class="card-checkbox"
                checked={includeAudio}
                onChange={(e) => setIncludeAudio((e.target as HTMLInputElement).checked)}
              />
              <span class="text-xs text-muted">{t('sessions.share.includeAudio', { size: formatBytes(audioBytes) })}</span>
            </label>
            {!audioBlob && <p class="text-xs text-dim">{t('sessions.share.audioFromDrive')}</p>}
          </>
        ) : remote && remote.status !== 'gone' ? (
          // On Drive by the record, but Drive cannot be asked right now.
          // Greyed, with the reason — and, for a token, the one way through.
          <>
            <label class="flex items-center gap-2 select-none opacity-40 cursor-not-allowed">
              <input type="checkbox" class="card-checkbox" checked={false} disabled />
              <span class="text-xs text-muted">{t('sessions.share.includeAudioUnknown')}</span>
            </label>
            <p class="text-xs text-dim">
              {t(remote.status === 'needsAuth' ? 'sessions.share.audioNeedsAuth' : 'sessions.share.audioOffline')}
            </p>
            {remote.status === 'needsAuth' && (
              <button class="btn-ghost text-xs" disabled={probing} onClick={probeAgain}>
                {t(probing ? 'sessions.share.checking' : 'sessions.share.checkDrive')}
              </button>
            )}
          </>
        ) : audioError ? (
          <p class="text-xs text-dim">{t('sessions.audioReadFailed', { error: audioError })}</p>
        ) : remote?.status === 'gone' ? (
          <p class="text-xs text-dim">{t('sessions.share.audioGone')}</p>
        ) : (
          <p class="text-xs text-dim">{t('sessions.share.noAudio')}</p>
        )}

        <div class="space-y-2 mt-1">
          <ShareChoiceCard
            icon={SHARE_ICON_FILE_UP}
            label={t('library.export.file')}
            desc={t('sessions.share.fileDesc')}
            onClick={() => { void withAudio(toFile); }}
          />
          <ShareChoiceCard
            icon={SHARE_ICON_SHARE}
            label={t('library.share.label')}
            desc={t('library.share.desc')}
            onClick={() => { void withAudio(doUpload); }}
          />
        </div>
      </div>
    );
  }

  return (
    <div class="space-y-2">
      <ShareChoiceCard
        icon={SHARE_ICON_FILE_UP}
        label={t('sessions.export.cds')}
        desc={t('sessions.export.cdsDesc')}
        onClick={() => setView('package')}
      />
      {/* Read-only: neither comes back into Cadence, and neither carries audio. */}
      <ShareChoiceCard
        icon={SHARE_ICON_CSV}
        label="CSV"
        desc={t('sessions.export.csvDesc')}
        onClick={() => { exportAnalysisCSV(session, nameOf, { setBreaks }); close(); }}
      />
      <ShareChoiceCard
        icon={SHARE_ICON_TXT}
        label="TXT"
        desc={t('sessions.export.txtDesc')}
        onClick={() => setView('txt')}
      />
      {/* Read-only too, and the one that needs the recording: greyed with the
          reason when it cannot be had, rather than failing after the click. */}
      <ShareChoiceCard
        icon={SHARE_ICON_CLIPS}
        label={t('sessions.export.clips')}
        desc={t('sessions.export.clipsDesc')}
        disabled={audioBytes === null || session.annotations.length === 0}
        onClick={() => { void exportClips(); }}
      />
      {session.annotations.length > 0 && audioBytes !== null && !audioBlob && (
        <p class="text-xs text-dim">{t('sessions.export.clipsFromDrive')}</p>
      )}
      {session.annotations.length > 0 && audioBytes === null && (
        <>
          <p class="text-xs text-dim">
            {t(remote?.status === 'needsAuth' ? 'sessions.share.audioNeedsAuth'
              : remote && remote.status !== 'gone' ? 'sessions.share.audioOffline'
              : audioError ? 'sessions.audioReadFailed'
              : 'sessions.export.clipsNoAudio', { error: audioError ?? '' })}
          </p>
          {remote?.status === 'needsAuth' && (
            <button class="btn-ghost text-xs" disabled={probing} onClick={probeAgain}>
              {t(probing ? 'sessions.share.checking' : 'sessions.share.checkDrive')}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Imperative bridge — showModal (the shared modal shell) still needs a plain
 *  HTMLElement body; everything inside it is this component's own JSX now.
 *  Same name/signature as the function it replaces. */
export function showShareSessionModal(session: Analysis): void {
  // Unmounted on dismissal: a wait in the share queue, or an upload, stops
  // with the window rather than going on behind it.
  const { el, cleanup } = renderModalBody(<ShareSessionModal session={session} close={() => { closeModalOf(el); cleanup(); }} />);
  showModal(t('sessions.export.title'), el, [], { onDismiss: cleanup });
}
