import { WORKLET_CHUNK_SAMPLES, DEBUG_LIVE_AUDIO } from '../sessionConfig';

// ── PCM forwarding AudioWorklet ───────────────────────────────────────────────
// The processor does NO computation: it accumulates 128-sample render quanta
// and posts transferable Float32Array chunks, each with the moment it was
// captured (CapturedChunk), straight to the recognition
// worker through a dedicated MessagePort — the main thread stays out of the
// hot loop. Each processor is a file of its own, loaded by URL — never from a
// Blob URL, which /e/OS's Chromium refuses for a worklet (2026-12-09: no
// recording could start there; pcmForwarder.worklet.js has the details).

const PROCESSOR_NAME = 'cadence-pcm-forwarder';

/** What it posts: float samples, and `Date.now()` once the last was in. */
export interface CapturedChunk { buffer: ArrayBuffer; at: number }

/** The processor's file (pcmForwarder.worklet.js): emitted as is by webpack,
 *  under a name that changes with its content. Read here, at import: tests
 *  stub `URL` afterwards. */
const PROCESSOR_URL = new URL('./pcmForwarder.worklet.js', import.meta.url).href;

/**
 * Attaches a PCM-forwarding worklet to the stream and wires its output port.
 * Returns the node and the AudioContext (caller owns both lifecycles).
 * `workerPort` should be one end of a MessageChannel whose other end went to
 * the recognition worker.
 */
/** `input` is the stream's source node, made by the caller: on an iPhone a
 *  pause gives the microphone back and the resume plugs a new one in its place
 *  (sources.ts), so the caller has to be the one holding it. */
export async function attachPcmWorklet(
  audioContext: AudioContext,
  input: AudioNode,
  workerPort: MessagePort,
): Promise<AudioWorkletNode> {
  await audioContext.audioWorklet.addModule(PROCESSOR_URL);

  const node = new AudioWorkletNode(audioContext, PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    // The processor reads inputs[0][0] — channel 0 and nothing else. Left to
    // its defaults ('max'/2) a stereo stream would therefore be analysed as
    // its LEFT CHANNEL ONLY. 'explicit' + channelCount 1 makes Web Audio
    // downmix to mono before the processor sees anything. No-op for the
    // microphone (it already asks for channelCount: 1), load-bearing for a
    // captured tab, which is stereo whether we like it or not.
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { chunkSize: WORKLET_CHUNK_SAMPLES, debug: DEBUG_LIVE_AUDIO },
  });
  node.port.postMessage({ port: workerPort }, [workerPort]);
  input.connect(node);
  return node;
}

// ── Small stamped chunks, for following live ─────────────────────────────────
// The Play-along (session/liveFollow.ts) is late by whatever sits in a buffer:
// the chunks above hold 340 ms, longer than a quaver of a reel. These hold one
// follower frame (1024 samples, 21 ms at 48 kHz) and say when it ends on
// the context's clock (`end`, in sample frames) — what lets the page carry
// the score's position to the moment it draws. A processor of its own: the
// recognition's worker takes the chunks above, stamped on the wall clock.

const STAMPED_NAME = 'cadence-pcm-stamped';

/** The processor's file (pcmStamped.worklet.js), as PROCESSOR_URL's. */
const STAMPED_URL = new URL('./pcmStamped.worklet.js', import.meta.url).href;

/** What the stamped worklet posts: `chunkSize` samples, and the context's
 *  sample frame just after the last of them. */
export interface StampedChunk { pcm: Float32Array; end: number }

/** The processor's module, loaded once a context: a live's context lends
 *  itself to every Play-along opened during the live (liveTap.ts). */
const stampedLoaded = new WeakMap<BaseAudioContext, Promise<void>>();

/** Attaches a worklet posting `chunkSize`-sample mono chunks of `input`,
 *  stamped (StampedChunk), straight to `workerPort`. Posting `{ stop: true }`
 *  to the node's port ends its processor — for a context that goes on
 *  without it. */
export async function attachStampedPcmWorklet(
  audioContext: AudioContext,
  input: AudioNode,
  workerPort: MessagePort,
  chunkSize: number,
): Promise<AudioWorkletNode> {
  let loaded = stampedLoaded.get(audioContext);
  if (!loaded) {
    loaded = audioContext.audioWorklet.addModule(STAMPED_URL);
    stampedLoaded.set(audioContext, loaded);
    // Refused (an engine that will not load it): asked again next time.
    loaded.catch(() => stampedLoaded.delete(audioContext));
  }
  await loaded;
  const node = new AudioWorkletNode(audioContext, STAMPED_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    // Mono before the processor, as above: a captured tab is stereo.
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { chunkSize },
  });
  node.port.postMessage({ port: workerPort }, [workerPort]);
  input.connect(node);
  return node;
}
