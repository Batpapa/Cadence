// abccontour — a port of parts of abcMIDI's abc2midi 4.84 (github.com/sshlien/abcmidi, tag 2023.01.21).
// abcMIDI: Copyright (C) 1999 James Allwright, Seymour Shlien and contributors; GPL-2.0-or-later.
// This file is a derivative work of abcMIDI (parseabc.c, store.c, genmidi.c, queues.c) and is distributed under the
// GNU General Public License, version 2 or (at your option) any later version.
//
// The whole state of one abc2midi run (its C globals), shared by parse.rs (parseabc.c), store.rs (store.c) and
// genmidi.rs (genmidi.c + queues.c). One `Abc` = one abc2midi process: every setting starts from `Abc::new()`.

pub const DECSIZE: usize = 15;
pub const FERMATA: usize = 4;
pub const TRILL: usize = 6;
pub const BREATH: usize = 9;
// The ornaments, played as abcjs plays them (Ornaments::Played): their places in the decorators (parse.rs
// DECORATIONS for the letters; TURN and TRILLH only come from !turn!, !trillh! and t, and are past its end).
pub const MORDENT: usize = 1;
pub const ROLL: usize = 3;
pub const PRALLTRILLER: usize = 11;
pub const TURN: usize = 13;
pub const TRILLH: usize = 14;
/// An ornament of a NOTE feature (forn): none, or abcjs's noteModification.
pub const ORN_NONE: i32 = 0;
pub const ORN_TRILL: i32 = 1;
pub const ORN_TRILLH: i32 = 2;
pub const ORN_ROLL: i32 = 3;
pub const ORN_MORDENT: i32 = 4;
pub const ORN_PRALLTRILLER: i32 = 5;
pub const ORN_TURN: i32 = 6;

/// How the ornaments (R, T, M, P, t and their !roll! !trill! !mordent! !lowermordent! !uppermordent!
/// !pralltriller! !turn! !trillh! forms) are read. Plain: the note as written, at its length — the recognition
/// index's reading. Played: as abcjs plays them (Cadence's abcjs patch, abc_midi_flattener.js doModifiedNotes),
/// notes of 1/32 — what the player plays. ~, grace notes and the other decorations are out either way.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Ornaments {
    #[default]
    Plain,
    Played,
}

// featuretype (abc.h), in its order: the numbers matter (stale array slots read as 0 = SINGLE_BAR).
pub const SINGLE_BAR: i32 = 0;
pub const DOUBLE_BAR: i32 = 1;
pub const DOTTED_BAR: i32 = 2;
pub const BAR_REP: i32 = 3;
pub const REP_BAR: i32 = 4;
pub const PLAY_ON_REP: i32 = 5;
pub const DOUBLE_REP: i32 = 10;
pub const THICK_THIN: i32 = 11;
pub const THIN_THICK: i32 = 12;
pub const PART: i32 = 13;
pub const TEMPO: i32 = 14;
pub const TIME: i32 = 15;
pub const KEY: i32 = 16;
pub const REST: i32 = 17;
pub const NOTE: i32 = 19;
pub const NONOTE: i32 = 20;
pub const OLDTIE: i32 = 21;
pub const TEXT: i32 = 22;
pub const SLUR_ON: i32 = 23;
pub const SLUR_OFF: i32 = 24;
pub const TIE: i32 = 25;
pub const TITLE: i32 = 27;
pub const CHANNEL: i32 = 28;
pub const TRANSPOSE: i32 = 29;
pub const RTRANSPOSE: i32 = 30;
pub const GTRANSPOSE: i32 = 31;
pub const GRACEON: i32 = 32;
pub const GRACEOFF: i32 = 33;
pub const SETGRACE: i32 = 34;
pub const SETTRIM: i32 = 36;
pub const EXPAND: i32 = 37;
pub const VOICE: i32 = 41;
pub const CHORDON: i32 = 42;
pub const CHORDOFF: i32 = 43;
pub const CHORDOFFEX: i32 = 44;
pub const DRUMON: i32 = 45;
pub const DRUMOFF: i32 = 46;
pub const SLUR_TIE: i32 = 49;
pub const TNOTE: i32 = 50;
pub const LT: i32 = 51;
pub const GT: i32 = 52;
pub const DYNAMIC: i32 = 53;
pub const LINENUM: i32 = 54;
pub const MUSICLINE: i32 = 55;
pub const MUSICSTOP: i32 = 56;
pub const WORDLINE: i32 = 57;
pub const WORDSTOP: i32 = 58;
pub const COMPOSER: i32 = 70;
pub const ARPEGGIO: i32 = 71;
pub const PEDAL_ON: i32 = 74;
pub const PEDAL_OFF: i32 = 75;
pub const EFFECT: i32 = 76;

