import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppState, Attachment } from '../types';

// Backups (2026-11-15): one archive format for both choices — the .cdb leaves
// the recordings out, the .cdbf carries them — built without holding them,
// read back entry by entry. And a .cdb in JSON, as it was written before,
// still restores.

const { audio, attachments, transcribed, restored, take } = vi.hoisted(() => ({
  audio: new Map<string, Blob>(),
  attachments: new Map<string, Blob>(),
  transcribed: new Map<string, Blob>(),
  /** What a restore wrote, by where: its type and bytes come back as they went. */
  restored: new Map<string, Blob>(),
  take: { here: undefined as { audio: Blob } | undefined },
}));

vi.mock('../session/db', () => ({
  loadSessionAudio: async (id: string) => audio.get(id),
  saveSessionAudio: async (id: string, blob: Blob, sync?: boolean) => { restored.set(`audio ${id} ${sync}`, blob); },
}));
vi.mock('./attachmentStore', () => ({
  externalAttachmentBlobs: async () => ({ blobs: new Map(attachments), missing: [] }),
  externalAttachmentBytes: () => 0,
  restoreExternalAttachments: async (blobs: Map<string, Blob>) => {
    for (const [id, blob] of blobs) restored.set('attachment ' + id, blob);
    return { ok: blobs.size, failed: 0 };
  },
}));
vi.mock('../transcription/audioDb', () => ({
  getTranscriptionAudio: async (id: string) => transcribed.get(id),
  getPendingTake: async () => take.here,
  putPendingTake: async (t: { audio: Blob; label: string }) => { restored.set('take ' + t.label, t.audio); },
}));
vi.mock('../transcription/audioSync', () => ({
  transcriptionAudio: { save: async (id: string, blob: Blob, sync?: boolean) => { restored.set(`transcription ${id} ${sync}`, blob); } },
}));

const { buildBackup, parseBackup, checkBackup, backupFileName, fullBackupSize, BACKUP_DATA_ENTRY } = await import('./fullBackup');
const { readZipBlob } = await import('./zip');

const user = {
  id: 'local-id',
  cards: {
    c1: { id: 'c1', name: 'Cooley', content: { notes: '', attachments: [
      { type: 'file', name: 'reel.mp3', mimeType: 'audio/mpeg', data: '', external: { id: 'e1', bytes: 3, driveFileId: 'd1' } } as Attachment,
    ] } },
  },
  profiles: { p1: { id: 'p1' } },
  modules: {
    'tune-analyser': { sessions: { s1: { id: 's1', name: 'Mardi', mimeType: 'audio/webm' } } },
    'transcription': { transcriptions: { t1: { id: 't1', name: 'Untitled reel', mimeType: 'audio/mp4' } } },
  },
} as unknown as AppState;

const pass = async () => true;
const bytesOf = async (b: Blob | undefined) => Array.from(new Uint8Array(await b!.arrayBuffer()));

