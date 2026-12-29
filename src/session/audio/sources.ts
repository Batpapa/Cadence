import { openMicForMusic, openDeviceAudio } from './capture';
import { attachPcmWorklet } from './pcmWorklet';
import { FILE_CHUNK_S, ANALYSIS_SAMPLE_RATE, DEBUG_LIVE_AUDIO, FF_SAMPLE_RATE_MIN, FF_SAMPLE_RATE_MAX } from '../sessionConfig';
import { beginCaptureSession, endCaptureSession } from '../../services/audioSession';
import { isAppleTouchDevice } from '../../services/device';
import { isNative, hasNativePlugin } from '../../native/platform';
import { lendLiveTap } from './liveTap';

// ── PCM source abstraction ────────────────────────────────────────────────────
// The recognition pipeline consumes a stream of mono PCM chunks and its own
// sample counter — it never looks at the wall clock. Sources differ only in
// where samples come from and how fast they arrive.
//
// Design note: the interface hands sources a RecognitionSink instead of a bare
// onChunk callback so MicSource can keep the existing zero-copy fast path
// (worklet → MessagePort → worker, main thread out of the hot loop) with zero
// behaviour change in live mode. FileSource uses the acknowledged-chunk path,
// which gives natural backpressure. A future streaming decoder (WebCodecs
// AudioDecoder) can implement PcmSource the same way FileSource does.

export interface RecognitionSink {
  /** Zero-copy path: the sink receives chunks straight from an audio worklet. */
  connectWorkletPort(port: MessagePort): void;
  /** Acknowledged path: resolves once the worker has absorbed the chunk. */
  feedPcmWithAck(chunk: Float32Array): Promise<void>;
}

export interface PcmSource {
  readonly sampleRate: number;
  /** Total duration in seconds when known (file); undefined in live. */
  readonly duration?: number;
  /** Starts emission. Resolves when the source is wired (mic) or fully emitted (file). */
  start(sink: RecognitionSink): Promise<void>;
  stop(): void;
}

// ── Live stream sources (microphone, device audio) ───────────────────────────

/** A microphone lost to the system (LiveStreamSource.recoverLostTrack): asked
 *  for again this often, for as long as the recording lasts — no limit (the
 *  user, 2026-11-28: silence recorded is better than a recording that
 *  stopped). A video filmed meanwhile keeps the microphone the whole time it
 *  lasts, but the track only ends once the camera lets go (measured,
 *  2026-11-28) — so the first asking usually gets it back. */
const RECOVER_RETRY_MS = 1500;

/** A context that would not start is asked again this many times, this far
 *  apart, each asking given at most START_WAIT_MS — see startContext(). */
const START_ATTEMPTS = 4;
const START_RETRY_MS = 250;
const START_WAIT_MS = 1000;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Gets a live context running, or leaves it as it is — never throws.
 *
 *  An iPhone refuses now and then: resume() rejects with "InvalidStateError:
 *  Failed to start the audio device" (tester, 2026-11-29, one start in four,
 *  nothing different between them), and the session failed before it began.
 *  That rejection is WebKit's own when the system's audio output does not
 *  start (DefaultAudioDestinationNode::resume, read 2026-11-29) — a race with
 *  the audio session just switched to play-and-record for the microphone,
 *  WebKit bug 217606, where what worked was asking again until 'running'.
 *  Asked a few times, then given up on WITHOUT failing: the context stays
 *  stopped, which is what `stalled` describes, and the session starts paused
 *  by the system — resumed by itself if the context comes back, or with ▶,
 *  a tap, where it is asked again.
 *
 *  Each asking is bounded too: WebKit holds resume() unanswered for as long
 *  as the context is 'interrupted' (AudioContext::resumeRendering), and a
 *  start used to wait on it for ever. */
