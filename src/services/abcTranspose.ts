// ── An ABC tune, written out in another key ──────────────────────────────────
// For a score Cadence builds itself — a detection's stand-in from the
// recognition index, a heard set fused from them — shown in the key it was
// PLAYED in (2026-11-07): the text itself transposed, K: lines, notes and
// accidentals, so the stave, the ABC face, the playback, the audio sync and
// the Play-along all read the same key with nothing to say it was moved. A
// card's own score is never rewritten: the viewer opens it transposed instead
// (viewerShared.ts's initialTranspose), the file staying as the user wrote it.
//
// abcjs's own strTranspose, which needs the tune parsed (renderAbc on '*'
// draws nothing). About one setting in a hundred defeats it: the text comes
// back as it was, or with some of its notes in the wrong key. So the pitches
// are checked, and a tune that did not move whole is given as it is written —
// `moved` false, for the caller to say so.

export interface TransposedAbc {
  abc: string;
  /** False when the tune was to move and is given as written instead. */
  moved: boolean;
}

/** The text as strTranspose can work on it. It replaces notes by their position
 *  in the text it is given, but takes those positions from abcjs's parse, which
 *  turns \r\n into \n first: every note after the first line was off, on all
 *  but two of TheSession's 55 838 settings (2026-12-29). And it knows a mode by
 *  its three letters only: "K: Edorian" moved up a tone was written "Gbdorian". */
function transposable(abc: string): string {
  return abc
    .replace(/\r\n?/g, '\n')
    .replace(/(^K:|\[K:)(\s*[A-G][#b]?\s*)(maj|min|ion|dor|phr|lyd|mix|aeo|loc)[a-z]+/gim, '$1$2$3');
}

export async function transposeAbcText(abc: string, semitones: number): Promise<TransposedAbc> {
  const steps = Math.round(semitones);
  if (steps === 0) return { abc, moved: true };
  try {
    const abcjs = await import('abcjs');
    const pitchesOf = (text: string): number[] => {
      const [tune] = abcjs.renderAbc('*', text);
      // Chords left out: what they are voiced as is abcjs's choice.
      const { tracks } = (tune as unknown as { setUpAudio: (o: object) => { tracks: MidiCommand[][] } }).setUpAudio({ chordsOff: true });
      return melodyPitches(tracks);
    };
    const text = transposable(abc);
    const before = pitchesOf(text);
    const moved = abcjs.strTranspose(text, abcjs.renderAbc('*', text), steps);
    const after = pitchesOf(moved);
    const whole = before.length === after.length && before.every((p, i) => after[i] === p + steps);
    return whole ? { abc: moved, moved: true } : { abc, moved: false };
  } catch {
    return { abc, moved: false };
  }
}

interface MidiCommand { cmd: string; pitch?: number | string; channel?: number }

/** The drums' channel, which no key moves. */
const DRUM_CHANNEL = 9;

function melodyPitches(tracks: MidiCommand[][]): number[] {
  return tracks
    .filter(track => !track.some(c => c.cmd === 'program' && c.channel === DRUM_CHANNEL))
    .flatMap(track => track.filter(c => c.cmd === 'note').map(c => Number(c.pitch)));
}