pub const MAX_VOICES: usize = 30;
/// A P: order unfolded and a Z of many bars stop here: far past any tune's, where a slip of the keyboard (Z10000000)
/// took gigabytes, which a WebAssembly memory never gives back.
pub const MAX_PARTS: usize = 1000;
pub const MAX_REST_BARS: i32 = 1000;
pub const QSIZE: usize = 50;
pub const DIV: i32 = 480;

#[derive(Clone, Copy, Default)]
pub struct Frac {
    pub num: i32,
    pub denom: i32,
}

/// store.c `struct voicecontext`.
#[derive(Clone)]
pub struct VoiceCtx {
    pub basemap: [u8; 7],
    pub workmap: [[u8; 10]; 7],
    pub basemul: [u8; 7],
    pub workmul: [[u8; 10]; 7],
    pub basemic: [Frac; 7],
    pub workmic: [[Frac; 10]; 7],
    /// false only when every workmic entry is 0/0 (copymap then leaves them alone)
    pub mic_live: bool,
    pub keyset: i32,
    pub default_length: i32,
    pub active_meter_num: i32,
    pub active_meter_denom: i32,
    pub voiceno: i32,
    pub indexno: i32,
    pub topvoiceno: i32,
    pub topindexno: i32,
    pub haswords: i32,
    pub inslur: i32,
    pub ingrace: i32,
    pub octaveshift: i32,
    pub lastbarloc: i32,
    pub tosplitno: i32,
    pub fromsplitno: i32,
    pub last_resync_point: i32,
    pub inchord: i32,
    pub chordcount: i32,
    pub chord_num: i32,
    pub chord_denom: i32,
    pub laststart: i32,
    pub lastend: i32,
    pub thisstart: i32,
    pub thisend: i32,
    pub brokentype: i32,
    pub brokenmult: i32,
    pub brokenpending: i32,
    pub broken_stack: [i32; 7],
    pub midichannel: i32,
    pub next: Option<usize>,
    pub drumchannel: i32,
    pub nbars: i32,
}

impl VoiceCtx {
    pub fn blank() -> Self {
        VoiceCtx {
            basemap: [0; 7],
            workmap: [[0; 10]; 7],
            basemul: [0; 7],
            workmul: [[0; 10]; 7],
            basemic: [Frac::default(); 7],
            workmic: [[Frac::default(); 10]; 7],
            mic_live: false,
            keyset: 0,
            default_length: 0,
            active_meter_num: 0,
            active_meter_denom: 0,
            voiceno: 0,
            indexno: 0,
            topvoiceno: 0,
            topindexno: 0,
            haswords: 0,
            inslur: 0,
            ingrace: 0,
            octaveshift: 0,
            lastbarloc: 0,
            tosplitno: 0,
            fromsplitno: 0,
            last_resync_point: 0,
            inchord: 0,
            chordcount: 0,
            chord_num: 0,
            chord_denom: 0,
            laststart: 0,
            lastend: 0,
            thisstart: 0,
            thisend: 0,
            brokentype: 0,
            brokenmult: 0,
            brokenpending: 0,
            broken_stack: [0; 7],
            midichannel: 0,
            next: None,
            drumchannel: 0,
            nbars: 0,
        }
    }
}

/// parseabc.h `voice_context_t` (only what abc2midi's notes depend on).
#[derive(Clone)]
pub struct VoiceCode {
    pub label: Vec<u8>,
    pub clef_octave_offset: i32,
    pub unitlen: i32,
}

#[derive(Clone, Copy, Default)]
pub struct QItem {
    pub delay: i32,
    pub pitch: i32,
    pub chan: i32,
    pub effect: i32,
    pub next: i32,
}

#[derive(Clone, Copy, Default)]
pub struct TrackDesc {
    pub voicenum: i32,
    pub midichannel: i32,
}

/// A note event as the MIDI file holds it: on or off, the time read back from the file (sum of the deltas as written),
/// the note number byte.
#[derive(Clone, Copy, Debug)]
pub struct Ev {
    pub on: bool,
    pub time: u32,
    pub note: i32,
}

