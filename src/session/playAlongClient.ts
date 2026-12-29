import { LiveCursor, LIVE_FOLLOW_DEFAULTS, type LiveEstimate } from './liveFollow';
import type { LiveFollowRequest, LiveFollowResponse } from './recognition/liveFollowWorker';
import { learnedSoundLevel, recordSoundLevel } from './micLevel';
import type { VersionWatchRequest, VersionWatchResponse } from './recognition/versionWatchWorker';
import { attachStampedPcmWorklet } from './audio/pcmWorklet';
import { openMicForMusic } from './audio/capture';
import { startContext } from './audio/sources';
import { t } from '../services/i18nService';
import { WakeLockManager } from '../services/wakeLock';
import { beginCaptureSession, endCaptureSession } from '../services/audioSession';
import { MemoryRecorder } from './audio/memoryRecorder';
import { ANALYSIS_SAMPLE_RATE, FF_SAMPLE_RATE_MIN, FF_SAMPLE_RATE_MAX } from './sessionConfig';
import type { LiveTap } from './audio/liveTap';

// ── Play-along: the score following what is being played, live ──────────────
// Since 2026-10-31 (the user; out of developer mode 2026-11-01). The microphone
// — its only source since then: a tab's sound, offered to the developer to
// try it on a video, is gone — through a worklet posting
// small chunks (CHUNK), stamped on the context's clock, to the live
// follower's worker (liveFollowWorker.ts: the unified decoder since
// 2026-12-08). Its estimates come back late: by the microphone's latency, the
// chunk, the decoder's and the follower's lags. The page
// carries each to the moment it draws (LiveCursor): what the microphone hears
// NOW is the sample the context will label
//     its time now + the output's latency + the input's,
// as a sample captured is output, in a pass-through, at the time it is
// labelled with — so the round trip is the two latencies. The browser says
// the output's (`outputLatency`); Chrome says the input's
// (`getSettings().latency`); the rest is the capture latency set by hand, kept on the
// device, and one frame of the screen's.
//
// During a live at the microphone (2026-12-27, the user), the sound is the
// live's, borrowed (borrowPlayAlong, liveTap.ts): no second microphone, and
// nothing of the live's to end — its tracks, its context, its capture and
// its device's learned level are the live's alone.

/** What the diagnostic line shows. */
export interface PlayAlongStatus {
  estimate: LiveEstimate | null;
  /** Seconds. Input: null when the browser does not say. */
  inputLatency: number | null;
  outputLatency: number;
  /** How far ahead of the last frame heard the cursor is drawn, seconds. */
  horizon: number | null;
  rate: number;
  /** Nothing heard for now: the live whose sound is borrowed is paused with
   *  the microphone given back (an iPhone), or the system holds its audio. */
  held: boolean;
}

export interface PlayAlong {
  /** On a live's sound (borrowPlayAlong) rather than a microphone of its own. */
  readonly borrowed: boolean;
  /** What to follow: one MIDI pitch per quaver of a pass, as drawn — again
   *  for another version, the source kept. */
  setScore(score: number[]): void;
  /** Where the music is now: a quaver of one pass with its fraction, or
   *  null — read by the score at every frame. Null while held. */
  position(): number | null;
  status(): PlayAlongStatus;
  /** Every version of the file followed too, to tell which one is being
   *  played (versionWatchWorker.ts): `onOffer` hears the one offered in
   *  place of `shown`, or null. Again replaces the watch before. */
  watchVersions(scores: number[][], shown: number, onOffer: (version: number | null) => void): VersionWatchHandle;
  /** A take of what the microphone hears, started now (2026-11-01, the
   *  user: the take kept on the card) — held in memory, on the stream the
   *  follower listens to: no second microphone; a live's recorded stream
   *  when borrowed. It ends with the source. */
  recordTake(): MemoryRecorder;
  /** How loud the microphone is now, 0-1 — the take's level meter, scaled as
   *  the analyser's own (MicSource.getLevel). */
  level(): number;
  /** What was heard, for the bench: JSON. */
  dump(): Promise<Blob>;
  stop(): void;
}

export interface VersionWatchHandle {
  /** Another version on screen. */
  setShown(shown: number): void;
  /** Turned down: not offered again. */
  mute(version: number): void;
  stop(): void;
}

