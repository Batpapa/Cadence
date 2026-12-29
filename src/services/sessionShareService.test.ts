import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Analysis } from '../session/model';
import type { SessionTree } from '../session/sessionTree';

// The .cds package (a zip since 2026-11-15, one format for one analysis or
// many since 2026-12-16): written as a Blob of Blobs, read back from a file,
// audio byte for byte, folders made again where it is imported — and the older
// files, the JSON one (audio in base64) and the zip of one analysis, still read
// (with no deadline).

const { saved, downloads, tree, failAudio } = vi.hoisted(() => ({
  saved: { meta: [] as Analysis[], audio: [] as Array<{ id: string; blob: Blob }>, undone: [] as Array<{ sessions: string[]; folders: string[] }> },
  downloads: [] as Array<{ content: BlobPart; name: string }>,
  tree: { current: null as SessionTree | null },
  failAudio: { at: -1 },
}));

vi.mock('../session/db', async () => {
  const { emptyTree } = await import('../session/sessionTree');
  return {
    saveSessionAudio: async (id: string, blob: Blob) => {
      if (saved.audio.length === failAudio.at) throw new Error('disk full');
      saved.audio.push({ id, blob });
    },
    saveImportedAnalyses: async (sessions: Analysis[], arrange: (t: SessionTree) => void) => {
      saved.meta.push(...sessions);
      tree.current ??= emptyTree();
      arrange(tree.current);
    },
    undoImportedAnalyses: async (sessions: string[], folders: string[]) => { saved.undone.push({ sessions, folders }); },
  };
});
vi.mock('./shareService', () => ({ uploadShare: async () => ({ key: 'X', secondsRemaining: 600 }), downloadShareBlob: async () => new Blob() }));
vi.mock('../session/keepRecordings', () => ({ keepRecordings: { peek: () => true } }));
// One card version the sender can read (cardIndex.ts ids); anything else, none.
vi.mock('../session/recognition/indexStore', () => ({
  getSettingAbcMeta: async (id: string) => (id === 'card:g:h' ? { abc: 'X:1\nT:Mine\nK:D\nDEFG|', meter: '4/4', mode: 'Dmajor', dance: '', tune_id: 'card:g' } : null),
}));
vi.mock('./fileTransfer', async (importOriginal) => ({
  ...await importOriginal<typeof import('./fileTransfer')>(),
  downloadCadenceFile: (content: BlobPart, name: string) => { downloads.push({ content, name }); },
}));

const { exportAnalysesFile, importSessionFile, packageSize, singleContent } = await import('./sessionShareService');
type Content = Parameters<typeof exportAnalysesFile>[0];

const session = {
  id: 'original-id',
  name: 'Mardi au pub',
  date: '2026-11-11T20:00:00.000Z',
  duration: 12_600,
  mimeType: 'audio/webm;codecs=opus',
  source: 'live',
  annotations: [],
} as unknown as Analysis;

/** The exported file, as the user would pick it again. */
async function exportedContent(content: Content): Promise<File> {
  downloads.length = 0;
  await exportAnalysesFile(content, 'x');
  const { content: bytes, name } = downloads[0]!;
  return new File([bytes], name);
}
const exported = (audio: Blob | null) => exportedContent(singleContent(session, audio));

