import { describe, expect, it } from 'vitest';
import abcjs from 'abcjs';
import { readTune, scoreOf, writeTune, keySignature } from './abcBars';

// The bars of an ABC laid out again ("Align the bars", abcBars.ts): the notes as they sound,
// quaver by quaver, never changed; a tap counted as the score viewer counts it (abcjs's own
// elements, abcViewer.ts symbolRank).

/** abcjs's notes and rests of the first voice (the viewer's count), and its bar lines' places
 *  in quavers. */
function engraved(abc: string) {
  const tune = abcjs.parseOnly(abc)[0]!;
  const notes: number[] = [];
  const bars: number[] = [];
  let at = 0;
  // (abcjs keeps a tuplet's notes at their written length, its multiplier on the first)
  let mult = 1, left = 0;
  type El = { el_type?: string; duration?: number; startTriplet?: number; tripletMultiplier?: number; tripletR?: number };
  for (const line of tune.lines as { staff?: { voices?: El[][] }[] }[]) {
    for (const el of line.staff?.[0]?.voices?.[0] ?? []) {
      if (el.el_type === 'bar') bars.push(at);
      if (el.el_type !== 'note') continue;
      if (el.startTriplet) { mult = el.tripletMultiplier ?? 1; left = el.tripletR ?? el.startTriplet; }
      notes.push(at);
      at += (el.duration ?? 0) * 8 * (left > 0 ? mult : 1);
      if (left > 0) left--;
    }
  }
  return { notes, bars, warnings: tune.warnings ?? [] };
}

const tune = (body: string, head = 'M:4/4\nL:1/8\nK:D') => `X: 1\nT: Test\n${head}\n${body}`;
/** Bar lines every `B` quavers through position `at`. */
const every = (t: ReturnType<typeof readTune>, at: number) => {
  const out: number[] = [];
  for (let s = at - t!.metre.bar * Math.floor(at / t!.metre.bar); s < t!.length; s += t!.metre.bar) out.push(s);
  return out;
};
const music = (abc: string) => abc.split('\n').filter(l => !/^[A-Za-z]:/.test(l)).join('\n');

describe('readTune: the notes and rests, as the score viewer counts them', () => {
  const cases = [
    tune('D2FA dAFA|BEED B,EED|D2FA dAFA|B^cde fdd2|]'),
    tune('|:"D"d2 {e}dB ~A2FA|[DF]2 [Ad]>c dz z2:|[1 d8:|[2 d4- d4|]'),
    tune('(3ABc d2 !trill!e2 (fg)|a/b/c\'/d\'/ e\'2 z4|', 'M:4/4\nL:1/8\nK:Ador'),
    tune('G3 B2d|c3 A2F|G3- G2z|]', 'M:6/8\nL:1/8\nK:G'),
    tune('A4 B4|c8|]', 'M:3/2\nL:1/4\nK:C'),
  ];
  for (const abc of cases) {
    it(`counts and places them as abcjs does: ${music(abc).slice(0, 40)}`, () => {
      const t = readTune(abc)!;
      expect(t).not.toBeNull();
      const e = engraved(abc);
      expect(t.symbols.length).toBe(e.notes.length);
      t.symbols.forEach((s, i) => expect(Math.abs(s.at - e.notes[i]!)).toBeLessThan(1e-3));
    });
  }

  it('counts a spacer as the viewer does: abcjs makes it a note element (a rest of type spacer)', () => {
    // (abcjs gives the spacer a duration it never plays: its places are not compared, its rank is)
    const abc = tune('AB y CD y2 EF|z ~G y A2|]');
    const t = readTune(abc)!;
    const els: { el_type?: string; rest?: { type: string } }[] = [];
    for (const line of abcjs.parseOnly(abc)[0]!.lines as { staff?: { voices?: typeof els[] }[] }[]) els.push(...(line.staff?.[0]?.voices?.[0] ?? []));
    const viewer = els.filter(e => e.el_type === 'note');
    expect(t.symbols.length).toBe(viewer.length);
    const spacers = (xs: boolean[]) => xs.flatMap((s, i) => (s ? [i] : []));
    expect(spacers(t.elements.map(e => e.kind === 'spacer'))).toEqual(spacers(viewer.map(e => e.rest?.type === 'spacer')));
    expect(spacers(t.elements.map(e => e.kind === 'spacer'))).toEqual([2, 5, 10]);
  });

  it('says null where the bars cannot be laid out', () => {
    expect(readTune(tune('D2FA dAFA|\nV:2\nD8|'))).toBeNull();
    expect(readTune(tune('D2FA dAFA|\nw: la la la la'))).toBeNull();
    expect(readTune(tune('D2FA dAFA|[M:6/8] DFA dAF|'))).toBeNull();
    expect(readTune(tune('D2FA dAFA|\nP:B\nd8|'))).toBeNull();
  });

  it('reads the pitches the bar\'s accidentals and the key give', () => {
    const t = readTune(tune('F ^F F =F f c C c|', 'M:4/4\nL:1/8\nK:G'))!;
    expect(t.symbols.map(s => s.pitch)).toEqual([66, 66, 66, 65, 78, 72, 60, 72]);
  });
});