pub struct Abc {
    // ---- parseabc.c
    pub lineno: i32,
    pub parsing: i32,
    pub slur: i32,
    pub ignore_line: i32,
    pub inhead: i32,
    pub inbody: i32,
    pub parserinchord: i32,
    pub ingrace: i32,
    pub chorddecorators: [i32; DECSIZE],
    pub decorators_passback: [i32; DECSIZE],
    pub num_voices: i32,
    pub voicecode: Vec<VoiceCode>,
    pub master_clef_offset: i32,
    pub has_timesig: i32,
    pub master_unitlen: i32,
    pub voicenum: i32,
    pub has_voice_fields: i32,
    pub nokey: i32,
    pub chord_n: i32,
    pub chord_m: i32,
    pub inchordflag: i32,
    pub setmicrotone: Frac,
    pub microtone: i32,
    pub temperament: i32,
    pub abbreviation: Vec<Option<Vec<u8>>>,
    /// the parse line buffer (parsefile's vstring `line`): what lies after a line's NUL is what longer lines left.
    pub linebuf: Vec<u8>,

    // ---- store.c
    pub tuplecount: i32,
    pub tfact_num: i32,
    pub tfact_denom: i32,
    pub tnote_num: i32,
    pub tnote_denom: i32,
    pub specialtuple: i32,
    pub gracenotes: i32,
    pub headerpartlabel: i32,
    pub dotune: i32,
    pub pastheader: i32,
    pub timesigset: i32,
    pub ratio_a: i32,
    pub ratio_b: i32,
    pub chordstart: i32,
    pub propagate_accidentals: i32,
    pub active_pitchbend: i32,
    pub started_parsing: i32,
    pub v1index: i32,
    pub bodystarted: i32,
    pub harpmode: i32,
    pub voices: Vec<VoiceCtx>,
    pub global: VoiceCtx,
    pub v: Option<usize>,
    pub head: Option<usize>,
    pub voicecount: i32,
    pub numsplits: i32,
    pub splitdepth: i32,
    pub atext: Vec<Vec<u8>>,
    // the feature arrays, sized maxnotes like the C ones (slots past `notes` keep what was there)
    pub ft: Vec<i32>,
    pub fp: Vec<i32>,
    pub fnum: Vec<i32>,
    pub fden: Vec<i32>,
    pub fpl: Vec<i32>,
    /// the ornament of a NOTE feature (ORN_*), set only when the ornaments are played
    pub forn: Vec<i32>,
    pub notes: i32,
    pub maxnotes: i32,
    pub sf: i32,
    pub mi: i32,
    pub part: Vec<u8>,
    pub parts: i32,
    pub part_start: [i32; 26],
    pub voicesused: i32,
    pub time_num: i32,
    pub time_denom: i32,
    pub mtime_num: i32,
    pub mtime_denom: i32,
    pub tempo: i32,
    pub tempo_num: i32,
    pub tempo_denom: i32,
    pub relative_tempo: i32,
    pub qtempo: i32,
    pub ntracks: i32,
    pub trackdescriptor: [TrackDesc; 40],
    pub barchecking: i32,
    pub middle_c: i32,
    pub gfact_num: i32,
    pub gfact_denom: i32,
    pub gfact_method: i32,
    pub karaoke: i32,
    pub extended_overlay_running: i32,
    pub sync_to: i32,
    pub default_middle_c: i32,
    pub default_ratio_a: i32,
    pub default_ratio_b: i32,

    // ---- genmidi.c / queues.c
    pub bar_num: i32,
    pub bar_denom: i32,
    pub b_num: i32,
    pub b_denom: i32,
    pub barsize: i32,
    pub barno: i32,
    pub err_num: i32,
    pub err_denom: i32,
    pub div_factor: i32,
    pub channel: i32,
    pub transpose: i32,
    pub global_transpose: i32,
    pub delta_time: i32,
    pub notecount: i32,
    pub notedelay: i32,
    pub chordattack: i32,
    pub staticnotedelay: i32,
    pub staticchordattack: i32,
    pub totalnotedelay: i32,
    pub trim: i32,
    pub trim_num: i32,
    pub trim_denom: i32,
    pub expand: i32,
    pub expand_num: i32,
    pub expand_denom: i32,
    pub channel_in_use: [i32; 19],
    pub q: [QItem; QSIZE + 1],
    pub qhead: i32,
    pub freehead: i32,
    pub header_time_num: i32,
    pub header_time_denom: i32,
    pub no_more_free_channels: i32,

