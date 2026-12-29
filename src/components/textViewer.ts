import { focusIfDesktop } from '../services/device';
import { renderMarkdown, plainNotes } from './markdown';
import { t } from '../services/i18nService';
import { decodeAbc } from '../services/abcService';
import { askUnsavedChanges } from './modal';
import type { FileEntry } from '../types';
import type { ViewerContext } from './viewerShared';
import { selectionIsHidden, toggleSpoiler } from './spoilerToggle';
import { h, render } from 'preact';
import { EyeIcon, EyeOffIcon, PencilIcon } from './icons';
import { capToWindow, fitTextarea } from './fitTextarea';

// ── A text attachment in the file viewer: a note, markdown or plain ──────────

function isMarkdown(entry: FileEntry): boolean {
  return entry.mimeType === 'text/markdown' || entry.name.endsWith('.md');
}

export function mountTextViewer(ctx: ViewerContext): void {
  const { entry, body, save } = ctx;
  body.classList.replace('items-center', 'items-start');
  // Reassigned by a save, which is what the box is compared against to know
  // whether there is anything left to write.
  let text = decodeAbc(entry);
  const markdown = isMarkdown(entry);

  const container = document.createElement('div');
  container.className = 'w-full space-y-3';
  body.appendChild(container);

  const rendered = document.createElement('div');
  rendered.className = 'markdown text-sm leading-relaxed w-full';
  // Single line breaks kept, as a card's notes always drew them: a note is
  // written like a message, not like a document (2026-12-15, notes became
  // text attachments — services/notes.ts).
  const paint = () => {
    renderMarkdown(text, { breaks: true }).then(html => {
      rendered.innerHTML = html;
      rendered.querySelectorAll('a').forEach(a => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    }).catch(() => { rendered.replaceChildren(plainNotes(text)); });
  };

  if (!save) {
    // Read-only — study, a shared session's preview: exactly what this was
    // before editing existed. A page to read, or the text as it is written.
    if (markdown) {
      paint();
      container.appendChild(rendered);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'text-xs font-mono text-primary/90 whitespace-pre-wrap break-all w-full';
      pre.textContent = text;
      container.appendChild(pre);
    }
  } else {
    // ── Editable ──
    // Two states, exactly as an analysis's notes (session/ui/
    // AnalysisNotesModal.tsx, the user's call of 2026-10-15, followed here on
    // 2026-12-15): the text — what a note is FOR — and « Modifier »; then the
    // box, with « Annuler » back to the text as saved and « Enregistrer »,
    // which goes back to it too. Buttons at the bottom, as every dialog's.
    // Closing with changes asks. The same for markdown and plain text. A blank
    // page (a note just added) opens straight on the box.
    const textarea = document.createElement('textarea');
    // As tall as its text, within a share of the window (fitTextarea.ts).
    textarea.className = 'w-full min-h-[7rem] font-mono text-xs p-3 border border-border rounded-lg bg-bg text-primary resize-none outline-none focus:border-accent';
    textarea.spellcheck = false;
    textarea.value = text;

    const pre = document.createElement('pre');
    pre.className = 'text-sm text-primary/90 whitespace-pre-wrap break-words w-full font-sans';
    const shown = markdown ? rendered : pre;
    const show = () => { if (markdown) paint(); else pre.textContent = text; };

    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const emptyText = document.createElement('p');
    emptyText.textContent = t('notes.empty');
    empty.appendChild(emptyText);

    const viewBar = document.createElement('div');
    viewBar.className = 'flex justify-end w-full';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-ghost text-xs inline-flex items-center gap-1.5';
    render(h('span', { class: 'inline-flex items-center gap-1.5' }, h(PencilIcon, { size: 12 }), t('common.edit')), editBtn);
    editBtn.setAttribute('aria-label', t('notes.edit'));
    viewBar.appendChild(editBtn);

    const bar = document.createElement('div');
    bar.className = 'flex items-center justify-end gap-2 w-full';
    const saveStatus = document.createElement('span');
    saveStatus.className = 'text-xs text-dim';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-ghost text-xs';
    cancelBtn.textContent = t('common.cancel');
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn-primary text-xs';
    saveBtn.textContent = t('common.save');
    saveBtn.setAttribute('aria-label', t('notes.save'));
    bar.append(saveStatus, cancelBtn, saveBtn);

    // The hidden-text button (spoilerToggle.ts), which a card's notes had in
    // place (2026-12-06): there while text is selected, saying which way it
    // goes. Markdown only — `||…||` is markdown's, in Cadence.
    if (markdown) {
      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'btn-ghost px-2 py-1 inline-flex items-center gap-1 text-xs leading-none whitespace-nowrap mr-auto';
      hideBtn.style.display = 'none';
      const readSel = () => {
        const { selectionStart: x, selectionEnd: y } = textarea;
        if (document.activeElement !== textarea || x === y) { hideBtn.style.display = 'none'; return; }
        const hidden = selectionIsHidden(textarea.value, x, y);
        // The same eye the notes' button wore in place.
        render(h('span', { class: 'inline-flex items-center gap-1' },
          h(hidden ? EyeIcon : EyeOffIcon, { size: 14 }), t(hidden ? 'notes.show' : 'notes.hide')), hideBtn);
        hideBtn.title = t(hidden ? 'notes.showTitle' : 'notes.hideTitle');
        hideBtn.style.display = '';
      };
      // Kept from taking the focus: the selection it acts on is the
      // textarea's, and on a phone a tap that blurs it would end the
      // selection before the click arrives.
      hideBtn.addEventListener('pointerdown', e => e.preventDefault());
      hideBtn.addEventListener('mousedown', e => e.preventDefault());
      // One insertion, so a single undo takes it back; a browser refusing
      // `insertText` gets the new text set instead.
      hideBtn.onclick = () => {
        const edit = toggleSpoiler(textarea.value, textarea.selectionStart, textarea.selectionEnd);
        if (!edit) return;
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(edit.from, edit.to);
        if (!document.execCommand('insertText', false, edit.insert)) {
          textarea.value = textarea.value.slice(0, edit.from) + edit.insert + textarea.value.slice(edit.to);
          textarea.dispatchEvent(new Event('input'));
        }
        textarea.setSelectionRange(edit.selStart, edit.selEnd);
        readSel();
      };
      for (const ev of ['select', 'keyup', 'mouseup', 'touchend', 'blur']) textarea.addEventListener(ev, readSel);
      // `selectionchange` too, which some engines fire alone for a textarea's
      // selection — removed once the viewer is gone.
      const onSelChange = () => { if (!textarea.isConnected) document.removeEventListener('selectionchange', onSelChange); else readSel(); };
      document.addEventListener('selectionchange', onSelChange);
      bar.prepend(hideBtn);
    }

    // Greyed while there is nothing new to write, as an analysis's.
    // Full screen (fileViewer.ts), the box may grow further before it scrolls.
    let fullScreen = false;
    ctx.hooks.onExpanded = (expanded) => {
      fullScreen = expanded;
      capToWindow(shown, fullScreen);
      if (textarea.style.display !== 'none') fitTextarea(textarea, fullScreen);
    };
    // The text shown scrolls on its own, « Modifier » always in view under it.
    capToWindow(shown);
    textarea.addEventListener('input', () => { saveBtn.disabled = textarea.value === text; saveStatus.textContent = ''; fitTextarea(textarea, fullScreen); });

    /** Saves what the box holds; true once it is written. */
    const saveText = async (): Promise<boolean> => {
      const next = textarea.value;
      saveBtn.disabled = true;
      // Awaited, then applied: a save may ask something first and be
      // refused (PreviewSaveResult's `false`).
      const outcome = await save(next);
      if (outcome === 'failed') { saveStatus.textContent = t('fileViewer.saveFailed'); saveBtn.disabled = false; return false; }
      if (outcome === 'refused') { saveBtn.disabled = textarea.value === text; return false; }
      text = next;
      return true;
    };

    const setEditing = (on: boolean) => {
      shown.style.display = on || !text.trim() ? 'none' : '';
      empty.style.display = !on && !text.trim() ? '' : 'none';
      viewBar.style.display = on ? 'none' : 'flex';
      textarea.style.display = on ? 'block' : 'none';
      bar.style.display = on ? 'flex' : 'none';
      // Back to the text as it was — only when there IS one: an empty
      // note has nothing to go back to, the ✕ closes it.
      cancelBtn.style.display = text.trim() ? '' : 'none';
      saveBtn.disabled = textarea.value === text;
      saveStatus.textContent = '';
      if (on) { fitTextarea(textarea, fullScreen); focusIfDesktop(textarea); } else show();
    };
    editBtn.onclick = () => setEditing(true);
    cancelBtn.onclick = () => { textarea.value = text; setEditing(false); };
    saveBtn.onclick = () => { void saveText().then(done => { if (done) setEditing(false); }); };
    ctx.hooks.guardClose = (dismiss) => {
      if (textarea.value === text) return false;
      askUnsavedChanges({ message: t('unsaved.message.text'), save: saveText, discard: () => { textarea.value = text; }, proceed: dismiss });
      return true;
    };

    container.append(shown, empty, viewBar, textarea, bar);
    setEditing(text.trim() === '');
  }
}