describe('keySignature', () => {
  it('reads any mode, abbreviated or not, and explicit accidentals', () => {
    const sharps = (k: string) => Object.entries(keySignature(k)).filter(([, a]) => a !== 0).map(([l, a]) => `${l}${a > 0 ? '#' : 'b'}`).sort().join(' ');
    expect(sharps('D')).toBe('C# F#');
    expect(sharps('Dmaj')).toBe('C# F#');
    expect(sharps('Ador')).toBe('F#');
    expect(sharps('E dorian')).toBe('C# F#');
    expect(sharps('Bm')).toBe('C# F#');
    expect(sharps('Gmix')).toBe('');
    expect(sharps('F')).toBe('Bb');
    expect(sharps('Ebmaj')).toBe('Ab Bb Eb');
    expect(sharps('none')).toBe('');
    expect(sharps('D exp ^f')).toBe('F#');
  });
});

describe('writeTune: the bars laid out again', () => {
  it('moves the bar lines half a bar, the notes as they sound, a note across a bar line tied', () => {
    const abc = tune('D2FA dAFA|BEED B,EED|D2FA dAFA|B^cde f2d2|]');
    const t = readTune(abc)!;
    const out = writeTune(t, every(t, 4));
    expect(music(out)).toBe('D2 FA| dAFA BEED| B,EED D2 FA| dAFA B^cde|\nf2 d2|]');
    expect(out.startsWith('X: 1\nT: Test\nM:4/4\nL:1/8\nK:D\n')).toBe(true);
    expect(scoreOf(readTune(out)!)).toEqual(scoreOf(t));
    const e = engraved(out);
    expect(e.warnings).toEqual([]);
    expect(e.bars.slice(0, 4)).toEqual([4, 12, 20, 28]);
    // a long note across the new bar line: tied, the lengths the transcriber writes
    const long = readTune(tune('d8|e4 f4|g8|]'))!;
    expect(music(writeTune(long, every(long, 2)))).toBe('d2-| d6 e2-| e2 f4 g2-| g6|]');
  });

  it('spells the accidentals again for the new bars: the bar a sharp held over has none of it', () => {
    const t = readTune(tune('^F G F G A B c d|c8|]', 'M:4/4\nL:1/8\nK:C'))!;
    const out = writeTune(t, every(t, 2));
    expect(music(out)).toBe('^FG| ^FGAB cd c2-| c6|]');
    expect(scoreOf(readTune(out)!)).toEqual(scoreOf(t));
    // and a natural no longer needed where the key's sharp was cancelled in the old bar only
    const k = readTune(tune('=F2 F2 A4|]', 'M:4/4\nL:1/8\nK:G'))!;
    expect(scoreOf(readTune(writeTune(k, every(k, 2)))!)).toEqual(scoreOf(k));
  });

  it('keeps what the notes carry, the repeats and endings where they were', () => {
    const abc = tune('|:"D"d2 {e}dB ~A2FA|!trill!d4 [DF]2 A2:|[1 d8:|[2 d4 z4|]');
    const t = readTune(abc)!;
    const out = writeTune(t, every(t, 4));
    for (const s of ['"D"d2', '{e}dB', '~A2', '!trill!d', '[DF]', ':|', '[1', '[2', '|:']) expect(out).toContain(s);
    expect(scoreOf(readTune(out)!)).toEqual(scoreOf(t));
    expect(engraved(out).warnings).toEqual([]);
  });

  it('a 6/8 tune: its beams on the dotted crotchets, a pickup counted back from the first bar', () => {
    const t = readTune(tune('D|G2B dBG|A2B cBA|G2B dBG|F2A d3|]', 'M:6/8\nL:1/8\nK:G'))!;
    expect(music(writeTune(t, every(t, 1)))).toBe('D| G2 B dBG| A2 B cBA| G2 B dBG|\nF2 A d3|]');
  });
});
