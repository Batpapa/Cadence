import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../services/i18nService';
import { PRESSABLE } from './pressable';
import { NO_AUTOFILL } from './noAutofill';

/** The name of a card, a deck, a folder, at the top of its page: a click makes
 *  it a field; Enter or leaving it saves, Escape cancels. `onSave` is told a
 *  new name only — neither an empty one nor the same. */
export function InlineTitle({ value, onSave, onEditing }: {
  value: string;
  onSave: (name: string) => void;
  /** For a header that lays itself out around the title. */
  onEditing?: (editing: boolean) => void;
}) {
  const [editing, setEditingState] = useState(false);
  const [draft, setDraft] = useState('');
  const setEditing = (on: boolean) => { setEditingState(on); onEditing?.(on); };
  const ref = useRef<HTMLInputElement>(null);
  // Not `autoFocus`: browsers honour it only once per page load, so from the
  // second rename on the field opened without the focus (measured 2026-12-18).
  useLayoutEffect(() => {
    if (editing && ref.current) {
      ref.current.focus({ preventScroll: true });
      ref.current.select();
    }
  }, [editing]);
  // Escape ends the edit by removing the field, and Chrome blurs a field as it
  // is removed: the blur, which saves, then saved what Escape was cancelling
  // (measured 2026-12-18, Chrome 159). Set by Escape, read once by that blur;
  // cleared when an edit starts, for a browser that does not blur it.
  const escaped = useRef(false);

  if (!editing) {
    return (
      <h1
        class="text-xl font-semibold text-primary cursor-text hover:text-accent transition-colors"
        title={t('common.clickToRename')}
        onClick={() => { escaped.current = false; setDraft(value); setEditing(true); }}
      >
        <span {...PRESSABLE}>{value}</span>
      </h1>
    );
  }
  return (
    <input
      autocomplete={NO_AUTOFILL}
      ref={ref}
      type="text"
      aria-label={t('fileViewer.rename')}
      value={draft}
      class="text-xl font-semibold bg-transparent border-b border-accent outline-none text-primary w-full"
      onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
      onBlur={() => {
        if (escaped.current) { escaped.current = false; return; }
        const name = draft.trim();
        if (name && name !== value) onSave(name);
        setEditing(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter')  (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') { escaped.current = true; setEditing(false); }
      }}
    />
  );
}
