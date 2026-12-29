// The lookup field and its suggestion list, shared by the two tune imports
// (theSessionImport.tsx, irishTuneInfoImport.tsx). Each file used to keep its
// own copy, and the copies had started to drift (the walkthrough marker below
// was on one list only). Their tab bars are the shared `Segmented` now.
import { useEffect, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { ComponentChild, RefObject } from 'preact';
import { getZoom } from '../services/zoomService';
import { InlineStatus } from './ui';
import { EyeIcon } from './icons';
import { t } from '../services/i18nService';
import { NewerVersionError, updateHeld } from '../services/updateRequired';
import { sessionRecordingSignal } from '../session/sessionStore';
import { updateReady, applyUpdate } from '../services/updateService';
import { saveThenLeave } from './leaveSafely';
import { NO_AUTOFILL } from './noAutofill';

/** The status line under an import says how it went: an error is red and
 *  marked, a finished import is marked done. Both used to be the same grey
 *  line as "Fetching…". Progress and neutral outcomes stay plain text. */
export const errorLine = (msg: string): ComponentChild => <InlineStatus tone="error">{msg}</InlineStatus>;
export const successLine = (msg: ComponentChild): ComponentChild => <InlineStatus tone="success">{msg}</InlineStatus>;

/** A failed import's line: `describe`'s words — except for a file from a newer
 *  Cadence (services/updateRequired.ts), refused with its reason, and the way
 *  out when the update is already on the device. `share`: the package came by
 *  a share key, not as a file. */
export function failureLine(e: unknown, describe: (e: unknown) => string, share = false): ComponentChild {
  if (!(e instanceof NewerVersionError)) return errorLine(describe(e));
  return <NewerVersionLine share={share} />;
}

function NewerVersionLine({ share }: { share: boolean }) {
  return (
    <span class="flex flex-col items-start gap-1.5">
      {errorLine(t(share ? 'updateRequired.newerShare' : 'updateRequired.newerFile'))}
      {/* Not while a recording or a take would be lost to the reload (the
          header's pill leaves out the analyser's recordings likewise). */}
      {updateReady.value && !sessionRecordingSignal.value && !updateHeld.value && (
        <button class="btn-primary text-xs" onClick={() => { void saveThenLeave(t('saveFailure.leave.update'), applyUpdate); }}>{t('update.button')}</button>
      )}
    </span>
  );
}

/** A field drawn as `.input`, with an inline right-side info span (what the
 *  typed text resolves to), wired to a floating <SuggestDropdown>. The frame
 *  is the `.input`, not the <input> inside it, so the info sits within it. */
export function InputRow({ placeholder, value, onInput, info, eye, inputRef, title, onKeyDown, onFocus, onBlur, maxLength, disabled }: {
  placeholder: string;
  value: string;
  onInput: (v: string) => void;
  info: string;
  /** The page of what the field holds, once it holds ONE found thing: the
   *  suggestions' eye, kept in the field after the pick — and the only one an
   *  id typed gets, which no list shows (the user, 2026-12-19). */
  eye?: { url: string; site: string } | null;
  inputRef: RefObject<HTMLInputElement>;
  title?: string;
  onKeyDown?: (e: KeyboardEvent) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  maxLength?: number;
  disabled?: boolean;
}) {
  return (
    <div class="input flex-1 relative flex items-center focus-within:border-accent overflow-hidden" title={title}>
      <input
        autocomplete={NO_AUTOFILL}
        ref={inputRef}
        type="text"
        class="flex-1 min-w-0 bg-transparent outline-none text-sm text-primary placeholder:text-dim"
        placeholder={placeholder}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        onInput={(e) => onInput((e.target as HTMLInputElement).value)}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
        onPaste={(e) => {
          // Pasting a newline-separated list into a single-line input drops
          // the newlines on some browsers — normalize to ';' before it hits onInput.
          const text = e.clipboardData?.getData('text');
          if (!text || !/[\r\n]/.test(text)) return;
          e.preventDefault();
          const el = e.target as HTMLInputElement;
          const cleaned = text.replace(/[\r\n]+/g, ';');
          const start = el.selectionStart ?? el.value.length;
          const end = el.selectionEnd ?? el.value.length;
          const next = el.value.slice(0, start) + cleaned + el.value.slice(end);
          onInput(next);
        }}
      />
      {eye ? (
        <span class="absolute right-1 top-1/2 -translate-y-1/2 flex items-center bg-bg pl-2">
          {info && <span class="text-xs text-dim pointer-events-none whitespace-nowrap pr-1">{info}</span>}
          <SourceEye url={eye.url} site={eye.site} />
        </span>
      ) : (
        <span class="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-dim bg-bg pl-2 pointer-events-none whitespace-nowrap">{info}</span>
      )}
    </div>
  );
}

/** A batch import's bar, `percent` filled; nothing while none runs. */
export function ImportProgress({ percent }: { percent: number | null }) {
  if (percent === null) return null;
  return (
    <div class="space-y-1">
      <div class="knowledge-bar"><div class="knowledge-fill bg-accent" style={{ width: `${percent}%` }} /></div>
    </div>
  );
}

/** The eye beside a suggestion: its page on its site — a tune's, a member's
 *  tunebook, bookmarks or sets — in a new tab, to check it is the right one
 *  before taking it (B2, the user, 2026-12-06: a link, no preview in Cadence;
 *  the member tabs too, 2026-12-19). A link beside the row's button, never inside
 *  it. Its press keeps the focus in the field — these lists close on the
 *  field's blur, and would take the link away before its click — and picks
 *  nothing: SuggestDropdown picks on the row's mousedown. */
export function SourceEye({ url, site }: { url: string; site: string }) {
  const label = t('sessions.viewOnIndex', { name: site });
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener"
      class="icon-btn"
      title={label}
      aria-label={label}
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onClick={(e) => e.stopPropagation()}
    >
      <EyeIcon size={14} />
    </a>
  );
}

