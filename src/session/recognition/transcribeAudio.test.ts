import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import abcjs from 'abcjs';
import init from '../../../vendor/cadence-transcriptor/cadence_transcriptor.js';
import { transcribeAudio, writeTune, alignBars, type TranscribeSettings } from './transcribeAudio';

// "Align the bars" aligns (followScore.ts): its programme runs in the WebAssembly module.
beforeAll(async () => {
  await init(readFileSync(resolve(__dirname, '../../../vendor/cadence-transcriptor/cadence_transcriptor_bg_simd.wasm')));
});

// The transcription end to end, in Node, on scenes whose truth is known: tunes written
// here in a little ABC (explicit accidentals, no key signature), played by harmonic tones whose
// accents follow the metre (players lean on the bar's first note, then on its beats) over a
// little noise, a few times over as a tune is. Each test is one of the testers' remarks
// (WhatsApp « Projet Baloche », 23-25 Nov. 2026); `it.fails` marks what the transcription
// cannot do yet — such a test turning green says the limit is gone.

const RATE = 48000;

/** A tune in a little ABC: notes C, (MIDI 60) to b' with ^ _ = and a length in quavers
 *  (L:1/8), z a rest; bar lines and spaces ignored. */
function parse(abc: string): [number | null, number][] {
  const out: [number | null, number][] = [];
  const re = /([_^=]?)([A-Ga-gz])([,']*)(\d*)/g;
  const STEP: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  let m: RegExpExecArray | null;
  while ((m = re.exec(abc))) {
    const len = m[4] ? Number(m[4]) : 1;
    if (m[2] === 'z') { out.push([null, len]); continue; }
    const up = m[2] === m[2]!.toLowerCase();
    let p = 60 + STEP[m[2]!.toUpperCase()]! + (up ? 12 : 0) + (m[1] === '^' ? 1 : m[1] === '_' ? -1 : 0);
    for (const c of m[3]!) p += c === "'" ? 12 : -12;
    out.push([p, len]);
  }
  return out;
}

/** `abc` played `times` times at `quaversPerS`, bars of `bar` quavers, beats of `beat`. */
function play(abc: string, { quaversPerS, bar, beat, times = 3 }: { quaversPerS: number; bar: number; beat: number; times?: number }): Float32Array {
  const notes = parse(abc);
  const total = notes.reduce((s, [, l]) => s + l, 0) * times;
  const out = new Float32Array(Math.ceil((total / quaversPerS + 1) * RATE));
  let seed = 7;
  for (let i = 0; i < out.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; out[i] = 0.002 * (seed / 0x7fffffff - 0.5); }
  let q = 0;
  for (let k = 0; k < times; k++) {
    for (const [pitch, len] of notes) {
      const t = 0.3 + q / quaversPerS, d = len / quaversPerS;
      const accent = q % bar === 0 ? 1 : q % beat === 0 ? 0.7 : 0.45;
      q += len;
      if (pitch === null) continue;
      const f0 = 440 * 2 ** ((pitch - 69) / 12), s = Math.round(t * RATE), n = Math.round(d * RATE);
      for (let j = 0; j < n && s + j < out.length; j++) {
        const x = j / RATE, env = Math.min(1, x / 0.006, (d - x) / 0.015) * (0.75 + 0.25 * Math.exp(-x / 0.08));
        let v = 0;
        for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * h * f0 * x) / h;
        out[s + j] += 0.2 * accent * env * v;
      }
    }
  }
  return out;
}

const lines = (abc: string | null) => abc?.split('\n') ?? [];
const header = (abc: string | null, field: string) => lines(abc).find(l => l.startsWith(`${field}:`))?.slice(field.length + 1);
const body = (abc: string | null) => lines(abc).filter(l => !/^[A-Z]:/.test(l)).join(' ');

const scenes = {
  reel: { abc: 'D2^FA dA^FA | BEED B,EED | D2^FA dA^FA | B^cde ^fdd2 | ^f2a^f g^feg | ^fde^c d2BA | B2e^c dBA^F | GBA^F EDD2', quaversPerS: 8, bar: 8, beat: 2 },
  jig: { abc: 'G2B dBG | A2B cBA | G2B dBG | ^FAG ^FED | G2B dBG | A2B c2e | dBG ^FAd | G3 G3', quaversPerS: 7, bar: 6, beat: 3 },
  slowJig: { abc: 'G2B dBG | A2B cBA | G2B dBG | ^FAG ^FED | G2B dBG | A2B c2e | dBG ^FAd | G3 G3', quaversPerS: 4, bar: 6, beat: 3 },
  dorianWithLeadingTone: { abc: 'D2FA d2A2 | B2AG F2E2 | D2FA d2^c2 | d4 A4 | B2d2 A2F2 | G2E2 F2D2 | E2^C2 D2E2 | D8', quaversPerS: 6, bar: 8, beat: 2 },
  // Antton's tune (25-11): a part in G minor, then one in G major
  keyChange: { abc: 'G2 _B2 d2 _B2 | c2 A2 _B2 G2 | ^F2 A2 c2 A2 | G8 | G2 _B2 d2 _B2 | c2 _e2 d2 c2 | _B2 A2 ^F2 A2 | G8 | B2 d2 g2 d2 | e2 c2 d2 B2 | A2 ^F2 A2 c2 | B8 | B2 d2 g2 d2 | e2 c2 A2 ^F2 | G2 B2 A2 ^F2 | G8', quaversPerS: 6, bar: 8, beat: 2, times: 2 },
  polka: { abc: 'A2 ^FA | d2 d^c | B2 GB | A2 ^FA | A2 ^FA | d2 d^c | B2 ^cB | A4 | d2 ^fd | e2 ^ce | d2 BG | A2 ^FA | d2 ^fd | e2 ^ce | d2 ^c2 | d4', quaversPerS: 7, bar: 4, beat: 2 },
  waltz: { abc: 'A4 cB | A2 E2 C2 | D4 FE | D6 | E4 GF | E2 C2 A,2 | B,2 C2 D2 | C6 | A4 cB | A2 E2 C2 | D4 FE | D6 | E4 ^GF | E2 B,2 ^G,2 | A,6 | A,6', quaversPerS: 5, bar: 6, beat: 2 },
  // Antton's waltz in five (Valse5T.zip), its first part as written
  fiveTime: { abc: 'c2c BG | F2E DC | c2c BG | F2E DC | E2E DE | C2C A,C | D2D CD | D5', quaversPerS: 5, bar: 5, beat: 5 },
} as const;

/** Each scene transcribed once. */
const heard = new Map<string, string | null>();
function transcribed(name: keyof typeof scenes): string | null {
  if (!heard.has(name)) heard.set(name, transcribeAudio(play(scenes[name].abc, scenes[name]), RATE));
  return heard.get(name)!;
}
const T = 120000;

describe('transcribeAudio: what it writes right', () => {
  it('a jig: 6/8, G major, its notes and bars', () => {
    const abc = transcribed('jig');
    expect(header(abc, 'M')).toBe('6/8');
    expect(header(abc, 'K')).toBe('Gmaj');
    expect(body(abc)).toContain('G2 B dBG| A2 B cBA| G2 B dBG| FAG FED|');
  }, T);

  it('a slow jig is not written at double length (Bédou, 25-11)', () => {
    const abc = transcribed('slowJig');
    expect(header(abc, 'M')).toBe('6/8');
    expect(header(abc, 'Q')).toBe('3/8=80');
    expect(body(abc)).toContain('G2 B dBG| A2 B cBA|');
  }, T);

  it('a reel: 4/4 in D major', () => {
    const abc = transcribed('reel');
    expect(header(abc, 'M')).toBe('4/4');
    expect(header(abc, 'K')).toBe('Dmaj');
  }, T);

  it('D dorian with its leading tone: Ddor, the C# written sharp (Bédou, 25-11)', () => {
    const abc = transcribed('dorianWithLeadingTone');
    expect(header(abc, 'K')).toBe('Ddor');
    expect(body(abc)).toContain('d2 ^c2| d4 A4|');
    expect(body(abc)).toContain('E2 ^C2 D2 E2|');
    expect(body(abc)).not.toMatch(/_D|_d/);
  }, T);
});

describe('transcribeAudio: borrowed notes', () => {
  it('a G minor part under one G major key: its Bb and Eb written flat (Antton, 25-11)', () => {
    const b = body(transcribed('keyChange'));
    expect(b).toContain('G2 _B2 d2 B2|');
    expect(b).not.toMatch(/\^A|\^d/);
  }, T);
});

describe('transcribeAudio: what the user said of the recording (the Transcription module)', () => {
  const given = (name: keyof typeof scenes, settings: TranscribeSettings) => transcribeAudio(play(scenes[name].abc, scenes[name]), RATE, () => {}, settings);
  const barLengths = (abc: string | null) => body(abc).split('|').slice(1, -2).map(bar => bar.trim()).filter(Boolean);

  it('a polka said to be in 2/4: written in 2/4, its bars of two crotchets', () => {
    const abc = given('polka', { metre: '2/4' });
    expect(header(abc, 'M')).toBe('2/4');
    expect(header(abc, 'Q')).toMatch(/^1\/4=/);
    expect(barLengths(abc).length).toBeGreaterThan(20);
  }, T);

  it('a waltz said to be in 3/4: written in 3/4', () => {
    const abc = given('waltz', { metre: '3/4' });
    expect(header(abc, 'M')).toBe('3/4');
    expect(body(abc)).toMatch(/A6|D6|C6/);
  }, T);

  it('a key given: written in it, its accidentals by its degrees', () => {
    const abc = given('reel', { key: { tonic: 2, mode: 'mix' } });
    expect(header(abc, 'K')).toBe('Dmix');
    expect(body(abc)).toContain('^c');
  }, T);

  it('any metre M: writes (2026-11-28): a tune in five said to be in 5/4, one in 7/8', () => {
    const five = given('fiveTime', { metre: '5/4' });
    expect(header(five, 'M')).toBe('5/4');
    expect(header(five, 'Q')).toMatch(/^1\/4=/);
    const seven = given('polka', { metre: '2+2+3/8' });
    expect(header(seven, 'M')).toBe('2+2+3/8');
    expect(header(seven, 'Q')).toMatch(/^1\/8=/);
    // what cannot be laid out is as nothing said: told from the recording
    expect(header(given('reel', { metre: '7/16' }), 'M')).toMatch(/^(4\/4|6\/8)$/);
  }, T);

  it('a tonic given, its mode not (2026-11-28): the mode whose scale holds the notes', () => {
    expect(header(given('reel', { key: { tonic: 2 } }), 'K')).toBe('Dmaj');
    expect(header(given('dorianWithLeadingTone', { key: { tonic: 2 } }), 'K')).toBe('Ddor');
    // on another tonic than the one heard, the notes alone decide: E with D major's notes
    expect(header(given('reel', { key: { tonic: 4 } }), 'K')).toBe('Edor');
  }, T);
});

describe('alignBars: "Align the bars" (the Transcription module; through the audio sync since 2026-12-08)', () => {
  // the reel, whose bars the transcriber lays half a bar out (the last test below): the user
  // taps its first note
  const pcm = () => play(scenes.reel.abc, scenes.reel);
  const draftOf = (abc: string) => ['X: 1', 'T: Reel', abc.trim()].join('\n');
  const transcribedDraft = (audio: Float32Array) => {
    const first = writeTune(audio, RATE);
    if (!first) throw new Error('not transcribed');
    return draftOf(first.abc);
  };
  const aligned = (audio: Float32Array, draft: string, symbol: number) => {
    const r = alignBars(audio, RATE, draft, symbol);
    if (r === 'unreadable') throw new Error('unreadable');
    return r;
  };
  /** The notes written, quaver by quaver: what a new bar line must not change (a note across
   *  one tied, "D3" become "D-|D2"). */
  const quavers = (abc: string) => {
    const out: string[] = [];
    for (const m of body(abc).matchAll(/([_^=]?[A-Ga-gz][,']*)(\d*)/g)) for (let k = 0; k < Number(m[2] || 1); k++) out.push(m[1]!.replace(/[_^=]/, ''));
    return out.join(' ');
  };

  /** The notes and rests of the score as the viewer counts them (abcViewer.ts symbolRank):
   *  abcjs's elements of the first voice, with where each starts, in quavers, and the bar
   *  lines' places. */
  const engraved = (draft: string) => {
    const tune = abcjs.parseOnly(draft)[0]!;
    const notes: number[] = [];
    const bars: number[] = [];
    let at = 0;
    for (const line of tune.lines as { staff?: { voices?: { el_type?: string; duration?: number }[][] }[] }[]) {
      for (const el of line.staff?.[0]?.voices?.[0] ?? []) {
        if (el.el_type === 'bar') bars.push(at);
        if (el.el_type !== 'note') continue;
        notes.push(at);
        at += Math.round((el.duration ?? 0) * 8 * 1000) / 1000;
      }
    }
    return { notes, bars };
  };

  it('the bars laid out through the note tapped, the notes as written; the instant kept', () => {
    const audio = pcm();
    const draft = transcribedDraft(audio);
    expect(body(draft).startsWith('D2 FA dAFA|')).toBe(false);
    const a = aligned(audio, draft, 0);
    expect(body(a.abc).startsWith('D2 FA dAFA|')).toBe(true);
    expect(header(a.abc, 'T')).toBe(' Reel');
    expect(quavers(a.abc)).toBe(quavers(draft));
    // the first note, played 0.3 s in
    expect(Math.abs(a.downbeat! - 0.3)).toBeLessThan(0.1);
    // the instant kept: transcribing again lays the bars through it too
    const again = writeTune(audio, RATE, () => {}, { downbeat: a.downbeat });
    expect(body(again!.abc).startsWith('D2 FA dAFA|')).toBe(true);
  }, T);

  it('the score drawn and the alignment count the same notes (a tap is found back)', () => {
    const audio = pcm();
    const draft = transcribedDraft(audio);
    const count = engraved(draft).notes.length;
    expect(count).toBeGreaterThan(50);
    // the last note the score draws is one it counts, the one after is not
    expect(alignBars(audio, RATE, draft, count - 1)).not.toBe('unreadable');
    expect(alignBars(audio, RATE, draft, count)).toBe('unreadable');
  }, T);

  it('a note tapped in the middle: the whole tune laid out again, before it too, every bar full', () => {
    const audio = pcm();
    const draft = transcribedDraft(audio);
    // the second time through (64 quavers a time), its second bar's first note
    const { notes } = engraved(draft);
    const rank = notes.findIndex(at => at === notes[0]! + 64 + 8);
    expect(rank).toBeGreaterThan(0);
    const a = aligned(audio, draft, rank);
    expect(body(a.abc).startsWith('D2 FA dAFA|')).toBe(true);
    const { bars, notes: after } = engraved(a.abc);
    const end = after[after.length - 1]!;
    for (let k = 1; k < bars.length; k++) if (bars[k]! <= end) expect(bars[k]! - bars[k - 1]!).toBe(8);
  }, T);

  it('an edited draft is aligned as it is, the edits kept (nothing transcribed again)', () => {
    const audio = pcm();
    const draft = transcribedDraft(audio);
    // a note changed, a roll added on another: the recording still plays this ABC
    const edited = draft.replace(/\bdAFA\b/, 'dAGA').replace(/\bBEED\b/, 'B~EED');
    const a = aligned(audio, edited, 0);
    expect(body(a.abc).startsWith('D2 FA dAGA|')).toBe(true);
    expect(body(a.abc)).toContain('~E');
    expect(quavers(a.abc)).toBe(quavers(edited));
    expect(a.downbeat).toBeDefined();
  }, T);

  it('an ABC the recording does not play: its bars a bar\'s length apart from the note tapped, no instant kept', () => {
    const audio = pcm();
    const other = draftOf(['M:4/4', 'L:1/8', 'K:G', 'G2 BG dGBG | c2 ec BcAF | G2 BG dGBG | AGFE D4 |]'].join('\n'));
    const a = aligned(audio, other, 1);
    expect(a.downbeat).toBeUndefined();
    expect(body(a.abc).startsWith('G2| BGdG BG c2|')).toBe(true);
    const { bars, notes } = engraved(a.abc);
    const end = notes[notes.length - 1]!;
    for (let k = 1; k < bars.length; k++) if (bars[k]! <= end) expect(bars[k]! - bars[k - 1]!).toBe(8);
  }, T);

  it('an ABC it cannot lay bars out in: said, nothing written', () => {
    const audio = pcm();
    expect(alignBars(audio, RATE, draftOf('M:4/4\nL:1/8\nK:D\nV:1\nD2FA dAFA|\nV:2\nD8|'), 0)).toBe('unreadable');
  }, T);
});

describe('transcribeAudio: what it cannot do yet', () => {
  // told from the recording, the metre is binary (4/4) or ternary (6/8), nothing else: the
  // others are the user's to give (transcription.ts, Metre)
  it.fails('a polka in 2/4 (Bédou, 25-11)', () => {
    expect(header(transcribed('polka'), 'M')).toBe('2/4');
  }, T);
  it.fails('a waltz in 3/4 (Bédou, 25-11)', () => {
    expect(header(transcribed('waltz'), 'M')).toBe('3/4');
  }, T);
  it.fails('a waltz in five (Antton, 25-11)', () => {
    expect(header(transcribed('fiveTime'), 'M')).toMatch(/^5\//);
  }, T);
  // one K: for the whole tune: the G minor part comes out in G major, its Bb written A#
  it.fails('a change of key within the tune (Antton, 25-11)', () => {
    expect(lines(transcribed('keyChange')).filter(l => /^K:|\[K:/.test(l)).length).toBeGreaterThanOrEqual(2);
  }, T);
  // a note played again, re-attacked, merged into one (Bédou's double notes in The Kesh, 23-11)
  it.fails('repeated notes, each with its attack', () => {
    expect(body(transcribed('reel'))).toContain('B,EED');
  }, T);
  // the bars' phase from the accents: half a bar out on the reel, whose first note is the
  // most accented (bars on a downbeat: 56 % on the session extracts)
  it.fails('bar lines on the accented downbeats', () => {
    expect(body(transcribed('reel')).startsWith('D2 FA dAFA|')).toBe(true);
  }, T);
});