    // ---- output
    /// note events of the MIDI file, track after track
    pub tracks: Vec<Vec<Ev>>,
    /// running time of the track being written, as a reader of the file adds up the deltas
    pub file_time: u32,
    /// abc2midi called exit() while writing a track (the file then has the tracks before it)
    pub exited: bool,
    /// abc2midi would have trapped (integer division by zero): the caller's chain throws
    pub trapped: bool,
    /// a MIDI file was written
    pub wrote_midi: bool,
    /// abc2midi stopped before writing (event_fatal_error)
    pub fatal: bool,
    /// the -o run takes the first X: only
    pub xmatched: bool,
    pub drumvoice: i32,
    pub partno: i32,
    pub partlabel: i32,
    pub part_count: [i32; 26],
    /// writetrack()'s note_num / note_denom, kept from one track to the next
    pub wt_note_num: i32,
    pub wt_note_denom: i32,
    /// Ornaments::Played: read the ornaments as abcjs plays them
    pub ornaments_played: bool,
    /// the decorations read so far (Ornaments::Played: their order)
    pub decoration_count: i32,
    /// the ticks an ornament played already went through, taken off the note's (or its chord's) own delay
    pub orn_advanced: i32,
}

impl Abc {
    pub fn new() -> Self {
        let mut a = Abc {
            lineno: 0,
            parsing: 0,
            slur: 0,
            ignore_line: 0,
            inhead: 0,
            inbody: 0,
            parserinchord: 0,
            ingrace: 0,
            chorddecorators: [0; DECSIZE],
            decorators_passback: [0; DECSIZE],
            num_voices: 0,
            voicecode: vec![VoiceCode { label: Vec::new(), clef_octave_offset: 0, unitlen: 0 }; MAX_VOICES],
            master_clef_offset: 0,
            has_timesig: 0,
            master_unitlen: 0,
            voicenum: 0,
            has_voice_fields: 0,
            nokey: 0,
            chord_n: 0,
            chord_m: 0,
            inchordflag: 0,
            setmicrotone: Frac::default(),
            microtone: 0,
            temperament: 0,
            abbreviation: vec![None; 58],
            linebuf: vec![0u8; 41],

            tuplecount: 0,
            tfact_num: 0,
            tfact_denom: 0,
            tnote_num: 0,
            tnote_denom: 0,
            specialtuple: 0,
            gracenotes: 0,
            headerpartlabel: 0,
            dotune: 0,
            pastheader: 0,
            timesigset: 0,
            ratio_a: 0,
            ratio_b: 0,
            chordstart: 0,
            propagate_accidentals: 2,
            active_pitchbend: 0,
            started_parsing: 0,
            v1index: -1,
            bodystarted: 0,
            harpmode: 0,
            voices: Vec::new(),
            global: VoiceCtx::blank(),
            v: None,
            head: None,
            voicecount: 0,
            numsplits: 0,
            splitdepth: 0,
            atext: Vec::new(),
            ft: vec![0; 500],
            fp: vec![0; 500],
            fnum: vec![0; 500],
            fden: vec![0; 500],
            fpl: vec![0; 500],
            forn: vec![0; 500],
            notes: 0,
            maxnotes: 500,
            sf: 0,
            mi: 0,
            part: Vec::new(),
            parts: 0,
            part_start: [0; 26],
            voicesused: 0,
            time_num: 0,
            time_denom: 0,
            mtime_num: 0,
            mtime_denom: 0,
            tempo: 0,
            tempo_num: 0,
            tempo_denom: 0,
            relative_tempo: 0,
            qtempo: 0,
            ntracks: 0,
            trackdescriptor: [TrackDesc::default(); 40],
            barchecking: 0,
            middle_c: 60,
            gfact_num: 0,
            gfact_denom: 0,
            gfact_method: 0,
            karaoke: 0,
            extended_overlay_running: 0,
            sync_to: 0,
            default_middle_c: 60,
            default_ratio_a: 2,
            default_ratio_b: 6,

            bar_num: 0,
            bar_denom: 0,
            b_num: 0,
            b_denom: 0,
            barsize: 0,
            barno: 0,
            err_num: 0,
            err_denom: 0,
            div_factor: 0,
            channel: 0,
            transpose: 0,
            global_transpose: 0,
            delta_time: 0,
            notecount: 0,
            notedelay: 10,
            chordattack: 0,
            staticnotedelay: 10,
            staticchordattack: 0,
            totalnotedelay: 0,
            trim: 1,
            trim_num: 1,
            trim_denom: 5,
            expand: 0,
            expand_num: 0,
            expand_denom: 5,
            channel_in_use: [0; 19],
            q: [QItem::default(); QSIZE + 1],
            qhead: -1,
            freehead: 0,
            header_time_num: 0,
            header_time_denom: 0,
            no_more_free_channels: 0,

            tracks: Vec::new(),
            file_time: 0,
            exited: false,
            trapped: false,
            wrote_midi: false,
            fatal: false,
            xmatched: false,
            drumvoice: 0,
            partno: -1,
            partlabel: -1,
            part_count: [0; 26],
            wt_note_num: 0,
            wt_note_denom: 1,
            ornaments_played: false,
            decoration_count: 0,
            orn_advanced: 0,
        };
        a.linebuf[0] = 0;
        a
    }

