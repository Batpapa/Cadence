// abccontour — the order the notes are played in, read the way abcjs reads repeats (abcjs 6.7.0 src/synth/repeats.js
// with Cadence's patch, patches/abcjs+6.7.0.patch: implicit starts of parts that left their |: out). abcjs: Copyright
// (c) Paul Rosen and Gregory Dyke, MIT licence. abc2midi's own repeats (its fixreps, and the repeat signs of its
// writetrack) are not used: every voice is laid out in this order before it is played (genmidi.rs writetrack).
//
// Two departures from abcjs, both where abcjs drops written music:
//  - after the last repeat sign, abcjs adds a last section only when TWO elements or more follow it (`index+1 <
//    lastElement`): one note written after the last :| is never played. Here: any note after it is played.
//  - abcjs takes an index 0 as "unset" (`!common.end`); here an index is an index.

use crate::abc::*;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    StartRepeat,
    EndRepeat,
    StartEnding,
    ImplicitStart(bool), // after: true = after an end repeat, false = after a section end (|| |] [|)
}

#[derive(Clone, Debug)]
struct Section {
    kind: Kind,
    index: i32,
    endings: Vec<i32>,
}

#[derive(Clone, Copy, Debug)]
struct Span {
    start: i32,
    end: Option<i32>, // None: undefined in JavaScript
}

#[derive(Clone, Debug)]
struct Instr {
    common: Span,
    endings: Option<Vec<Option<Span>>>, // a sparse JavaScript array (index = ending number)
}

/// abcjs startEndingNumbers()
fn ending_numbers(s: &[u8]) -> Vec<i32> {
    let st = String::from_utf8_lossy(s);
    let parse_int = |t: &str| -> i32 {
        let t = t.trim_start();
        let d: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
        d.parse::<i64>().map(|v| v.min(i32::MAX as i64) as i32).unwrap_or(0)
    };
    let mut nums = Vec::new();
    if st.find(',').map_or(false, |i| i > 0) {
        for e in st.split(',') {
            let n = parse_int(e);
            if n > 0 {
                nums.push(n);
            }
        }
    } else if st.find('-').map_or(false, |i| i > 0) {
        let mut it = st.split('-');
        let se = parse_int(it.next().unwrap_or(""));
        let ee = parse_int(it.next().unwrap_or(""));
        let mut i = se;
        while i <= ee && nums.len() < 64 {
            nums.push(i);
            i += 1;
        }
    } else {
        let n = parse_int(&st);
        if n > 0 {
            nums.push(n);
        }
    }
    nums
}

#[inline]
fn falsy(v: Option<i32>) -> bool {
    v.is_none()
}

impl Abc {
    /// The bar type abcjs would give a bar feature: 0 thin, 1 section end (|| |] [|), 2 |:, 3 :|, 4 ::.
    fn abcjs_bar_type(&self, j: i32) -> Option<u8> {
        let f = self.f(j);
        let orig = if self.fpit(j) >= 100 { self.fpit(j) - 100 } else { f };
        match f {
            SINGLE_BAR | DOUBLE_BAR | BAR_REP | REP_BAR | DOUBLE_REP => Some(match orig {
                DOUBLE_BAR | THIN_THICK | THICK_THIN => 1,
                BAR_REP => 2,
                REP_BAR => 3,
                DOUBLE_REP => 4,
                _ => 0,
            }),
            _ => None,
        }
    }

    fn ending_list(&self, j: i32) -> Vec<i32> {
        let d = self.fd(j);
        if d != 0 {
            return if d > 0 { vec![d] } else { vec![] };
        }
        match self.atext.get(self.fpit(j) as usize) {
            Some(t) => ending_numbers(t),
            None => vec![],
        }
    }

    #[inline]
    fn playable(f: i32) -> bool {
        f == NOTE || f == TNOTE || f == REST || f == CHORDON
    }

