// abccontour — port of abcMIDI's parseabc.c and parser2.c (abc2midi 4.84, github.com/sshlien/abcmidi), the parts
// abc2midi uses. abcMIDI: Copyright (C) 1999 James Allwright and contributors; GPL-2.0-or-later. This file is a
// derivative work distributed under the GNU General Public License, version 2 or (at your option) any later version.
//
// Strings are bytes; a C string ends at its first NUL or at the end of the slice (`at` reads 0 past the end).
// C `char` is signed in the WebAssembly build the reference ran, so bytes >= 0x80 are never letters or digits.

use crate::abc::*;

const TAB: u8 = 9;
pub const DECORATIONS: &[u8] = b".MLRH~Tuv'OPS";

#[inline]
pub fn at(s: &[u8], i: usize) -> u8 {
    if i < s.len() { s[i] } else { 0 }
}
#[inline]
fn isdigit(c: u8) -> bool {
    c.is_ascii_digit()
}
#[inline]
fn isalpha(c: u8) -> bool {
    c.is_ascii_alphabetic()
}
/// strchr(set, c) != NULL: true for c == 0 too (the terminator is found).
#[inline]
fn in_set(set: &[u8], c: u8) -> bool {
    c == 0 || set.contains(&c)
}

pub fn cstr(s: &[u8], p: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = p;
    while at(s, i) != 0 {
        out.push(s[i]);
        i += 1;
    }
    out
}

pub fn skipspace(s: &[u8], p: &mut usize) {
    while at(s, *p) == b' ' || at(s, *p) == TAB {
        *p += 1;
    }
}
fn skiptospace(s: &[u8], p: &mut usize) {
    while at(s, *p) != b' ' && at(s, *p) != TAB && at(s, *p) != 0 {
        *p += 1;
    }
}
/// readnumf: read an integer without advancing.
pub fn readnumf(s: &[u8], p: usize) -> i32 {
    let mut t: i32 = 0;
    let mut i = p;
    while isdigit(at(s, i)) && t < (i32::MAX - 9) / 10 {
        t = t * 10 + (at(s, i) - b'0') as i32;
        i += 1;
    }
    t
}
pub fn readsnumf(s: &[u8], p: usize) -> i32 {
    let mut i = p;
    if at(s, i) == b'-' {
        i += 1;
        skipspace(s, &mut i);
        -readnumf(s, i)
    } else {
        readnumf(s, i)
    }
}
pub fn readnump(s: &[u8], p: &mut usize) -> i32 {
    let mut t: i32 = 0;
    while isdigit(at(s, *p)) && t < (i32::MAX - 9) / 10 {
        t = t * 10 + (at(s, *p) - b'0') as i32;
        *p += 1;
    }
    while isdigit(at(s, *p)) {
        *p += 1;
    }
    t
}
pub fn readsnump(s: &[u8], p: &mut usize) -> i32 {
    if at(s, *p) == b'-' {
        *p += 1;
        skipspace(s, p);
        -readnump(s, p)
    } else {
        readnump(s, p)
    }
}
pub fn check_power_of_two(denom: i32) -> i32 {
    let mut t = denom;
    while t > 1 {
        if t % 2 != 0 {
            return -1;
        }
        t /= 2;
    }
    denom
}
pub fn readlen(s: &[u8], p: &mut usize) -> (i32, i32) {
    let mut a = readnump(s, p);
    if a == 0 {
        a = 1;
    }
    let mut b = 1;
    if at(s, *p) == b'/' {
        *p += 1;
        b = readnump(s, p);
        if b == 0 {
            b = 2;
            while at(s, *p) == b'/' && b < 1024 {
                b *= 2;
                *p += 1;
            }
        }
    }
    // A note's length keeps its fraction as written, any denominator (A/3, c4/3, A7/9): valid ABC, one meaning.
    // abc2midi takes a denominator that is not a power of two as an error (-1), its durations turn negative and it
    // quits at the first note-off (an empty or cut contour: 10 settings of TheSession on 13-12, 3 of them empty). Not
    // reproduced (the user, 17-12: the reader mends nothing, but plays what is valid). The L: and M: fields keep
    // abc2midi's check (a header written so is not valid).
    (a, b)
}
/// readstr: copy an alphabetic word (limit-1 chars at most).
pub fn readstr(s: &[u8], p: &mut usize, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while isalpha(at(s, *p)) && out.len() < limit - 1 {
        out.push(at(s, *p));
        *p += 1;
    }
    out
}
/// readword: a word of a K:/V: field; ' ', TAB end it, '=' after its first character, '^'/'_' after its second.
fn readword(s: &[u8], p: usize) -> (Vec<u8>, usize) {
    let mut i = 0;
    let mut q = p;
    let mut w = Vec::new();
    while at(s, q) != 0 && at(s, q) != b' ' && at(s, q) != TAB && (i == 0 || at(s, q) != b'=') {
        if i > 1 && at(s, q) == b'^' {
            break;
        }
        if i > 1 && at(s, q) == b'_' {
            break;
        }
        if i < 29 {
            w.push(at(s, q));
            i += 1;
        }
        q += 1;
    }
    (w, q)
}
fn lcase(w: &mut [u8]) {
    for c in w.iter_mut() {
        if c.is_ascii_uppercase() {
            *c += b'a' - b'A';
        }
    }
}
fn casecmp(a: &[u8], b: &[u8]) -> bool {
    a.eq_ignore_ascii_case(b)
}
fn starts(a: &[u8], b: &[u8]) -> bool {
    a.len() >= b.len() && &a[..b.len()] == b
}
fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// sscanf "%d" at s[p..]: skips white space; None on a matching failure, Some(None) at the end of the input.
fn scan_int(s: &[u8], p: &mut usize) -> Result<i32, bool> {
    // Err(true): input exhausted before a number (EOF), Err(false): matching failure
    while matches!(at(s, *p), b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r') {
        *p += 1;
    }
    if at(s, *p) == 0 {
        return Err(true);
    }
    let mut q = *p;
    let mut neg = false;
    if at(s, q) == b'-' || at(s, q) == b'+' {
        neg = at(s, q) == b'-';
        q += 1;
    }
    if !isdigit(at(s, q)) {
        return Err(false);
    }
    let mut v: i64 = 0;
    while isdigit(at(s, q)) {
        v = (v * 10 + (at(s, q) - b'0') as i64).min(1 << 40);
        q += 1;
    }
    *p = q;
    let v = if neg { -v } else { v };
    Ok(v.clamp(i32::MIN as i64, i32::MAX as i64) as i32)
}

