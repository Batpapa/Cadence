import type { ComponentChildren, JSX, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { t } from '../services/i18nService';
import { hasLibrary } from '../services/pageMode';
import { generateId } from '../utils';
import { addTouchDragSupport } from './touchDrag';
import { createLongPressHandlers, LONG_PRESS_MS } from './longPress';
import { scoreMatch, NO_SCORE_MATCH } from '../services/nameSearch';
import { promptModal, confirmModal } from './modal';
import { PencilIcon, TrashIcon, FolderIcon, PlusIcon, ChevronDownIcon } from './icons';
import { CustomSelect } from './customSelect';
import { IconButton, EmptyState } from './ui';
import { fromAttrs, originOf } from './navOrigin';
import { leaveDeletedPage, navEntry } from '../store';
import {
  childFolderIds, collectFolderSessionIds, createFolder, deleteFolderTree,
  folderChain, folderOrder, folderPathOf, isFolderDescendant, levelItems, moveFolder, parentFolderOf,
  placeSession, renameFolder, searchItems, selectionContent, type SessionTree, type TreeItem,
} from '../session/sessionTree';

// ── Browsing a module's items, one folder at a time ──────────────────────────
// A file explorer, deliberately: "un système à la Windows". One level on
// screen, folders above items, a breadcrumb to climb back, and a folder that
// looks like an item except for its glyph and its second line. The analyser's
// (session/ui/AnalysisBrowser.tsx) until 2026-11-28, made the Transcription
// module's too ("des dossiers comme pour l'analyse", the user): what is the
// analyser's — its tree, its rows, how a folder's analyses are deleted — is
// handed in (FolderSource). The tree's model is sessionTree.ts, whose
// "session" is any item.
//
// This replaces a tree with everything unfolded in place (2026-09-12), which
// was turned down as too austere for this screen. The MODEL is the same one and
// did not move — sessionTree.ts, untouched — only the way in changed.
//
// A folder is renamed and deleted only from INSIDE it, as asked: the name
// being acted on is then the one you are looking at, never one picked out of a
// list of siblings — and a delete that takes a whole subtree with it is not an
// action to offer from a row you were merely scrolling past.

/** An item as the tree sorts and searches it: `date` an ISO string, or null. */
export interface FolderItem { id: string; name: string; date: string | null }

/** What a module hands the browser: its tree, its rows, its words. */
export interface FolderSource {
  /** The tree as it stands (detached). */
  tree: SessionTree;
  /** Writes it, in one mutate of the user. */
  edit: (fn: (tree: SessionTree) => void) => void;
  /** Deletes these items for good — a folder's, before the folder goes. What
   *  it returns, when anything, runs once the screen has turned round: the
   *  analyser's recordings cleared on Drive, behind a dialog of its own. */
  deleteItems: (ids: string[]) => Promise<(() => Promise<void>) | void>;
  /** An item's glyph, the glyph's tooltip, and its second line. */
  icon: (id: string) => JSX.Element;
  iconTitle: (id: string) => string;
  detail: (id: string) => string;
  /** Its navOrigin key's kind ("analysis", "transcription"). */
  key: string;
  /** "3 analyses": a folder's count of its items. */
  count: (n: number) => string;
  /** The root's empty list, and a search finding nothing. */
  empty: string;
  noResults: string;
  /** Its walkthrough mark on an item row, when it has one. */
  tour?: string;
  /** What a row shows at its right end, folder or item, when anything — the
   *  analyser's count of liked detections (2026-11-28). */
  aside?: (item: TreeItem) => ComponentChildren;
  /** Rows can be selected (see "Selection" below) — the analyser's, since
   *  2026-12-16. Absent: none can, and a touch drag starts as it always did. */
  selectable?: boolean;
  /** What a selection can be done with: the buttons at the end of the
   *  selection bar. `clear` empties the selection, once the action is done. */
  selectionActions?: (picked: TreeItem[], clear: () => void) => ComponentChildren;
}

/** A row's key in the selection: a folder and an item may share an id. */
function keyOf(item: TreeItem): string {
  return `${item.type}:${item.id}`;
}

/** The way out of a folder: the same folder (icons.tsx's FolderIcon), with the
 *  arrow that says which way — a drawing of its own, icons.tsx has none. It
 *  carries no name on purpose — it is not a place, it is a direction. */
function ParentGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      <polyline points="9 14 12 11 15 14" />
      <line x1="12" y1="11" x2="12" y2="18" />
    </svg>
  );
}

