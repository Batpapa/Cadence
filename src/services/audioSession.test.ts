// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The Android app's audio focus: who holds it, who gets paused, and never
// during a live. The native side is mocked — what is tested is the page's
// bookkeeping, which decides which player a loss of focus stops.

// Shared with the mock factories, which vitest hoists above everything else.
const { requests, abandons, headphones, env } = vi.hoisted(() => ({
  requests: [] as Array<() => void>,
  abandons: { count: 0 },
  headphones: { gone: (() => {}) as () => void },
  env: { native: true },
}));

vi.mock('../native/platform', () => ({ isNative: () => env.native }));
vi.mock('../native/audioFocus', () => ({
  requestAudioFocus: (onLost: () => void) => { requests.push(onLost); return Promise.resolve(); },
  abandonAudioFocus: () => { abandons.count++; return Promise.resolve(); },
  onHeadphonesGone: (pause: () => void) => { headphones.gone = pause; return Promise.resolve(); },
}));

const flush = () => new Promise(r => setTimeout(r, 0));

describe('audio focus (Android app)', () => {
  beforeEach(async () => {
    vi.resetModules();
    env.native = true;
    requests.length = 0;
    abandons.count = 0;
  });

  it('pauses the player that claimed it when the focus is lost', async () => {
    const { claimAudioFocus } = await import('./audioSession');
    const pause = vi.fn();
    claimAudioFocus(pause);
    await flush();
    expect(requests).toHaveLength(1);
    requests[0]!();
    expect(pause).toHaveBeenCalledOnce();
    // Already handed back: a second loss pauses nobody.
    requests[0]!();
    expect(pause).toHaveBeenCalledOnce();
  });

  it('pauses the player another one replaces, and keeps the focus the new one asked for', async () => {
    const { claimAudioFocus, releaseAudioFocus } = await import('./audioSession');
    // Paused, a player says so.
    const first: () => void = vi.fn(() => releaseAudioFocus(first));
    const second = vi.fn();
    claimAudioFocus(first);
    claimAudioFocus(second);
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    await flush();
    expect(abandons.count).toBe(0);
    requests.at(-1)!();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it('gives the focus back when the holder stops', async () => {
    const { claimAudioFocus, releaseAudioFocus } = await import('./audioSession');
    const pause = vi.fn();
    claimAudioFocus(pause);
    releaseAudioFocus(pause);
    await flush();
    expect(abandons.count).toBe(1);
    requests[0]!();
    expect(pause).not.toHaveBeenCalled();
  });

  it('never claims it during a capture (a live may be recording that very music)', async () => {
    const { claimAudioFocus, releaseAudioFocus, beginCaptureSession, endCaptureSession } = await import('./audioSession');
    const stopped = vi.fn();
    beginCaptureSession();
    claimAudioFocus(stopped);
    await flush();
    expect(requests).toHaveLength(0);
    releaseAudioFocus(stopped);
    endCaptureSession();
    claimAudioFocus(vi.fn());
    await flush();
    expect(requests).toHaveLength(1);
  });

  it('asks at the end of the capture for a player started during it, if it still plays', async () => {
    const { claimAudioFocus, releaseAudioFocus, beginCaptureSession, endCaptureSession } = await import('./audioSession');
    const pause = vi.fn();
    beginCaptureSession();
    claimAudioFocus(pause);
    endCaptureSession();
    await flush();
    expect(requests).toHaveLength(1);
    requests[0]!();
    expect(pause).toHaveBeenCalledOnce();

    const stopped = vi.fn();
    beginCaptureSession();
    claimAudioFocus(stopped);
    releaseAudioFocus(stopped);
    endCaptureSession();
    await flush();
    expect(requests).toHaveLength(1);
  });

  it('does nothing in a browser', async () => {
    env.native = false;
    const { claimAudioFocus } = await import('./audioSession');
    claimAudioFocus(vi.fn());
    await flush();
    expect(requests).toHaveLength(0);
  });
});

describe('one player at a time', () => {
  /** What jsdom does not play: the state, and its events. */
  const playing = new WeakSet<HTMLMediaElement>();
  beforeEach(() => {
    vi.resetModules();
    env.native = false;
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) { return !playing.has(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) { playing.add(this); this.dispatchEvent(new Event('play')); });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) { if (playing.delete(this)) this.dispatchEvent(new Event('pause')); });
  });
  afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });
  const element = (name: 'audio' | 'video') => document.body.appendChild(document.createElement(name));

  it('pauses the player before, native or not, whichever comes next', async () => {
    const { watchSound, takeSound } = await import('./audioSession');
    watchSound();
    const recording = element('audio'), film = element('video');
    const score = vi.fn();
    void recording.play();
    takeSound(score);
    expect(recording.paused).toBe(true);
    expect(score).not.toHaveBeenCalled();
    void film.play();
    expect(score).toHaveBeenCalledOnce();
    void recording.play();
    expect(film.paused).toBe(true);
    // Its own start again pauses nothing.
    void recording.play();
    expect(recording.paused).toBe(false);
  });

  it('leaves alone a player that starts after the one before stopped', async () => {
    const { takeSound, leaveSound } = await import('./audioSession');
    const first = vi.fn(), second = vi.fn();
    takeSound(first);
    leaveSound(first);
    takeSound(second);
    leaveSound(first);
    expect(first).not.toHaveBeenCalled();
    takeSound(first);
    expect(second).toHaveBeenCalledOnce();
  });

  it('takes no sound for a play() that only unlocks an element, paused at once', async () => {
    const { watchSound, takeSound } = await import('./audioSession');
    watchSound();
    const score = vi.fn();
    takeSound(score);
    // Its 'play' event comes once it is paused again.
    element('audio').dispatchEvent(new Event('play'));
    expect(score).not.toHaveBeenCalled();
  });

  it('asks no Android focus for a native player: Chromium does', async () => {
    env.native = true;
    requests.length = 0;
    const { watchSound } = await import('./audioSession');
    watchSound();
    void element('audio').play();
    await flush();
    expect(requests).toHaveLength(0);
  });

  it('pauses whatever plays when the headphones go, a capture under way or not', async () => {
    env.native = true;
    const { watchSound, claimAudioFocus, beginCaptureSession } = await import('./audioSession');
    watchSound();
    await flush();
    const recording = element('audio');
    void recording.play();
    headphones.gone();
    expect(recording.paused).toBe(true);
    beginCaptureSession();
    const score = vi.fn();
    claimAudioFocus(score);
    headphones.gone();
    expect(score).toHaveBeenCalledOnce();
  });

  it('pauses on an interrupted context, and not on one suspended after a pause', async () => {
    const { pauseWhenInterrupted, takeSound } = await import('./audioSession');
    const ctx = Object.assign(new EventTarget(), { state: 'suspended' });
    pauseWhenInterrupted(ctx as unknown as AudioContext);
    const score = vi.fn();
    takeSound(score);
    ctx.dispatchEvent(new Event('statechange'));
    expect(score).not.toHaveBeenCalled();
    ctx.state = 'interrupted';
    ctx.dispatchEvent(new Event('statechange'));
    expect(score).toHaveBeenCalledOnce();
  });

  it('gives an iPhone the category of a player at the end of a capture it plays through', async () => {
    const session = { type: 'auto' };
    Object.defineProperty(navigator, 'audioSession', { value: session, configurable: true });
    const { beginCaptureSession, endCaptureSession, claimAudioFocus, releaseAudioFocus } = await import('./audioSession');
    const score = () => {};
    beginCaptureSession();
    claimAudioFocus(score);
    expect(session.type).toBe('play-and-record');
    endCaptureSession();
    expect(session.type).toBe('playback');
    releaseAudioFocus(score);
    beginCaptureSession();
    endCaptureSession();
    expect(session.type).toBe('auto');
    Reflect.deleteProperty(navigator, 'audioSession');
  });
});
