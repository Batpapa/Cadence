// abccontour — the ABC text read: an index's setting given the header FolkFriend's index builder makes up for it
// (builder_abc, as Cadence's indexFile.ts builderAbc), and the ornaments taken out (without_ornaments; until 18-12 in
// TypeScript, abcContour.ts). On Rust strings, matching the JavaScript they were written in (UTF-16 lengths,
// JavaScript's \s and String.prototype.trim).

/// JavaScript's \s (and what String.prototype.trim removes).
#[inline]
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// /^\s*([A-Za-z+]:|%)/
fn is_kept_line(line: &str) -> bool {
    let mut it = line.chars().skip_while(|&c| is_js_space(c));
    match it.next() {
        Some('%') => true,
        Some(c) if c.is_ascii_alphabetic() || c == '+' => it.next() == Some(':'),
        _ => false,
    }
}

/// The decorations abcjs plays as notes of their own, kept when the ornaments are played (Ornaments::Played).
const PLAYED_ORNAMENTS: &[&str] = &["roll", "trill", "trillh", "mordent", "lowermordent", "uppermordent", "pralltriller", "turn"];

/// withoutOrnaments(): rolls (~), grace notes ({...}) and decorations (!...!) out of the music lines; with
/// `keep_played`, the decorations abcjs plays as notes (PLAYED_ORNAMENTS) stay.
pub fn without_ornaments(abc: &str, keep_played: bool, out: &mut String) {
    let mut first = true;
    for line in abc.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        if is_kept_line(line) {
            out.push_str(line);
        } else {
            music_without_ornaments(line, keep_played, out);
        }
    }
}

fn music_without_ornaments(line: &str, keep_played: bool, out: &mut String) {
    let b = line.as_bytes();
    let n = b.len();
    let mut i = 0;
    while i < n {
        let ch = b[i];
        if ch == b'%' {
            out.push_str(&line[i..]);
            break;
        }
        if ch == b'"' || (ch == b'[' && i + 2 < n && b[i + 1].is_ascii_alphabetic() && b[i + 2] == b':') {
            let close_ch = if ch == b'"' { b'"' } else { b']' };
            let end = match b[i + 1..].iter().position(|&c| c == close_ch) {
                Some(k) => i + 1 + k + 1,
                None => n,
            };
            out.push_str(&line[i..end]);
            i = end;
            continue;
        }
        if ch == b'~' {
            i += 1;
            continue;
        }
        if ch == b'{' {
            if let Some(k) = b[i + 1..].iter().position(|&c| c == b'}') {
                i = i + 1 + k + 1;
                continue;
            }
        }
        if ch == b'!' {
            // /^![^!\s|\]]{0,20}!/ in UTF-16 units
            let mut units = 0;
            let mut matched = None;
            for (k, c) in line[i + 1..].char_indices() {
                if c == '!' {
                    matched = Some(i + 1 + k + 1);
                    break;
                }
                if is_js_space(c) || c == '|' || c == ']' {
                    break;
                }
                units += c.len_utf16();
                if units > 20 {
                    break;
                }
            }
            if let Some(e) = matched {
                if keep_played && PLAYED_ORNAMENTS.contains(&&line[i + 1..e - 1]) {
                    out.push_str(&line[i..e]);
                }
                i = e;
                continue;
            }
        }
        // copy one character (all of it, if multi-byte)
        let clen = utf8_len(ch);
        out.push_str(&line[i..(i + clen).min(n)]);
        i += clen;
    }
}

#[inline]
fn utf8_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if b >= 0xf0 {
        4
    } else if b >= 0xe0 {
        3
    } else if b >= 0xc0 {
        2
    } else {
        1
    }
}

/// builderAbc(): the header made up from meter, unit (1/8 if none) and mode, then the body without backslashes or CRs.
pub fn builder_abc(body: &str, meter: &str, mode: &str, unit: Option<&str>, out: &mut Vec<u8>) {
    out.extend_from_slice(b"X:1\nT:\nM:");
    out.extend_from_slice(js_trim(meter).as_bytes());
    out.extend_from_slice(b"\nL:");
    let u = unit.map(js_trim).unwrap_or("");
    out.extend_from_slice(if u.is_empty() { &b"1/8"[..] } else { u.as_bytes() });
    out.extend_from_slice(b"\nK:");
    out.extend_from_slice(js_trim(mode).as_bytes());
    out.push(b'\n');
    // The body's blank lines before its first written line are left out: glued under the header made up here, the
    // first of them would end the tune before its first note (abc2midi: a blank line ends a tune), and they are this
    // assembly's doing, not the ABC's (3 settings of TheSession on 13-12, empty contours with abc2midi: 41422, 44727,
    // 45798). NOT FolkFriend's builder (nor builderAbc in indexFile.ts, for the drawn score), which keeps them. A blank line further down stays: there it
    // is the ABC's, and what follows it may be anything (a variation, a second voice, text).
    let bytes = body.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => { i += 1; start = i; }
            b' ' | b'\t' | b'\r' | b'\\' => i += 1,
            _ => break,
        }
    }
    for &c in &bytes[start..] {
        if c != b'\\' && c != b'\r' {
            out.push(c);
        }
    }
}
