import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { TrashIcon, NotesIcon, MoreHorizontalIcon, CloudUpIcon } from '../../components/icons';
import type { AutoUploadState } from '../companionAudio';
import { IconButton, InlineStatus } from '../../components/ui';
import { confirmModal, showModal, closeModalOf } from '../../components/modal';
import { useContextMenu, type ContextMenuEntry } from '../../components/contextMenu';
import type { IndexProgress } from '../recognition/indexStore';
import type { Detection } from '../model';
import { DateField } from '../../components/dateField';
import { fieldValueToDate } from '../../services/dateFormat';
import { PRESSABLE } from '../../components/pressable';
import { NO_AUTOFILL } from '../../components/noAutofill';

// ── A recording's Drive copy, at a glance ────────────────────────────────────
// An analysis's (SessionSummary.tsx) and, since 2026-11-28, a transcription's.

/** Where a recording's Drive copy stands. Same readings as the header's own
 *  sync indicator, because it is the same question about a smaller thing. */
export type DriveAudioState = 'off' | 'uploading' | 'on' | 'error' | 'waiting' | 'wifi';

/** That state, from what a page knows: its own transfer in flight or failed,
 *  the copy recorded, the automatic copy's (companionAudio.ts). */
export function driveAudioStateOf(o: { busy: boolean; failed: boolean; synced: boolean; auto: AutoUploadState | undefined }): DriveAudioState {
  const auto = o.synced ? undefined : o.auto;
  return o.busy || auto === 'uploading' ? 'uploading'
    : o.failed ? 'error'
    : o.synced ? 'on'
    : auto === 'waiting' ? 'waiting'
    : auto === 'wifi' ? 'wifi'
    : 'off';
}

const NOT_ON_DRIVE_TITLE: Record<Exclude<DriveAudioState, 'on'>, string> = {
  off:       'sessions.syncAudio.off',
  uploading: 'sessions.syncAudio.uploading',
  error:     'sessions.syncAudio.retry',
  // The automatic copy failed and will be tried again on its own (companionAudio.ts).
  waiting:   'sessions.syncAudio.retryPending',
  // Held until this device is on Wi-Fi, as it was told (companionAudio.ts).
  wifi:      'sessions.syncAudio.waitingWifi',
};

/** The one state of a recording's whereabouts nothing else on the screen says
 *  (2026-11-05, the user's design): here but NOT on Drive. Here and on Drive is
 *  the ordinary case and shows nothing; on Drive only shows in the player's ▶;
 *  nowhere is the line under the views. So this is a cloud struck through, or
 *  on its way up, or failing — never a green one: a copy that is there is no
 *  news, and the green cloud that REMOVED the copy when touched is what this
 *  replaces. Touched, it offers the copy, confirmed.
 *
 *  Hover never changes the HUE, only its lightness: colour is state here, as on
 *  the header's indicator, and an accent-on-hover idle icon read as an upload
 *  started and stuck (2026-09-08). */
/** What Drive said of some recordings' copies (companionAudio's verifyCopies). */
export interface DriveCopies { proven: Set<string>; gone: string[]; outdated: string[]; checked: boolean }

/** Waits for Drive's answer before a deletion is asked, in view when it is
 *  slow: a sign-in window may be up, or one the browser blocked without a word
 *  can hold it a minute (driveService's OAUTH_TIMEOUT_MS) — a click with no
 *  answer meanwhile reads as a dead button. Shown only past a short delay, so
 *  that the usual answer, a fraction of a second, does not flash a window.
 *  Cancel drops the question; a failure counts as "not checked". */
export function afterDriveCheck(check: Promise<DriveCopies>, then: (copies: DriveCopies) => void): void {
  const body = document.createElement('p');
  body.className = 'text-sm text-muted leading-relaxed';
  body.textContent = t('sessions.forgetAudio.checking');
  let cancelled = false, shown = false;
  const timer = setTimeout(() => {
    shown = true;
    showModal(t('sessions.forgetAudio.title'), body, [
      { label: t('common.cancel'), onClick: () => { cancelled = true; closeModalOf(body); } },
    ], { onDismiss: () => { cancelled = true; } });
  }, 400);
  void check
    .catch((): DriveCopies => ({ proven: new Set(), gone: [], outdated: [], checked: false }))
    .then(copies => {
      clearTimeout(timer);
      if (cancelled) return;
      if (shown) closeModalOf(body);
      then(copies);
    });
}