/** Floating suggestion list anchored under an input — position computed at
 *  open-time (and whenever `items` changes), portaled to document.body so it
 *  isn't clipped by the modal's own overflow. Unmounts along with whatever
 *  renders it — no manual cleanup needed. */
export function SuggestDropdown<T>({ anchorRef, items, renderItem, onPick, open, tourFloat = false }: {
  anchorRef: RefObject<HTMLElement>;
  items: T[];
  renderItem: (item: T) => ComponentChild;
  onPick: (item: T) => void;
  open: boolean;
  /** Belongs to a field a walkthrough drives: lifted over its veil and
   *  pickable from it (walkthrough/, styles.css). Only TheSession's lists
   *  are in a walkthrough. */
  tourFloat?: boolean;
}) {
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);

  useEffect(() => {
    if (!open || !anchorRef.current || items.length === 0) { setPos(null); return; }
    const z = getZoom() / 100;
    const rect = anchorRef.current.getBoundingClientRect();
    setPos({ top: (rect.bottom + 4) / z, left: rect.left / z, width: rect.width / z });
    // eslint-disable-next-line
  }, [open, items]);

  if (!open || !pos || items.length === 0) return null;

  return createPortal((
    <div
      data-tour-float={tourFloat ? '' : undefined}
      class="fixed z-[100] bg-elevated border border-border rounded-lg shadow-2xl overflow-y-auto"
      style={{ top: `${pos.top}px`, left: `${pos.left}px`, width: `${pos.width}px`, maxHeight: '220px' }}
    >
      {items.map((item, i) => (
        <div
          key={i}
          class="flex items-center gap-3 px-3 py-2 hover:bg-bg cursor-pointer"
          onMouseDown={(e) => { e.preventDefault(); onPick(item); }}
        >
          {renderItem(item)}
        </div>
      ))}
    </div>
  ), document.body);
}
