import type { AppState, Attachment } from '../types';
import type { AttachmentListOptions } from './attachmentList';
import { appState, mutate } from '../store';
import { uploadAttachmentSoon, condemnAttachmentFile } from '../services/attachmentStore';
import { updateOwnedFile } from '../services/cardFiles';
import { newItemId } from '../services/attachmentIds';
import { locatePresetHolder, writeAudioPresets } from '../services/audioPresets';
import { attachmentListOf } from '../services/attachmentOwners';

// ── The « Pièces jointes » of a deck or a folder (2026-12-15) ───────────────────────
// Notes, files and links, as on a card (the user: a repertoire wants its files
// beside its notes) — never a card mention. The same gestures as the card
// page's (views/card.tsx), written into the deck's or folder's own list:
// created at the first addition, dropped once emptied, as `notes` was.

export function ownedContentOptions(kind: 'deck' | 'folder', id: string, attachments: Attachment[]): AttachmentListOptions {
  const owner = { kind, id } as const;
  const holder = (s: AppState) => (kind === 'deck' ? s.decks[id] : s.folders[id]);
  /** One change of the list, in a mutation of its own. */
  const write = (change: (atts: Attachment[]) => void) => mutate(s => {
    const h = holder(s);
    if (!h) return;
    const atts = h.attachments ?? [];
    change(atts);
    if (atts.length) h.attachments = atts; else delete h.attachments;
  });
  /** One attachment, changed in place. */
  const at = (i: number, change: (att: Attachment) => void) => mutate(s => {
    const att = attachmentListOf(s, owner)?.[i];
    if (att) change(att);
  });

  return {
    attachments,
    owner,
    editable: true,
    cardRefs: false,
    // The upload follows the state, as on a card. A fresh id for what is
    // added here (attachmentIds.ts).
    onAdd: (a) => write(atts => { atts.push(a.itemId ? a : { ...a, itemId: newItemId() }); })
      .then(() => uploadAttachmentSoon(a)),
    // As on a card: the Drive copy condemned once the state no longer points
    // at it; the bytes here left to the sweep, which reads the snapshots.
    onRemove: (i) => {
      const removed = attachmentListOf(appState.value, owner)?.[i];
      return write(atts => { atts.splice(i, 1); }).then(() => {
        if (removed) condemnAttachmentFile(removed).catch(() => {});
      });
    },
    onUpdateFile: (i, data) => updateOwnedFile(owner, i, data),
    onSetAudioPresets: (i, presetId, presets, defaultId) => mutate(s => {
      const atts = attachmentListOf(s, owner);
      const att = atts && locatePresetHolder(atts, i, presetId);
      if (att) writeAudioPresets(att, presets, defaultId);
    }),
    onSetPreferredIndex: (i, index) => at(i, att => {
      if (att.type !== 'file') return;
      if (index === undefined) delete att.preferredIndex; else att.preferredIndex = index;
    }),
    onRenameFile: (i, name) => at(i, att => { if (att.type === 'file') att.name = name; }),
    onSetCollapsed: (i, collapsed) => at(i, att => { if (att.type === 'file') att.collapsed = collapsed; }),
    // A replacement, as on a card — its identity carried over.
    onUpdateLink: (i, entry) => write(atts => {
      const was = atts[i];
      if (was?.type === 'embed') atts[i] = { type: 'embed', ...entry, ...(was.itemId ? { itemId: was.itemId } : {}) };
    }),
    onReorder: (from, insertBefore) => write(atts => {
      const [moved] = atts.splice(from, 1);
      atts.splice(insertBefore > from ? insertBefore - 1 : insertBefore, 0, moved!);
    }),
  };
}
