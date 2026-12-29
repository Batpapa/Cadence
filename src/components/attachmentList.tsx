import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RefObject, ComponentChild } from 'preact';
import type { Attachment, AudioPreset, FileAttachment, FileEntry, EmbedEntry, Card, CardRef, ResolvableFile } from '../types';
import { identityOf, type AttachmentIdentity, type AudioPresetsBinding } from '../services/audioPresets';
import { generateId, formatBytes } from '../utils';
import { addTouchDragSupport } from './touchDrag';
import { downloadBlob, base64ToBlob, fileToEntry } from '../services/fileTransfer';
import { hydratedEntry } from '../services/attachmentStore';
import { showResolveFailure } from './resolveFailure';
import {
  TrashIcon, PlusIcon, GearIcon, WrenchIcon, PencilIcon, ExternalLinkIcon, LinkIcon, PlayIcon,
  MusicNoteIcon, FileAudioIcon, VideoIcon, ImageIcon, NotesIcon, FileIcon, PinIcon,
} from './icons';
import { IconButton } from './ui';
import { fromAttrs, originOf, flashOrigin } from './navOrigin';
import { useContextMenu } from './contextMenu';
import { showPreviewModal } from './fileViewer';
import type { PreviewSaveResult, AudioSyncBinding, AudioSyncCarry, PreviewModalOpts } from './viewerShared';
import { cardAudioSync } from './cardAudioSync';
import { theSessionEditGate } from './theSessionCopy';
import { showRemoteFailure } from './remoteFailure';
import { splitFileName, renamedFileName } from '../services/attachmentNames';
import { showEmbedModal } from './embedViewer';
import { showAddFileModal } from './addFileModal';
import { showAddLinkModal, showEditLinkModal } from './addLinkModal';
import { detectPlatform, linkMode, safeExternalUrl, isFileEmbed, linkFileType } from '../services/embedService';
import { fetchRemoteFile, remoteDisplayName, refusalMessage, RemoteFileError } from '../services/remoteFile';
import { resolveCardRef } from '../services/cardRefService';
import { tunesetAbcEntry, tunesetAbcFileName, clampRepeat, MAX_REPEAT, tunesetAbcPlaceholder, isAbcFile, isAbcLink, cardScoreIndex } from '../services/abcService';
import { fetchAbcLink } from '../services/abcLink';
import { isTuneset, hasTunesetScore, CARD_TYPE_TUNE } from '../services/cardTypeService';
import { appState, navigate, getContext, mutate } from '../store';
import { showModal, closeModal, closeModalOf, confirmModal, renderModalBody } from './modal';
import { CardSearchField } from './cardSearchField';
import { showNewCardModal, type NewCardPreset } from './theSessionImport';
import { t } from '../services/i18nService';
import { theSessionOffered, irishTuneInfoOffered, transcribeFromOffered } from '../services/extensions';
import { downloadIcon } from './playbackIcons';
import { transcriptionOfVersion } from '../transcription/cardLinks';
import { viewMimeType } from '../services/heic';
import { NEW_NOTE_NAME, isNote, isCollapsed, isMarkdownNote, noteFile, noteText } from '../services/notes';
import { newItemId, placeOf } from '../services/attachmentIds';
import { attachmentListOf, type AttachmentOwner } from '../services/attachmentOwners';
import { renderNotes } from './markdown';
import { PRESSABLE } from './pressable';
import { scrollMotion } from './motion';
import { NO_AUTOFILL } from './noAutofill';

// ── MIME helpers ──────────────────────────────────────────────────────────────

function isPreviewable(entry: FileEntry): boolean {
  const m = viewMimeType(entry.mimeType, entry.name);
  return m.startsWith('audio/') || m.startsWith('image/') || m.startsWith('video/') ||
    m === 'application/pdf' || m.startsWith('text/') ||
    entry.name.endsWith('.md') || entry.name.endsWith('.txt') ||
    entry.name.endsWith('.abc') || m === 'text/vnd.abc';
}

/** Runs `use` with an entry whose bytes are actually in hand.
 *
 *  For everything carried in the blob this resolves immediately and nothing
 *  changes. For a file kept outside it (see attachmentStore), the bytes come
 *  from this device — and, once phase 2 lands, from Drive when this device does
 *  not have them, which is why every opening goes through here rather than
 *  reading `entry.data`.
 *
 *  The single place attachments are opened from, so the waiting and the
 *  "needs the network" explanation have one home rather than five.
 *
 *  The wait dismissed, nothing opens any more — neither the file nor a
 *  failure: whoever walked away is doing something else by then, a note being
 *  typed say. The bytes still land on the device, for the next opening. */
export function withResolvedEntry(entry: ResolvableFile, use: (e: FileEntry) => void): Promise<void> {
  // A file already on this device resolves in a few milliseconds, and a dialog
  // that flashes for those is worse than none. One that has to come down from
  // Drive can take seconds, and silence there reads as a dead click — so the
  // wait appears only once it is real. Opening is a gesture, hence interactive.
  const work = hydratedEntry(entry, true);
  let waiting: HTMLElement | null = null;
  let walkedAway = false;
  const patience = setTimeout(() => {
    waiting = showFetchingModal(entry.name, () => { walkedAway = true; });
  }, PATIENCE_MS);
  // THIS window, not the top one: until 2026-12-29 a late answer closed
  // whatever was open by then, past its guard — a note half written included.
  const stop = () => {
    clearTimeout(patience);
    if (waiting) closeModalOf(waiting);
  };

  return work.then(e => { stop(); if (!walkedAway) use(e); }).catch((e: unknown) => {
    stop();
    if (!walkedAway) showResolveFailure(e, entry.name);
  });
}

/** How long a fetch may take before it is worth saying something. */
const PATIENCE_MS = 1000;

/** Returns the body it shows, to close it by. */
function showFetchingModal(name: string, onDismiss: () => void): HTMLElement {
  const body = document.createElement('p');
  body.className = 'text-sm text-muted leading-relaxed';
  body.textContent = t('attachment.fetching.message', { name });
  // No button: nothing to decide, and it closes itself. Dismissable all the
  // same — the download carries on, and trapping someone behind a progress
  // message they cannot cancel is worse than letting them walk away.
  showModal(t('attachment.fetching.title'), body, [], { onDismiss });
  return body;
}

/** Opens an in-app link that is a plain file (remoteFile.ts) in the viewer an
 *  attached one would get — read-only, since none of it is stored here: no
 *  save, no rename, no favourite version. Presets are the exception: they are
 *  how the file is listened to, and they are kept on the link itself. So is
 *  what a score is followed with (`score`): the card's recordings, and the
 *  way a take reaches the card — neither writes to the link.
 *
 *  Waits like withResolvedEntry, with two differences. The waiting dialog
 *  shows how much has come down, a file on someone's server being anything
 *  from a page of ABC to an hour of audio. And dismissing it CANCELS: an
 *  attachment coming down from Drive is worth finishing, since it lands on the
 *  device, whereas this one would only open a viewer nobody is waiting for. */
function openRemoteFile(
  entry: EmbedEntry, audioPresets?: AudioPresetsBinding,
  score?: Pick<PreviewModalOpts, 'audioSync' | 'onKeepRecording'>,
): void {
  const ctrl = new AbortController();
  let walkedAway = false;

  const body = document.createElement('div');
  body.className = 'space-y-2';
  const said = document.createElement('p');
  said.className = 'text-sm text-muted leading-relaxed';
  const name = remoteDisplayName(entry.title, entry.url);
  let host = entry.url;
  try { host = new URL(entry.url).host; } catch { /* the URL is what there is */ }
  said.textContent = t('embed.file.fetching', { name, host });
  const progress = document.createElement('p');
  progress.className = 'text-xs text-dim font-mono';
  body.append(said, progress);

  const patience = setTimeout(() => {
    showModal(t('embed.file.fetchingTitle'), body, [], {
      onDismiss: () => { walkedAway = true; ctrl.abort(); },
    });
  }, PATIENCE_MS);
  // closeModalOf only pops, it does not run onDismiss — so closing it here on
  // success is not mistaken for the user walking away.
  const stop = () => { clearTimeout(patience); closeModalOf(body); };

  fetchRemoteFile(entry.url, {
    signal: ctrl.signal,
    onProgress: (received, total) => {
      progress.textContent = total ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received);
    },
  // The viewers take base64; `name` is what their title shows.
  }).then((remote) => fileToEntry(new File([remote.blob], name, { type: remote.blob.type }))).then((file) => {
    stop();
    // Its type is only known now, sniffed from the bytes if need be.
    if (!walkedAway) {
      showPreviewModal(file, undefined, file.mimeType.startsWith('audio/') ? { audioPresets } : isAbcFile(file) ? score : undefined);
    }
  }).catch((e: unknown) => {
    stop();
    if (walkedAway) return;
    if (!(e instanceof RemoteFileError)) console.warn('[links] could not open ' + entry.url, e);
    showRemoteFailure(entry, e instanceof RemoteFileError ? refusalMessage(e.refusal) : t('embed.error'));
  });
}