// ---- clefs (music_utils.c): only the octave offset matters to abc2midi's notes
const CLEFS: [&[u8]; 8] = [b"treble", b"alto", b"bass", b"soprano", b"mezzosoprano", b"tenor", b"baritone", b"tab"];
fn clef_octave_offset(e: &[u8]) -> i32 {
    if starts(e, b"+8") {
        1
    } else if starts(e, b"+1") {
        2
    } else if starts(e, b"-8") {
        -1
    } else if starts(e, b"-1") {
        -2
    } else {
        0
    }
}
/// isclef(): Some(octave offset) when the word is a clef. Always resets the clef's offset to 0 first.
fn isclef(s: &[u8], offset: &mut i32, expect_clef: bool) -> bool {
    *offset = 0;
    for name in CLEFS.iter() {
        if starts(s, name) {
            *offset = clef_octave_offset(&s[name.len()..]);
            return true;
        }
    }
    if expect_clef {
        for name in [&b"auto"[..], b"perc", b"none"] {
            if starts(s, name) {
                *offset = clef_octave_offset(&s[name.len()..]);
                return true;
            }
        }
        *offset = 0;
        match at(s, 0) {
            b'C' | b'F' | b'G' => {}
            _ => return false,
        }
        let mut p = 1;
        if let Ok(num) = scan_int(s, &mut p) {
            if (1..=5).contains(&num) {
                *offset = clef_octave_offset(if s.len() > 2 { &s[2..] } else { &[] });
                return true;
            }
        }
        return false;
    }
    false
}

const MODES: [&[u8]; 10] = [b"maj", b"min", b"m", b"aeo", b"loc", b"ion", b"dor", b"phr", b"lyd", b"mix"];
const MODESHIFT: [i32; 10] = [0, -3, -3, -3, -5, 0, -2, -4, 1, -1];
/// strncmp(a, b, 3) == 0 on C strings
fn strncmp3(a: &[u8], b: &[u8]) -> bool {
    for i in 0..3 {
        let x = at(a, i);
        let y = at(b, i);
        if x != y {
            return false;
        }
        if x == 0 {
            return true;
        }
    }
    true
}

pub struct KeyInfo {
    pub sf: i32,
    pub modeindex: i32,
    pub modmap: [u8; 7],
    pub modmul: [i32; 7],
    pub modmic: [Frac; 7],
    pub gotkey: bool,
    pub gotclef: bool,
    pub clef_offset: i32,
    pub octave: i32,
    pub transpose: i32,
    pub gotoctave: bool,
    pub gottranspose: bool,
    pub explict: bool,
}

pub struct VoiceParams {
    pub gotclef: bool,
    pub clef_offset: i32,
    pub gotoctave: bool,
    pub octave: i32,
    pub gottranspose: bool,
    pub transpose: i32,
}

/// pitch2midi / note2midi (parseabc.c), for sound=, shift=, instrument=.
fn pitch2midi(note: u8, acc: u8, mult: i32, octave: i32) -> i32 {
    let scale = [0, 2, 4, 5, 7, 9, 11];
    let p = match b"cdefgab".iter().position(|&c| c == note) {
        Some(p) => p,
        None => return 72,
    };
    let mut p = scale[p];
    if acc == b'^' {
        p += mult;
    }
    if acc == b'_' {
        p -= mult;
    }
    p + 12 * octave + 60
}
fn note2midi(s: &[u8], p: &mut usize) -> i32 {
    if at(s, *p) == 0 {
        return 72;
    }
    let mut note = at(s, *p);
    let mut mult = 1;
    let mut acc = b' ';
    match at(s, *p) {
        b'_' | b'^' => {
            acc = at(s, *p);
            *p += 1;
            if at(s, *p) == acc {
                *p += 1;
                mult = 2;
            }
        }
        b'=' => {
            acc = b'=';
            *p += 1;
        }
        _ => {}
    }
    let octave;
    let c = at(s, *p);
    if (b'a'..=b'g').contains(&c) {
        note = c;
        let mut oct = 1;
        *p += 1;
        while matches!(at(s, *p), b'\'' | b',' | b'/') {
            if at(s, *p) == b'\'' {
                oct += 1;
                *p += 1;
            }
            if at(s, *p) == b',' {
                oct -= 1;
                *p += 1;
            }
            if at(s, *p) == b'/' {
                *p += 1;
                return pitch2midi(note, acc, mult, oct);
            }
        }
        octave = oct;
    } else {
        let mut oct = 0;
        if (b'A'..=b'G').contains(&c) {
            note = c + b'a' - b'A';
            *p += 1;
            while matches!(at(s, *p), b'\'' | b',' | b'/') {
                if at(s, *p) == b',' {
                    oct -= 1;
                    *p += 1;
                }
                if at(s, *p) == b'\'' {
                    oct += 1;
                    *p += 1;
                }
                if at(s, *p) == b'/' {
                    *p += 1;
                    return pitch2midi(note, acc, mult, oct);
                }
            }
        }
        octave = oct;
    }
    if note == b' ' {
        return 0;
    }
    pitch2midi(note, acc, mult, octave)
}

impl Abc {
    // ------------------------------------------------------------------ file and lines
    /// parsefile(): the whole ABC text, as abc2midi reads it from its file.
    pub fn parsefile(&mut self, text: &[u8]) {
        self.inhead = 0;
        self.inbody = 0;
        self.parseroff();
        let mut len: usize = 0;
        let mut limit: usize = 40;
        let mut buf = std::mem::take(&mut self.linebuf);
        buf.clear();
        buf.resize(limit + 1, 0);
        let mut done_eol = false;
        let mut lastch: u8 = 0;
        for &t in text {
            if self.trapped {
                break;
            }
            if t != b'\n' && t != b'\r' {
                // addch
                if len >= limit {
                    limit *= 2;
                    let mut nb = vec![0u8; limit + 1];
                    let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                    nb[..=n.min(limit)].copy_from_slice(&buf[..=n.min(limit)]);
                    buf = nb;
                }
                buf[len] = t;
                buf[len + 1] = 0;
                len += 1;
                done_eol = false;
            } else if done_eol && ((t == b'\n' && lastch == b'\r') || (t == b'\r' && lastch == b'\n')) {
                done_eol = false;
            } else {
                self.parseline(&mut buf);
                buf[0] = 0;
                len = 0;
                self.lineno += 1;
                if self.parsing != 0 {
                    self.event_linebreak();
                }
                done_eol = true;
            }
            lastch = t;
        }
        if len > 0 && !self.trapped {
            self.parseline(&mut buf);
            self.lineno += 1;
            if self.parsing != 0 {
                self.event_linebreak();
            }
        }
        self.linebuf = buf;
        if !self.trapped {
            self.event_eof();
        }
    }

    pub fn parseron(&mut self) {
        self.parsing = 1;
        self.slur = 0;
    }
    pub fn parseroff(&mut self) {
        self.parsing = 0;
        self.slur = 0;
    }

