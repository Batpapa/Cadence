/** The swing and the click of a tune that changes metre or tempo on its way —
 *  a set, most of all ("jigs into reels").
 *
 *  abcjs is given one swing and one click for the whole tune, in the first
 *  metre: a reel after a jig went on the jig's grid of three, and a jig after
 *  a reel had four clicks to its bar. Worse with a change of tempo, since
 *  abcjs has already stretched the notes by then: the grid slid along them.
 *
 *  So the tune is cut where either changes, and each stretch takes its own,
 *  on the note map abcjs hands its public `sequenceCallback` (as jigSwing.ts
 *  does for a whole jig). A tune that never changes does not come here: it is
 *  swung exactly as before. */

import { NO_SWING } from './abcService';
import { isCompoundMeter, jigBeatWarp, type SwingNote } from './jigSwing';
import type { TimingEvent } from './abcTextPlayback';

interface Meter { num: number; den: number }

/** What a note is written under: its metre, and its tempo in whole notes a
 *  minute. */
interface Signature extends Meter { tempo: number }

/** A stretch of the tune as it is PLAYED, times in abcjs's whole notes. */
export interface MeterSection extends Meter {
  start: number;
  /** Where a beat falls: its first bar line. */
  beatFrom: number;
  /** How much longer its notes last than written, against the first tempo. */
  stretch: number;
}

/** A note of the click's track, in abcjs's note map. */
export interface ClickNote extends SwingNote { pitch: number; volume: number; instrument?: string }

/* eslint-disable @typescript-eslint/no-explicit-any */

function meterOf(el: any): Meter {
  if (el?.type === 'cut_time') return { num: 2, den: 2 };
  const value = el?.type === 'specified' ? el.value?.[0] : null;
  if (!value) return { num: 4, den: 4 };
  const num = String(value.num).split('+').reduce((sum, n) => sum + parseInt(n, 10), 0);
  return { num, den: parseInt(value.den, 10) || 4 };
}

/** The signature of every note, by where it starts in the source — read off
 *  abcjs's own parse, the one the sound is made from. Written order is enough:
 *  a part played again starts in what is written where it starts. */
export function noteSignatures(tune: any): Map<number, Signature> {
  // abcjs's own reading of a tempo (abc_midi_sequencer.js, interpretTempo).
  const tempoOf = (el: any): number => (el.duration?.[0] ?? 1 / 4) * (el.bpm || 60);
  let tempo = tune.metaText?.tempo ? tempoOf(tune.metaText.tempo) : 180 * tune.getBeatLength();
  let meter: Meter = { num: 4, den: 4 };
  const byChar = new Map<number, Signature>();
  for (const line of tune.lines ?? []) {
    const staff = line.staff?.[0];
    if (!staff) continue;
    if (staff.meter) meter = meterOf(staff.meter);
    for (const el of staff.voices?.[0] ?? []) {
      if (el.el_type === 'meter' || el.el_type === 'timeSignature') meter = meterOf(el);
      else if (el.el_type === 'tempo') tempo = tempoOf(el);
      else if (el.el_type === 'note') byChar.set(el.startChar, { ...meter, tempo });
    }
  }
  return byChar;
}

const same = (a: Signature, b: Signature): boolean => a.num === b.num && a.den === b.den && a.tempo === b.tempo;

/** Whether the tune changes metre or tempo at all. */
export function changesSignature(signatures: Map<number, Signature>): boolean {
  const all = [...signatures.values()];
  return all.some(s => !same(s, all[0]!));
}

/** The stretches, in the order they are played, from the cursor's events:
 *  they go round the repeats and the play order as the sound does.
 *  `perMs` turns their milliseconds into abcjs's whole notes. */