/** The row's type mark. Drawn, never a character: 𝄞 ♫ ▶ ▣ ≣ ¶ ◈ were left
 *  to the phone's font, which may draw any of them as an emoji — the reason
 *  ← → went too. A PDF and a text file are both a written page here. */
function mimeIcon(entry: FileEntry): ComponentChild {
  const m = viewMimeType(entry.mimeType, entry.name);
  if (entry.name.endsWith('.abc') || m === 'text/vnd.abc') return <MusicNoteIcon size={12} />;
  if (m.startsWith('audio/'))  return <FileAudioIcon size={12} />;
  if (m.startsWith('video/'))  return <VideoIcon size={12} />;
  if (m.startsWith('image/'))  return <ImageIcon size={12} />;
  if (m === 'application/pdf') return <NotesIcon size={12} />;
  if (m.startsWith('text/') || entry.name.endsWith('.md') || entry.name.endsWith('.txt')) return <NotesIcon size={12} />;
  return <FileIcon size={12} />;
}

/** A platform's embed, by what it plays: a video for YouTube, a sound for the
 *  three audio services. */
function platformIcon(platform: NonNullable<ReturnType<typeof detectPlatform>>): ComponentChild {
  return platform === 'youtube' ? <VideoIcon size={12} /> : <FileAudioIcon size={12} />;
}

// ── Drag-to-reorder ────────────────────────────────────────────────────────────
// Same rationale as sidebar.tsx's identical pattern: dragover can fire many
// times a second, so the drop indicator is toggled via direct DOM
// manipulation on the row's own ref instead of Preact state, to avoid a
// re-render storm during every drag gesture. Scoped per <AttachmentList>
// instance (a ref, not module-level like sidebar's) since more than one list
// could in principle be on screen at once.
interface DragScratch { draggedIdx: number | null; indicatorEl: HTMLElement | null }

function clearIndicator(scratch: DragScratch): void {
  scratch.indicatorEl?.classList.remove('drop-before', 'drop-after');
  scratch.indicatorEl = null;
}

function useReorderDrag(
  ref: RefObject<HTMLDivElement>, index: number, editable: boolean,
  scratch: DragScratch, onReorder: (from: number, insertBefore: number) => void,
): void {
  useEffect(() => {
    if (!editable) return;
    const el = ref.current;
    if (!el) return;
    el.draggable = true;

    const onDragStart = (e: DragEvent) => {
      scratch.draggedIdx = index;
      e.dataTransfer?.setData('text/plain', String(index));
      setTimeout(() => el.classList.add('opacity-40'), 0);
    };
    const onDragEnd = () => { el.classList.remove('opacity-40'); clearIndicator(scratch); scratch.draggedIdx = null; };
    const onDragOver = (e: DragEvent) => {
      if (scratch.draggedIdx === null || scratch.draggedIdx === index) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const zone = (e.clientY - rect.top) / rect.height < 0.5 ? 'drop-before' : 'drop-after';
      if (scratch.indicatorEl !== el || !el.classList.contains(zone)) {
        clearIndicator(scratch);
        el.classList.add(zone);
        scratch.indicatorEl = el;
      }
    };
    const onDragLeave = (e: DragEvent) => { if (!el.contains(e.relatedTarget as Node)) clearIndicator(scratch); };
    const onDrop = (e: DragEvent) => {
      if (scratch.draggedIdx === null || scratch.draggedIdx === index) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const before = (e.clientY - rect.top) / rect.height < 0.5;
      clearIndicator(scratch);
      const from = scratch.draggedIdx;
      scratch.draggedIdx = null;
      onReorder(from, before ? index : index + 1);
    };

    el.addEventListener('dragstart', onDragStart);
    el.addEventListener('dragend', onDragEnd);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('dragleave', onDragLeave);
    el.addEventListener('drop', onDrop);
    addTouchDragSupport(el);
    // eslint-disable-next-line
  }, [index, editable]);
}

function AttachmentRow({ index, editable, onReorder, scratch, fromKey, below, plain, leadsTo, children }: {
  index: number;
  editable: boolean;
  onReorder: (from: number, insertBefore: number) => void;
  scratch: DragScratch;
  /** The row's key, for a card reference (navOrigin.ts): the row lights up
   *  when the card it opens is gone back from. By position: a set can hold
   *  one tune twice. */
  fromKey?: string;
  /** No frame, the row a discreet heading over `below`: a pinned note's
   *  text at the top reads as the card's text, not as a file (2026-12-15, the
   *  user — on a question card, the note IS the card). */
  plain?: boolean;
  /** Under a plain row: the note's text. */
  below?: ComponentChild;
  /** A plain row's key of the row it leads to (fromAttrs): a tap anywhere on
   *  it scrolls there and lights it up (the user, 2026-12-15). */
  leadsTo?: string;
  children: preact.ComponentChildren;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useReorderDrag(ref, index, editable, scratch, onReorder);
  const grip = editable && (
    <span class="text-dim cursor-grab active:cursor-grabbing shrink-0 text-xs select-none">⠿</span>
  );
  // The same element either way — the drag is wired to it once (useReorderDrag).
  if (plain) {
    return (
      // On a ground of its own, an accent line down its left (the user,
      // 2026-12-15, after an analysis's note shown on its page — NotesShown):
      // set apart from the page, and read as the card's own text.
      <div
        ref={ref}
        class={`note-shown rounded-r-lg group bg-surface/50 border-l-2 border-accent px-3 py-2 space-y-1${leadsTo ? ' cursor-pointer' : ''}`}
        title={leadsTo ? t('notes.showInContent') : undefined}
        onClick={leadsTo ? (e) => goToRow(e, leadsTo) : undefined}
        {...(fromKey ? fromAttrs(fromKey) : {})}
      >
        {(grip || children) && <div class="flex items-center gap-1 min-h-[24px]">{grip}{children}</div>}
        {below}
      </div>
    );
  }
  return (
    <div ref={ref} class="flex items-center gap-1 px-3 py-0.5 rounded border border-border group" {...(fromKey ? fromAttrs(fromKey) : {})}>
      {grip}
      {children}
    </div>
  );
}

// ── Notes (2026-12-15, services/notes.ts) ────────────────────────────────────
// A text file of the « Pièces jointes ». Folded, it is a row like any other; unfolded,
// its text shows under its row, here and while studying. Written only in the
// viewer, never in place (the user): a tap on its name opens it there.

/** Rendered markdown, a DOM element from markdown.ts, inside a Preact tree. */
function RenderedNotes({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { ref.current!.replaceChildren(renderNotes(text)); });
  return <div ref={ref} />;
}

/** The heading over a pinned note's text (services/notes.ts): its name, and
 *  nothing else — always shown, the pinned notes' names are their section's
 *  titles (the user). No buttons up here: the whole block leads to the note's
 *  row in the « Pièces jointes » (goToRow), which has them (the user, 2026-12-15). */
function NoteHeading({ entry }: { entry: FileEntry }) {
  return <span class="text-sm font-semibold text-primary truncate">{splitFileName(entry.name).base}</span>;
}

/** A tap on a pinned note: to its row in the « Pièces jointes », scrolled to and lit
 *  up with the gold ring of a row gone back to (navOrigin.ts) — the row has
 *  the pin, and opens the note. Except where the tap means something else:
 *  a hidden passage it reveals, a link it opens, a selection just made (its
 *  mouse release is a click too). */
function goToRow(e: MouseEvent, rowKey: string): void {
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('a, .spoiler')) return;
  if (window.getSelection()?.toString()) return;
  document.querySelector(`[data-from="${CSS.escape(rowKey)}"]`)?.scrollIntoView({ block: 'center', behavior: scrollMotion() });
  flashOrigin(document.body, rowKey);
}

