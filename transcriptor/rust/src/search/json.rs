// The index in (FolkFriend's index format: { settings: { id: { tune_id, meter, mode, abc,
// dance, contour, source? } }, aliases: { tune_id: [names] } }, any other field ignored), the
// answers out, written as FolkFriend's serde_json writes them (keys in byte order, strings
// escaped alike, an f32 score written as the f64 it widens to) so that the app reads the
// very same text. A hand parser rather than serde: a few KB of WebAssembly, and nothing it
// meets stops it — a field missing or of another type is read as empty, where FolkFriend's
// load panicked.

use super::{Index, Record, SettingIn};

pub struct Parser<'a> {
    s: &'a [u8],
    i: usize,
}

#[derive(Debug)]
pub struct ParseError(pub usize);

type R<T> = Result<T, ParseError>;

impl<'a> Parser<'a> {
    pub fn new(s: &'a [u8]) -> Self {
        Parser { s, i: 0 }
    }
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn peek(&mut self) -> Option<u8> {
        self.ws();
        self.s.get(self.i).copied()
    }
    fn expect(&mut self, c: u8) -> R<()> {
        if self.peek() == Some(c) {
            self.i += 1;
            Ok(())
        } else {
            Err(ParseError(self.i))
        }
    }
    fn hex4(&mut self) -> R<u32> {
        if self.i + 4 > self.s.len() {
            return Err(ParseError(self.i));
        }
        let h = std::str::from_utf8(&self.s[self.i..self.i + 4]).map_err(|_| ParseError(self.i))?;
        let v = u32::from_str_radix(h, 16).map_err(|_| ParseError(self.i))?;
        self.i += 4;
        Ok(v)
    }
    pub fn string(&mut self) -> R<String> {
        self.expect(b'"')?;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let start = self.i;
            while self.i < self.s.len() && self.s[self.i] != b'"' && self.s[self.i] != b'\\' {
                self.i += 1;
            }
            out.extend_from_slice(&self.s[start..self.i]);
            match self.s.get(self.i) {
                None => return Err(ParseError(self.i)),
                Some(b'"') => {
                    self.i += 1;
                    break;
                }
                _ => {
                    self.i += 1;
                    let e = *self.s.get(self.i).ok_or(ParseError(self.i))?;
                    self.i += 1;
                    match e {
                        b'"' => out.push(b'"'),
                        b'\\' => out.push(b'\\'),
                        b'/' => out.push(b'/'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'u' => {
                            let mut c = self.hex4()?;
                            if (0xD800..0xDC00).contains(&c) && self.s.get(self.i) == Some(&b'\\') && self.s.get(self.i + 1) == Some(&b'u') {
                                let save = self.i;
                                self.i += 2;
                                let lo = self.hex4()?;
                                if (0xDC00..0xE000).contains(&lo) {
                                    c = 0x10000 + ((c - 0xD800) << 10) + (lo - 0xDC00);
                                } else {
                                    self.i = save;
                                }
                            }
                            let ch = char::from_u32(c).unwrap_or('\u{FFFD}');
                            let mut buf = [0u8; 4];
                            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                        }
                        _ => return Err(ParseError(self.i)),
                    }
                }
            }
        }
        Ok(String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
    }
    /// A scalar as text: a string's content, a number's or a boolean's literal; null = None.
    /// Objects and arrays are skipped (None).
    fn scalar(&mut self) -> R<Option<String>> {
        match self.peek() {
            Some(b'"') => Ok(Some(self.string()?)),
            Some(b'{') | Some(b'[') => {
                self.skip()?;
                Ok(None)
            }
            Some(_) => {
                let start = self.i;
                while self.i < self.s.len() && !matches!(self.s[self.i], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r') {
                    self.i += 1;
                }
                let lit = std::str::from_utf8(&self.s[start..self.i]).map_err(|_| ParseError(start))?;
                Ok(if lit == "null" { None } else { Some(lit.to_string()) })
            }
            None => Err(ParseError(self.i)),
        }
    }
    pub fn skip(&mut self) -> R<()> {
        match self.peek() {
            Some(b'{') => {
                self.i += 1;
                if self.peek() == Some(b'}') {
                    self.i += 1;
                    return Ok(());
                }
                loop {
                    self.string()?;
                    self.expect(b':')?;
                    self.skip()?;
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(());
                        }
                        _ => return Err(ParseError(self.i)),
                    }
                }
            }
            Some(b'[') => {
                self.i += 1;
                if self.peek() == Some(b']') {
                    self.i += 1;
                    return Ok(());
                }
                loop {
                    self.skip()?;
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(());
                        }
                        _ => return Err(ParseError(self.i)),
                    }
                }
            }
            _ => self.scalar().map(|_| ()),
        }
    }
    /// Calls `f(key, parser)` for every member of an object (the parser at the value).
    fn object(&mut self, mut f: impl FnMut(String, &mut Self) -> R<()>) -> R<()> {
        if self.peek() != Some(b'{') {
            return self.skip();
        }
        self.i += 1;
        if self.peek() == Some(b'}') {
            self.i += 1;
            return Ok(());
        }
        loop {
            let k = self.string()?;
            self.expect(b':')?;
            f(k, self)?;
            match self.peek() {
                Some(b',') => self.i += 1,
                Some(b'}') => {
                    self.i += 1;
                    return Ok(());
                }
                _ => return Err(ParseError(self.i)),
            }
        }
    }
    fn strings(&mut self) -> R<Vec<String>> {
        let mut out = Vec::new();
        if self.peek() != Some(b'[') {
            self.skip()?;
            return Ok(out);
        }
        self.i += 1;
        if self.peek() == Some(b']') {
            self.i += 1;
            return Ok(out);
        }
        loop {
            if let Some(s) = self.scalar()? {
                out.push(s);
            }
            match self.peek() {
                Some(b',') => self.i += 1,
                Some(b']') => {
                    self.i += 1;
                    return Ok(out);
                }
                _ => return Err(ParseError(self.i)),
            }
        }
    }
}

