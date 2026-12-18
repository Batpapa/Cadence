// Cadence's tune index search: a query contour (pitch classes, one symbol a quaver) against
// every setting of the loaded indexes, in every key.
//
// Derived from FolkFriend's query engine (query/mod.rs, query/heuristic.rs, index/) by Tom
// Wyllie (https://github.com/TomWyllie/folkfriend, GPL-3.0), as Cadence's fork configured it
// (folkfriend-src 120f004 + the slim build): the index folded to the 12 pitch classes, the
// n-gram shortlist in the written key plus the best transposed (setting, key) pairs, every
// pair re-aligned (nw.rs), one result a tune, the tune's other aligned keys besides. Every
// result, order, score and transposition is FolkFriend's with Cadence's settings
// (num_repass 4000, min_query_length 20, pitch classes, any key) — measured on the
// recognition bench (the research journal, outside the repository) and frozen by
// src/session/recognition/indexSearchGolden.test.ts. What differs: no panic (an unknown tune, a
// missing field, an index without names), the settings stored once in flat arrays, and the
// n-gram pass run from an inverted list of the index's grams rather than a scan of it. And,
// when asked (`set_circular`), the LOOP: a setting read again from its start after its end,
// in the alignment (nw::score_loop) and in the n-gram pass (the same symbols) — FolkFriend
// reads each setting once, so a window over the end of a tune and its repeat matched nowhere.

pub mod abc;
pub mod json;
pub mod nw;
pub mod wasm;

use std::collections::HashMap;

/// FolkFriend's contour alphabet (ff_config::CONTOUR_TO_QUERY_CHAR): one letter a semitone
/// from MIDI 48 (a C); folded to pitch classes, 'a'..'l'.
pub const ALPHABET: &[u8; 48] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV";
const NGRAM: usize = 4;
/// The loop's least length past a setting's end: a window's contour (at most ~85 symbols at
/// 180 bpm), more when the query is longer — the length the bench measured (2026-12-16).
pub const LOOP_MIN: usize = 96;
/// ff_config::QUERY_REPASS_SIZE, Cadence's FF_QUERY_REPASS_SIZE.
pub const DEFAULT_REPASS: usize = 4000;
/// ff_config::PC_ANY_KEY_EXTRA.
pub const DEFAULT_EXTRA: usize = 1000;
/// QueryEngine's num_output: the tunes ranked; the app is handed the first OUTPUT_SHOWN.
const NUM_OUTPUT: usize = 100;
pub const OUTPUT_SHOWN: usize = 20;
const OTHER_KEYS_MAX: usize = 24;

/// One setting's text fields, as the index gives them (the contour folded).
#[derive(Clone, Default, Debug)]
pub struct SettingIn {
    pub id: String,
    pub tune_id: String,
    pub meter: String,
    pub mode: String,
    pub abc: String,
    pub dance: String,
    pub contour: String,
    pub source: Option<String>,
}

/// A contour folded onto the 12 pitch classes, as values 0..11: every character of the
/// alphabet becomes its index modulo 12, any other is dropped (fold_contour_string).
pub fn fold(contour: &str) -> Vec<u8> {
    contour
        .chars()
        .filter_map(|c| if c.is_ascii() { ALPHABET.iter().position(|&q| q == c as u8) } else { None })
        .map(|i| (i % 12) as u8)
        .collect()
}

/// Strings many settings share (meters, modes, dances, sources), stored once.
#[derive(Default)]
struct Interned {
    strings: Vec<String>,
    at: HashMap<String, u32>,
}

impl Interned {
    fn get(&mut self, s: String) -> u32 {
        if let Some(&k) = self.at.get(&s) {
            return k;
        }
        let k = self.strings.len() as u32;
        self.at.insert(s.clone(), k);
        self.strings.push(s);
        k
    }
}

const NO_SOURCE: u32 = u32::MAX;

