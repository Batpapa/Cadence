import { parseMetre, type MetreShape } from './transcription';
import { FIELD_LINE } from '../../services/abcFields';

// ── An ABC tune read for its bars, and written again with other bars ─────────
// "Align the bars" (the Transcription module) since the decoder unification (step 5b, 2026-12-08,
// the user: "le transcripteur te fait un brouillon d'ABC, puis tu en fais ce que tu veux"): the ABC
// on screen — the transcriber's draft or anything typed over it — is not transcribed again; its
// written notes keep their pitches and lengths, and only the bar lines move (transcribeAudio.ts
// alignBars says where). This file reads a tune into its notes and rests, each where it starts in
// quavers, and writes it again with bar lines where it is told: a note across a new bar line tied
// over it, the accidentals spelled again for the new bars (an accidental holds to the end of its
// bar), the beams and the lines laid out as the transcriber lays them (transcription.ts writeAbc).
//
// Everything a note carries is kept as typed — its decorations, grace notes, chord symbols, slurs,
// a chord's notes; repeat signs, endings and double bars stay where they are. What this cannot lay
// out is said by null, nothing written: a second voice, lyrics under the notes, parts, a change of
// metre, a second tune, a character it does not know (each would need its own rules; nothing is
// lost silently).

/** Quavers within this are one place. */
const EPS = 1e-6;
const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const MAJOR = [0, 2, 4, 5, 7, 9, 11];
/** Bars a line, as the transcriber writes them (transcription.ts). */
const BARS_PER_LINE = 4;
/** The lengths one ABC symbol shows, in quavers, longest first (transcription.ts LENGTHS). */
const LENGTHS = [12, 8, 6, 4, 3, 2, 1];

/** A pitch as written: its accidental, letter (its case the octave), octave marks, its own length
 *  (a chord's notes may have one); what it sounds (MIDI) and the alteration it sounds with. */
interface Pitch { acc: string; letter: string; octave: string; len: string; midi: number; alt: number }

/** A note, a rest, a chord or a spacer, as written: what comes before it (decorations, grace
 *  notes, chord symbols, slurs, a tuplet's mark, inline fields), its body, its length as written,
 *  its tie, what comes after it (a slur's end, what is written before a bar line: "D.C.", a
 *  !fine!), the broken rhythm to the next. */
interface Element {
  kind: 'note' | 'rest' | 'chord' | 'spacer';
  prefix: string;
  pitches: Pitch[];
  /** A rest's or spacer's letter; a chord's text between its brackets. */
  text: string;
  len: string;
  tie: string;
  suffix: string;
  broken: string;
  /** Where it starts and how long it lasts, in quavers. */
  at: number;
  quavers: number;
  /** L: as quavers where it is written. */
  unit: number;
  /** Not cut by a bar line: in a tuplet, a broken pair, a chord whose notes have lengths, a bar
   *  of rest. */
  whole: boolean;
  /** Written against the one before, no space between: a tuplet's next note, a broken pair's
   *  second. */
  glued: boolean;
  /** The key signature it is read in. */
  sig: Record<string, number>;
}

interface BarLine { text: string; at: number }

/** A tune read for its bars. */
export interface WrittenTune {
  metre: MetreShape;
  /** Its notes and rests, in order — as the score viewer counts them (abcViewer.ts symbolRank:
   *  the engraved notes and rests of the first voice, a chord one, a tied note's every part):
   *  where each starts, its length (quavers), its lowest MIDI pitch (null: a rest), whether it
   *  is tied to the next. */
  symbols: { at: number; quavers: number; pitch: number | null; tied: boolean }[];
  /** Quavers from its first note to its end. */
  length: number;
  readonly header: string[];
  readonly elements: Element[];
  readonly bars: BarLine[];
  /** What is written after its last note and its last bar line. */
  readonly tail: string;
  readonly trailing: string[];
}

/** A key signature from a K: field — tonic, mode (any of ABC's, abbreviated or not), explicit
 *  accidentals — each letter's alteration. Unreadable or none: no sharps or flats. */
