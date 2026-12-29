import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { AppContext } from '../types';
import { t } from '../services/i18nService';
import { scoreMatch, scoreWithAliases, NO_SCORE_MATCH } from '../services/nameSearch';
import { registerOverlay } from './overlayStack';
import { tagDisplay } from '../services/tagGroups';
import { getZoom } from '../services/zoomService';
import { MODAL_BACKDROP, useBackdropClose, useDialogFrame } from './modal';
import { SearchIcon } from './icons';
import { NO_AUTOFILL } from './noAutofill';

// ── Types ─────────────────────────────────────────────────────────────────────

type PaletteItem = {
  label: string;
  sublabel?: string;
  kind: 'card' | 'deck' | 'folder';
  /** scoreMatch's scale — a card's counts its aliases too. */
  score: number;
  /** Set when an alias, not the label, is what matched. */
  viaAlias?: boolean;
  onSelect: (ctx: AppContext) => void;
};

// ── Search ────────────────────────────────────────────────────────────────────

/** Rows drawn. One letter used to draw every card that has it — 1451 rows with
 *  1500 cards — and again at every arrow and every row the mouse passed over
 *  (2026-12-28). They are sorted best first, cards, decks and folders together,
 *  so what is left out is found by typing one more letter. */
const MAX_RESULTS = 50;

function buildItems(ctx: AppContext, query: string): PaletteItem[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];

  const items: PaletteItem[] = [];

  for (const card of Object.values(ctx.user.cards)) {
    const m = scoreWithAliases(card.name, card.aliases, q);
    if (m.score < NO_SCORE_MATCH) items.push({
      label: card.name,
      // The alias that found it says more than the tags, when there is one.
      sublabel: m.via !== undefined ? t('search.viaAlias', { alias: m.via }) : card.tags?.map(tagDisplay).join(', ') || undefined,
      kind: 'card',
      score: m.score,
      viaAlias: m.via !== undefined,
      onSelect: (c) => c.navigate({ view: 'card', cardId: card.id }),
    });
  }

  for (const deck of Object.values(ctx.user.decks)) {
    const deckScore = scoreMatch(deck.name, q);
    if (deckScore < NO_SCORE_MATCH) items.push({
      label: deck.name,
      score: deckScore,
      sublabel: t(deck.entries.length !== 1 ? 'commandPalette.deckCountPlural' : 'commandPalette.deckCount', { count: deck.entries.length }),
      kind: 'deck',
      onSelect: (c) => c.navigate({ view: 'deck', deckId: deck.id }),
    });
  }

  for (const folder of Object.values(ctx.user.folders)) {
    const folderScore = scoreMatch(folder.name, q);
    if (folderScore < NO_SCORE_MATCH) items.push({
      label: folder.name,
      score: folderScore,
      kind: 'folder',
      onSelect: (c) => c.navigate({ view: 'folder', folderId: folder.id }),
    });
  }

  items.sort((a, b) =>
    a.score - b.score || Number(!!a.viaAlias) - Number(!!b.viaAlias) || a.label.localeCompare(b.label)
  );

  return items;
}

// ── Kind badge ────────────────────────────────────────────────────────────────
// The word says the kind. A deck was in the success green, which means "it
// went well" everywhere else (UI charter, 2026-11-11): neutral now.

const KIND_STYLE: Record<PaletteItem['kind'], string> = {
  card:   'bg-accent/10 text-accent',
  deck:   'bg-surface text-muted',
  folder: 'bg-elevated text-muted',
};

// ── Palette UI ────────────────────────────────────────────────────────────────
// Single-instance, signal-backed (same idea as modal.tsx's modalStack): open
// state lives outside any one Preact tree since showCommandPalette() is
// called imperatively both from header.tsx's search button (already Preact)
// and from the global Ctrl/Cmd+K listener below (not tied to any component).

const activeGetCtx = signal<(() => AppContext) | null>(null);

export function showCommandPalette(getCtx: () => AppContext): void {
  if (activeGetCtx.value) return;
  activeGetCtx.value = getCtx;
  _unregister = registerOverlay(closePalette);
}

/** Registration held here rather than in the component: the palette is
 *  opened and closed by a signal, so its lifetime is these two functions. */
let _unregister: () => void = () => {};

function closePalette(): void {
  _unregister();
  _unregister = () => {};
  activeGetCtx.value = null;
}