    /// The features of one voice (VOICE features left out), then the order abcjs plays them in.
    pub fn abcjs_order(&self, voice: i32) -> Vec<i32> {
        let mut elems: Vec<i32> = Vec::new();
        let mut cur = 1;
        for j in 0..self.notes {
            let f = self.f(j);
            if f == VOICE {
                cur = self.fpit(j);
                continue;
            }
            if cur == voice {
                elems.push(j);
            }
        }
        let n = elems.len();
        // bars and their endings: an ending ([1, |2, :|2…) belongs to the bar just before it when no note comes
        // between; otherwise it is a bar of its own
        let mut bars: Vec<(i32, u8, Option<Vec<i32>>)> = Vec::new();
        let mut i = 0;
        while i < n {
            let j = elems[i];
            let bt = self.abcjs_bar_type(j);
            let f = self.f(j);
            if bt.is_none() && f != PLAY_ON_REP {
                i += 1;
                continue;
            }
            let bt = bt.unwrap_or(0);
            let mut endings: Option<Vec<i32>> = None;
            if f == PLAY_ON_REP {
                endings = Some(self.ending_list(j));
            } else {
                // look ahead for an ending of this bar
                let mut k = i + 1;
                while k < n {
                    let fk = self.f(elems[k]);
                    if fk == PLAY_ON_REP {
                        endings = Some(self.ending_list(elems[k]));
                        break;
                    }
                    if Self::playable(fk) || self.abcjs_bar_type(elems[k]).is_some() {
                        break;
                    }
                    k += 1;
                }
                if endings.is_some() {
                    // the PLAY_ON_REP at k is taken: skip it when met
                    bars.push((i as i32, bt, endings));
                    i = k + 1;
                    continue;
                }
            }
            bars.push((i as i32, bt, endings));
            i += 1;
        }
        // an unclosed |: repaired where its section has one possible end
        let virtual_end = self.repair_open_repeats(&mut bars, &elems);
        let mut sections = vec![Section { kind: Kind::StartRepeat, index: -1, endings: vec![] }];
        let mut implicit: Vec<(i32, bool)> = Vec::new();
        let mut repeat_open = true;
        for (idx, bt, endings) in bars {
            self.add_bar(&mut sections, &mut implicit, &mut repeat_open, idx, bt, endings);
        }
        if virtual_end {
            // a :| after the last element (the tune ends without a bar)
            self.add_bar(&mut sections, &mut implicit, &mut repeat_open, n as i32 - 1, 3, None);
        }
        Self::add_implicit_starts(&mut sections, &implicit);
        let order = self.resolve(&sections, &elems);
        order.into_iter().map(|k| elems[k as usize]).collect()
    }

    /// The repair of an unclosed |: (the user, 17-12: a |: only makes sense if it repeats). Its section ends at the
    /// next |: (abc2midi's "Assuming repeat") or at the end of the tune, when nothing closes it before (:|, ::, an
    /// ending). A || (|], [|) with notes after it before that point makes the end ambiguous (the || or further): left
    /// as written; a || just before the next |: or at the very end is that same end. The end gets an end repeat (|:
    /// becomes ::, || becomes :|). Returns whether a :| is to be added after the last element (no bar there).
    fn repair_open_repeats(&self, bars: &mut Vec<(i32, u8, Option<Vec<i32>>)>, elems: &[i32]) -> bool {
        let n = elems.len() as i32;
        let notes_between = |a: i32, b: i32| (a + 1..b).any(|k| k >= 0 && k < n && Self::playable(self.f(elems[k as usize])));
        let mut virtual_end = false;
        let written: Vec<u8> = bars.iter().map(|x| x.1).collect();
        let mut b = 0;
        while b < bars.len() {
            if written[b] != 2 {
                b += 1;
                continue;
            }
            let mut first_section_end: Option<usize> = None;
            let mut decided = false;
            let mut k = b + 1;
            while k < bars.len() {
                let (idx, _, ref e) = bars[k];
                let bt = written[k];
                if bt == 3 || bt == 4 || e.is_some() {
                    decided = true; // closed (or its endings imply the repeat)
                    break;
                }
                if bt == 2 {
                    // the next |: : the end, unless a || with notes after it came before
                    match first_section_end {
                        Some(s) if notes_between(bars[s].0, idx) => {}
                        Some(s) => bars[s].1 = 3,
                        None => bars[k].1 = 4,
                    }
                    decided = true;
                    break;
                }
                if bt == 1 && first_section_end.is_none() {
                    first_section_end = Some(k);
                }
                k += 1;
            }
            if !decided {
                // the end of the tune
                match first_section_end {
                    Some(s) if notes_between(bars[s].0, n) => {}
                    Some(s) => bars[s].1 = 3,
                    None => {
                        // the last bar if no note follows it, else after the last element
                        let last = bars.len() - 1;
                        if last > b && bars[last].1 == 0 && !notes_between(bars[last].0, n) {
                            bars[last].1 = 3;
                        } else {
                            virtual_end = true;
                        }
                    }
                }
            }
            b += 1;
        }
        virtual_end
    }

