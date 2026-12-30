import { boxRange, playableSource, type PlayableSource } from './abcTextPlayback';

// ── A passage of an ABC text, moved by some semitones ────────────────────────
// The editor's "Transpose the selection" (2026-12-29, the user). As the score
// editors do it (MuseScore, Dorico): the notes selected move, a key written
// among them moves too, and NO key is ever added — under a key that stays,
// the notes moved are given the accidentals they need. What is not selected
// sounds as it did: a note after the passage, in the same bar or under a key
// that moved, gets the accidental that keeps its pitch.
//
// Not abcjs's strTranspose (abcTranspose.ts), which writes the notes for the
// new key's signature and moves a whole tune only. The notes are written here,
// one by one, from abcjs's parse; and as there, what comes out is parsed and
// its pitches compared, note for note: a passage that did not move exactly is
// given as it was, `moved` false.

export interface TransposedPassage {
  text: string;
  /** The passage in `text`: what was selected, widened to whole notes. */
  from: number;
  to: number;
  /** False: nothing changed, for one of two reasons. */
  moved: boolean;
  /** Not one note, nor chord name, in the passage. */
  empty: boolean;
  /** What was written again, in the order of the text given. */
  edits: PassageEdit[];
}

/** A piece of a text, and what is written in its place. */
export interface PassageEdit { start: number; end: number; text: string }

/** Where a position of the text goes once `edits` are made — in a note
 *  written again, to its start; `back`, where one of the text they made came
 *  from. */
export function carryPosition(x: number, edits: readonly PassageEdit[], back = false): number {
  let shift = 0;
  for (const e of edits) {
    const start = back ? e.start + shift : e.start;
    if (x < start) break;
    if (x < start + (back ? e.text.length : e.end - e.start)) return back ? e.start : e.start + shift;
    shift += e.text.length - (e.end - e.start);
  }
  return back ? x - shift : x + shift;
}

const LETTERS = 'CDEFGAB';
const LETTER_PC = [0, 2, 4, 5, 7, 9, 11];
/** The major keys by their signature, seven flats to seven sharps. */
const BY_SIGNATURE = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
/** The major key of each pitch class with the fewest accidentals (keyName.ts). */
const MAJOR = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
/** Each mode's signature against the major key of the same tonic, by its three
 *  letters — or the lone "m". */
const MODE_SHARPS: Record<string, number> = {
  '': 0, maj: 0, ion: 0, lyd: 1, mix: -1, dor: -2, m: -3, min: -3, aeo: -3, phr: -4, loc: -5,
};
/** An accidental as abcjs names it, in semitones, and as it is written. */
const ACC_NAMES: Record<string, number> = {
  sharp: 1, flat: -1, natural: 0, dblsharp: 2, dblflat: -2, quartersharp: 0.5, quarterflat: -0.5,
};
const ACC_SIGNS: Record<string, number> = { '^': 1, _: -1, '=': 0, '^^': 2, __: -2, '^/': 0.5, '_/': -0.5 };
const signOf = (alt: number): string => Object.keys(ACC_SIGNS).find(s => ACC_SIGNS[s] === alt)!;

const mod = (n: number, m: number) => ((n % m) + m) % m;
/** Where a tonic stands in the circle of fifths: its major key's sharps. */
const sharpsOf = (name: string) =>
  'FCGDAEB'.indexOf(name[0]!) - 1 + (name[1] === '#' ? 7 : name[1] === 'b' ? -7 : 0);
/** A key's name ("Bb") as a semitone, sharps and flats not wrapped round. */
const semisOf = (name: string) =>
  LETTER_PC[LETTERS.indexOf(name[0]!)]! + (name[1] === '#' ? 1 : name[1] === 'b' ? -1 : 0);

/** How the notes under a major key are spelled once moved: the key they then
 *  sound in, and how many letters each goes up. */
function keyMove(major: string, steps: number): { major: string; letters: number } {
  const target = semisOf(major) + steps;
  const to = MAJOR[mod(target, 12)]!;
  return {
    major: to,
    letters: LETTERS.indexOf(to[0]!) - LETTERS.indexOf(major[0]!) + 7 * Math.round((target - semisOf(to)) / 12),
  };
}

