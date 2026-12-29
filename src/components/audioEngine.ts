// The library's own file, as text: an alias in webpack.config.js.
import signalsmithStretchSource from 'signalsmith-stretch.mjs?raw';
import type { FileEntry } from '../types';
import { effect } from '@preact/signals';
import { preferPlaybackSession, claimAudioFocus, releaseAudioFocus, pauseWhenInterrupted } from '../services/audioSession';
import { playbackGain, playbackVolumePercent } from '../services/playbackVolume';

// ── How the sound is made ────────────────────────────────────────────────────
// Signalsmith Stretch (npm `signalsmith-stretch`, MIT): its author's own Web
// Audio release, a WebAssembly time-stretcher in an AudioWorklet that plays a
// buffer by itself — tempo, transposition in (fractional) semitones, an A-B
// loop, all scheduled in the time the sound is HEARD, its own latency
// compensated. This engine only tells it what to play, and when.
//
// History, so nobody walks the same road again (2026-10-09). SoundTouch in a
// ScriptProcessorNode ran on the page's main thread and crackled throughout
// on a Galaxy A22. Moved to an AudioWorklet, it crackled for 2-3 s at every
// start (its JavaScript not yet optimised), clicked at every loop seam, at
// every stop and every seek — each fixed by hand in turn (warm-up, reserve,
// gain dips, output fades, deferred suspension) until the user asked whether
// we were reinventing the wheel. We were: a dedicated engine, compiled ahead
// of time, handles every one of these itself.
//
// No UI here (2026-10-10): the player's screen became Preact components
// (audioPlayer.tsx) and this is what was the sound half of the old
// hand-built player, unchanged in what it does.

let currentAudioCtx: AudioContext | null = null;
let currentDispose: (() => void) | null = null;

/** `playback`: this is listening, not playing an instrument, so a larger
 *  output buffer costs nothing and Chrome on Android takes one. */
function newPlayerContext(): AudioContext {
  return new AudioContext({ latencyHint: 'playback' });
}

export function stopCurrentAudio(): void {
  // Disconnect the node explicitly instead of relying on AudioContext.close()
  // alone — on some Android/Chrome builds close() didn't silence an in-flight
  // node immediately, letting a new instance's audio overlap the old one for
  // a moment (reported as "duplicated playback with a slight offset").
  currentDispose?.();
  void currentAudioCtx?.close();
  currentAudioCtx = null;
  currentDispose = null;
}

/** What a schedule() call can set (the library's README). Times in seconds:
 *  `output` on the context's clock, `input` and the loop in the file. */
interface StretchSchedule {
  output?: number;
  active?: boolean;
  input?: number;
  rate?: number;
  semitones?: number;
  loopStart?: number;
  loopEnd?: number;
}

/** The AudioWorkletNode the library returns, with the methods it attaches.
 *  It ships no types. */
type StretchNode = AudioWorkletNode & {
  schedule(change: StretchSchedule): Promise<unknown>;
  addBuffers(channels: Float32Array[]): Promise<number>;
  /** Input plus output latency, in seconds: how far ahead a change has to be
   *  scheduled to be taken exactly on time. */
  latency(): Promise<number>;
};

/** `moduleUrl`: where the library's AudioWorklet module is, when set — its
 *  own hook (createNode.moduleUrl); unset, it builds one from a Blob. */
type StretchFactory = ((ctx: BaseAudioContext) => Promise<StretchNode>) & { moduleUrl?: string };
let stretchFactory: Promise<StretchFactory> | null = null;

/** The library's file again, emitted as is by webpack: its AudioWorklet
 *  module. Loaded in a worklet, the file registers its processor itself (its
 *  "AudioWorklet side"), so nothing there depends on its source text. */
/** After the start's output time, how long before the region's end is sent
 *  to the node (sendState): a timer's slack, so that the start is behind the
 *  worklet's clock when the stop arrives. Nothing is heard of it — the stop
 *  itself is still scheduled at the region's exact end. */
const STOP_AFTER_START_MS = 30;

const STRETCH_WORKLET_URL = new URL('../../node_modules/signalsmith-stretch/SignalsmithStretch.mjs', import.meta.url).href;