/** "Delete from this device", for one recording (an analysis's page, a
 *  transcription's): with a record of a copy on Drive, Drive is asked first
 *  whether it is really there (2026-12-18, the user — companionAudio's
 *  verifyCopies), and the question says what is known: freed and
 *  downloadable again; else why there is no copy to count on — gone, older
 *  than this one (a repair not sent yet), or not checkable — followed by
 *  `noCopy`, the module's own words for a recording with no copy anywhere
 *  else (an analysis's detections, a transcription's score). */
export function confirmForgetHere({ synced, verify, noCopy, onConfirm }: {
  synced: boolean;
  verify: () => Promise<DriveCopies>;
  noCopy: string;
  onConfirm: () => void;
}): void {
  const ask = (message: string) => confirmModal(t('sessions.forgetAudio.title'), message, t('sessions.forgetAudio'), onConfirm);
  if (!synced) { ask(noCopy); return; }
  afterDriveCheck(verify(), ({ proven, outdated, checked }) => ask(
    proven.size > 0 ? t('sessions.forgetAudio.messageSynced')
      : `${t(!checked ? 'sessions.forgetAudio.unverifiedNote' : outdated.length ? 'sessions.forgetAudio.outdatedNote' : 'sessions.forgetAudio.goneNote')} ${noCopy}`,
  ));
}

export function NotOnDriveBtn({ state, onClick }: { state: Exclude<DriveAudioState, 'on'>; onClick: () => void }) {
  const uploading = state === 'uploading';
  const tone =
    uploading ? 'text-accent animate-pulse cursor-default' :
    state === 'error' || state === 'waiting' ? 'text-danger cursor-pointer' :
    // Not a failure: nothing went wrong, it is waiting as asked.
    state === 'wifi' ? 'text-warn cursor-pointer' :
    'text-dim hover:text-muted cursor-pointer';
  const title = t(NOT_ON_DRIVE_TITLE[state] as Parameters<typeof t>[0]);
  return (
    <button
      class={`relative icon-btn ${tone}`}
      title={title}
      aria-label={title}
      disabled={uploading}
      onClick={uploading ? undefined : onClick}
    >
      {uploading ? <CloudUpIcon size={16} /> : (
        <>
          {/* CloudIcon's outline, unfilled: icons.tsx has only the filled one. */}
          <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z" />
          </svg>
          <span aria-hidden="true" class="absolute left-1/2 top-1/2 w-[19px] h-[1.5px] rounded bg-current -translate-x-1/2 -translate-y-1/2 -rotate-45" />
        </>
      )}
    </button>
  );
}

// ── Shared UI helpers ────────────────────────────────────────────────────────
// Small pieces used by more than one of the session containers
// (LiveSession/ImportAnalysis/SessionSummary). Living here — a plain leaf
// module with no dependency on any of them — is what lets them all import
// from it without a circular dependency between containers. What grew here
// beyond the small pieces has a file of its own since 2026-11-26: a tune's
// name (tuneNames.ts), clips (clips.tsx), ratings following their detection
// (reviewRetarget.ts), the card button (TuneDeckButton.tsx).
//
// TitleRow/DateRow/BoundControls/ClipControls (2026-08-26) replace what used
// to be imperative "install into this container" DOM-builders
// (titleAndDeleteRow/editableDateRow/appendBoundControls/appendClipControls)
// — real JSX now. They deliberately carry NO imperative refresh handle: the
// old versions returned `{ refreshTitle, refreshDeckBtn }` for a caller to
// invoke after some other part of the screen changed something these show.
// As real JSX children of each container, they already re-render for free
// whenever the container itself re-renders (every caller already bumps a
// tick/state counter after exactly the mutations that used to trigger an
// explicit refreshTitle()/refreshDeckBtn() call) — so that whole mechanism
// was dead weight once these became genuine components, not a port to redo.

export function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
}