// ── Drag & drop ──────────────────────────────────────────────────────────────
// Both kinds move, and only ever INTO something: a sub-folder, or the ".."
// card, meaning "up one level". A level is sorted by date, folders and
// analyses together (sessionTree.ts's levelItems), so there is no place among
// them to drop anything at. Folders could still be reordered by hand among
// their peers until 2026-10-15; they sort by their most recent analysis now.
//
//   over an analysis   · refused, whatever is carried
//   over a folder      · into
//   over the ".." card · into, meaning "up one level"
//
// Plain module variables and direct classList work, not state: dragover fires
// many times a second and all it ever does is move one outline. Same mechanism
// and same CSS class as components/sidebar.tsx (.drop-into in styles.css).
//
// A drag carries a LIST since 2026-12-16: a selected row carries the whole
// selection — moving a selection is dragging it, there is no "Move" button
// (the user) — and any other row, itself alone, as in a file explorer.

let dragItems: TreeItem[] | null = null;
let indicatorEl: HTMLElement | null = null;
/** The rows being carried, dimmed while they are: a signal, every carried
 *  row being drawn by its own Card. */
const carried = signal<ReadonlySet<string>>(new Set());

function clearIndicator(): void {
  indicatorEl?.classList.remove('drop-into');
  indicatorEl = null;
}

function setIndicator(el: HTMLElement): void {
  if (indicatorEl === el) return;
  clearIndicator();
  el.classList.add('drop-into');
  indicatorEl = el;
}

/** What a card is, as a destination.
 *
 *  `up` is the ".." card: its `id` is already the folder to move INTO (the
 *  current folder's own parent, null at the root), so nothing downstream has to
 *  know it is special. */
type DropTarget =
  | { kind: 'session'; id: string }
  | { kind: 'folder'; id: string }
  | { kind: 'up'; id: string | null };

type Drop = (drag: TreeItem[], target: DropTarget) => void;

/** The end of a drag, wherever it ended. */
function endCarry(): void {
  dragItems = null;
  carried.value = new Set();
  clearIndicator();
}

function useCardDrag(ref: RefObject<HTMLElement>, opts: {
  dragItem?: TreeItem;
  /** What dragging this card carries, asked at the start: itself, or the
   *  selection it belongs to. Absent: itself. */
  carry?: () => TreeItem[];
  /** Touch, on a row that can be selected: what holding it does before any
   *  drag (touchDrag.ts's TouchHold). */
  onHold?: () => void;
  target: DropTarget;
  /** Whether this card will take what is being carried — asked by the browser,
   *  which is the only one holding the tree (a folder cannot land inside
   *  itself or inside its own descendant). */
  accepts: (drag: TreeItem[]) => boolean;
  onDrop: Drop;
}): void {
  const { dragItem: mine, target } = opts;
  // Read through refs so the listeners, attached once, never close over a
  // stale handler — the tree they write to changes on every drop.
  const dropRef = useRef(opts.onDrop);
  dropRef.current = opts.onDrop;
  const targetRef = useRef(target);
  targetRef.current = target;
  const acceptsRef = useRef(opts.accepts);
  acceptsRef.current = opts.accepts;
  const carryRef = useRef(opts.carry);
  carryRef.current = opts.carry;
  const holdRef = useRef(opts.onHold);
  holdRef.current = opts.onHold;
  // Whether a hold is wanted is read once: the touch support is attached once
  // per element (touchDrag.ts).
  const holds = !!opts.onHold;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const onDragStart = (e: DragEvent) => {
      if (!mine) return;
      const items = carryRef.current?.() ?? [mine];
      dragItems = items;
      e.dataTransfer?.setData('text/plain', mine.id);
      // Deferred: applying it synchronously makes the browser snapshot a
      // half-transparent card as the drag image.
      setTimeout(() => { if (dragItems === items) carried.value = new Set(items.map(keyOf)); }, 0);
    };
    const onDragOver = (e: DragEvent) => {
      if (!dragItems || !acceptsRef.current(dragItems)) return;
      e.preventDefault();
      e.stopPropagation();
      setIndicator(el);
    };
    const onDragLeave = (e: DragEvent) => {
      if (!el.contains(e.relatedTarget as Node)) clearIndicator();
    };
    const onDropEvt = (e: DragEvent) => {
      if (!dragItems) return;
      e.preventDefault();
      e.stopPropagation();
      const moved = dragItems;
      // Here as well as at dragend: the rows carried leave this level with
      // the drop, and the card that started the drag may be gone before its
      // dragend could say so.
      endCarry();
      if (!acceptsRef.current(moved)) return;
      dropRef.current(moved, targetRef.current);
    };

    if (mine) {
      el.draggable = true;
      // Touch has no HTML5 drag at all — the same polyfill the sidebar uses
      // synthesises the events from a long press and a move.
      addTouchDragSupport(el, holds ? { ms: LONG_PRESS_MS, onHold: () => holdRef.current?.() } : undefined);
    }
    el.addEventListener('dragstart', onDragStart);
    el.addEventListener('dragend', endCarry);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('dragleave', onDragLeave);
    el.addEventListener('drop', onDropEvt);
    return () => {
      el.removeEventListener('dragstart', onDragStart);
      el.removeEventListener('dragend', endCarry);
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('dragleave', onDragLeave);
      el.removeEventListener('drop', onDropEvt);
    };
    // eslint-disable-next-line
  }, [mine?.type, mine?.id, target.kind, target.id]);
}