/** One frame of the screen: what is drawn now is seen at the next. */
const DISPLAY_S = 1 / 60;
/** Samples a chunk of the microphone holds, at the context's rate: 21 ms at
 *  48 kHz, a follower frame — a longer buffer only makes the cursor later. */
const CHUNK = 1024;

const OFFSET_KEY = 'cadence_play_along_offset_ms';

/** Read once: the cursor asks at every frame. */
let offsetMs: number | null = null;

/** The capture latency set by hand — the correction of the cursor's lead,
 *  in ms: per device and for all its users (2026-11-01, the user),
 *  as the latencies it makes up for are. */
export function playAlongOffset(): number {
  if (offsetMs !== null) return offsetMs;
  try {
    const v = Number(localStorage.getItem(OFFSET_KEY));
    offsetMs = Number.isFinite(v) ? v : 0;
  } catch {
    offsetMs = 0;
  }
  return offsetMs;
}

export function setPlayAlongOffset(ms: number): void {
  offsetMs = Math.round(ms);
  try {
    // Absent rather than stored at 0, like the other device prefs.
    if (ms) localStorage.setItem(OFFSET_KEY, String(Math.round(ms)));
    else localStorage.removeItem(OFFSET_KEY);
  } catch { /* private mode: it lasts as long as the page */ }
}

/** Where the follower's sound comes from: a microphone of its own
 *  (startPlayAlong), or a live's (borrowPlayAlong). */
interface Feed {
  ctx: AudioContext;
  /** What the follower and the level meter plug into, and only unplug from. */
  input: AudioNode;
  /** Seconds; null when the browser does not say. */
  inputLatency(): number | null;
  /** What a take records. */
  recordingStream: MediaStream;
  recordingChannels: 1 | 2;
  borrowed: boolean;
  /** Gives back what the feed holds — of a borrowed one, only its watch. */
  release(): void;
}

/** Starts listening to the microphone — following nothing until
 *  `setScore`. Call it from the tap: it is asked for before anything is
 *  awaited — an iPhone's audio session must allow recording first.
 *  `onEnded`: the microphone went (unplugged, taken by the system).
 *  `closed`: the view closed while it opens — the microphone is given back at
 *  once, whatever is still waited for. */
export async function startPlayAlong(onEnded: () => void, closed?: AbortSignal): Promise<PlayAlong> {
  beginCaptureSession();
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  const wake = new WakeLockManager();
  let captured = true;
  // Everything given back, whatever got as far as being opened: a microphone
  // left open refused every other recording for the page (2026-12-29). Twice
  // is once.
  const release = () => {
    stream?.getTracks().forEach(trk => trk.stop());
    if (ctx && (ctx.state as string) !== 'closed') void ctx.close().catch(() => { /* closing */ });
    wake.stop();
    if (captured) { captured = false; endCaptureSession(); }
  };
  const goOn = () => { if (closed?.aborted) throw new DOMException('Closed while opening', 'AbortError'); };
  closed?.addEventListener('abort', release);
  try {
    stream = await openMicForMusic();
    goOn();
    ctx = playAlongContext();
    // Asked for until it runs, as a live's: an iPhone refuses now and then,
    // and leaves the asking unanswered while the system holds the audio.
    await startContext(ctx);
    goOn();
    // Unlike a live, nothing here waits for it to come back.
    if ((ctx.state as string) !== 'running') throw new Error(t('fileViewer.abc.playAlong.error.notStarted'));
    const track = stream.getAudioTracks()[0];
    const settings = (track?.getSettings?.() ?? {}) as MediaTrackSettings & { latency?: number };
    const inputLatency = typeof settings.latency === 'number' && settings.latency >= 0 ? settings.latency : null;
    const input = ctx.createMediaStreamSource(stream);
    const made = await follow({
      ctx, input, inputLatency: () => inputLatency, recordingStream: stream, recordingChannels: 1, borrowed: false,
      release: () => {
        try { input.disconnect(); } catch { /* already gone */ }
        release();
      },
    });
    if (closed?.aborted) made.client.stop();
    goOn();
    void wake.start();
    track?.addEventListener('ended', () => { if (made.end()) onEnded(); });
    return made.client;
  } catch (err) {
    release();
    throw err;
  } finally {
    closed?.removeEventListener('abort', release);
  }
}

