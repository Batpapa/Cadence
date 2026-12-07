import { patchWebmDuration } from './webmDuration';
import { appendChunk, collectChunkCopies } from '../db';
import { reportSaveFailure } from '../../services/saveHealth';
import { RECORDER_TIMESLICE_MS } from '../sessionConfig';

// ── Session file recorder ─────────────────────────────────────────────────────
// MediaRecorder wrapper: negotiated mime type, 5-second chunks appended to
// IndexedDB as they arrive (a crash at 1h50 loses nothing), final Blob
// concatenation, and webm duration-metadata repair (MediaRecorder webm blobs
// have no duration header, which breaks seeking).

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4', // Safari
];

export function pickRecorderMime(): string {
  for (const mime of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return ''; // let the browser choose
}

/** Bitrate for the recorded file, in bits per second.
 *
 *  Left unset until 2026-09-08, which meant every browser picked its own — so
 *  the size of an hour of session was neither known nor stable. Now stated, and
 *  stated for a MONO stream (see sources.ts): the recording tap down-mixes, so
 *  this whole budget goes to one channel.
 *
 *  Opus at 64 kbit/s mono is transparent enough for a room full of instruments,
 *  which is the only thing this file ever contains. AAC (Safari's `audio/mp4`,
 *  the only other candidate) is a weaker codec at the same rate, so it gets
 *  more rather than a worse recording.
 *
 *  This is also why converting these files to MP3 would not shrink them: MP3
 *  loses to Opus at equal rate. The lever on size is the rate and the channel
 *  count, both of which are set right here.
 *
 *  Stereo (a captured tab or screen, 2026-12-07 — sources.ts) gets twice the
 *  budget: the 64 kbit/s was one channel's, and the source there is already
 *  a lossy stream (YouTube's Opus or AAC, 128-160 kbit/s stereo), which a
 *  second encoding at a low rate degrades audibly. ~58 MB an hour. */
export function recorderBitrate(mime: string, channels: 1 | 2 = 1): number {
  return (mime.includes('mp4') ? 96_000 : 64_000) * channels;
}

/** How long stop() waits for the recorder to say it has stopped. */
const STOP_TIMEOUT_MS = 5000;

export class SessionFileRecorder {
  private recorder: MediaRecorder;
  private recordingId: string;
  private seq = 0;
  private startedAt = 0;
  private pausedMs = 0;
  private pausedAt = 0;
  private pendingWrites: Promise<void>[] = [];
  readonly mimeType: string;

  constructor(stream: MediaStream, recordingId: string, channels: 1 | 2 = 1) {
    this.recordingId = recordingId;
    this.mimeType = pickRecorderMime();
    this.recorder = new MediaRecorder(stream, {
      ...(this.mimeType ? { mimeType: this.mimeType } : {}),
      audioBitsPerSecond: recorderBitrate(this.mimeType, channels),
    });
    this.recorder.ondataavailable = (e: BlobEvent) => {
      console.debug(`[rec] chunk ${this.seq}: ${e.data.size} bytes`);
      if (e.data.size === 0) return;
      // Keep recording whatever happens, but never again in silence: a chunk
      // that cannot be written is a hole in the recording, and the user is
      // told while there is still something to do about it (2026-10-01).
      const p = appendChunk(this.recordingId, this.seq++, e.data)
        .catch((err: unknown) => { reportSaveFailure('recording', err); });
      this.pendingWrites.push(p);
    };
  }

  start(): void {
    this.startedAt = Date.now();
    this.recorder.start(RECORDER_TIMESLICE_MS);
    document.addEventListener('visibilitychange', this.flushWhenHidden);
  }

  /** The page going out of sight is the last moment it surely runs: iOS may
   *  suspend it, or end it, right after. What the recorder holds since its
   *  last chunk (up to RECORDER_TIMESLICE_MS) goes to the database now. */
  private flushWhenHidden = () => {
    if (document.visibilityState === 'hidden' && this.recorder.state === 'recording') this.recorder.requestData();
  };

  pause(): void {
    if (this.recorder.state !== 'recording') return;
    this.recorder.pause();
    this.pausedAt = Date.now();
  }

  resume(): void {
    if (this.recorder.state !== 'paused') return;
    this.pausedMs += Date.now() - this.pausedAt;
    this.recorder.resume();
  }

  /** Stops and returns the final session file (duration-fixed for webm).
   *
   *  The chunks are LEFT in the database: they are the only copy until the
   *  caller has written that file, and the caller clears them once it has
   *  (LiveSession.stop/cancel). Until 2026-11-15 they went here, before
   *  anything was saved — an iPhone, after evenings of several hours, kept
   *  the analysis and lost the sound: whatever failed between here and the
   *  write (the tab killed, the write refused) left a draft with no chunks,
   *  and recovery saves those without a recording, as it must. */
  async stop(): Promise<{ blob: Blob; mimeType: string; durationMs: number }> {
    // Stopping directly from a paused state (no resume() in between) still
    // needs the trailing pause gap folded in.
    if (this.recorder.state === 'paused') this.pausedMs += Date.now() - this.pausedAt;

    document.removeEventListener('visibilitychange', this.flushWhenHidden);
    // A recorder already inactive — it stopped on its own, on an error — has
    // fired its `stop` already, and waiting for it hung the session in
    // "stopping" for good. And one that never answers is given a limit: the
    // chunks are in the database either way.
    const stopped = this.recorder.state === 'inactive' ? Promise.resolve() : new Promise<void>(resolve => {
      this.recorder.onstop = () => resolve();
      setTimeout(resolve, STOP_TIMEOUT_MS);
    });
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    await stopped;
    await Promise.all(this.pendingWrites);

    const durationMs = Date.now() - this.startedAt - this.pausedMs;
    // Copies, not the chunks as read: the file goes into the database and the
    // chunks are cleared right after (collectChunkCopies, iPhone).
    const chunks = await collectChunkCopies(this.recordingId);
    const mimeType = this.recorder.mimeType || this.mimeType || 'audio/webm';
    let blob = new Blob(chunks, { type: mimeType });
    console.debug(`[rec] final: ${chunks.length} chunks, ${blob.size} bytes, ${(durationMs / 1000).toFixed(1)}s, ${mimeType}`);

    if (mimeType.includes('webm')) {
      try {
        blob = await patchWebmDuration(chunks, mimeType, durationMs);
      } catch { /* seeking degraded but audio intact */ }
    }

    return { blob, mimeType, durationMs };
  }
}
