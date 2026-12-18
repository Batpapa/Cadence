// abccontour — FolkFriend's midi.py `to_notes` + `to_midi_contour(tempo=125)` (Tom Wyllie, MIT), the quantiser of
// FolkFriend's index builder, on the note events of genmidi.rs instead of a MIDI file: notes taken at their note-off, track after track (the sounding notes shared across tracks),
// a pitch already sounding not restarted; 240 ticks a quaver; a note shorter than a quaver still gets one, the next
// skipped until the music catches up; a longer one not a whole number of quavers rounded up when behind.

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
    let mut sounding: [Option<u32>; 256] = [None; 256];
    let mut music: i64 = 0;
    let mut output: i64 = 0;
    let bytes = unsafe { out.as_mut_vec() };
    for tr in tracks {
        for e in tr {
            // the note number as a byte of the file (abc2midi writes (char) pitch)
            let n = (e.note & 0xff) as usize;
            if e.on {
                if sounding[n].is_none() {
                    sounding[n] = Some(e.time);
                }
                continue;
            }
            let start = match sounding[n].take() {
                Some(s) => s,
                None => continue,
            };
            // a note-off in a later track than its note-on can come before it: JavaScript then subtracts
            let duration = e.time as i64 - start as i64;
            music += duration;
            if music <= output {
                continue;
            }
            let ch = CONTOUR_CHARS[rel_pitch(n as i32)];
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
