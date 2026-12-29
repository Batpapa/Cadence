// What kind of audio the page makes, told to the system — Safari 16.4+ only
// (`navigator.audioSession`); elsewhere every call here does nothing. The
// Android app's audio focus, at the end, is the same idea on the other side.
//
// Why it matters on an iPhone: left to itself, WebKit files Web Audio under
// "ambient" sound, which the ring/silent switch mutes. <audio> elements play
// through it, so a muted phone played a session's passages and nothing else:
// the audio player (an AudioWorklet), the score's synth and the incipit were
// all dead silent, with no error anywhere. "playback" is the category of a
// music player, which is what Cadence is when it plays something.
//
// A live recording needs the microphone too, which "playback" does not allow:
// capture takes "play-and-record" for its whole duration and hands back "auto"
// after, so WebKit is free to choose again until the next play.

import { isNative } from '../native/platform';
import { holdUpdate } from './updateRequired';

type AudioSessionType ='auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';

function session(): { type: AudioSessionType } | undefined {
  // No `navigator` at all under Node before 21 — the nightly CI's Node 20,
  // where the capture test died on it (2026-10-18) while Node 26 passed.
  if (typeof navigator === 'undefined') return undefined;
  return (navigator as Navigator & { audioSession?: { type: AudioSessionType } }).audioSession;
}

let captures = 0;
/** A required update's screen waits while anything captures
 *  (updateRequired.ts): its reload would end the recording. */
let updateHold: (() => void) | null = null;

/** Before playing anything through Web Audio. Ignored during a capture. */
export function preferPlaybackSession(): void {
  const s = session();
  if (s && captures === 0 && s.type !== 'playback') s.type = 'playback';
}

/** abcjs plays every score and incipit through ONE shared context that it
 *  keeps at `window.abcjsAudioContext` (register-audio-context.js), created
 *  the first time it needs one — usually after an import or a soundfont
 *  download, so outside the tap. Safari only lets a context start inside the
 *  tap itself; started late, it refuses and the first press played nothing.
 *  Called synchronously from the tap, this creates or resumes that context
 *  then, and the playback session with it. */
export function unlockAbcjsAudio(): void {
  preferPlaybackSession();
  const w = window as Window & { abcjsAudioContext?: AudioContext; webkitAudioContext?: typeof AudioContext };
  const Ctor = window.AudioContext ?? w.webkitAudioContext;
  if (!w.abcjsAudioContext && Ctor) w.abcjsAudioContext = new Ctor();
  const ctx = w.abcjsAudioContext;
  const state = ctx?.state as string | undefined;
  if (ctx && (state === 'suspended' || state === 'interrupted')) void ctx.resume().catch(() => { /* refused: nothing to add */ });
  if (ctx) pauseWhenInterrupted(ctx);
}

/** Before opening the microphone. Pair with endCaptureSession(). */
export function beginCaptureSession(): void {
  captures++;
  updateHold ??= holdUpdate();
  const s = session();
  if (s) s.type = 'play-and-record';
}

/** Whether something holds the microphone, or a captured tab, right now —
 *  a live recording: the Play-along does not take it from under it. */
export function capturing(): boolean {
  return captures > 0;
}

export function endCaptureSession(): void {
  if (captures === 0) return;
  captures--;
  if (captures === 0) { updateHold?.(); updateHold = null; }
  const s = session();
  if (captures > 0) return;
  // A player started during the capture, and playing on: what it was refused
  // then is asked for now — the speaker's category, and Android's focus.
  if (s) s.type = soundHolder ? 'playback' : 'auto';
  if (focusHolder) requestFocus();
}

// ── One player at a time ─────────────────────────────────────────────────────
// A recording and a score opened over it, a passage and a card's attachment:
// every player says when it STARTS, and whoever was playing is paused, where
// it is (2026-12-29). At the start of the sound, not the opening of its
// window: a score is also read while the recording plays.
//
// Out of it: what is meant to go WITH another sound — a tapped note, the
// synced score's voice — and what makes none, the live and the Play-along.

let soundHolder: (() => void) | null = null;

/** A player starts. `pause` is how it is paused when another one does — the
 *  same function at every start. */
export function takeSound(pause: () => void): void {
  const previous = soundHolder;
  // First: the one paused below says it stopped, and must not be taken for
  // the one that starts.
  soundHolder = pause;
  if (previous !== pause) previous?.();
}

/** The player stopped, or paused. Another one's sound is left alone. */
export function leaveSound(pause: () => void): void {
  if (soundHolder === pause) soundHolder = null;
}

