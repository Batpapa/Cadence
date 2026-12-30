import { signal } from '@preact/signals';
import { t } from '../services/i18nService';
import { carryPosition, transposePassage, type PassageEdit } from '../services/abcTransposeSelection';
import { MinusIcon, PlusIcon, TransposeIcon } from './icons';
import type { ViewerTool } from './viewerShared';

// ── The editor's "Transpose the selection" (2026-12-29, the user) ────────────
// A tool of every score's editor, the transcriber's included: − and +, a
// semitone a press, on the passage selected in the text — nothing selected,
// the whole tune, as the score editors do. No key is named: a passage has
// none of its own (the user). Each press is an edit of the text like one
// typed: drawn, saved and undone (Ctrl+Z) as such. What the notes become is
// abcTransposeSelection.ts's.

export interface TransposeTool {
  tool: ViewerTool;
  /** Whether the text is being rewritten by a press, not typed. */
  writing: () => boolean;
  /** The passage lit in the text while the tool is on. */
  passage: () => [number, number] | null;
  /** Where the positions of one text go in the other, when presses alone — or
   *  Ctrl+Z on them, the tool closed or not — lead from the one to the other:
   *  the notes are the same ones, and what is set on them stays on them. Null
   *  for any other edit. */
  follow: (before: string, after: string) => ((x: number) => number) | null;
}

type Carry = (x: number) => number;
/** From one text to another: back through the edits of `from`, the last one
 *  first, then on through those of `to`. */
const carryBy = (from: PassageEdit[][], to: PassageEdit[][]): Carry => x =>
  to.reduce((at, edits) => carryPosition(at, edits), from.reduceRight((at, edits) => carryPosition(at, edits, true), x));

/** `box` the editor's text and `xLine` its version's `X:` line, asked at each
 *  press; `repaint` draws the text's marks again. */