export function fmtLongTime(s: number): string {
  const h = Math.floor(s / 3600);
  if (h > 0) return `${h}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  return fmtTime(s);
}

/** What a silence row says: how long nothing was detected, and how long the
 *  recording was paused there (timelineModel.ts's withGaps). */
export function gapText(gap: { len: number; pausedS?: number }): string {
  const paused = gap.pausedS && t('sessions.gapPaused', { d: fmtLongTime(gap.pausedS) });
  if (paused && gap.len < 1) return paused;
  const silent = t('sessions.gap', { d: fmtLongTime(gap.len) });
  return paused ? `${silent} · ${paused}` : silent;
}

/** ISO timestamp → 'YYYY-MM-DDTHH:mm' local time, what a datetime-local input shows/expects. */
export function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Colors for Detection['bucket'] — shared by DetectionCard.tsx's
 *  confidence badge and AlternatesPopover.tsx's per-option score (living here
 *  rather than in either of those, since DetectionCard.tsx imports
 *  AlternatesPopover.tsx — a shared leaf avoids the circular import). */
export const BUCKET_BADGE: Record<Detection['bucket'], string> = {
  high: 'bg-success/10 text-success',
  medium: 'bg-warn/10 text-warn',
  low: 'bg-elevated text-dim border border-border',
};

/** Same color code as BUCKET_BADGE, text-only (no pill background/border) —
 *  for coloring a plain score readout, e.g. AlternatesPopover.tsx's per-option
 *  percentage, without stacking a second badge-looking element next to it. */
export const BUCKET_TEXT: Record<Detection['bucket'], string> = {
  high: 'text-success',
  medium: 'text-warn',
  low: 'text-dim',
};

/** The cards a recognition went without, their ABC on Drive out of reach
 *  (cardIndexSource.ts) — a background step, so a line that stays, never a
 *  dialog (2026-12-06). Nothing when none. */
export function CardsUnreachableLine({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <InlineStatus tone="warn" class="mt-2 justify-center">
      {count === 1 ? t('sessions.recognition.cardsUnreachable') : t('sessions.recognition.cardsUnreachablePlural', { count })}
    </InlineStatus>
  );
}

/** One line per step under way (recognitionClient.ts), for a
 *  `whitespace-pre-line` status. */
export function indexProgressText(steps: IndexProgress[]): string {
  return steps.map(indexStepText).join('\n');
}

/** A step of one index, "Index <name> : <step>" (the user, 2026-11-16), by
 *  its short name — the long one is the setting's (sessionModule.tsx). */
function indexStepText(p: IndexProgress): string {
  if (p.phase === 'engine') return t('sessions.initializing');
  if (p.phase === 'merging') return t('sessions.indexesIntoEngine');
  const of = (name: string, step: string) => t('sessions.indexStep', { name, step });
  const cards = t('sessions.indexes.cardsShort');
  if (p.phase === 'cards') return of(cards, t('sessions.indexStep.reading', { done: p.done, total: p.total }));
  if (p.phase === 'contours') return of(p.index ?? cards, t('sessions.indexStep.indexing', { done: p.done, total: p.total }));
  // A downloaded index, by the name its descriptor gives (externalIndex.ts).
  if (p.phase === 'downloading') {
    // No "/ N MB" total — see fetchIndex's doc in indexStore.ts for why the
    // download's Content-Length header can't be trusted as a decompressed
    // total (it isn't one).
    const mb = (p.loadedBytes / 1048576).toFixed(1);
    return of(p.index, t('sessions.indexStep.downloading', { mb }));
  }
  if (p.phase === 'loading') return of(p.index, t('sessions.indexStep.loading'));
  return of(p.index, t('sessions.indexStep.processing'));
}

export function fmtEta(etaS: number): string {
  if (etaS >= 90) return `${Math.round(etaS / 60)} min`;
  return `${Math.round(etaS)} s`;
}

/** card.tsx-style header shared by the three "one particular session/recording"
 *  screens (a finished session, a live recording, an import in progress): plain
 *  heading that turns into an input on click, plus a delete button — no back
 *  arrow. `getName`/`getDefaultName` abstract over Analysis/LiveSession/
 *  ImportSession, which don't share a base type. */
export function TitleRow({ getName, getDefaultName, onRename, onDelete, menu, onNotes, hasNotes, deleteTexts }: {
  getName: () => string;
  getDefaultName: () => string;
  onRename: (name: string) => void;
  onDelete: () => void;
  /** Only the finished-session summary has one — its export and what can be
   *  done with its recording (2026-11-05), behind a ⋯ left of delete. */
  menu?: ContextMenuEntry[];
  /** The analysis's notes — a button left of share, same reason: only a saved
   *  analysis has somewhere to keep them. */
  onNotes?: () => void;
  /** Lights the notes button, so a note is known to be there without opening it. */
  hasNotes?: boolean;
  /** The bin's tooltip and its question, when what it deletes is not an
   *  analysis: a transcription (transcription/ui/screen.tsx, 2026-11-28). */
  deleteTexts?: { label: string; title: string; message: string; confirm?: string };
}) {
  // The deck-target button that used to sit here is gone (2026-09-06). It set a
  // destination once for the whole page, which every later add then applied in
  // silence; the deck choice now happens at each add, in its own modal, where
  // the user is actually looking. See components/deckSelector.tsx.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // The library's ⋯ is this same hook on a left click: same anchoring,
  // dismissal and zoom handling.
  const openMenu = useContextMenu(menu ?? []);

  useEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);
  // Escape ends the edit by removing the field, and Chrome blurs a field as it
  // is removed: the blur, which saves, then saved what Escape was cancelling
  // (measured 2026-12-18, Chrome 159, on the card, deck and folder names, which
  // work as this one does). Set by Escape, read once by that blur; cleared
  // when an edit starts, for a browser that does not blur it.
  const escaped = useRef(false);

  const startEdit = () => { escaped.current = false; setDraft(getName() || getDefaultName()); setEditing(true); };
  const commit = () => {
    if (escaped.current) { escaped.current = false; return; }
    const val = draft.trim();
    if (val) onRename(val);
    setEditing(false);
  };

  return (
    // The buttons top right, always, the name whole beside them on as many
    // lines as it needs (N3e, 2026-11-23) — the deck's header rule
    // (2026-11-11, the user). It used to be cut short.
    <div class="flex items-start gap-2">
      {editing ? (
        <input
          autocomplete={NO_AUTOFILL}
          ref={inputRef}
          type="text"
          aria-label={t('fileViewer.rename')}
          class="text-xl font-semibold bg-transparent border-b border-accent outline-none text-primary flex-1 min-w-0"
          value={draft}
          onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { escaped.current = true; setEditing(false); } }}
        />
      ) : (
        <h1
          class="text-xl font-semibold text-primary cursor-text hover:text-accent transition-colors flex-1 name-wrap"
          title={t('common.clickToRename')}
          onClick={startEdit}
        >
          <span {...PRESSABLE}>{getName() || getDefaultName()}</span>
        </h1>
      )}

      <div class="flex items-center gap-2 ml-auto shrink-0">
      {onNotes && (
        <IconButton
          label={t(hasNotes ? 'sessions.notes.open' : 'sessions.notes.add')}
          on={hasNotes}
          onClick={onNotes}
        >
          <NotesIcon size={14} />
        </IconButton>
      )}

      {menu && (
        <IconButton
          label={t('sessions.menu.title')}
          // Only the summary has this menu; the tour's step on what can be
          // done with the recording points here.
          data-tour="summary-audio"
          onClick={openMenu.openFrom}
        >
          {/* The library's own ⋯: an object's menu. */}
          <MoreHorizontalIcon size={14} />
        </IconButton>
      )}
      {openMenu.menu}

      {/* The one delete of an analysis — costly to redo, so red and confirmed.
         The ⋯ beside it only offers what can be done with its recording. */}
      <IconButton
        label={deleteTexts?.label ?? t('sessions.deleteTitle')}
        variant="danger"
        onClick={() => confirmModal(
          deleteTexts?.title ?? t('sessions.delete.title'),
          deleteTexts?.message ?? t('sessions.delete.message', { name: getName() || getDefaultName() }),
          deleteTexts?.confirm ?? t('common.delete'),
          onDelete,
        )}
      >
        <TrashIcon size={14} />
      </IconButton>
      </div>
    </div>
  );
}

/** Editable + erasable session-start date row — shared by a finished session
 *  and an import in progress (both can be genuinely dateless, and an import's
 *  date is only ever a guess from its file: no trustworthy t=0 for a file —
 *  which is what this row is for). A live recording always has one and shows it read-only
 *  instead — editing it mid-recording isn't offered here.
 *
 *  The field alone since 2026-11-05 (the user's call): the "clear" / "now"
 *  link beside it repeated the calendar's own buttons. Emptied — typed away,
 *  or the calendar's Clear — the date is removed. */
export function DateRow({ getDate, setDate, onChange }: {
  getDate: () => string | null;
  setDate: (date: string | null) => void;
  onChange?: () => void;
}) {
  const date = getDate();
  const apply = (next: string | null) => { setDate(next); onChange?.(); };

  return (
    <div class="flex items-center gap-2 mt-2">
      <DateField
        withTime
        class="input text-sm"
        value={date ? toLocalInput(date) : ''}
        max={toLocalInput(new Date().toISOString())}
        onChange={(v) => {
          if (!v) { apply(null); return true; }
          // A local time, read as such — never Date.parse on the bare string.
          const at = fieldValueToDate(v);
          if (!at || at.getTime() > Date.now()) return false;
          apply(at.toISOString());
          return true;
        }}
      />
    </div>
  );
}