    #[allow(clippy::too_many_arguments)]
    fn add_bar(&self, sections: &mut Vec<Section>, implicit: &mut Vec<(i32, bool)>, repeat_open: &mut bool, idx: i32, bt: u8, endings: Option<Vec<i32>>) {
        let is_start = bt == 2 || bt == 4;
        let is_end = bt == 3 || bt == 4;
        let is_section_end = bt == 1;
        if is_end {
            if let Some(last) = sections.last() {
                if last.kind == Kind::EndRepeat {
                    let li = last.index;
                    sections.push(Section { kind: Kind::StartRepeat, index: li, endings: vec![] });
                }
            }
            sections.push(Section { kind: Kind::EndRepeat, index: idx, endings: vec![] });
        }
        if let Some(e) = endings {
            sections.push(Section { kind: Kind::StartEnding, index: idx, endings: e });
        }
        if is_start {
            sections.push(Section { kind: Kind::StartRepeat, index: idx, endings: vec![] });
        }
        if is_end && !is_start {
            *repeat_open = false;
            implicit.push((idx, true));
        } else if is_start {
            *repeat_open = true;
        } else if is_section_end && !*repeat_open {
            implicit.push((idx, false));
        }
    }

    /// Cadence's patch: a part that ends with :| or its own endings but never opened with |: starts at the last
    /// section end since the previous :|, or right after that :|.
    fn add_implicit_starts(sections: &mut Vec<Section>, implicit: &[(i32, bool)]) {
        if implicit.is_empty() {
            return;
        }
        let mut merged: Vec<Section> = Vec::new();
        let mut s = 0;
        for &(idx, after_end) in implicit {
            while s < sections.len() && sections[s].index <= idx {
                merged.push(sections[s].clone());
                s += 1;
            }
            merged.push(Section { kind: Kind::ImplicitStart(after_end), index: idx, endings: vec![] });
        }
        while s < sections.len() {
            merged.push(sections[s].clone());
            s += 1;
        }
        let mut out: Vec<Section> = Vec::new();
        let mut last_start = -1;
        for j in 0..merged.len() {
            let section = &merged[j];
            let after_end = match section.kind {
                Kind::ImplicitStart(a) => a,
                _ => {
                    if section.kind == Kind::StartRepeat {
                        last_start = last_start.max(section.index);
                    }
                    out.push(section.clone());
                    continue;
                }
            };
            let mut next: Option<&Section> = None;
            for m in merged.iter().skip(j + 1) {
                if matches!(m.kind, Kind::ImplicitStart(_)) {
                    break;
                }
                next = Some(m);
                break;
            }
            let next = match next {
                Some(x) => x,
                None => continue,
            };
            if section.index <= last_start {
                continue;
            }
            let opens = if !after_end {
                next.kind == Kind::EndRepeat || next.kind == Kind::StartEnding
            } else {
                next.kind == Kind::StartEnding
            };
            if opens {
                out.push(Section { kind: Kind::StartRepeat, index: section.index, endings: vec![] });
                last_start = section.index;
            }
        }
        *sections = out;
    }

