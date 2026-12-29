import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, closeModalOf, renderModalBody, updateTopModal } from '../../components/modal';
import { InlineStatus } from '../../components/ui';
import { loadSessionAudio, probeSyncedAudio, downloadSyncedAudioOnce, type SyncedAudioProbe } from '../db';
import { shareAnalyses, exportAnalysesFile, packageSize, type PackageContent } from '../../services/sessionShareService';
import { ShareTooLargeError, isAbortError, shareFailure } from '../../services/shareService';
import { isScraperServerWarm } from '../../services/scraperServerStatus';
import { ZIP32_MAX_BYTES } from '../../services/zip';
import { formatBytes } from '../../utils';
import type { Analysis } from '../model';
import type { PackageFolder } from '../sessionTree';
import { ShareChoiceCard, ShareKeyResult, SHARE_ICON_FILE_UP, SHARE_ICON_SHARE } from './ShareSessionModal';

// ── Exporting a selection of analyses (2026-12-16) ───────────────────────────
// What the explorer's selection bar opens (folderBrowser.tsx, AnalysisBrowser):
// the analyses picked and the folders picked with everything under them, in
// ONE package of the unified format (sessionShareService.ts), to a file or a
// share key — the single analysis's package view (ShareSessionModal.tsx), for
// several. No CSV, TXT or clips here: those are one analysis's reports, and the
// detections page already lists every analysis's detections at once.
//
// The recordings: each one here is sent as it is, each one only on Drive is
// brought down at the click and not kept, as for one analysis. One that can be
// had from neither place goes without — said before the click, with the count,
// rather than refused: one lost recording must not hold back thirty evenings.
// One that Drive should have but fails to give at the click stops the whole
// export, as for one analysis: the box promised it.

/** Where one analysis's recording can be had. */
type AudioSource =
  | { kind: 'here'; blob: Blob }
  | { kind: 'drive'; bytes: number }
  /** Drive has it by the record, but cannot be asked now. */
  | { kind: 'unreachable'; probe: SyncedAudioProbe }
  /** Here, but the browser's storage failed to give it, and not on Drive. */
  | { kind: 'unreadable' }
  | { kind: 'none' };

type Phase =
  | { phase: 'idle' }
  | { phase: 'fetching'; done: number; total: number }
  | { phase: 'uploading'; sent?: number; total?: number }
  | { phase: 'waiting'; position: number }
  | { phase: 'result'; key: string; secondsRemaining: number }
  | { phase: 'error'; message: string };

function sourceOf(blob: Blob | undefined, probe: SyncedAudioProbe | null): AudioSource {
  if (blob) return { kind: 'here', blob };
  if (!probe || probe.status === 'gone') return { kind: 'none' };
  if (probe.status === 'ok') return { kind: 'drive', bytes: probe.bytes };
  return { kind: 'unreachable', probe };
}