export async function startContext(ctx: AudioContext): Promise<void> {
  for (let i = 0; i < START_ATTEMPTS; i++) {
    const state = ctx.state as string;
    if (state === 'running' || state === 'closed') return;
    if (i > 0) await sleep(START_RETRY_MS);
    const asked = ctx.resume();
    try {
      await Promise.race([asked, sleep(START_WAIT_MS)]);
    } catch (err) {
      if (DEBUG_LIVE_AUDIO) console.log(`[live] contexte non demarre (essai ${i + 1}) :`, err);
    }
    asked.catch(() => { /* lost the race: said above, or by the next attempt */ });
  }
}

/** A track's input latency in seconds, as Chrome says it
 *  (`getSettings().latency`); null where the browser does not. */
function latencyOf(track: MediaStreamTrack | undefined): number | null {
  const settings = (track?.getSettings?.() ?? {}) as MediaTrackSettings & { latency?: number };
  return typeof settings.latency === 'number' && settings.latency >= 0 ? settings.latency : null;
}

/** Everything a live MediaStream needs, whatever produced it: the Web Audio
 *  graph, the VU meter, the recording tap and the worklet feed are identical
 *  for a microphone and for captured device audio. Subclasses differ by exactly
 *  one method — which stream to acquire.
 *  Two-phase: open() first (grabs the stream, fixes the sample rate), then
 *  start(). open() MUST be reached synchronously from a user gesture: device
 *  capture needs transient activation, and the mic prompt is better for it. */
export abstract class LiveStreamSource implements PcmSource {
  private _stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private recordingDest: MediaStreamAudioDestinationNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  /** The stream's two source nodes: one feeding the VU meter and the
   *  recording, one feeding the recognition worklet. Held so that a released
   *  pause can unplug them and plug a new stream in their place. */
  private recordInput: MediaStreamAudioSourceNode | null = null;
  private workletInput: MediaStreamAudioSourceNode | null = null;
  /** A borrower's way in (liveTap.ts): a node of the graph's own, fed by
   *  `recordInput` — by whichever stream is plugged in (plugIn) — so a
   *  borrower plugged in before a released pause or a lost microphone hears
   *  the next one. Pulled by nothing until one plugs into it. */
  private tapInput: GainNode | null = null;
  /** The current track's input latency (latencyOf), for a borrower's timing
   *  — the Play-along's cursor. Kept while no track is plugged in. */
  private trackLatency: number | null = null;
  private lent: { withdraw(): void } | null = null;
  private stopping = false;
  private capturing = false;
  private released = false;

  /** Acquires the stream. The only microphone/tab-specific step. */
  protected abstract openStream(): Promise<MediaStream>;
  /** Tag for debug logging. */
  protected abstract get label(): string;
  /** What is recorded, as chosen in the UI — what a borrower asks before
   *  borrowing the sound (the Play-along: PlayAlongView.tsx). */
  abstract readonly kind: LiveSourceKind;
  /** Whether a pause gives the microphone back — see suspend(). */
  protected get releasesOnPause(): boolean { return false; }

  /** Channels of the recorded file (recordingStream), for the recorders'
   *  bitrate: mono unless a subclass says otherwise — see open(). */
  get recordingChannels(): 1 | 2 { return 1; }

  /** Paused with the microphone given back to the system. */
  get micReleased(): boolean { return this.released; }

  /** Fired when the stream dies on its own — the user pressing the browser's
   *  own "Stop sharing" button, the shared tab closing, a device unplugged.
   *  Never fired by our own stop(). */
  onEnded: (() => void) | null = null;

  /** Fired when sound stops reaching the recording, and when it comes back —
   *  see `stalled`. LiveSession pauses the recording on the first and
   *  resumes it on the second. */
  onStall: ((stalled: boolean) => void) | null = null;
  private lastStalled = false;

  /** The context stopped on its own: iOS took the audio session over (a
   *  phone call, Siri, a system prompt — WebKit's 'interrupted') or suspended
   *  it, and nothing reaches the recorder, the meter or the recognition any
   *  more: the file goes on growing with nothing in it. A recording made that
   *  way came out as a 5-byte file (tester's iPhone, 2026-10-16; the same 5
   *  bytes as a Safari recorder fed by a suspended context, simulator,
   *  2026-10-15). Not while the pause holds the context suspended on purpose
   *  (releaseMic), nor once stopping. */
  get stalled(): boolean {
    const state = this.audioContext?.state as string | undefined;
    return !!state && state !== 'running' && state !== 'closed' && !this.released && !this.stopping;
  }