    fn reset_parser_status(&mut self) {
        self.master_clef_offset = 0;
        self.has_timesig = 0;
        self.master_unitlen = -1;
        self.voicenum = 1;
        self.has_voice_fields = 0;
        self.num_voices = 1;
        self.parserinchord = 0;
        self.ingrace = 0;
        self.slur = 0;
        for vc in self.voicecode.iter_mut() {
            vc.label.clear();
            vc.clef_octave_offset = 0;
        }
    }

    fn parseline(&mut self, ln: &mut Vec<u8>) {
        let n = ln.iter().position(|&c| c == 0).unwrap_or(ln.len());
        let line = &ln[..n];
        let has_pct = line.contains(&b'%');
        if has_pct && contains(line, b"%%begintext") {
            self.ignore_line = 1;
        }
        if has_pct && contains(line, b"%%endtext") {
            self.ignore_line = 0;
        }
        if line == b"%%beginps" {
            self.ignore_line = 1;
        }
        if line == b"%%endps" {
            self.ignore_line = 0;
        }
        if line.len() >= 9 && line[..9].eq_ignore_ascii_case(b"%%MidiOff") {
            self.ignore_line = 1;
        }
        if line.len() >= 8 && line[..8].eq_ignore_ascii_case(b"%%MidiOn") {
            self.ignore_line = 0;
        }
        if self.ignore_line == 1 {
            return;
        }
        let mut p = 0usize;
        self.ingrace = 0;
        skipspace(ln, &mut p);
        if at(ln, p) == 0 {
            self.event_blankline();
            self.inhead = 0;
            self.inbody = 0;
            return;
        }
        let c = at(ln, p);
        if c == b'\\' {
            return;
        }
        if c == b'%' {
            self.parse_precomment(ln, p + 1);
            if self.parsing == 0 {
                self.event_linebreak();
            }
            return;
        }
        if b"ABCDEFGHIKLMNOPQRSTUVdwsWXZ+".contains(&c) {
            let mut q = p + 1;
            skipspace(ln, &mut q);
            if at(ln, q) == b':' {
                if at(ln, q + 1) == b':' || at(ln, q + 1) == b'|' {
                    if self.inbody != 0 && c != b'w' {
                        if self.parsing != 0 {
                            self.parsemusic(ln, p);
                        }
                    } else if self.inbody != 0 {
                        self.preparse1_words(ln, p);
                    }
                } else {
                    self.parsefield(c, ln, q + 1);
                }
            } else if self.inbody != 0 && self.parsing != 0 {
                self.parsemusic(ln, p);
            }
        } else if self.inbody != 0 && self.parsing != 0 {
            self.parsemusic(ln, p);
        }
    }

    fn parse_precomment(&mut self, ln: &[u8], s: usize) {
        if at(ln, s) == b'%' {
            let mut p = s + 1;
            let package = readstr(ln, &mut p, 40);
            let rest = cstr(ln, p);
            self.event_specific(&package, &rest);
        } else {
            let c = cstr(ln, s);
            self.event_comment(&c);
        }
    }

    // ------------------------------------------------------------------ fields
    fn resolve_unitlen(&mut self) {
        if self.master_unitlen == -1 {
            self.master_unitlen = 8; // M: comes first in the builder's header; see parseabc.c for the rule
            if self.has_timesig != 0 {
                // (4*num)/denom >= 3 → 8 else 16; the header's own M: gave master values to event_timesig already
                let (n, d) = (self.time_num, self.time_denom);
                if d != 0 && (4 * n) / d < 3 {
                    self.master_unitlen = 16;
                }
            }
        }
    }

    fn set_voice_from_master(&mut self, voice_num: i32) {
        if voice_num >= 1 && (voice_num as usize) <= MAX_VOICES {
            self.voicecode[voice_num as usize - 1].clef_octave_offset = self.master_clef_offset;
            self.voicecode[voice_num as usize - 1].unitlen = self.master_unitlen;
        }
    }

    pub fn parsefield(&mut self, key: u8, ln: &mut Vec<u8>, field: usize) {
        if key == b'X' {
            let mut xp = field;
            skipspace(ln, &mut xp);
            let x = readnumf(ln, xp);
            self.event_refno(x);
            self.ignore_line = 0;
            self.reset_parser_status();
            self.inhead = 1;
            self.inbody = 0;
            self.parserinchord = 0;
            return;
        }
        if self.parsing == 0 {
            return;
        }
        let mut comment = field;
        while at(ln, comment) != 0 && at(ln, comment) != b'%' {
            comment += 1;
        }
        let mut iscomment = false;
        if at(ln, comment) == b'%' {
            iscomment = true;
            ln[comment] = 0;
            comment += 1;
        }
        let mut place = field;
        skipspace(ln, &mut place);
        match key {
            b'K' => {
                if self.inhead != 0 {
                    self.resolve_unitlen();
                }
                let foundkey = self.parsekey(ln, place);
                if self.inhead != 0 {
                    self.set_voice_from_master(1);
                }
                if (self.inhead != 0 || self.inbody != 0) && foundkey {
                    self.inbody = 1;
                    self.inhead = 0;
                }
            }
            b'M' => {
                let mut pl = place;
                let (num, denom, free) = readsig(ln, &mut pl);
                if num == 0 || denom == 0 {
                    // invalid time signature ignored
                } else {
                    self.event_timesig(num, denom, free);
                    self.has_timesig = 1;
                }
            }
            b'L' => {
                let mut pl = place;
                let mut num = readnump(ln, &mut pl);
                if num == 0 {
                    num = 1;
                }
                let mut denom;
                if at(ln, pl) != b'/' {
                    denom = 1;
                } else {
                    pl += 1;
                    skipspace(ln, &mut pl);
                    denom = readnump(ln, &mut pl);
                }
                if denom != 0 {
                    denom = check_power_of_two(denom);
                }
                if num == 1 && denom > 0 {
                    self.event_length(denom);
                    if self.inhead != 0 {
                        self.master_unitlen = denom;
                    }
                    if self.inbody != 0 {
                        let vn = self.voicenum;
                        if vn >= 1 && vn as usize <= MAX_VOICES {
                            self.voicecode[vn as usize - 1].unitlen = denom;
                        }
                    }
                }
            }
            b'P' => {
                let s = cstr(ln, place);
                self.event_part(&s);
            }
            b'I' => {
                let s = cstr(ln, place);
                self.event_info(&s);
            }
            b'V' => self.parsevoice(ln, place),
            b'Q' => self.parse_tempo(ln, place),
            b'U' => {
                let mut pl = place;
                skipspace(ln, &mut pl);
                let c = at(ln, pl);
                if (b'A'..=b'z').contains(&c) {
                    let symbol = c;
                    pl += 1;
                    skipspace(ln, &mut pl);
                    if at(ln, pl) == b'=' {
                        pl += 1;
                        skipspace(ln, &mut pl);
                        let expansion: Vec<u8>;
                        if at(ln, pl) == b'!' {
                            pl += 1;
                            let start = pl;
                            while !(at(ln, pl) < 0x20 || at(ln, pl) == 0x7f) && at(ln, pl) != b'!' {
                                pl += 1;
                            }
                            expansion = ln[start..pl.min(ln.len())].to_vec();
                            if pl < ln.len() {
                                ln[pl] = 0;
                            }
                        } else {
                            let start = pl;
                            while at(ln, pl).is_ascii_alphanumeric() {
                                pl += 1;
                            }
                            expansion = ln[start..pl.min(ln.len())].to_vec();
                            if pl < ln.len() {
                                ln[pl] = 0;
                            }
                        }
                        if !expansion.is_empty() {
                            self.abbreviation[(symbol - b'A') as usize] = Some(expansion);
                        }
                    }
                }
            }
            b'w' => self.preparse1_words(ln, place),
            b'+' => self.event_words(),
            _ => {
                let s = cstr(ln, place);
                self.event_field(key, &s);
            }
        }
        if iscomment {
            self.parse_precomment(ln, comment);
        }
    }