describe('backups', () => {
  beforeEach(() => {
    audio.clear();
    attachments.clear();
    transcribed.clear();
    restored.clear();
    take.here = undefined;
    audio.set('s1', new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'audio/webm' }));
    attachments.set('e1', new Blob([new Uint8Array([1, 2, 3])]));
  });

  it('a .cdb holds the state and the attachments, not the recordings', async () => {
    const zip = await buildBackup(user, pass, false);
    expect((await readZipBlob(zip!)).map(i => i.name)).toEqual([BACKUP_DATA_ENTRY, 'attachments/e1']);
  });

  it('a .cdbf adds the recordings, and both come back as they went', async () => {
    const zip = await buildBackup(user, pass, true);
    const parsed = await parseBackup(new File([zip!], 'b.cdbf'));

    // The device-local id is not carried; the exporter's Drive id neither.
    expect(parsed.raw['id']).toBeUndefined();
    const att = (parsed.raw['cards'] as AppState['cards'])['c1']!.content.attachments[0] as Attachment & { external: Record<string, unknown> };
    expect(att.external).toEqual({ id: 'e1', bytes: 3 });

    expect(parsed.files.map(f => `${f.kind} ${f.name}`)).toEqual(['attachment Cooley / reel.mp3', 'recording Mardi']);
    for (const f of parsed.files) expect(await f.restore()).toBe('ok');
    expect(await bytesOf(restored.get('attachment e1'))).toEqual([1, 2, 3]);
    // Never sent back up to Drive by a restore.
    const sound = restored.get('audio s1 false');
    expect(sound!.type).toBe('audio/webm');
    expect(await bytesOf(sound)).toEqual([9, 8, 7, 6]);

    // The state given is never touched.
    expect((user.cards['c1']!.content.attachments[0] as Attachment & { external: { driveFileId?: string } }).external.driveFileId).toBe('d1');
  });

  it('a .cdb read back has no recordings to restore', async () => {
    const zip = await buildBackup(user, pass, false);
    const parsed = await parseBackup(new File([zip!], 'b.cdb'));
    expect(parsed.files.map(f => f.kind)).toEqual(['attachment']);
  });

  it('a .cdbf carries the recordings transcribed, and the take not transcribed yet', async () => {
    transcribed.set('t1', new Blob([new Uint8Array([5, 5])], { type: 'audio/mp4' }));
    take.here = { audio: new Blob([new Uint8Array([6])], { type: 'audio/webm' }), label: 'Microphone', source: 'mic', duration: 2, mimeType: 'audio/webm' } as never;
    expect(await fullBackupSize(user)).toMatchObject({ audioBytes: 4 + 2 + 1, count: 3 });

    const zip = await buildBackup(user, pass, true);
    // Folders and names a version from before does not know, and skips.
    const added = (await readZipBlob(zip!)).map(i => i.name).slice(3);
    expect(added).toEqual(['transcription-audio/t1.m4a', 'transcription-pending.json', 'transcription-pending-audio']);
    expect(added.some(n => n.startsWith('audio/') || n.startsWith('attachments/'))).toBe(false);

    take.here = undefined;
    const parsed = await parseBackup(new File([zip!], 'b.cdbf'));
    expect(parsed.files.map(f => f.name).slice(2)).toEqual(['Untitled reel', 'Microphone']);
    for (const f of parsed.files) await f.restore();
    expect(restored.get('transcription t1 false')!.type).toBe('audio/mp4');
    expect(await bytesOf(restored.get('transcription t1 false'))).toEqual([5, 5]);
    expect(await bytesOf(restored.get('take Microphone'))).toEqual([6]);
  });

  it('says a file whose bytes were altered, and hands it over all the same', async () => {
    const zip = await buildBackup(user, pass, true);
    const raw = new Uint8Array(await zip!.arrayBuffer());
    raw[raw.findIndex((b, i) => b === 9 && raw[i + 1] === 8 && raw[i + 2] === 7)] = 1;
    const file = new File([raw], 'b.cdbf');
    const [att, sound] = (await parseBackup(file)).files;
    expect(await att!.restore()).toBe('ok');
    expect(await sound!.restore()).toBe('damaged');
    expect(await bytesOf(restored.get('audio s1 false'))).toEqual([1, 8, 7, 6]);
    expect(await checkBackup(file)).toEqual({ damaged: false });
  });

  it('knows altered data before anyone is asked to replace their library with it', async () => {
    const zip = await buildBackup(user, pass, false);
    const raw = new Uint8Array(await zip!.arrayBuffer());
    // "Cooley" → "Aooley": still JSON, no longer what was written.
    raw[raw.findIndex((b, i) => b === 67 && raw[i + 1] === 111 && raw[i + 2] === 111)] = 65;
    expect(await checkBackup(new File([raw], 'b.cdb'))).toEqual({ damaged: true });
    expect(await checkBackup(new File([zip!], 'b.cdb'))).toEqual({ damaged: false });
  });

  it('refuses an archive with no library in it, as it refuses a JSON one', async () => {
    const { buildZipBlob } = await import('./zip');
    const zip = await buildZipBlob([{ name: BACKUP_DATA_ENTRY, data: JSON.stringify({ schemaVersion: 13 }) }]);
    await expect(parseBackup(new File([zip], 'b.cdb'))).rejects.toThrow('not a valid Cadence backup');
  });

  it('names a backup by its minute, so that two of a day are two files', () => {
    expect(backupFileName('backup', new Date(2026, 11, 29, 9, 5))).toBe('cadence-backup-2026-12-29_09-05');
  });

  it('nothing is built when the gate refuses missing attachments', async () => {
    const store = await import('./attachmentStore');
    vi.spyOn(store, 'externalAttachmentBlobs').mockResolvedValueOnce({ blobs: new Map(), missing: [{ card: 'Cooley', name: 'reel.mp3', reason: 'not-uploaded' }] } as never);
    expect(await buildBackup(user, async () => false, false)).toBe(null);
  });

  it('still restores a .cdb in JSON (LEGACY READ)', async () => {
    const { id: _id, ...data } = user;
    const parsed = await parseBackup(new File([JSON.stringify(data)], 'old.cdb'));
    expect(Object.keys(parsed.raw['cards'] as object)).toEqual(['c1']);
    expect(parsed.files).toEqual([]);
  });

  it('refuses a JSON file that is not a backup, and a .cdbf that is not an archive', async () => {
    await expect(parseBackup(new File(['{"hello":1}'], 'x.cdb'))).rejects.toThrow('not a valid Cadence backup');
    await expect(parseBackup(new File(['{}'], 'x.cdbf'))).rejects.toThrow('not_a_zip');
  });
});