  private checkStall = (): void => {
    const now = this.stalled;
    if (now === this.lastStalled) return;
    this.lastStalled = now;
    this.onStall?.(now);
  };

  async open(): Promise<void> {
    // Synchronously, still inside the gesture: the iPhone's audio session must
    // allow recording before the microphone is asked for (audioSession.ts).
    this.capturing = true;
    beginCaptureSession();
    try {
      this._stream = await this.openStream();
    } catch (err) {
      // Unless stop(), pressed while the question was up, has handed it back.
      if (this.capturing) { this.capturing = false; endCaptureSession(); }
      throw err;
    }
    this.endIfStopped();
    this.audioContext = new AudioContext();
    // The context runs at the output device's rate, and FolkFriend refuses a
    // rate outside its range — silently: it went on assuming its default, and
    // a Mac whose audio interface was set to 88.2 or 96 kHz got recognition
    // computed on the wrong pitch. Such a device gets a 48 kHz context, which
    // the browser resamples into — kept since the unified decoder hears the
    // audio (2026-12-08): it resamples any rate itself, by straight
    // interpolation, and the browser's filters are the better way down from a
    // very high rate.
    if (this.audioContext.sampleRate < FF_SAMPLE_RATE_MIN || this.audioContext.sampleRate > FF_SAMPLE_RATE_MAX) {
      void this.audioContext.close().catch(() => { /* never started */ });
      this.audioContext = new AudioContext({ sampleRate: ANALYSIS_SAMPLE_RATE });
    }
    // Some browsers create suspended contexts outside a user gesture chain,
    // and an iPhone sometimes refuses to start one at all (startContext).
    await startContext(this.audioContext);
    this.endIfStopped();
    // Watched from here to the end: one that did not start, or stops later, is
    // said at once — see `stalled`.
    this.audioContext.addEventListener('statechange', this.checkStall);
    this.checkStall();

    const track = this._stream.getAudioTracks()[0];
    console.debug(`[${this.label}] track:`, track?.label, JSON.stringify(track?.getSettings?.() ?? {}));

    this.watchTrack(track);

    const src = this.audioContext.createMediaStreamSource(this._stream);
    this.recordInput = src;

    // VU meter tap (main thread, independent from the recognition path).
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 512;
    src.connect(this.analyser);

    // Recording tap: MediaRecorder consumes the graph's output, not the raw
    // track — recording a track that is simultaneously pulled by WebAudio
    // yields silence on some browsers. This way, what the VU meter shows is
    // exactly what lands in the file.
    this.recordingDest = this.audioContext.createMediaStreamDestination();
    // Mono (2026-09-08). This node defaults to TWO channels, so every session
    // was recorded in stereo — for a microphone, the same signal twice, and for
    // captured device audio, a stereo image nothing downstream ever uses: the
    // recognition worklet reads channel 0 alone, and clips are encoded mono.
    // Half the samples, no perceptible loss, and it is the file the user
    // downloads and (soon) may embed in their synced data.
    //
    // 'explicit' is what makes it a real down-mix rather than a channel being
    // dropped, and it is this node's spec default — set here anyway so the
    // intent survives someone reading only these two lines.
    //
    // Except for a captured tab or screen (2026-12-07, recordingChannels): a
    // produced recording, not a room, where the down-mix was heard.
    this.recordingDest.channelCount = this.recordingChannels;
    this.recordingDest.channelCountMode = 'explicit';
    this.recordingDest.channelInterpretation = 'speakers';
    src.connect(this.recordingDest);
    this.trackLatency = latencyOf(track);
  }

