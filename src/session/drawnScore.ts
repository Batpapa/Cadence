import { slotNotes, type FollowResult } from './scoreFollow';
import { stripForRender } from '../services/abcService';
import type { MidiPitch } from '../services/abcTapNote';

// ── A tune as abcjs draws it, on a timeline ──────────────────────────────────
// What a recording is aligned on and what the cursor of a synced score walks
// (components/syncedScore.tsx): read off the same engraving, so that the two
// are one to one.

export interface NoteEvent {
  milliseconds: number; millisecondsPerMeasure: number;
  left: number; top: number; height: number; elements?: Element[][];
  midiPitches?: MidiPitch[];
  /** Where the note is in the ABC text — every note of a chord. */
  startCharArray?: number[]; endCharArray?: number[];
}
export interface Timeline {
  events: NoteEvent[]; lastMoment: number;
  /** The drawing's quaver slots, with their pitches (slotNotes). */
  notes: { ms: number[]; pitch: (number | undefined)[] };
  /** The moment of each quaver of the alignment's score, for `slotsFor`. */
  slots: number[]; slotsFor: Scored | null;
}

/** What places a quaver on the drawing: the score aligned or followed, one
 *  MIDI pitch per quaver — an alignment's, or a live clock's. */
export type Scored = Pick<FollowResult, 'pitches'>;

/** The drawn notes of an engraved tune on abcjs's timeline: its events, and
 *  the quaver slots they fill with the pitch drawn there (slotNotes). What the
 *  cursor walks — and what the alignment reads (scoreContour). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function timelineOf(abcjs: typeof import('abcjs'), visual: any, meter: string): Timeline {
  // What gives the timeline's events their pitches (`midiPitches`). No sound
  // is made: it only builds the note sequence.
  try { visual.setUpAudio(); } catch { /* no pitches: the slots are then stretched */ }
  const timer = new abcjs.TimingCallbacks(visual, {});
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const events = (timer.noteTimings as any[]).filter(e => e.type === 'event') as NoteEvent[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const lastMoment = (timer as any).lastMoment as number;
  const isNote = (ev: NoteEvent) => (ev.elements ?? []).some(g => g.some(el => el.classList?.contains('abcjs-note')));
  const notes = slotNotes(events.map(ev => ({
    milliseconds: ev.milliseconds, millisecondsPerMeasure: ev.millisecondsPerMeasure, isNote: isNote(ev),
    pitch: ev.midiPitches?.length ? Math.min(...ev.midiPitches.map(p => p.pitch)) : undefined,
  })), lastMoment, meter);
  return { events, lastMoment, notes, slots: notes.ms, slotsFor: null };
}

/** The score to align a recording on, from the ABC that is drawn: one MIDI
 *  pitch per quaver, repeats played out as abcjs plays them (2026-10-29). It
 *  was the recognition index's contour alone, which the index builder unfolds
 *  its own way — setting 16960 of Mick O'Connor's came out A A B for a tune
 *  played A A B B, and the cursor lost a part every pass (the user). The two
 *  now compete, the better fit kept (scoreFollowWorker.ts); with this one any
 *  version can be followed, in the index or not, and its quavers are the
 *  cursor's slots one to one. A tied note's continuation carries no pitch: it
 *  keeps the one before. Null when there are no notes. */
export async function scoreContour(abc: string, meter: string): Promise<number[] | null> {
  const abcjs = await import('abcjs');
  // Engraved out of sight ("*"): the timeline needs a drawing, not a screen.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const visual: any = abcjs.renderAbc('*', abc, { add_classes: true })[0];
  if (!visual) return null;
  const { pitch } = timelineOf(abcjs, visual, meter).notes;
  const first = pitch.find(p => p !== undefined);
  if (first === undefined || pitch.length < 2) return null;
  let last = first;
  return pitch.map(p => (last = p ?? last));
}

/** A version as a synced score draws it: what the score viewer draws
 *  (stripForRender — no `Z:` transcriber under the last line, 2026-10-30),
 *  less what it only silences: the dialog's header already names the tune,
 *  and title and R: would only push the music down. */
export function bareScore(abc: string): string {
  return stripForRender(abc).split('\n').filter(l => !/^(T|R):/.test(l)).join('\n');
}

/** A version's meter, as slotNotes wants it: "C" is 4/4, "C|" 2/2. */
export function meterOf(abc: string): string {
  const m = /^M:\s*(\S+)/m.exec(abc)?.[1];
  return m === 'C' ? '4/4' : m === 'C|' ? '2/2' : m && /^\d+\/\d+$/.test(m) ? m : '4/4';
}