describe('session package', () => {
  beforeEach(() => {
    saved.meta.length = 0;
    saved.audio.length = 0;
    saved.undone.length = 0;
    tree.current = null;
    failAudio.at = -1;
  });

  it('carries the audio raw, and gives it back byte for byte', async () => {
    // More than one copy piece, and not a multiple of it.
    const bytes = new Uint8Array(8 * 1024 * 1024 + 12_345).map((_, i) => (i * 13) % 251);
    const file = await exported(new Blob([bytes], { type: 'audio/webm' }));

    // No base64: the package is the audio plus a small header.
    expect(file.size).toBeLessThan(bytes.length + 2_000);
    // Announced from the session's mime type, made with the audio's own: the
    // two differ by the type's length in the JSON, and nothing else.
    expect(file.size).toBe(packageSize(singleContent(session, null), [bytes.length]) - session.mimeType.length + 'audio/webm'.length);

    // Whatever the case of its extension, which a phone or a mailer may change.
    const { sessions: [imported] } = await importSessionFile(new File([file], 'RECEIVED.CDS'), true, null);
    expect(imported!.id).not.toBe('original-id');
    expect(imported!.name).toBe('Mardi au pub');
    expect(saved.audio).toHaveLength(1);
    const back = saved.audio[0]!.blob;
    expect(back.type).toBe('audio/webm');
    // Compared by hand: toEqual walks 8 MB element by element for many seconds.
    const got = new Uint8Array(await back.arrayBuffer());
    expect(got.length).toBe(bytes.length);
    expect(got.findIndex((b, i) => b !== bytes[i])).toBe(-1);
  });

  it('leaves the audio out when the box is unticked', async () => {
    const file = await exported(new Blob([new Uint8Array(1000)], { type: 'audio/webm' }));
    await importSessionFile(file, false, null);
    expect(saved.meta).toHaveLength(1);
    expect(saved.audio).toHaveLength(0);
  });

  it('works without audio', async () => {
    const file = await exported(null);
    expect(file.size).toBe(packageSize(singleContent(session, null), [null]));
    const { sessions: [imported] } = await importSessionFile(file, true, null);
    expect(imported!.duration).toBe(12_600);
    expect(saved.audio).toHaveLength(0);
  });

  it('still reads a JSON file, audio in base64 (LEGACY READ, kept)', async () => {
    const { id: _id, ...rest } = session;
    const legacy = JSON.stringify({ schemaVersion: 1, session: rest, audioBase64: btoa('\x01\x02\x03'), audioMimeType: 'audio/mp4' });
    await importSessionFile(new File([legacy], 'old.cds'), true, null);
    expect(saved.meta[0]!.name).toBe('Mardi au pub');
    expect(Array.from(new Uint8Array(await saved.audio[0]!.blob.arrayBuffer()))).toEqual([1, 2, 3]);
    expect(saved.audio[0]!.blob.type).toBe('audio/mp4');
  });

  it('still reads the zip of one analysis (schema 2, LEGACY READ, kept), into the folder asked', async () => {
    const { buildZipBlob } = await import('./zip');
    const { id: _id, ...rest } = session;
    const zip = await buildZipBlob([
      { name: 'analysis.json', data: JSON.stringify({ schemaVersion: 2, stateSchemaVersion: 12, session: rest, audioMimeType: 'audio/webm' }) },
      { name: 'audio.webm', data: new Uint8Array([4, 5, 6]) },
    ]);
    const { createFolder, emptyTree } = await import('../session/sessionTree');
    tree.current = emptyTree();
    createFolder(tree.current, 'here', 'Here', null);
    const { sessions: [imported] } = await importSessionFile(new File([zip], 'two.cds'), true, 'here');
    expect(imported!.name).toBe('Mardi au pub');
    expect(Array.from(new Uint8Array(await saved.audio[0]!.blob.arrayBuffer()))).toEqual([4, 5, 6]);
    expect(tree.current.folders.here!.sessionIds).toEqual([imported!.id]);
  });

  // The receiver has not got the sender's cards: the versions recognised from
  // them travel with the analysis (Analysis.cardVersions, 2026-11-16).
  it('carries the ABC of the card versions its detections name, and leaves the original alone', async () => {
    const pick = { tuneId: 'card:g', settingId: 'card:g:h', title: 'mine', dance: '', meter: '4/4', meanScore: 0.9 };
    const withCard = {
      ...session,
      annotations: [{ ...pick, id: 'd', viterbiPick: pick, alternates: [{ ...pick, tuneId: '7', settingId: '77' }], evidence: [] }],
    } as unknown as Analysis;
    const file = await exportedContent(singleContent(withCard, null));
    const { sessions: [imported] } = await importSessionFile(file, false, null);
    expect(imported!.cardVersions).toEqual({ 'card:g:h': 'X:1\nT:Mine\nK:D\nDEFG|' });
    expect(withCard.cardVersions).toBeUndefined();
  });

  it('is a zip any tool can open: analyses.json and the recordings in audio/', async () => {
    const file = await exported(new Blob([new Uint8Array(1000)], { type: 'audio/webm' }));
    const { readZipBlob } = await import('./zip');
    expect((await readZipBlob(file)).map(i => i.name)).toEqual(['analyses.json', 'audio/0.webm']);
  });

  // ── Several, with their folders (2026-12-16) ──

  const other = { ...session, id: 'b', name: 'Jeudi' } as Analysis;
  const third = { ...session, id: 'c', name: 'Samedi' } as Analysis;
  /** A folder "Pubs" holding "Jeudi" and a sub-folder "Été" holding
   *  "Samedi"; "Mardi au pub" picked on its own beside them. */
  const set: Content = {
    // The child before its parent, on purpose: the import must not care.
    folders: [{ id: 'f2', name: 'Été', parentId: 'f1' }, { id: 'f1', name: 'Pubs', parentId: null }],
    analyses: [
      { session, folderId: null, audio: new Blob([new Uint8Array([1])], { type: 'audio/webm' }) },
      { session: other, folderId: 'f1', audio: null },
      { session: third, folderId: 'f2', audio: new Blob([new Uint8Array([3])], { type: 'audio/mp4' }) },
    ],
  };

  it('carries several analyses and their folders, made again inside the folder imported into', async () => {
    const { createFolder, emptyTree } = await import('../session/sessionTree');
    tree.current = emptyTree();
    createFolder(tree.current, 'here', 'Here', null);
    const file = await exportedContent(set);
    // Weighed from the analyses' own mime types, made with the recordings':
    // a few bytes apart, no more (packageSize).
    expect(Math.abs(file.size - packageSize(set, [1, null, 1]))).toBeLessThan(64);
    const { sessions: imported } = await importSessionFile(file, true, 'here');
    expect(imported.map(s => s.name)).toEqual(['Mardi au pub', 'Jeudi', 'Samedi']);
    expect(new Set(imported.map(s => s.id)).size).toBe(3);
    expect(imported.some(s => ['original-id', 'b', 'c'].includes(s.id))).toBe(false);

    const t = tree.current;
    const here = t.folders.here!;
    expect(here.sessionIds).toEqual([imported[0]!.id]);
    expect(here.folderIds).toHaveLength(1);
    const pubs = t.folders[here.folderIds[0]!]!;
    expect(pubs.name).toBe('Pubs');
    expect(pubs.id).not.toBe('f1');
    expect(pubs.sessionIds).toEqual([imported[1]!.id]);
    const ete = t.folders[pubs.folderIds[0]!]!;
    expect(ete.name).toBe('Été');
    expect(ete.sessionIds).toEqual([imported[2]!.id]);

    expect(saved.audio.map(a => a.id)).toEqual([imported[0]!.id, imported[2]!.id]);
    expect(saved.audio[1]!.blob.type).toBe('audio/mp4');
  });

  it('takes the whole import back out when a recording cannot be kept', async () => {
    failAudio.at = 1;
    const file = await exportedContent(set);
    await expect(importSessionFile(file, true, null)).rejects.toThrow('disk full');
    expect(saved.undone).toHaveLength(1);
    expect(saved.undone[0]!.sessions).toEqual(saved.meta.map(s => s.id));
    expect(saved.undone[0]!.folders).toHaveLength(2);
  });

  // ── A recording the file does not hold as announced (2026-12-29) ──

  it('imports the detections and says which recordings the file lacked, an empty one included', async () => {
    const { buildZipBlob } = await import('./zip');
    const { id: _id, ...rest } = session;
    const one = (name: string, audio: string | null) => ({ session: { ...rest, name }, folderId: null, audio, audioMimeType: audio && 'audio/webm' });
    const zip = await buildZipBlob([
      { name: 'analyses.json', data: JSON.stringify({ schemaVersion: 3, stateSchemaVersion: 13, folders: [], analyses: [
        one('Whole', 'audio/0.webm'), one('Gone', 'audio/1.webm'), one('Empty', 'audio/2.webm'), one('Never had one', null),
      ] }) },
      { name: 'audio/0.webm', data: new Uint8Array([1]) },
      { name: 'audio/2.webm', data: new Uint8Array(0) },
    ]);
    const done = await importSessionFile(new File([zip], 'x.cds'), true, null);
    expect(done.sessions.map(s => s.name)).toEqual(['Whole', 'Gone', 'Empty', 'Never had one']);
    expect(done.soundless).toEqual(['Gone', 'Empty']);
    expect(saved.audio).toHaveLength(1);
    // Not asked for, its absence is nothing to say.
    expect((await importSessionFile(new File([zip], 'x.cds'), false, null)).soundless).toEqual([]);
  });

  it('keeps a recording whose bytes were altered, and says so', async () => {
    const file = await exported(new Blob([new Uint8Array(1000).fill(7)], { type: 'audio/webm' }));
    const bytes = new Uint8Array(await file.arrayBuffer());
    bytes[bytes.lastIndexOf(7) - 10] = 8;
    const done = await importSessionFile(new File([bytes], 'x.cds'), true, null);
    expect(done.damagedSounds).toEqual(['Mardi au pub']);
    expect(done.damaged).toBe(false);
    expect(saved.audio[0]!.blob.size).toBe(1000);
  });

  it('puts a folder naming itself as its parent at the top, never inside itself', async () => {
    const { emptyTree } = await import('../session/sessionTree');
    tree.current = emptyTree();
    const file = await exportedContent({ folders: [{ id: 'f', name: 'Loop', parentId: 'f' }], analyses: [{ session, folderId: 'f', audio: null }] });
    await importSessionFile(file, false, null);
    const t = tree.current;
    expect(t.rootFolderIds).toHaveLength(1);
    const made = t.folders[t.rootFolderIds[0]!]!;
    expect(made.folderIds).toEqual([]);
    expect(made.sessionIds).toHaveLength(1);
  });

  it('refuses a package from a newer Cadence', async () => {
    const { buildZipBlob } = await import('./zip');
    const { NewerVersionError } = await import('./updateRequired');
    const zip = await buildZipBlob([{ name: 'analyses.json', data: JSON.stringify({ schemaVersion: 4, stateSchemaVersion: 13, folders: [], analyses: [] }) }]);
    await expect(importSessionFile(new File([zip], 'n.cds'), true, null)).rejects.toThrow(NewerVersionError);
  });
});