/** The library, loaded as the very file it ships. Left to itself it builds its
 *  AudioWorklet module from its own functions' source text (`${Module}`) into
 *  a Blob URL — and /e/OS's Chromium refuses every worklet module from a blob:
 *  URL (2026-12-09, session/audio/pcmForwarder.worklet.js): no sound at all
 *  there. Hence `moduleUrl`, the library's own way to name a file instead.
 *
 *  The page side still comes through a Blob URL, as it always has (an import,
 *  which that Chromium allows): the file the library ships, untouched by the
 *  bundler's minifier, which would rewrite the source text the library reads
 *  were `moduleUrl` ever unset. */
function loadStretch(): Promise<StretchFactory> {
  stretchFactory ??= (async () => {
    const url = URL.createObjectURL(new Blob([signalsmithStretchSource], { type: 'text/javascript' }));
    const mod = await import(/* webpackIgnore: true */ url) as { default: StretchFactory };
    mod.default.moduleUrl = STRETCH_WORKLET_URL;
    return mod.default;
  })();
  return stretchFactory;
}

async function decodeAudio(entry: FileEntry, ctx: AudioContext): Promise<AudioBuffer> {
  const bytes = atob(entry.data);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i)!;
  return ctx.decodeAudioData(arr.buffer);
}

/** The buffer at `rate`, rendered by an OfflineAudioContext — the browser's
 *  own resampler, as decodeAudioData's. */
async function resampleTo(buffer: AudioBuffer, rate: number): Promise<AudioBuffer> {
  if (buffer.sampleRate === rate) return buffer;
  const ctx = new OfflineAudioContext(buffer.numberOfChannels, Math.ceil(buffer.duration * rate), rate);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  src.start();
  return ctx.startRendering();
}

function buildWaveformData(buffer: AudioBuffer, numBars = 120): number[] {
  const ch = buffer.getChannelData(0);
  const block = Math.floor(ch.length / numBars);
  const raw = Array.from({ length: numBars }, (_, i) => {
    let s = 0;
    for (let j = 0; j < block; j++) s += Math.abs(ch[i * block + j] ?? 0);
    return s / block;
  });
  const maxVal = Math.max(...raw, 1e-4);
  return raw.map(v => v / maxVal);
}

/** Tempo in %, transposition in semitones, fine pitch in cents. */
export interface AudioEffects { tempo: number; transpose: number; pitch: number }

/** One player's sound: a buffer, the region it loops or ends at, and the
 *  effects. `onPlayingChange` reports a stop the engine made by itself — the
 *  region's natural end, or another player taking the output over. */
export class AudioEngine {
  private audioCtx: AudioContext | null = null;
  private buffer: AudioBuffer | null = null;
  private stretch: StretchNode | null = null;
  /** The app's playback volume (playbackVolume.ts), between the node and the
   *  speakers — followed live, so the settings slider is heard as it moves. */
  private gain: GainNode | null = null;
  private unwatchVolume: (() => void) | null = null;
  /** How far ahead changes are scheduled — the node's own latency. */
  private lead = 0.1;

  // Where playback is, in the file's seconds: `anchorPos` comes out of the
  // node at context time `anchorOut`, advancing at `anchorRate` — the same
  // model the node keeps, re-anchored at every change sent to it.
  // `pausedPos` is the position while nothing plays.
  private anchorPos = 0;
  private anchorOut = 0;
  private anchorRate = 1;
  private pausedPos = 0;
  /** The region's natural end without repeat, as a timer: the node only
   *  falls silent there, and the player has to know it stopped. */
  private endTimer = 0;
  /** The node's own stop at the region's end, sent once playback is under
   *  way (sendState). */
  private stopTimer = 0;
  private suspendTimer = 0;

  private playing = false;
  /** A play() under way: the graph being built, the context waking. Not
   *  playing yet, and what a second press on the button takes back. */
  private starting = false;
  /** Bumped by each play and by whatever stops one: a play that comes back
   *  from a wait to another number gives up. */
  private request = 0;
  private repeat = true;
  duration = 1;
  private regionStart = 0;
  private regionEnd = 1;
  private effects: AudioEffects = { tempo: 100, transpose: 0, pitch: 0 };

