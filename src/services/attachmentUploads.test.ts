import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AppState, Attachment } from '../types';
import { NEEDS_AUTH } from './driveAuthFailure';
import { DriveFullError } from './networkErrors';

// ── Many files at once ───────────────────────────────────────────────────────
// The real attachmentStore, over a Drive and a device that count what is asked
// of them: a library converted, a pack imported, fifty cards deleted.

const held = vi.hoisted(() => new Map<string, Blob>());
const grave = vi.hoisted(() => new Map<string, { driveFileId: string; attachmentId: string; replacedBy?: string }>());
const w = vi.hoisted(() => ({
  state: null as unknown as AppState,
  writes: 0, reads: 0, snapshotReads: 0, folders: 0,
  sending: 0, most: 0, sent: [] as string[], asked: [] as boolean[], trashed: [] as string[],
  upload: null as null | ((name: string) => Promise<void>),
  /** What Drive holds, by id: in the attachments' folder, or moved elsewhere. */
  inFolder: new Map<string, number>(), elsewhere: new Map<string, number>(), asked1: [] as string[], unreachable: false,
}));

vi.mock('./attachmentDb', () => ({
  getAttachmentBlob: async (id: string) => held.get(id),
  putAttachmentBlob: async (id: string, b: Blob) => { held.set(id, b); },
  deleteAttachmentBlob: async (id: string) => { held.delete(id); },
  heldAttachmentIds: async () => [...held.keys()],
  condemnDriveFile: async (driveFileId: string, attachmentId: string, replacedBy?: string) => { grave.set(driveFileId, { driveFileId, attachmentId, replacedBy }); },
  condemnedFiles: async () => [...grave.values()],
  forgetCondemned: async (id: string) => { grave.delete(id); },
}));
vi.mock('../db', () => ({ loadUser: async () => { w.reads++; return undefined; } }));
vi.mock('./snapshotService', () => ({ snapshotStates: async function* () { w.snapshotReads++; } }));
vi.mock('./driveService', () => ({
  isDriveConnected: () => true,
  hasDriveToken: () => true,
  companionPathId: async () => { w.folders++; return 'folder'; },
  uploadCompanionFileInto: async (_folder: string, name: string, _blob: Blob, interactive: boolean) => {
    w.sending++;
    w.most = Math.max(w.most, w.sending);
    w.asked.push(interactive);
    try {
      await new Promise(r => setTimeout(r, 20));
      await w.upload?.(name);
      w.sent.push(name);
      return 'drive-' + name;
    } finally { w.sending--; }
  },
  findCompanionPath: async () => { if (w.unreachable) throw new TypeError('Failed to fetch'); return 'folder'; },
  listCompanionChildren: async () => [...w.inFolder].map(([id, size]) => ({ id, name: id, mimeType: '', size: String(size) })),
  companionFileSize: async (id: string) => { w.asked1.push(id); return w.elsewhere.get(id) ?? 'gone'; },
  trashCompanionFile: async (id: string) => { w.trashed.push(id); await new Promise(r => setTimeout(r, 5)); return true; },
}));
vi.mock('../store', () => ({
  appState: { get value() { return w.state; } },
  mutate: async (fn: (s: AppState) => void) => { w.writes++; const next = structuredClone(w.state); fn(next); w.state = next; },
}));

import {
  applyConversion, condemnCardAttachments, condemnAttachmentFile, uploadPendingAttachments, attachmentBacklog, freeUploadedAttachments,
} from './attachmentStore';

const library = (attachments: Attachment[]): AppState => ({
  id: 'u', attachmentThresholdKb: 0, decks: {}, folders: {},
  cards: Object.fromEntries(attachments.map((a, i) => ['c' + i, { id: 'c' + i, name: 'c' + i, content: { attachments: [a] } }])),
}) as unknown as AppState;
const inline = (i: number) => ({ type: 'file', name: 'f' + i, mimeType: 'text/plain', data: btoa('hello' + i) }) as Attachment;
const waiting = (i: number) => {
  held.set('e' + i, new Blob(['x']));
  return { type: 'file', name: 'f' + i, mimeType: 'audio/webm', data: '', external: { id: 'e' + i, bytes: 1 } } as Attachment;
};
const list = (n: number, make: (i: number) => Attachment) => Array.from({ length: n }, (_, i) => make(i));
const driveIds = () => Object.values(w.state.cards).map(c => {
  const a = c.content.attachments[0]!;
  return a.type === 'file' ? a.external?.driveFileId : undefined;
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  held.clear();
  grave.clear();
  attachmentBacklog.value = null;
  Object.assign(w, { writes: 0, reads: 0, snapshotReads: 0, folders: 0, sending: 0, most: 0, sent: [], asked: [], trashed: [], upload: null, asked1: [], unreachable: false });
  w.inFolder.clear();
  w.elsewhere.clear();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('sending many files', () => {
  it('a conversion of 300 sends three at a time, and writes the library now and then', async () => {
    w.state = library(list(300, inline));
    await applyConversion();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w.sent).toHaveLength(300);
    expect(w.most).toBe(3);
    expect(driveIds()).toEqual(w.sent.map((_, i) => 'drive-f' + i));
    expect(w.writes).toBeLessThan(60);
    expect(w.reads).toBe(1);
    expect(w.folders).toBe(1);
    expect(attachmentBacklog.value).toMatchObject({ count: 0, failed: false });
  });

  it('one that fails leaves the others going', async () => {
    w.state = library(list(12, waiting));
    w.upload = async name => { if (name === 'f4') throw new TypeError('Failed to fetch'); };
    const pass = uploadPendingAttachments();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pass).toMatchObject({ ok: 11, failed: 1 });
    expect(driveIds().filter(Boolean)).toHaveLength(11);
    expect(attachmentBacklog.value).toMatchObject({ count: 1, failed: true });
  });

  it('a window declined is declined for the lot', async () => {
    w.state = library(list(12, waiting));
    w.upload = async () => { throw new Error(NEEDS_AUTH); };
    const pass = uploadPendingAttachments(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pass).toMatchObject({ ok: 0, failed: 12 });
    expect(w.asked).toHaveLength(1);
    expect(attachmentBacklog.value).toMatchObject({ count: 12, failed: false, needsToken: true });
  });

  it('a full Drive has answered the click once: the rest does not insist', async () => {
    w.state = library(list(12, waiting));
    w.upload = async () => { throw new DriveFullError(); };
    const pass = uploadPendingAttachments(true);
    await vi.advanceTimersByTimeAsync(20_000);
    const r = await pass;
    expect(r.error).toBeInstanceOf(DriveFullError);
    // Not interactive: driveService then refuses them without a request.
    expect(w.asked.filter(Boolean)).toHaveLength(1);
  });
});