/** An unfolded note's text, where it stands: markdown rendered, anything else
 *  as written. One kept outside the blob comes down first, as an incipit's
 *  score does (incipit.tsx) — never asking for a token: nobody tapped. */
function NoteBody({ att }: { att: FileAttachment }) {
  const external = att.external?.id;
  const [fetched, setFetched] = useState<{ id: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!external) return;
    let live = true;
    void hydratedEntry(att, false)
      .then(e => { if (live) setFetched({ id: external, text: noteText(e) }); })
      .catch(() => { if (live) setFetched({ id: external, text: null }); });
    return () => { live = false; };
    // eslint-disable-next-line
  }, [external]);
  const text = !external ? noteText(att) : fetched?.id === external ? fetched.text : undefined;
  if (text === undefined) return <div class="text-xs text-dim">{t('notes.loading')}</div>;
  if (text === null) return <div class="text-xs text-dim">{t('notes.unavailable')}</div>;
  if (!text.trim()) return null;
  return isMarkdownNote(att)
    ? <RenderedNotes text={text} />
    : <div class="text-sm leading-relaxed whitespace-pre-wrap break-words">{text}</div>;
}

/** Removing is instant and cannot be undone, and the trash icon now sits
 *  permanently beside every row instead of appearing on hover — which makes a
 *  misclick both easier to make and likelier. So it asks first, naming what it
 *  is about to remove.
 *
 *  `isRef` picks the wording for a row that points AT a card (a reference, or a
 *  tune in a set): there the trash icon sits next to a card's name, which is
 *  exactly what it does not delete — worth saying rather than leaving to be
 *  discovered. */
function confirmRemove(name: string, isRef: boolean, remove: () => void): void {
  confirmModal(
    t('fileViewer.remove.title'),
    t(isRef ? 'fileViewer.remove.messageRef' : 'fileViewer.remove.message', { name }),
    t('fileViewer.remove.title'),
    remove,
  );
}

/** An audio attachment's presets as its player takes them, saved back through
 *  `save` to the same file wherever it has moved. Nothing for any other file. */
function audioPresetsBinding(
  att: FileAttachment, i: number,
  save: (i: number, id: AttachmentIdentity, presets: AudioPreset[], defaultId: string | undefined) => void,
  card: Card | undefined,
  transcribe: boolean,
): AudioPresetsBinding | undefined {
  if (!att.mimeType.startsWith('audio/')) return undefined;
  const id = identityOf(att);
  return {
    presets: att.audioPresets ?? [],
    defaultId: att.defaultAudioPreset,
    onChange: (presets, defaultId) => save(i, id, presets, defaultId),
    onExtractClip: clipExtractor(card),
    onTranscribe: transcribe ? transcriber(card) : undefined,
  };
}

/** The same for a link to a file, kept on the link: whether it is audio is
 *  only known once it is read, so the player decides (see openRemoteFile). */
function linkPresetsBinding(
  entry: EmbedEntry, i: number,
  save: (i: number, id: AttachmentIdentity, presets: AudioPreset[], defaultId: string | undefined) => void,
  card: Card | undefined,
  transcribe: boolean,
): AudioPresetsBinding | undefined {
  if (!isFileEmbed(entry)) return undefined;
  const id: AttachmentIdentity = { embedId: entry.id };
  return {
    presets: entry.audioPresets ?? [],
    defaultId: entry.defaultAudioPreset,
    onChange: (presets, defaultId) => save(i, id, presets, defaultId),
    onExtractClip: clipExtractor(card),
    onTranscribe: transcribe ? transcriber(card) : undefined,
  };
}

/** The player's clip button, offering the card it was opened from first.
 *  Lazy: the dialog is only wanted by whoever presses it. */
function clipExtractor(card: Card | undefined): AudioPresetsBinding['onExtractClip'] {
  if (!card) return undefined;
  return (req) => {
    void import('./extractClipModal').then(m => m.showExtractClipModal({ ...req, defaultCardId: card.id }));
  };
}

/** The player's transcription button (2026-11-28): what it has on screen, into
 *  the Transcription module, the card along — offered first when the
 *  transcription is added to a card. Lazy, as the clip's. */
function transcriber(card: Card | undefined): AudioPresetsBinding['onTranscribe'] {
  if (!card || !transcribeFromOffered()) return undefined;
  return ({ entry, start, end }) => {
    void import('../transcription/ui/transcribeFrom').then(m => m.transcribeFrom({
      // decoded once the dialog says something is happening: a long file's
      // base64 takes a moment on a phone
      audio: () => base64ToBlob(entry.data, entry.mimeType), start, end,
      label: entry.name, name: card.name, fromCardId: card.id,
    }));
  };
}

// ── Row content ──────────────────────────────────────────────────────────────

function FileRowContent({ entry, onRemove, editable, onSave, editGate, onRename, onSetPreferredIndex, audioPresets, audioSync, onKeepRecording, onTranscribe, transcriptionOf, glyph, onOpen, onDownload, pin }: {
  entry: FileEntry & { preferredIndex?: number };
  /** A note's pin (services/notes.ts): whether it is pinned, and the way to
   *  change it — absent where it cannot be changed (study). */
  pin?: { pinned: boolean; toggle: () => void };
  onRemove: () => void;
  editable: boolean;
  onSave?: (data: string) => PreviewSaveResult | Promise<PreviewSaveResult>;
  /** TheSession's score: its editor's tab asks for a copy (theSessionGate). */
  editGate?: (version: number, carry?: AudioSyncCarry) => void;
  /** The full new name, extension kept. Absent where a file cannot be renamed. */
  onRename?: (name: string) => void;
  onSetPreferredIndex?: (index: number | undefined) => void;
  /** An audio file's presets, for its player. */
  audioPresets?: AudioPresetsBinding;
  /** A score's audio sync with the card's recordings (cardAudioSync.ts). */
  audioSync?: AudioSyncBinding;
  /** Where a score's Play-along take goes once kept (the card). */
  onKeepRecording?: (a: Attachment) => void;
  /** A film's sound into the Transcription module (an audio file's is its
   *  player's, through `audioPresets`). */
  onTranscribe?: AudioPresetsBinding['onTranscribe'];
  /** A score's way back to the transcription of the version shown
   *  (transcriptionLink). */
  transcriptionOf?: PreviewModalOpts['transcriptionOf'];
  /** Replaces the MIME glyph. Used to mark a file the app generates, which is
   *  not the same kind of thing as one the user attached. */
  glyph?: ComponentChild;
  /** For a file whose bytes are NOT `entry.data` — today, a set's fused score,
   *  which is rebuilt from its members and so has to resolve THEIR bytes, not
   *  its own (it has none). Given these, the row never reads `entry.data`:
   *  opening and downloading both go through them, and `entry` is a label. */
  onOpen?: () => void;
  onDownload?: () => void;
}) {
  const previewable = isPreviewable(entry);
  // Renaming in place, on the row itself: the viewer's title offers the same,
  // but not every file has a viewer (an archive, a document), and those must be
  // renamable too. The extension is shown, never edited.
  const [draft, setDraft] = useState<string | null>(null);
  // Enter commits and unmounts the field, whose blur would commit again.
  const settled = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const editing = draft !== null;
  // Focused and selected on opening, phone included: the user asked to rename,
  // so the keyboard is wanted (focusIfDesktop is for fields nobody asked for).
  // `autoFocus` did nothing — browsers only honour it at page load.
  //
  // The row stops being draggable meanwhile: a mouse drag to select text in the
  // field started the ROW's native drag, the row being the draggable element.
  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
    const row = input.closest<HTMLElement>('[draggable="true"]');
    if (row) row.draggable = false;
    return () => { if (row) row.draggable = true; };
  }, [editing]);
  const { base, ext } = splitFileName(entry.name);
  const finishRename = (commit: boolean) => {
    if (settled.current || draft === null) return;
    settled.current = true;
    const next = commit ? renamedFileName(entry.name, draft) : null;
    setDraft(null);
    if (next) onRename?.(next);
  };
  return (
    <>
      <span class="text-dim shrink-0 w-4 mr-1 flex items-center justify-center">{glyph ?? mimeIcon(entry)}</span>
      {draft !== null ? (
        <span class="flex items-center gap-1 flex-1 min-w-0">
          <input
            autocomplete={NO_AUTOFILL}
            ref={inputRef}
            aria-label={t('fileViewer.rename')}
            class="input text-xs font-mono py-0.5 min-w-0 flex-1"
            value={draft}
            onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') finishRename(true);
              if (e.key === 'Escape') { e.preventDefault(); finishRename(false); }
            }}
            onBlur={() => finishRename(true)}
            // The row is draggable, and on a touch screen a long press anywhere
            // in it starts the drag (addTouchDragSupport listens on the row). A
            // finger held in this field to place the caret must not move the row.
            onTouchStart={(e) => e.stopPropagation()}
          />
          {ext && <span class="text-xs font-mono text-dim shrink-0">{ext}</span>}
        </span>
      ) : (
        <span
          class={`text-xs font-mono truncate flex-1 ${previewable ? 'text-muted hover:text-primary cursor-pointer transition-colors' : 'text-dim'}`}
          data-tour={isAbcFile(entry) ? 'attachment-abc' : undefined}
          // Favoriting a version isn't "editing" the card — available regardless of `editable`.
          {...(previewable ? PRESSABLE : {})}
          onClick={!previewable ? undefined : onOpen ?? (() => void withResolvedEntry(entry, resolved => showPreviewModal(resolved, editable ? onSave : undefined, {
            initialIndex: entry.preferredIndex, favoriteIndex: entry.preferredIndex, onSetPreferredIndex,
            onRename: editable ? onRename : undefined, audioPresets, audioSync, onKeepRecording, onTranscribe, transcriptionOf,
            editGate: editable ? editGate : undefined,
          })))}
        >
          {entry.name}
        </span>
      )}
      {pin && (
        <IconButton label={t(pin.pinned ? 'notes.unpin' : 'notes.pin')} onClick={pin.toggle}>
          <PinIcon size={14} filled={pin.pinned} />
        </IconButton>
      )}
      {editable && onRename && draft === null && (
        <IconButton label={t('fileViewer.rename')} onClick={() => { settled.current = false; setDraft(base); }}>
          <PencilIcon size={14} />
        </IconButton>
      )}
      {/* The same glyph the session module downloads with — this was the one
          place still using a bare arrow character, which read as a smaller,
          lighter control than the identical action everywhere else. */}
      {/* A button, not an <a href>: the bytes may have to be fetched, and an
          href cannot wait. It also stops the leak the href was — it built a
          fresh object URL on EVERY render of the row, none of them ever
          revoked, so merely scrolling a card allocated a copy of the file per
          pass. */}
      <button
        type="button"
        class="icon-btn"
        title={t('fileViewer.download')} aria-label={t('fileViewer.download')}
        onClick={onDownload ?? (() => void withResolvedEntry(entry, resolved =>
          downloadBlob(base64ToBlob(resolved.data, resolved.mimeType), entry.name)))}
        dangerouslySetInnerHTML={{ __html: downloadIcon(14) }}
      />
      {editable && (
        <IconButton label={t('fileViewer.remove')} class="hover:text-danger" onClick={() => confirmRemove(entry.name, false, onRemove)}>
          <TrashIcon size={14} />
        </IconButton>
      )}
    </>
  );
}