/** A note as it is written: its place on the stave (C is 0, c is 7) and its
 *  alteration in semitones. */
interface Spelled { place: number; alt: number }

const naturalPitch = (place: number) => LETTER_PC[mod(place, 7)]! + 12 * Math.floor(place / 7);

function moveNote(note: Spelled, major: string, steps: number): Spelled {
  const place = note.place + keyMove(major, steps).letters;
  const target = naturalPitch(note.place) + note.alt + steps;
  // A double sharp or flat is the note next door, which players read better.
  return [place, place - 1, place + 1]
    .map(p => ({ place: p, alt: target - naturalPitch(p) }))
    .find(n => Math.abs(n.alt) <= 1)!;
}

function writeNote(note: Spelled, sign: boolean): string {
  const letter = LETTERS[mod(note.place, 7)]!;
  const octave = Math.floor(note.place / 7);
  return (sign ? signOf(note.alt) : '')
    + (octave > 0 ? letter.toLowerCase() + '\''.repeat(octave - 1) : letter + ','.repeat(-octave));
}

/** What may follow a chord's root: "Fine" and "D.C." over the stave are
 *  words, not an F and a D. "(Am)", "G6/9" and "D/f#" are names too. */
const CHORD_NAME = /^([\s(]*)([A-G])([#b♯♭]?)((?:[Mm]aj?|min?|dim|aug|sus|add|alt|no|\/(?=\d)|[mM+°ø()#b♯♭,\s\d-])*)(?:\/([A-Ga-g])([#b♯♭]?)([\s)]*))?$/;
const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

/** A chord name moved, or null for what is not one. */
function moveChord(name: string, major: string, steps: number): string | null {
  const m = CHORD_NAME.exec(name);
  if (!m) return null;
  const names = BY_SIGNATURE.indexOf(keyMove(major, steps).major) < 7 ? FLAT_NAMES : SHARP_NAMES;
  const root = (letter: string, acc: string) =>
    names[mod(semisOf(letter + acc.replace('♯', '#').replace('♭', 'b')) + steps, 12)]!;
  const bass = m[5] ? root(m[5].toUpperCase(), m[6]!) : '';
  return m[1]! + root(m[2]!, m[3]!) + m[4]!
    // A bass written small stays so: its letter, not its flat.
    + (bass && `/${m[5]! >= 'a' ? bass[0]!.toLowerCase() + bass.slice(1) : bass}${m[7]!}`);
}

/** The keys written in the text: the tonic of each `K:`, and its major key. */
function writtenKeys(text: string): { start: number; end: number; tonic: string; major: string }[] {
  const out: { start: number; end: number; tonic: string; major: string }[] = [];
  for (const m of text.matchAll(/((?:^|\[)K:[ \t]*)([A-G][#b]?)([ \t]*)([A-Za-z]*)/gm)) {
    const mode = m[4]!.toLowerCase();
    // "K:D exp ^f", "K:D clef=bass": what follows is not a mode.
    const sharps = MODE_SHARPS[mode] ?? MODE_SHARPS[mode.slice(0, 3)] ?? 0;
    const start = m.index + m[1]!.length;
    const tonic = m[2]!;
    const major = BY_SIGNATURE[7 + sharpsOf(tonic) + sharps];
    // Past seven sharps or flats (G# major): not a key to write again.
    if (major) out.push({ start, end: start + tonic.length, tonic, major });
  }
  return out;
}

/** The tonic of a key moved: the same degree of the major key it goes to. */
function moveTonic(tonic: string, major: string, steps: number): string {
  const to = keyMove(major, steps);
  const place = LETTERS.indexOf(tonic[0]!) + to.letters;
  const alt = semisOf(tonic) + steps - naturalPitch(place);
  return LETTERS[mod(place, 7)]! + (alt > 0 ? '#'.repeat(alt) : 'b'.repeat(-alt));
}

/** A quarter tone is told in cents from the nearest pitch — not a grace's. */
interface Sound { pitch: number; cents?: number }
interface Accidentals { acc: string; note: string }
interface ParsedKey { root?: string; accidentals?: Accidentals[] }
interface ParsedPitch { pitch: number; startTie?: unknown }
interface Element extends ParsedKey {
  el_type: string;
  startChar?: number;
  endChar?: number;
  pitches?: ParsedPitch[];
  midiPitches?: Sound[];
  midiGraceNotePitches?: Sound[];
}
interface Tune {
  lines: { staff?: { key: ParsedKey; clef?: { type?: string }; voices: Element[][] }[] }[];
  setUpAudio: (o: object) => unknown;
}

/** One pitch as written in an element: where, and what it says. */
interface Written { start: number; end: number; place: number; sign: number | null }

/** A note, a rest or a chord of notes, and what it needs to be written again.
 *  Positions are the source's (playableSource). */
interface Item {
  voice: string;
  bar: boolean;
  /** From its first sign of pitch to its last: what a selection must touch —
   *  not the spaces abcjs counts with it, nor the chord name over it. */
  core: [number, number];
  notes: Written[];
  names: { start: number; end: number; text: string }[];
  /** The places its ties go on from. */
  ties: Set<number>;
  /** The key in force: letter by letter, and its major key by its signature. */
  key: number[];
  major: string;
  percussion: boolean;
}

/** What an element's text holds: the notes, graces first as they are written,
 *  and the chord names. */
function scan(source: string, start: number, end: number): Pick<Item, 'core' | 'notes' | 'names'> {
  const notes: Written[] = [];
  const names: Item['names'] = [];
  let first = -1, last = -1;
  const token = /"([^"]*)"|![^!\n]*!|\+[^+\n]*\+|\[[A-Za-z]:[^\]]*\]|%[^\n]*|(\^\^|__|\^\/|_\/|[\^_=])?([A-Ga-g])([,']*)|([zxyZX])|[^\s]/g;
  token.lastIndex = start;
  for (let m = token.exec(source); m && m.index < end; m = token.exec(source)) {
    const at = m.index, stop = at + m[0].length;
    if (m[1] !== undefined) { names.push({ start: at + 1, end: stop - 1, text: m[1] }); continue; }
    if (/^[!%+]|^\[[A-Za-z]:/.test(m[0])) continue;
    if (m[3]) {
      const letter = m[3].toUpperCase();
      const marks = [...m[4]!].reduce((n, c) => n + (c === ',' ? -1 : 1), 0);
      notes.push({
        start: at, end: stop, sign: m[2] ? ACC_SIGNS[m[2]]! : null,
        place: LETTERS.indexOf(letter) + 7 * (marks + (m[3] === letter ? 0 : 1)),
      });
    }
    if (first < 0 && (m[3] || m[5] || m[0] === '{' || m[0] === '[')) first = at;
    if (first >= 0) last = stop;
  }
  return { core: first < 0 ? [start, start] : [first, last], notes, names };
}

const keyOf = (parsed: ParsedKey | undefined): number[] => {
  // The pipes' key with no signature drawn: F and C sound sharp all the same.
  if (parsed?.root === 'HP') return [1, 0, 0, 1, 0, 0, 0];
  const key = [0, 0, 0, 0, 0, 0, 0];
  for (const a of parsed?.accidentals ?? []) key[LETTERS.indexOf(a.note.toUpperCase())] = ACC_NAMES[a.acc] ?? 0;
  return key;
};
const majorOf = (key: number[]): string =>
  BY_SIGNATURE[7 + Math.max(-7, Math.min(7, Math.round(key.reduce((n, a) => n + a, 0))))]!;

/** The tune as it is written, in abcjs's order — the same for two texts that
 *  differ by their pitches and keys only — and what each element sounds. */
function read(abcjs: typeof import('abcjs'), ps: PlayableSource): { items: Item[]; sounds: string[] } {
  const tune = abcjs.renderAbc('*', ps.source)[0] as unknown as Tune;
  const items: Item[] = [];
  const elements: (Element | null)[] = [];
  // A voice laid over another ("&") holds the other's notes as blanks.
  const pitched = new Set<number>();
  const voices = tune.lines.flatMap(line => (line.staff ?? []).flatMap((staff, s) =>
    staff.voices.map((elements, v) => ({ staff, elements, id: `${s}/${v}` }))));
  for (const { elements: els } of voices) for (const el of els) if (el.pitches) pitched.add(el.startChar!);
  for (const { staff, elements: els, id } of voices) {
    let key = keyOf(staff.key);
    for (const el of els) {
      if (el.el_type === 'keySignature') key = keyOf(el);
      const bar = el.el_type === 'bar';
      if (!bar && el.el_type !== 'note') continue;
      if (!bar && !el.pitches && pitched.has(el.startChar!)) continue;
      items.push({
        voice: id, bar, key, major: majorOf(key), percussion: staff.clef?.type === 'perc',
        // A bar line may have a chord name of its own.
        ...scan(ps.source, el.startChar!, el.endChar!),
        ties: new Set((el.pitches ?? []).filter(p => p.startTie).map(p => p.pitch)),
      });
      elements.push(bar ? null : el);
    }
  }
  tune.setUpAudio({ chordsOff: true });
  const pitches = (list?: Sound[]) => (list ?? []).map(p => p.pitch + (p.cents ?? 0) / 100).sort((a, b) => a - b);
  return { items, sounds: elements.map(el => JSON.stringify([pitches(el?.midiGraceNotePitches), pitches(el?.midiPitches)])) };
}

const splice = (text: string, edits: readonly PassageEdit[]): string => {
  let out = '', at = 0;
  for (const e of edits) { out += text.slice(at, e.start) + e.text; at = e.end; }
  return out + text.slice(at);
};

/** `text` — a version as the editor's box holds it, `xLine` the `X:` line that
 *  is not in it — with its notes from `from` to `to` moved `semitones` up. The
 *  same position twice: the whole tune. */
export async function transposePassage(
  text: string, xLine: string, from: number, to: number, semitones: number,
): Promise<TransposedPassage> {
  const whole = to <= from;
  const [a, b] = whole ? [0, text.length] : [from, to];
  const asItWas = (empty: boolean): TransposedPassage => ({ text, from, to, moved: false, empty, edits: [] });
  const steps = Math.round(semitones);
  if (steps === 0) return { text, from, to, moved: true, empty: false, edits: [] };
  try {
    const abcjs = await import('abcjs');
    const ps = playableSource(xLine, text);
    const before = read(abcjs, ps);
    const { items } = before;
    // From here on, places in the box.
    const box = (start: number, end: number): [number, number] => {
      const range = boxRange(ps, start, end);
      if (!range) throw new Error('not in the box');
      return range;
    };
    const chosen = items.map(it => {
      if (it.bar || it.percussion || it.core[1] <= it.core[0]) return false;
      const [start, end] = box(...it.core);
      return start < b && end > a;
    });
    // A tied note is one note: its other half goes with it. Its next one in
    // the same voice, at the same place on the stave.
    const next = items.map(() => -1);
    const latest = new Map<string, number>();
    items.forEach((it, i) => {
      if (it.bar) return;
      if (latest.has(it.voice)) next[latest.get(it.voice)!] = i;
      latest.set(it.voice, i);
    });
    const tied = (i: number) => next[i]! >= 0 && items[next[i]!]!.notes.some(n => items[i]!.ties.has(n.place));
    for (let i = 0; i < items.length; i++) if (chosen[i] && tied(i)) chosen[next[i]!] = true;
    for (let i = items.length - 1; i >= 0; i--) if (tied(i) && chosen[next[i]!]) chosen[i] = true;
    if (!items.some((it, i) => chosen[i] && (it.notes.length || it.names.some(n => CHORD_NAME.test(n.text))))) return asItWas(true);

    const keys = writtenKeys(text).filter(k => k.start < b && k.end > a)
      .map(k => ({ start: k.start, end: k.end, text: moveTonic(k.tonic, k.major, steps) }));
    // The same tune under its new keys, for the key each note is then under.
    const rekeyed = keys.length ? read(abcjs, playableSource(xLine, splice(text, keys))).items : items;
    if (rekeyed.length !== items.length) return asItWas(false);

    const edits: PassageEdit[] = [...keys];
    // Once: a bar line is in both of the voices laid over one another.
    const renamed = new Set<number>();
    const rename = (name: Item['names'][number], it: Item): void => {
      const moved = moveChord(name.text, it.major, steps);
      if (moved === null || renamed.has(name.start)) return;
      renamed.add(name.start);
      const [start, end] = box(name.start, name.end);
      edits.push({ start, end, text: moved });
    };
    const states = new Map<string, { was: Map<number, number>; is: Map<number, number>; tie: Map<number, number> }>();
    items.forEach((it, i) => {
      let state = states.get(it.voice);
      if (!state) states.set(it.voice, state = { was: new Map(), is: new Map(), tie: new Map() });
      // An accidental lasts to the end of the bar, in its octave only.
      if (it.bar) {
        state.was.clear();
        state.is.clear();
        for (const n of it.names) {
          const [start, end] = box(n.start, n.end);
          if (start < b && end > a) rename(n, it);
        }
        return;
      }
      const key = rekeyed[i]!.key;
      const alts = new Map<number, number>();
      for (const n of it.notes) {
        // The other half of a tie is the note before it, sounding on: abcjs
        // plays the notes after it as if a sign put on it were not there.
        const held = state.tie.get(n.place);
        if (n.sign !== null && held === undefined) state.was.set(n.place, n.sign);
        const alt = n.sign ?? held ?? state.was.get(n.place) ?? it.key[mod(n.place, 7)]!;
        alts.set(n.place, alt);
        const note = chosen[i] ? moveNote({ place: n.place, alt }, it.major, steps) : { place: n.place, alt };
        // A sign the writer put is kept where nothing moves, and by an octave.
        const sign = (n.sign !== null && (!chosen[i] || steps % 12 === 0))
          || (state.is.get(note.place) ?? key[mod(note.place, 7)]!) !== note.alt;
        // The other half of a tie across a bar line, left alone, needs none.
        if (!chosen[i] && n.sign === null && held !== undefined) continue;
        // So the next one of its bar is given its own again (NaN: like none).
        if (sign) state.is.set(note.place, held === undefined ? note.alt : NaN);
        if (!chosen[i] && sign === (n.sign !== null)) continue;
        const [start, end] = box(n.start, n.end);
        edits.push({ start, end, text: writeNote(note, sign) });
      }
      state.tie = new Map([...alts].filter(([place]) => it.ties.has(place)));
      if (chosen[i]) {
        for (const n of it.names) rename(n, it);
      }
    });

    edits.sort((x, y) => x.start - y.start);
    const out = splice(text, edits);
    // What was asked, and nothing else: each note's pitch, moved or not.
    const after = read(abcjs, playableSource(xLine, out));
    const expected = before.sounds.map((s, i) => (chosen[i]
      ? JSON.stringify((JSON.parse(s) as number[][]).map(list => list.map(p => p + steps))) : s));
    if (after.sounds.length !== expected.length || expected.some((s, i) => s !== after.sounds[i])) return asItWas(false);

    if (whole) {
      const caret = carryPosition(from, edits);
      return { text: out, from: caret, to: caret, moved: true, empty: false, edits };
    }
    // The passage, whole notes: from the first edit in it to the last. An
    // accidental added after it is not of it.
    const inside = items.flatMap((it, i) => (chosen[i] ? [box(...it.core)] : []));
    const start = Math.min(a, ...inside.map(r => r[0]));
    const end = Math.max(b, ...inside.map(r => r[1]));
    const shift = (at: number) => edits.reduce((n, e) => (e.end <= at ? n + e.text.length - (e.end - e.start) : n), 0);
    return { text: out, from: start + shift(start), to: end + shift(end), moved: true, empty: false, edits };
  } catch {
    return asItWas(false);
  }
}