export function keySignature(field: string): Record<string, number> {
  const sig: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  const text = field.trim();
  // the Highland pipes' written signature
  if (/^Hp/.test(text)) return { ...sig, F: 1, C: 1 };
  const m = /^([A-G])([#b]?)\s*([A-Za-z]*)/.exec(text);
  const words = text.split(/\s+/);
  if (m && !words.some(w => w.toLowerCase() === 'exp')) {
    const mode = m[3]!.toLowerCase();
    // semitones and letters from the mode's parent major up to its tonic
    const shape: [number, number] = mode === 'm' || mode.startsWith('min') || mode.startsWith('aeo') ? [9, 5]
      : mode.startsWith('dor') ? [2, 1] : mode.startsWith('phr') ? [4, 2] : mode.startsWith('lyd') ? [5, 3]
        : mode.startsWith('mix') ? [7, 4] : mode.startsWith('loc') ? [11, 6] : [0, 0];
    const tonic = NATURAL[m[1]!]! + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
    const parent = tonic - shape[0];
    const root = (LETTERS.indexOf(m[1]!) - shape[1] + 7) % 7;
    MAJOR.forEach((step, i) => {
      const letter = LETTERS[(root + i) % 7]!;
      let alt = (((parent + step - NATURAL[letter]!) % 12) + 12) % 12;
      if (alt > 6) alt -= 12;
      sig[letter] = alt;
    });
  }
  // explicit accidentals: K:D ^c, K:Dmix exp ^f
  for (const w of words) {
    const a = /^(\^\^|\^|__|_|=)([A-Ga-g])$/.exec(w);
    if (a) sig[a[2]!.toUpperCase()] = altOf(a[1]!);
  }
  return sig;
}

const altOf = (acc: string): number => (acc === '^' ? 1 : acc === '^^' ? 2 : acc === '_' ? -1 : acc === '__' ? -2 : 0);
const accOf = (alt: number): string => (alt === 1 ? '^' : alt === 2 ? '^^' : alt === -1 ? '_' : alt === -2 ? '__' : '=');

/** A length as written (digits, slashes, digits) in L: units. */
function unitsOf(len: string): number {
  const m = /^(\d*)(\/*)(\d*)$/.exec(len);
  if (!m) return 1;
  const num = m[1] ? Number(m[1]) : 1;
  if (!m[2]) return num;
  const den = m[3] ? Number(m[3]) * 2 ** (m[2].length - 1) : 2 ** m[2].length;
  return num / den;
}

/** `units` of L: written as a length: "", "2", "/", "3/2". */
function lengthText(units: number): string {
  for (const den of [1, 2, 4, 8, 16, 32, 64, 3, 6, 12, 24, 48]) {
    const num = Math.round(units * den);
    if (num < 1 || Math.abs(num / den - units) > EPS) continue;
    return `${num === 1 ? '' : num}${den === 1 ? '' : den === 2 ? '/' : `/${den}`}`;
  }
  return String(units);
}

function midiOf(letter: string, octave: string, alt: number): number {
  // C (uppercase) is middle C, MIDI 60; c an octave up
  let m = 60 + NATURAL[letter.toUpperCase()]! + (letter === letter.toLowerCase() ? 12 : 0) + alt;
  for (const c of octave) m += c === "'" ? 12 : -12;
  return m;
}

/** A position, as a map key: equal within EPS. */
const place = (x: number): number => Math.round(x / EPS) * EPS;
const near = (a: number, b: number): boolean => Math.abs(a - b) < EPS;

const BAR_RE = /^(?:\[\||:*\|+[\]:]*\d*(?:[,-]\d+)*|::+)/;
const PITCH_RE = /^(\^\^|\^|__|_|=)?([A-Ga-g])([,']*)(\d*\/*\d*)/;
const DECORATION_CHARS = '.~HLMOPSTuvJR';
/** A tuplet's notes in the time of how many, when it does not say (ABC's table). */
const DEFAULT_Q: Record<number, number> = { 2: 3, 3: 2, 4: 3, 6: 2, 8: 3 };

/** `abc` read for its bars; null when it holds what this cannot lay out (see above), or no note. */
export function readTune(abc: string): WrittenTune | null {
  const lines = abc.replace(/\r/g, '').split('\n');
  let k = lines.findIndex(l => /^K:/.test(l));
  if (k < 0) {
    const body = lines.findIndex(l => !l.startsWith('%') && !FIELD_LINE.test(l));
    k = body < 0 ? lines.length - 1 : body - 1;
  }
  const header = lines.slice(0, k + 1);
  const field = (name: string) => [...header].reverse().find(l => l.startsWith(`${name}:`))?.slice(name.length + 1).trim();
  const metre = parseMetre(field('M') ?? '4/4');
  if (!metre) return null;
  const unitOf = (text: string): number | null => {
    const u = /^(\d+)\/(\d+)$/.exec(text.trim());
    return u ? (8 * Number(u[1])) / Number(u[2]) : null;
  };
  // ABC's default unit: a sixteenth under a metre of 3/4
  const given = field('L');
  let unit = given !== undefined ? unitOf(given) : metre.bar < 6 ? 0.5 : 1;
  if (!unit) return null;
  let sig = keySignature(field('K') ?? '');
  const elements: Element[] = [];
  const bars: BarLine[] = [];
  const trailing: string[] = [];
  let at = 0;
  let prefix = '';
  let tuplet: { left: number; of: number; factor: number } | null = null;
  let brokenNext = 1;
  /** The accidentals of the bar being read: pitch (letter and octave) to alteration. */
  let held = new Map<string, number>();
  const sameMetre = (text: string) => parseMetre(text)?.bar === metre.bar;

  const pitchOf = (acc: string, letter: string, octave: string, len: string): Pitch => {
    const id = letter + octave;
    // a note tied over a bar line keeps the accidental it was tied with — it alone in the bar
    const last = elements[elements.length - 1];
    const tied = last?.tie ? last.pitches.find(p => p.letter + p.octave === id)?.alt : undefined;
    const alt = acc ? altOf(acc) : held.get(id) ?? tied ?? sig[letter.toUpperCase()]!;
    if (acc) held.set(id, alt);
    return { acc, letter, octave, len, midi: midiOf(letter, octave, alt), alt };
  };
  const push = (kind: Element['kind'], pitches: Pitch[], text: string, len: string, tie: string, units: number, whole = false): Element => {
    const after = brokenNext !== 1;
    let factor = brokenNext;
    brokenNext = 1;
    let glued = after;
    if (tuplet !== null && kind !== 'spacer') {
      glued ||= tuplet.left < tuplet.of;
      factor *= tuplet.factor;
      if (--tuplet.left <= 0) tuplet = null;
      whole = true;
    }
    const quavers = kind === 'spacer' ? 0 : units * unit! * factor;
    const el: Element = { kind, prefix, pitches, text, len, tie, suffix: '', broken: '', at, quavers, unit: unit!, whole: whole || after, glued, sig };
    prefix = '';
    elements.push(el);
    at += quavers;
    return el;
  };

  for (const raw of lines.slice(k + 1)) {
    if (/^\s*%/.test(raw)) { trailing.push(raw); continue; }
    const f = FIELD_LINE.exec(raw);
    if (f) {
      const [, name, value] = f;
      if (name === 'K') { sig = keySignature(value!); prefix += `[K:${value!.trim()}]`; continue; }
      if (name === 'L') { unit = unitOf(value!); if (!unit) return null; prefix += `[L:${value!.trim()}]`; continue; }
      if (name === 'M') { if (!sameMetre(value!)) return null; continue; }
      if (name === 'V' || name === 'w' || name === 'P' || name === 'X') return null;
      trailing.push(raw);
      continue;
    }
    // (an unescaped % starts a comment)
    const line = raw.replace(/(^|[^\\])%.*$/, '$1');
    let i = 0;
    while (i < line.length) {
      const s = line.slice(i), c = line[i]!;
      if (/\s/.test(c) || c === '\\' || c === '`') { i++; continue; }
      if (c === '"' || c === '!' || c === '+' || c === '{') {
        const e = line.indexOf(c === '{' ? '}' : c, i + 1);
        if (e < 0) return null;
        prefix += line.slice(i, e + 1);
        i = e + 1;
        continue;
      }
      if (DECORATION_CHARS.includes(c)) { prefix += c; i++; continue; }
      const tup = /^\((\d)(?::(\d*))?(?::(\d*))?/.exec(s);
      if (tup) {
        const p = Number(tup[1]);
        const q = tup[2] ? Number(tup[2]) : DEFAULT_Q[p] ?? (metre.beats.every(b => b === 3) ? 3 : 2);
        const r = tup[3] ? Number(tup[3]) : p;
        tuplet = { left: r, of: r, factor: q / p };
        prefix += tup[0];
        i += tup[0].length;
        continue;
      }
      if (c === '(') { prefix += c; i++; continue; }
      if (c === ')') {
        const last = elements[elements.length - 1];
        if (last && !prefix) last.suffix += c; else prefix += c;
        i++;
        continue;
      }
      const inline = /^\[([A-Za-z]):([^\]]*)\]/.exec(s);
      if (inline) {
        const [, name, value] = inline;
        if (name === 'V' || name === 'P') return null;
        if (name === 'M' && !sameMetre(value!)) return null;
        if (name === 'K') sig = keySignature(value!);
        if (name === 'L') { unit = unitOf(value!); if (!unit) return null; }
        if (name !== 'M') prefix += inline[0];
        i += inline[0].length;
        continue;
      }
      const bar = /^\[\d+(?:[,-]\d+)*/.exec(s) ?? BAR_RE.exec(s);
      if (bar) {
        // what is written right before a bar line belongs there — a "D.C.", a !fine! ends its
        // part —, not to the note that opens the next one
        const last = elements[elements.length - 1];
        if (last && prefix) {
          if (brokenNext !== 1) return null;
          last.suffix += prefix;
          prefix = '';
        }
        bars.push({ text: bar[0], at });
        held = new Map();
        i += bar[0].length;
        continue;
      }
      if (c === '>' || c === '<') {
        const m = /^(>+|<+)/.exec(s)![0];
        const last = elements[elements.length - 1];
        if (!last || brokenNext !== 1) return null;
        const x = 1 - 1 / 2 ** m.length;
        const mine = c === '>' ? 1 + x : 1 - x;
        // the note before lengthened or shortened after the fact
        at += last.quavers * (mine - 1);
        last.quavers *= mine;
        last.broken = m;
        last.whole = true;
        brokenNext = c === '>' ? 1 - x : 1 + x;
        i += m.length;
        continue;
      }
      if (c === '[') {
        const e = line.indexOf(']', i + 1);
        if (e < 0) return null;
        const inner = line.slice(i + 1, e);
        const pitches: Pitch[] = [];
        let j = 0, ownLengths = false;
        while (j < inner.length) {
          const pm = PITCH_RE.exec(inner.slice(j));
          if (!pm) { j++; continue; }
          pitches.push(pitchOf(pm[1] ?? '', pm[2]!, pm[3]!, pm[4]!));
          if (pm[4]) ownLengths = true;
          j += pm[0].length;
        }
        if (!pitches.length) return null;
        const after = /^(\d*\/*\d*)(\.?-)?/.exec(line.slice(e + 1))!;
        push('chord', pitches, inner, after[1]!, after[2] ?? '', unitsOf(pitches[0]!.len || '1') * unitsOf(after[1]!), ownLengths);
        i = e + 1 + after[0].length;
        continue;
      }
      const pm = PITCH_RE.exec(s);
      if (pm) {
        const tie = /^\.?-/.exec(line.slice(i + pm[0].length))?.[0] ?? '';
        push('note', [pitchOf(pm[1] ?? '', pm[2]!, pm[3]!, '')], '', pm[4]!, tie, unitsOf(pm[4]!));
        i += pm[0].length + tie.length;
        continue;
      }
      const rm = /^([zxZXy])(\d*\/*\d*)/.exec(s);
      if (rm) {
        if (rm[1] === 'y') push('spacer', [], rm[0], '', '', 0);
        else if (rm[1] === 'Z' || rm[1] === 'X') push('rest', [], rm[1], rm[2]!, '', ((Number(rm[2]) || 1) * metre.bar) / unit, true);
        else push('rest', [], rm[1]!, rm[2]!, '', unitsOf(rm[2]!));
        i += rm[0].length;
        continue;
      }
      // anything else this does not know: nothing written rather than something lost
      return null;
    }
  }
  if (!elements.some(e => e.kind === 'note' || e.kind === 'chord')) return null;
  const symbols = elements.map(e => ({ at: e.at, quavers: e.quavers, pitch: e.pitches.length ? Math.min(...e.pitches.map(p => p.midi)) : null, tied: !!e.tie }));
  return { metre, symbols, length: at, header, elements, bars, tail: prefix, trailing };
}

/** One MIDI pitch a quaver of the tune as written, from its first quaver (what the audio sync
 *  aligns: syncedScore.tsx scoreContour's rule, a rest keeping the pitch before it). */
export function scoreOf(t: WrittenTune): number[] {
  const out: number[] = [];
  let last = t.symbols.find(s => s.pitch !== null)!.pitch!;
  let e = 0;
  for (let q = 0; q < Math.ceil(t.length - EPS); q++) {
    while (e + 1 < t.symbols.length && t.symbols[e + 1]!.at <= q + EPS) e++;
    const s = t.symbols[e]!;
    if (s.pitch !== null && q < s.at + s.quavers - EPS) last = s.pitch;
    out.push(last);
  }
  return out;
}

/** Where each beam starts in a bar (transcription.ts beamStarts). */
function beamStarts(metre: MetreShape): Set<number> {
  if (metre.beats.length === 4 && metre.beats.every(b => b === 2)) return new Set([0, 4]);
  const out = new Set<number>();
  let at = 0;
  for (const b of metre.beats) { out.add(at); at += b; }
  return out;
}

/** The tune written again with its bar lines at `starts` (quavers from its first note, where a
 *  bar starts) — its own repeat signs, endings and double bars kept where they are, as bar lines
 *  too; its header and the lines after its music as they were. */
export function writeTune(t: WrittenTune, starts: number[]): string {
  const { metre, elements } = t;
  const end = t.length;
  // what the user wrote other than a plain bar line stays: before the first note, at the end
  // (the closing one), and in between where it was
  const leading = t.bars.filter(b => b.at <= EPS && b.text !== '|').map(b => b.text).join('');
  const closing = t.bars.filter(b => b.at >= end - EPS && b.at > EPS).map(b => b.text).join('');
  const lineAt = new Map<number, string[]>();
  for (const s of starts) if (s > EPS && s < end - EPS) lineAt.set(place(s), lineAt.get(place(s)) ?? []);
  for (const b of t.bars) {
    if (b.text === '|' || b.at <= EPS || b.at >= end - EPS) continue;
    lineAt.set(place(b.at), [...(lineAt.get(place(b.at)) ?? []), b.text]);
  }
  // a plain bar line where the user's signs say none (an ending's "[1" after its bar line)
  const lines = [...lineAt.entries()].sort((a, b) => a[0] - b[0]).map(([at, texts]): [number, string] => {
    const s = texts.join('');
    return [at, !s ? '|' : /[|:]/.test(s[0]!) ? s : `|${s}`];
  });
  const beams = beamStarts(metre);

  let out = leading;
  let li = 0;
  let barsOnLine = 0;
  let held = new Map<string, number>();
  // a pickup's beams counted back from the first bar line (transcription.ts writeAbc)
  const first = lines[0]?.[0];
  let inBar = first !== undefined ? (((metre.bar - first) % metre.bar) + metre.bar) % metre.bar : 0;
  let previous = 0;
  let started = false;

  const barLine = (text: string) => {
    // no space before a bar line, as TheSession writes them
    out += text;
    barsOnLine++;
    if (barsOnLine >= BARS_PER_LINE) { out += '\n'; barsOnLine = 0; } else out += ' ';
    inBar = 0;
    previous = 0;
    held = new Map();
  };
  /** A pitch spelled in the new bars: its accidental where the bar so far does not give its
   *  alteration (the one typed kept on a note's first piece). */
  const spell = (p: Pitch, sig: Record<string, number>, first: boolean): string => {
    const id = p.letter + p.octave;
    let acc = first ? p.acc : '';
    if (acc) held.set(id, p.alt);
    else if ((held.get(id) ?? sig[p.letter.toUpperCase()]!) !== p.alt) { acc = accOf(p.alt); held.set(id, p.alt); }
    return acc + p.letter + p.octave + p.len;
  };
  /** An element, or a piece of it `quavers` long (null: as written); `first`: the piece that
   *  carries what precedes it. */
  const symbol = (e: Element, quavers: number | null, first: boolean, tie: string): string => {
    const len = quavers === null ? e.len : lengthText(quavers / e.unit / (e.kind === 'chord' ? unitsOf(e.pitches[0]!.len || '1') : 1));
    let s = first ? e.prefix : '';
    if (e.kind === 'note') s += spell(e.pitches[0]!, e.sig, first) + len;
    else if (e.kind === 'chord') {
      // its notes spelled again, what lies between them kept
      let inner = '', j = 0, n = 0;
      while (j < e.text.length) {
        const pm = PITCH_RE.exec(e.text.slice(j));
        if (!pm) { if (first) inner += e.text[j]; j++; continue; }
        inner += spell(e.pitches[n++]!, e.sig, first);
        j += pm[0].length;
      }
      s += `[${inner}]${len}`;
    } else s += e.text + (e.kind === 'spacer' ? '' : len);
    return s + tie;
  };

  for (const e of elements) {
    // the bar lines up to where it starts
    for (; li < lines.length && lines[li]![0] <= e.at + EPS; li++) if (started) barLine(lines[li]![1]);
    // the bar lines inside it cut it, unless it is one kept whole (they then follow it)
    const cuts: number[] = [];
    if (!e.whole && e.kind !== 'spacer') for (let x = li; x < lines.length && lines[x]![0] < e.at + e.quavers - EPS; x++) cuts.push(lines[x]![0]);
    const pieces: number[] = [];
    let from = e.at;
    for (const c of cuts) { pieces.push(c - from); from = c; }
    pieces.push(e.at + e.quavers - from);
    pieces.forEach((q, p) => {
      if (p > 0) barLine(lines[li++]![1]);
      // a piece: the longest lengths a symbol shows, tied (transcription.ts writeAbc)
      const parts: number[] = [];
      if (cuts.length && near(q, Math.round(q)) && Math.round(q) > 0) {
        for (let left = Math.round(q); left > 0;) { const l = LENGTHS.find(x => x <= left)!; parts.push(l); left -= l; }
      } else parts.push(q);
      parts.forEach((len, n) => {
        const firstPart = p === 0 && n === 0, lastPart = p === pieces.length - 1 && n === parts.length - 1;
        const onBeam = near(inBar, Math.round(inBar)) && beams.has(Math.round(inBar) % metre.bar);
        if (started && inBar > EPS && !(firstPart && e.glued) && (onBeam || len > 1 + EPS || previous > 1 + EPS)) out += ' ';
        out += symbol(e, cuts.length ? len : null, firstPart, lastPart ? e.tie : e.kind === 'rest' ? '' : '-');
        started = true;
        previous = len;
        inBar += len;
      });
    });
    out += e.suffix + e.broken;
  }
  out = out.trimEnd() + closing + (t.tail && ` ${t.tail}`);
  return [...t.header, out.split('\n').map(l => l.trimEnd()).join('\n'), ...t.trailing].join('\n');
}