  constructor(private readonly onPlayingChange: (playing: boolean) => void) {}

  private rate(): number { return this.effects.tempo / 100; }
  private semitones(): number { return this.effects.transpose + this.effects.pitch / 100; }
  /** The output device's own buffer — large on Android with `playback`. */
  private deviceLag(): number { return this.audioCtx?.outputLatency || this.audioCtx?.baseLatency || 0; }

  /** The position at the node's output at context time `at`. It loops
   *  between the region's bounds, so the position wraps the same way: past
   *  regionEnd, back to regionStart. */
  private positionAt(at: number): number {
    if (!this.playing) return this.pausedPos;
    const p = this.anchorPos + Math.max(0, at - this.anchorOut) * this.anchorRate;
    if (p < this.regionEnd) return p;
    if (!this.repeat) return this.regionEnd;
    return this.regionStart + ((p - this.regionEnd) % Math.max(this.regionEnd - this.regionStart, 1e-3));
  }

  /** The anchor brought up to what is heard now, before the region or the
   *  repeat changes: the time since the last one is folded into the loop as it
   *  WAS. Folded into the new one, any turn already made threw the position
   *  off — the loop let go of at 13 s of its third turn stopped at once. The
   *  node is told nothing: a handle being dragged comes here at every move. */
  private reanchor(): void {
    if (!this.playing || !this.audioCtx) return;
    const heard = this.audioCtx.currentTime - this.deviceLag();
    if (heard <= this.anchorOut) return;
    this.anchorPos = this.positionAt(heard);
    this.anchorOut = heard;
  }

  /** What is being HEARD — the playhead, and where a marker set "here" goes. */
  position(): number {
    return this.audioCtx ? this.positionAt(this.audioCtx.currentTime - this.deviceLag()) : this.pausedPos;
  }

  /** What will be heard `seconds` from now — for a sound started now that
   *  takes that long to come out (the score's voice, syncedScore.tsx). At the
   *  tempo, and round the loop. */
  positionAhead(seconds: number): number {
    return this.audioCtx ? this.positionAt(this.audioCtx.currentTime - this.deviceLag() + seconds) : this.pausedPos;
  }

  isPlaying(): boolean { return this.playing; }

  /** Playing, or about to: what a play button turns off. A press while it
   *  starts takes the start back — it used to ask for a second one. */
  isOn(): boolean { return this.playing || this.starting; }

  toggle(): void { if (this.isOn()) this.pause(); else void this.play(); }

  /** The decoded sound, to be read and never written: the loop editor's
   *  waveform (loopEditor.tsx), drawn from what is already in memory rather
   *  than decoded a second time. Null until loaded. */
  decoded(): AudioBuffer | null { return this.buffer; }

  /** Tells the node everything, effective `lead` from now — the node's own
   *  latency, so the change is taken exactly on time rather than "caught up"
   *  with. From `from` when given (a seek), else from wherever playback will
   *  be by then. A schedule() call drops whatever was scheduled after the
   *  moment it is CALLED (not after its own time: see the stop below), the
   *  region's end included, so this is the one place that schedules, and it
   *  re-arms that end every time. */
  private sendState(from?: number): void {
    const { stretch, audioCtx } = this;
    if (!stretch || !audioCtx) return;
    const out = audioCtx.currentTime + this.lead;
    const input = from ?? this.positionAt(out);
    this.anchorPos = input;
    this.anchorOut = out;
    this.anchorRate = this.rate();
    void stretch.schedule({
      output: out,
      active: true,
      input,
      rate: this.anchorRate,
      semitones: this.semitones(),
      // Equal bounds disable the loop (library README).
      loopStart: this.repeat ? this.regionStart : 0,
      loopEnd: this.repeat ? this.regionEnd : 0,
    });
    clearTimeout(this.endTimer);
    clearTimeout(this.stopTimer);
    if (!this.repeat) {
      const end = out + Math.max(0, this.regionEnd - input) / this.anchorRate;
      // The node's stop at the region's end is sent only once `out` has
      // passed, never with the start (2026-12-22): the library (1.3.2) cuts
      // its schedule at the time of the call, not at the change's own output
      // as its README says — `('outputTime' in objIn) ? … : currentTime` —
      // so a stop sent at once dropped the start, still `lead` ahead, and the
      // player played nothing at all without repeat: silent on a PC, where
      // the two messages reached the worklet within the same `lead`. Once
      // the start is under way it is behind `currentTime` and stays.
      this.stopTimer = window.setTimeout(() => {
        if (this.playing && this.stretch === stretch) void stretch.schedule({ output: end, active: false });
      }, (out - audioCtx.currentTime) * 1000 + STOP_AFTER_START_MS);
      this.endTimer = window.setTimeout(() => this.handleEnd(), (end - audioCtx.currentTime + this.deviceLag()) * 1000);
    }
  }