function CommandPalette({ getCtx }: { getCtx: () => AppContext }) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Before the field takes the focus, below: what had it gets it back.
  const frame = useDialogFrame(overlayRef, dialogRef, t('commandPalette.placeholder'));

  // Cut here rather than where the rows are drawn: the arrows and Enter stop
  // where the list does.
  const { items, more } = useMemo(() => {
    const all = buildItems(getCtx(), query);
    return { items: all.slice(0, MAX_RESULTS), more: Math.max(0, all.length - MAX_RESULTS) };
  }, [query, getCtx]);

  // Focused on a phone too, unlike the app's other fields (focusIfDesktop):
  // there the keyboard is held back because it can cover the very window it
  // opened for, but this one hangs from the top of the screen, and a search
  // opened to type into is no search until the keyboard is up (2026-10-08,
  // group feedback). Synchronous, while the tap that opened it still counts as
  // the user's: a keyboard raised by script needs that.
  useLayoutEffect(() => { inputRef.current!.focus({ preventScroll: true }); }, []);

  // The results end where the keyboard begins. Their 18rem fit above it on a
  // tall phone, by a few pixels; on a smaller one the last rows sat under it,
  // out of reach, the list's own scroll stopping at its hidden bottom edge.
  // The visual viewport is what the keyboard shrinks (the layout viewport
  // stays put on Android 15+), and it is measured in the same window pixels as
  // getBoundingClientRect; the max-height is written in layout pixels, hence
  // the zoom (see zoomService).
  const [listMax, setListMax] = useState<number | null>(null);
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const list = listRef.current;
    if (!vv || !list) return;
    const fit = () => {
      const room = vv.offsetTop + vv.height - list.getBoundingClientRect().top - 12;
      setListMax(Math.max(96, room) / (getZoom() / 100));
    };
    fit();
    vv.addEventListener('resize', fit);
    return () => vv.removeEventListener('resize', fit);
  }, []);
  useEffect(() => { setActiveIndex(0); }, [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const select = (item: PaletteItem) => { closePalette(); item.onSelect(getCtx()); };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex(i => Math.min(i + 1, items.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex(i => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); const item = items[activeIndex]; if (item) select(item); }
    // Escape is not here: the palette is a registered overlay and main.ts's
    // single listener closes it, in the right order relative to anything it
    // may have opened.
  };

  const backdrop = useBackdropClose(closePalette);

  return (
    <div
      ref={overlayRef}
      class={`fixed inset-0 z-[100] flex items-start justify-center pt-[15vh] ${MODAL_BACKDROP}`}
      {...backdrop}
    >
      <div ref={dialogRef} {...frame} class="bg-elevated border border-border rounded-xl shadow-2xl w-full max-w-lg mx-4 overflow-hidden flex flex-col">
        <div class="flex items-center gap-3 px-4 py-3 border-b border-border">
          <span class="text-dim shrink-0 flex"><SearchIcon size={16} /></span>
          <input
            autocomplete={NO_AUTOFILL}
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label={t('commandPalette.placeholder')}
            aria-expanded={items.length > 0}
            aria-controls="palette-rows"
            aria-activedescendant={items.length > 0 ? `palette-row-${activeIndex}` : undefined}
            placeholder={t('commandPalette.placeholder')}
            class="flex-1 bg-transparent outline-none text-sm text-primary placeholder-dim"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={onKeyDown}
          />
          <span class="text-2xs text-dim font-mono shrink-0 [@media(pointer:coarse)]:hidden">Esc</span>
        </div>

        <div ref={listRef} id="palette-rows" role="listbox" class="max-h-72 overflow-y-auto py-1" style={listMax !== null ? { maxHeight: `min(18rem, ${listMax}px)` } : undefined}>
          {!query.trim() ? (
            <p class="text-xs text-dim text-center py-6">{t('commandPalette.typeToSearch')}</p>
          ) : items.length === 0 ? (
            <p class="text-xs text-dim text-center py-6">{t('commandPalette.noResults')}</p>
          ) : (
            items.map((item, i) => (
              <div
                key={i}
                data-index={i}
                id={`palette-row-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                class={`flex items-center gap-3 px-4 py-2.5 cursor-pointer transition-colors ${i === activeIndex ? 'bg-accent/10' : 'hover:bg-bg'}`}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => select(item)}
              >
                <span class={`text-2xs font-medium px-1.5 py-0.5 rounded ${KIND_STYLE[item.kind]} shrink-0 w-12 text-center`}>
                  {t(`commandPalette.kind.${item.kind}`)}
                </span>
                <div class="flex-1 min-w-0">
                  <span class="text-sm text-primary block name-wrap">{item.label}</span>
                  {item.sublabel && <span class="text-xs text-dim truncate block">{item.sublabel}</span>}
                </div>
              </div>
            ))
          )}
          {more > 0 && (
            <p class="text-xs text-dim text-center px-4 py-2">{t(more === 1 ? 'commandPalette.more' : 'commandPalette.morePlural', { count: more })}</p>
          )}
        </div>
      </div>
    </div>
  );
}

/** Mount once in AppRoot (not UserSelector — the palette is only reachable
 *  once a user is logged in). Renders nothing while closed. */
export function CommandPaletteHost() {
  const getCtx = activeGetCtx.value;
  if (!getCtx) return null;
  return createPortal(<CommandPalette getCtx={getCtx} />, document.body);
}

// ── Global shortcut registration ──────────────────────────────────────────────

export function registerCommandPalette(getCtx: () => AppContext): void {
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      showCommandPalette(getCtx);
    }
  });
}
