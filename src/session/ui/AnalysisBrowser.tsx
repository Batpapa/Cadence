import type { ComponentChildren, JSX } from 'preact';
import { t } from '../../services/i18nService';
import { hasLibrary } from '../../services/pageMode';
import type { AppContext } from '../../types';
import { MicIcon, FileAudioIcon, DeviceAudioIcon, HeartIcon, UploadIcon, MoreHorizontalIcon, LibraryIcon, LinkIcon, ResetIcon } from '../../components/icons';
import { useContextMenu, type ContextMenuEntry } from '../../components/contextMenu';
import { isDriveConnected } from '../../services/driveService';
import { selectionAudioEntries, useSelectionAudio, type SelectedAnalysis } from './bulkAudio';
import { folderChipKey } from '../../components/filterChips';
import { replaceRouteNow, routeSignal } from '../../store';
import { showBulkReanalyze } from './bulkReanalyze';
import { showMergeAnalyses } from './MergeAnalysesModal';
import { IconButton } from '../../components/ui';
import { toDateStr } from '../../utils';
import { FolderBrowser, type FolderSource } from '../../components/folderBrowser';
import { fmtLongTime } from './sessionUiShared';
import { fmtSessionDateTime } from '../sessionNaming';
import type { Analysis } from '../model';
import { deleteSessions } from '../db';
import { showBlockingProgress } from './batchRunner';
import { collectFolderSessionIds, editSessionTree, selectionContent, sessionTreeOf, type TreeItem } from '../sessionTree';
import { showExportAnalysesModal } from './ExportAnalysesModal';
import { setDetectionOn } from '../detections';
import { recordOf } from '../tunesets';
import { knownPauses } from '../pauses';
import { chainsOf } from '../timelineModel';

// ── Browsing the analyses, one folder at a time ──────────────────────────────
// The folder browser (components/folderBrowser.tsx — this file's own code
// until 2026-11-28, when the Transcription module got folders too) on the
// analyser's tree, with its rows and its way of deleting a folder's analyses.

/** The selection bar's ⋯ (2026-12-18), as the card library has one: what a
 *  selection can be put through beyond exporting and deleting. Its entries
 *  are the analysis's own ⋯'s, same words and same icons, its "Audio" block
 *  included (bulkAudio.tsx) — and, as there, only those that would do
 *  something; nothing at all, no ⋯ (the user). A component of its own, at
 *  module level, for its hooks. */
function SelectionMore({ analyses, onReanalyze, onMerge }: { analyses: SelectedAnalysis[]; onReanalyze: () => void; onMerge: () => void }) {
  const [audio, refreshAudio] = useSelectionAudio(analyses.map(a => a.id));
  const driveOn = isDriveConnected();
  // A recording to read, here or on a Drive this device reaches — the
  // analysis's page's own condition.
  const canReanalyze = !!audio && analyses.some(a => audio.here.has(a.id) || (driveOn && !!audio.synced[a.id]));
  const entries: ContextMenuEntry[] = [
    // One after the other, in a window of its own (bulkReanalyze.tsx).
    ...(canReanalyze ? [{ label: t('sessions.menu.reanalyze'), icon: <ResetIcon size={14} />, onClick: onReanalyze }] : []),
    // With their recordings or without: the window sees to it.
    ...(analyses.length > 1 ? [{ label: t('sessions.menu.mergeAnalyses'), icon: <LinkIcon size={14} />, onClick: onMerge }] : []),
    ...selectionAudioEntries(analyses, audio, refreshAudio),
  ];
  const menu = useContextMenu(entries);
  if (entries.length === 0) return null;
  return (
    <>
      <IconButton label={t('sessions.folder.selectionMore')} onClick={menu.openFrom}>
        <MoreHorizontalIcon size={14} />
      </IconButton>
      {menu.menu}
    </>
  );
}

/** What each kind of analysis is marked with. Same glyphs as the source
 *  selector on the start button, so the icon that chose a recording is the icon
 *  that later identifies it. */