  /** An inactive node still runs its DSP on silence, so the context sleeps
   *  while nothing plays — a moment after a stop, never with it, so the node
   *  has faded out first. */
  private suspendSoon(): void {
    clearTimeout(this.suspendTimer);
    this.suspendTimer = window.setTimeout(() => {
      if (!this.playing && this.audioCtx?.state === 'running') void this.audioCtx.suspend();
    }, 400);
  }

  private setPlaying(playing: boolean): void {
    if (this.playing === playing) return;
    this.playing = playing;
    if (!playing) releaseAudioFocus(this.pauseForFocus);
    this.onPlayingChange(playing);
  }

  /** Gives up a play() under way, wherever it waits. */
  private cancelStart(): void {
    this.request++;
    if (!this.starting) return;
    this.starting = false;
    releaseAudioFocus(this.pauseForFocus);
    this.suspendSoon();
  }

  /** Another player, or another app (Android app), took the sound: as the
   *  pause button does. */
  private readonly pauseForFocus = (): void => this.pause();

  /** Pause and stop: the node goes inactive NOW — not `lead` ahead: the
   *  library then fades out as it catches up, rather than cutting. */
  private halt(): void {
    this.cancelStart();
    clearTimeout(this.endTimer);
    clearTimeout(this.stopTimer);
    this.setPlaying(false);
    if (this.stretch && this.audioCtx) void this.stretch.schedule({ output: this.audioCtx.currentTime, active: false });
    this.suspendSoon();
  }

  /** The region's natural end, without repeat: the node has already stopped
   *  itself (sendState scheduled it); the player catches up. */
  private handleEnd(): void {
    this.pausedPos = this.regionStart;
    this.setPlaying(false);
    this.suspendSoon();
  }

  private teardown(): void {
    this.cancelStart();
    clearTimeout(this.endTimer);
    clearTimeout(this.stopTimer);
    clearTimeout(this.suspendTimer);
    this.stretch?.disconnect();
    this.stretch = null;
    this.gain?.disconnect();
    this.gain = null;
    this.unwatchVolume?.();
    this.unwatchVolume = null;
    this.setPlaying(false);
  }

  /** One channel array per channel of the file. Copied into the worklet. */
  private loadInto(node: StretchNode, b: AudioBuffer): Promise<number> {
    return node.addBuffers(Array.from({ length: b.numberOfChannels }, (_, c) => b.getChannelData(c)));
  }

  /** The context and the node — built once, and again if another player's
   *  stopCurrentAudio() closed them under this one. */
  private async ensureGraph(): Promise<void> {
    if (this.audioCtx && this.audioCtx.state !== 'closed' && this.stretch) return;
    stopCurrentAudio();
    const ctx = newPlayerContext();
    pauseWhenInterrupted(ctx);
    this.audioCtx = ctx;
    currentAudioCtx = ctx;
    currentDispose = () => this.teardown();
    const create = await loadStretch();
    const node = await create(ctx);
    const gain = ctx.createGain();
    gain.gain.value = playbackGain();
    node.connect(gain);
    gain.connect(ctx.destination);
    this.gain = gain;
    this.unwatchVolume = effect(() => { gain.gain.value = playbackGain(playbackVolumePercent.value); });
    this.stretch = node;
    this.lead = await node.latency();
    if (this.buffer) await this.loadInto(node, this.buffer);
  }