  /** stop() came while open() waited — for the permission, or for the context
   *  to start: what has come since has nobody left to end it (2026-12-29: a
   *  live dropped at the permission prompt, then allowed, recorded with no
   *  screen to show it). */
  private endIfStopped(): void {
    if (!this.stopping) return;
    this.stop();
    throw new DOMException('Stopped while opening', 'AbortError');
  }

  /** Lends this source's sound (liveTap.ts) until withdraw() or stop():
   *  whoever borrows it meanwhile hears it instead of asking for a second
   *  microphone — the Play-along, for now (2026-12-27). The analyser's live
   *  alone lends (liveSession.ts), once opened: the other recordings made of
   *  this class — a card's, the transcription's, the widget's — lend nothing,
   *  and are refused while a capture runs. Nothing after a stop: a source
   *  stopped while it was opening would otherwise lend a graph nobody will
   *  ever end. */
  lend(): void {
    if (this.stopping || this.lent || !this.audioContext || !this.recordingDest) return;
    this.tapInput = this.audioContext.createGain();
    this.recordInput?.connect(this.tapInput);
    this.lent = lendLiveTap({
      kind: this.kind,
      context: this.audioContext,
      input: this.tapInput,
      recordingStream: this.recordingDest.stream,
      recordingChannels: this.recordingChannels,
      inputLatency: () => this.trackLatency,
    });
  }

  /** Takes the sound back from its borrowers, which let go of it and finish
   *  what they record — called as soon as the live starts stopping, so a
   *  take's recorder has the seconds the context still runs to hand over its
   *  last chunk (recordMicModal.tsx's Take.stop has the same rule). Twice is
   *  once; stop() calls it too. */
  withdraw(): void {
    const lent = this.lent;
    this.lent = null;
    lent?.withdraw();
  }

  /** The source ending under us is a normal event for a captured surface (the
   *  browser's sharing bar has its own stop button) and an accident for a
   *  microphone — same handling either way. Our own stop() sets `stopping`
   *  first: track.stop() is specified NOT to fire this, but a source dying
   *  in the same tick for its own reasons would be indistinguishable. Only
   *  the CURRENT track counts: one given back by a released pause is history. */
  private watchTrack(track: MediaStreamTrack | undefined): void {
    if (!track) return;
    track.addEventListener('ended', () => {
      if (this.stopping || this._stream?.getAudioTracks()[0] !== track) return;
      if (this.recoversLostTrack) this.recoverLostTrack(); else this.onEnded?.();
    });
  }

  /** Whether a track that ends on its own is taken back rather than ending
   *  the recording — see recoverLostTrack(). */
  protected get recoversLostTrack(): boolean { return false; }

  /** Fired when the microphone was lost and is being taken back (true), and
   *  when it is back (false). The recording goes on meanwhile, in silence. */
  onMicLost: ((lost: boolean) => void) | null = null;
  private recovery: ReturnType<typeof setTimeout> | null = null;

  /** A microphone the system took away goes on recording — silence — and is
   *  taken back as soon as it can be (2026-11-28: a tester filming during a
   *  session, the user's call: "laisser le micro enregistrer un signal
   *  plat"). Measured on a Samsung A22 (Android 14, the app): the camera
   *  starts its video with a microphone of its own, which moves the input to
   *  another device; Chromium's AAudio stream is disconnected, reopened and
   *  disconnected again, about 150 times over a 12 s video, and the track
   *  ENDS when the camera lets go — and the recording stopped as if Stop had
   *  been pressed (onEnded, the end of a captured tab's).
   *
   *  The graph stays: the context runs on, the recorder reads `recordingDest`,
   *  which records silence while nothing feeds it, and the recognition worker
   *  pads its own timeline with silence when the next chunk comes in late
   *  (ffWorker.ts, padToWallClock) — the two stay in step with no pause.
   *  Asked for again every RECOVER_RETRY_MS until it comes back, or until the
   *  user stops: never given up on. */
  private recoverLostTrack(): void {
    if (this.recovery) return;
    this.recordInput?.disconnect();
    this.workletInput?.disconnect();
    this.recordInput = null;
    this.workletInput = null;
    const dead = this._stream;
    this._stream = null;            // before stop(): its 'ended' is history
    dead?.getTracks().forEach(trk => trk.stop());
    if (DEBUG_LIVE_AUDIO) console.log('[live] micro perdu, reprise…');
    this.onMicLost?.(true);
    const attempt = async () => {
      this.recovery = null;
      if (this.stopping) return;
      try {
        const stream = await this.openStream();
        if (this.stopping) { stream.getTracks().forEach(trk => trk.stop()); return; }
        const ctx = this.audioContext!;
        await startContext(ctx);   // not running: said by checkStall
        if (this.stopping) { stream.getTracks().forEach(trk => trk.stop()); return; }
        this.plugIn(ctx, stream);
        if (DEBUG_LIVE_AUDIO) console.log('[live] micro repris');
        this.onMicLost?.(false);
      } catch {
        if (!this.stopping) this.recovery = setTimeout(() => void attempt(), RECOVER_RETRY_MS);
      }
    };
    // Not at once: the system is still handing the input over.
    this.recovery = setTimeout(() => void attempt(), RECOVER_RETRY_MS);
  }