function playAlongContext(): AudioContext {
  const ctx = new AudioContext();
  // A rate outside FolkFriend's range (sources.ts) gets a 48 kHz context,
  // which the browser resamples into — kept with the unified decoder, which
  // resamples any rate itself, by straight interpolation: the browser's
  // filters are the better way down from a very high rate.
  if (ctx.sampleRate < FF_SAMPLE_RATE_MIN || ctx.sampleRate > FF_SAMPLE_RATE_MAX) {
    void ctx.close().catch(() => { /* never started */ });
    return new AudioContext({ sampleRate: ANALYSIS_SAMPLE_RATE });
  }
  return ctx;
}

/** Listens to a live recording's sound (liveTap.ts) — the live's own
 *  graph, no microphone asked for. `onEnded`: the live stopped. Stopped, it
 *  unplugs its own nodes and nothing else: the live goes on as if it had
 *  never been there. */
export async function borrowPlayAlong(tap: LiveTap, onEnded: () => void): Promise<PlayAlong> {
  let made: Followed | null = null;
  let gone = false;
  const unwatch = tap.onClose(() => {
    if (made) { if (made.end()) onEnded(); return; }
    // While opening: told at once, and what was being opened let go below.
    gone = true;
    onEnded();
  });
  made = await follow({
    ctx: tap.context, input: tap.input, inputLatency: tap.inputLatency,
    recordingStream: tap.recordingStream, recordingChannels: tap.recordingChannels, borrowed: true,
    release: unwatch,
  });
  if (gone) {
    made.client.stop();
    throw new Error('the live stopped');
  }
  return made.client;
}

interface Followed {
  client: PlayAlong;
  /** Stops it, if it was not already; whether it was not. */
  end(): boolean;
}

