import { useRef, useState } from 'preact/hooks';

// ── Rows put in another order by dragging them ───────────────────────────────
// The folders and the decks of a folder, the cards of a deck: one gesture,
// copied out in each view until 2026-12-29. The sidebar, the attachments and
// the tags of a card keep their own: their rules differ.

/** Moves the item `from` finds just before or just after the one `to` finds —
 *  to the end when that one is gone. */
export function moveItem<T>(list: T[], from: (item: T) => boolean, to: (item: T) => boolean, before: boolean): void {
  const at = list.findIndex(from);
  if (at === -1) return;
  const [moved] = list.splice(at, 1) as [T];
  const target = list.findIndex(to);
  if (target === -1) { list.push(moved); return; }
  list.splice(before ? target : target + 1, 0, moved);
}

/** Whether the pointer is over the upper half of a row. */
const overTop = (e: DragEvent): boolean => {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  return (e.clientY - rect.top) / rect.height < 0.5;
};

/** The dragging of one list's rows: `rowProps(id)` for each row's element,
 *  `rowClasses(id)` for how it shows it. `onMove` is told once, at the drop. */
export function useRowReorder(onMove: (fromId: string, toId: string, before: boolean) => void) {
  // A ref for the id dragged, so that no dragover draws the list again.
  const dragged = useRef<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [target, setTarget] = useState<{ id: string; zone: 'before' | 'after' } | null>(null);

  const rowProps = (id: string) => ({
    onDragStart: (e: DragEvent) => {
      dragged.current = id;
      e.dataTransfer?.setData('text/plain', id);
      setTimeout(() => setActive(id), 0);
    },
    onDragEnd: () => { dragged.current = null; setActive(null); setTarget(null); },
    onDragOver: (e: DragEvent) => {
      if (!dragged.current || dragged.current === id) return;
      e.preventDefault();
      const zone = overTop(e) ? 'before' : 'after';
      if (target?.id !== id || target?.zone !== zone) setTarget({ id, zone });
    },
    onDragLeave: (e: DragEvent) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) setTarget(null);
    },
    onDrop: (e: DragEvent) => {
      const from = dragged.current;
      if (!from || from === id) return;
      e.preventDefault();
      const before = overTop(e);
      setTarget(null);
      dragged.current = null;
      onMove(from, id, before);
    },
  });
  const rowClasses = (id: string): string[] => [
    active === id ? 'opacity-40' : '',
    target?.id === id ? `drop-${target.zone}` : '',
  ];
  return { rowProps, rowClasses };
}