  /** A stream into the graph in place of the one gone: the meter, the
   *  recording and the recognition all read it from here on. */
  private plugIn(ctx: AudioContext, stream: MediaStream): void {
    const old = this._stream;
    this._stream = stream;
    old?.getTracks().forEach(trk => trk.stop());
    this.watchTrack(stream.getAudioTracks()[0]);
    this.recordInput = ctx.createMediaStreamSource(stream);
    if (this.analyser) this.recordInput.connect(this.analyser);
    if (this.recordingDest) this.recordInput.connect(this.recordingDest);
    if (this.tapInput) this.recordInput.connect(this.tapInput);
    this.trackLatency = latencyOf(stream.getAudioTracks()[0]);
    this.workletInput = ctx.createMediaStreamSource(stream);
    if (this.workletNode) this.workletInput.connect(this.workletNode);
  }

  get sampleRate(): number {
    return this.audioContext?.sampleRate ?? 48000;
  }

  /** The raw stream (recognition worklet input). */
  get stream(): MediaStream {
    if (!this._stream) throw new Error('source not opened');
    return this._stream;
  }

  /** Graph-routed stream for MediaRecorder (see open() for why). */
  get recordingStream(): MediaStream {
    if (!this.recordingDest) throw new Error('source not opened');
    return this.recordingDest.stream;
  }