    fn preparse1_words(&mut self, _ln: &[u8], _p: usize) {
        self.event_words();
    }

    fn parse_tempo(&mut self, ln: &[u8], place: usize) {
        let mut p = place;
        let mut place = place;
        let mut pre: Option<Vec<u8>> = None;
        if at(ln, p) == b'"' {
            p += 1;
            let start = p;
            let mut lastch = b' ';
            while !(at(ln, p) == 0 || (at(ln, p) == b'"' && lastch != b'\\')) {
                lastch = at(ln, p);
                p += 1;
            }
            pre = Some(ln[start..p.min(ln.len())].to_vec());
            if at(ln, p) != 0 {
                p += 1;
                place = p;
            }
        }
        let after_pre = p;
        while at(ln, p) != 0 && at(ln, p) != b'=' {
            p += 1;
        }
        let (a, b, relative);
        if at(ln, p) == b'=' {
            p = place;
            skipspace(ln, &mut p);
            let c = at(ln, p);
            let mut rel = 0;
            if (b'A'..=b'G').contains(&c) || (b'a'..=b'g').contains(&c) {
                rel = 1;
                p += 1;
            }
            let (x, y) = readlen(ln, &mut p);
            a = x;
            b = y;
            relative = rel;
            skipspace(ln, &mut p);
            p += 1;
        } else {
            a = 1;
            b = 4;
            relative = 0;
            p = after_pre;
        }
        skipspace(ln, &mut p);
        let n = readnump(ln, &mut p);
        self.event_tempo(n, a, b, relative, pre.as_deref());
    }