const SOURCE_BADGE: Record<Analysis['source'], { icon: JSX.Element; title: string }> = {
  live:   { icon: <MicIcon size={12} />,         title: 'sessions.source.mic' },
  device: { icon: <DeviceAudioIcon size={12} />, title: 'sessions.source.device' },
  import: { icon: <FileAudioIcon size={12} />,   title: 'sessions.importBadge' },
};

/** How many of an analysis's detections are liked: its tunes', and its sets'
 *  as they show (a set's heart is on its record, read through its chain), the
 *  sets only while set detection is on. */
function likedIn(session: Analysis, sets: boolean): number {
  const tunes = session.annotations.filter(a => a.liked).length;
  if (!sets || !session.tunesets?.length) return tunes;
  return tunes + chainsOf(session.annotations, session.duration, knownPauses(session))
    .filter(chain => recordOf(session.tunesets, chain)?.liked).length;
}

/** A row's heart and count of liked detections (2026-11-28, the user) — an
 *  analysis's, or everything under a folder, its sub-folders included.
 *  Nothing where there are none: an empty heart on every row is noise. */
function LikedCount({ n }: { n: number }) {
  if (n === 0) return null;
  return (
    <span class="shrink-0 inline-flex items-center gap-1 text-xs text-muted tabular-nums" title={t(n === 1 ? 'sessions.likedCount' : 'sessions.likedCountPlural', { n })}>
      <span class="text-danger flex items-center"><HeartIcon size={12} filled /></span>
      {n}
    </span>
  );
}

function analysisDetail(session: Analysis): string {
  // The date always, in today's format, even when the name says it too — no
  // reading dates out of names (the user's call, 2026-10-16; see
  // sessionNaming.ts's header).
  const when = session.date ? fmtSessionDateTime(session.date) : '';
  return `${when ? `${when} · ` : ''}${fmtLongTime(session.duration)} · ${t(session.annotations.length === 1 ? 'sessions.tunesCount' : 'sessions.tunesCountPlural', { n: session.annotations.length })}`;
}

