// A contour written as ABC, for display (the recognition screen's window notes).
//
// FolkFriend's abc module (abc/key_converter.rs, abc/key_types.rs) by Tom Wyllie
// (https://github.com/TomWyllie/folkfriend, GPL-3.0), copied unchanged but for the paths:
// the key and mode detected from the pitch histogram, quavers merged into notes, bars of
// eight, accidentals as the key signature needs them. contour_to_abc here takes the
// contour string and returns None where FolkFriend panicked (an empty contour, a
// character outside the alphabet).

mod key_converter;
mod key_types;

pub type Pitch = u32;
pub type Contour = Vec<Pitch>;

/// ff_config.rs: the alphabet spans MIDI 48 (C2) to 95.
pub mod ff_config {
    pub const MIDI_LOW: u32 = 48;
    pub const MIDI_HIGH: u32 = 95;
}
use ff_config::MIDI_LOW;

pub fn contour_to_abc(contour: &str) -> Option<String> {
    let mut c: Contour = Vec::with_capacity(contour.len());
    for ch in contour.chars() {
        let i = if ch.is_ascii() { super::ALPHABET.iter().position(|&q| q == ch as u8)? } else { return None };
        c.push(MIDI_LOW + i as u32);
    }
    if c.is_empty() {
        return None;
    }
    Some(key_converter::contour_to_abc(&c))
}