pub struct Index {
    // settings, in the order added
    /// setting ids, one block: setting i at id_start[i]..id_start[i+1]
    id_bytes: Vec<u8>,
    id_start: Vec<u32>,
    tune: Vec<u32>,
    /// meter, mode, dance, source (NO_SOURCE: none), interned
    meta: Vec<[u32; 4]>,
    interned: Interned,
    /// abc texts, one block (empty in the indexes Cadence loads)
    abc_bytes: Vec<u8>,
    abc_start: Vec<u32>,
    /// folded contours, values 0..11
    contours: Vec<Box<[u8]>>,
    // tunes
    tune_ids: Vec<String>,
    tune_by_id: HashMap<String, u32>,
    aliases: HashMap<String, Vec<String>>,
    // built by finish()
    /// false for a setting replaced by a later one of the same id (a JS object merge keeps the last)
    alive: Vec<bool>,
    live: Vec<u32>,
    tune_settings: Vec<Vec<u32>>,
    id_rank: Vec<u32>,
    tie_rank: Vec<u8>,
    postings: Postings,
    /// settings read in a loop (set_circular): their grams over the end, their alignment
    circular: bool,
    finished: bool,
}

/// The index's 4-grams, inverted: for each of the 12^4 codes (base 12, first symbol highest),
/// the settings holding it, ascending, each with its count — what FolkFriend's scan of every
/// setting's grams adds up, gathered per gram so that a query reads only the grams it has.
/// Settings as u16 differences from the previous one (0xFFFF: the next two are the setting,
/// high then low half), counts as u8 (255: see `big`). 4.4 million entries for TheSession:
/// 13 MB.
#[derive(Default)]
struct Postings {
    /// code c's differences at slot_head[c]..slot_head[c+1], its counts at
    /// entry_head[c]..entry_head[c+1]
    slot_head: Vec<u32>,
    entry_head: Vec<u32>,
    deltas: Vec<u16>,
    counts: Vec<u8>,
    /// exact counts of the entries whose u8 says 255
    big: HashMap<u32, u32>,
}

const CODES: usize = 12 * 12 * 12 * 12;
const ESCAPE: u16 = u16::MAX;

/// A query's parameters (FolkFriend's QueryEngine setters).
#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub num_repass: usize,
    pub extra: usize,
    pub min_query_length: usize,
}

impl Default for Params {
    fn default() -> Self {
        Params { num_repass: DEFAULT_REPASS, extra: DEFAULT_EXTRA, min_query_length: 20 }
    }
}

/// One result: a tune, by its best setting.
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub setting: u32,
    pub score: f32,
    pub transpose: u8,
    pub other_keys: Vec<(u32, u8, f32)>,
}

impl Default for Index {
    fn default() -> Self {
        Self::new()
    }
}

impl Index {
    pub fn new() -> Index {
        Index {
            id_bytes: Vec::new(),
            id_start: vec![0],
            tune: Vec::new(),
            meta: Vec::new(),
            interned: Interned::default(),
            abc_bytes: Vec::new(),
            abc_start: vec![0],
            contours: Vec::new(),
            tune_ids: Vec::new(),
            tune_by_id: HashMap::new(),
            aliases: HashMap::new(),
            alive: Vec::new(),
            live: Vec::new(),
            tune_settings: Vec::new(),
            id_rank: Vec::new(),
            tie_rank: Vec::new(),
            postings: Postings::default(),
            circular: false,
            finished: false,
        }
    }

