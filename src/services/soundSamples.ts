import { HttpError, NetworkFailure } from './networkErrors';

// ── The synth's samples, kept on the device (2026-12-29) ────────────────────
// abcjs plays recorded notes, one mp3 per pitch and instrument, from its
// author's site. Nothing kept them: the service worker leaves other sites
// alone, the Android app has none, and the browser's own copy lasts ten
// minutes (max-age=600). So no score ever played offline, and nothing said why
// (a user's tablet, 2026-12-28). abcjs now keeps each sample it has downloaded
// (patches/, load-note.js).
//
// That alone would let a tune play offline only if every one of its pitches had
// been heard before: one sample missing and nothing plays. So once an
// instrument has played, all that any score may ask for is fetched too,
// undecoded: the rest of its range (540 to 870 KB, measured), and once for them
// all, the metronome (20 KB) and the accompaniment (1.2 MB).

/** Also in abcjs's patch (load-note.js) and in sw.js, which must not delete it. */
export const SOUND_CACHE = 'cadence-sounds';

/** abcjs's default soundfont (create-synth.js), the one every player here uses. */
const SOUND_FONT = 'https://paulrosen.github.io/midi-js-soundfonts/FluidR3_GM/';

/** The fiddle's open G to the E an octave above its top string: the tunes, and
 *  some room to transpose them. */
const LOWEST = 55;
const HIGHEST = 88;

/** The metronome's two woodblocks, the accented one first (abcPlayer.ts). */
export const METRONOME_PITCHES = [76, 77] as const;

/** What abcjs plays under a score's chord symbols ("Em", "D7"): on the piano
 *  whatever the instrument, and folded into this range whatever the
 *  transposition (measured, every root and -12 to +12). */
const ACCOMPANIMENT_LOWEST = 26;
const ACCOMPANIMENT_HIGHEST = 71;
/** At once: the score's own requests must not wait behind these. */
const PARALLEL = 4;

/** Instruments whole on this device, or being fetched. */
const kept = new Set<string>();

/** The piano, which abcjs plays when no instrument is chosen. */
const DEFAULT_PROGRAM = 0;

interface SynthNames {
  synth: { instrumentIndexToName: ArrayLike<string>; pitchToNoteName: Record<number, string> };
}

/** Fetches what is missing of an instrument's range, then of what goes with any
 *  of them. In the background, for a later time offline: a failure says
 *  nothing, and the next play tries again. */
export async function keepInstrument(abcjs: unknown, program: number | undefined): Promise<void> {
  const { instrumentIndexToName, pitchToNoteName } = (abcjs as SynthNames).synth;
  const instrument = instrumentIndexToName?.[program ?? DEFAULT_PROGRAM];
  const piano = instrumentIndexToName?.[DEFAULT_PROGRAM];
  if (!instrument || typeof caches === 'undefined' || kept.has(instrument)) return;
  kept.add(instrument);
  try {
    const cache = await caches.open(SOUND_CACHE);
    const wanted = new Set<string>();
    const want = (name: string | undefined, pitch: number) => wanted.add(`${SOUND_FONT}${name}-mp3/${pitchToNoteName[pitch]}.mp3`);
    for (let pitch = LOWEST; pitch <= HIGHEST; pitch++) want(instrument, pitch);
    for (const pitch of METRONOME_PITCHES) want('percussion', pitch);
    for (let pitch = ACCOMPANIMENT_HIGHEST; pitch >= ACCOMPANIMENT_LOWEST; pitch--) want(piano, pitch);
    const urls = [...wanted];
    const fetchNext = async (): Promise<void> => {
      for (let url = urls.shift(); url; url = urls.shift()) {
        if (await cache.match(url)) continue;
        const res = await fetch(url);
        // A login page answering in the site's place is not a sound.
        if (res.status !== 200 || !res.headers.get('content-type')?.startsWith('audio/')) throw new HttpError(res.status);
        await cache.put(url, res);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, fetchNext));
  } catch {
    kept.delete(instrument);
  }
}

/** A failed play, as the app words its network failures (networkRequest.ts):
 *  abcjs's patch marks the samples that could not be downloaded. */
export function soundFailure(e: unknown): unknown {
  const { soundUnavailable, soundStatus } = (e ?? {}) as { soundUnavailable?: boolean; soundStatus?: number };
  if (!soundUnavailable) return e;
  return soundStatus ? new HttpError(soundStatus) : new NetworkFailure();
}
