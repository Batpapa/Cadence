// abccontour — FolkFriend's midi.py `to_notes` + `to_midi_contour(tempo=125)` (Tom Wyllie, MIT), the quantiser of
// FolkFriend's index builder, on the note events of genmidi.rs instead of a MIDI file: notes taken at their note-off, track after track (the sounding notes shared across tracks),
// a pitch already sounding not restarted; 240 ticks a quaver; a note shorter than a quaver still gets one, the next
// skipped until the music catches up; a longer one not a whole number of quavers rounded up when behind.
// One departure: a dotted pair read as two quavers (level_dotted_pairs).

use crate::abc::Ev;

const CONTOUR_CHARS: &[u8; 48] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV";
const QUAVER: i64 = 240;

#[inline]
fn rel_pitch(p: i32) -> usize {
    let mut pitch = p;
    while pitch <= 48 {
        pitch += 12;
    }
    while pitch >= 95 {
        pitch -= 12;
    }
    (pitch - 48) as usize
}

pub fn contour(tracks: &[Vec<Ev>], out: &mut String) {
    let mut notes = notes(tracks);
    level_dotted_pairs(&mut notes);
    let mut music: i64 = 0;
    let mut output: i64 = 0;
    let bytes = unsafe { out.as_mut_vec() };
    for (n, duration) in notes {
        music += duration;
        if music <= output {
            continue;
        }
        let ch = CONTOUR_CHARS[rel_pitch(n)];
        let times;
        if duration % QUAVER == 0 {
            output += duration;
            times = duration / QUAVER;
        } else if duration < QUAVER {
            output += QUAVER;
            times = 1;
        } else {
            // music > output always holds here: rounded up
            times = (duration + QUAVER - 1) / QUAVER;
            output += times * QUAVER;
        }
        for _ in 0..times as usize {
            bytes.push(ch);
        }
    }
}

/// Not midi.py: a dotted note and the short one that completes it to two quavers (`G>F`, `G3/2F/`) are read as a
/// quaver each. One symbol a quaver, the long note took two and the short one was lost (C>D E>F: C C E E), where the
/// recognition hears both — a hornpipe written dotted was never found from a recording of it.
/// Measured 2026-12-29 (docs/abc-reading.md, A12); a short note before its long one (`G<F`) is left as it was: read as
/// two quavers too, no better.
fn level_dotted_pairs(notes: &mut [(i32, i64)]) {
    // (a note ends 1 tick early: a quaver lasts QUAVER - 1)
    let mut i = 0;
    while i + 1 < notes.len() {
        let (long, short) = (notes[i].1 + 1, notes[i + 1].1 + 1);
        if long > QUAVER && short < QUAVER && long + short == 2 * QUAVER {
            notes[i].1 = QUAVER - 1;
            notes[i + 1].1 = QUAVER - 1;
            i += 1;
        }
        i += 1;
    }
}

/// The notes as midi.py reads them, before it quantises them: in the order of their note-offs, track after track,
/// each its pitch and its length in ticks (480 a crotchet). For measuring this reader against abcjs.
pub fn notes(tracks: &[Vec<Ev>]) -> Vec<(i32, i64)> {
    let mut sounding: [Option<u32>; 256] = [None; 256];
    let mut out = Vec::new();
    for tr in tracks {
        for e in tr {
            let n = (e.note & 0xff) as usize;
            if e.on {
                if sounding[n].is_none() {
                    sounding[n] = Some(e.time);
                }
                continue;
            }
            if let Some(s) = sounding[n].take() {
                out.push((n as i32, e.time as i64 - s as i64));
            }
        }
    }
    out
}
