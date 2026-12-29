import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import abcjs from 'abcjs';

/** Guards the samples' part of patches/abcjs+6.7.3.patch (load-note.js,
 *  create-synth.js) as well as soundSamples.ts: a score plays offline once its
 *  instrument has played online, and a failed download is not for good. */

const FONT = 'https://paulrosen.github.io/midi-js-soundfonts/FluidR3_GM/';

let online: boolean;
let loginPage: boolean;
let downloads: string[];
let store: Map<string, ArrayBuffer>;

/** What the site answers: the url itself as bytes, or a login page. */
const bodyOf = (url: string): ArrayBuffer =>
  new TextEncoder().encode(loginPage ? '<html>' : url).buffer as ArrayBuffer;

class FakeXhr {
  status = 0;
  response: ArrayBuffer | null = null;
  responseType = '';
  timeout = 0;
  onload: () => void = () => {};
  onerror: () => void = () => {};
  ontimeout: () => void = () => {};
  private url = '';
  open(_method: string, url: string) { this.url = url; }
  send() {
    setTimeout(() => {
      if (!online) { this.onerror(); return; }
      downloads.push(this.url);
      this.status = 200;
      this.response = bodyOf(this.url);
      this.onload();
    }, 0);
  }
}

/** Decodes what the site would send for a sound, and nothing else; the buffer
 *  is emptied, as a browser does. */
const audioContext = {
  currentTime: 0, sampleRate: 48000, state: 'running', resume: async () => {},
  decodeAudioData: async (data: ArrayBuffer, done: (b: unknown) => void, failed: () => void) => {
    const text = new TextDecoder().decode(data);
    structuredClone(data, { transfer: [data] });
    if (text.startsWith(FONT)) done({ decoded: text });
    else failed();
  },
};

/** The patched abcjs with nothing loaded, as after opening the app: its
 *  samples live in the module. */
async function openApp() {
  vi.resetModules();
  const cache = (await import('abcjs/src/synth/sounds-cache' as string)).default as Record<string, unknown>;
  for (const k of Object.keys(cache)) delete cache[k];
  const getNote = (await import('abcjs/src/synth/load-note' as string)).default as
    (url: string, instrument: string, name: string, ac: unknown) => Promise<{ audioBuffer: { decoded: string } }>;
  const samples = await import('./soundSamples');
  return { note: (name: string, instrument = 'fiddle') => getNote(FONT, instrument, name, audioContext), samples };
}

const settle = () => new Promise(r => setTimeout(r, 20));

beforeEach(() => {
  online = true;
  loginPage = false;
  downloads = [];
  store = new Map();
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (url: string) => (store.has(url) ? new Response(store.get(url)!.slice(0)) : undefined),
      put: async (url: string, res: Response) => { store.set(url, await res.arrayBuffer()); },
    }),
  });
  vi.stubGlobal('fetch', async (url: string) => {
    if (!online) throw new TypeError('Failed to fetch');
    downloads.push(url);
    return new Response(bodyOf(url), { headers: { 'content-type': loginPage ? 'text/html' : 'audio/mp3' } });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a sample', () => {
  it('heard online plays offline, the app opened again', async () => {
    await (await openApp()).note('A4');
    await settle();
    online = false;
    const again = await openApp();
    expect((await again.note('A4')).audioBuffer.decoded).toBe(`${FONT}fiddle-mp3/A4.mp3`);
    expect(downloads).toHaveLength(1);
  });

  it('that failed is downloaded again once back online, the app still open', async () => {
    const { note, samples } = await openApp();
    online = false;
    const err = await note('A4').catch((e: unknown) => e);
    expect(samples.soundFailure(err)).toMatchObject({ name: 'NetworkFailure' });
    online = true;
    await expect(note('A4')).resolves.toBeTruthy();
  });

  it('is not kept when what came was not a sound', async () => {
    const { note, samples } = await openApp();
    loginPage = true;
    const err = await note('A4').catch((e: unknown) => e);
    await settle();
    expect(store.size).toBe(0);
    // Not the network's failure as far as can be told: left as it is.
    expect(samples.soundFailure(err)).toBe(err);
  });

  it('kept but unreadable is downloaded again and replaced', async () => {
    const url = `${FONT}fiddle-mp3/A4.mp3`;
    store.set(url, new TextEncoder().encode('broken').buffer as ArrayBuffer);
    await (await openApp()).note('A4');
    await settle();
    expect(new TextDecoder().decode(store.get(url))).toBe(url);
  });

  it('plays without a cache to keep it in', async () => {
    vi.stubGlobal('caches', undefined);
    await expect((await openApp()).note('A4')).resolves.toBeTruthy();
  });
});

/** 34 notes of the instrument, the metronome's 2, the accompaniment's 46. */
const WHOLE = 82;

