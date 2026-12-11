import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { initialLiveNotification } from './liveForeground';
import type { LiveNotificationState } from './liveNotification';

/**
 * A live on what the phone itself plays, in the Android app — what tab
 * capture is on a computer (asked for by the group, 2026-10-14). Android has
 * no getDisplayMedia; the samples come from the app's own plugin
 * (android/…/SystemAudioCapturePlugin.java, playback capture behind the
 * system's screen-capture consent), and are turned back here into the one
 * thing the live pipeline takes: a MediaStream. Everything downstream — the
 * meter, the recording, the recognition — is the microphone's path, unchanged.
 *
 * The samples cross the bridge in 100 ms chunks and play into a
 * MediaStreamAudioDestinationNode through a small worklet that buffers a
 * quarter of a second against the bridge's jitter. Nothing reaches the
 * speakers: the user already hears the app that plays.
 *
 * Imported dynamically, and only when the plugin exists (hasNativePlugin).
 */

interface SystemAudioCapturePlugin {
  start(opts: { notification: Omit<LiveNotificationState, 'elapsedMs' | 'paused'> }): Promise<{ sampleRate: number }>;
  stop(): Promise<void>;
  addListener(event: 'pcm', fn: (e: { data: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'ended', fn: () => void): Promise<PluginListenerHandle>;
}

const SystemAudioCapture = registerPlugin<SystemAudioCapturePlugin>('SystemAudioCapture');

/** What the plugin sends (SystemAudioCapture.java). Fixed, so the context
 *  feeding the stream can be built before the consent, at the right rate. */
const CAPTURE_SAMPLE_RATE = 48000;

/** The plugin refused for good: Android 9 or older. */
export class SystemAudioUnsupportedError extends Error {
  constructor() { super('system-audio-unsupported'); this.name = 'SystemAudioUnsupportedError'; }
}

const PROCESSOR_NAME = 'cadence-pcm-feeder';

/** The processor's file (pcmFeeder.worklet.js): emitted as is by webpack, and
 *  loaded by URL rather than from a Blob — see the file for why. */
const PROCESSOR_URL = new URL('./pcmFeeder.worklet.js', import.meta.url).href;

/** base64 16-bit little-endian mono → Float32. */
function decodeChunk(base64: string): Float32Array {
  const bin = atob(base64);
  const out = new Float32Array(bin.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const lo = bin.charCodeAt(2 * i);
    const hi = bin.charCodeAt(2 * i + 1);
    const v = (hi << 8) | lo;
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 0x8000;
  }
  return out;
}

export interface SystemAudioStream {
  stream: MediaStream;
  /** Ends the capture and the graph feeding the stream. */
  stop(): void;
}

/** Asks Android for the consent and opens the capture. Rejects with a
 *  NotAllowedError for a refusal — the same name a browser's share picker
 *  gives, so the live goes back to the library without a word, as there. */
export async function openSystemAudio(): Promise<SystemAudioStream> {
  const ctx = new AudioContext({ sampleRate: CAPTURE_SAMPLE_RATE });
  const listeners: PluginListenerHandle[] = [];
  let stopped = false;
  const teardown = () => {
    if (stopped) return;
    stopped = true;
    listeners.forEach(l => void l.remove());
    void ctx.close().catch(() => { /* already closed */ });
  };

  try {
    await ctx.audioWorklet.addModule(PROCESSOR_URL);
    // `prime`, `max`: pcmFeeder.worklet.js says what they are.
    const feeder = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
      numberOfInputs: 0,
      outputChannelCount: [1],
      processorOptions: { prime: CAPTURE_SAMPLE_RATE / 4, max: CAPTURE_SAMPLE_RATE * 2 },
    });
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 1;
    feeder.connect(dest);
    const track = dest.stream.getAudioTracks()[0]!;

    // Before start(): the first chunks follow its answer closely.
    listeners.push(await SystemAudioCapture.addListener('pcm', ({ data }) => {
      const pcm = decodeChunk(data);
      feeder.port.postMessage(pcm, [pcm.buffer]);
    }));
    listeners.push(await SystemAudioCapture.addListener('ended', () => {
      // The user's "Stop sharing", or the system's: what a browser does when
      // a shared tab closes — the track ends, and the live with it
      // (LiveStreamSource.watchTrack). A track stopped by script fires
      // nothing, so the event is sent by hand.
      teardown();
      track.stop();
      track.dispatchEvent(new Event('ended'));
    }));

    try {
      await SystemAudioCapture.start({ notification: initialLiveNotification() });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'denied') throw new DOMException('Capture refused', 'NotAllowedError');
      if (code === 'unsupported') throw new SystemAudioUnsupportedError();
      throw err;
    }
    if (ctx.state === 'suspended') await ctx.resume();

    return {
      stream: dest.stream,
      stop: () => {
        if (stopped) return;
        teardown();
        void SystemAudioCapture.stop().catch(() => { /* service already gone */ });
      },
    };
  } catch (err) {
    teardown();
    throw err;
  }
}