/** One card, whichever kind of thing it holds — a folder and an item are the
 *  same object to the eye here, which is the whole point of the shape. */
/** A row's part in the selection, when rows can be selected. */
interface RowSelection {
  selected: boolean;
  /** Something is selected on screen: a click selects instead of opening. */
  selecting: boolean;
  /** A click, a tap or the checkbox: `range` is Shift held (Shift+click). */
  toggle: (range: boolean) => void;
  /** A touch held on the row (see "Selection" in FolderBrowser). */
  hold: () => void;
  /** What dragging the row carries. */
  carry: () => TreeItem[];
}

/** One card, whichever kind of thing it holds — a folder and an item are the
 *  same object to the eye here, which is the whole point of the shape. */
function Card({ icon, iconTitle, name, detail, aside, onOpen, dragItem, target, accepts, onDrop, fromKey, tour, selection }: {
  icon: JSX.Element;
  iconTitle?: string;
  name: string;
  detail: string;
  /** At the row's right end (FolderSource.aside). */
  aside?: ComponentChildren;
  onOpen: (e: MouseEvent) => void;
  /** Its walkthrough mark (FolderSource.tour). */
  tour?: string;
  /** The card's key (navOrigin.ts): it lights up when what it opens is gone
   *  back from. None on "..": climbing up is no way back. */
  fromKey?: string;
  /** What this card carries when dragged. Absent on the ".." card, which is a
   *  destination and a direction, never a passenger. */
  dragItem?: TreeItem;
  target: DropTarget;
  accepts: (drag: TreeItem[]) => boolean;
  onDrop: Drop;
  /** Absent on a row that cannot be selected — "..", and every row of a
   *  module whose rows cannot be. */
  selection?: RowSelection;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useCardDrag(ref, { dragItem, target, accepts, onDrop, carry: selection?.carry, onHold: dragItem ? selection?.hold : undefined });
  // A row that is not dragged (a search's) still selects by holding: the
  // libraries' own long press, the drag's polyfill not being there to time it.
  const holdRefs = {
    timer: useRef<ReturnType<typeof setTimeout> | null>(null),
    start: useRef<{ x: number; y: number } | null>(null),
    fired: useRef(false),
  };
  const longPress = selection && !dragItem
    ? createLongPressHandlers(holdRefs, () => selection.hold(), { ms: LONG_PRESS_MS })
    : {};
  const dim = dragItem !== undefined && carried.value.has(keyOf(dragItem));
  const shiftRef = useRef(false);

  return (
    <div
      ref={ref}
      class={`rounded-lg border transition-colors ${selection?.selected ? 'border-accent/60 bg-elevated' : 'border-border bg-bg hover:border-accent/50'} ${dim ? 'opacity-40' : ''}`}
      {...(fromKey ? fromAttrs(fromKey) : {})}
    >
      <div
        class="group flex items-center gap-3 p-3 cursor-pointer"
        data-tour={tour}
        // Shift-clicking a row would otherwise select the text between the two.
        onMouseDown={(e) => { if (selection?.selecting && e.shiftKey) e.preventDefault(); }}
        onClick={(e) => {
          if (selection?.selecting) { selection.toggle(e.shiftKey); return; }
          onOpen(e);
        }}
        {...longPress}
      >
        {selection && (
          <input
            type="checkbox"
            checked={selection.selected}
            aria-label={t('sessions.folder.selectRow', { name })}
            class={`card-checkbox shrink-0 transition-opacity ${selection.selected ? 'opacity-100' : 'opacity-40 group-hover:opacity-100'}`}
            onMouseDown={(e) => { e.stopPropagation(); shiftRef.current = e.shiftKey; }}
            onClick={(e) => e.stopPropagation()}
            onChange={() => {
              const range = shiftRef.current;
              shiftRef.current = false;
              selection.toggle(range);
            }}
          />
        )}
        <div class="flex-1 min-w-0">
          <div class="text-sm font-medium text-primary flex items-start gap-1.5">
            {/* Before the name, not after it: these are scanned down a column,
                and an icon that moves with the end of a truncated name cannot
                be scanned at all. */}
            <span class="text-dim shrink-0 flex items-center h-5" title={iconTitle}>{icon}</span>
            <span class="name-wrap">{name}</span>
          </div>
          <div class="text-xs text-dim">{detail}</div>
        </div>
        {aside}
      </div>
    </div>
  );
}

export function FolderBrowser({ source, items: sessions, query, folderId, onOpenFolder, onOpenItem: onOpenSession, toolbar }: {
  source: FolderSource;
  /** Every item, in library order — NOT filtered: the tree needs the whole
   *  list to know which ones it has no opinion about (see rootOrder). */
  items: FolderItem[];
  /** The search box, already trimmed and lowercased. */
  query: string;
  /** Which folder is open; null is the root, shown as "Home". */
  folderId: string | null;
  /** `keepSearch` false: the search is left behind (a folder found by it). */
  /** `from`: the key of the card opened from (navOrigin.ts). */
  onOpenFolder: (folderId: string | null, keepSearch?: boolean, from?: string) => void;
  onOpenItem: (id: string, from?: string) => void;
  /** The search box, owned by the screen, shown just under the breadcrumb,
   *  browsing or searching: the search runs in the folder the breadcrumb
   *  names. */
  toolbar: ComponentChildren;
}) {
  const { tree, edit } = source;
  const allIds = sessions.map(s => s.id);
  const byId = new Map(sessions.map(s => [s.id, s]));

  // A folder deleted on another device leaves this route pointing at nothing.
  // `folderChain` returns empty for an id it cannot resolve, and the rest of
  // this reads that as the root — which is where that device would leave you.
  const chain = folderChain(tree, folderId);
  const here = folderId !== null && chain.length > 0 ? folderId : null;
  const current = here === null ? null : tree.folders[here] ?? null;
  const parentId = here === null ? null : parentFolderOf(tree, { type: 'folder', id: here });

  const items = levelItems(tree, here, sessions);

  // A search: what the folder on screen and everything below it hold, ranked
  // (see the search's own comment below).
  const found = query
    ? searchItems(tree, here, sessions, name => {
      const tier = scoreMatch(name, query);
      return tier < NO_SCORE_MATCH ? tier : null;
    })
    : null;

  // ── Selection ──────────────────────────────────────────────────────────────
  // A file explorer's (2026-12-16, the user: "le principe Windows Explorer"),
  // as the card library has it: a checkbox on each row, Shift+click for a
  // range, and once anything is selected a click selects instead of opening.
  // A folder selected stands for everything under it, its sub-folders
  // included (decided 2026-11-04) — so a selection never needs more than the
  // level on screen, and it is emptied on leaving it, and when the search
  // changes, which changes the rows.
  //
  // By touch (the user, 2026-12-16 — the gesture of Android's Files and
  // Photos): holding a row selects it; once something is selected, a tap
  // selects or unselects, and holding a row that is not selected selects the
  // range up to it; a finger that moves after the hold carries the selection
  // off (touchDrag.ts's TouchHold). Holding a row already selected only picks
  // it up: a range there would add the rows between it and the last one
  // touched to a selection about to be dragged.
  const selectable = !!source.selectable;
  const [selected, setSelectedState] = useState<ReadonlySet<string>>(new Set());
  // Also kept in a ref, written with the state: a drag reads it when it
  // starts, which can be after a hold's selection and before the render that
  // follows it.
  const selectedRef = useRef(selected);
  const setSelected = (next: ReadonlySet<string>) => { selectedRef.current = next; setSelectedState(next); };
  const lastTouched = useRef<{ key: string; selected: boolean } | null>(null);
  const masterRef = useRef<HTMLInputElement>(null);
  const clearSelection = () => { setSelected(new Set()); lastTouched.current = null; };
  useEffect(clearSelection, [here, query]);

  /** The rows on screen, in their order: what a range runs along. */
  const rows: TreeItem[] = found ?? items;
  /** What is selected and on screen: never more — a row gone since (deleted
   *  on another device, moved by a drop) is not selected any more. */
  const picked = rows.filter(r => selected.has(keyOf(r)));
  const selecting = picked.length > 0;

  /** `select`: what the range does — Shift+click repeats what the last row
   *  touched did; a hold always selects (rowSelection's hold). */
  const toggle = (item: TreeItem, range: boolean, select?: boolean) => {
    const key = keyOf(item);
    const last = lastTouched.current;
    if (range && last && selecting) {
      const adds = select ?? last.selected;
      const a = rows.findIndex(r => keyOf(r) === last.key);
      const b = rows.findIndex(r => keyOf(r) === key);
      if (a !== -1 && b !== -1) {
        const next = new Set(selectedRef.current);
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
          const k = keyOf(rows[i]!);
          if (adds) next.add(k); else next.delete(k);
        }
        setSelected(next);
        return;
      }
    }
    const now = !selectedRef.current.has(key);
    const next = new Set(selectedRef.current);
    if (now) next.add(key); else next.delete(key);
    setSelected(next);
    lastTouched.current = { key, selected: now };
  };

  const rowSelection = (item: TreeItem): RowSelection | undefined => {
    if (!selectable) return undefined;
    const isSelected = selected.has(keyOf(item));
    return {
      selected: isSelected,
      selecting,
      toggle: (range) => toggle(item, range),
      hold: () => {
        if (isSelected) return;
        if (!selecting) { setSelected(new Set([keyOf(item)])); lastTouched.current = { key: keyOf(item), selected: true }; return; }
        toggle(item, true, true);
      },
      // Read at the drag's start, through the ref (see selectedRef).
      carry: () => (selectedRef.current.has(keyOf(item)) ? rows.filter(r => selectedRef.current.has(keyOf(r))) : [item]),
    };
  };

  useLayoutEffect(() => {
    if (masterRef.current) masterRef.current.indeterminate = selecting && picked.length < rows.length;
  });

  /** Deletes what is selected: its items, and each folder with everything
   *  under it — as deleting one folder from inside does (removeFolder below),
   *  in one write, behind one confirmation that counts what goes. Never the
   *  folder on screen: a selection is made of its rows. */
  const removeSelection = () => {
    const chosen = picked;
    const doomed = selectionContent(tree, chosen, id => byId.has(id)).sessions.map(s => s.id);
    const folders = chosen.filter(i => i.type === 'folder').map(i => i.id);
    confirmModal(
      t('sessions.folder.deleteSelection.title'),
      folders.length > 0
        ? t(doomed.length === 1 ? 'sessions.folder.deleteSelection.withFolders' : 'sessions.folder.deleteSelection.withFoldersPlural', { n: doomed.length })
        : t(doomed.length === 1 ? 'sessions.folder.deleteSelection.message' : 'sessions.folder.deleteSelection.messagePlural', { n: doomed.length }),
      t('common.delete'),
      () => { void (async () => {
        const after = doomed.length > 0 ? await source.deleteItems(doomed) : undefined;
        if (folders.length > 0) edit(tr => { for (const id of folders) deleteFolderTree(tr, id); });
        clearSelection();
        if (after) await after();
      })(); },
    );
  };

  /** The row between the search box and the list: select all, the count, and
   *  what a selection can be done with. */
  const selectionBar = selectable && rows.length > 0 && (
    <div class="mt-3 flex items-center justify-between gap-2 min-h-9 px-3">
      <label class="flex items-center gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          class="card-checkbox"
          ref={masterRef}
          checked={picked.length === rows.length}
          onChange={() => {
            lastTouched.current = null;
            setSelected(picked.length === rows.length ? new Set() : new Set(rows.map(keyOf)));
          }}
        />
        <span class="text-xs text-dim">
          {selecting
            ? t('sessions.folder.masterSelected', { count: picked.length, total: rows.length })
            : t('sessions.folder.masterSelectAll', { count: rows.length })}
        </span>
      </label>
      {selecting && (
        <span class="flex gap-1 items-center">
          {source.selectionActions?.(picked, clearSelection)}
          <IconButton label={t('sessions.folder.deleteSelection.title')} variant="danger" onClick={removeSelection}>
            <TrashIcon size={14} />
          </IconButton>
        </span>
      )}
    </div>
  );

  /** Moving things INTO a folder, wherever that folder came from — in one
   *  write. The model carries the cycle guard too (moveFolder). */
  const moveInto = (drag: TreeItem[], into: string | null) => edit(tr => {
    for (const d of drag) {
      if (d.type === 'folder') moveFolder(tr, d.id, into);
      else placeSession(tr, d.id, into);
    }
  });

  const onDrop: Drop = (drag, target) => {
    if (target.kind === 'session') return; // an analysis takes no drop
    moveInto(drag, target.id);
    // What was carried has left this level: so has the selection.
    clearSelection();
  };

  /** A folder cannot land in itself, nor anywhere below itself — the model
   *  refuses it too (moveFolder, applyDrop), but a drop indicator that lights
   *  up for a move that will not happen is a lie told before the fact. One
   *  such folder in what is carried and none of it lands. */
  const folderAccepts = (folderIdHere: string) => (drag: TreeItem[]) => drag.every(d =>
    d.type === 'session'
    || (d.id !== folderIdHere && !isFolderDescendant(tree, d.id, folderIdHere)));

  /** An analysis row is no position — see the zone table at the top of this
   *  file. */
  const sessionAccepts = () => false;

  /** Deletes the folder you are standing in, and everything under it. The
   *  items go first (FolderSource.deleteItems — the analyser's drop their
   *  audio, locally and on Drive), then the now-empty folders leave the tree,
   *  and the screen turns round to the page it was reached from, as a deleted
   *  folder of decks does (leaveDeletedPage): a folder is a history entry since
   *  2026-11-20, and the entries naming it, or anything below it, are stepped
   *  over by back and forward (store.ts, isValidRoute). Opened straight onto
   *  it, with nowhere alive to go, it stays — and this screen shows the root
   *  for a folder it cannot find. */
  const removeFolder = () => {
    if (!current) return;
    const doomed = collectFolderSessionIds(tree, current.id);
    confirmModal(
      t('sessions.folder.delete.title'),
      t('sessions.folder.delete.message', { name: current.name }),
      t('common.delete'),
      () => { void (async () => {
        // Where the user stood when they confirmed: deleting a full folder
        // takes a while, and by the end they may have moved on — then there is
        // nothing to leave.
        const stood = navEntry.peek();
        // All of them in one write, at once: no folder is ever left half
        // emptied.
        const after = doomed.length > 0 ? await source.deleteItems(doomed) : undefined;
        edit(tr => deleteFolderTree(tr, current.id));
        if (navEntry.peek() === stood) leaveDeletedPage();
        if (after) await after();
      })(); },
    );
  };

  const newFolder = () => promptModal(t('modal.newFolder.title'), t('modal.newFolder.label'), '', name => {
    const val = name.trim();
    if (val) edit(tr => createFolder(tr, generateId(), val, here));
  });

  const rename = () => {
    if (!current) return;
    promptModal(t('sessions.folder.renameTitle'), t('modal.newFolder.label'), current.name, name => {
      const val = name.trim();
      if (val) edit(tr => renameFolder(tr, current.id, val));
    });
  };

  /** The row above the list: the breadcrumb, then the open folder's actions
   *  — those only while browsing, see the search below. */
  const breadcrumbRow = (withActions: boolean) => (
    // No folders without a library (the standalone page, 2026-10-26): its
    // analyses are to go into an account one day, and folders made here
    // would have to be merged into that account's own tree. With none to
    // make, the row would hold only "Home".
    hasLibrary() && (
      <div class="mt-3 flex items-center gap-2">
        {/* The breadcrumb. Every step but the last is a way back up; the last
            is where you are, so it is not a link. Wraps rather than scrolls —
            a deep path on a phone is still readable stacked. */}
        <div class="flex-1 min-w-0 flex items-center gap-1 flex-wrap text-xs">
          <button
            type="button"
            class={`min-h-8 cursor-pointer transition-colors ${here === null ? 'text-primary font-medium cursor-default' : 'text-dim hover:text-accent'}`}
            disabled={here === null}
            onClick={() => onOpenFolder(null)}
          >
            {t('sessions.folder.home')}
          </button>
          {chain.map((folder, i) => {
            const last = i === chain.length - 1;
            return (
              <span key={folder.id} class="flex items-center gap-1 min-w-0">
                <span class="text-dim">/</span>
                <button
                  type="button"
                  class={`min-h-8 name-wrap text-left cursor-pointer transition-colors ${last ? 'text-primary font-medium cursor-default' : 'text-dim hover:text-accent'}`}
                  disabled={last}
                  onClick={() => onOpenFolder(folder.id)}
                >
                  {folder.name}
                </button>
              </span>
            );
          })}
        </div>

        {/* Renaming happens from INSIDE the folder, as asked: the name being
            edited is then the one on screen, not one picked out of a list of
            siblings. So there is nothing to rename at the root. */}
        {withActions && current && (
          <IconButton label={t('sessions.folder.rename')} class="hover:text-accent" onClick={rename}>
            <PencilIcon size={14} />
          </IconButton>
        )}
        {/* The plus is an icon, as on the sidebar and the folder page — it was
            a "+" written into the label. */}
        {withActions && (
          <button type="button" class="btn-ghost text-xs px-2 py-1 min-h-8 shrink-0 inline-flex items-center gap-1.5 text-dim hover:text-accent" onClick={newFolder}>
            <PlusIcon size={12} /><FolderIcon size={14} />{t('sessions.folder.new')}
          </button>
        )}
        {/* Like the rename beside it: only from inside, and for the same
            reason — this one takes a whole subtree, so it must never sit on a
            row you were only scrolling past. */}
        {withActions && current && (
          <IconButton label={t('sessions.folder.delete.title')} variant="danger" onClick={removeFolder}>
            <TrashIcon size={14} />
          </IconButton>
        )}
      </div>
    )
  );

  // Searching looks through the folder on screen and everything below it,
  // flattened — from the root, the whole library (2026-11-20, the user: once a
  // folder is a place, searching from it searches IN it; it used to search
  // everywhere). Folders are found too, the same day, and the list is ranked
  // by relevance as the card library's is (searchItems). The
  // breadcrumb stays, to say where the search runs and to climb out and widen
  // it — the search goes along; the folder's own actions go, a new folder made
  // here landing nowhere in sight. Nothing is dragged either: a flattened list
  // has no levels to drop into. Opening a folder found leaves the search
  // behind: that folder is where you were looking to go, not a narrower search.
  // Its rows select like any (found above).
  if (found) {
    return (
      <>
      {breadcrumbRow(false)}
      {toolbar}
      {selectionBar}
      <div class={`${selectionBar ? 'mt-1' : 'mt-4'} space-y-2`}>
        {found.length === 0
          ? <EmptyState>{source.noResults}</EmptyState>
          : found.map(item => {
            if (item.type === 'folder') {
              const folder = tree.folders[item.id]!;
              return (
                <Card
                  key={folder.id}
                  icon={<FolderIcon size={12} />}
                  name={folder.name}
                  detail={folderDetail(childFolderIds(tree, folder.id).length, folderOrder(tree, folder.id, allIds).length, source.count)}
                  aside={source.aside?.({ type: 'folder', id: folder.id })}
                  onOpen={(e) => onOpenFolder(folder.id, false, originOf(e))}
                  target={{ kind: 'folder', id: folder.id }}
                  accepts={() => false}
                  onDrop={() => {}}
                  fromKey={`folder:${folder.id}`}
                  selection={rowSelection(item)}
                />
              );
            }
            const s = byId.get(item.id)!;
            return (
              <Card
                key={s.id}
                icon={source.icon(s.id)}
                iconTitle={source.iconTitle(s.id)}
                name={s.name}
                detail={source.detail(s.id)}
                aside={source.aside?.({ type: 'session', id: s.id })}
                onOpen={(e) => onOpenSession(s.id, originOf(e))}
                target={{ kind: 'session', id: s.id }}
                accepts={() => false}
                onDrop={() => {}}
                fromKey={`${source.key}:${s.id}`}
                tour={source.tour}
                selection={rowSelection(item)}
              />
            );
          })}
      </div>
      </>
    );
  }

  return (
    <>
      {breadcrumbRow(true)}
      {toolbar}
      {selectionBar}

      <div class={`${selectionBar ? 'mt-1' : 'mt-3'} space-y-2`}>
        {/* The way out, first in the list and before anything else — it is both
            the click that climbs a level and the target that sends an analysis
            up there, which is why it has to be a card like the others rather
            than a link in the breadcrumb: you cannot drop onto a breadcrumb. */}
        {here !== null && (
          <Card
            icon={<ParentGlyph />}
            iconTitle={t('sessions.folder.up')}
            name=".."
            detail={t('sessions.folder.up')}
            onOpen={() => onOpenFolder(parentId)}
            target={{ kind: 'up', id: parentId }}
            accepts={() => true}
            onDrop={onDrop}
          />
        )}

        {items.length === 0 ? (
          <EmptyState>
            {here === null ? source.empty : t('sessions.folder.empty')}
          </EmptyState>
        ) : (
          // Folders and analyses MIXED, by date (2026-10-15, the user's rule):
          // a folder sits where its most recent analysis would — not above
          // everything, as in a file explorer, which buried this week's
          // recording under every folder ever made. See levelItems.
          items.map(item => {
            if (item.type === 'folder') {
              const folder = tree.folders[item.id]!;
              return (
                <Card
                  key={folder.id}
                  icon={<FolderIcon size={12} />}
                  name={folder.name}
                  detail={folderDetail(childFolderIds(tree, folder.id).length, folderOrder(tree, folder.id, allIds).length, source.count)}
                  aside={source.aside?.({ type: 'folder', id: folder.id })}
                  onOpen={(e) => onOpenFolder(folder.id, undefined, originOf(e))}
                  dragItem={{ type: 'folder', id: folder.id }}
                  target={{ kind: 'folder', id: folder.id }}
                  accepts={folderAccepts(folder.id)}
                  onDrop={onDrop}
                  fromKey={`folder:${folder.id}`}
                  selection={rowSelection(item)}
                />
              );
            }
            const session = byId.get(item.id)!;
            return (
              <Card
                key={session.id}
                icon={source.icon(session.id)}
                iconTitle={source.iconTitle(session.id)}
                name={session.name}
                detail={source.detail(session.id)}
                aside={source.aside?.({ type: 'session', id: session.id })}
                onOpen={(e) => onOpenSession(session.id, originOf(e))}
                dragItem={{ type: 'session', id: session.id }}
                target={{ kind: 'session', id: session.id }}
                accepts={sessionAccepts}
                onDrop={onDrop}
                selection={rowSelection(item)}
                fromKey={`${source.key}:${session.id}`}
                tour={source.tour}
              />
            );
          })
        )}
      </div>
    </>
  );
}