export function sectionsOf(
  signatures: Map<number, Signature>, events: readonly TimingEvent[], perMs: number, pickupLength: number,
): MeterSection[] {
  const out: MeterSection[] = [];
  let cur: Signature | null = null;
  let first: Signature | null = null;
  let barSeen = false;
  for (const ev of events) {
    const char = ev.startCharArray?.find(c => signatures.has(c));
    if (char === undefined) continue;
    const at = ev.milliseconds * perMs;
    const sig = signatures.get(char)!;
    first ??= sig;
    const last = out[out.length - 1];
    if (!cur || !last || !same(cur, sig)) {
      cur = sig;
      barSeen = out.length === 0;
      out.push({ num: sig.num, den: sig.den, start: at, beatFrom: barSeen ? at + pickupLength : at, stretch: first.tempo / sig.tempo });
    } else if (!barSeen && ev.measureStart) {
      barSeen = true;
      last.beatFrom = at;
    }
  }
  return out;
}

/** The events' times are whole milliseconds, a hair off abcjs's own: about a
 *  thousandth of a whole note at the speeds this music is played at. */
const EPS = 0.004;

function sectionAt(sections: readonly MeterSection[], t: number): MeterSection {
  let found = sections[0]!;
  for (const s of sections) if (s.start <= t + EPS) found = s; else break;
  return found;
}

const QUAVER = 1 / 8;

/** Simple time, as abcjs's `addSwing` does it (create-synth.js): the note on
 *  the second half of a beat comes later, and the one before it lasts until
 *  then, unless either half is itself divided. */
function swingPairs(track: SwingNote[], swing: number, sections: readonly MeterSection[]): void {
  const gain = Math.min(swing, 75) / 50 - 1;
  const starts = track.map(n => n.start);
  track.forEach((n, i) => {
    const at = starts[i]!;
    const s = sectionAt(sections, at);
    if (s.den !== 4) return;
    const half = QUAVER * s.stretch;
    const pos = (at - s.beatFrom) / half;
    const k = Math.round(pos);
    if (Math.abs(pos - k) * half > EPS || k % 2 === 0) return;
    if (i > 0 && starts[i - 1]! > at - half + EPS) return;
    if (i < track.length - 1 && starts[i + 1]! < at + half - EPS) return;
    const later = gain * half;
    const before = track[i - 1];
    if (before && Math.abs(before.end - at) < 1e-6) before.end += later;
    n.start += later;
  });
}

/** Swings each stretch in its own metre, in place, on every track: the pairs
 *  of simple time, the beats of three of compound time, nothing elsewhere. */
export function swingSections(tracks: SwingNote[][], swing: number, sections: readonly MeterSection[]): void {
  if (!(swing > NO_SWING) || sections.length === 0) return;
  const warp = jigBeatWarp(swing);
  const heard = (t: number): number => {
    const s = sectionAt(sections, t);
    return isCompoundMeter(s) ? s.beatFrom + warp((t - s.beatFrom) / s.stretch) * s.stretch : t;
  };
  for (const track of tracks) {
    swingPairs(track, swing, sections);
    for (const n of track) { n.start = heard(n.start); n.end = heard(n.end); }
  }
}

/** The click's track with, in each stretch, the beats of its own metre.
 *  abcjs wrote `beats` strokes to every bar, whatever its metre, the first
 *  one accented; they say where the bars start. */
export function clickSections(
  track: ClickNote[], beats: number, sections: readonly MeterSection[], beatsPerBar: (meter: Meter) => number,
): void {
  if (sections.length === 0 || track.length < beats) return;
  const accent = track[0]!;
  // One stroke to the bar: the other woodblock was never loaded.
  const plain = track[1] && beats > 1 ? track[1] : accent;
  const out: ClickNote[] = [];
  for (let i = 0; i < track.length; i += beats) {
    const start = track[i]!.start;
    const s = sectionAt(sections, start);
    const bar = s.num / s.den * s.stretch;
    // The pickup a stretch opens on is no bar: its strokes would run over the
    // first one's. A first bar with none ends where the beats are counted from.
    if (start < s.beatFrom - EPS && s.beatFrom - start < bar - EPS) continue;
    const n = beatsPerBar(s);
    for (let b = 0; b < n; b++) {
      const at = start + bar * b / n;
      out.push({ ...(b === 0 ? accent : plain), start: at, end: at + bar / n });
    }
  }
  track.length = 0;
  track.push(...out);
}