export function transposeTool(box: () => HTMLTextAreaElement, xLine: () => string, repaint: () => void): TransposeTool {
  /** What the line says: where a press acts, or why the last one did not. */
  const said = signal<'' | '.whole' | '.empty' | '.failed'>('');
  let end: (() => void) | null = null;
  let writing = false;
  /** The text and the selection as the tool found them: what Cancel gives
   *  back. */
  let found = { text: '', from: 0, to: 0 };
  /** The presses on one passage, always made from its text as it was: going
   *  up then down gives back what was written, sign for sign. `shown` is what
   *  the last one left — anything else in the box, and it is a new passage. */
  let run: {
    text: string; from: number; to: number; steps: number; edits: PassageEdit[];
    /** How far past `steps` a press asked for what cannot be written: the
     *  next one the same way goes on from there. */
    missed: number;
    shown: { text: string; from: number; to: number };
  } | null = null;
  /** The runs before it, since the tool was started. */
  let past: PassageEdit[][] = [];
  /** Every text written, in order, and the way to each from the one before it
   *  — null where something else was typed in between. */
  let trail: { text: string; way: { on: Carry; back: Carry } | null }[] = [];
  const onTrail = (text: string) => trail.map(t => t.text).lastIndexOf(text);
  /** The tool's line, whose buttons may have the focus. */
  let line: HTMLElement | null = null;

  const now = () => ({ text: box().value, from: box().selectionStart, to: box().selectionEnd });
  const goesOn = (at: ReturnType<typeof now>): boolean => {
    if (!run || run.shown.text !== at.text) return false;
    // The whole tune: wherever the caret is.
    return run.to > run.from ? run.shown.from === at.from && run.shown.to === at.to : at.from === at.to;
  };
  const look = (): void => {
    said.value = box().selectionEnd > box().selectionStart ? '' : '.whole';
    repaint();
  };

  /** The box given a new text as if it were typed: only what differs, through
   *  the browser's own editing where it takes it, which keeps Ctrl+Z. */
  const write = (text: string, from: number, to: number, way: { on: Carry; back: Carry }): void => {
    const el = box();
    const focused = document.activeElement;
    const was = el.value;
    const { scrollTop } = el;
    if (was !== text) {
      const least = Math.min(was.length, text.length);
      let head = 0, tail = 0;
      while (head < least && was[head] === text[head]) head++;
      while (tail < least - head && was[was.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
      const part = text.slice(head, text.length - tail);
      // Undone, then pressed again: what was undone is gone, as in the browser.
      const here = onTrail(was);
      trail = here < 0 ? [...trail, { text: was, way: null }] : trail.slice(0, here + 1);
      trail.push({ text, way });
      writing = true;
      try {
        // Focused where there is no keyboard to bring up over half the screen.
        if (window.matchMedia('(pointer: fine)').matches) el.focus({ preventScroll: true });
        if (document.activeElement === el && typeof document.execCommand === 'function') {
          el.setSelectionRange(head, was.length - tail);
          document.execCommand(part ? 'insertText' : 'delete', false, part);
        }
        if (el.value !== text) {
          el.value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } finally { writing = false; }
    }
    el.setSelectionRange(from, to);
    el.scrollTop = scrollTop;
    // A press made with the keyboard: the next one must find the button
    // again, not type over the passage.
    if (line?.contains(focused)) (focused as HTMLElement).focus({ preventScroll: true });
    repaint();
  };

  // One press after the other: a quick second one starts from the first's.
  let last: Promise<void> = Promise.resolve();
  const press = (by: number): void => { last = last.then(() => step(by)); };
  const step = async (by: number): Promise<void> => {
    if (!end) return;
    const at = now();
    if (!goesOn(at)) {
      if (run) past.push(run.edits);
      run = { ...at, steps: 0, edits: [], missed: 0, shown: at };
    }
    const { text, from, to, edits } = run!;
    const steps = run!.steps + (run!.missed * by > 0 ? run!.missed : 0) + by;
    const out = await transposePassage(text, xLine(), from, to, steps);
    // Closed, or written in, meanwhile.
    if (!end || box().value !== at.text) return;
    if (!out.moved) {
      said.value = out.empty ? '.empty' : '.failed';
      if (!out.empty) run!.missed = steps - run!.steps;
      return;
    }
    const way = { on: carryBy([edits], [out.edits]), back: carryBy([out.edits], [edits]) };
    // The whole tune: the caret, wherever it has gone since, stays on its note.
    if (to > from) write(out.text, out.from, out.to, way);
    else write(out.text, way.on(at.from), way.on(at.from), way);
    run = { text, from, to, steps, edits: out.edits, missed: 0, shown: now() };
    look();
  };

  /** The text as the tool found it, given back. */
  const cancel = (): void => {
    const done = run ? [...past, run.edits] : past;
    write(found.text, found.from, found.to, { on: carryBy(done, []), back: carryBy([], done) });
    end?.();
  };

  // Typed in (or undone) while it is on: the writer has gone on, and Cancel
  // must not take their work back.
  const typed = (): void => { if (!writing) end?.(); };
  const selected = (): void => { if (document.activeElement === box()) look(); };
  const close = (): void => {
    end = null;
    run = null;
    past = [];
    box().removeEventListener('input', typed);
    document.removeEventListener('selectionchange', selected);
    repaint();
  };

  function Line() {
    const step1 = 'btn-outline w-9 h-9 p-0 rounded-full flex items-center justify-center shrink-0';
    // Not taking the focus: the selection stays lit in the text.
    const keep = (e: Event) => e.preventDefault();
    return (
      <div ref={(el) => { line = el; }} class="flex items-center gap-2 rounded-lg border border-accent/40 bg-accent/10 px-3 py-1 text-sm text-primary">
        <span class="flex text-accent shrink-0"><TransposeIcon size={16} /></span>
        <span class="flex-1 min-w-0" role="status">{t(`fileViewer.abc.transposeSelection${said.value}`)}</span>
        <button type="button" class={step1} title={t('fileViewer.abc.transposeDown')} aria-label={t('fileViewer.abc.transposeDown')} onMouseDown={keep} onClick={() => press(-1)}><MinusIcon size={14} /></button>
        <button type="button" class={step1} title={t('fileViewer.abc.transposeUp')} aria-label={t('fileViewer.abc.transposeUp')} onMouseDown={keep} onClick={() => press(1)}><PlusIcon size={14} /></button>
        <button type="button" class="btn-ghost text-xs shrink-0" onClick={cancel}>{t('common.cancel')}</button>
        <button type="button" class="btn-primary text-xs shrink-0" onClick={() => end?.()}>{t('fileViewer.abc.transposeSelection.done')}</button>
      </div>
    );
  }

  return {
    tool: {
      id: 'transpose',
      label: t('fileViewer.abc.transposeSelection'),
      icon: TransposeIcon,
      line: Line,
      start: (done) => {
        end = () => { close(); done(); };
        found = now();
        box().addEventListener('input', typed);
        document.addEventListener('selectionchange', selected);
        look();
      },
      // Left by the button, by another face or with the viewer: what was
      // moved is kept, as what is typed is.
      stop: close,
    },
    writing: () => writing,
    follow: (before, after) => {
      const a = onTrail(before), b = onTrail(after);
      if (a < 0 || b < 0) return null;
      const ways = trail.slice(Math.min(a, b) + 1, Math.max(a, b) + 1).map(t => t.way);
      if (ways.includes(null)) return null;
      return a < b
        ? x => ways.reduce((at, way) => way!.on(at), x)
        : x => ways.reduceRight((at, way) => way!.back(at), x);
    },
    passage: () => {
      const { from, to } = now();
      return end && to > from ? [from, to] : null;
    },
  };
}