  /** Signal level 0–1 for the VU meter (poll from UI). */
  getLevel(): number {
    if (!this.analyser) return 0;
    const data = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i]! - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / data.length) * 4);
  }

  async start(sink: RecognitionSink): Promise<void> {
    if (!this._stream || !this.audioContext) throw new Error('source not opened');
    const channel = new MessageChannel();
    sink.connectWorkletPort(channel.port1);
    // A source node of its own, as before: the worklet never shared the one
    // feeding the meter and the recording.
    this.workletInput = this.audioContext.createMediaStreamSource(this._stream);
    this.workletNode = await attachPcmWorklet(this.audioContext, this.workletInput, channel.port2);
  }

  /** Pause/resume gate the WORKLET, not the AudioContext.
   *
   *  Suspending the context was the obvious implementation and it is what this
   *  did until 2026-09-08. It does not come back: a MediaStreamAudioSourceNode
   *  feeding a suspended context is not guaranteed to deliver again once the
   *  context resumes, and in Chromium it frequently does not — the context
   *  reports `running`, the worklet keeps being called, and its input is empty
   *  forever after. Reported as "the analysis feed is stuck", still stuck three
   *  minutes later.
   *
   *  So the context now runs uninterrupted for the whole session and the
   *  processor simply stops forwarding. The recording tap is unaffected because
   *  MediaRecorder has its own pause(); the VU meter keeps reading, and the UI
   *  already pins it to zero while not recording. */
  async suspend(keepMic = false): Promise<void> {
    if (DEBUG_LIVE_AUDIO) console.log(`[live] suspend: ctx=${this.audioContext?.state} node=${!!this.workletNode}`);
    this.workletNode?.port.postMessage({ paused: true });
    // `keepMic`: the pause the system forced (a stall). The context is the
    // system's to give back, and watching it is how the end of the
    // interruption is seen — released and suspended by us, it would say
    // nothing.
    if (this.releasesOnPause && !keepMic) await this.releaseMic();
  }

  /** iPhone: a pause gives the microphone back, so the camera can film.
   *
   *  While a page captures the microphone, WebKit puts iOS's audio session in
   *  PlayAndRecord with the VideoChat mode — a video call, as far as the
   *  system is concerned — and the camera refuses to film "during a call"
   *  (tester, 2026-10-12: impossible during a live, paused or not; fine after
   *  Stop). Android gives the microphone to the app in front and hands
   *  the one behind silence, so filming already works there.
   *
   *  What WebKit looks at (MediaSessionManagerCocoa.mm, updateSessionState):
   *  an active capture source, a session type forced by the page — our own
   *  navigator.audioSession 'play-and-record' — or audio playing while the
   *  category is still PlayAndRecord, which a running context counts as. So
   *  all three go: the tracks are stopped, the session type handed back, and
   *  the context suspended. That last one is safe HERE and nowhere else: the
   *  reason this class never suspends (see above) is a stream source that
   *  does not deliver again, and this pause replaces the source anyway.
   *
   *  The recorder is untouched: it reads `recordingDest`, which stays, so the
   *  file goes on where it stopped once a new microphone is plugged in. */
  private async releaseMic(): Promise<void> {
    if (this.released || !this._stream) return;
    this.released = true;
    this.recordInput?.disconnect();
    this.workletInput?.disconnect();
    this.recordInput = null;
    this.workletInput = null;
    const old = this._stream;
    this._stream = null;            // before stop(): its 'ended', if any, is history
    old.getTracks().forEach(trk => trk.stop());
    if (this.capturing) { this.capturing = false; endCaptureSession(); }
    await this.audioContext?.suspend().catch(() => { /* closed under us: stop() is coming */ });
    if (DEBUG_LIVE_AUDIO) console.log(`[live] micro rendu: ctx=${this.audioContext?.state}`);
  }

  /** The other half of releaseMic(). Reached synchronously from the Resume
   *  tap, like open(): the session type has to allow recording before the
   *  microphone is asked for. Throws as getUserMedia does — refused, or
   *  NotReadableError, which iOS has been seen to raise on a second capture —
   *  leaving the pause as it was, so Resume can be tried again or Stop pressed. */
  private async reacquireMic(): Promise<void> {
    const ctx = this.audioContext;
    if (!ctx) throw new Error('source not opened');
    this.capturing = true;
    beginCaptureSession();
    let stream: MediaStream;
    try {
      stream = await this.openStream();
    } catch (err) {
      if (this.capturing) { this.capturing = false; endCaptureSession(); }
      throw err;
    }
    // Not running yet is not a failure: resume() below sees it as stalled.
    if (!this.stopping) await startContext(ctx);
    // Stopped meanwhile (the capture session is handed back already).
    if (this.stopping) {
      stream.getTracks().forEach(trk => trk.stop());
      throw new DOMException('Stopped while resuming', 'AbortError');
    }
    this.plugIn(ctx, stream);
    this.released = false;
  }

  async resume(): Promise<void> {
    if (this.released) await this.reacquireMic();
    // The context should never have stopped, but a browser may suspend it on
    // its own (backgrounded tab, autoplay policy) — resuming an already-running
    // context is a no-op, so this stays as a safety net.
    // 'interrupted' too: WebKit's own state for a context the system took over
    // (a phone call, Siri, an alarm), which never reads 'suspended'.
    // Refused, the recording comes out of the pause stalled, and LiveSession
    // puts it back in the system's pause (checkStall below).
    if (this.audioContext) await startContext(this.audioContext);
    if (DEBUG_LIVE_AUDIO) console.log(`[live] resume: ctx=${this.audioContext?.state} node=${!!this.workletNode} track=${this.trackState()}`);
    this.workletNode?.port.postMessage({ paused: false });
    // Out of the pause with a context still not running — `released` turned
    // false without any statechange to say so.
    this.checkStall();
  }

  /** Compact track diagnostics for the pause/resume trace. */
  private trackState(): string {
    const t = this._stream?.getAudioTracks()[0];
    return t ? `${t.readyState}/muted=${t.muted}/enabled=${t.enabled}` : 'none';
  }

  stop(): void {
    this.stopping = true;
    // First, while the context still runs: a borrower still on this sound
    // (LiveSession withdraws it sooner) lets go of it before the context
    // closes under it.
    this.withdraw();
    this.tapInput = null;
    this.onEnded = null;
    this.onMicLost = null;
    if (this.recovery) { clearTimeout(this.recovery); this.recovery = null; }
    this.checkStall();   // stopping: never stalled any more, said once
    this.onStall = null;
    if (this.capturing) { this.capturing = false; endCaptureSession(); }
    this._stream?.getTracks().forEach(trk => trk.stop());
    this._stream = null;
    this.recordInput = null;
    this.workletInput = null;
    this.released = false;
    this.workletNode?.disconnect();
    this.workletNode = null;
    void this.audioContext?.close().catch(() => { /* already closed */ });
    this.audioContext = null;
    this.analyser = null;
  }
}