    /// resolveRepeats(): the sections to the list of element positions played.
    fn resolve(&self, sections0: &[Section], elems: &[i32]) -> Vec<i32> {
        let mut sections = sections0.to_vec();
        let last_element = elems.len() as i32 - 1;
        // a last section after the last repeat sign — when any note follows it (abcjs: when two elements do)
        let last = sections.last().unwrap().clone();
        if last.kind != Kind::StartRepeat {
            let from = (last.index + 1).max(0) as usize;
            if elems.iter().skip(from).any(|&j| Self::playable(self.f(j))) && last.index + 1 <= last_element {
                sections.push(Section { kind: Kind::StartRepeat, index: last.index + 1, endings: vec![] });
            }
        }
        if sections.len() < 2 {
            return (0..elems.len() as i32).collect();
        }
        let mut instrs: Vec<Instr> = Vec::new();
        let mut cur: Option<Instr> = None;
        for i in 0..sections.len() {
            let section = &sections[i];
            match section.kind {
                Kind::StartRepeat => {
                    if let Some(c) = cur.as_mut() {
                        if falsy(c.common.end) {
                            c.common.end = Some(section.index);
                        }
                        if let Some(es) = c.endings.as_mut() {
                            for e in es.iter_mut().flatten() {
                                if falsy(e.end) && e.start != section.index {
                                    e.end = Some(section.index);
                                }
                            }
                        }
                        if sections[i - 1].kind == Kind::EndRepeat {
                            if let Some(es) = c.endings.as_mut() {
                                if !es.is_empty() {
                                    es.push(Some(Span { start: -1, end: Some(-1) }));
                                }
                            }
                        }
                        instrs.push(c.clone());
                    }
                    if let Some(c) = cur.as_ref() {
                        // a gap between the last part used and this start: played once
                        let mut last_used = c.common.end; // None = NaN
                        if let Some(es) = c.endings.as_ref() {
                            for e in es.iter().flatten() {
                                last_used = match (last_used, e.end) {
                                    (Some(a), Some(b)) => Some(a.max(b)),
                                    _ => None,
                                };
                            }
                        }
                        if let Some(lu) = last_used {
                            if lu < section.index - 1 {
                                instrs.push(Instr { common: Span { start: lu + 1, end: Some(section.index) }, endings: None });
                            }
                        }
                    }
                    cur = Some(Instr { common: Span { start: section.index, end: None }, endings: None });
                }
                Kind::StartEnding => {
                    if let Some(c) = cur.as_mut() {
                        if falsy(c.common.end) {
                            c.common.end = Some(section.index);
                        }
                        let es = c.endings.get_or_insert_with(Vec::new);
                        for &num in &section.endings {
                            let k = num as usize;
                            if k > 4096 {
                                continue;
                            }
                            if es.len() <= k {
                                es.resize(k + 1, None);
                            }
                            es[k] = Some(Span { start: section.index + 1, end: None });
                        }
                    }
                }
                Kind::EndRepeat => {
                    if let Some(c) = cur.as_mut() {
                        let es = c.endings.get_or_insert_with(Vec::new);
                        for e in es.iter_mut().flatten() {
                            if falsy(e.end) {
                                e.end = Some(section.index);
                            }
                        }
                        if falsy(c.common.end) {
                            c.common.end = Some(section.index);
                        }
                    }
                }
                Kind::ImplicitStart(_) => {}
            }
        }
        if let Some(mut c) = cur {
            if falsy(c.common.end) {
                c.common.end = Some(last_element);
            }
            if let Some(es) = c.endings.as_mut() {
                for e in es.iter_mut().flatten() {
                    if falsy(e.end) {
                        e.end = Some(last_element);
                    }
                }
            }
            instrs.push(c);
        }
        let mut out: Vec<i32> = Vec::new();
        let dup = |out: &mut Vec<i32>, start: i32, end: Option<i32>| {
            let end = match end {
                Some(e) => e,
                None => return,
            };
            let s = start.max(0);
            let mut i = s;
            while i <= end && i <= last_element {
                out.push(i);
                i += 1;
            }
        };
        for ins in &instrs {
            match &ins.endings {
                None => dup(&mut out, ins.common.start, ins.common.end),
                Some(es) if es.is_empty() => {
                    dup(&mut out, ins.common.start, ins.common.end);
                    dup(&mut out, ins.common.start, ins.common.end);
                }
                Some(es) => {
                    for e in es.iter().flatten() {
                        dup(&mut out, ins.common.start, ins.common.end);
                        if e.start > 0 {
                            dup(&mut out, e.start, e.end);
                        }
                    }
                }
            }
        }
        out
    }
}
