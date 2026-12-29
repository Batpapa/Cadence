// The reading, case by case, and real settings of TheSession against the contours this reader gives them
// (tests/thesession-settings.json, read by Cadence's abcContour.test.ts too, through the WebAssembly build).
// Contour symbols: one per quaver, MIDI 48 = 'a' (C4 'm', D4 'o', E4 'q', F4 'r', G4 't', A4 'v', B4 'x', C5 'y',
// D5 'A', E5 'C').

use abccontour::{contour, contour_of_abc, contour_of_abc_with, contour_with, notes_of_abc, without_ornaments, Ornaments};

/// A body in C major, 4/4, L:1/8.
fn c(body: &str) -> String {
    contour(body, "4/4", "Cmajor", None).expect("a contour")
}

#[test]
fn reads_the_settings_of_the_fixture() {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/thesession-settings.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    for (id, s) in v.as_object().unwrap() {
        let got = contour(s["abc"].as_str().unwrap(), s["meter"].as_str().unwrap(), s["mode"].as_str().unwrap(), None);
        assert_eq!(got.as_deref(), s["contour"].as_str(), "setting {}", id);
    }
}

#[test]
fn reads_a_whole_file_as_its_setting() {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/thesession-settings.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    let s = &v["1"];
    let body = s["abc"].as_str().unwrap();
    let file = format!("X: 1\nT: The Kesh\nR: reel\nM: {}\nL: 1/8\nK: {}\n{}", s["meter"].as_str().unwrap(), s["mode"].as_str().unwrap(), body.replace('\r', ""));
    assert_eq!(contour_of_abc(&file).as_deref(), s["contour"].as_str());
}

#[test]
fn reads_a_hornpipe_as_written() {
    // abc2midi swings the equal quavers of an R: hornpipe: the quantiser then lost every other note
    let tune = |r: &str, body: &str| contour_of_abc(&format!("X:1\nT:x\nR:{}\nM:4/4\nL:1/8\nK:C\n{}", r, body));
    assert_eq!(tune("hornpipe", "CDEF GABc|").as_deref(), Some("moqrtvxy"));
    for body in ["CDEF GABc|cBAG FEDC|", "C>DE>F G>AB>c|", "(3CDE FG A2 Bc|"] {
        assert_eq!(tune("hornpipe", body), tune("reel", body), "{}", body);
        assert_eq!(tune(" Hornpipe", body), tune("reel", body), "{}", body);
    }
}

#[test]
fn reads_a_dotted_pair_as_two_quavers() {
    // the quantiser gave the long note two quavers and lost the short one: C>D E>F was C C E E
    for body in ["C>D E>F G>AB>c|", "C3/2D/ E3/2F/ G3/2A/ B3/2c/|", "CDEFGABc|"] {
        assert_eq!(c(body), "moqrtvxy", "{}", body);
    }
    assert_eq!(c("[EC]>D F>E|"), "qorq"); // (the highest note of a chord)
    assert_eq!(c("C>>D E|"), "moq");
    // the short note before the long one, longer notes, and the notes before they are quantised: untouched
    assert_eq!(c("C<D E2|"), "mooqq");
    assert_eq!(c("C2>D2 E2|"), "mmmoqq");
    let notes = notes_of_abc("X:1\nT:x\nM:4/4\nL:1/8\nK:C\nC>D|", Ornaments::Plain).unwrap();
    assert_eq!(notes, vec![(60, 359), (62, 119)]);
}

#[test]
fn stops_at_the_end_of_a_line_that_ends_on_a_decoration() {
    // abc2midi read on, into what a longer line before had left, or into the comment
    assert_eq!(c("GABc GABc|\nCDEF T\n"), c("GABc GABc|\nCDEF \n"));
    assert_eq!(c("CDEF|u% dance bee\n"), "moqr");
    assert_eq!(c("CDEF|.\nGA|"), "moqrtv");
}

#[test]
fn bounds_the_bars_of_rest_and_the_parts() {
    assert_eq!(c("CD|Z100000000|EF|"), "moqr");
    // (the order P: gives is not followed, the tune is read once as written: only its memory was at stake)
    assert_eq!(contour_of_abc("X:1\nT:x\nP:(A9999)9999\nM:4/4\nL:1/8\nK:C\nP:A\nCD|").as_deref(), Some("mo"));
}

#[test]
fn unfolds_repeats_and_endings() {
    assert_eq!(c("|:CD:|E|"), "momoq");
    assert_eq!(c("|:CD|1E:|2F|"), "moqmor");
    // ||1: a double bar and a first ending (abc2midi dropped the number)
    assert_eq!(c("|:CD||1E:|2F|"), "moqmor");
    // a :| with no |: before it repeats from the start
    assert_eq!(c("CD:|EF|"), "momoqr");
}

#[test]
fn repeats_an_unclosed_start_repeat_where_its_end_is_certain() {
    // to the next |:
    assert_eq!(c("|:CD|EF|:GA:|"), "moqrmoqrtvtv");
    // to the end of the tune
    assert_eq!(c("|:CD|EF|"), "moqrmoqr");
    // a || with notes after it: two possible ends, played once as written
    assert_eq!(c("|:CD|EF||GA|"), "moqrtv");
}