    /// parsekey(): the K: field; returns whether it holds a key signature.
    fn parsekey(&mut self, ln: &[u8], str_: usize) -> bool {
        let key = b"FCGDAEB";
        let mut s = str_;
        let mut word: Vec<u8> = Vec::new();
        let mut wordbuf = [0u8; 30]; // the C word[30], for &word[1] after a shorter word
        let mut parsed;
        let mut ki = KeyInfo {
            sf: -1,
            modeindex: 0,
            modmap: [b' '; 7],
            modmul: [1; 7],
            modmic: [Frac::default(); 7],
            gotkey: false,
            gotclef: false,
            clef_offset: 0,
            octave: 0,
            transpose: 0,
            gotoctave: false,
            gottranspose: false,
            explict: false,
        };
        let mut modnotes = false;
        let mut newclef_offset = 0;
        while at(ln, s) != 0 {
            // parseclef
            skipspace(ln, &mut s);
            let (w, q) = readword(ln, s);
            word = w;
            s = q;
            for (i, b) in wordbuf.iter_mut().enumerate() {
                if i < word.len() {
                    *b = word[i];
                } else if i == word.len() {
                    *b = 0;
                }
            }
            parsed = false;
            if casecmp(&word, b"clef") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    let (cs, q) = readword(ln, s);
                    s = q;
                    if isclef(&cs, &mut newclef_offset, true) {
                        ki.gotclef = true;
                    }
                }
                parsed = true;
            } else if isclef(&word, &mut newclef_offset, false) {
                ki.gotclef = true;
                parsed = true;
            }
            if parsed {
                if self.inhead != 0 {
                    self.master_clef_offset = newclef_offset;
                }
                if self.inbody != 0 {
                    let vn = self.voicenum;
                    if vn >= 1 && vn as usize <= MAX_VOICES {
                        self.voicecode[vn as usize - 1].clef_octave_offset = newclef_offset;
                    }
                }
            }
            if !parsed && casecmp(&word, b"transpose") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    ki.transpose = readsnump(ln, &mut s);
                    ki.gottranspose = true;
                }
                parsed = true;
            }
            if !parsed && casecmp(&word, b"octave") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    ki.octave = readsnump(ln, &mut s);
                    ki.gotoctave = true;
                }
                parsed = true;
            }
            if !parsed {
                if let Some(t) = parse_sound_score(ln, &mut s, &word) {
                    parsed = true;
                    {
                        ki.gottranspose = true;
                        if let Some(t) = t { ki.transpose = t; }
                    }
                }
            }
            if !parsed && casecmp(&word, b"Hp") {
                ki.sf = 2;
                ki.gotkey = true;
                parsed = true;
            }
            if !parsed && casecmp(&word, b"none") {
                ki.gotkey = true;
                parsed = true;
                self.nokey = 1;
                ki.sf = 0;
            }
            if casecmp(&word, b"exp") {
                ki.explict = true;
                parsed = true;
            }
            let w0 = at(&word, 0);
            if !parsed && (b'A'..=b'G').contains(&w0) {
                ki.gotkey = true;
                // (parsed = 1 in C; nothing reads it after this point)
                ki.sf = key.iter().position(|&c| c == w0).unwrap() as i32 - 1;
                let mut j = 1;
                if at(&word, 1) == b'#' {
                    ki.sf += 7;
                    j = 2;
                } else if at(&word, 1) == b'b' {
                    ki.sf -= 7;
                    j = 2;
                }
                let mut foundmode = false;
                if word.len() == j {
                    skipspace(ln, &mut s);
                    let (mut modestr, moveon) = readword(ln, s);
                    lcase(&mut modestr);
                    for i in 0..10 {
                        if strncmp3(&modestr, MODES[i]) {
                            foundmode = true;
                            ki.sf += MODESHIFT[i];
                            ki.modeindex = i as i32;
                        }
                    }
                    if foundmode {
                        s = moveon;
                    }
                } else {
                    let mut modestr = word[j..].to_vec();
                    lcase(&mut modestr);
                    for i in 0..10 {
                        if strncmp3(&modestr, MODES[i]) {
                            foundmode = true;
                            ki.sf += MODESHIFT[i];
                            ki.modeindex = i as i32;
                        }
                    }
                    if !foundmode {
                        ki.modeindex = 0;
                    }
                }
            }
            if ki.gotkey {
                if ki.sf > 7 {
                    ki.sf -= 12;
                }
                if ki.sf < -7 {
                    ki.sf += 12;
                }
            }
            if w0 == b'^' || w0 == b'_' || w0 == b'=' {
                modnotes = true;
                let w1 = at(&word, 1);
                if word.len() == 2 && (b'a'..=b'g').contains(&w1) {
                    let j = (w1 - b'a') as usize;
                    ki.modmap[j] = w0;
                    ki.modmul[j] = 1;
                } else if word.len() == 3 && w0 != b'=' && w0 == w1 && (b'a'..=b'g').contains(&at(&word, 2)) {
                    let j = (at(&word, 2) - b'a') as usize;
                    ki.modmap[j] = w0;
                    ki.modmul[j] = 2;
                }
                if word.len() == 2 && (b'A'..=b'G').contains(&w1) {
                    let j = (w1 - b'A') as usize;
                    ki.modmap[j] = w0;
                    ki.modmul[j] = 1;
                } else if word.len() == 3 && w0 != b'=' && w0 == w1 && (b'A'..=b'G').contains(&at(&word, 2)) {
                    let j = (at(&word, 2) - b'A') as usize;
                    ki.modmap[j] = w0;
                    ki.modmul[j] = 2;
                }
            }
            // process_microtones on &word[1] (the C buffer: a shorter word leaves the longer one's tail)
            let w1: Vec<u8> = {
                let mut v = Vec::new();
                let mut i = 1;
                while i < 30 && wordbuf[i] != 0 {
                    v.push(wordbuf[i]);
                    i += 1;
                }
                v
            };
            process_microtones(&w1, w0, &mut ki);
        }
        if modnotes && !ki.gotkey {
            ki.sf = 0;
            ki.explict = true;
        }
        let _ = word;
        ki.clef_offset = newclef_offset;
        let gotkey = ki.gotkey;
        self.event_key(&ki);
        gotkey
    }

    fn parsevoice(&mut self, ln: &[u8], s0: usize) {
        let mut s = s0;
        let mut vp = VoiceParams { gotclef: false, clef_offset: 0, gotoctave: false, octave: 0, gottranspose: false, transpose: 0 };
        skipspace(ln, &mut s);
        let mut num = 0;
        if isdigit(at(ln, s)) {
            num = readnump(ln, &mut s);
        }
        let mut is_new = false;
        num = self.interpret_voice_label(ln, s, num, &mut is_new);
        if is_new {
            self.set_voice_from_master(num);
        }
        self.has_voice_fields = 1;
        skiptospace(ln, &mut s);
        self.voicenum = num;
        skipspace(ln, &mut s);
        let mut newclef_offset = 0;
        let mut clefname: Vec<u8> = Vec::new();
        while at(ln, s) != 0 {
            // parseclef
            skipspace(ln, &mut s);
            let (word, q) = readword(ln, s);
            s = q;
            let mut parsed = false;
            if casecmp(&word, b"clef") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    let (cs, q) = readword(ln, s);
                    s = q;
                    clefname = cs.clone();
                    if isclef(&cs, &mut newclef_offset, true) {
                        vp.gotclef = true;
                    }
                }
                parsed = true;
            } else if isclef(&word, &mut newclef_offset, false) {
                vp.gotclef = true;
                clefname = word.clone();
                parsed = true;
            }
            if clefname == b"tab" {
                return;
            }
            if vp.gotclef && num >= 1 && num as usize <= MAX_VOICES {
                self.voicecode[num as usize - 1].clef_octave_offset = newclef_offset;
            }
            if !parsed && casecmp(&word, b"transpose") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    vp.transpose = readsnump(ln, &mut s);
                    vp.gottranspose = true;
                }
                parsed = true;
            }
            if !parsed && casecmp(&word, b"octave") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    vp.octave = readsnump(ln, &mut s);
                    vp.gotoctave = true;
                }
                parsed = true;
            }
            if !parsed {
                if let Some(t) = parse_sound_score(ln, &mut s, &word) {
                    parsed = true;
                    {
                        vp.gottranspose = true;
                        if let Some(t) = t { vp.transpose = t; }
                    }
                }
            }
            if !parsed && (casecmp(&word, b"name") || casecmp(&word, b"sname")) {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    if at(ln, s) == b'"' {
                        s += 1;
                        let mut last_ch = 0u8;
                        while at(ln, s) != 0 && !(at(ln, s) == b'"' && last_ch != b'\\') {
                            last_ch = at(ln, s);
                            s += 1;
                        }
                        s += 1;
                    } else {
                        let mut i = 0;
                        while i < 256 && at(ln, s) != b' ' && at(ln, s) != 0 {
                            s += 1;
                            i += 1;
                        }
                    }
                }
                parsed = true;
            }
            if !parsed && casecmp(&word, b"middle") {
                skipspace(ln, &mut s);
                if at(ln, s) == b'=' {
                    s += 1;
                    skipspace(ln, &mut s);
                    let mut i = 0;
                    while i < 256 && at(ln, s) != b' ' && at(ln, s) != 0 {
                        s += 1;
                        i += 1;
                    }
                }
                parsed = true;
            }
            if !parsed && !word.is_empty() && at(ln, s) == b'=' {
                let (_w, q) = readword(ln, s);
                s = q;
            }
            if s > ln.len() + 1 {
                break; // a name="... never closed: abc2midi reads on past the line's end
            }
        }
        vp.clef_offset = newclef_offset;
        self.event_voice(num, &vp);
    }

    fn interpret_voice_label(&mut self, ln: &[u8], s: usize, num: i32, is_new: &mut bool) -> i32 {
        let (code, _c) = readword(ln, s);
        let mut num = num;
        if num > 0 {
            if num > self.num_voices + 1 {
                num = self.num_voices + 1;
            }
            if num == self.num_voices + 1 {
                *is_new = true;
                if self.num_voices >= MAX_VOICES as i32 {
                    return 1;
                }
                self.num_voices += 1;
                self.voicecode[self.num_voices as usize - 1].label.clear();
            } else {
                *is_new = false;
            }
            return num;
        }
        if code.is_empty() {
            return 1;
        }
        if self.has_voice_fields != 0 {
            for i in 0..self.num_voices as usize {
                if self.voicecode[i].label == code {
                    return i as i32 + 1;
                }
            }
        }
        if self.num_voices + 1 > MAX_VOICES as i32 {
            return 1;
        }
        if self.has_voice_fields != 0 {
            *is_new = true;
            self.num_voices += 1;
        } else {
            *is_new = false;
        }
        let mut lab = code.clone();
        lab.truncate(31);
        self.voicecode[self.num_voices as usize - 1].label = lab;
        self.num_voices
    }

    fn parseinlinefield(&mut self, ln: &mut Vec<u8>, p: usize) -> usize {
        let mut q = p;
        while at(ln, q) != b']' && at(ln, q) != 0 {
            q += 1;
        }
        let key = at(ln, p);
        if at(ln, q) == b']' {
            ln[q] = 0;
            self.parsefield(key, ln, p + 2);
            q += 1;
        } else {
            self.parsefield(key, ln, p + 2);
        }
        q
    }

    // ------------------------------------------------------------------ music
    fn getrep(ln: &[u8], p: usize) -> (usize, Vec<u8>) {
        let mut q = p;
        let mut out = Vec::new();
        let mut digits = 0;
        loop {
            if isdigit(at(ln, q)) {
                out.push(at(ln, q));
                q += 1;
                digits += 1;
                if out.len() > 50 {
                    break;
                }
            } else if (at(ln, q) == b'-' || at(ln, q) == b',') && digits > 0 && isdigit(at(ln, q + 1)) {
                out.push(at(ln, q));
                q += 1;
                digits = 0;
                if out.len() > 50 {
                    break;
                }
            } else {
                break;
            }
        }
        (q, out)
    }

    fn ismicrotone(&mut self, ln: &[u8], p: &mut usize, dir: i32) -> bool {
        let chp = *p;
        let mut a = readnump(ln, p);
        if a == 0 {
            a = 1;
        }
        let mut b;
        if at(ln, *p) == b'/' {
            *p += 1;
            b = readnump(ln, p);
            if b == 0 {
                b = 2;
                while at(ln, *p) == b'/' {
                    b = b.wrapping_mul(2);
                    *p += 1;
                }
            }
        } else {
            b = 0;
        }
        if chp != *p {
            self.event_microtone(dir, a, b);
            return true;
        }
        self.setmicrotone = Frac { num: 0, denom: 0 };
        false
    }

    /// t, abcjs's trillh (not abc2midi's: a decoration only when the ornaments are played as abcjs plays them)
    #[inline]
    fn is_trillh(&self, c: u8) -> bool {
        c == b't' && self.ornaments_played
    }

    fn parsenote(&mut self, ln: &[u8], p: &mut usize) {
        let mut decorators = [0i32; DECSIZE];
        let mut mult = 1;
        self.microtone = 0;
        let mut accidental = b' ';
        let mut note = b' ';
        for i in 0..DECSIZE {
            decorators[i] = self.decorators_passback[i];
            if self.inchordflag == 0 {
                self.decorators_passback[i] = 0;
            }
        }
        while in_set(DECORATIONS, at(ln, *p)) || self.is_trillh(at(ln, *p)) {
            if *p >= ln.len() {
                // abc2midi reads on past the end of its line buffer here: what it finds is not known
                return;
            }
            let c = at(ln, *p);
            // when the ornaments are played, each decoration numbered in the order it is written: of two ornaments
            // on a note, abcjs plays the last (store.rs ornament_of)
            let mark = if self.ornaments_played { self.next_decoration() } else { 1 };
            if self.is_trillh(c) {
                decorators[TRILLH] = mark;
            } else if c != 0 {
                let t = DECORATIONS.iter().position(|&d| d == c).unwrap();
                decorators[t] = mark;
            }
            *p += 1;
        }
        // what the decorations are followed by (Ornaments::Played, below)
        let after_decorations = at(ln, *p);
        if at(ln, *p) == b'[' {
            self.chorddecorators = decorators;
            let cd = self.chorddecorators;
            self.event_chordon(&cd);
            self.parserinchord = 1;
            *p += 1;
            skipspace(ln, p);
        }
        if self.parserinchord != 0 {
            for i in 0..DECSIZE {
                decorators[i] |= self.chorddecorators[i];
            }
        }
        if at(ln, *p) == b'z' {
            *p += 1;
            let (n, m) = readlen(ln, p);
            self.event_rest(&decorators, n, m, 0);
            return;
        }
        if at(ln, *p) == b'x' {
            *p += 1;
            let (n, m) = readlen(ln, p);
            self.event_rest(&decorators, n, m, 1);
            return;
        }
        match at(ln, *p) {
            b'_' | b'^' => {
                let acc = at(ln, *p);
                accidental = acc;
                *p += 1;
                if at(ln, *p) == acc {
                    *p += 1;
                    mult = 2;
                }
                let m = self.ismicrotone(ln, p, if acc == b'_' { -1 } else { 1 });
                self.microtone = m as i32;
                if m {
                    if mult == 2 {
                        mult = 1;
                    } else {
                        accidental = b' ';
                    }
                }
            }
            b'=' => {
                accidental = b'=';
                *p += 1;
                if at(ln, *p) == b'^' {
                    accidental = b'^';
                    *p += 1;
                    let m = self.ismicrotone(ln, p, 1);
                    self.microtone = m as i32;
                    if !m {
                        accidental = b'^';
                    }
                } else if at(ln, *p) == b'_' {
                    accidental = b'_';
                    *p += 1;
                    let m = self.ismicrotone(ln, p, -1);
                    self.microtone = m as i32;
                    if !m {
                        accidental = b'_';
                    }
                }
            }
            _ => {
                let m = self.ismicrotone(ln, p, 1);
                self.microtone = m as i32;
            }
        }
        let mut octave;
        let c = at(ln, *p);
        if (b'a'..=b'g').contains(&c) {
            note = c;
            octave = 1;
            *p += 1;
            while at(ln, *p) == b'\'' || at(ln, *p) == b',' {
                if at(ln, *p) == b'\'' {
                    octave += 1;
                    *p += 1;
                }
                if at(ln, *p) == b',' {
                    octave -= 1;
                    *p += 1;
                }
            }
        } else {
            octave = 0;
            if (b'A'..=b'G').contains(&c) {
                note = c + b'a' - b'A';
                *p += 1;
                while at(ln, *p) == b'\'' || at(ln, *p) == b',' {
                    if at(ln, *p) == b',' {
                        octave -= 1;
                        *p += 1;
                    }
                    if at(ln, *p) == b'\'' {
                        octave += 1;
                        *p += 1;
                    }
                }
            }
        }
        if note != b' ' {
            let (n, m) = readlen(ln, p);
            let vn = self.voicenum;
            let clef_off = if vn >= 1 && vn as usize <= MAX_VOICES { self.voicecode[vn as usize - 1].clef_octave_offset } else { 0 };
            self.event_note(&decorators, clef_off, accidental, mult, note, octave, n, m);
            if self.microtone == 0 {
                self.microtone = 0; // event_normal_tone
            }
        } else if self.ornaments_played && in_set(b" \t()\"", after_decorations) && after_decorations != 0 {
            // An ornament with no note right after it, but spaces, a slur, its end or a tuplet, or a chord symbol ("T (BAB)",
            // "R(3ggg", "T d2"): abcjs gives it to the next note, abc2midi loses it. Passed on as a !...! decoration is.
            // (Not past anything else: "M:9/8" written in the music is no mordent for abcjs either.)
            for k in [MORDENT, ROLL, TRILL, PRALLTRILLER, TURN, TRILLH] {
                if decorators[k] != 0 {
                    self.decorators_passback[k] = decorators[k];
                }
            }
        }
    }

    /// The number of the next decoration read (Ornaments::Played only).
    pub fn next_decoration(&mut self) -> i32 {
        self.decoration_count += 1;
        self.decoration_count
    }

    fn parsemusic(&mut self, ln: &mut Vec<u8>, field: usize) {
        let mut decorators = [0i32; DECSIZE];
        self.event_startmusicline();
        let mut comment = field;
        let mut iscomment = false;
        while at(ln, comment) != 0 && at(ln, comment) != b'%' {
            comment += 1;
        }
        if at(ln, comment) == b'%' {
            iscomment = true;
            ln[comment] = 0;
            comment += 1;
        }
        let mut p = field;
        skipspace(ln, &mut p);
        while at(ln, p) != 0 {
            if self.trapped || self.fatal {
                return;
            }
            if at(ln, p) == b'.' && at(ln, p + 1) == b'(' {
                p += 1;
                self.event_sluron();
                p += 1;
            }
            if at(ln, p) == b'.' && at(ln, p + 1) == b'|' {
                p += 1;
            }
            let c = at(ln, p);
            if (b'a'..=b'g').contains(&c) || (b'A'..=b'G').contains(&c) || in_set(b"_^=", c) || in_set(DECORATIONS, c) || self.is_trillh(c) {
                self.parsenote(ln, &mut p);
                if p > ln.len() {
                    break;
                }
                continue;
            }
            match c {
                b'"' => {
                    // guitar chord: ignored with -NGUI
                    p += 1;
                    let mut lastch = b' ';
                    while !(at(ln, p) == 0 || (at(ln, p) == b'"' && lastch != b'\\')) {
                        lastch = at(ln, p);
                        p += 1;
                    }
                    if at(ln, p) != 0 {
                        p += 1;
                    }
                }
                b'|' => {
                    p += 1;
                    match at(ln, p) {
                        b':' => {
                            self.event_bar(BAR_REP, b"");
                            p += 1;
                        }
                        b'|' => {
                            p += 1;
                            // ||1: a double bar with a 1st ending (abcjs); abc2midi drops the number
                            let (q, list) = Self::getrep(ln, p);
                            p = q;
                            self.event_bar(DOUBLE_BAR, &list);
                        }
                        b']' => {
                            self.event_bar(THIN_THICK, b"");
                            p += 1;
                        }
                        _ => {
                            let (q, list) = Self::getrep(ln, p);
                            p = q;
                            self.event_bar(SINGLE_BAR, &list);
                        }
                    }
                }
                b':' => {
                    p += 1;
                    match at(ln, p) {
                        b':' => {
                            self.event_bar(DOUBLE_REP, b"");
                            p += 1;
                        }
                        b'|' => {
                            p += 1;
                            let (q, list) = Self::getrep(ln, p);
                            p = q;
                            self.event_bar(REP_BAR, &list);
                            if at(ln, p) == b']' {
                                p += 1;
                            }
                        }
                        _ => self.event_bar(DOTTED_BAR, b""),
                    }
                }
                b' ' | TAB => skipspace(ln, &mut p),
                b'(' => {
                    p += 1;
                    let t = readnump(ln, &mut p);
                    let mut q = 0;
                    let mut r = 0;
                    if t != 0 && at(ln, p) == b':' {
                        p += 1;
                        q = readnump(ln, &mut p);
                        if at(ln, p) == b':' {
                            p += 1;
                            r = readnump(ln, &mut p);
                        }
                    }
                    if t == 0 {
                        if at(ln, p) == b'&' {
                            p += 1;
                            self.extended_overlay_running = self.notes;
                        } else {
                            self.event_sluron();
                        }
                    } else {
                        self.event_tuple(t, q, r);
                    }
                }
                b')' => {
                    p += 1;
                    self.event_sluroff();
                }
                b'{' => {
                    p += 1;
                    self.event_graceon();
                    self.ingrace = 1;
                }
                b'}' => {
                    p += 1;
                    self.event_graceoff();
                    self.ingrace = 0;
                }
                b'[' => {
                    p += 1;
                    match at(ln, p) {
                        b'|' => {
                            p += 1;
                            self.event_bar(THICK_THIN, b"");
                            if at(ln, p) == b':' {
                                self.event_bar(BAR_REP, b"");
                                p += 1;
                            }
                        }
                        c2 => {
                            if isdigit(c2) {
                                let (q, list) = Self::getrep(ln, p);
                                p = q;
                                self.event_playonrep(&list);
                            } else if isalpha(c2) && at(ln, p + 1) == b':' {
                                p = self.parseinlinefield(ln, p);
                            } else {
                                for i in 0..DECSIZE {
                                    self.chorddecorators[i] = decorators[i] | self.decorators_passback[i];
                                }
                                let cd = self.chorddecorators;
                                self.event_chordon(&cd);
                                self.parserinchord = 1;
                            }
                        }
                    }
                }
                b']' => {
                    p += 1;
                    if self.parserinchord == 0 && at(ln, p) == b'|' {
                        p += 1;
                        self.event_bar(THIN_THICK, b"");
                    } else {
                        let (n, m) = readlen(ln, &mut p);
                        self.chord_n = n;
                        self.chord_m = m;
                        self.event_chordoff(n, m);
                        self.parserinchord = 0;
                    }
                    self.chorddecorators = [0; DECSIZE];
                    self.decorators_passback = [0; DECSIZE];
                }
                b'$' => p += 1,
                b'x' | b'z' => {
                    p += 1;
                    let (n, m) = readlen(ln, &mut p);
                    for i in 0..DECSIZE {
                        decorators[i] = self.decorators_passback[i];
                        self.decorators_passback[i] = 0;
                    }
                    self.event_rest(&decorators, n, m, if c == b'x' { 1 } else { 0 });
                    decorators[FERMATA] = 0;
                }
                b'y' => {
                    p += 1;
                    let _ = readlen(ln, &mut p);
                }
                b'Z' | b'X' => {
                    p += 1;
                    let (n, m) = readlen(ln, &mut p);
                    self.event_mrest(n, m);
                    decorators[FERMATA] = 0;
                }
                b'>' | b'<' => {
                    let mut n = 0;
                    while at(ln, p) == c {
                        n += 1;
                        p += 1;
                    }
                    if n <= 3 {
                        self.event_broken(if c == b'>' { GT } else { LT }, n);
                    }
                }
                b's' => {
                    if self.slur == 0 {
                        self.slur = 1;
                    } else {
                        self.slur -= 1;
                    }
                    if self.slur != 0 {
                        self.event_sluron();
                    } else {
                        self.event_sluroff();
                    }
                    p += 1;
                }
                b'-' => {
                    self.event_tie();
                    p += 1;
                }
                b'\\' => p += 1,
                b'+' | b'!' => {
                    let endcode = c;
                    p += 1;
                    let s = p;
                    while at(ln, p) != endcode && at(ln, p) != 0 {
                        p += 1;
                    }
                    if at(ln, p) != endcode {
                        p = s;
                    } else {
                        let instr = ln[s..p].to_vec();
                        // event_instruction: split on ';'
                        for part in instr.split(|&b| b == b';') {
                            self.event_handle_instruction(part);
                        }
                        p += 1;
                    }
                }
                b'*' => {
                    p += 1;
                    while at(ln, p) == b'*' {
                        p += 1;
                    }
                }
                b'/' => p += 1,
                b'&' => {
                    p += 1;
                    if at(ln, p) == b')' {
                        p += 1;
                        self.event_stop_extended_overlay();
                    } else {
                        self.event_split_voice();
                    }
                }
                _ => {
                    if (b'A'..=b'z').contains(&c) {
                        // event_reserved: an abbreviation (U:) or nothing
                        if let Some(exp) = self.abbreviation[(c - b'A') as usize].clone() {
                            self.event_handle_instruction(&exp);
                        }
                    }
                    p += 1;
                }
            }
        }
        self.event_endmusicline();
        if iscomment {
            self.parse_precomment(ln, comment);
        }
    }
}