export function AnalysisBrowser({ ctx, sessions, query, folderId, onOpenFolder, onOpenSession, onSessionsChanged, toolbar }: {
  ctx: AppContext;
  /** Every analysis, in library order — NOT filtered: the tree needs the whole
   *  list to know which ones it has no opinion about (see rootOrder). */
  sessions: Analysis[];
  /** The search box, already trimmed and lowercased. */
  query: string;
  /** Which folder is open; null is the root, shown as "Home". */
  folderId: string | null;
  /** `keepSearch` false: the search is left behind (a folder found by it). */
  /** `from`: the key of the card opened from (navOrigin.ts). */
  onOpenFolder: (folderId: string | null, keepSearch?: boolean, from?: string) => void;
  onOpenSession: (id: string, from?: string) => void;
  /** Deleting a folder deletes the recordings in it — the one action here that
   *  changes what EXISTS rather than how it is arranged, so the library has to
   *  re-read its list rather than re-derive it. */
  onSessionsChanged: () => void;
  /** The search box, owned by the screen, shown just under the breadcrumb,
   *  browsing or searching: the search runs in the folder the breadcrumb
   *  names. */
  toolbar: ComponentChildren;
}) {
  const byId = new Map(sessions.map(s => [s.id, s]));
  const tree = sessionTreeOf(ctx.user);
  const sets = setDetectionOn(ctx.user);
  const liked = (id: string) => { const s = byId.get(id); return s ? likedIn(s, sets) : 0; };
  /** The selection, as one package (sessionShareService.ts's unified format):
   *  named after what was picked when that is one analysis or one folder,
   *  else "cadence-analysis-" and the day, as the card export names its files
   *  (2026-12-17, the user). */
  const exportSelection = (picked: TreeItem[]) => {
    const { folders, sessions: chosen } = selectionContent(tree, picked, id => byId.has(id));
    const only = picked.length === 1 ? picked[0]! : null;
    const own = only?.type === 'folder' ? tree.folders[only.id]?.name : only ? byId.get(only.id)?.name : undefined;
    const name = own?.trim() || `cadence-analysis-${toDateStr(new Date())}`;
    showExportAnalysesModal({ folders, analyses: chosen.map(c => ({ session: byId.get(c.id)!, folderId: c.folderId })) }, name);
  };
  const source: FolderSource = {
    tree,
    edit: (fn) => { void ctx.mutate(s => editSessionTree(s, fn)); },
    // All of them in one write, at once (deleteSessions), which also drops
    // their audio; then — once the screen has turned round — the list read
    // again, and their recordings cleared here and on Drive, in view, behind a
    // dialog that stays until it is done: a folder of thirty evenings is thirty
    // Drive round trips, and the tab is not safe to close before.
    deleteItems: async (ids) => {
      const names = new Map(ids.map(id => [id, byId.get(id)?.name ?? id]));
      const leftovers = await deleteSessions(ids);
      return async () => {
        onSessionsChanged();
        if (leftovers.length > 0) {
          await showBlockingProgress(t('sessions.folder.delete.title'), leftovers.map(l => ({
            label: names.get(l.sessionId) ?? l.sessionId,
            run: async () => { await l.clear(); return { status: 'done' as const }; },
          })));
        }
      };
    },
    icon: (id) => SOURCE_BADGE[byId.get(id)!.source].icon,
    iconTitle: (id) => t(SOURCE_BADGE[byId.get(id)!.source].title),
    detail: (id) => analysisDetail(byId.get(id)!),
    key: 'analysis',
    count: (n) => t(n === 1 ? 'sessions.folder.countAnalyses' : 'sessions.folder.countAnalysesPlural', { n }),
    empty: t('sessions.empty'),
    noResults: t(hasLibrary() ? 'sessions.noSearchResultsWithFolders' : 'sessions.noSearchResults'),
    tour: 'analysis-row',
    selectable: true,
    selectionActions: (picked) => {
      const analyses: SelectedAnalysis[] = selectionContent(tree, picked, id => byId.has(id)).sessions
        .map(c => ({ id: c.id, name: byId.get(c.id)!.name }));
      const anyDetection = analyses.some(a => byId.get(a.id)!.annotations.length > 0);
      return (
      <>
        <IconButton label={t('sessions.folder.exportSelection')} onClick={() => exportSelection(picked)}>
          <UploadIcon size={14} />
        </IconButton>
        {/* The detections library's own "view in library" button, the
            other way round (2026-12-18, the user): the detections page,
            limited to these analyses and folders — a filter of its own, which
            the user can widen there. A new history entry, as the page's own
            button makes one; the list being left keeps its last keystroke
            (replaceRouteNow). Not there when the selection has none: it
            would open an empty page. */}
        {anyDetection && <IconButton
          label={t('sessions.folder.selectionDetections')}
          variant="outline"
          class="hover:text-accent"
          onClick={() => {
            const here = routeSignal.peek();
            if (here.view === 'sessions') replaceRouteNow(here);
            ctx.navigate({
              view: 'sessions',
              tab: 'tunes',
              analyses: picked.map(i => [i.type === 'folder' ? folderChipKey(i.id) : i.id, 'include']),
            });
          }}
        >
          <LibraryIcon size={14} />
        </IconButton>}
        <SelectionMore
          analyses={analyses}
          onReanalyze={() => { if (analyses.length > 0) showBulkReanalyze(analyses, onSessionsChanged); }}
          onMerge={() => showMergeAnalyses(ctx, analyses.map(a => byId.get(a.id)!), onSessionsChanged)}
        />
      </>
      );
    },
    aside: (item) => <LikedCount n={item.type === 'folder'
      ? collectFolderSessionIds(tree, item.id).reduce((sum, id) => sum + liked(id), 0)
      : liked(item.id)} />,
  };
  return (
    <FolderBrowser
      source={source}
      items={sessions}
      query={query}
      folderId={folderId}
      onOpenFolder={onOpenFolder}
      onOpenItem={onOpenSession}
      toolbar={toolbar}
    />
  );
}
