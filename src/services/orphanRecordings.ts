import type { AppState } from '../types';
import { collectUserSessionAudio, analyserAudio } from '../session/db';
import { analyserModuleOf } from '../session/model';
import { sessionRecordingSignal } from '../session/sessionStore';
import { collectTranscriptionAudio } from '../transcription/audioDb';
import { transcriptionAudio } from '../transcription/audioSync';
import { transcriptionModuleOf } from '../transcription/model';
import { snapshotStates } from './snapshotService';
import { buildZipBlob, audioExtension } from './zip';
import { downloadBlob } from './fileTransfer';
import { toDateStr } from '../utils';
import { appState } from '../store';

// ── Recordings nothing names any more (2026-12-29) ───────────────────────────
// A backup restored replaces the library and keeps every recording already on
// the device, on purpose: a later import may name them again. But nothing led
// to them any more — counted in the storage, never played, never freed, short of
// a reset. So they are shown, to be downloaded or deleted: by hand, always.

export interface OrphanRecording { id: string; from: 'analysis' | 'transcription'; blob: Blob }

/** The recordings on this device that neither the library nor one of its
 *  snapshots names. Not a recording in progress, nor one a crash left to be
 *  put together (recovery.ts): both are in the drafts or the chunks; and none
 *  at all while one is being made or imported, its sound written before its
 *  analysis. Rejects when the snapshots cannot be read: to a list one deletes
 *  from, « none » and « could not look » are opposite answers. */
export async function orphanRecordings(): Promise<OrphanRecording[]> {
  if (sessionRecordingSignal.peek()) return [];
  const user = appState.peek();
  const sessions = new Set<string>(), transcriptions = new Set<string>();
  const name = (s: AppState) => {
    for (const id of Object.keys(analyserModuleOf(s)?.sessions ?? {})) sessions.add(id);
    for (const id of Object.keys(transcriptionModuleOf(s)?.transcriptions ?? {})) transcriptions.add(id);
  };
  name(user);
  for await (const state of snapshotStates(user.id)) name(state);

  const held = await collectUserSessionAudio(user.id);
  const transcribed = await collectTranscriptionAudio(user.id);
  return [
    ...(held?.audio ?? [])
      .filter(a => !sessions.has(a.sessionId) && !(a.sessionId in held!.draftMimes) && !(a.sessionId in held!.draftNames))
      .map(a => ({ id: a.sessionId, from: 'analysis' as const, blob: a.blob })),
    // The take waiting to be transcribed has its own way back.
    ...(transcribed ?? [])
      .filter(a => !a.pending && !transcriptions.has(a.id))
      .map(a => ({ id: a.id, from: 'transcription' as const, blob: a.blob })),
  ];
}

/** Handed to the browser as files: the one, or an archive of them. Numbered:
 *  their names went with what named them. */
export async function downloadOrphans(list: OrphanRecording[]): Promise<void> {
  const files = list.map((o, i) => ({ name: `recording-${i + 1}.${audioExtension(o.blob.type)}`, data: o.blob }));
  if (files.length === 1) { downloadBlob(files[0]!.data, files[0]!.name); return; }
  const zip = await buildZipBlob(files);
  downloadBlob(new Blob([zip], { type: 'application/zip' }), `cadence-recordings-${toDateStr(new Date())}.zip`);
}

/** Deletes those of `list` still named by nothing: a library arriving from
 *  Drive since may have brought one's analysis back. */
export async function deleteOrphans(list: OrphanRecording[]): Promise<void> {
  const chosen = new Set(list.map(o => `${o.from}:${o.id}`));
  for (const o of await orphanRecordings()) {
    if (!chosen.has(`${o.from}:${o.id}`)) continue;
    await (o.from === 'analysis' ? analyserAudio : transcriptionAudio).forget(o.id);
  }
}