describe('the rest of an instrument', () => {
  it('is fetched once, under the addresses abcjs asks for', async () => {
    const { samples } = await openApp();
    await samples.keepInstrument(abcjs, 110);
    expect(store.size).toBe(WHOLE);
    await samples.keepInstrument(abcjs, 110);
    expect(downloads).toHaveLength(WHOLE);

    online = false;
    const again = await openApp();
    for (const name of ['G3', 'Gb4', 'Bb5', 'E6']) await expect(again.note(name)).resolves.toBeTruthy();
  });

  it('is the piano when none is chosen, abcjs\'s own default', async () => {
    const { samples } = await openApp();
    await samples.keepInstrument(abcjs, undefined);
    // Its range and the accompaniment's overlap: each note once.
    const piano = [...store.keys()].filter(u => u.includes('/acoustic_grand_piano-mp3/'));
    expect(piano).toHaveLength(63);
    expect(store.size).toBe(piano.length + samples.METRONOME_PITCHES.length);
  });

  it('is tried again after a failure, and a login page is not kept', async () => {
    const { samples } = await openApp();
    online = false;
    await samples.keepInstrument(abcjs, 110);
    online = true;
    loginPage = true;
    await samples.keepInstrument(abcjs, 110);
    expect(store.size).toBe(0);
    loginPage = false;
    await samples.keepInstrument(abcjs, 110);
    expect(store.size).toBe(WHOLE);
  });

  it('brings the metronome and the accompaniment, once for every instrument', async () => {
    const { samples } = await openApp();
    await samples.keepInstrument(abcjs, 110);
    await samples.keepInstrument(abcjs, 105);
    expect(downloads).toHaveLength(WHOLE + 34);
  });

  // What abcjs really asks for, chords in every key, transposed or not.
  it.each([-12, -5, 0, 5, 12])('holds all that a score with chords and a metronome asks for, transposed by %i', async (midiTranspose) => {
    const { samples } = await openApp();
    await samples.keepInstrument(abcjs, 40);
    const { instrumentIndexToName, pitchToNoteName } = abcjs.synth as unknown as { instrumentIndexToName: string[]; pitchToNoteName: Record<number, string> };
    const missing = new Set<string>();
    let chordNotes = 0;
    for (const root of ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']) {
      const bars = ['', 'm', '7', 'maj7', 'dim', '/E'].map(kind => `"${root}${kind}"e4 e4|`).join('');
      const tune = abcjs.parseOnly(`X:1\nM:4/4\nL:1/8\nK:C\n${bars}`)[0] as unknown as {
        setUpAudio: (o: object) => { tracks: { cmd: string; pitch?: number; instrument?: number | string }[][] };
      };
      const drum = `dddd ${samples.METRONOME_PITCHES.join(' ')} 77 77 95 60 60 60`;
      for (const track of tune.setUpAudio({ program: 40, midiTranspose, drum, drumBars: 1 }).tracks) {
        let current: string | undefined;
        for (const e of track) {
          if (e.cmd === 'program') current = instrumentIndexToName[e.instrument as number];
          if (e.pitch === undefined) continue;
          const instrument = e.instrument !== undefined ? instrumentIndexToName[e.instrument as number] : current;
          if (instrument === 'acoustic_grand_piano') chordNotes++;
          const url = `${FONT}${instrument}-mp3/${pitchToNoteName[e.pitch]}.mp3`;
          if (!store.has(url)) missing.add(url);
        }
      }
    }
    expect(chordNotes).toBeGreaterThan(0);
    expect([...missing]).toEqual([]);
  });
});

describe('a whole tune', () => {
  it('asks again for the samples that failed', async () => {
    vi.stubGlobal('window', Object.assign(globalThis, { AudioContext: class {} }));
    const { CreateSynth } = abcjs.synth;
    const requested = () => downloads.length;
    const init = async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const synth = new CreateSynth() as any;
      synth._deviceCapable = () => true;
      await synth.init({ audioContext, visualObj: abcjs.parseOnly('X:1\nL:1/8\nM:4/4\nK:C\nCDEF|')[0], options: { program: 110 } });
    };
    online = false;
    await init();
    expect(requested()).toBe(0);
    online = true;
    await init();
    expect(requested()).toBe(4);
  });
});

it('a refusal by the server is worded with its status', async () => {
  const { samples } = await openApp();
  const failure = samples.soundFailure(Object.assign(new Error('x'), { soundUnavailable: true, soundStatus: 503 }));
  expect(failure).toMatchObject({ name: 'HttpError', status: 503 });
});

it('the cache has one name in the app, the service worker and the abcjs patch', async () => {
  const { samples } = await openApp();
  for (const file of ['src/sw.js', 'node_modules/abcjs/src/synth/load-note.js', 'patches/abcjs+6.7.3.patch']) {
    expect(readFileSync(file, 'utf8')).toMatch(new RegExp(`SOUND_CACHE = ['"]${samples.SOUND_CACHE}['"]`));
  }
});
