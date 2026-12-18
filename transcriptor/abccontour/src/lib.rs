//! abccontour — the recognition contour of an ABC tune: one symbol per quaver, the melody as it is played (repeats
//! unfolded, ornaments out), the kind of contour FolkFriend's index holds. Cadence's reader of ABC for the tune
//! index: the contours of the user's cards and of a downloaded index's settings its file gives none for
//! (src/session/recognition/abcContour.ts). How it reads, and where it departs from abc2midi and abcjs:
//! docs/abc-reading.md.
//!
//! This crate is a port/derivative of abcMIDI (abc2midi 4.84, github.com/sshlien/abcmidi, tag 2023.01.21),
//! Copyright (C) 1999 James Allwright, Seymour Shlien and contributors, distributed under the GNU General Public
//! License version 2 or (at your option) any later version; so is this crate (GPL-2.0-or-later, which Cadence's
//! AGPL-3.0 can include). Its reading of repeats is ported from abcjs (repeats.rs, MIT); its quantiser from
//! FolkFriend's midi.py (Tom Wyllie, MIT).

mod abc;
mod genmidi;
mod midipy;
mod parse;
mod repeats;
mod store;
mod text;

use abc::{Abc, Ev};
pub use abc::Ornaments;

/// The note events of an ABC text (its first tune), the first voice's; None when nothing can be played of it.
fn events(abc: &[u8], ornaments: Ornaments) -> Option<Vec<Vec<Ev>>> {
    let mut a = Abc::new();
    a.ornaments_played = ornaments == Ornaments::Played;
    a.parsefile(abc);
    if a.trapped || !a.wrote_midi {
        return None;
    }
    if a.exited {
        // abc2midi's exit() in the middle of a track: the tracks before it hold the notes
        a.tracks.pop();
    }
    Some(a.tracks)
}

fn contour_of_bytes(abc: &[u8], ornaments: Ornaments) -> Option<String> {
    let tracks = events(abc, ornaments)?;
    let mut out = String::with_capacity(256);
    midipy::contour(&tracks, &mut out);
    Some(out)
}

/// An ABC text without its ornaments: rolls (~), grace notes ({...}) and decorations (!...!) out of the music lines;
/// header and lyric lines, comments, quoted text and inline fields left as written.
pub fn without_ornaments(abc: &str) -> String {
    without_ornaments_for(abc, Ornaments::Plain)
}

/// without_ornaments; when the ornaments are played, the decorations abcjs plays as notes (!roll!, !trill!,
/// !mordent!...) stay.
fn without_ornaments_for(abc: &str, ornaments: Ornaments) -> String {
    let mut out = String::with_capacity(abc.len());
    text::without_ornaments(abc, ornaments == Ornaments::Played, &mut out);
    out
}

/// The contour of an index's setting: its ABC body (no header), meter and mode as FolkFriend's index gives them,
/// `unit` the L: (1/8 when None or blank), ornaments out. None when nothing can be played of it.
pub fn contour(body: &str, meter: &str, mode: &str, unit: Option<&str>) -> Option<String> {
    contour_with(body, meter, mode, unit, Ornaments::Plain)
}

/// contour, the ornaments read as asked (Ornaments: plain for the index, as `contour`; played as abcjs plays them).
pub fn contour_with(body: &str, meter: &str, mode: &str, unit: Option<&str>, ornaments: Ornaments) -> Option<String> {
    let mut abc = Vec::with_capacity(body.len() + 40);
    text::builder_abc(&without_ornaments_for(body, ornaments), meter, mode, unit, &mut abc);
    contour_of_bytes(&abc, ornaments)
}

/// The contour of a whole ABC text (a card's version, its header included), its first tune, ornaments out. None
/// when nothing can be played of it.
pub fn contour_of_abc(abc: &str) -> Option<String> {
    contour_of_abc_with(abc, Ornaments::Plain)
}

/// contour_of_abc, the ornaments read as asked (see contour_with).
pub fn contour_of_abc_with(abc: &str, ornaments: Ornaments) -> Option<String> {
    contour_of_bytes(without_ornaments_for(abc, ornaments).as_bytes(), ornaments)
}

/// The notes a whole ABC text is read as (its first tune), before the quantiser: pitch and length in ticks (480 a
/// crotchet; each note ends 1 tick early, as abc2midi ends them), in the order midi.py reads them. For measuring
/// this reader against abcjs (recognition-research/abcrust compare.mjs).
pub fn notes_of_abc(abc: &str, ornaments: Ornaments) -> Option<Vec<(i32, i64)>> {
    let tracks = events(without_ornaments_for(abc, ornaments).as_bytes(), ornaments)?;
    Some(midipy::notes(&tracks))
}

/// "played" for Ornaments::Played; anything else (none given included) for the plain notes.
pub fn ornaments_named(name: Option<&str>) -> Ornaments {
    if name == Some("played") { Ornaments::Played } else { Ornaments::Plain }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use wasm_bindgen::prelude::*;

    /// contour(body, meter, mode, unit?, ornaments?): an index's setting (see `contour`); undefined when nothing can
    /// be played. ornaments: "played" to read them as abcjs plays them, else (and by default) plain.
    #[wasm_bindgen(js_name = contour)]
    pub fn contour_js(body: &str, meter: &str, mode: &str, unit: Option<String>, ornaments: Option<String>) -> Option<String> {
        crate::contour_with(body, meter, mode, unit.as_deref(), crate::ornaments_named(ornaments.as_deref()))
    }

    /// contourOfAbc(abc, ornaments?): a whole ABC text, its first tune (see `contour_of_abc`); undefined when nothing
    /// can be played. ornaments as for contour.
    #[wasm_bindgen(js_name = contourOfAbc)]
    pub fn contour_of_abc_js(abc: &str, ornaments: Option<String>) -> Option<String> {
        crate::contour_of_abc_with(abc, crate::ornaments_named(ornaments.as_deref()))
    }

    /// notesOfAbc(abc, ornaments?): the notes read (notes_of_abc), "pitch:ticks" by spaces; undefined when nothing
    /// can be played. Only in a build with the "notes" feature, for measuring (not in Cadence's vendor/ build).
    #[cfg(feature = "notes")]
    #[wasm_bindgen(js_name = notesOfAbc)]
    pub fn notes_of_abc_js(abc: &str, ornaments: Option<String>) -> Option<String> {
        let n = crate::notes_of_abc(abc, crate::ornaments_named(ornaments.as_deref()))?;
        Some(n.iter().map(|(p, d)| format!("{}:{}", p, d)).collect::<Vec<_>>().join(" "))
    }
}