function EmbedRowContent({ entry, onRemove, onEdit, editable, audioPresets, score }: {
  entry: EmbedEntry;
  onRemove: () => void;
  onEdit?: () => void;
  editable: boolean;
  /** A link to an audio file's presets, for its player. */
  audioPresets?: AudioPresetsBinding;
  /** A link to an ABC file: what an attached score's row hands its viewer. */
  score?: Pick<PreviewModalOpts, 'audioSync' | 'onKeepRecording'>;
}) {
  const mode = linkMode(entry);
  const platform = detectPlatform(entry.url);
  const file = isFileEmbed(entry);
  // An external link is marked by where it goes, not by who hosts it — the
  // arrow is the same one the app uses for every other departure, and a
  // YouTube URL deliberately kept external must not look like an embed. A
  // file takes the icon an attached file of its type would, guessed from the
  // URL since nothing of it is stored.
  const icon = mode === 'link' ? <ExternalLinkIcon size={12} />
    : platform ? platformIcon(platform)
    : mimeIcon({ name: '', data: '', mimeType: linkFileType(entry) });
  // A safe href only for an external link or a file — a platform's embed never
  // becomes one, and a scheme the browser would run as script never becomes
  // anything (see safeExternalUrl). An imported entry is the only way null
  // gets here. A file's is the way out to the raw file: to download it, or
  // when its server has stopped letting Cadence read it.
  const href = mode === 'link' || file ? safeExternalUrl(entry.url) : null;
  const play = () => (file ? openRemoteFile(entry, audioPresets, score) : showEmbedModal(entry));

  let label = entry.title;
  if (!label) {
    try {
      const u = new URL(entry.url);
      label = u.hostname.replace('www.', '') + u.pathname.split('/').slice(0, 3).join('/');
    } catch { label = entry.url; }
  }

  const labelClass = 'text-xs font-mono truncate flex-1 text-muted hover:text-primary transition-colors';

  return (
    <>
      <span class="text-dim shrink-0 w-4 mr-1 flex items-center justify-center">{icon}</span>

      {/* A real anchor rather than a click handler, so a middle click or a
          Ctrl+click behaves the way every other link on the page does — and so
          no popup blocker sees a window opened out of script. */}
      {mode === 'link' ? (
        href ? (
          <a href={href} target="_blank" rel="noopener noreferrer" class={labelClass} title={entry.url}>{label}</a>
        ) : (
          // In red and not merely slanted: a link that cannot open is a fault,
          // and the title alone said so only to a mouse.
          <span class="text-xs font-mono truncate flex-1 text-danger" title={t('embed.badUrl')}>{label}</span>
        )
      ) : (
        <span class={`${labelClass} cursor-pointer`} title={entry.url} {...PRESSABLE} onClick={play}>{label}</span>
      )}

      {/* Editing first, then what the row does, then removing — the order
          of a file's row (rename, download, remove), so the pencil sits in
          the same place on every row of the list. */}
      {editable && onEdit && (
        <IconButton label={t('embed.edit')} onClick={onEdit}>
          <PencilIcon size={14} />
        </IconButton>
      )}
      {mode === 'embed' && (
        <IconButton label={t('embed.play')} onClick={play}>
          <PlayIcon size={12} />
        </IconButton>
      )}
      {href && (
        <a href={href} target="_blank" rel="noopener noreferrer" class="icon-btn" title={t('embed.open')} aria-label={t('embed.open')}>
          <ExternalLinkIcon size={14} />
        </a>
      )}
      {editable && (
        <IconButton label={t('embed.remove')} class="hover:text-danger" onClick={() => confirmRemove(label, false, onRemove)}>
          <TrashIcon size={14} />
        </IconButton>
      )}
    </>
  );
}

// ── A reference whose card is gone ───────────────────────────────────────────

const SOURCE_LABEL: Record<NewCardPreset['source'], string> = {
  thesession: 'TheSession',
  irishtuneinfo: 'irishtune.info',
};

/** What, if anything, could put this reference's card back.
 *
 *  Importing is the ONLY repair that works, and only through the external id:
 *  `resolveCardRef` tries id, then externalId, and a card created by hand
 *  carries a fresh id and no external id at all — it would not resolve, leaving
 *  the reference exactly as broken as before. Re-importing from the source
 *  stamps the same external id, the second key matches, and
 *  `stateNormalise` then heals the reference back onto the fast path.
 *
 *  Anything whose id is not a plain number is left out on purpose — a set
 *  (`thesession-set:12-34`) is imported by a different route, and offering a
 *  button that lands on a tune lookup would be a lie. */
function repairPreset(entry: CardRef): NewCardPreset | null {
  const raw = entry.externalId;
  if (!raw) return null;
  const sep = raw.indexOf(':');
  if (sep === -1) return null;
  const source = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (!/^\d+$/.test(id)) return null;
  if (source === 'thesession' || source === 'irishtuneinfo') return { source, query: id };
  return null;
}

/** Recreates the missing card on the spot, so the reference resolves again.
 *
 *  The new card deliberately takes the reference's OWN id rather than a fresh
 *  one. It is free — the reference did not resolve, so no card holds it — and
 *  it is the first key `resolveCardRef` consults, so reusing it is what turns
 *  this from a look-alike into a repair. It also
 *  mends every OTHER reference to the same vanished card in the same stroke.
 *
 *  The card arrives empty apart from its name: this puts back an identity, not
 *  a copy of what was lost, and there is nothing to invent the rest from.
 *
 *  `type` is imposed by the role the reference plays, never chosen here — a
 *  set's member must be a tune (`canBeTuneOf` refuses anything else, and a
 *  non-tune sitting in a set is precisely the state that rule exists to
 *  prevent), while a mention may point at any kind of card and so gets none. */