    // ---- feature array access, C style (a slot past the arrays reads as 0)
    #[inline]
    pub fn f(&self, i: i32) -> i32 {
        if i < 0 || i as usize >= self.ft.len() { 0 } else { self.ft[i as usize] }
    }
    #[inline]
    pub fn fpit(&self, i: i32) -> i32 {
        if i < 0 || i as usize >= self.fp.len() { 0 } else { self.fp[i as usize] }
    }
    #[inline]
    pub fn fn_(&self, i: i32) -> i32 {
        if i < 0 || i as usize >= self.fnum.len() { 0 } else { self.fnum[i as usize] }
    }
    #[inline]
    pub fn fd(&self, i: i32) -> i32 {
        if i < 0 || i as usize >= self.fden.len() { 0 } else { self.fden[i as usize] }
    }

    /// The current voice (store.c `v`). abc2midi would crash on a NULL v; callers check first where it can be NULL.
    #[inline]
    pub fn vv(&mut self) -> &mut VoiceCtx {
        let i = self.v.expect("no voice");
        &mut self.voices[i]
    }
    #[inline]
    pub fn vr(&self) -> &VoiceCtx {
        &self.voices[self.v.expect("no voice")]
    }
}

/// genmidi.c reduce(): eliminate common factors in a/b. A zero/zero fraction divides by zero: abc2midi traps.
pub fn reduce(a: &mut i32, b: &mut i32, trapped: &mut bool) {
    // fast path, same result: a positive numerator over a power of two (gcd = the smaller power of two)
    if *a > 0 && *b > 0 && (*b & (*b - 1)) == 0 {
        let s = a.trailing_zeros().min(b.trailing_zeros());
        *a >>= s;
        *b >>= s;
        return;
    }
    let sign;
    if *a < 0 {
        sign = -1;
        *a = a.wrapping_neg();
    } else {
        sign = 1;
    }
    let (mut n, mut m) = if *a > *b { (*a, *b) } else { (*b, *a) };
    while m != 0 {
        let t = n.wrapping_rem(m);
        n = m;
        m = t;
    }
    if n == 0 {
        *trapped = true;
        *a = 0;
        *b = 0;
        return;
    }
    *a = a.wrapping_div(n).wrapping_mul(sign);
    *b = b.wrapping_div(n);
}

/// store.c addfract(): add a/b to xnum/xdenom.
pub fn addfract(xnum: &mut i32, xdenom: &mut i32, a: i32, b: i32, trapped: &mut bool) {
    *xnum = xnum.wrapping_mul(b).wrapping_add(a.wrapping_mul(*xdenom));
    *xdenom = xdenom.wrapping_mul(b);
    if *xnum < 0 && *xdenom < 0 {
        *xnum = xnum.wrapping_neg();
        *xdenom = xdenom.wrapping_neg();
    }
    reduce(xnum, xdenom, trapped);
}

/// C `/` on ints, with a division by zero recorded as a trap.
#[inline]
pub fn cdiv(a: i32, b: i32, trapped: &mut bool) -> i32 {
    if b == 0 {
        *trapped = true;
        0
    } else {
        a.wrapping_div(b)
    }
}

#[inline]
pub fn crem(a: i32, b: i32, trapped: &mut bool) -> i32 {
    if b == 0 {
        *trapped = true;
        0
    } else {
        a.wrapping_rem(b)
    }
}
