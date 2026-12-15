import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, renderModalBody, askUnsavedChanges, MODAL_W } from '../../components/modal';
import { EmptyState } from '../../components/ui';
import { renderNotes } from '../../components/markdown';
import { PencilIcon } from '../../components/icons';
import { focusIfDesktop } from '../../services/device';
import { fitTextarea } from '../../components/fitTextarea';

// ── An analysis's notes (2026-10-15) ──────────────────────────────────────────
// Free text on a whole analysis — who played, where, what happened. Behind a
// button beside the share one rather than on the page (the user's choice): the
// summary is a working screen, and a note that is read now and then has no
// business pushing the timeline down.
//
// Two states rather than the file viewer's Rendered/Source tabs (the user's
// call, 2026-10-15): the page is what a note is FOR, so that is all there is
// until "Edit" — and saving goes straight back to it. Opens on the page,
// except an empty note, whose page is nothing: that one opens to be written.

/** What the body and the shell's dismissal guard both read. The guard is
 *  declared to showModal before the body exists and outside its tree, so the
 *  two meet here rather than in Preact state. */
interface NotesBox {
  /** Last saved text — what "unsaved" is measured against. */
  saved: string;
  draft: string;
  save: () => boolean;
}

function NotesBody({ box, onSave, placeholder }: { box: NotesBox; onSave: (notes: string) => void; placeholder: string }) {
  const [draft, setDraft] = useState(box.draft);
  const [saved, setSaved] = useState(box.saved);
  const [editing, setEditing] = useState(!box.saved.trim());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const renderedRef = useRef<HTMLDivElement>(null);

  // Repainted from what was SAVED: the page shows the note as it stands.
  // `editing` too, because leaving the editor mounts a fresh, empty div.
  useLayoutEffect(() => {
    renderedRef.current?.replaceChildren(renderNotes(saved));
  }, [saved, editing]);
  useLayoutEffect(() => {
    if (editing && textareaRef.current) focusIfDesktop(textareaRef.current);
  }, [editing]);
  // As tall as its text, within a share of the window (fitTextarea.ts) — the
  // same box as a note's (textViewer.ts).
  useLayoutEffect(() => {
    if (editing && textareaRef.current) fitTextarea(textareaRef.current);
  }, [editing, draft]);

  const setBoth = (v: string) => { box.draft = v; setDraft(v); };

  box.save = () => {
    const next = box.draft;
    onSave(next);
    box.saved = next;
    setSaved(next);
    setEditing(false);
    return true;
  };

  if (!editing) {
    return (
      <div class="w-full space-y-4">
        {saved.trim()
          ? <div ref={renderedRef} />
          : <EmptyState>{t('sessions.notes.empty')}</EmptyState>}
        <div class="flex justify-end">
          <button class="btn-ghost text-xs inline-flex items-center gap-1.5" onClick={() => setEditing(true)}>
            <PencilIcon size={12} />{t('common.edit')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="w-full space-y-3">
      <textarea
        ref={textareaRef}
        class="w-full min-h-[7rem] font-mono text-xs p-3 border border-border rounded-lg bg-bg text-primary resize-none outline-none focus:border-accent"
        value={draft}
        placeholder={placeholder}
        onInput={(e) => setBoth((e.target as HTMLTextAreaElement).value)}
      />
      <div class="flex items-center justify-end gap-2">
        {/* Back to the page as it was. Only offered when there IS a page:
            an empty note has nothing to go back to — the ✕ closes it. */}
        {saved.trim() && (
          <button class="btn-ghost text-xs" onClick={() => { setBoth(saved); setEditing(false); }}>
            {t('common.cancel')}
          </button>
        )}
        <button class="btn-primary text-xs" disabled={draft === saved} onClick={() => box.save()}>
          {t('common.save')}
        </button>
      </div>
    </div>
  );
}

/** A note shown on the page itself (2026-11-28, Bédou: a note written by hand
 *  matters to whoever wrote it, and should be seen without a tap) — the
 *  analysis's under its title, a tune's or a set's on its card, behind the
 *  analyser's "Show notes in the analysis" (notesInAnalysis). Rendered as the
 *  dialog renders it, markdown and ||spoilers|| included. Read only: the
 *  notes button stays the way to edit it (the user, same day). Nothing at all
 *  for an empty note.
 *
 *  An accent line down its left, as a note pinned on a card, deck or folder
 *  (2026-12-15, the user: one look for a note shown on a page). `ground`: on
 *  a ground of its own too — the analysis's note; not a detection's, whose
 *  card already has a ground that varies (the user). */
export function NotesShown({ notes, ground = false }: { notes: string | undefined; ground?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const text = notes?.trim() ? notes : '';
  useLayoutEffect(() => { ref.current?.replaceChildren(renderNotes(text)); }, [text]);
  if (!text) return null;
  return (
    <div class={`note-shown border-l-2 border-accent text-muted break-words ${ground ? 'rounded-r-lg bg-surface/50 px-3 py-2' : 'pl-3'}`}>
      <div ref={ref} />
    </div>
  );
}

/** Opens the notes of an analysis. `onSave` receives the whole text — empty
 *  when the note was cleared — and is the caller's to persist. Titled with the
 *  analysis's name, as a detection's notes are with the tune's (2026-12-06,
 *  the user: the two dialogs looked different) — and so in the same style, a
 *  name's (ModalOptions.nameTitle). An analysis without a name keeps the
 *  dialogs' own title. */
export function showAnalysisNotesModal(name: string, notes: string, onSave: (notes: string) => void): void {
  if (name.trim()) showNotesModal(t('sessions.notes.titleOf', { name }), t('sessions.notes.placeholder'), notes, onSave, 'whole');
  else showNotesModal(t('sessions.notes.title'), t('sessions.notes.placeholder'), notes, onSave);
}

/** The same, on one detection (2026-11-16): the very same two states, under
 *  the tune's name. */
export function showDetectionNotesModal(name: string, notes: string, onSave: (notes: string) => void): void {
  showNotesModal(t('sessions.detection.notes.title', { name }), t('sessions.detection.notes.placeholder'), notes, onSave, 'whole');
}

/** `nameTitle`: the title holds a tune's name, shown whole (ModalOptions). */
function showNotesModal(title: string, placeholder: string, notes: string, onSave: (notes: string) => void, nameTitle?: 'whole'): void {
  const box: NotesBox = { saved: notes, draft: notes, save: () => false };
  const { el, cleanup } = renderModalBody(<NotesBody box={box} onSave={onSave} placeholder={placeholder} />);
  showModal(title, el, [], {
    nameTitle,
    maxWidth: MODAL_W.l,
    onDismiss: cleanup,
    guardDismiss: (dismiss) => {
      if (box.draft === box.saved) return false;
      askUnsavedChanges({
        message: t('unsaved.message.notes'),
        save: async () => box.save(),
        discard: () => {},
        proceed: dismiss,
      });
      return true;
    },
  });
}