async function createMissingCard(entry: CardRef, type: string | undefined): Promise<void> {
  const id = entry.id || generateId();
  await mutate(s => {
    if (s.cards[id]) return;   // raced by another repair of the same reference
    s.cards[id] = {
      id, name: entry.title.trim(), defaultImportance: 1, tags: [],
      content: { notes: '', attachments: [] },
      ...(type ? { type } : {}),
    };
  });
}

/** Says what is missing and offers the one repair that fits.
 *
 *  Deliberately explains rather than acts: three quite different histories lead
 *  here — the card was deleted, it was never imported (a shared set carries its
 *  tunes as references, not as cards), or a sync applied a copy that never had
 *  it — and nothing here can tell them apart.
 *
 *  One action, never two: with a source id, re-importing brings back the real
 *  card, notation and all, and creating a blank one instead would be strictly
 *  worse. Without one, creating is all there is. No Close button either — the
 *  ✕, Escape and the backdrop already do that, and a modal that offers a way
 *  out twice reads as if the two differed. */
function showBrokenRefModal(entry: CardRef, type: string | undefined): void {
  // Importing from TheSession or irishtune.info is offered only with that
  // source's option on (services/extensions.ts); otherwise the card can still
  // be created bare.
  const found = repairPreset(entry);
  const preset = found && (found.source === 'thesession' ? theSessionOffered() : irishTuneInfoOffered()) ? found : null;
  // Nothing to name it with — a nameless card is unsortable, unsearchable and
  // effectively invisible, so it is not an offer worth making.
  const canCreate = !preset && entry.title.trim() !== '';
  const { el, cleanup } = renderModalBody(
    <div class="space-y-3">
      <p class="text-sm text-muted leading-relaxed">
        {t('fileViewer.cardRef.missing.body', { title: entry.title })}
      </p>
      <p class="text-xs text-dim leading-relaxed">
        {preset
          ? t('fileViewer.cardRef.missing.canImport', { source: SOURCE_LABEL[preset.source], id: preset.query })
          : t('fileViewer.cardRef.missing.canCreate')}
      </p>
      {canCreate && type === CARD_TYPE_TUNE && (
        <p class="text-xs text-dim leading-relaxed">{t('fileViewer.cardRef.missing.asTune')}</p>
      )}
    </div>,
  );
  const close = () => { closeModal(); cleanup(); };
  showModal(t('fileViewer.cardRef.missing.title'), el, [
    ...(preset ? [{
      label: t('fileViewer.cardRef.missing.import'),
      primary: true,
      // Closed BEFORE the import modal opens: that one mounts its own host on
      // document.body rather than joining this stack, so leaving this one up
      // would just sit behind it with nothing left to say.
      onClick: () => { close(); showNewCardModal(getContext(), undefined, preset); },
    }] : []),
    ...(canCreate ? [{
      label: t('fileViewer.cardRef.missing.create'),
      primary: true,
      onClick: () => { close(); void createMissingCard(entry, type); },
    }] : []),
  ], { maxWidth: '26rem', onDismiss: cleanup });
}

function CardRefRowContent({ entry, onRemove, editable, glyph = <LinkIcon size={12} />, action, repairType }: {
  entry: CardRef;
  onRemove: () => void;
  editable: boolean;
  glyph?: ComponentChild;
  /** The type a card recreated from this reference must take — decided by the
   *  ROLE the reference plays, which only the caller knows. See
   *  createMissingCard. */
  repairType?: string;
  /** A control of this row's own, placed with the others and AHEAD of the
   *  trash — so remove stays last on every row, where the eye expects it,
   *  rather than having something appear beyond it on some rows only. */
  action?: ComponentChild;
}) {
  const resolved = resolveCardRef(entry, appState.value.cards);
  return (
    <>
      {/* flex, not the inline span the other row types use: `w-4`/`text-center`
          are both no-ops on a non-replaced inline element, which went unnoticed
          while the glyph was a single character and stopped being true the
          moment it became an SVG. */}
      <span class="text-dim shrink-0 w-4 mr-1 flex items-center justify-center">{glyph}</span>
      {resolved ? (
        <span
          class="text-xs font-mono truncate flex-1 text-muted hover:text-primary cursor-pointer transition-colors"
          title={t('fileViewer.cardRef.open')} {...PRESSABLE} onClick={(e) => navigate({ view: 'card', cardId: resolved.id }, originOf(e))}
        >{resolved.name}</span>
      ) : (
        <>
          <span class="text-xs font-mono truncate flex-1 text-dim">
            {entry.title}<span class="ml-1 text-danger text-2xs">{t('fileViewer.cardRef.unresolved')}</span>
          </span>
          {/* Shown whether or not the row is editable: a missing card is just
              as missing while studying, and putting it back is not an edit of
              THIS card — it creates another one. Rendered here rather than
              through the `action` slot below, which the repeat counter already
              occupies on a set's rows, and which knows nothing of resolution. */}
          <IconButton label={t('fileViewer.cardRef.repair')} onClick={() => showBrokenRefModal(entry, repairType)}>
            <WrenchIcon size={14} />
          </IconButton>
        </>
      )}
      {action}
      {editable && (
        <IconButton label={t('fileViewer.remove')} class="hover:text-danger" onClick={() => confirmRemove(resolved?.name ?? entry.title, true, onRemove)}>
          <TrashIcon size={14} />
        </IconButton>
      )}
    </>
  );
}

// ── Add-card picker (its own small modal) ────────────────────────────────────

/** Search-and-pick one card from the library, through the field every card
 *  search uses (cardSearchField.tsx): nothing listed until something is typed
 *  — a dialog that opened on the whole library was hundreds of rows to scroll.
 *
 *  `eligible` narrows the candidates (a tuneset offers only what may be one of
 *  its tunes), and `emptyKey` then says why a name finds nothing; `titleKey`
 *  names the modal, since "add a reference" and "add a tune" are not the same
 *  act even though they pick the same way. */
export function showCardPicker(
  onPick: (card: Card) => void,
  opts: { titleKey?: string; eligible?: (card: Card) => boolean; emptyKey?: string } = {},
): void {
  const { el, cleanup } = renderModalBody(
    <CardSearchField
      autoFocus
      eligible={opts.eligible}
      noMatch={opts.emptyKey ? t(opts.emptyKey) : undefined}
      onPick={(card) => { closeModal(); cleanup(); onPick(card); }}
    />,
  );
  showModal(t(opts.titleKey ?? 'fileViewer.cardRef.title'), el, [], { onDismiss: cleanup });
}

/** The reference payload of a card — what both roles store about a target. */
export function cardToRef(card: Card): CardRef {
  return { id: card.id, externalId: card.externalId, title: card.name };
}

function showCardRefPicker(onAdd: (a: Attachment) => void): void {
  showCardPicker(card => onAdd({ type: 'card', ...cardToRef(card) }));
}

/** An ordered, reorderable list of card references, rendered as rows like the
 *  attachment list's own — same drag machinery, same resolution, same
 *  unresolved state. Used for a tuneset's tunes.
 *
 *  Rows are deliberately NOT numbered: the order is already the order they are
 *  drawn in, so an ordinal would only restate the row's own position. `glyph`
 *  says what kind of thing each row is instead. */
