import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { hasNativePlugin } from './platform';

/**
 * The app's own native plugin (android/…/AudioFocusPlugin.java): Android's
 * audio focus for the Web Audio players — see services/audioSession.ts for
 * who claims it and why. Imported dynamically, and only when isNative().
 */
type FocusChange = 'loss' | 'lossTransient' | 'duck' | 'gain' | 'noisy';

interface AudioFocusPlugin {
  request(): Promise<{ granted: boolean }>;
  abandon(): Promise<void>;
  addListener(event: 'change', fn: (e: { focus: FocusChange }) => void): Promise<PluginListenerHandle>;
}

const AudioFocus = registerPlugin<AudioFocusPlugin>('AudioFocus');

/** An app installed before the plugin existed runs this code too, through an
 *  over-the-air update: there, playing simply goes on as it always did. */
const available = (): boolean => hasNativePlugin('AudioFocus');

let listening: Promise<PluginListenerHandle> | null = null;

export async function requestAudioFocus(onLost: () => void): Promise<void> {
  if (!available()) return;
  // A duck lowers us without our help; a regained focus is not ours to act
  // on (see onAudioFocusLost).
  listening ??= AudioFocus.addListener('change', ({ focus }) => {
    if (focus === 'loss' || focus === 'lossTransient') onLost();
  });
  await listening;
  await AudioFocus.request();
}

/** The headphones unplugged, or a Bluetooth pair gone: Android moves the sound
 *  to the loudspeaker and leaves it to the app to pause ("noisy"). Listened to
 *  for the app's whole life, not from a first request: a native player never
 *  makes one. An app installed before the plugin said it simply never does. */
export async function onHeadphonesGone(pause: () => void): Promise<void> {
  if (!available()) return;
  await AudioFocus.addListener('change', ({ focus }) => { if (focus === 'noisy') pause(); });
}

export async function abandonAudioFocus(): Promise<void> {
  if (!available()) return;
  await AudioFocus.abandon();
}