/// readsig(): M: field → (num, denom, free meter)
fn readsig(s: &[u8], p: &mut usize) -> (i32, i32, bool) {
    let rest = &s[(*p).min(s.len())..];
    if starts(rest, b"none") || starts(rest, b"None") {
        return (4, 4, true);
    }
    let c = at(s, *p);
    if (c == b'C' || c == b'c') && at(s, *p + 1) == b'|' {
        return (2, 2, false);
    }
    if c == b'C' || c == b'c' {
        return (4, 4, false);
    }
    // read_complex_has_timesig
    if at(s, *p) == b'(' {
        *p += 1;
        skipspace(s, p);
    }
    let mut count = 0;
    let mut total = 0i32;
    skipspace(s, p);
    while at(s, *p) != 0 && isdigit(at(s, *p)) {
        let n = readnump(s, p);
        total = total.wrapping_add(n);
        count += 1;
        if count > 8 {
            return (4, 4, true);
        }
        skipspace(s, p);
        if at(s, *p) == b'+' {
            *p += 1;
            skipspace(s, p);
        }
    }
    if at(s, *p) == b')' {
        *p += 1;
        skipspace(s, p);
    }
    let num = total;
    let mut denom;
    if at(s, *p) != b'/' {
        denom = 1;
    } else {
        *p += 1;
        skipspace(s, p);
        denom = readnump(s, p);
    }
    if num != 0 && denom != 0 {
        denom = check_power_of_two(denom);
    }
    let _ = count;
    (num, denom, false)
}