/** A folder's second line: what it holds, DIRECTLY. Not a recursive total —
 *  the number has to agree with what clicking through actually shows, or it is
 *  a number that argues with the screen. */
function folderDetail(folders: number, items: number, count: (n: number) => string): string {
  const parts: string[] = [];
  if (folders > 0) parts.push(t(folders === 1 ? 'sessions.folder.countFolders' : 'sessions.folder.countFoldersPlural', { n: folders }));
  if (items > 0) parts.push(count(items));
  return parts.length > 0 ? parts.join(' · ') : t('sessions.folder.empty');
}

/** Where one item lives — the "Dossier :" row under its title, as the deck
 *  view's "Emplacement :" row (session/ui/AnalysisFolderPicker.tsx's history).
 *  Renders NOTHING while there are no folders at all: a chooser whose only
 *  entry is "no folder" can do nothing, and someone who does not use folders
 *  should not have to notice they exist. */
export function FolderPicker({ tree, itemId, onPlace }: {
  tree: SessionTree;
  itemId: string;
  /** Moves it: into a folder, or to the root (null). */
  onPlace: (folderId: string | null) => void;
}) {
  const folders = Object.values(tree.folders);
  if (folders.length === 0) return null;
  const parentId = parentFolderOf(tree, { type: 'session', id: itemId });
  const options = [
    { value: '', label: t('sessions.folder.root') },
    ...folders
      .map(f => ({ value: f.id, label: folderPathOf(tree, f.id) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
  return (
    <div class="flex items-center gap-1 mt-1">
      <span class="text-2xs font-medium uppercase tracking-wider text-dim">{t('sessions.folder.label')}</span>
      <CustomSelect
        value={parentId ?? ''}
        options={options}
        onChange={(v) => onPlace(v || null)}
        renderTrigger={(label, open, toggle) => (
          <button
            type="button"
            class="min-h-8 text-2xs font-medium text-dim cursor-pointer hover:text-accent transition-colors flex items-center gap-0.5 shrink-0 whitespace-nowrap"
            onClick={toggle}
          >
            {label}
            <span class={`shrink-0 flex transition-transform ${open ? 'rotate-180' : ''}`}><ChevronDownIcon size={12} /></span>
          </button>
        )}
      />
    </div>
  );
}