  /** Decodes the file and readies the node, silent until play. The waveform
   *  is the file's outline, 120 bars normalised to the loudest. */
  async load(entry: FileEntry): Promise<{ duration: number; waveform: number[] }> {
    await this.ensureGraph();
    return this.adopt(await decodeAudio(entry, this.audioCtx!), 120);
  }

  /** The same, from samples already decoded — a stretch of a recording far
   *  too long to decode whole (score following, 2026-10-28). One array per
   *  channel. The node plays raw samples at the CONTEXT's rate, so they are
   *  brought to it first, as decodeAudioData does: a 44.1 kHz recording on a
   *  48 kHz device otherwise played 9 % fast and sharp, the score's cursor
   *  falling ever further behind (Curlews, 2026-10-28). */
  async loadSamples(channels: Float32Array[], sampleRate: number, bars = 120): Promise<{ duration: number; waveform: number[] }> {
    await this.ensureGraph();
    const b = this.audioCtx!.createBuffer(channels.length, channels[0]!.length, sampleRate);
    channels.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    return this.adopt(await resampleTo(b, this.audioCtx!.sampleRate), bars);
  }

  private async adopt(buffer: AudioBuffer, bars: number): Promise<{ duration: number; waveform: number[] }> {
    this.buffer = buffer;
    this.duration = buffer.duration;
    this.regionEnd = this.duration;
    await this.loadInto(this.stretch!, buffer);
    // Silent until the user hits play.
    this.suspendSoon();
    return { duration: this.duration, waveform: buildWaveformData(buffer, bars) };
  }

  async play(): Promise<void> {
    // First and synchronously: on an iPhone, Web Audio is otherwise muted by
    // the silent switch (audioSession.ts).
    preferPlaybackSession();
    claimAudioFocus(this.pauseForFocus);
    // Started first: building it anew takes the old graph down, which gives up
    // whatever play was under way — not this one.
    const graph = this.ensureGraph();
    const request = ++this.request;
    this.starting = true;
    try {
      await graph;
      if (request !== this.request) return;
      clearTimeout(this.suspendTimer);
      // Whatever its state says: after a pause it may still read 'running'
      // with a suspend() on its way. And WebKit's 'interrupted', after a call
      // or Siri, would play on a frozen clock, silent.
      await this.audioCtx?.resume();
      if (request !== this.request) return;
    } catch (e) {
      if (request === this.request) this.cancelStart();
      throw e;
    }
    if (!this.audioCtx || !this.stretch || !this.buffer) { this.cancelStart(); return; }
    this.starting = false;
    // Past the region's end there is nothing to play: from its start.
    if (this.pausedPos >= this.regionEnd) this.pausedPos = this.regionStart;
    // Playing BEFORE scheduling (sendState reads it), but told to the screen
    // only after: its first frame would otherwise read a stale anchor.
    this.playing = true;
    this.sendState(this.pausedPos);
    this.onPlayingChange(true);
  }

  pause(): void {
    if (!this.playing) { this.cancelStart(); return; }
    this.pausedPos = this.position();
    this.halt();
  }

  stop(): void {
    this.pausedPos = this.regionStart;
    this.halt();
  }

  seek(offsetSecs: number): void {
    const pos = Math.max(0, Math.min(offsetSecs, this.duration));
    this.pausedPos = pos;
    if (this.playing) this.sendState(pos);
  }

  /** The bounds, as the screen draws them — during a drag too, so the
   *  position wraps where the handle is. The node gets them at the next
   *  `applyRegion`. */
  setRegionBounds(start: number, end: number): void {
    this.reanchor();
    this.regionStart = start;
    this.regionEnd = end;
  }

  /** For a change of region or of repeat: carries on from where playback
   *  is, under the new bounds. */
  applyRegion(): void { if (this.playing) this.sendState(); }

  setRepeat(repeat: boolean): void {
    this.reanchor();
    this.repeat = repeat;
    this.applyRegion();
  }

  /** The sliders: taken at once while playing, read at the next play else. */
  setEffects(effects: AudioEffects): void {
    this.effects = effects;
    if (this.playing) this.sendState();
  }
}