/// parseSoundScore(): None when not parsed (not sound/shift/instrument/score, or no '='); Some(Some(t)) when
/// abc2midi takes t as the transposition, Some(None) for score= (gottranspose without a new value).
fn parse_sound_score(ln: &[u8], s: &mut usize, word: &[u8]) -> Option<Option<i32>> {
    let is = |w: &[u8]| casecmp(word, w);
    if !(is(b"sound") || is(b"shift") || is(b"instrument") || is(b"score")) {
        return None;
    }
    skipspace(ln, s);
    if at(ln, *s) != b'=' {
        return None;
    }
    *s += 1;
    skipspace(ln, s);
    let p1 = note2midi(ln, s);
    let mut p2 = note2midi(ln, s);
    let mut sound = 0;
    if is(b"sound") {
        sound = p2 - p1;
    }
    if is(b"score") && p2 == 0 {
        p2 = 72;
    }
    if is(b"instrument") {
        if p2 == 0 {
            p2 = p1;
        }
        sound = p2 - 72;
    }
    if is(b"shift") {
        sound = p2 - p1;
    }
    if is(b"score") {
        Some(None)
    } else {
        Some(Some(sound))
    }
}

fn process_microtones(w1: &[u8], w0: u8, ki: &mut KeyInfo) {
    // sscanf(&word[1], "%d/%d%c", &a, &b, &c)
    let mut p = 0;
    let mut a = 0;
    let mut b = 0;
    let mut c = 0u8;
    let mut success: i32;
    match scan_int(w1, &mut p) {
        Err(true) => success = -1,
        Err(false) => success = 0,
        Ok(x) => {
            a = x;
            success = 1;
            if at(w1, p) == b'/' {
                p += 1;
                if let Ok(y) = scan_int(w1, &mut p) {
                    b = y;
                    success = 2;
                    if at(w1, p) != 0 {
                        c = at(w1, p);
                        success = 3;
                    }
                }
            }
        }
    }
    if success == 3 {
        let mut j = c as i32 - b'A' as i32;
        if j > 7 {
            j = c as i32 - b'a' as i32;
        }
        if !(0..=7).contains(&j) {
            return;
        }
        if w0 == b'_' {
            a = -a;
        }
    } else {
        // sscanf(&word[1], "%d%c", &a, &c)
        let mut p = 0;
        match scan_int(w1, &mut p) {
            Err(true) => success = -1,
            Err(false) => success = 0,
            Ok(x) => {
                a = x;
                success = 1;
                if at(w1, p) != 0 {
                    c = at(w1, p);
                    success = 2;
                }
            }
        }
        if success == 2 {
            b = 0;
        }
    }
    if success > 0 {
        let mut j = c as i32 - b'A' as i32;
        if j > 7 {
            j = c as i32 - b'a' as i32;
        }
        if !(0..=6).contains(&j) {
            // j == 7 would write past the C arrays; out of range is an error there
            return;
        }
        if w0 == b'_' {
            a = -a;
        }
        let j = j as usize;
        ki.modmap[j] = w0;
        ki.modmic[j] = Frac { num: a, denom: b };
    }
}
