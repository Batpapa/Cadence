import { render } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { t } from '../services/i18nService';
import { useContextMenu } from './contextMenu';
import { WrenchIcon } from './icons';
import type { ViewerTool } from './viewerShared';

// ── The editor's tools (2026-11-28) ──────────────────────────────────────────
// A wrench in the editor's box (abcViewer.ts, beside the versions and Save) —
// the wrench of a card's broken link repaired (attachmentList.tsx): it opens
// the list of the tools the page offers (PreviewModalOpts.tools), as the ⋯
// menus do. One runs at a time: its own icon then stands in the wrench's
// place, lit, and a tap on it stops it (the user's design).

/** What the viewer holds of the button: to stop the tool running (the
 *  editor's face left, the viewer closed) and to start one by its id. */
export interface ToolsControl {
  stop: () => void;
  start: (id: string) => void;
}

function ToolsButton({ tools, control, onRunning }: { tools: ViewerTool[]; control: ToolsControl; onRunning: (tool: ViewerTool | null) => void }) {
  // The tool running in a ref, the source of truth: a tool may end within its
  // own start (asked first, then nothing to run yet), before a render.
  const running = useRef<ViewerTool | null>(null);
  const [, redraw] = useState(0);
  const set = (tool: ViewerTool | null) => { running.current = tool; redraw(n => n + 1); onRunning(tool); };
  const begin = (tool: ViewerTool) => {
    if (running.current) return;
    set(tool);
    tool.start(() => { if (running.current === tool) set(null); });
  };
  const stop = () => {
    const tool = running.current;
    if (!tool) return;
    set(null);
    tool.stop();
  };
  control.stop = stop;
  control.start = (id) => { const tool = tools.find(x => x.id === id); if (tool) begin(tool); };
  const menu = useContextMenu(tools.map(tool => {
    const Icon = tool.icon;
    return { label: tool.label, icon: <Icon size={14} />, onClick: () => begin(tool) };
  }));
  const on = running.current;
  const Icon = on?.icon ?? WrenchIcon;
  const label = on ? t('fileViewer.abc.tools.stop', { tool: on.label }) : t('fileViewer.abc.tools');
  return (
    <>
      <button
        type="button"
        // lit as a toggle is (icon-btn-on), not as the face tab beside it
        class={`abc-tool-btn ${on ? 'icon-btn-on ring-1 ring-accent/50' : 'text-muted hover:text-primary hover:bg-elevated'}`}
        title={label}
        aria-label={label}
        aria-pressed={!!on}
        aria-haspopup={on ? undefined : 'menu'}
        data-tour="abc-tools"
        onClick={(e) => {
          if (on) { stop(); return; }
          // from the keyboard (Enter, Space) the pointer says nothing: under the button
          if (e.detail === 0) { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); menu.open(r.left, r.bottom); }
          else menu.open(e.clientX, e.clientY);
        }}
      >
        <Icon size={14} />
      </button>
      {menu.menu}
    </>
  );
}

/** The wrench, drawn into `holder`; `control` filled to drive it;
 *  `onRunning` told which tool runs (null: none), for its hint. Unmounted by
 *  `render(null, holder)`. */
export function mountToolsButton(holder: HTMLElement, tools: ViewerTool[], control: ToolsControl, onRunning: (tool: ViewerTool | null) => void): void {
  render(<ToolsButton tools={tools} control={control} onRunning={onRunning} />, holder);
}

/** The line under the row of tools while one runs: its icon, what to do, and
 *  the way out (on a phone there is no Escape, and the lit button is far). */
export function ToolHint({ tool, onStop }: { tool: ViewerTool; onStop: () => void }) {
  const Icon = tool.icon;
  return (
    <div class="flex items-center gap-2 rounded-lg border border-accent/40 bg-accent/10 px-3 py-1 text-sm text-primary" role="status">
      <span class="flex text-accent shrink-0"><Icon size={16} /></span>
      <span class="flex-1 min-w-0">{tool.hint}</span>
      <button type="button" class="btn-ghost text-xs shrink-0" onClick={onStop}>{t('common.cancel')}</button>
    </div>
  );
}