export function CardRefList({ refs, editable, onRemove, onReorder, glyph, onSetRepeat }: {
  refs: CardRef[];
  editable: boolean;
  onRemove: (i: number) => void;
  onReorder: (from: number, insertBefore: number) => void;
  glyph?: ComponentChild;
  /** Makes the repeat counter changeable. Click cycles it: a set repeats two
   *  or three times in practice, so a stepper would be more machinery than
   *  the choice deserves.
   *
   *  Without it the counter is still SHOWN, but only where it says something
   *  — see the row below. */
  onSetRepeat?: (i: number, repeat: number) => void;
}) {
  const scratch = useRef<DragScratch>({ draggedIdx: null, indicatorEl: null }).current;
  if (refs.length === 0) return null;
  return (
    <div class="space-y-1">
      {refs.map((ref, i) => (
        <AttachmentRow key={i} index={i} editable={editable} onReorder={onReorder} scratch={scratch} fromKey={`setTune:${i}`}>
          <CardRefRowContent
            entry={ref} editable={editable} onRemove={() => onRemove(i)} glyph={glyph}
            // This list IS a set's tune list — its repeat counter says as much
            // — so anything recreated from one of its references is a tune, and
            // the set's "members are tunes" invariant survives the repair.
            repairType={CARD_TYPE_TUNE}
            // A control when it can be changed, a readout when it cannot —
            // which is why one shows at ×1 and the other does not. A control
            // has to be findable before you know you want it, so it is always
            // there; a readout that says "once" tells a reader nothing they
            // were not already assuming, and every row would carry one.
            action={onSetRepeat ? (
              // The button is the 32 px target, the pill inside it the look —
              // the icon-disc pattern, so the row keeps its small counter.
              <button
                type="button"
                class="group shrink-0 min-w-8 min-h-8 inline-flex items-center justify-center cursor-pointer"
                title={t('card.tunes.repeatTitle')}
                // Left click counts up, right click counts down, both wrapping
                // at the ends — so 3 → 2 is one gesture instead of a lap round
                // the whole range. Right click on a control the browser has no
                // menu worth showing for, hence preventDefault.
                onClick={() => onSetRepeat(i, clampRepeat(ref.repeat) % MAX_REPEAT + 1)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onSetRepeat(i, (clampRepeat(ref.repeat) + MAX_REPEAT - 2) % MAX_REPEAT + 1);
                }}
              >
                <span class={`text-2xs font-mono px-1.5 py-0.5 rounded-md transition-colors ${
                  clampRepeat(ref.repeat) > 1 ? 'text-accent bg-accent/10 group-hover:bg-accent/20' : 'text-dim group-hover:text-muted'
                }`}>×{clampRepeat(ref.repeat)}</span>
              </button>
            ) : clampRepeat(ref.repeat) > 1 ? (
              <span
                class="shrink-0 text-2xs font-mono px-1.5 py-0.5 rounded-md text-accent bg-accent/10"
                title={t('card.tunes.repeatReadOnly', { n: clampRepeat(ref.repeat) })}
              >×{clampRepeat(ref.repeat)}</span>
            ) : null}
          />
        </AttachmentRow>
      ))}
    </div>
  );
}

/** Where `att` stands NOW in the card's, deck's or folder's own list — read at
 *  the moment of each write, never at the opening (placeOf). -1: gone. */
function placeNow(options: AttachmentListOptions, att: Attachment, i: number): number {
  const owner = options.card ? { kind: 'card' as const, id: options.card.id } : options.owner;
  return placeOf(owner ? attachmentListOf(appState.value, owner) : options.attachments, att, i);
}

/** One write on `att`, done where it stands now, and dropped once it is gone. */
function onPlace(options: AttachmentListOptions, att: Attachment, i: number, write: (at: number) => void): void {
  const at = placeNow(options, att, i);
  if (at !== -1) write(at);
}

/** The editor's tab of TheSession's score `score` (at `i`), which is never edited itself
 *  — "Refresh ABC" replaces it whole: on a copy (theSessionCopy.ts), the
 *  viewer reopened on it where the card's files open. None where the card's
 *  files cannot be written. */
function theSessionGate(options: AttachmentListOptions, score: FileAttachment, i: number): ((version: number, carry?: AudioSyncCarry) => void) | undefined {
  const card = options.card;
  if (!options.editable || !card || !options.onUpdateFile) return undefined;
  return (version, carry) => void theSessionEditGate(card.id, placeNow(options, score, i), version, (at, v, c) => {
    const att = appState.value.cards[card.id]?.content.attachments[at];
    if (att?.type === 'file') void openResolvedScore(options, att, at, v, c);
  }, carry);
}

/** A file row's key (navOrigin.ts): the row lit when the page is gone back
 *  to from where it led — its score's way to a transcription. */
const fileRowKey = (i: number): string => `file:${i}`;

/** A score's way back to the transcription a version came from
 *  (transcription/cardLinks.ts) — on the card's own page, as its recordings'
 *  "Transcribe": from a review it would leave the review half-way. The file
 *  read live: a version deleted in the very viewer asking takes its mark with
 *  it. Neither TheSession's score nor a set's: no transcription goes there. */
function transcriptionLink(options: AttachmentListOptions, att: FileAttachment, i: number): PreviewModalOpts['transcriptionOf'] {
  const cardId = options.card?.id;
  if (!options.transcribe || !cardId || att.generatedBy || !isAbcFile(att)) return undefined;
  return (version) => {
    const at = placeNow(options, att, i);
    const live = appState.value.cards[cardId]?.content.attachments[at];
    return transcriptionOfVersion(live?.type === 'file' ? live : att, version, live ? { cardId, index: at, from: fileRowKey(at) } : undefined);
  };
}

/** The save of a file from its viewer: none for a set's generated score, nor
 *  for TheSession's (theSessionGate). Gone meanwhile: the save fails, said. */