    /// Settings held (a replaced one counted until `finish`).
    pub fn len(&self) -> usize {
        if self.finished { self.live.len() } else { self.tune.len() }
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn tune_of(&mut self, tune_id: &str) -> u32 {
        if let Some(&t) = self.tune_by_id.get(tune_id) {
            return t;
        }
        let t = self.tune_ids.len() as u32;
        self.tune_ids.push(tune_id.to_string());
        self.tune_by_id.insert(tune_id.to_string(), t);
        t
    }

    /// Adds a setting (a setting id seen before: the later one wins at `finish`, as a JS
    /// object merge).
    pub fn add(&mut self, s: SettingIn) {
        self.finished = false;
        let t = self.tune_of(&s.tune_id);
        self.id_bytes.extend_from_slice(s.id.as_bytes());
        self.id_start.push(self.id_bytes.len() as u32);
        self.tune.push(t);
        let source = match s.source {
            Some(src) => self.interned.get(src),
            None => NO_SOURCE,
        };
        let meta = [self.interned.get(s.meter), self.interned.get(s.mode), self.interned.get(s.dance), source];
        self.meta.push(meta);
        self.abc_bytes.extend_from_slice(s.abc.as_bytes());
        self.abc_start.push(self.abc_bytes.len() as u32);
        self.contours.push(fold(&s.contour).into_boxed_slice());
    }

    /// A tune's names (a tune named before: replaced, as a JS object merge).
    pub fn set_aliases(&mut self, tune_id: &str, names: Vec<String>) {
        self.aliases.insert(tune_id.to_string(), names);
    }

    /// Settings read in a loop from now on (the grams over their end are made by `finish`:
    /// changing it asks for `finish` again). Off: FolkFriend's search, bit for bit.
    pub fn set_circular(&mut self, on: bool) {
        if on != self.circular {
            self.circular = on;
            self.finished = false;
        }
    }

    /// The symbols the n-gram pass reads past a setting's end when read in a loop: the
    /// beginning the alignment reads there (LOOP_MIN), its grams counted again. Only the
    /// NGRAM - 1 grams over the end instead (2026-12-16, the same bench): the windows gained,
    /// not the detections (690 of 703 found, 14 false positives, against 692 and 10).
    /// Hardly any memory: a setting's opening grams are its own already, only their counts
    /// grow; the grams over the end are the only new entries.
    fn wrap(&self, len: usize) -> usize {
        if self.circular && len > 0 { LOOP_MIN } else { 0 }
    }

    pub fn contour(&self, i: u32) -> &[u8] {
        &self.contours[i as usize]
    }

    fn id_of(&self, i: usize) -> &[u8] {
        &self.id_bytes[self.id_start[i] as usize..self.id_start[i + 1] as usize]
    }

    /// Ranks, tune lists, inverted grams. `source_order`: the sources that win ties, first first.
    pub fn finish(&mut self, source_order: &[String]) {
        let n = self.tune.len();
        // setting ids in byte order (FolkFriend breaks n-gram ties by id, a String's Ord); of
        // equal ids, the last added is the one kept
        let mut order: Vec<u32> = (0..n as u32).collect();
        order.sort_unstable_by(|&x, &y| self.id_of(x as usize).cmp(self.id_of(y as usize)).then(x.cmp(&y)));
        self.alive = vec![true; n];
        for w in order.windows(2) {
            if self.id_of(w[0] as usize) == self.id_of(w[1] as usize) {
                self.alive[w[0] as usize] = false;
            }
        }
        self.id_rank = vec![0; n];
        for (r, &i) in order.iter().enumerate() {
            self.id_rank[i as usize] = r as u32;
        }
        self.live = (0..n as u32).filter(|&i| self.alive[i as usize]).collect();
        self.set_source_order(source_order);
        // a tune's settings: numeric ids (after the first colon) in numeric order, then the
        // others by string (QueryEngine::use_tune_index)
        let mut lists: Vec<Vec<u32>> = vec![Vec::new(); self.tune_ids.len()];
        for &i in &self.live {
            lists[self.tune[i as usize] as usize].push(i);
        }
        fn numeric_part(id: &str) -> Option<i64> {
            id.split_once(':').map_or(id, |(_, rest)| rest).parse::<i64>().ok()
        }
        for l in lists.iter_mut() {
            l.sort_by(|&a, &b| {
                let (a, b) = (self.setting_id(a), self.setting_id(b));
                match (numeric_part(a), numeric_part(b)) {
                    (Some(x), Some(y)) => x.cmp(&y).then_with(|| a.cmp(b)),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => a.cmp(b),
                }
            });
        }
        self.tune_settings = lists;
        self.build_postings();
        self.finished = true;
    }

    /// Every setting's place in the source order (QueryEngine::rank_sources).
    pub fn set_source_order(&mut self, order: &[String]) {
        let ranks: Vec<u8> = self
            .interned
            .strings
            .iter()
            .map(|s| order.iter().position(|o| o == s).unwrap_or(order.len()).min(u8::MAX as usize) as u8)
            .collect();
        let none = order.len().min(u8::MAX as usize) as u8;
        self.tie_rank = self.meta.iter().map(|m| if m[3] == NO_SOURCE { none } else { ranks[m[3] as usize] }).collect();
    }

    fn build_postings(&mut self) {
        // count per code, then fill: settings in ascending order, so each code's entries
        // ascend and a setting's repeats of a gram fall on its last entry
        let mut slots = vec![0u32; CODES];
        let mut entries = vec![0u32; CODES];
        let mut last = vec![u32::MAX; CODES];
        for &i in &self.live {
            let c = &self.contours[i as usize];
            let mut code = 0usize;
            // read in a loop: the last grams run over the end into the start
            for k in 0..c.len() + self.wrap(c.len()) {
                let v = c[k % c.len()];
                code = (code % 1728) * 12 + v as usize;
                if k >= NGRAM - 1 && last[code] != i {
                    let prev = if last[code] == u32::MAX { 0 } else { last[code] };
                    slots[code] += if i - prev >= ESCAPE as u32 { 3 } else { 1 };
                    entries[code] += 1;
                    last[code] = i;
                }
            }
        }
        let mut slot_head = vec![0u32; CODES + 1];
        let mut entry_head = vec![0u32; CODES + 1];
        for c in 0..CODES {
            slot_head[c + 1] = slot_head[c] + slots[c];
            entry_head[c + 1] = entry_head[c] + entries[c];
        }
        let mut deltas = vec![0u16; slot_head[CODES] as usize];
        let mut counts = vec![0u8; entry_head[CODES] as usize];
        let mut big: HashMap<u32, u32> = HashMap::new();
        // reuse the count arrays as fill positions
        slots.copy_from_slice(&slot_head[..CODES]);
        entries.copy_from_slice(&entry_head[..CODES]);
        last.iter_mut().for_each(|l| *l = u32::MAX);
        for &i in &self.live {
            let c = &self.contours[i as usize];
            let mut code = 0usize;
            // read in a loop: the last grams run over the end into the start
            for k in 0..c.len() + self.wrap(c.len()) {
                let v = c[k % c.len()];
                code = (code % 1728) * 12 + v as usize;
                if k < NGRAM - 1 {
                    continue;
                }
                if last[code] != i {
                    let prev = if last[code] == u32::MAX { 0 } else { last[code] };
                    let at = slots[code] as usize;
                    let d = i - prev;
                    if d >= ESCAPE as u32 {
                        deltas[at] = ESCAPE;
                        deltas[at + 1] = (i >> 16) as u16;
                        deltas[at + 2] = (i & 0xFFFF) as u16;
                        slots[code] += 3;
                    } else {
                        deltas[at] = d as u16;
                        slots[code] += 1;
                    }
                    counts[entries[code] as usize] = 1;
                    entries[code] += 1;
                    last[code] = i;
                } else {
                    let e = entries[code] - 1;
                    let cnt = &mut counts[e as usize];
                    if *cnt < 254 {
                        *cnt += 1;
                    } else if *cnt == 254 {
                        *cnt = 255;
                        big.insert(e, 255);
                    } else {
                        *big.get_mut(&e).unwrap() += 1;
                    }
                }
            }
        }
        self.postings = Postings { slot_head, entry_head, deltas, counts, big };
    }

    /// Calls f(setting, count) for every setting holding gram `code`.
    #[inline]
    fn for_postings(&self, code: usize, mut f: impl FnMut(usize, u32)) {
        let po = &self.postings;
        let mut j = po.slot_head[code] as usize;
        let mut s: u32 = 0;
        for e in po.entry_head[code] as usize..po.entry_head[code + 1] as usize {
            let d = po.deltas[j];
            if d == ESCAPE {
                s = (po.deltas[j + 1] as u32) << 16 | po.deltas[j + 2] as u32;
                j += 3;
            } else {
                s += d as u32;
                j += 1;
            }
            let c = po.counts[e];
            f(s as usize, if c == 255 { po.big[&(e as u32)] } else { c as u32 });
        }
    }

    pub fn has_tune(&self, tune_id: &str) -> bool {
        !self.settings_of(tune_id).is_empty()
    }

    pub fn tune_id(&self, t: u32) -> &str {
        &self.tune_ids[t as usize]
    }

    /// A tune's settings, FolkFriend's order (settings_from_tune_id); none for an unknown tune.
    pub fn settings_of(&self, tune_id: &str) -> &[u32] {
        match self.tune_by_id.get(tune_id) {
            Some(&t) if self.finished => &self.tune_settings[t as usize],
            _ => &[],
        }
    }

    pub fn aliases_of(&self, tune_id: &str) -> &[String] {
        self.aliases.get(tune_id).map(|v| v.as_slice()).unwrap_or(&[])
    }

    pub fn meter(&self, s: u32) -> &str {
        &self.interned.strings[self.meta[s as usize][0] as usize]
    }
    pub fn mode(&self, s: u32) -> &str {
        &self.interned.strings[self.meta[s as usize][1] as usize]
    }
    pub fn dance(&self, s: u32) -> &str {
        &self.interned.strings[self.meta[s as usize][2] as usize]
    }
    pub fn source(&self, s: u32) -> Option<&str> {
        let k = self.meta[s as usize][3];
        if k == NO_SOURCE { None } else { Some(&self.interned.strings[k as usize]) }
    }
    pub fn abc(&self, s: u32) -> &str {
        let i = s as usize;
        std::str::from_utf8(&self.abc_bytes[self.abc_start[i] as usize..self.abc_start[i + 1] as usize]).unwrap_or("")
    }

    // ── The query ───────────────────────────────────────────────────────────

    /// FolkFriend's run_contour_query with Cadence's configuration, over every setting
    /// (`subset` None) or the settings of the given tunes alone (the "shortlist": a mini
    /// index of those tunes, no source order). `weights`: one per query byte (nw::WEIGHT_ONE
    /// = 1.0), None = FolkFriend's unweighted score. At most `limit` tunes.
    pub fn query(&self, query: &[u8], weights: Option<&[i32]>, p: &Params, subset: Option<&[u32]>, rank_ties: bool, limit: usize) -> Vec<Record> {
        if !self.finished || query.len() < p.min_query_length {
            return Vec::new();
        }
        let rank_ties = rank_ties && subset.is_none();
        let first = self.first_pass(query, p, subset, rank_ties);
        if first.is_empty() {
            return Vec::new();
        }
        // the query in each key: byte b -> 'a' + ((b - 'a') mod 12 - r) mod 12, as values
        // (FolkFriend maps every byte so, pitch class or not)
        let keys: Vec<Vec<u8>> = (0..12u8)
            .map(|r| query.iter().map(|&b| ((b.wrapping_sub(b'a') % 12) + 12 - r) % 12).collect())
            .collect();
        let mut scores = vec![0f32; first.len()];
        match weights {
            None => {
                let nq = query.len();
                // read in a loop: at least a window's length past each setting's end
                let ext = if self.circular { LOOP_MIN.max(nq) } else { 0 };
                for r in 0..12u8 {
                    let key = &keys[r as usize];
                    let mut batch: Vec<usize> = Vec::new();
                    for (i, &(s, rr)) in first.iter().enumerate() {
                        if rr != r {
                            continue;
                        }
                        let c = self.contour(s);
                        if nq > 0 && if ext > 0 { !c.is_empty() } else { c.len() >= nq } {
                            batch.push(i);
                        } else {
                            scores[i] = nw::score(key, c);
                        }
                    }
                    if batch.is_empty() {
                        continue;
                    }
                    // by length, so that the lanes finish together
                    batch.sort_unstable_by_key(|&i| self.contour(first[i].0).len());
                    let bs: Vec<&[u8]> = batch.iter().map(|&i| self.contour(first[i].0)).collect();
                    let mut out = vec![0f32; bs.len()];
                    nw::score_batch(key, &bs, ext, &mut out);
                    for (k, &i) in batch.iter().enumerate() {
                        scores[i] = out[k];
                    }
                }
            }
            Some(w) => {
                let ext = if self.circular { LOOP_MIN.max(query.len()) } else { 0 };
                for (i, &(s, r)) in first.iter().enumerate() {
                    let c = self.contour(s);
                    // read in a loop: the contour followed by its beginning (research path only)
                    let looped: Vec<u8> = if ext > 0 && !c.is_empty() { (0..c.len() + ext).map(|k| c[k % c.len()]).collect() } else { c.to_vec() };
                    scores[i] = nw::score_weighted(&keys[r as usize], w, &looped);
                }
            }
        }
        // stable: equal scores keep the first pass's order (unless the source order says otherwise)
        let mut ranked: Vec<usize> = (0..first.len()).collect();
        ranked.sort_by(|&x, &y| {
            let by = scores[y].partial_cmp(&scores[x]).unwrap_or(std::cmp::Ordering::Equal);
            if !rank_ties {
                return by;
            }
            by.then_with(|| self.tie_rank[first[x].0 as usize].cmp(&self.tie_rank[first[y].0 as usize]))
        });
        let limit = limit.min(NUM_OUTPUT);
        let mut out: Vec<Record> = Vec::new();
        let mut seen: HashMap<u32, usize> = HashMap::new();
        for &i in &ranked {
            let (s, r) = first[i];
            let t = self.tune[s as usize];
            if seen.contains_key(&t) {
                continue;
            }
            seen.insert(t, out.len());
            out.push(Record { setting: s, score: scores[i], transpose: r, other_keys: Vec::new() });
            if out.len() >= limit {
                break;
            }
        }
        // the tune's other aligned (setting, key, score), best first
        for &i in &ranked {
            let (s, r) = first[i];
            if let Some(&k) = seen.get(&self.tune[s as usize]) {
                let rec = &mut out[k];
                if (rec.setting == s && rec.transpose == r) || rec.other_keys.len() >= OTHER_KEYS_MAX {
                    continue;
                }
                rec.other_keys.push((s, r, scores[i]));
            }
        }
        out
    }

    /// The n-gram pass: the written key's best `num_repass` settings (score down, then source
    /// when ranked, then id), then the best `extra` (setting, key != 0) pairs (same, then
    /// key) — heuristic::run_transcription_query_any_key. A query under 4 symbols or with a
    /// byte outside 'a'..'l': the written key alone, on its raw bytes.
    fn first_pass(&self, query: &[u8], p: &Params, subset: Option<&[u32]>, rank_ties: bool) -> Vec<(u32, u8)> {
        let members: &[u32] = subset.unwrap_or(&self.live);
        let pitch_classes = query.len() >= NGRAM && query.iter().all(|&b| b >= b'a' && b < b'a' + 12);
        // per setting, its 12 counts (r = 0 the written key); the other keys sparse
        let n = self.tune.len();
        let mut written: Vec<u32> = vec![0; n];
        let mut other: Vec<[u32; 11]> = Vec::new();
        let mut slot: Vec<u32> = vec![u32::MAX; if pitch_classes && p.extra > 0 { n } else { 0 }];
        if query.len() >= NGRAM {
            // (code, r, multiplicity): every query gram moved down r semitones
            let q: Vec<u8> = query.iter().map(|&b| b.wrapping_sub(b'a')).collect();
            let mut mult: HashMap<(usize, u8), u32> = HashMap::new();
            for i in 0..=q.len() - NGRAM {
                let g = &q[i..i + NGRAM];
                if g.iter().any(|&c| c >= 12) {
                    continue; // matches no folded setting
                }
                let keys = if pitch_classes { 12u8 } else { 1 };
                for r in 0..keys {
                    let code = g.iter().fold(0usize, |acc, &c| acc * 12 + ((c + 12 - r) % 12) as usize);
                    *mult.entry((code, r)).or_insert(0) += 1;
                }
            }
            let mut add = |s: usize, r: u8, v: u32| {
                if r == 0 {
                    written[s] += v;
                } else if p.extra > 0 {
                    let k = if slot[s] == u32::MAX {
                        slot[s] = other.len() as u32;
                        other.push([0; 11]);
                        other.len() - 1
                    } else {
                        slot[s] as usize
                    };
                    other[k][r as usize - 1] += v;
                }
            };
            match subset {
                // the whole index: the query's grams' postings
                None => {
                    for (&(code, r), &m) in &mult {
                        self.for_postings(code, |s, c| add(s, r, m * c));
                    }
                }
                // a few tunes (the shortlist): their contours rolled, as FolkFriend's scan
                Some(sub) => {
                    let mut at: Vec<u32> = vec![u32::MAX; CODES];
                    let mut lists: Vec<Vec<(u8, u32)>> = Vec::new();
                    for (&(code, r), &m) in &mult {
                        if at[code] == u32::MAX {
                            at[code] = lists.len() as u32;
                            lists.push(Vec::new());
                        }
                        lists[at[code] as usize].push((r, m));
                    }
                    for &s in sub {
                        let mut code = 0usize;
                        let c = self.contour(s);
                        for k in 0..c.len() + self.wrap(c.len()) {
                            let v = c[k % c.len()];
                            code = (code % 1728) * 12 + v as usize;
                            if k >= NGRAM - 1 && at[code] != u32::MAX {
                                for &(r, m) in &lists[at[code] as usize] {
                                    add(s as usize, r, m);
                                }
                            }
                        }
                    }
                }
            }
        } else if !query.is_empty() {
            // under 4 symbols: aho-corasick on the whole query, overlapping occurrences
            for &s in members {
                written[s as usize] = count_occurrences(&self.contour_bytes(s), query) as u32;
            }
        } else {
            // the empty pattern matches at every position, the end included
            for &s in members {
                written[s as usize] = self.contour(s).len() as u32 + 1;
            }
        }
        // the written key: best num_repass by (count down, source, id)
        let key = |s: u32| -> u64 {
            let tie = if rank_ties { self.tie_rank[s as usize] as u64 } else { 0 };
            ((written[s as usize] as u64) << 40) | ((255 - tie) << 32) | (u32::MAX - self.id_rank[s as usize]) as u64
        };
        let mut keyed: Vec<(u64, u32)> = members.iter().map(|&s| (key(s), s)).collect();
        if keyed.len() > p.num_repass {
            keyed.select_nth_unstable_by(p.num_repass, |a, b| b.0.cmp(&a.0));
            keyed.truncate(p.num_repass);
        }
        keyed.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        let mut out: Vec<(u32, u8)> = keyed.into_iter().map(|(_, s)| (s, 0)).collect();
        // the other keys: best `extra` pairs with a count, by (count down, source, id, key)
        if pitch_classes && p.extra > 0 && !other.is_empty() {
            let mut pairs: Vec<(u64, u8, u32)> = Vec::new();
            for &s in members {
                let k = slot[s as usize];
                if k == u32::MAX {
                    continue;
                }
                let tie = if rank_ties { self.tie_rank[s as usize] as u64 } else { 0 };
                for (j, &v) in other[k as usize].iter().enumerate() {
                    if v > 0 {
                        let r = j as u8 + 1;
                        // within a setting, the smaller key first: (id, r) ascending
                        pairs.push((((v as u64) << 40) | ((255 - tie) << 32) | (u32::MAX - self.id_rank[s as usize]) as u64, 11 - r, s));
                    }
                }
            }
            let cmp = |a: &(u64, u8, u32), b: &(u64, u8, u32)| b.0.cmp(&a.0).then(b.1.cmp(&a.1));
            if pairs.len() > p.extra {
                pairs.select_nth_unstable_by(p.extra, cmp);
                pairs.truncate(p.extra);
            }
            pairs.sort_unstable_by(cmp);
            out.extend(pairs.into_iter().map(|(_, rk, s)| (s, 11 - rk)));
        }
        out
    }

    /// The setting's folded contour as FolkFriend holds it ('a'..'l').
    pub fn contour_bytes(&self, s: u32) -> Vec<u8> {
        self.contour(s).iter().map(|&v| b'a' + v).collect()
    }

    pub fn setting_id(&self, s: u32) -> &str {
        std::str::from_utf8(self.id_of(s as usize)).unwrap_or("")
    }
    pub fn setting_tune(&self, s: u32) -> u32 {
        self.tune[s as usize]
    }

    /// The settings of these tunes (unknown ones left out), each once.
    pub fn subset_of(&self, tune_ids: &[String]) -> Vec<u32> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for t in tune_ids {
            if let Some(&k) = self.tune_by_id.get(t.as_str()) {
                if seen.insert(k) && self.finished {
                    out.extend_from_slice(&self.tune_settings[k as usize]);
                }
            }
        }
        out
    }
}

/// Overlapping occurrences of `pat` (non-empty) in `text`.
fn count_occurrences(text: &[u8], pat: &[u8]) -> usize {
    if pat.len() > text.len() {
        return 0;
    }
    (0..=text.len() - pat.len()).filter(|&i| &text[i..i + pat.len()] == pat).count()
}

#[cfg(test)]
mod tests;
