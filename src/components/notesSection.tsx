import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'preact/hooks';
import { t } from '../services/i18nService';
import { focusIfDesktop } from '../services/device';
import { PencilIcon, EyeIcon, EyeOffIcon, SaveIcon } from './icons';
import { IconButton } from './ui';
import { selectionIsHidden, toggleSpoiler } from './spoilerToggle';
import { renderNotes } from './markdown';

// ── A page's notes section ───────────────────────────────────────────────────
// The card's, taken out of views/card.tsx when the deck page got notes of its
// own (2026-12-06, asked by a tester working on a repertoire whose pieces are
// not all tunes): the same section on both, so the two cannot drift. Title and
// pencil always there; the text rendered as markdown below once there is
// some; the pencil turns into a save button while the textarea is open, and
// leaving the textarea saves too.

/** The rendered notes, a DOM element from markdown.ts, inside a Preact tree. */
function RenderedNotes({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { ref.current!.replaceChildren(renderNotes(text)); });
  return <div ref={ref} />;
}

export function NotesSection({ notes, onSave, tour, hiding = false }: {
  /** The text as stored; the draft starts from it. The pages that use this are
   *  keyed by their card's or deck's id (appRoot.tsx), so a different one is a
   *  fresh mount and nothing has to follow a change of `notes` afterwards. */
  notes: string;
  /** Called with the textarea's whole text, on the save button and on blur.
   *  What an empty text means is the caller's to decide. */
  onSave: (text: string) => void;
  /** The walkthrough's names: the section, `-edit` its pencil, `-text` its
   *  textarea. */
  tour: string;
  /** The hidden-text button. Only a card's notes have it (2026-12-06, the
   *  user): hiding an answer to test oneself is what a card is for, and is of
   *  no use on a deck — nor on an analysis or a detection, whose notes are a
   *  dialog of their own (session/ui/AnalysisNotesModal.tsx). Text already
   *  hidden still renders hidden everywhere. */
  hiding?: boolean;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(notes);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (isEditing && textRef.current) focusIfDesktop(textRef.current);
  }, [isEditing]);

  // The hidden-text button (spoilerToggle.ts): there while text is selected in
  // the notes, and which way it goes. Read off the textarea on every selection
  // change rather than kept in sync by hand. Left as it is when the textarea
  // loses focus: a press on the button itself must still find it there.
  const [sel, setSel] = useState<null | 'hide' | 'show'>(null);
  const readSel = useCallback(() => {
    const ta = textRef.current;
    if (!ta || document.activeElement !== ta) return;
    const { selectionStart: s, selectionEnd: e } = ta;
    setSel(s === e ? null : selectionIsHidden(ta.value, s, e) ? 'show' : 'hide');
  }, []);
  useEffect(() => {
    if (!isEditing || !hiding) { setSel(null); return; }
    document.addEventListener('selectionchange', readSel);
    return () => document.removeEventListener('selectionchange', readSel);
  }, [isEditing, hiding, readSel]);

  /** Applies the button's edit as one insertion, so a single undo takes it
   *  back; a browser refusing `insertText` gets the new text set instead. */
  const toggleHidden = () => {
    const ta = textRef.current;
    if (!ta) return;
    const edit = toggleSpoiler(ta.value, ta.selectionStart, ta.selectionEnd);
    if (!edit) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(edit.from, edit.to);
    if (!document.execCommand('insertText', false, edit.insert)) {
      const next = ta.value.slice(0, edit.from) + edit.insert + ta.value.slice(edit.to);
      ta.value = next;
      setDraft(next);
    }
    ta.setSelectionRange(edit.selStart, edit.selEnd);
    readSel();
  };

  return (
    <div class="space-y-2" data-tour={tour}>
      <div class="flex items-center justify-between">
        <span class="section-title">{t('notes.section')}</span>
        {/* The hidden-text button sits OUT of the flow, just left of the eye:
            appearing and vanishing with the selection, it must never change
            the row's height and push the textarea under the finger. */}
        <div class="relative">
        {hiding && isEditing && sel && (
          <button
            type="button"
            class="btn-ghost px-2 py-1 inline-flex items-center gap-1 text-xs leading-none whitespace-nowrap absolute right-full mr-1 top-1/2 -translate-y-1/2"
            title={t(sel === 'hide' ? 'notes.hideTitle' : 'notes.showTitle')}
            // Kept from taking the focus: the selection it acts on is the
            // textarea's, and on a phone a tap that blurs it would end the
            // selection before the click arrives.
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleHidden}
          >
            {sel === 'hide' ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
            {t(sel === 'hide' ? 'notes.hide' : 'notes.show')}
          </button>
        )}
        <IconButton
          data-tour={`${tour}-edit`}
          label={isEditing ? t('notes.save') : t('notes.edit')}
          onClick={() => {
            if (isEditing) onSave(draft);
            setIsEditing(v => !v);
          }}
        >
          {isEditing ? <SaveIcon size={14} /> : <PencilIcon size={14} />}
        </IconButton>
        </div>
      </div>
      {isEditing ? (
        <textarea
          ref={textRef}
          data-tour={`${tour}-text`}
          value={draft}
          class="input w-full font-mono text-xs resize-none"
          rows={12}
          onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
          // Besides `selectionchange`, which not every engine fires for a
          // textarea's own selection.
          onSelect={readSel}
          onKeyUp={readSel}
          onMouseUp={readSel}
          onTouchEnd={readSel}
          onBlur={(e) => {
            const val = (e.target as HTMLTextAreaElement).value;
            setDraft(val);
            onSave(val);
          }}
        />
      ) : draft.trim() ? (
        <RenderedNotes text={draft} />
      ) : null}
    </div>
  );
}