describe('freeing the space of what Drive holds', () => {
  const sent = (i: number) => {
    const a = waiting(i) as Attachment & { external: { driveFileId?: string } };
    a.external.driveFileId = 'd' + i;
    return a;
  };

  it('asks Drive first: only what is there goes, and what is not is sent again', async () => {
    w.state = library(list(3, sent));
    w.inFolder.set('d0', 1);      // where it was put
    w.elsewhere.set('d1', 1);     // moved by hand; d2 is nowhere any more
    const freeing = freeUploadedAttachments(w.state);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await freeing).toMatchObject({ count: 2, kept: 1 });
    expect([...held.keys()]).toEqual(['e2']);
    expect(w.asked1).toEqual(['d1', 'd2']);
    expect(w.sent).toEqual(['f2']);
    expect(driveIds()).toEqual(['d0', 'd1', 'drive-f2']);
  });

  it('proves nothing without an answer: all stays, here and in the state', async () => {
    w.state = library(list(3, sent));
    w.unreachable = true;
    const freeing = freeUploadedAttachments(w.state);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await freeing).toMatchObject({ count: 0, kept: 3 });
    expect(held.size).toBe(3);
    expect(driveIds()).toEqual(['d0', 'd1', 'd2']);
  });

  it('keeps a file whose copy on Drive is cut short', async () => {
    w.state = library([sent(0)]);
    w.inFolder.set('d0', 0);
    const freeing = freeUploadedAttachments(w.state);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await freeing).toMatchObject({ count: 0, kept: 1 });
    expect(driveIds()).toEqual(['d0']);
  });
});

describe('a file that goes while it is being sent', () => {
  it('deleted: what was just sent goes to the trash', async () => {
    w.state = library([waiting(0)]);
    const pass = uploadPendingAttachments();
    await vi.advanceTimersByTimeAsync(10);
    w.state = library([]);
    await vi.advanceTimersByTimeAsync(5_000);
    await pass;
    expect(w.sent).toEqual(['f0']);
    expect(w.trashed).toEqual(['drive-f0']);
  });

  it('edited: it waits there for the new version to be up', async () => {
    w.state = library([waiting(0)]);
    const old = w.state.cards['c0']!.content.attachments[0]!;
    const pass = uploadPendingAttachments();
    await vi.advanceTimersByTimeAsync(10);
    w.state = library([waiting(1)]);
    void condemnAttachmentFile(old, 'e1');
    await vi.advanceTimersByTimeAsync(5_000);
    await pass;
    expect(w.trashed).toEqual([]);
    const next = uploadPendingAttachments();
    await vi.advanceTimersByTimeAsync(5_000);
    await next;
    expect(w.trashed).toEqual(['drive-f0']);
  });
});

describe('deleting many files', () => {
  it('spares what comes back during the purge', async () => {
    const files = list(5, i => ({ type: 'file', name: 'f' + i, mimeType: 'audio/webm', data: '', external: { id: 'e' + i, bytes: 1, driveFileId: 'd' + i } }) as Attachment);
    w.state = library([]);
    void condemnCardAttachments(Object.values(library(files).cards));
    await vi.advanceTimersByTimeAsync(2);
    w.state = library(files);     // Drive's copy, taken in a conflict
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.trashed).toEqual(['d0']);
    expect(grave.size).toBe(0);
  });

  it('asks Drive once per file, and reads the snapshots once', async () => {
    const files = list(50, i => ({ type: 'file', name: 'f' + i, mimeType: 'audio/webm', data: '', external: { id: 'e' + i, bytes: 1, driveFileId: 'd' + i } }) as Attachment);
    const doomed = Object.values(library(files).cards);
    w.state = library([]);
    await condemnCardAttachments(doomed);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.trashed).toHaveLength(50);
    expect(w.snapshotReads).toBe(1);
    expect(grave.size).toBe(0);
  });

  it('one asked for during another is not forgotten', async () => {
    w.state = library([]);
    const doomed = (i: number) => Object.values(library([{ type: 'file', name: 'f', mimeType: 'x', data: '', external: { id: 'e' + i, bytes: 1, driveFileId: 'd' + i } } as Attachment]).cards);
    void condemnCardAttachments(doomed(1));
    await vi.advanceTimersByTimeAsync(2);
    void condemnCardAttachments(doomed(2));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.trashed).toEqual(['d1', 'd2']);
  });
});