function ExportAnalysesBody({ folders, analyses, name, close }: {
  folders: PackageFolder[];
  analyses: Array<{ session: Analysis; folderId: string | null }>;
  name: string;
  /** This window, not whichever is in front by then. */
  close: () => void;
}) {
  const [sources, setSources] = useState<AudioSource[] | null>(null);
  const [probing, setProbing] = useState(false);
  const [includeAudio, setIncludeAudio] = useState(true);
  const [phase, setPhase] = useState<Phase>({ phase: 'idle' });
  // Cancelled with the window: a download from Drive, a wait in the share
  // queue, an upload — none worth going on for a window nobody sees.
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);
  // A failure goes back to the choices; nothing to go back to otherwise.
  useEffect(() => {
    updateTopModal({ title: t('sessions.exportSet.title'), onBack: phase.phase === 'error' ? () => setPhase({ phase: 'idle' }) : undefined });
  }, [phase.phase]);

  useEffect(() => {
    void (async () => {
      const found: AudioSource[] = [];
      for (const { session } of analyses) {
        let failed = false;
        const blob = await loadSessionAudio(session.id).catch(() => { failed = true; return undefined; });
        const source = sourceOf(blob, blob ? null : await probeSyncedAudio(session.id).catch(() => null));
        found.push(failed && source.kind === 'none' ? { kind: 'unreadable' } : source);
      }
      setSources(found);
    })();
    // eslint-disable-next-line
  }, []);

  /** From the button, so a token window may open (GIS allows it only from a
   *  click): the recordings Drive could not be asked about, asked again. */
  const probeAgain = () => {
    if (!sources) return;
    setProbing(true);
    void (async () => {
      const next = [...sources];
      for (const [i, s] of next.entries()) {
        if (s.kind !== 'unreachable') continue;
        next[i] = sourceOf(undefined, await probeSyncedAudio(analyses[i]!.session.id, true));
      }
      setSources(next);
    })().finally(() => setProbing(false));
  };

  if (!sources) return <p class="text-xs text-muted text-center py-2">{t('sessions.share.checking')}</p>;
  if (phase.phase === 'fetching') {
    return <p class="text-xs text-muted text-center py-2">{t('sessions.exportSet.fetching', { done: phase.done, total: phase.total })}</p>;
  }
  if (phase.phase === 'uploading') {
    const { sent, total } = phase;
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
  if (phase.phase === 'waiting') {
    return (
      <div class="space-y-3 py-2 text-center">
        <p class="text-xs text-muted">{t('sessions.share.waitingInQueue', { position: phase.position })}</p>
        <button class="btn-ghost text-xs" onClick={() => ctrl.current?.abort()}>{t('common.cancel')}</button>
      </div>
    );
  }
  if (phase.phase === 'error') return <InlineStatus tone="error" class="justify-center py-2">{phase.message}</InlineStatus>;
  if (phase.phase === 'result') return <ShareKeyResult keyValue={phase.key} secondsRemaining={phase.secondsRemaining} />;

  const bytesOf = (s: AudioSource): number | null => (s.kind === 'here' ? s.blob.size : s.kind === 'drive' ? s.bytes : null);
  const audioBytes = sources.map(bytesOf);
  const sendable = audioBytes.filter((b): b is number => b !== null);
  const fromDrive = sources.filter(s => s.kind === 'drive').length;
  const unreachable = sources.filter(s => s.kind === 'unreachable') as Array<Extract<AudioSource, { kind: 'unreachable' }>>;
  const none = sources.filter(s => s.kind === 'none').length;
  const unreadable = sources.filter(s => s.kind === 'unreadable').length;
  const withAudio = includeAudio && sendable.length > 0;
  const content = { folders, analyses };
  const needed = packageSize(content, withAudio ? audioBytes : analyses.map(() => null));
  const tooBigForFile = needed > ZIP32_MAX_BYTES;

  /** The package's content with its recordings, those only on Drive brought
   *  down one at a time. Null when one could not be (said, and nothing sent). */
  const gather = async (signal: AbortSignal): Promise<PackageContent | null> => {
    const audio: Array<Blob | null> = sources.map(s => (withAudio && s.kind === 'here' ? s.blob : null));
    if (withAudio && fromDrive > 0) {
      let done = 0;
      setPhase({ phase: 'fetching', done, total: fromDrive });
      for (const [i, s] of sources.entries()) {
        if (s.kind !== 'drive') continue;
        let blob: Blob | null = null;
        try { blob = await downloadSyncedAudioOnce(analyses[i]!.session.id, undefined, signal); } catch (e) {
          if (isAbortError(e)) return null;
        }
        // Closed as the last of them came in.
        if (signal.aborted) return null;
        if (!blob) { setPhase({ phase: 'error', message: t('sessions.share.fetchAudioFailed') }); return null; }
        audio[i] = blob;
        setPhase({ phase: 'fetching', done: ++done, total: fromDrive });
      }
    }
    return { folders, analyses: analyses.map((a, i) => ({ ...a, audio: audio[i] ?? null })) };
  };

  const toFile = async () => {
    const c = new AbortController();
    ctrl.current = c;
    const ready = await gather(c.signal);
    if (!ready) return;
    try {
      await exportAnalysesFile(ready, name);
      close();
    } catch (e) {
      setPhase({ phase: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  };

  const toKey = async () => {
    const c = new AbortController();
    ctrl.current = c;
    const ready = await gather(c.signal);
    if (!ready) return;
    setPhase({ phase: 'uploading' });
    try {
      const { key, secondsRemaining } = await shareAnalyses(ready, {
        signal: c.signal,
        onWaiting: position => setPhase({ phase: 'waiting', position }),
        onProgress: (sent, total) => setPhase({ phase: 'uploading', sent, total }),
      });
      setPhase({ phase: 'result', key, secondsRemaining });
    } catch (e) {
      if (isAbortError(e)) { setPhase({ phase: 'idle' }); return; }
      // Said after the click, in the window, as the card export says it: the
      // server is asked nothing before.
      setPhase({ phase: 'error', message: e instanceof ShareTooLargeError
        ? t('sessions.share.tooBigForServer', { max: formatBytes(e.maxBytes), needed: formatBytes(needed) })
        : shareFailure(e) });
    }
  };

  const plural = (n: number, one: string, many: string) => t(n === 1 ? one : many, { n });

  return (
    <div class="space-y-3">
      {sendable.length > 0 ? (
        <>
          <label class="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              class="card-checkbox"
              checked={includeAudio}
              onChange={(e) => setIncludeAudio((e.target as HTMLInputElement).checked)}
            />
            <span class="text-xs text-muted">{t('sessions.share.includeAudio', { size: formatBytes(sendable.reduce((a, b) => a + b, 0)) })}</span>
          </label>
          {includeAudio && fromDrive > 0 && (
            <p class="text-xs text-dim">{plural(fromDrive, 'sessions.exportSet.fromDrive', 'sessions.exportSet.fromDrivePlural')}</p>
          )}
          {includeAudio && none > 0 && (
            <p class="text-xs text-dim">{plural(none, 'sessions.exportSet.withoutAudio', 'sessions.exportSet.withoutAudioPlural')}</p>
          )}
        </>
      ) : (
        unreachable.length === 0 && unreadable === 0 && <p class="text-xs text-dim">{t('sessions.exportSet.noAudio')}</p>
      )}
      {includeAudio && unreadable > 0 && (
        <p class="text-xs text-dim">{plural(unreadable, 'sessions.exportSet.unreadable', 'sessions.exportSet.unreadablePlural')}</p>
      )}
      {/* Drive could not be asked about some: they would go without, and the
          reader is told so — with, for a token, the one way through. */}
      {includeAudio && unreachable.length > 0 && (
        <>
          <p class="text-xs text-dim">
            {plural(unreachable.length,
              unreachable.some(u => u.probe.status === 'needsAuth') ? 'sessions.exportSet.needsAuth' : 'sessions.exportSet.offline',
              unreachable.some(u => u.probe.status === 'needsAuth') ? 'sessions.exportSet.needsAuthPlural' : 'sessions.exportSet.offlinePlural')}
          </p>
          {unreachable.some(u => u.probe.status === 'needsAuth') && (
            <button class="btn-ghost text-xs" disabled={probing} onClick={probeAgain}>
              {t(probing ? 'sessions.share.checking' : 'sessions.share.checkDrive')}
            </button>
          )}
        </>
      )}

      <div class="space-y-2 mt-1">
        <ShareChoiceCard
          icon={SHARE_ICON_FILE_UP}
          label={t('library.export.file')}
          desc={t('sessions.share.fileDesc')}
          disabled={tooBigForFile}
          onClick={() => { void toFile(); }}
        />
        {tooBigForFile && <p class="text-xs text-warn">{t('sessions.exportSet.tooBigForFile', { needed: formatBytes(needed) })}</p>}
        <ShareChoiceCard
          icon={SHARE_ICON_SHARE}
          label={t('library.share.label')}
          desc={t('library.share.desc')}
          onClick={() => { void toKey(); }}
        />
      </div>
    </div>
  );
}

/** `name`: the file's, without its extension. */
export function showExportAnalysesModal(
  content: { folders: PackageFolder[]; analyses: Array<{ session: Analysis; folderId: string | null }> },
  name: string,
): void {
  const { el, cleanup } = renderModalBody(<ExportAnalysesBody folders={content.folders} analyses={content.analyses} name={name} close={() => { closeModalOf(el); cleanup(); }} />);
  showModal(t('sessions.exportSet.title'), el, [], { onDismiss: cleanup });
}