/** Whatever plays, paused: a player whose start cannot be seen is opening
 *  (YouTube's), or the headphones are gone. */
export function pauseSound(): void {
  const pause = soundHolder;
  soundHolder = null;
  pause?.();
}

/** How each native player is paused: one function an element. */
const nativePause = new WeakMap<HTMLMediaElement, () => void>();

function onNativePlay(e: Event): void {
  const el = e.target;
  // Paused again already: the play() that only unlocks an element inside the
  // tap (PassRow.tsx), before there is anything to play.
  if (!(el instanceof HTMLMediaElement) || el.paused || el.muted) return;
  let pause = nativePause.get(el);
  if (!pause) {
    const mine = (): void => el.pause();
    nativePause.set(el, pause = mine);
    el.addEventListener('pause', () => leaveSound(mine));
  }
  takeSound(pause);
}

/** Once, as a page starts: every <audio> and <video> of it takes the sound as
 *  it plays — heard here for all of them, those to come included — and the
 *  app's headphones being unplugged pauses whatever plays. No Android focus
 *  asked for a native player: Chromium does (below), and a second request from
 *  the same app would take it from its own. */
export function watchSound(): void {
  // Media events do not bubble, but they are captured.
  document.addEventListener('play', onNativePlay, true);
  if (isNative()) {
    void audioFocus()
      .then(m => m.onHeadphonesGone(pauseSound))
      .catch((err: unknown) => console.warn('[native] headphones not watched', err));
  }
}

const watched = new WeakSet<AudioContext>();

/** On an iPhone, a call or Siri freezes a context — 'interrupted' — while a
 *  player's own clock runs on, and WebKit may start it again by itself: paused
 *  instead, as on Android, and never resumed on our own. 'suspended' is ours,
 *  after every pause. */
export function pauseWhenInterrupted(ctx: AudioContext): void {
  if (watched.has(ctx)) return;
  watched.add(ctx);
  ctx.addEventListener('statechange', () => {
    if ((ctx.state as string) === 'interrupted') pauseSound();
  });
}

// ── Android app: the audio focus ─────────────────────────────────────────────
// Android shares the speaker by "focus": a player asks for it when it starts,
// and the one that had it pauses. Chromium asks on behalf of <audio> and
// <video> (measured on the emulator, 2026-10-15: its AudioFocusDelegate sits
// on Android's focus stack as soon as a session's recording plays), but an
// AudioContext never does — so the attachment player and the score's synth
// played over YouTube, and YouTube over them (reported 2026-10-12).
// These two are claimed here, through the app's own plugin (AudioFocusPlugin).
//
// Not for the short sounds — a tapped note, an incipit's two bars (which does
// take the sound from Cadence's own players): pausing someone's music for good
// over three seconds of sound would be worse than playing over it. And never during a live: in the app, a live may be
// recording that very music, from the device itself.

let focusHolder: (() => void) | null = null;
/** One import for every claim and release, so they reach the plugin in order. */
let focusModule: Promise<typeof import('../native/audioFocus')> | null = null;
const audioFocus = () => (focusModule ??= import('../native/audioFocus'));

function requestFocus(): void {
  if (!isNative() || captures > 0) return;
  void audioFocus()
    .then(m => m.requestAudioFocus(onAudioFocusLost))
    .catch((err: unknown) => console.warn('[native] audio focus not requested', err));
}

/** A Web Audio player starts playing: it takes the sound from Cadence's other
 *  players and, in the app, from the other apps — at the end of the capture
 *  under way, if there is one and it still plays. `pause` is how it is paused
 *  when another takes the sound. */
export function claimAudioFocus(pause: () => void): void {
  // Before the player it replaces is paused, whose release would otherwise
  // give back the focus asked for here.
  focusHolder = pause;
  takeSound(pause);
  requestFocus();
}

/** The player that claimed it stopped, or paused. Another one's claim is left
 *  alone. */
export function releaseAudioFocus(pause: () => void): void {
  leaveSound(pause);
  if (focusHolder !== pause) return;
  focusHolder = null;
  if (!isNative()) return;
  void audioFocus()
    .then(m => m.abandonAudioFocus())
    .catch(() => { /* nothing held */ });
}

/** For good or for a moment (a call): paused either way, never resumed on our
 *  own — nobody expects music to start again behind their back. */
function onAudioFocusLost(): void {
  const pause = focusHolder;
  focusHolder = null;
  pause?.();
}