/** Microphone: getUserMedia with music constraints. */
export class MicSource extends LiveStreamSource {
  readonly kind = 'mic';
  protected openStream(): Promise<MediaStream> { return openMicForMusic(); }
  protected get label(): string { return 'mic'; }
  /** iPhone and iPad only — see releaseMic(). Elsewhere the pause keeps the
   *  microphone, which is what the resume was built around. */
  protected get releasesOnPause(): boolean { return isAppleTouchDevice(); }
  /** Everywhere but the iPhone and iPad, which give the microphone back on
   *  every pause already, and where asking for it again outside a tap is not
   *  something to count on. A captured tab's end (DeviceAudioSource) is the
   *  user's own Stop: it is never taken back. */
  protected get recoversLostTrack(): boolean { return !isAppleTouchDevice(); }
}

/** A browser tab, a window, or a whole screen's system audio — whatever the
 *  user picks in the browser's own share dialog. Chromium only; see
 *  openDeviceAudio() for what the other browsers do instead.
 *  In the Android app: what the phone's other apps play, through the app's own
 *  plugin (native/systemAudioCapture.ts). */
export class DeviceAudioSource extends LiveStreamSource {
  /** Ends the app's capture, which stopping the stream's track cannot reach. */
  private releaseNative: (() => void) | null = null;
  readonly kind = 'device';

  protected async openStream(): Promise<MediaStream> {
    // The browser's branch first and without an await before it: the share
    // picker needs the tap's transient activation (see openDeviceAudio).
    if (!isNative()) return openDeviceAudio();
    const { openSystemAudio } = await import('../../native/systemAudioCapture');
    const capture = await openSystemAudio();
    this.releaseNative = capture.stop;
    return capture.stream;
  }

  protected get label(): string { return 'device'; }

  /** Stereo from the browser's share dialog (capture.ts says why). Not from
   *  the Android app, whose capture is mono at the source (SystemAudioCapture
   *  .java): a second channel would only be the first one again. */
  get recordingChannels(): 1 | 2 { return isNative() ? 1 : 2; }

  stop(): void {
    super.stop();
    this.releaseNative?.();
    this.releaseNative = null;
  }
}

/** The two live sources, as chosen in the UI. A file import is not one of
 *  these: it runs through ImportSession, not LiveSession. */
export type LiveSourceKind = 'mic' | 'device';

export function createLiveSource(kind: LiveSourceKind): LiveStreamSource {
  return kind === 'device' ? new DeviceAudioSource() : new MicSource();
}