/// Adds an index's settings and names (JSON text) to `index`. Settings without a tune id are
/// left out. Returns the number of settings read.
pub fn load(index: &mut Index, text: &[u8]) -> Result<usize, ParseError> {
    let mut p = Parser::new(text);
    let mut n = 0usize;
    p.object(|key, p| match key.as_str() {
        "settings" => p.object(|id, p| {
            let mut s = SettingIn { id, ..Default::default() };
            let mut has_tune = false;
            p.object(|field, p| {
                let v = p.scalar()?;
                match field.as_str() {
                    "tune_id" => {
                        has_tune = v.is_some();
                        s.tune_id = v.unwrap_or_default();
                    }
                    "meter" => s.meter = v.unwrap_or_default(),
                    "mode" => s.mode = v.unwrap_or_default(),
                    "abc" => s.abc = v.unwrap_or_default(),
                    "dance" => s.dance = v.unwrap_or_default(),
                    "contour" => s.contour = v.unwrap_or_default(),
                    "source" => s.source = v,
                    _ => {}
                }
                Ok(())
            })?;
            if has_tune {
                index.add(s);
                n += 1;
            }
            Ok(())
        }),
        "aliases" => p.object(|tune, p| {
            let names = p.strings()?;
            index.set_aliases(&tune, names);
            Ok(())
        }),
        _ => p.skip(),
    })?;
    Ok(n)
}

// ── Writing ─────────────────────────────────────────────────────────────────

/// serde_json's string escaping: '"' and '\\', the short escapes, other controls as \u00XX.
pub fn put_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// An f32 as serde_json's json!() writes it: widened to f64, shortest round trip.
pub fn put_f32(out: &mut String, x: f32) {
    let v = x as f64;
    if v.is_finite() {
        let s = format!("{:?}", v);
        out.push_str(&s);
    } else {
        out.push_str("null");
    }
}

/// A setting object, keys in byte order (serde_json's map), the contour folded.
pub fn put_setting(out: &mut String, index: &Index, s: u32) {
    let i = s as usize;
    out.push_str("{\"abc\":");
    put_str(out, index.abc(s));
    out.push_str(",\"contour\":");
    let c = index.contour_bytes(s);
    out.push('"');
    out.push_str(std::str::from_utf8(&c).unwrap());
    out.push('"');
    out.push_str(",\"dance\":");
    put_str(out, index.dance(s));
    out.push_str(",\"meter\":");
    put_str(out, index.meter(s));
    out.push_str(",\"mode\":");
    put_str(out, index.mode(s));
    if let Some(src) = index.source(s) {
        out.push_str(",\"source\":");
        put_str(out, src);
    }
    out.push_str(",\"tune_id\":");
    put_str(out, index.tune_id(index.tune[i]));
    out.push('}');
}

/// The answer of run_transcription_query, as its JSON.
pub fn records(index: &Index, recs: &[Record]) -> String {
    let mut out = String::with_capacity(recs.len() * 512 + 2);
    out.push('[');
    for (k, r) in recs.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        let tune = index.tune_id(index.tune[r.setting as usize]);
        out.push_str("{\"display_name\":");
        put_str(&mut out, index.aliases_of(tune).first().map(|s| s.as_str()).unwrap_or(""));
        if !r.other_keys.is_empty() {
            out.push_str(",\"other_keys\":[");
            for (j, &(s, t, sc)) in r.other_keys.iter().enumerate() {
                if j > 0 {
                    out.push(',');
                }
                out.push('[');
                put_str(&mut out, index.setting_id(s));
                out.push(',');
                out.push_str(&t.to_string());
                out.push(',');
                put_f32(&mut out, sc);
                out.push(']');
            }
            out.push(']');
        }
        out.push_str(",\"score\":");
        put_f32(&mut out, r.score);
        out.push_str(",\"setting\":");
        put_setting(&mut out, index, r.setting);
        out.push_str(",\"setting_id\":");
        put_str(&mut out, index.setting_id(r.setting));
        out.push_str(",\"transpose\":");
        out.push_str(&r.transpose.to_string());
        out.push('}');
    }
    out.push(']');
    out
}

/// settings_from_tune_id's JSON: [[id, setting], ...]; [] for an unknown tune.
pub fn settings(index: &Index, tune_id: &str) -> String {
    let mut out = String::from("[");
    for (k, &s) in index.settings_of(tune_id).iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        out.push('[');
        put_str(&mut out, index.setting_id(s));
        out.push(',');
        put_setting(&mut out, index, s);
        out.push(']');
    }
    out.push(']');
    out
}

/// aliases_from_tune_id's JSON.
pub fn aliases(index: &Index, tune_id: &str) -> String {
    let mut out = String::from("[");
    for (k, a) in index.aliases_of(tune_id).iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        put_str(&mut out, a);
    }
    out.push(']');
    out
}
