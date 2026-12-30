import { patchWebmDuration } from './webmDuration';
import { repairLiveRecording } from './webmGapRepair';
import { recordChunk, retryHeldChunks, collectChunkCopies, collectChunks } from '../db';
import { reportSaveFailure, reportSaveRecovered } from '../../services/saveHealth';
import { RECORDER_TIMESLICE_MS } from '../sessionConfig';

/** How file() goes: the step it moves to (the holes found and repaired, or
 *  none and the chunks copied), and the share of the step in hand done. */
export interface StopProgress { step(key: 'repair' | 'copy'): void; ratio(r: number): void }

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

/** How long a sample is recorded for. */
const SAMPLE_MS = 400;

/** A moment of what recording `stream` would write, kept nowhere: the kind of
 *  file this device makes of it, for what it is to be joined to (resume.ts). */
export async function recordedSample(stream: MediaStream, channels: 1 | 2 = 1): Promise<Blob> {
  const mimeType = pickRecorderMime();
  const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: recorderBitrate(mimeType, channels) });
  const chunks: Blob[] = [];
  recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise<void>((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = e => reject((e as { error?: Error }).error ?? new Error('MediaRecorder'));
  });
  recorder.start();
  await new Promise(resolve => setTimeout(resolve, SAMPLE_MS));
  if (recorder.state !== 'inactive') recorder.stop();
  await stopped;
  return new Blob(chunks, { type: recorder.mimeType || mimeType });
}

/** How long stop() waits for the recorder to say it has stopped. */
const STOP_TIMEOUT_MS = 5000;

/** Timeslices without a chunk, the recording running, after which the
 *  recorder is taken for dead (20 s). Counted in timer turns, not on the
 *  clock: a page the system froze wakes to one late turn, with its chunks
 *  still to come. */
const SILENT_TURNS = 4;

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
      this.silentTurns = 0;
      if (this.silenceSaid) { this.silenceSaid = false; reportSaveRecovered('recorder'); }
      this.pendingWrites.push(this.write(this.seq++, e.data));
    };
    this.recorder.onerror = e => this.fellSilent((e as { error?: unknown }).error);
    // Replaced by stop()'s own: until then, nobody asked it to stop.
    this.recorder.onstop = () => this.fellSilent();
  }

  private silentTurns = 0;
  private silenceSaid = false;
  private watch: ReturnType<typeof setInterval> | undefined;

  /** Said, not started again: a second MediaRecorder makes a second file, with
   *  a header of its own, and the two put end to end are not one that plays. */
  private fellSilent(err: unknown = new DOMException('The recorder stopped', 'InvalidStateError')): void {
    if (this.silenceSaid) return;
    this.silenceSaid = true;
    reportSaveFailure('recorder', err);
  }

  /** Keep recording whatever happens, but never again in silence: a chunk that
   *  cannot be written is held in memory (db.ts, recordChunk) and tried again
   *  once another goes through, and the user is told while there is still
   *  something to do about it (2026-10-01). */
  private async write(seq: number, chunk: Blob): Promise<void> {
    try {
      await recordChunk(this.recordingId, seq, chunk);
    } catch (err) {
      this.refused = true;
      reportSaveFailure('recording', err);
      return;
    }
    if (this.refused) await this.catchUp();
  }

  /** A chunk was refused, and those refused are not all written yet. */
  private refused = false;

  private async catchUp(): Promise<void> {
    if (!await retryHeldChunks(this.recordingId)) return;
    this.refused = false;
    reportSaveRecovered('recording');
  }

  start(): void {
    this.startedAt = Date.now();
    this.recorder.start(RECORDER_TIMESLICE_MS);
    this.watch = setInterval(() => {
      if (this.recorder.state !== 'recording') this.silentTurns = 0;
      else if (++this.silentTurns >= SILENT_TURNS) this.fellSilent();
    }, RECORDER_TIMESLICE_MS);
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

  /** Stops: the chunks all in the database, the recording's mime type and
   *  length (pauses excluded). The file is made apart (file()), only when it is
   *  kept: the bounds are put on the passes from the chunks (2026-12-13).
   *
   *  The chunks are LEFT in the database: they are the only copy until the
   *  caller has written the file, and the caller clears them once it has
   *  (LiveSession.stop/cancel). Until 2026-11-15 they went here, before
   *  anything was saved — an iPhone, after evenings of several hours, kept
   *  the analysis and lost the sound: whatever failed between here and the
   *  write (the tab killed, the write refused) left a draft with no chunks,
   *  and recovery saves those without a recording, as it must. */
  async stop(): Promise<{ mimeType: string; durationMs: number }> {
    // Stopping directly from a paused state (no resume() in between) still
    // needs the trailing pause gap folded in.
    if (this.recorder.state === 'paused') this.pausedMs += Date.now() - this.pausedAt;

    document.removeEventListener('visibilitychange', this.flushWhenHidden);
    clearInterval(this.watch);
    this.recorder.onerror = null;
    this.recorder.onstop = null;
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
    if (this.refused) await this.catchUp();

    this.ended = {
      durationMs: Date.now() - this.startedAt - this.pausedMs,
      mimeType: this.recorder.mimeType || this.mimeType || 'audio/webm',
    };
    return this.ended;
  }

  private ended: { mimeType: string; durationMs: number } | null = null;

  /** The recording's file, once stopped: duration-fixed for webm, and its
   *  timestamp holes filled when it has any (webmGapRepair.ts). `progress`:
   *  how it goes, for the finishing modal — the holes looked for, then either
   *  repaired or (none) the chunks copied (finishingSteps.ts). */
  async file(progress?: StopProgress): Promise<Blob> {
    const { mimeType, durationMs } = this.ended ?? await this.stop();

    if (mimeType.includes('webm')) {
      // A device too busy to keep up leaves holes in the packets' timestamps,
      // which Chrome's player then plays straight through, drifting ahead of
      // the detections (webmGapRepair.ts). Its Duration and Cues come with
      // the repair. Null whenever there is nothing to repair or the repair is
      // not sure of itself: then exactly the path below, as before.
      //
      // Read from the chunks AS STORED, not from copies (2026-12-10, the
      // user's request): the repair reads them a slice at a time while they
      // are all still in the database, and what it returns is bytes of its
      // own — which is all the iPhone rule below asks of the file kept. So a
      // repaired recording never holds a copy of the whole original in memory,
      // only the repaired one: a file's size less at the peak (~30 MB an hour
      // from the microphone, ~60 of the device's sound).
      const repaired = await repairLiveRecording(
        new Blob(await collectChunks(this.recordingId), { type: mimeType }), durationMs,
        progress && { repairing: () => progress.step('repair'), ratio: progress.ratio },
      );
      if (repaired) {
        console.debug(`[rec] final (repaired): ${repaired.size} bytes, ${(durationMs / 1000).toFixed(1)}s, ${mimeType}`);
        return repaired;
      }
    }

    // Copies, not the chunks as read: the file goes into the database and the
    // chunks are cleared right after (collectChunkCopies, iPhone).
    progress?.step('copy');
    const chunks = await collectChunkCopies(this.recordingId, progress?.ratio);
    let blob = new Blob(chunks, { type: mimeType });
    console.debug(`[rec] final: ${chunks.length} chunks, ${blob.size} bytes, ${(durationMs / 1000).toFixed(1)}s, ${mimeType}`);
    if (mimeType.includes('webm')) {
      try {
        blob = await patchWebmDuration(chunks, mimeType, durationMs);
      } catch { /* seeking degraded but audio intact */ }
    }
    return blob;
  }
}