#[test]
fn ties_a_note_into_a_repeat_the_first_time_only() {
    // A2- into the repeat: held into the first C, the C played again on the repeat
    assert_eq!(contour("A2-|:AB:|", "4/4", "Amajor", None).as_deref(), Some("vvvxvx"));
}

#[test]
fn plays_the_first_voice_only() {
    assert_eq!(c("V:1\nCD|EF|\nV:2\nGA|Bc|\n"), "moqr");
}

#[test]
fn plays_the_highest_note_of_a_chord() {
    assert_eq!(c("[CE]2 [EC]2|[G,C]D|"), "qqqqmo");
}

#[test]
fn reads_any_note_length_denominator() {
    // A/3: abc2midi gave up on the whole tune (an empty contour). Three thirds of a quaver make one.
    assert_eq!(c("A/3A/3A/3 B|"), "vx");
}

#[test]
fn skips_the_blank_lines_before_the_body() {
    assert_eq!(c("\r\n\r\nCD|EF|"), "moqr");
    // a blank line further down ends the tune, as in abc2midi
    assert_eq!(c("CD|\n\nEF|"), "mo");
}

#[test]
fn carries_an_accidental_in_its_own_octave_only() {
    // ^C sharpens the C after it in the bar, not the c an octave up (abc2midi: both); the next bar is natural again
    assert_eq!(c("^Cc C|C|"), "nynm");
}

#[test]
fn leaves_ornaments_and_decorations_out() {
    assert_eq!(c("~A3 {g}B !trill!c2 d|"), c("A3 B c2 d|"));
    // staccato, fermata, roll, trill: the note as written
    assert_eq!(c(".C2 HD2 RE2 TF2|"), "mmooqqrr");
    assert_eq!(without_ornaments("|:dBAF ~A3 f|{g}A2 !roll!c2|"), "|:dBAF A3 f|A2 c2|");
}

#[test]
fn takes_the_unit_note_length_given() {
    assert_eq!(contour("C2D2|", "4/4", "Cmajor", Some("1/16")).as_deref(), Some("mo"));
    assert_eq!(contour("CD|", "4/4", "Cmajor", Some(" ")).as_deref(), Some("mo"));
}

#[test]
fn gives_nothing_for_text_that_is_not_music() {
    assert_eq!(contour_of_abc("hello"), None);
    assert_eq!(c("z4|z4|"), "");
}

/// The notes of a body in C major, 4/4, L:1/8 (pitch, ticks: 480 a crotchet, each note 1 tick short).
fn notes(body: &str, ornaments: Ornaments) -> Vec<(i32, i64)> {
    notes_of_abc(&format!("X:1\nT:\nM:4/4\nL:1/8\nK:C\n{}", body), ornaments).expect("notes")
}

#[test]
fn reads_the_ornaments_plain_by_default() {
    for body in ["RC2 TD2 ME2 PF2|", "!roll!C2 !trill!D2 !mordent!E2 !uppermordent!F2 !turn!G2|"] {
        let abc = format!("X:1\nT:\nM:4/4\nL:1/8\nK:C\n{}", body);
        assert_eq!(contour_of_abc(&abc), contour_of_abc_with(&abc, Ornaments::Plain));
        assert_eq!(contour_with(body, "4/4", "Cmajor", None, Ornaments::Plain), contour(body, "4/4", "Cmajor", None));
    }
    assert_eq!(notes("TD2 E2|", Ornaments::Plain), vec![(62, 479), (64, 479)]);
}

#[test]
fn plays_the_ornaments_as_abcjs_when_asked() {
    // abc_midi_flattener.js doModifiedNotes: notes of 1/32 (60 ticks)
    let p = Ornaments::Played;
    // trill: the tone above and the note in turn, from above, for the whole length
    assert_eq!(notes("TD2 E2|", p), vec![(64, 59), (62, 59), (64, 59), (62, 59), (64, 59), (62, 59), (64, 59), (62, 59), (64, 479)]);
    // roll: the note again, a 1/32 every 1/16
    assert_eq!(notes("RC2 D2|", p), vec![(60, 59), (60, 59), (60, 59), (60, 59), (62, 479)]);
    // mordent (M), pralltriller (P): the note, a tone below / above, the note
    assert_eq!(notes("ME2 PF2|", p), vec![(64, 59), (62, 59), (64, 359), (65, 59), (67, 59), (65, 359)]);
    // turn: a tone above, the note, a semitone below, the note
    assert_eq!(notes("!turn!G2|", p), vec![(69, 119), (67, 119), (66, 119), (67, 119)]);
    // t (trillh): a semitone
    assert_eq!(notes("tA|", p), vec![(70, 59), (69, 59), (70, 59), (69, 59)]);
    // the !...! names, and an ornament the note does not follow at once, as abcjs reads them
    assert_eq!(notes("!roll!C2 D2|", p), notes("RC2 D2|", p));
    assert_eq!(notes("T (DE) F|", p)[..2], [(64, 59), (62, 59)]);
    // of two, the last written
    assert_eq!(notes("TRC2|", p), notes("RC2|", p));
    // the time is the note's: what follows starts where it did
    assert_eq!(contour_with("TD2 E2|", "4/4", "Cmajor", None, p).map(|c| c.len()), Some(4));
}