/** Whether the device-audio option is worth offering at all. False on iOS and
 *  Android's browsers, where getDisplayMedia does not exist. True in Firefox
 *  and Safari desktop, which HAVE the API but silently return no audio track —
 *  that case can only be caught after the fact, as NoCapturedAudioError.
 *  True in the Android app once its native side has the capture (an older
 *  install running today's page over the air does not). */
export function canCaptureDeviceAudio(): boolean {
  if (isNative()) return hasNativePlugin('SystemAudioCapture');
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;
}

// ── FileSource ────────────────────────────────────────────────────────────────

/** Decoded-file source: streams sequential chunks as fast as the worker
 *  absorbs them (per-chunk acknowledgement = backpressure). The constructor
 *  takes raw PCM so emission logic stays unit-testable without Web Audio. */
export class FileSource implements PcmSource {
  private cancelled = false;

  constructor(
    private readonly pcm: Float32Array,
    readonly sampleRate: number,
  ) {}

  get duration(): number {
    return this.pcm.length / this.sampleRate;
  }

  /** Decode an audio file to mono PCM at the analysis rate.
   *  decodeAudioData resamples to the OfflineAudioContext rate automatically
   *  (never resample manually) and detaches the input ArrayBuffer. */
  static async fromFile(file: Blob, targetSampleRate = ANALYSIS_SAMPLE_RATE): Promise<FileSource> {
    const arrayBuf = await file.arrayBuffer();
    const ctx = new OfflineAudioContext(1, 1, targetSampleRate);
    const decoded = await ctx.decodeAudioData(arrayBuf);

    // Mix down to mono.
    const len = decoded.length;
    const pcm = new Float32Array(len);
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < len; i++) pcm[i]! += data[i]! / decoded.numberOfChannels;
    }
    return new FileSource(pcm, targetSampleRate);
  }

  async start(sink: RecognitionSink): Promise<void> {
    const chunkSize = Math.round(FILE_CHUNK_S * this.sampleRate);
    for (let off = 0; off < this.pcm.length && !this.cancelled; off += chunkSize) {
      // slice() copies: transferring a subarray's buffer would detach the whole file.
      const chunk = this.pcm.slice(off, Math.min(off + chunkSize, this.pcm.length));
      await sink.feedPcmWithAck(chunk);
    }
  }

  stop(): void {
    this.cancelled = true;
  }
}

/** Prefers chunk-by-chunk decoding (StreamingFileSource — memory bounded by
 *  chunk size, not file duration) over the one-shot FileSource/decodeAudioData
 *  path, falling back automatically when WebCodecs or the file's codec isn't
 *  supported. Never a regression: the fallback is exactly what ran before.
 *  Dynamic import: web-demuxer only needs to load for users who actually
 *  import a file, same convention as the other heavy/occasional deps (abcjs,
 *  audioPlayer.tsx) — keeps it out of the eagerly-loaded main bundle. */
export async function createFileSource(file: File): Promise<PcmSource> {
  const { StreamingFileSource } = await import('./streamingFileSource');
  return (await StreamingFileSource.tryCreate(file)) ?? FileSource.fromFile(file);
}

// ── File helpers ──────────────────────────────────────────────────────────────

/** How long the duration probe may take before the answer is "unknown". */
const PROBE_TIMEOUT_MS = 10_000;

/** Duration in seconds via metadata only (no decode) — for the memory guard.
 *  Returns null when the browser cannot read the file's metadata — or does
 *  not say within PROBE_TIMEOUT_MS: Safari on iOS may answer a blob URL with
 *  neither `loadedmetadata` nor `error`, and the import waited for ever. */
export function probeAudioDuration(file: Blob): Promise<number | null> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (duration: number | null) => {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      URL.revokeObjectURL(url);
      resolve(duration);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => done(null);
    timer = setTimeout(() => done(null), PROBE_TIMEOUT_MS);
    audio.src = url;
  });
}

/** True when the browser can play this file back (analysis may still work otherwise). */
export function canPlayFile(file: File): boolean {
  if (!file.type) return true; // unknown type — let the player try
  return new Audio().canPlayType(file.type) !== '';
}
