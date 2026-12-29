// @vitest-environment jsdom
// jsdom for the cursor's events: abcjs times them from the drawn score.
import { describe, it, expect, beforeAll } from 'vitest';
import abcjs from 'abcjs';
import { buildHeardSetAbc } from './abcService';
import { changesSignature, clickSections, noteSignatures, sectionsOf, swingSections, type ClickNote } from './meterSections';
import type { TimingEvent } from './abcTextPlayback';

const JIG = 'X: 1\nR: jig\nM: 6/8\nL: 1/8\nK: D\n';
const REEL = 'X: 1\nR: reel\nM: 4/4\nL: 1/8\nK: D\n';

const setOf = (...tunes: string[]) => buildHeardSetAbc('Set', tunes.map((abc, i) => ({ label: `t${i}`, abc })))!;

beforeAll(() => {
  // jsdom draws no text: abcjs measures it with getBBox.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window.SVGElement.prototype as any).getBBox = function (this: SVGElement) {
    return { x: 0, y: 0, width: (this.textContent ?? '').length * 7, height: 12 };
  };
});

/** The tune as the player hears it: abcjs's note map, the click's track, and
 *  the sections from the cursor's events. */
function play(abc: string, drum?: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tune = abcjs.renderAbc(document.createElement('div'), abc, {})[0] as any;
  const flat = tune.setUpAudio({ chordsOff: true, ...(drum ? { drum, drumBars: 1 } : {}) });
  const tracks: ClickNote[][] = flat.tracks.map((t: { cmd: string; start: number; duration: number; pitch: number; volume: number }[]) =>
    t.filter(e => e.cmd === 'note').map(e => ({ start: e.start, end: e.start + e.duration, pitch: e.pitch, volume: e.volume })));
  const signatures = noteSignatures(tune);
  const { num, den } = tune.getMeterFraction();
  const ms = tune.millisecondsPerMeasure();
  const timer = new abcjs.TimingCallbacks(tune, {}) as unknown as { noteTimings: TimingEvent[] };
  const sections = sectionsOf(signatures, timer.noteTimings, num / den / ms, tune.getPickupLength());
  return { tracks, sections, signatures };
}

/** Lengths in written quavers of the section they are in. */
const quavers = (notes: { start: number; end: number }[], stretch = 1) =>
  notes.map(n => Math.round((n.end - n.start) * 8 / stretch * 100) / 100);

describe('a tune that changes metre', () => {
  it('is known from one that never does', () => {
    expect(changesSignature(play(`${JIG}ABc def|ABc def|`).signatures)).toBe(false);
    expect(changesSignature(play(setOf(`${JIG}ABc def|`, `${JIG}def ABc|`)).signatures)).toBe(false);
    expect(changesSignature(play(setOf(`${JIG}ABc def|`, `${REEL}ABcd efga|`)).signatures)).toBe(true);
  });

  it('is swung in the metre of each tune, at the tempo of each', () => {
    const { tracks, sections } = play(setOf(`${JIG}ABc def|ABc def|`, `${REEL}ABcd efga|ABcd efga|`));
    swingSections(tracks, 75, sections);
    const [jig, reel] = [tracks[0]!.slice(0, 12), tracks[0]!.slice(12)];
    expect(quavers(jig)).toEqual(Array.from({ length: 4 }, () => [1.5, 0.5, 1]).flat());
    // 3/8=120 then 1/4=190: a written quaver of the reel lasts 45/47,5 as long.
    expect(quavers(reel, 45 / 47.5)).toEqual(Array.from({ length: 8 }, () => [1.5, 0.5]).flat());
  });

  it('counts the beats of each tune from its first bar line, past its pickup', () => {
    const { tracks, sections } = play(setOf(`${REEL}ABcd efga|ABcd efg|`, `${JIG}A|ABc def|ABc de|`));
    expect(sections).toHaveLength(2);
    swingSections(tracks, 75, sections);
    // The pickup is the third quaver of a beat: as written.
    expect(quavers(tracks[0]!.slice(15, 22), 47.5 / 45)).toEqual([1, 1.5, 0.5, 1, 1.5, 0.5, 1]);
  });

  it('clicks the beats of each tune, the first of a bar accented', () => {
    const { tracks, sections } = play(setOf(`${REEL}ABcd efga|ABcd efga|`, `${JIG}ABc def|ABc def|`), 'dddd 76 77 77 77 95 60 60 60');
    const click = tracks[tracks.length - 1]!;
    clickSections(click, 4, sections, m => (m.den === 8 ? m.num / 3 : m.num));
    expect(click.map(c => Number(c.pitch))).toEqual([76, 77, 77, 77, 76, 77, 77, 77, 76, 77, 76, 77]);
    // On the notes that open the beats, reel then jig.
    const notes = tracks[0]!;
    const beats = [0, 2, 4, 6, 8, 10, 12, 14, 16, 19, 22, 25].map(i => notes[i]!.start);
    click.forEach((c, i) => expect(c.start).toBeCloseTo(beats[i]!, 5));
  });

  it('plays round the repeats of each tune in the same way', () => {
    const { tracks, sections } = play(setOf(`${REEL}|:ABcd efga:|`, `${JIG}|:ABc def:|`));
    swingSections(tracks, 75, sections);
    expect(quavers(tracks[0]!.slice(0, 16))).toEqual(Array.from({ length: 8 }, () => [1.5, 0.5]).flat());
    expect(quavers(tracks[0]!.slice(16), 47.5 / 45)).toEqual(Array.from({ length: 4 }, () => [1.5, 0.5, 1]).flat());
  });
});