function fileSaver(options: AttachmentListOptions, att: FileAttachment, i: number): ((data: string) => PreviewSaveResult | Promise<PreviewSaveResult>) | undefined {
  const onUpdateFile = options.onUpdateFile;
  return onUpdateFile && att.generatedBy !== 'tuneset' && att.generatedBy !== 'thesession'
    ? (data) => {
      const at = placeNow(options, att, i);
      return at === -1 ? 'failed' : onUpdateFile(at, data);
    }
    : undefined;
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface AttachmentListOptions {
  attachments: Attachment[];
  /** The deck or folder they belong to, `card` being the card's: what each
   *  write finds its file by, in the state as it is by then (placeNow). */
  owner?: Pick<AttachmentOwner, 'kind' | 'id'>;
  editable: boolean;
  onAdd?: (a: Attachment) => void | Promise<void>;
  /** Adds a recording made while reading the card's score — the
   *  Play-along's take. Wired in study too, where `onAdd` is not: playing
   *  along is a way to review. */
  onKeepRecording?: (a: Attachment) => void;
  onRemove?: (i: number) => void;
  onReorder?: (from: number, insertBefore: number) => void;
  /** Persists an edited file's content (currently only wired for the ABC
   *  raw-text editor in the preview modal). */
  onUpdateFile?: (i: number, data: string) => void | Promise<void>;
  /** Persists the "★ default version" pick for a multi-tune ABC file — wired
   *  even where `editable` is false (study), since it's a viewing preference,
   *  not a content edit. */
  onSetPreferredIndex?: (i: number, index: number | undefined) => void;
  /** Saves an audio file's presets (audioPresets.ts) — wired where
   *  `onSetPreferredIndex` is, study included, for the same reason: they are
   *  how the file is listened to, not what it contains. `id` finds the file
   *  again should the list have moved under an open player. */
  onSetAudioPresets?: (i: number, id: AttachmentIdentity, presets: AudioPreset[], defaultId: string | undefined) => void;
  /** The Transcription module's ways in and out (2026-11-28): the players
   *  offer to transcribe what they have on screen, and a score made from a
   *  transcription leads back to it — on the card's own page only: from a
   *  review either would leave the review half-way. */
  transcribe?: boolean;
  /** Renames a file attachment — the full new name, extension already kept. */
  onRenameFile?: (i: number, name: string) => void;
  /** Replaces a link attachment wholesale — its URL, its name and above all
   *  its mode, which is why this is a replacement and not a rename: switching
   *  an embed to an external link drops its `embedUrl`, and the entry that
   *  comes back is already built (see showEditLinkModal). */
  onUpdateLink?: (i: number, entry: EmbedEntry) => void;
  /** `'pinned'`: the text of the pinned notes alone, in the list's order, for
   *  the top of the card, deck or folder (2026-12-15, the user). Absent: the
   *  « Pièces jointes », every item a row — a pinned note included, its pin on it. */
  part?: 'pinned';
  /** Pins or unpins the note at `i` (services/notes.ts). Absent: the pin is
   *  shown as it was left, and not offered — study. */
  onSetCollapsed?: (i: number, collapsed: boolean) => void;
  /** Whether "Card" is among what can be added (2026-12-15): not on a deck or
   *  a folder, whose « Pièces jointes » is notes, files and links. Default true. */
  cardRefs?: boolean;
  /** The card these attachments belong to. Needed to resolve a set's
   *  generated score, whose stored `data` is empty by design, and as the card
   *  the audio player's clips go to by default. Without it, no clip button. */
  card?: Card;
}

/** Opens the card's SCORE — its first ABC attachment — in the viewer, wired
 *  exactly as its row in the list below would wire it.
 *
 *  Here rather than at the call site because that wiring is not obvious: a
 *  generated set score is rebuilt rather than read, a TheSession score is
 *  edited on a copy (theSessionGate), and a derived one has to be re-read
 *  whenever a preference changes underneath it. One reader for all of that, so
 *  the button in the opening-bars heading and the file row can never open the
 *  same score two different ways.
 *
 *  Answers whether there was a score to open, so a caller can decide not to
 *  offer the button at all. */
export function openCardScore(options: AttachmentListOptions): boolean {
  const { attachments } = options;
  const i = cardScoreIndex(attachments);
  const att = attachments[i];
  if (att && isAbcLink(att)) {
    openRemoteFile(att, undefined, { audioSync: cardAudioSync(attachments, options.card?.id), onKeepRecording: options.onKeepRecording });
    return true;
  }
  if (!att || att.type !== 'file') return false;
  // Whether there is a score to open is answered here and now; GETTING it may
  // take a download, and that is the resolver's business — the same door every
  // other attachment goes through, so a score kept outside the blob waits,
  // explains itself, and never opens an empty viewer.
  void openResolvedScore(options, att, i);
  return true;
}

/** A set's members with their ABC bytes in hand, folded over the live library.
 *
 *  A set's score is built from its MEMBERS' scores, so those are what have to
 *  be resolved — on copies, since this is only to render from. Only their ABC:
 *  resolving a member's whole attachment list would pull its audio clips down
 *  to draw a stave.
 *
 *  Null when one of them could not be produced; `withResolvedEntry` has
 *  already said why. Showing the set without one of its tunes would be a
 *  quieter kind of wrong — and it is exactly what happened before this
 *  existed, since `blockForTune` reads `data` and an emptied one yields the
 *  labelled bar of silence meant for a tune that has no score at all. */
async function resolvedMemberCards(card: Card): Promise<Record<string, Card> | null> {
  const clones = structuredClone((card.tunes ?? [])
    .map(ref => appState.value.cards[ref.id])
    .filter((c): c is Card => !!c));
  for (const member of clones) {
    const attachments = member.content?.attachments ?? [];
    const at = cardScoreIndex(attachments);
    const abc = attachments[at];
    // A linked score is read now and stands in the link's place, where
    // blockForTune looks for the tune's score.
    if (abc && isAbcLink(abc)) {
      try {
        attachments[at] = await fetchAbcLink(abc);
      } catch (e) {
        if (!(e instanceof RemoteFileError)) console.warn('[links] could not read ' + abc.url, e);
        showRemoteFailure(abc, e instanceof RemoteFileError ? refusalMessage(e.refusal) : t('embed.error'));
        return null;
      }
      continue;
    }
    if (abc?.type !== 'file' || !abc.external) continue;
    let resolved = false;
    await withResolvedEntry(abc, e => { abc.data = e.data; delete abc.external; resolved = true; });
    if (!resolved) return null;
  }
  return { ...appState.value.cards, ...Object.fromEntries(clones.map(c => [c.id, c])) };
}

/** The fused score of a set, with every member's notation actually in it.
 *  What the row downloads, and what `openResolvedScore` opens. */
async function resolvedTunesetEntry(card: Card): Promise<FileEntry | null> {
  const cards = await resolvedMemberCards(card);
  return cards && tunesetAbcEntry(card, cards);
}

/** `editAt`: opened on the editor's face at that version — a copy of
 *  TheSession's score, just made or found (theSessionGate). `openAt`: opened
 *  at that version, on the face it opens on (openOnArrival). */
async function openResolvedScore(
  options: AttachmentListOptions, att: FileAttachment, i: number, editAt?: number, carry?: AudioSyncCarry, openAt?: number,
): Promise<void> {
  const { editable, card } = options;
  const isSet = att.generatedBy === 'tuneset' && !!card;

  let cards = appState.value.cards;
  if (isSet && card) {
    const resolved = await resolvedMemberCards(card);
    if (!resolved) return;
    cards = resolved;
  } else if (att.external) {
    let resolved = false;
    const hydrated = { ...att };
    await withResolvedEntry(att, e => { hydrated.data = e.data; resolved = true; });
    if (!resolved) return;
    delete hydrated.external;
    att = hydrated;
  }

  const generated = isSet && card
    ? tunesetAbcEntry(card, cards)
    : null;
  const entry: FileEntry & { preferredIndex?: number } = generated && card
    ? { ...att, data: generated.data, mimeType: generated.mimeType, name: card.name + '.abc' }
    : att;

  showPreviewModal(entry, editable ? fileSaver(options, att, i) : undefined, {
    transcriptionOf: transcriptionLink(options, att, i),
    initialIndex: editAt ?? openAt ?? att.preferredIndex,
    initialFace: editAt !== undefined ? 'both' : undefined,
    editGate: att.generatedBy === 'thesession' ? theSessionGate(options, att, i) : undefined,
    favoriteIndex: att.preferredIndex,
    onSetPreferredIndex: options.onSetPreferredIndex && att.generatedBy !== 'tuneset'
      ? (index) => onPlace(options, att, i, at => options.onSetPreferredIndex!(at, index))
      : undefined,
    onRename: editable && options.onRenameFile && att.generatedBy !== 'tuneset'
      ? (name) => onPlace(options, att, i, at => options.onRenameFile!(at, name))
      : undefined,
    // Rebuilt from the SAME resolved members, not from the live map: a reload
    // happens when the score preferences change, and re-reading the state
    // there would hand back the members with their bytes missing again.
    reloadEntry: isSet && card
      ? () => tunesetAbcEntry(card, cards)
      : undefined,
    // Its score following one of its recordings — not a set's generated
    // score for now (2026-10-31, the user).
    audioSync: att.generatedBy === 'tuneset' ? undefined : cardAudioSync(options.attachments, options.card?.id),
    audioSyncCarry: carry,
    // Nor, there, the choice of who plays it: the synth alone (2026-11-20,
    // the user).
    sources: att.generatedBy !== 'tuneset',
    onKeepRecording: options.onKeepRecording,
  });
}

/** A card's score to open once its page is there, at a version — asked by
 *  a transcription's "Added to" (2026-11-28, the user: to the card, the file
 *  open where the version is, not a dialog over the transcription). One, taken
 *  once, by the card page's list (`transcribe`); dropped when its file is no
 *  longer where it was. */
let pendingOpen: { cardId: string; index: number; name: string; version: number } | null = null;

export function openOnArrival(req: { cardId: string; index: number; name: string; version: number }): void {
  pendingOpen = req;
}

/** Opens ONE named attachment as a score, resolving whatever it needs first.
 *
 *  `openCardScore` above picks the card's first ABC, which is what a button
 *  labelled "score" means; a row knows exactly which attachment it is, and a
 *  set may well carry another ABC beside its generated one. */
function openScoreEntry(options: AttachmentListOptions, att: FileAttachment, i: number): void {
  void openResolvedScore(options, att, i);
}

/** Whether `openCardScore` would have anything to open. */
export function hasScore(attachments: Attachment[]): boolean {
  return cardScoreIndex(attachments) !== -1;
}

export function AttachmentList({ options }: { options: AttachmentListOptions }) {
  const { attachments, editable } = options;
  const onAdd     = options.onAdd     ?? (() => {});
  const onRemove  = options.onRemove  ?? (() => {});
  const onReorder = options.onReorder ?? (() => {});
  const onRenameFile = options.onRenameFile;
  const onSetPreferredIndex = options.onSetPreferredIndex;
  const onSetAudioPresets = options.onSetAudioPresets;
  const onUpdateLink = options.onUpdateLink;
  const card = options.card;
  const onSetCollapsed = options.onSetCollapsed;

  const scratch = useRef<DragScratch>({ draggedIdx: null, indicatorEl: null }).current;

  /** The « Note » entry: a blank page opened straight in the viewer, its
   *  source side, and added unfolded at its first save — not before, so that
   *  a viewer closed without a word leaves nothing behind. The next saves
   *  write into it, found by its id. */
  const addNote = () => {
    const draft = noteFile('', NEW_NOTE_NAME, false, newItemId());
    let added = false;
    // Awaited, so that a write that fails says so (the viewer keeps the text
    // as unsaved): the review, 2026-12-15. `added` is set before the wait —
    // the state carries the note from the commit, a failure being the disk's.
    showPreviewModal(draft, async (data) => {
      try {
        if (!added) { added = true; await onAdd({ ...draft, data }); return; }
        const i = placeNow(options, draft, -1);
        if (i === -1) return 'failed';
        await options.onUpdateFile?.(i, data);
      } catch { return 'failed'; }
    });
  };

  // A score asked to open here on arrival (openOnArrival) — on the card's own
  // page only, the one a transcription leads to.
  useEffect(() => {
    const req = pendingOpen;
    if (!req || !options.transcribe || card?.id !== req.cardId) return;
    pendingOpen = null;
    const att = attachments[req.index];
    if (att?.type === 'file' && att.name === req.name) void openResolvedScore(options, att, req.index, undefined, undefined, req.version);
    // eslint-disable-next-line
  }, [card?.id]);

  const hasAbc = hasTunesetScore(attachments);

  /** The stored entry carries no content and a placeholder name; this is the
   *  LABEL shown for it. The name is derived from the set, so it follows the
   *  set being renamed — including automatically, which happens whenever a
   *  tune is added or renamed.
   *
   *  `data` is deliberately left empty and the row never reads it: the
   *  notation is rebuilt from the members, and a member's score kept outside
   *  the blob has to come down first. Building it here — synchronously, from
   *  the live library — produced a score in which every externalised tune was
   *  the labelled bar of silence that means "this tune has no score", with
   *  nothing said about it. Opening and downloading go through
   *  `resolvedTunesetEntry`, which waits and explains. */
  const resolve = (att: Attachment): Attachment => (
    att.type === 'file' && att.generatedBy === 'tuneset' && card
      ? { ...att, data: '', mimeType: 'text/vnd.abc', name: card.name + '.abc' }
      : att
  );

  // One "+" raising the same overflow menu the library's ⋯ uses, rather than
  // three permanent buttons: the choice is made once per addition and does
  // not deserve standing header real estate. Each entry closes the menu
  // before it runs, so an entry may safely open a modal of its own.
  const addMenu = useContextMenu([
    // A file has two sources — the device, or a text in the clipboard — and
    // which one is asked in a dialog of its own rather than as two entries
    // here: this menu says WHAT is being attached, not where it comes from.
    // First: what a card was always given, its notes — now the first kind of
    // content (services/notes.ts). Only where a note's text can be saved.
    ...(options.onUpdateFile ? [{ label: t('fileViewer.addNote'), onClick: addNote, tour: 'content-add-note' }] : []),
    { label: t('fileViewer.addFile'), onClick: () => showAddFileModal(onAdd) },
    { label: t('fileViewer.addLink'), onClick: () => showAddLinkModal(onAdd) },
    ...(options.cardRefs !== false ? [{ label: t('fileViewer.addCard'), onClick: () => showCardRefPicker(onAdd) }] : []),
    // Sets only, and once only — the entry disappears rather than being offered
    // and refused, like every other impossible action in this app.
    ...(card && isTuneset(card) && !hasAbc
      ? [{ label: t('fileViewer.addTunesetAbc'), onClick: () => onAdd(tunesetAbcPlaceholder()) }]
      : []),
  ]);

  const pinned = (att: Attachment) => isNote(att) && !isCollapsed(att);
  const pinnedPart = options.part === 'pinned';
  const shown = (att: Attachment) => !pinnedPart || pinned(att);
  // The pinned notes: their text, with nothing above — no title, no +.
  if (pinnedPart && !attachments.some(pinned)) return null;

  return (
    <div class="space-y-2">
      {!pinnedPart && <div class="flex items-center justify-between">
        <span class="section-title">{t('fileViewer.attachments')}</span>
        {editable && (
          <>
            <IconButton
              data-tour="content-add"
              label={t('fileViewer.addAttachment')}
              onClick={addMenu.openFrom}
            >
              <PlusIcon size={14} />
            </IconButton>
            {addMenu.menu}
          </>
        )}
      </div>}

      {attachments.some(shown) && (
        <div class={pinnedPart ? 'space-y-2' : 'space-y-1'}>
          {attachments.map((att, i) => !shown(att) ? null : (
            <AttachmentRow
              // At the top, a pinned note is moved from its row in the
              // « Pièces jointes », not here.
              key={i} index={i} editable={editable && !pinnedPart} onReorder={onReorder} scratch={scratch}
              // Not at the top: the key is its row's, in the « Pièces jointes », which
              // a pinned note's name leads to.
              fromKey={pinnedPart ? undefined : att.type === 'card' ? `ref:${i}` : att.type === 'file' ? fileRowKey(i) : undefined}
              below={pinnedPart && att.type === 'file' ? <NoteBody att={att} /> : undefined}
              plain={pinnedPart}
              leadsTo={pinnedPart ? fileRowKey(i) : undefined}
            >
              {pinnedPart && att.type === 'file' ? (
                <NoteHeading entry={att} />
              ) : att.type === 'file' ? (
                <FileRowContent
                  entry={resolve(att) as FileEntry & { preferredIndex?: number }}
                  onRemove={() => onPlace(options, att, i, onRemove)} editable={editable}
                  // A gear rather than the clef: this file is produced by the
                  // app, not attached by the user, and that is worth seeing.
                  glyph={att.generatedBy === 'tuneset' ? <GearIcon size={12} filled /> : undefined}
                  // A derived score has nowhere to save an edit back to, and a
                  // fused set is a single page — so neither editing its text
                  // nor starring a version applies to it. TheSession's is
                  // edited on a copy.
                  onSave={fileSaver(options, att, i)}
                  editGate={att.generatedBy === 'thesession' ? theSessionGate(options, att, i) : undefined}
                  // Its name is derived from the set's, so it has none of its own to change.
                  onRename={onRenameFile && att.generatedBy !== 'tuneset' ? (name) => onPlace(options, att, i, at => onRenameFile(at, name)) : undefined}
                  onSetPreferredIndex={onSetPreferredIndex && att.generatedBy !== 'tuneset' ? (index) => onPlace(options, att, i, at => onSetPreferredIndex(at, index)) : undefined}
                  audioPresets={onSetAudioPresets ? audioPresetsBinding(att, i, onSetAudioPresets, card, !!options.transcribe) : undefined}
                  // A film too (2026-11-28, the user): a lesson filmed, a tune
                  // played in a session — its sound, whole, into the module.
                  onTranscribe={options.transcribe && att.mimeType.startsWith('video/') ? transcriber(card) : undefined}
                  audioSync={isAbcFile(att) && att.generatedBy !== 'tuneset' ? cardAudioSync(attachments, card?.id) : undefined}
                  // The row opens the score itself (not openResolvedScore):
                  // the take's way to the card has to be handed to it too —
                  // missed at first, the record button was nowhere (2026-11-01).
                  onKeepRecording={isAbcFile(att) ? options.onKeepRecording : undefined}
                  transcriptionOf={transcriptionLink(options, att, i)}
                  // A set's fused score has no bytes of its own — see `resolve`
                  // above. Both gestures rebuild it from members whose scores
                  // are actually in hand, and say so when one is not.
                  onOpen={att.generatedBy === 'tuneset' && card
                    ? () => openScoreEntry(options, att, i) : undefined}
                  onDownload={att.generatedBy === 'tuneset' && card
                    ? () => void resolvedTunesetEntry(card).then(e => {
                      if (e) downloadBlob(base64ToBlob(e.data, e.mimeType), tunesetAbcFileName(card.name));
                    })
                    : undefined}
                  pin={isNote(att) && onSetCollapsed ? { pinned: !isCollapsed(att), toggle: () => onPlace(options, att, i, at => onSetCollapsed(at, !isCollapsed(att))) } : undefined}
                />
              ) : att.type === 'card' ? (
                <CardRefRowContent entry={att} onRemove={() => onPlace(options, att, i, onRemove)} editable={editable} />
              ) : (
                <EmbedRowContent
                  entry={att} onRemove={() => onPlace(options, att, i, onRemove)} editable={editable}
                  onEdit={onUpdateLink ? () => showEditLinkModal(att, (next) => onPlace(options, att, i, at => onUpdateLink(at, next))) : undefined}
                  audioPresets={onSetAudioPresets ? linkPresetsBinding(att, i, onSetAudioPresets, card, !!options.transcribe) : undefined}
                  score={isAbcLink(att) ? { audioSync: cardAudioSync(attachments, card?.id), onKeepRecording: options.onKeepRecording } : undefined}
                />
              )}
            </AttachmentRow>
          ))}
        </div>
      )}
    </div>
  );
}