/** The follower on `feed`: its worker, its worklet and its level meter. */
async function follow(feed: Feed): Promise<Followed> {
  const { ctx, input } = feed;
  const rate = ctx.sampleRate;
  const worker = new Worker(new URL('./recognition/liveFollowWorker.ts', import.meta.url), { type: 'module' });
  const channel = new MessageChannel();
  let cursor: LiveCursor | null = null;
  let last: { estimate: LiveEstimate; origin: number; heard: number } | null = null;
  let dumpWaiter: ((r: Extract<LiveFollowResponse, { type: 'dump' }>) => void) | null = null;
  /** This listening, as a take of the device's sound level (micLevel.ts). */
  const takeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  worker.onmessage = (e: MessageEvent<LiveFollowResponse>) => {
    const msg = e.data;
    if (msg.type === 'estimate') {
      last = msg;
      cursor?.update(msg.estimate);
    } else if (msg.type === 'level') {
      // Not of a live's sound: the live keeps its own take of it, and the
      // same sound would count twice in the device's level.
      if (!feed.borrowed) recordSoundLevel('mic', takeId, msg.take);
    } else if (msg.type === 'dump') {
      dumpWaiter?.(msg);
      dumpWaiter = null;
    } else {
      console.error('[play-along]', msg.message);
    }
  };
  // Handled here, not left to reach the page (recognitionClient.ts).
  worker.onerror = (e) => { e.preventDefault(); console.error('[play-along]', e.message); };
  const start: LiveFollowRequest = { type: 'start', rate, port: channel.port2, level: learnedSoundLevel('mic') };
  worker.postMessage(start, [channel.port2]);

  let node: Awaited<ReturnType<typeof attachStampedPcmWorklet>>;
  try {
    node = await attachStampedPcmWorklet(ctx, input, channel.port1, CHUNK);
  } catch (err) {
    worker.terminate();
    feed.release();
    throw err;
  }
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  input.connect(analyser);
  const levelData = new Uint8Array(analyser.fftSize);

  let watcher: Worker | null = null;
  const stopWatch = () => { watcher?.terminate(); watcher = null; };

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stopWatch();
    // Our own nodes only, one at a time: a borrowed input is the live's, to
    // plug into again (liveTap.ts).
    for (const n of [node, analyser]) {
      try { input.disconnect(n); } catch { /* not connected, or the context gone */ }
    }
    node.port.postMessage({ stop: true });
    worker.terminate();
    feed.release();
  };
  /** A borrowed context running no more: a live's pause that gave the
   *  microphone back, or the system's. Its clock stands still, and nothing
   *  comes. */
  const held = () => feed.borrowed && (ctx.state as string) !== 'running';

  const outputLatency = () => ctx.outputLatency || 0;
  /** The context's label of the sample the microphone hears now (above):
   *  what the device outputs now, plus the output's delay as measured off
   *  the context itself (audioOutputLag.ts) — `outputLatency` alone read 0
   *  for the first moments of a page (measured 2026-11-28), a cursor late by
   *  that much as play-along began. That sum is the time being rendered. */
  const heardNow = (): number => ctx.currentTime + (feed.inputLatency() ?? 0);
  /** That moment, plus the screen's frame and the offset, on the follower's
   *  clock (seconds from its first sample). */
  const musicNow = (): number | null => {
    if (!last) return null;
    return heardNow() + DISPLAY_S + playAlongOffset() / 1000 - last.origin / rate;
  };

  const client: PlayAlong = {
    borrowed: feed.borrowed,
    setScore: (score) => {
      cursor = new LiveCursor(score.length);
      last = null;
      const req: LiveFollowRequest = { type: 'score', score };
      worker.postMessage(req);
    },
    position: () => {
      // Held, no cursor rather than one standing where it was.
      if (held()) return null;
      const now = musicNow();
      return now === null || !cursor ? null : cursor.position(now);
    },
    status: () => {
      const now = musicNow();
      return {
        estimate: last?.estimate ?? null,
        inputLatency: feed.inputLatency(),
        outputLatency: outputLatency(),
        horizon: now === null || !last ? null : now - last.heard,
        rate,
        held: held(),
      };
    },
    watchVersions: (scores, shown, onOffer) => {
      stopWatch();
      const w = new Worker(new URL('./recognition/versionWatchWorker.ts', import.meta.url), { type: 'module' });
      watcher = w;
      const ch = new MessageChannel();
      w.onmessage = (e: MessageEvent<VersionWatchResponse>) => { if (watcher === w) onOffer(e.data.version); };
      w.onerror = (e) => { e.preventDefault(); console.error('[play-along] version watch', e.message); };
      const post = (req: VersionWatchRequest, transfer: Transferable[] = []) => w.postMessage(req, transfer);
      // (the follower's frames: 1024 samples at 48 kHz, whatever the context's rate)
      post({ type: 'start', scores, shown, fps: LIVE_FOLLOW_DEFAULTS.fps, port: ch.port2 }, [ch.port2]);
      const tap: LiveFollowRequest = { type: 'tap', port: ch.port1 };
      worker.postMessage(tap, [ch.port1]);
      return {
        setShown: (v) => post({ type: 'shown', shown: v }),
        mute: (v) => post({ type: 'mute', version: v }),
        stop: () => { if (watcher === w) stopWatch(); },
      };
    },
    level: () => {
      analyser.getByteTimeDomainData(levelData);
      let sum = 0;
      for (let i = 0; i < levelData.length; i++) {
        const v = (levelData[i]! - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / levelData.length) * 4);
    },
    recordTake: () => {
      const recorder = new MemoryRecorder(feed.recordingStream, feed.recordingChannels);
      recorder.start();
      return recorder;
    },
    dump: () => new Promise<Blob>((resolve) => {
      dumpWaiter = (r) => {
        const b64 = (a: Float32Array) => {
          const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
          let s = '';
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(s);
        };
        resolve(new Blob([JSON.stringify({
          // Version 2 (2026-12-08): the unified decoder's rows, frames of 1024
          // samples at `rate` (48 kHz); `origin` in the context's sample
          // frames, at `contextRate`; the follower told `latencyFrames`.
          kind: 'cadence-play-along', version: 2, feed: 'unified-f5', rate: r.rate, contextRate: rate, score: r.score, origin: r.origin,
          latencyFrames: r.latencyFrames, frames: r.levels.length, inputLatency: feed.inputLatency(), outputLatency: outputLatency(), offsetMs: playAlongOffset(),
          userAgent: navigator.userAgent,
          // Little-endian Float32, base64: frames × 48 pitch energies, and
          // each frame's mean square.
          features: b64(r.features), levels: b64(r.levels),
        })], { type: 'application/json' }));
      };
      const req: LiveFollowRequest = { type: 'dump' };
      worker.postMessage(req);
    }),
    stop,
  };
  return { client, end: () => { if (stopped) return false; stop(); return true; } };
}
