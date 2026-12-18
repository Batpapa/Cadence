// abccontour — port of abcMIDI's store.c (abc2midi 4.84, github.com/sshlien/abcmidi), the parts that decide the
// notes. abcMIDI: Copyright (C) 1999 James Allwright, Seymour Shlien and contributors; GPL-2.0-or-later. This file is
// a derivative work distributed under the GNU General Public License, version 2 or (at your option) any later
// version.
//
// What is left out cannot change a note: guitar chords (-NGUI), lyrics output, velocities, MIDI meta events, drums,
// drones, the Barfly stress model, temperaments other than the normal one.

use crate::abc::*;
use crate::parse::{at, cstr, readnump, readsnumf, readstr, skipspace, KeyInfo, VoiceParams};

impl Abc {
    // ------------------------------------------------------------------ the feature arrays
    fn autoextend(&mut self) {
        let newlimit = (self.maxnotes * 2) as usize;
        for arr in [&mut self.ft, &mut self.fp, &mut self.fnum, &mut self.fden, &mut self.fpl, &mut self.forn] {
            arr.resize(newlimit, 0);
        }
        self.maxnotes = newlimit as i32;
    }

    pub fn addfeature(&mut self, f: i32, p: i32, n: i32, d: i32) {
        let i = self.notes as usize;
        self.ft[i] = f;
        self.fp[i] = p;
        self.fnum[i] = n;
        self.fden[i] = d;
        self.forn[i] = ORN_NONE;
        if f == NOTE || f == REST || f == CHORDOFF {
            let (mut a, mut b) = (n, d);
            reduce(&mut a, &mut b, &mut self.trapped);
            self.fnum[i] = a;
            self.fden[i] = b;
        }
        self.notes += 1;
        if self.notes >= self.maxnotes {
            self.autoextend();
        }
    }

    pub fn insertfeature(&mut self, f: i32, p: i32, n: i32, d: i32, loc: i32) {
        self.notes += 1;
        if self.notes >= self.maxnotes {
            self.autoextend();
        }
        let mut i = self.notes;
        while i > loc {
            let (a, b) = (i as usize, (i - 1) as usize);
            self.ft[a] = self.ft[b];
            self.fp[a] = self.fp[b];
            self.fpl[a] = self.fpl[b];
            self.forn[a] = self.forn[b];
            self.fnum[a] = self.fnum[b];
            self.fden[a] = self.fden[b];
            i -= 1;
        }
        let l = loc as usize;
        self.ft[l] = f;
        self.fp[l] = p;
        self.fnum[l] = n;
        self.fden[l] = d;
        self.fpl[l] = 0;
        self.forn[l] = ORN_NONE;
    }

    fn removefeature(&mut self, loc: i32) {
        let mut i = loc;
        while i < self.notes {
            let (a, b) = (i as usize, (i + 1) as usize);
            self.ft[a] = self.ft[b];
            self.fp[a] = self.fp[b];
            self.fnum[a] = self.fnum[b];
            self.fden[a] = self.fden[b];
            self.fpl[a] = self.fpl[b];
            self.forn[a] = self.forn[b];
            i += 1;
        }
        self.notes -= 1;
    }

    fn removefeatures(&mut self, from: i32, to: i32) {
        let offset = to - from + 1;
        let mut i = from;
        let len = self.ft.len() as i32;
        while i < self.notes {
            let a = i as usize;
            let src = i + offset;
            let g = |v: &Vec<i32>| if src >= 0 && src < len { v[src as usize] } else { 0 };
            let (x1, x2, x3, x4, x5, x6) = (g(&self.ft), g(&self.fp), g(&self.fnum), g(&self.fden), g(&self.fpl), g(&self.forn));
            self.ft[a] = x1;
            self.fp[a] = x2;
            self.fnum[a] = x3;
            self.fden[a] = x4;
            self.fpl[a] = x5;
            self.forn[a] = x6;
            i += 1;
        }
        self.notes -= offset;
    }

    fn interchange_features(&mut self, l1: i32, l2: i32) {
        let (a, b) = (l1 as usize, l2 as usize);
        if b >= self.ft.len() {
            return;
        }
        self.ft.swap(a, b);
        self.fp.swap(a, b);
        self.fnum.swap(a, b);
        self.fden.swap(a, b);
        self.fpl.swap(a, b);
        self.forn.swap(a, b);
    }

    fn textfeature(&mut self, ty: i32, s: &[u8]) {
        self.atext.push(s.to_vec());
        let n = self.atext.len() as i32 - 1;
        self.addfeature(ty, n, 0, 0);
    }

    // ------------------------------------------------------------------ voices
    fn newvoice(&mut self, n: i32) -> usize {
        let g = &self.global;
        let mut s = VoiceCtx::blank();
        self.voicecount += 1;
        s.voiceno = n;
        s.indexno = self.voicecount;
        s.topvoiceno = n;
        s.topindexno = self.voicecount;
        s.default_length = g.default_length;
        s.active_meter_num = self.time_num;
        s.active_meter_denom = self.time_denom;
        self.mtime_num = self.time_num;
        self.mtime_denom = self.time_denom;
        s.lastbarloc = -1;
        s.laststart = -1;
        s.lastend = -1;
        s.thisstart = -1;
        s.thisend = -1;
        s.brokenpending = -1;
        s.tosplitno = -1;
        s.fromsplitno = -1;
        s.basemap = g.basemap;
        s.basemul = g.basemul;
        s.basemic = g.basemic;
        s.workmap = g.workmap;
        s.workmul = g.workmul;
        s.workmic = g.workmic;
        s.mic_live = g.mic_live;
        s.keyset = g.keyset;
        s.octaveshift = g.octaveshift;
        s.midichannel = -1;
        self.voices.push(s);
        self.voices.len() - 1
    }

    pub fn getvoicecontext(&mut self, n: i32) -> usize {
        let mut p = self.head;
        let mut q: Option<usize> = None;
        while let Some(i) = p {
            if self.voices[i].voiceno == n {
                break;
            }
            q = p;
            p = self.voices[i].next;
        }
        let idx = match p {
            Some(i) => i,
            None => {
                let i = self.newvoice(n);
                if let Some(qq) = q {
                    self.voices[qq].next = Some(i);
                }
                i
            }
        };
        if self.head.is_none() {
            self.head = Some(idx);
        }
        if self.voices[idx].keyset == 0 && self.global.keyset != 0 {
            let g = self.global.clone();
            let p = &mut self.voices[idx];
            p.keyset = 1;
            p.basemap = g.basemap;
            p.basemul = g.basemul;
            p.workmap = g.workmap;
            p.workmul = g.workmul;
        }
        self.mtime_num = self.voices[idx].active_meter_num;
        self.mtime_denom = self.voices[idx].active_meter_denom;
        idx
    }

    fn meter_voice_update(&mut self, n: i32, m: i32) {
        let mut p = self.head;
        while let Some(i) = p {
            self.voices[i].active_meter_num = n;
            self.voices[i].active_meter_denom = m;
            p = self.voices[i].next;
        }
    }

    fn copymap_voice(v: &mut VoiceCtx) {
        for i in 0..7 {
            for j in 0..10 {
                v.workmap[i][j] = v.basemap[i];
                v.workmul[i][j] = v.basemul[i];
            }
        }
        let base_mic = v.basemic.iter().any(|m| m.num != 0 || m.denom != 0);
        if v.mic_live || base_mic {
            for i in 0..7 {
                for j in 0..10 {
                    v.workmic[i][j] = v.basemic[i];
                }
            }
        }
        v.mic_live = base_mic;
    }
    fn copymap(&mut self) {
        if let Some(i) = self.v {
            Self::copymap_voice(&mut self.voices[i]);
        }
    }

    fn setmap(sf: i32, map: &mut [u8; 7], mult: &mut [u8; 7]) {
        for j in 0..7 {
            map[j] = b'=';
            mult[j] = 1;
        }
        let idx = |c: u8| (c - b'a') as usize;
        if sf >= 1 { map[idx(b'f')] = b'^'; }
        if sf >= 2 { map[idx(b'c')] = b'^'; }
        if sf >= 3 { map[idx(b'g')] = b'^'; }
        if sf >= 4 { map[idx(b'd')] = b'^'; }
        if sf >= 5 { map[idx(b'a')] = b'^'; }
        if sf >= 6 { map[idx(b'e')] = b'^'; }
        if sf >= 7 { map[idx(b'b')] = b'^'; }
        if sf <= -1 { map[idx(b'b')] = b'_'; }
        if sf <= -2 { map[idx(b'e')] = b'_'; }
        if sf <= -3 { map[idx(b'a')] = b'_'; }
        if sf <= -4 { map[idx(b'd')] = b'_'; }
        if sf <= -5 { map[idx(b'g')] = b'_'; }
        if sf <= -6 { map[idx(b'c')] = b'_'; }
        if sf <= -7 { map[idx(b'f')] = b'_'; }
    }

    fn altermap(v: &mut VoiceCtx, ki: &KeyInfo) {
        for i in 0..7 {
            if ki.modmap[i] != b' ' {
                v.basemap[i] = ki.modmap[i];
                v.basemul[i] = ki.modmul[i] as u8;
                v.basemic[i] = ki.modmic[i];
            }
        }
    }

    // ------------------------------------------------------------------ split voices (voice overlays, &)
    fn locate_voice(&self, start: i32, indexno: i32) -> i32 {
        let mut j = start;
        while j < self.notes {
            if self.f(j) == VOICE && self.fpit(j) == indexno {
                return j;
            }
            j += 1;
        }
        j
    }

    fn sync_voice(&mut self, vv: usize, sync_to: i32, ignorecurrentbar: bool) {
        let voiceno = self.voices[vv].topvoiceno;
        let indexno = self.voices[vv].topindexno;
        let mut snum = 0;
        let mut sdenom = 1;
        let mut j = self.voices[vv].last_resync_point;
        if voiceno != 1 || j > 2 {
            j = self.locate_voice(j, indexno);
        } else {
            j += 1;
        }
        let maxnotes = if ignorecurrentbar { sync_to } else { self.notes - 1 };
        let mut insidechord = 0;
        while j <= maxnotes {
            match self.f(j) {
                VOICE => {
                    if self.fpit(j) != indexno {
                        j = self.locate_voice(j, indexno);
                    }
                }
                CHORDON => insidechord = 1,
                CHORDOFF | CHORDOFFEX => insidechord = 0,
                SINGLE_BAR | DOUBLE_BAR | BAR_REP | REP_BAR | DOUBLE_REP => {
                    if snum > 0 {
                        self.addfeature(REST, 0, snum, sdenom);
                        snum = 0;
                        sdenom = 1;
                    }
                    let (f, d) = (self.f(j), self.fd(j));
                    self.addfeature(f, 0, 0, d);
                }
                PLAY_ON_REP => {
                    let prev = self.f(j - 1);
                    if prev == SINGLE_BAR || prev == REP_BAR || prev == VOICE {
                        let d = self.fd(j);
                        self.addfeature(PLAY_ON_REP, 0, 0, d);
                    }
                }
                DYNAMIC => {
                    let t = self.atext.get(self.fpit(j) as usize).cloned().unwrap_or_default();
                    let mut p = 0;
                    skipspace(&t, &mut p);
                    if readstr(&t, &mut p, 40) == b"program" {
                        self.textfeature(DYNAMIC, &t);
                    }
                }
                CHANNEL => {
                    let p = self.fpit(j);
                    self.addfeature(CHANNEL, p, 0, 0);
                }
                TIME | SETTRIM => {
                    let (f, p, n, d) = (self.f(j), self.fpit(j), self.fn_(j), self.fd(j));
                    self.addfeature(f, p, n, d);
                }
                GRACEON => self.gracenotes = 1,
                GRACEOFF => self.gracenotes = 0,
                NOTE | TNOTE | REST => {
                    if insidechord < 2 && self.gracenotes == 0 {
                        let (n, d) = (self.fn_(j), self.fd(j));
                        addfract(&mut snum, &mut sdenom, n, d, &mut self.trapped);
                    }
                    if insidechord != 0 {
                        insidechord += 1;
                    }
                }
                _ => {}
            }
            j += 1;
        }
        self.voices[vv].last_resync_point = self.notes - 1;
    }

    fn search_backwards_for_last_bar_line(&self, from: i32) -> i32 {
        let mut j = from;
        while j > 0 {
            let f = self.f(j);
            if f == SINGLE_BAR || f == DOUBLE_BAR || f == BAR_REP || f == REP_BAR || f == PLAY_ON_REP || f == DOUBLE_REP {
                break;
            }
            j -= 1;
        }
        j
    }

    pub fn event_stop_extended_overlay(&mut self) {
        self.extended_overlay_running = 0;
        if self.v.is_some() && (self.vr().fromsplitno != -1 || self.splitdepth > 0) {
            self.recurse_back_to_original_voice();
        }
    }

    pub fn event_split_voice(&mut self) {
        if self.v.is_none() {
            return;
        }
        if self.voicesused == 0 {
            self.insertfeature(VOICE, 1, 0, 0, self.v1index + 1);
        }
        self.voicesused = 1;
        let mut splitno = self.vr().tosplitno;
        self.zerobar();
        let notes = self.notes;
        self.vv().lastbarloc = notes;
        let cur = self.vr().clone();
        let (voiceno, topvoiceno, topindexno) = (cur.voiceno, cur.topvoiceno, cur.topindexno);
        let (octaveshift, default_length, midichannel) = (cur.octaveshift, cur.default_length, cur.midichannel);
        if topvoiceno == voiceno {
            self.sync_to = self.search_backwards_for_last_bar_line(self.notes - 1);
        }
        self.addfeature(SINGLE_BAR, 0, 0, 0);
        if splitno == -1 {
            splitno = 32 + self.numsplits;
            self.numsplits += 1;
            self.vv().tosplitno = splitno;
        }
        let (abasemap, abasemul) = (cur.basemap, cur.basemul);
        let nv = self.getvoicecontext(splitno);
        self.v = Some(nv);
        {
            let v = self.vv();
            v.basemap = abasemap;
            v.basemul = abasemul;
        }
        self.copymap();
        self.vv().default_length = default_length;
        self.splitdepth += 1;
        let ix = self.vr().indexno;
        self.addfeature(VOICE, ix, 0, 0);
        if self.vr().fromsplitno == -1 {
            let v = self.vv();
            v.fromsplitno = voiceno;
            v.topvoiceno = topvoiceno;
            v.topindexno = topindexno;
            v.octaveshift = octaveshift;
            v.default_length = default_length;
        }
        self.vv().midichannel = midichannel;
        if self.extended_overlay_running != 0 {
            let e = self.extended_overlay_running;
            self.sync_voice(nv, e, true);
        } else {
            let s = self.sync_to;
            self.sync_voice(nv, s, true);
        }
    }

    fn recurse_back_to_original_voice(&mut self) {
        let mut previous_voice = self.vr().fromsplitno;
        while previous_voice > -1 && self.splitdepth > 0 {
            let i = self.getvoicecontext(previous_voice);
            self.v = Some(i);
            previous_voice = self.vr().fromsplitno;
            self.splitdepth -= 1;
        }
        let ix = self.vr().indexno;
        self.addfeature(VOICE, ix, 0, 0);
        self.copymap();
    }

    fn complete_all_split_voices(&mut self) {
        let mut cur = self.head;
        while let Some(i) = cur {
            self.v = Some(i);
            let splitno = self.voices[i].tosplitno;
            if splitno > -1 {
                let p = self.getvoicecontext(splitno);
                let ix = self.voices[p].indexno;
                self.addfeature(VOICE, ix, 0, 0);
                self.sync_voice(p, 0, false);
                if self.bar_num > 0 {
                    let (n, d) = (4 * self.bar_num, self.bar_denom);
                    self.addfeature(REST, 0, n, d);
                }
            }
            cur = self.voices[i].next;
        }
        self.v = None;
    }

    // ------------------------------------------------------------------ events: lines, text, fields
    pub fn event_linebreak(&mut self) {
        self.addfeature(LINENUM, self.lineno, 0, 0);
    }
    pub fn event_startmusicline(&mut self) {
        self.addfeature(MUSICLINE, 0, 0, 0);
    }
    pub fn event_endmusicline(&mut self) {
        self.addfeature(MUSICSTOP, 0, 0, 0);
    }
    pub fn event_comment(&mut self, s: &[u8]) {
        if self.dotune != 0 {
            self.textfeature(TEXT, s);
        }
    }

    pub fn event_specific(&mut self, package: &[u8], s: &[u8]) {
        if self.started_parsing == 0 {
            self.event_specific_in_header(package, s);
            return;
        }
        if package == b"MIDIdef" {
            return;
        }
        if package == b"MIDI" {
            self.event_midi(s);
            return;
        }
        let mut done = false;
        let mut msg = b"%".to_vec();
        msg.extend_from_slice(package);
        msg.extend_from_slice(s);
        msg.truncate(199);
        if package == b"abc" {
            let mut p = 0;
            skipspace(s, &mut p);
            p += 1;
            let command = readstr(s, &mut p, 40);
            if command == b"copyright" {
                done = true;
                self.textfeature(69, b"");
            } else {
                self.event_comment(&msg);
            }
        }
        if package == b"propagate" {
            let rest = if s.len() > 13 { &s[13..] } else { &[][..] };
            if rest == b"not" {
                self.propagate_accidentals = 0;
            } else if rest == b"pitch" {
                self.propagate_accidentals = 2;
            } else if rest == b"octave" {
                self.propagate_accidentals = 1;
            }
            done = true;
        }
        if !done {
            self.event_comment(&msg);
        }
    }

    /// event_midi(): the %%MIDI commands that change notes; the others become a DYNAMIC text feature as in abc2midi.
    fn event_midi(&mut self, s: &[u8]) {
        let mut p = 0;
        skipspace(s, &mut p);
        let command = readstr(s, &mut p, 40);
        let c = command.as_slice();
        match c {
            b"channel" => {
                skipspace(s, &mut p);
                let mut ch = readnump(s, &mut p) - 1;
                if let Some(i) = self.v {
                    self.voices[i].drumchannel = (ch == 9) as i32;
                }
                if !(0..=15).contains(&ch) {
                    ch = 1;
                }
                self.addfeature(CHANNEL, ch, 0, 0);
                if let Some(i) = self.v {
                    if self.voices[i].midichannel == -1 {
                        self.voices[i].midichannel = ch;
                    }
                }
            }
            b"transpose" | b"rtranspose" => {
                skipspace(s, &mut p);
                let mut neg = false;
                if at(s, p) == b'+' {
                    p += 1;
                }
                if at(s, p) == b'-' {
                    p += 1;
                    neg = true;
                }
                skipspace(s, &mut p);
                let mut val = readnump(s, &mut p);
                if neg {
                    val = -val;
                }
                self.addfeature(if c == b"transpose" { GTRANSPOSE } else { RTRANSPOSE }, val, 0, 0);
            }
            b"C" => {
                skipspace(s, &mut p);
                self.middle_c = readnump(s, &mut p);
            }
            b"nobarlines" => self.propagate_accidentals = 0,
            b"barlines" => self.propagate_accidentals = 2,
            b"ratio" => {
                skipspace(s, &mut p);
                let b = readnump(s, &mut p);
                skipspace(s, &mut p);
                let a = readnump(s, &mut p);
                if a > 0 && b > 0 {
                    self.ratio_a = a;
                    self.ratio_b = b;
                    if self.ratio_a + self.ratio_b % 2 == 1 {
                        self.ratio_a = 2 * a;
                        self.ratio_b = 2 * b;
                    }
                }
            }
            b"grace" => {
                skipspace(s, &mut p);
                let a = readnump(s, &mut p);
                if at(s, p) == b'/' {
                    p += 1;
                }
                let b = readnump(s, &mut p);
                if !(a < 1 || b < 1 || a >= b) {
                    if self.pastheader != 0 {
                        self.addfeature(SETGRACE, 1, a, b);
                    } else {
                        self.gfact_num = a;
                        self.gfact_denom = b;
                    }
                }
            }
            b"gracedivider" => {
                skipspace(s, &mut p);
                let b = readnump(s, &mut p);
                if self.pastheader != 0 {
                    self.addfeature(SETGRACE, 0, 1, b);
                } else {
                    self.gfact_denom = b;
                    self.gfact_method = 0;
                }
            }
            b"trim" | b"expand" => {
                skipspace(s, &mut p);
                let a = readnump(s, &mut p);
                if at(s, p) == b'/' {
                    p += 1;
                    let b = readnump(s, &mut p);
                    let f = if c == b"trim" { SETTRIM } else { EXPAND };
                    if let Some(i) = self.v {
                        let dl = self.voices[i].default_length;
                        self.addfeature(f, 1, 4 * a, b.wrapping_mul(dl));
                    } else if self.global.default_length != -1 {
                        let dl = self.global.default_length;
                        self.addfeature(f, 1, 4 * a, b.wrapping_mul(dl));
                    }
                }
            }
            b"harpmode" => {
                skipspace(s, &mut p);
                self.harpmode = readnump(s, &mut p);
            }
            b"drumon" if self.dotune != 0 => {
                self.addfeature(DRUMON, 0, 0, 0);
                if let Some(i) = self.v {
                    self.drumvoice = self.voices[i].indexno;
                }
            }
            b"drumoff" => self.addfeature(DRUMOFF, 0, 0, 0),
            b"gchordon" | b"gchordoff" | b"droneon" | b"droneoff" | b"deltaloudness" | b"chordname"
            | b"tuningsystem" | b"temperamentlinear" | b"temperamentequal" | b"temperamentnormal" | b"ptstress" => {
                // no note of the melody changes; (gchordon/droneon features: accompaniment tracks only)
            }
            _ => {
                // the commands abc2midi defers to genmidi (program, beat, ...): kept as text, no note changes
                self.textfeature(DYNAMIC, s);
            }
        }
    }

    /// event_specific_in_header(): %%MIDI before the first X: sets the defaults of every tune.
    pub fn event_specific_in_header(&mut self, package: &[u8], s: &[u8]) {
        if package != b"MIDI" {
            return;
        }
        let mut p = 0;
        skipspace(s, &mut p);
        let command = readstr(s, &mut p, 40);
        match command.as_slice() {
            b"C" => {
                skipspace(s, &mut p);
                self.default_middle_c = readnump(s, &mut p);
            }
            b"harpmode" => {
                skipspace(s, &mut p);
                self.harpmode = readnump(s, &mut p);
            }
            b"ratio" => {
                skipspace(s, &mut p);
                let b = readnump(s, &mut p);
                skipspace(s, &mut p);
                let a = readnump(s, &mut p);
                if a > 0 && b > 0 {
                    self.default_ratio_a = a;
                    self.default_ratio_b = b;
                    if self.default_ratio_a + self.default_ratio_b % 2 == 1 {
                        self.default_ratio_a = 2 * a;
                        self.default_ratio_b = 2 * b;
                    }
                }
            }
            _ => {}
        }
    }

    /// read_spec(): a P: field of the header to its list of part labels, e.g. A(AB)3(CD)2 → AABABABCDCD.
    fn read_spec(&mut self, spec: &[u8]) {
        let mut stack: Vec<usize> = Vec::new();
        let mut lastch = b' ';
        let spec_length = spec.iter().position(|&c| c == 0).unwrap_or(spec.len());
        let mut k = 0;
        let mut i = 0usize;
        while at(spec, i) != 0 && k < spec_length {
            k += 1;
            let c = at(spec, i);
            if c.is_ascii_uppercase() || b"(.)+- ".contains(&c) || c.is_ascii_digit() {
                if c == b'.' || c == b' ' {
                    i += 1;
                    continue;
                }
                if at(spec, i) == b'+' || at(spec, i) == b'-' {
                    i += 1;
                }
                if at(spec, i).is_ascii_uppercase() {
                    let ch = at(spec, i);
                    self.part.push(ch);
                    self.parts += 1;
                    lastch = ch;
                    i += 1;
                }
                if at(spec, i) == b'(' {
                    if stack.len() < 10 {
                        stack.push(self.part.len());
                    }
                    i += 1;
                }
                if at(spec, i) == b')' {
                    i += 1;
                    if let Some(start) = stack.pop() {
                        let repeats = if at(spec, i).is_ascii_digit() { readnump(spec, &mut i) } else { 1 };
                        let seg: Vec<u8> = self.part[start..].to_vec();
                        for _ in 1..repeats {
                            for &x in &seg {
                                self.part.push(x);
                                self.parts += 1;
                            }
                        }
                    }
                }
                if at(spec, i).is_ascii_digit() {
                    let repeats = readnump(spec, &mut i);
                    if !self.part.is_empty() {
                        for _ in 1..repeats {
                            self.part.push(lastch);
                            self.parts += 1;
                        }
                    }
                }
            } else {
                self.parts = -1;
                break;
            }
        }
    }

    pub fn event_field(&mut self, k: u8, f: &[u8]) {
        if self.dotune == 0 {
            return;
        }
        match k {
            b'T' => self.textfeature(TITLE, f),
            b'C' => self.textfeature(COMPOSER, f),
            b'R' => {
                let mut p = 0;
                skipspace(f, &mut p);
                let r = &f[p.min(f.len())..];
                if r.starts_with(b"Hornpipe") || r.starts_with(b"hornpipe") {
                    self.hornpipe = 1;
                    self.ratio_a = 2;
                    self.ratio_b = 4;
                }
            }
            _ => {
                if f.len() < 256 {
                    let mut b = vec![k, b':'];
                    b.extend_from_slice(f);
                    self.textfeature(TEXT, &b);
                }
            }
        }
    }

    /// event_words(): only what the notes see of a w: line — the voice gets words (a track of its own in a file
    /// of type 1), and the features that hold them.
    pub fn event_words(&mut self) {
        self.karaoke = 1;
        if self.v.is_none() {
            return;
        }
        self.vv().haswords = 1;
        self.addfeature(WORDLINE, 0, 0, 0);
        self.addfeature(WORDSTOP, 0, 0, 0);
    }

    pub fn event_part(&mut self, s: &[u8]) {
        if self.dotune == 0 {
            return;
        }
        if self.pastheader != 0 && self.parts == -1 {
            return;
        }
        // P: in the header (never: the builder writes none) or P: labels after a header P: (never either)
        let mut p = 0;
        skipspace(s, &mut p);
        if self.pastheader != 0 {
            let c = at(s, p);
            if !(b'A'..=b'Z').contains(&c) {
                return;
            }
            let idx = (c - b'A') as usize;
            if self.headerpartlabel == 1 && self.part.first() == Some(&c) {
                self.headerpartlabel = 0;
                let ps = self.part_start[idx];
                if ps >= 0 && (ps as usize) < self.ft.len() {
                    self.ft[ps as usize] = NONOTE;
                }
            }
            self.part_start[idx] = self.notes;
            self.addfeature(PART, c as i32, 0, 0);
            self.checkbreak();
            let i = self.getvoicecontext(1);
            self.v = Some(i);
        } else {
            self.parts = 0;
            let spec = s[p.min(s.len())..].to_vec();
            self.read_spec(&spec);
            if self.parts == 1 {
                self.headerpartlabel = 1;
            }
        }
    }

    pub fn event_voice(&mut self, n: i32, vp: &VoiceParams) {
        if self.voicesused == 0 && self.bodystarted != 0 {
            self.bodystarted = 0;
        }
        self.voicesused = 1;
        if self.pastheader != 0 {
            self.checkbreak();
        }
        let i = self.getvoicecontext(n);
        self.v = Some(i);
        let ix = self.voices[i].indexno;
        self.addfeature(VOICE, ix, 0, 0);
        if vp.gotclef {
            self.event_octave(vp.clef_offset, true);
        }
        if vp.gotoctave {
            self.event_octave(vp.octave, true);
        }
        if vp.gottranspose {
            self.addfeature(TRANSPOSE, vp.transpose, 0, 0);
        }
    }

    pub fn event_length(&mut self, n: i32) {
        if self.pastheader != 0 {
            if self.v.is_some() {
                self.vv().default_length = n;
            }
        } else {
            self.global.default_length = n;
        }
    }

    pub fn event_tempo(&mut self, n: i32, a: i32, b: i32, rel: i32, pre: Option<&[u8]>) {
        let mut n = n;
        if n == 0 {
            if let Some(p) = pre {
                const NAMES: [&str; 19] = [
                    "larghissimo", "adagissimo", "lentissimo", "largo", "adagio", "lento", "larghetto", "adagietto",
                    "andante", "andantino", "moderato", "allegretto", "allegro", "vivace", "vivo", "presto",
                    "allegrissimo", "vivacissimo", "prestissimo",
                ];
                const RATES: [i32; 19] = [40, 44, 48, 56, 59, 62, 66, 76, 88, 96, 104, 112, 120, 168, 180, 192, 208, 220, 240];
                for (k, name) in NAMES.iter().enumerate() {
                    if p.eq_ignore_ascii_case(name.as_bytes()) {
                        n = RATES[k];
                    }
                }
            }
        }
        if n == 0 || (a != 0 && b == 0) {
            return;
        }
        if self.dotune != 0 {
            if self.pastheader != 0 {
                self.tempo_num = a;
                self.tempo_denom = b;
                self.relative_tempo = rel;
                self.addfeature(TEMPO, 0, 0, 0);
            } else {
                self.qtempo = n;
                self.tempo_num = a;
                self.tempo_denom = b;
                self.relative_tempo = rel;
            }
        }
    }

    pub fn event_timesig(&mut self, num: i32, denom: i32, free: bool) {
        let dochecking = if free { 0 } else { 1 };
        if self.dotune != 0 {
            if self.pastheader != 0 {
                self.addfeature(TIME, dochecking, num, denom);
                self.mtime_num = num;
                self.mtime_denom = denom;
                if let Some(i) = self.v {
                    self.voices[i].active_meter_num = num;
                    self.voices[i].active_meter_denom = denom;
                }
            } else {
                self.time_num = num;
                self.time_denom = denom;
                self.mtime_num = num;
                self.mtime_denom = denom;
                self.meter_voice_update(num, denom);
                self.timesigset = 1;
                self.barchecking = dochecking;
            }
        }
    }

    fn event_octave(&mut self, num: i32, local: bool) {
        if self.dotune != 0 {
            if self.pastheader != 0 || local {
                if self.v.is_some() {
                    self.vv().octaveshift = num;
                }
            } else {
                self.global.octaveshift = num;
            }
        }
    }

    /// event_info() (parser2.c): I: key=value pairs.
    pub fn event_info(&mut self, s: &[u8]) {
        let mut ptr = 0usize;
        let mut doval = false;
        let (mut key_s, mut key_e) = (0usize, 0usize);
        let mut value = 0usize;
        let mut newword = 0usize;
        let mut endvalue: Option<usize> = None;
        let mut lastendvalue: Option<usize>;
        let mut lastnewword: usize;
        let s = s.to_vec();
        while at(&s, ptr) != 0 {
            if !doval {
                skipspace(&s, &mut ptr);
                key_s = ptr;
                while at(&s, ptr) != 0 && at(&s, ptr) != b' ' && at(&s, ptr) != b'=' {
                    ptr += 1;
                }
                key_e = ptr;
                skipspace(&s, &mut ptr);
                if at(&s, ptr) == b'=' {
                    doval = true;
                    ptr += 1;
                    skipspace(&s, &mut ptr);
                    value = ptr;
                    newword = ptr;
                    endvalue = None;
                } else {
                    let key = s[key_s..key_e].to_vec();
                    let val = cstr(&s, ptr);
                    self.event_info_key(&key, &val);
                    return;
                }
            } else {
                skipspace(&s, &mut ptr);
                while at(&s, ptr) != 0 && at(&s, ptr) != b' ' && at(&s, ptr) != b'=' {
                    ptr += 1;
                }
                lastendvalue = endvalue;
                endvalue = Some(ptr);
                skipspace(&s, &mut ptr);
                lastnewword = newword;
                newword = ptr;
                if at(&s, ptr) == 0 {
                    let key = s[key_s..key_e].to_vec();
                    let val = s[value.min(ptr)..endvalue.unwrap().max(value)].to_vec();
                    self.event_info_key(&key, &val);
                } else if at(&s, ptr) == b'=' {
                    if let Some(lev) = lastendvalue {
                        let key = s[key_s..key_e].to_vec();
                        let val = s[value..lev.max(value)].to_vec();
                        self.event_info_key(&key, &val);
                    }
                    key_s = lastnewword;
                    key_e = endvalue.unwrap();
                    doval = true;
                    ptr += 1;
                    skipspace(&s, &mut ptr);
                    value = ptr;
                    endvalue = None;
                }
            }
        }
    }

    fn event_info_key(&mut self, key: &[u8], value: &[u8]) {
        if key == b"octave" {
            let num = readsnumf(value, 0);
            self.event_octave(num, false);
        }
        if key == b"MIDI" || key == b"MIDIx" {
            self.event_specific(key, value);
        } else if key == b"volinc" || key == b"vol" {
            let mut m = key.to_vec();
            m.push(b' ');
            m.extend_from_slice(value);
            self.event_specific(b"MIDI", &m);
        }
    }

    pub fn event_key(&mut self, ki: &KeyInfo) {
        let minor = if ki.modeindex > 0 && ki.modeindex < 4 { 1 } else { 0 };
        if self.dotune != 0 && ki.gotkey {
            if self.pastheader != 0 {
                if let Some(i) = self.v {
                    let v = &mut self.voices[i];
                    if !ki.explict {
                        Self::setmap(ki.sf, &mut v.basemap, &mut v.basemul);
                    }
                    Self::altermap(v, ki);
                    Self::copymap_voice(v);
                }
                self.addfeature(KEY, ki.sf, 0, minor);
                if ki.gottranspose {
                    self.addfeature(TRANSPOSE, ki.transpose, 0, 0);
                }
            } else {
                if ki.gottranspose {
                    self.addfeature(GTRANSPOSE, ki.transpose, 0, 0);
                }
                let g = &mut self.global;
                if !ki.explict {
                    Self::setmap(ki.sf, &mut g.basemap, &mut g.basemul);
                }
                Self::altermap(g, ki);
                g.keyset = 1;
                Self::copymap_voice(g);
                self.sf = ki.sf;
                self.mi = minor;
                if ki.gotclef {
                    self.event_octave(ki.clef_offset, false);
                }
                if ki.gotoctave {
                    self.event_octave(ki.octave, false);
                }
                self.headerprocess();
                let i = self.getvoicecontext(1);
                self.v = Some(i);
                if self.inbody == 0 {
                    self.v1index = self.notes;
                }
            }
        }
    }

    // ------------------------------------------------------------------ tune start and end
    pub fn event_refno(&mut self, _n: i32) {
        self.started_parsing = 1;
        self.bodystarted = 0;
        if self.dotune != 0 {
            self.finishfile();
            self.parseroff();
            self.dotune = 0;
        }
        // -o out.mid: only the first tune of the file (xmatch -1 then -2)
        if !self.xmatched {
            self.xmatched = true;
            self.parseron();
            self.dotune = 1;
            self.pastheader = 0;
            self.startfile();
        }
    }

    fn startfile(&mut self) {
        self.sf = 0;
        self.mi = 0;
        Self::setmap(0, &mut self.global.basemap, &mut self.global.basemul);
        Self::copymap_voice(&mut self.global);
        self.global.octaveshift = 0;
        self.global.keyset = 0;
        self.voicecount = 0;
        self.head = None;
        self.voices.clear();
        self.v = None;
        self.time_num = 4;
        self.time_denom = 4;
        self.mtime_num = 4;
        self.mtime_denom = 4;
        self.timesigset = 0;
        self.barchecking = 1;
        self.global.default_length = -1;
        self.event_tempo(120, 1, 4, 0, None);
        self.notes = 0;
        self.atext.clear();
        self.gfact_num = 1;
        self.gfact_denom = 4;
        self.hornpipe = 0;
        self.karaoke = 0;
        self.numsplits = 0;
        self.splitdepth = 0;
        self.v1index = -1;
        // An accidental carries on to the end of the bar in its own octave only (the ABC standard, abcjs), not in
        // every octave (abc2midi's default, propagate_accidentals 2).
        self.propagate_accidentals = 1;
        self.ratio_a = self.default_ratio_a;
        self.ratio_b = self.default_ratio_b;
        self.parts = -1;
        self.middle_c = self.default_middle_c;
        self.temperament = 0;
        self.part_start = [-1; 26];
        self.headerpartlabel = 0;
        self.part.clear();
        for j in 0..16 {
            self.channel_in_use[j] = 0;
        }
        self.drumvoice = 0;
    }

    fn headerprocess(&mut self) {
        if self.headerpartlabel == 1 {
            let c = self.part.first().copied().unwrap_or(b'A');
            self.part_start[((c as i32 - b'A' as i32).clamp(0, 25)) as usize] = self.notes;
            self.addfeature(PART, c as i32, 0, 0);
        }
        self.pastheader = 1;
        self.gracenotes = 0;
        if self.global.default_length == -1 {
            if (self.time_num as f32) / (self.time_denom as f32) < 0.75 {
                self.global.default_length = 16;
            } else {
                self.global.default_length = 8;
            }
        }
        let mut p = self.head;
        while let Some(i) = p {
            if self.voices[i].default_length == -1 {
                self.voices[i].default_length = self.global.default_length;
            }
            p = self.voices[i].next;
        }
        self.bar_num = 0;
        self.bar_denom = 1;
        let (n, m) = (self.time_num, self.time_denom);
        self.set_meter(n, m);
        if self.hornpipe != 0 && (self.time_denom != 4 || (self.time_num != 2 && self.time_num != 4)) {
            self.hornpipe = 0;
        }
        // tempo (in terms of 1/4 notes): trills are cut in notes of at most 1/10 s of it
        let (t_num, t_denom) = self.tempounits();
        let d = self.qtempo.wrapping_mul(4).wrapping_mul(t_num);
        self.tempo = cdiv(60i32.wrapping_mul(1000000).wrapping_mul(t_denom), d, &mut self.trapped);
        self.div_factor = DIV;
        self.voicesused = 0;
    }

    fn tempounits(&self) -> (i32, i32) {
        if self.tempo_num == 0 {
            (1, self.global.default_length)
        } else if self.relative_tempo != 0 {
            (self.tempo_num, self.tempo_denom * self.global.default_length)
        } else {
            (self.tempo_num, self.tempo_denom)
        }
    }

    pub fn event_blankline(&mut self) {
        if self.dotune != 0 {
            self.finishfile();
            self.parseroff();
            self.dotune = 0;
        }
    }

    pub fn event_eof(&mut self) {
        if self.dotune != 0 {
            self.dotune = 0;
            self.parseroff();
            self.finishfile();
        }
    }

    fn setup_trackstructure(&mut self) {
        self.trackdescriptor[0] = TrackDesc { voicenum: 1, midichannel: -1 };
        let mut p = self.head;
        self.ntracks = 1;
        while let Some(i) = p {
            if self.ntracks > 39 {
                self.fatal = true;
                return;
            }
            let n = self.ntracks as usize;
            let v = &self.voices[i];
            self.trackdescriptor[n] = TrackDesc { voicenum: v.indexno, midichannel: v.midichannel };
            self.ntracks += 1;
            p = v.next;
        }
        if self.voicesused == 0 && self.karaoke == 0 && self.drumvoice == 0 {
            self.ntracks = 1;
        }
    }

    fn finishfile(&mut self) {
        self.complete_all_split_voices();
        self.setup_trackstructure();
        if self.fatal {
            return;
        }
        if self.pastheader == 0 {
            return; // no valid K: field: no MIDI file
        }
        if self.parts > -1 {
            self.addfeature(PART, b' ' as i32, 0, 0);
        }
        self.dograce();
        // the chords' lengths only: the notes are tied as they are played (genmidi.rs, on the tape of each voice), not
        // here (abc2midi's ties, and its repair of missing repeats, fixreps, are not run)
        self.tiefix(false);
        self.check_for_timesig_preceding_bar_line();
        if self.parts >= 0 {
            // fix_part_start(): the parts' places after the inserts and removals
            for i in 0..self.notes {
                if self.f(i) == PART {
                    let pn = self.fpit(i) - 65;
                    if (0..26).contains(&pn) {
                        self.part_start[pn as usize] = i;
                    }
                }
            }
        }
        if self.trapped {
            return;
        }
        // write the MIDI file
        self.wrote_midi = true;
        self.header_time_num = self.time_num;
        self.header_time_denom = self.time_denom;
        // The first voice only, the tune's melody (abc2midi: every voice, and midi.py read them one after the other):
        // track 0 (no notes when there are several) and the first voice's.
        let last = if self.ntracks > 1 { 2 } else { self.ntracks };
        for t in 0..last {
            if self.exited || self.trapped {
                break;
            }
            self.writetrack(t);
        }
    }

    // ------------------------------------------------------------------ events: music
    fn checkbreak(&mut self) {
        if self.tuplecount != 0 {
            self.tuplecount = 0;
        }
        if self.v.is_none() {
            return;
        }
        if self.vr().inchord != 0 {
            self.event_chordoff(1, 1);
        }
        if self.vr().ingrace != 0 {
            self.vv().ingrace = 0;
        }
    }

    fn stack_broken(&mut self) {
        let v = self.vv();
        v.broken_stack = [v.laststart, v.lastend, v.thisstart, v.thisend, v.brokentype, v.brokenmult, v.brokenpending];
        v.laststart = -1;
        v.lastend = -1;
        v.thisstart = -1;
        v.thisend = -1;
        v.brokenpending = -1;
    }

    fn restore_broken(&mut self) {
        let v = self.vv();
        let s = v.broken_stack;
        v.laststart = s[0];
        v.lastend = s[1];
        v.thisstart = s[2];
        v.thisend = s[3];
        v.brokentype = s[4];
        v.brokenmult = s[5];
        v.brokenpending = s[6];
    }

    pub fn event_graceon(&mut self) {
        if self.gracenotes != 0 {
            return;
        }
        if self.v.is_none() {
            return;
        }
        if self.vr().inchord != 0 {
            return;
        }
        self.gracenotes = 1;
        self.addfeature(GRACEON, 0, 0, 0);
        self.vv().ingrace = 1;
        self.stack_broken();
    }

    pub fn event_graceoff(&mut self) {
        if self.gracenotes == 0 {
            return;
        }
        self.gracenotes = 0;
        self.addfeature(GRACEOFF, 0, 0, 0);
        if self.v.is_some() {
            self.vv().ingrace = 0;
            self.restore_broken();
        }
    }

    pub fn event_playonrep(&mut self, s: &[u8]) {
        // sscanf(s, "%d%1[,-]", &num, seps)
        let mut p = 0;
        let mut num: i64 = 0;
        let mut ok = false;
        while isdig(at(s, p)) {
            num = (num * 10 + (at(s, p) - b'0') as i64).min(i32::MAX as i64);
            p += 1;
            ok = true;
        }
        let converted = if !ok {
            if s.is_empty() { -1 } else { 0 }
        } else if at(s, p) == b',' || at(s, p) == b'-' {
            2
        } else {
            1
        };
        if converted == 0 {
            return;
        }
        if converted == 1 && num != 0 {
            self.addfeature(PLAY_ON_REP, 0, 0, num as i32);
        } else {
            self.textfeature(PLAY_ON_REP, s);
        }
    }

    pub fn event_sluron(&mut self) {
        if self.v.is_none() {
            return;
        }
        if self.vr().inslur == 0 {
            self.addfeature(SLUR_ON, 0, 0, 0);
            self.vv().inslur = 1;
        }
    }

    pub fn event_sluroff(&mut self) {
        if self.v.is_none() {
            return;
        }
        if self.vr().inslur != 0 {
            self.addfeature(SLUR_OFF, 0, 0, 0);
            self.vv().inslur = 0;
        }
    }

    pub fn event_tie(&mut self) {
        let f = self.f(self.notes - 1);
        if f == CHORDOFF || f == CHORDOFFEX {
            self.patchup_chordtie(self.chordstart, self.notes - 1);
        } else {
            self.addfeature(TIE, 0, 0, 0);
        }
    }

    pub fn event_broken(&mut self, ty: i32, mult: i32) {
        if self.v.is_none() {
            return;
        }
        if self.vr().inchord != 0 || self.vr().ingrace != 0 {
            return;
        }
        if self.hornpipe != 0 && self.f(self.notes - 1) == GT {
            self.notes -= 1;
        }
        let v = self.vv();
        v.brokentype = ty;
        v.brokenmult = mult;
        v.brokenpending = 0;
    }

    pub fn event_tuple(&mut self, n: i32, q: i32, r: i32) {
        if self.tuplecount > 0 {
            return;
        }
        if r == 0 {
            self.specialtuple = 0;
            self.tuplecount = n;
        } else {
            self.specialtuple = 1;
            self.tuplecount = r;
        }
        if q != 0 {
            self.tfact_num = q;
            self.tfact_denom = n;
        } else if !(2..=9).contains(&n) {
            self.tfact_num = 1;
            self.tfact_denom = 1;
            self.tuplecount = 0;
        } else {
            if n == 2 || n == 4 || n == 8 {
                self.tfact_num = 3;
            }
            if n == 3 || n == 6 {
                self.tfact_num = 2;
            }
            if n == 5 || n == 7 || n == 9 {
                self.tfact_num = if self.time_num % 3 == 0 { 3 } else { 2 };
            }
            self.tfact_denom = n;
        }
        self.tnote_num = 0;
        self.tnote_denom = 0;
    }

    fn lenmul(&mut self, n: i32, a: i32, b: i32) {
        let f = self.f(n);
        if f == NOTE || f == REST || f == CHORDOFF || f == CHORDOFFEX {
            let i = n as usize;
            let mut x = self.fnum[i].wrapping_mul(a);
            let mut y = self.fden[i].wrapping_mul(b);
            reduce(&mut x, &mut y, &mut self.trapped);
            self.fnum[i] = x;
            self.fden[i] = y;
        }
    }

    fn brokenadjust(&mut self) {
        let vr = self.vr();
        let v = (vr.brokenmult, vr.brokentype, vr.laststart, vr.lastend, vr.thisstart, vr.thisend);
        struct B { brokenmult: i32, brokentype: i32, laststart: i32, lastend: i32, thisstart: i32, thisend: i32 }
        let v = B { brokenmult: v.0, brokentype: v.1, laststart: v.2, lastend: v.3, thisstart: v.4, thisend: v.5 };
        let (mut num1, mut num2) = match v.brokenmult {
            1 => (self.ratio_b, self.ratio_a),
            2 => (7, 1),
            3 => (15, 1),
            _ => (1, 1),
        };
        let denom12 = (num1 + num2) / 2;
        if v.brokentype == LT {
            std::mem::swap(&mut num1, &mut num2);
        }
        let mut failed = false;
        if v.laststart == -1 || v.lastend == -1 || v.thisstart == -1 || v.thisend == -1 {
            failed = true;
        }
        // (abc2midi leaves two notes of unequal lengths alone; the ABC standard and abcjs dot and halve them whatever
        // their lengths, and so does this reader)
        if !failed {
            for j in v.laststart..=v.lastend {
                self.lenmul(j, num1, denom12);
            }
            for j in v.thisstart..=v.thisend {
                self.lenmul(j, num2, denom12);
            }
        }
    }

    fn marknotestart(&mut self) {
        let n = self.notes;
        let v = self.vv();
        v.laststart = v.thisstart;
        v.lastend = v.thisend;
        v.thisstart = n - 1;
    }

    fn marknoteend(&mut self) {
        let n = self.notes;
        let v = self.vv();
        v.thisend = n - 1;
        if v.brokenpending != -1 {
            v.brokenpending += 1;
            if v.brokenpending == 1 {
                self.brokenadjust();
                self.vv().brokenpending = -1;
            }
        }
    }

    fn marknote(&mut self) {
        self.marknotestart();
        self.marknoteend();
    }

    /// genmidi.c addunits(): the position in the bar.
    pub fn addunits(&mut self, a: i32, b: i32) {
        let bb = b.wrapping_mul(self.b_denom);
        self.bar_num = self.bar_num.wrapping_mul(bb).wrapping_add(a.wrapping_mul(self.b_num).wrapping_mul(self.bar_denom));
        self.bar_denom = self.bar_denom.wrapping_mul(bb);
        let (mut x, mut y) = (self.bar_num, self.bar_denom);
        reduce(&mut x, &mut y, &mut self.trapped);
        self.bar_num = x;
        self.bar_denom = y;
    }

    /// A fermata leaves the rest its length (abcjs; abc2midi doubles it).
    pub fn event_rest(&mut self, _decorators: &[i32; DECSIZE], n: i32, m: i32, _ty: i32) {
        let mut num = n;
        let mut denom = m;
        if self.v.is_none() {
            self.fatal = true;
            return;
        }
        if self.vr().inchord != 0 {
            self.vv().chordcount += 1;
        }
        if self.tuplecount > 0 {
            num = num.wrapping_mul(self.tfact_num);
            denom = denom.wrapping_mul(self.tfact_denom);
            if self.tnote_num == 0 {
                self.tnote_num = num;
                self.tnote_denom = denom;
            }
            if self.gracenotes == 0 && self.vr().inchord == 0 {
                self.tuplecount -= 1;
            }
        }
        let dl = self.vr().default_length;
        if self.vr().chordcount == 1 {
            let v = self.vv();
            v.chord_num = num.wrapping_mul(4);
            v.chord_denom = denom.wrapping_mul(dl);
        }
        if self.vr().ingrace == 0 && (self.vr().inchord == 0 || self.vr().chordcount == 1) {
            self.addunits(num, denom.wrapping_mul(dl));
        }
        self.last_num = 3;
        self.addfeature(REST, 0, num.wrapping_mul(4), denom.wrapping_mul(dl));
        if self.vr().inchord == 0 {
            self.marknote();
        }
    }

    pub fn event_mrest(&mut self, n: i32, _m: i32) {
        let decorators = [0i32; DECSIZE];
        for i in 0..n {
            if self.v.is_none() {
                self.fatal = true;
                return;
            }
            let dl = self.vr().default_length;
            let (a, b) = (self.mtime_num.wrapping_mul(dl), self.mtime_denom);
            self.event_rest(&decorators, a, b, 0);
            if i != n - 1 {
                self.event_bar(SINGLE_BAR, b"");
            }
            if self.fatal || self.trapped {
                return;
            }
        }
    }

    /// (A fermata on a chord leaves its length alone, as on a note.)
    pub fn event_chordon(&mut self, _chorddecorators: &[i32; DECSIZE]) {
        self.inchordflag = 1;
        if self.v.is_none() {
            self.fatal = true;
            return;
        }
        if self.vr().inchord == 0 {
            self.chordstart = self.notes;
            self.addfeature(CHORDON, 0, 0, 0);
            let v = self.vv();
            v.inchord = 1;
            v.chordcount = 0;
            v.chord_num = 0;
            v.chord_denom = 1;
            self.marknotestart();
        }
    }

    pub fn event_chordoff(&mut self, chord_n: i32, chord_m: i32) {
        self.inchordflag = 0;
        let (mut c_n, mut c_m);
        if chord_m == 1 && chord_n == 1 {
            c_m = self.fd(self.chordstart);
            c_n = self.fn_(self.chordstart);
        } else {
            c_m = chord_m;
            c_n = chord_n;
        }
        if self.v.is_none() {
            self.fatal = true;
            return;
        }
        if self.vr().inchord == 0 {
            return;
        }
        if self.tuplecount > 0 {
            c_n = c_n.wrapping_mul(self.tfact_num);
            c_m = c_m.wrapping_mul(self.tfact_denom);
            if self.tnote_num == 0 {
                self.tnote_num = c_n;
                self.tnote_denom = c_m;
            }
            // (!v->inchord is false here: no decrement)
        }
        if chord_m == 1 && chord_n == 1 {
            let (a, b) = (self.vr().chord_num, self.vr().chord_denom);
            self.addfeature(CHORDOFF, 0, a, b);
        } else {
            let dl = self.vr().default_length;
            self.addfeature(CHORDOFFEX, 0, c_n.wrapping_mul(4), c_m.wrapping_mul(dl));
            let (cs, end) = (self.chordstart, self.notes - 1);
            self.fix_enclosed_note_lengths(cs, end);
        }
        let v = self.vv();
        v.inchord = 0;
        v.chordcount = 0;
        self.marknoteend();
        if self.tuplecount > 0 {
            self.tuplecount -= 1;
        }
    }

    /// pitchof_b(): MIDI pitch of a note, through the bar's accidentals (propagate_accs 2: all octaves).
    fn pitchof_b(&mut self, note: u8, accidental: u8, mult: i32, octave: i32, propagate_accs: i32) -> i32 {
        let mut acc = accidental;
        let mut mul = mult;
        let noteno = note as i32 - b'a' as i32;
        let vi = self.v.expect("voice");
        let flat = noteno * 10 + octave + 4;
        let inside = (0..70).contains(&flat);
        if acc == b' ' && self.microtone == 0 {
            if inside {
                let (i, j) = ((flat / 10) as usize, (flat % 10) as usize);
                let v = &self.voices[vi];
                acc = v.workmap[i][j];
                mul = v.workmul[i][j] as i32;
                let mic = v.workmic[i][j];
                self.event_microtone(1, mic.num, mic.denom);
            } else {
                acc = b' ';
                mul = 1;
                self.event_microtone(1, 0, 0);
            }
        } else if propagate_accs != 0 {
            let sm = self.setmicrotone;
            let v = &mut self.voices[vi];
            if propagate_accs == 1 {
                if inside {
                    let (i, j) = ((flat / 10) as usize, (flat % 10) as usize);
                    v.workmap[i][j] = acc;
                    v.workmul[i][j] = mul as u8;
                    v.workmic[i][j] = sm;
                    if sm.num != 0 || sm.denom != 0 {
                        v.mic_live = true;
                    }
                }
            } else if (0..7).contains(&noteno) {
                for j in 0..10 {
                    v.workmap[noteno as usize][j] = acc;
                    v.workmul[noteno as usize][j] = mul as u8;
                    v.workmic[noteno as usize][j] = sm;
                    if sm.num != 0 || sm.denom != 0 {
                        v.mic_live = true;
                    }
                }
            }
        }
        let scale = [0, 2, 4, 5, 7, 9, 11];
        let pi = b"cdefgab".iter().position(|&c| c == note).unwrap_or(0);
        let mut p = scale[pi];
        if acc == b'^' && self.microtone == 0 {
            p += mul;
        }
        if acc == b'_' && self.microtone == 0 {
            p -= mul;
        }
        let pitch = p.wrapping_add(12i32.wrapping_mul(octave)).wrapping_add(self.middle_c);
        self.microtone = 0;
        self.setmicrotone = Frac { num: 0, denom: 0 };
        pitch
    }

    pub fn event_microtone(&mut self, dir: i32, a: i32, b: i32) {
        self.setmicrotone = Frac { num: dir.wrapping_mul(a), denom: b };
        if a == 0 {
            self.microtone = 0;
            self.setmicrotone = Frac { num: 0, denom: 0 };
            return;
        }
        let bend = dir.wrapping_mul((4096.0 * a as f64 / b as f64 + 0.5) as i32).wrapping_add(8192);
        self.active_pitchbend = bend.clamp(0, 16383);
        self.microtone = 1;
    }

    fn hornp(&mut self, num: i32, denom: i32) {
        if self.hornpipe != 0 && self.notes > 0 && self.f(self.notes - 1) != GT {
            if num.wrapping_mul(self.last_denom) == self.last_num.wrapping_mul(denom)
                && num == 1
                && denom.wrapping_mul(self.time_num) == 32
                && ((self.time_num == 4 && self.bar_denom == 8) || (self.time_num == 2 && self.bar_denom == 16))
            {
                let v = self.vv();
                v.brokentype = GT;
                v.brokenmult = 1;
                v.brokenpending = 0;
            }
            self.last_num = num;
            self.last_denom = denom;
        }
    }

    /// A decoration leaves the note as written, the length it is held, as abcjs plays it: a fermata (H), a staccato
    /// (.) or breath ('), a roll (R) or trill (T). abc2midi doubles a fermata, plays a staccato note half note half
    /// rest, and R and T as notes of their own; ~ never comes here, taken out with the other ornaments. Unless the
    /// ornaments are played (Ornaments::Played): then R, T, M, P, t and their !...! forms are marked on the note
    /// (forn), for writetrack to play them as abcjs does.
    #[allow(clippy::too_many_arguments)]
    pub fn event_note(&mut self, decorators: &[i32; DECSIZE], clef_offset: i32, accidental: u8, mult: i32, note: u8, xoctave: i32, n: i32, m: i32) {
        if self.voicesused == 0 {
            self.bodystarted = 1;
        }
        if self.v.is_none() {
            self.fatal = true;
            return;
        }
        let octave = if self.vr().octaveshift == 0 { xoctave + clef_offset } else { xoctave + self.vr().octaveshift };
        let mut num = n;
        let mut denom = m;
        if self.vr().inchord != 0 {
            self.vv().chordcount += 1;
        }
        if self.tuplecount > 0 {
            num = num.wrapping_mul(self.tfact_num);
            denom = denom.wrapping_mul(self.tfact_denom);
            if self.tnote_num == 0 {
                self.tnote_num = num;
                self.tnote_denom = denom;
            }
            if self.gracenotes == 0 && self.vr().inchord == 0 {
                self.tuplecount -= 1;
            }
        }
        let dl = self.vr().default_length;
        if self.vr().ingrace == 0 && self.vr().inchord == 0 {
            self.hornp(num, denom.wrapping_mul(dl));
        } else {
            self.last_num = 3;
        }
        if self.vr().ingrace == 0 && (self.vr().inchord == 0 || self.vr().chordcount == 1) {
            self.addunits(num, denom.wrapping_mul(dl));
        }
        let pa = self.propagate_accidentals;
        let pitch = self.pitchof_b(note, accidental, mult, octave, pa);
        let pitch_noacc = self.pitchof_b(note, 0, 0, octave, 0);
        if self.vr().chordcount == 1 {
            let v = self.vv();
            v.chord_num = num.wrapping_mul(4);
            v.chord_denom = denom.wrapping_mul(dl);
        }
        let inchord = self.vr().inchord != 0;
        let ni = self.notes as usize;
        self.fpl[ni] = pitch_noacc;
        self.addfeature(NOTE, pitch, num.wrapping_mul(4), denom.wrapping_mul(dl));
        if self.ornaments_played {
            self.forn[ni] = ornament_of(decorators);
        }
        if !inchord {
            self.marknote();
        }
        if self.vr().inslur != 0 && self.vr().ingrace == 0 {
            self.addfeature(SLUR_TIE, 0, 0, 0);
        }
    }

    pub fn event_handle_instruction(&mut self, s0: &[u8]) {
        // leading spaces skipped; the first space ends the word (in place: s too)
        let mut s = s0.to_vec();
        let mut p = 0;
        skipspace(&s, &mut p);
        if let Some(q) = s[p..].iter().position(|&c| c == b' ') {
            s.truncate(p + q);
        }
        let w = &s[p..];
        let beat = |x: &[u8]| -> Option<&'static [u8]> {
            Some(match x {
                b"ppp" => b"beat 30 20 10 1",
                b"pp" => b"beat 45 35 20 1",
                b"p" => b"beat 60 50 35 1",
                b"mp" => b"beat 75 65 50 1",
                b"mf" => b"beat 90 80 65 1",
                b"f" => b"beat 105 95 80 1",
                b"ff" => b"beat 120 110 95 1",
                b"fff" => b"beat 127 125 110 1",
                b"crescendo(" | b"<(" | b"crescendo)" | b"<)" => b"beatmod 15",
                b"diminuendo)" | b">)" | b"diminuendo(" | b">(" => b"beatmod -15",
                _ => return None,
            })
        };
        if let Some(cmd) = beat(w) {
            self.event_specific(b"MIDI", cmd);
        }
        if w == b"drum" {
            self.addfeature(DRUMON, 0, 0, 0);
            if let Some(i) = self.v {
                self.drumvoice = self.voices[i].indexno;
            }
        }
        if w == b"nodrum" {
            self.addfeature(DRUMOFF, 0, 0, 0);
        }
        let whole = s.as_slice();
        if whole == b"fermata" {
            self.decorators_passback[FERMATA] = 1;
        }
        if whole == b"trill" {
            self.decorators_passback[TRILL] = 1;
        }
        if self.ornaments_played {
            // abcjs's names of the ornaments it plays (the text keeps them only then: text.rs), numbered in order
            let k = match whole {
                b"trill" => TRILL,
                b"roll" => ROLL,
                b"mordent" | b"lowermordent" => MORDENT,
                b"pralltriller" | b"uppermordent" => PRALLTRILLER,
                b"turn" => TURN,
                b"trillh" => TRILLH,
                _ => DECSIZE,
            };
            if k < DECSIZE {
                let mark = self.next_decoration();
                self.decorators_passback[k] = mark;
            }
        }
        if w == b"arpeggio" {
            self.addfeature(ARPEGGIO, 0, 0, 0);
        }
        if w == b"ped" || w == b"ped(" {
            self.addfeature(PEDAL_ON, 0, 0, 0);
        }
        if w == b"ped-end" || w == b"ped-up" || w == b"ped)" {
            self.addfeature(PEDAL_OFF, 0, 0, 0);
        }
        if whole == b"breath" {
            self.decorators_passback[BREATH] = 1;
        }
        if whole == b"bend" {
            self.addfeature(EFFECT, 1, 0, 0);
        }
        if whole == b"shape" {
            self.addfeature(EFFECT, 2, 0, 0);
        }
    }

    fn zerobar(&mut self) {
        self.bar_num = 0;
        self.bar_denom = 1;
    }

    pub fn event_bar(&mut self, ty: i32, replist: &[u8]) {
        if self.v.is_none() {
            self.fatal = true;
            return;
        }
        if self.splitdepth > 0 && self.extended_overlay_running == 0 {
            self.recurse_back_to_original_voice();
        }
        let mut newtype = ty;
        if ty == THIN_THICK || ty == THICK_THIN || ty == DOTTED_BAR {
            newtype = DOUBLE_BAR;
        }
        // the bar as written (100 + its type) for the abcjs reading; nothing in abc2midi's reads a bar's pitch
        self.addfeature(newtype, 100 + ty, 0, 0);
        self.copymap();
        self.zerobar();
        if !replist.is_empty() {
            self.event_playonrep(replist);
        }
        if self.extended_overlay_running != 0 {
            return;
        }
        while self.vr().tosplitno != -1 {
            let t = self.vr().tosplitno;
            let i = self.getvoicecontext(t);
            self.v = Some(i);
            self.splitdepth += 1;
            let ix = self.voices[i].indexno;
            self.addfeature(VOICE, ix, 0, 0);
            self.sync_voice(i, 0, false);
        }
        if self.vr().fromsplitno != -1 || self.splitdepth > 0 {
            self.recurse_back_to_original_voice();
        }
        self.vv().nbars += 1;
    }

    // ------------------------------------------------------------------ after parsing (finishfile)
    fn dotie(&mut self, j0: i32, xinchord: bool, voiceno: i32) {
        let mut j = j0;
        let mut samechord = xinchord;
        let mut newbar = false;
        let mut tienote = j;
        let mut localvoiceno = voiceno;
        while tienote > 0 && self.f(tienote) != NOTE && self.f(tienote) != REST {
            tienote -= 1;
            if self.f(tienote) == VOICE {
                break;
            }
        }
        if self.f(tienote) != NOTE {
            return;
        }
        let mut inchord = xinchord;
        let tn = tienote as usize;
        self.ft[tn] = TNOTE;
        self.ft[j as usize] = REST;
        // (pitchbend DYNAMIC fixes: only after microtones, which write no such feature here)
        if self.f(tienote + 1) == DYNAMIC && self.dyn_is(tienote + 1, b"pitchbend") {
            self.removefeature(tienote + 1);
            j -= 1;
        }
        if self.f(tienote + 1) == SLUR_TIE && self.f(tienote + 2) == DYNAMIC && self.dyn_is(tienote + 2, b"pitchbend") {
            self.removefeature(tienote + 2);
            j -= 1;
        }
        let ju = j as usize;
        self.fnum[ju] = self.fnum[tn];
        self.fden[ju] = self.fden[tn];
        let mut place = j;
        let mut tietodo = true;
        let mut lasttie = j;
        let mut tied_num = self.fnum[tn];
        let mut tied_denom = self.fden[tn];
        let mut lastnote = -1;
        let mut done = false;
        while place < self.notes && tied_num >= 0 && !done {
            let pl = place as usize;
            match self.ft[pl] {
                SINGLE_BAR | BAR_REP | REP_BAR | DOUBLE_BAR => newbar = tietodo,
                NOTE => {
                    if localvoiceno == voiceno {
                        lastnote = place;
                        if tied_num == 0 && !tietodo {
                            done = true;
                        }
                        if ((self.fpl[pl] == self.fpl[tn] && newbar) || self.fp[pl] == self.fp[tn]) && tietodo && !samechord {
                            tietodo = false;
                            self.fp[pl] = self.fp[tn];
                            let (n, d) = (self.fnum[pl], self.fden[pl]);
                            addfract(&mut tied_num, &mut tied_denom, n, d, &mut self.trapped);
                            let (mut a, mut b) = (self.fnum[tn], self.fden[tn]);
                            addfract(&mut a, &mut b, n, d, &mut self.trapped);
                            self.fnum[tn] = a;
                            self.fden[tn] = b;
                            self.ft[pl] = REST;
                            if lasttie != j {
                                self.ft[lasttie as usize] = OLDTIE;
                            }
                        }
                        if !inchord {
                            let (n, d) = (self.fnum[pl], self.fden[pl]);
                            addfract(&mut tied_num, &mut tied_denom, n.wrapping_neg(), d, &mut self.trapped);
                        }
                    }
                }
                REST => {
                    if localvoiceno == voiceno {
                        if tied_num == 0 && !tietodo {
                            done = true;
                        }
                        if !inchord {
                            let (n, d) = (self.fnum[pl], self.fden[pl]);
                            addfract(&mut tied_num, &mut tied_denom, n.wrapping_neg(), d, &mut self.trapped);
                        }
                    }
                }
                TIE => {
                    if localvoiceno == voiceno && lastnote != -1 && self.fp[lastnote as usize] == self.fp[tn] && !samechord {
                        lasttie = place;
                        tietodo = true;
                        if inchord {
                            samechord = true;
                        }
                    }
                }
                CHORDON => {
                    if localvoiceno == voiceno {
                        inchord = true;
                    }
                }
                CHORDOFF | CHORDOFFEX => {
                    samechord = false;
                    if localvoiceno == voiceno {
                        inchord = false;
                        let (n, d) = (self.fnum[pl], self.fden[pl]);
                        addfract(&mut tied_num, &mut tied_denom, n.wrapping_neg(), d, &mut self.trapped);
                    }
                }
                VOICE => localvoiceno = self.fp[pl],
                _ => {}
            }
            place += 1;
            if self.trapped {
                return;
            }
        }
    }

    fn dyn_is(&self, i: i32, word: &[u8]) -> bool {
        let t = match self.atext.get(self.fpit(i) as usize) {
            Some(t) => t.clone(),
            None => return false,
        };
        let mut p = 0;
        readstr(&t, &mut p, 40) == word
    }

    fn fix_enclosed_note_lengths(&mut self, from: i32, end: i32) {
        let e = end as usize;
        for j in from..end {
            let f = self.f(j);
            if f == NOTE || f == TNOTE || f == REST {
                self.fnum[j as usize] = self.fnum[e];
                self.fden[j as usize] = self.fden[e];
            }
        }
    }

    fn patchup_chordtie(&mut self, chordstart: i32, chordend: i32) {
        let mut i = chordend;
        while i >= chordstart {
            if self.f(i) == NOTE && self.f(i + 1) != TIE {
                self.insertfeature(TIE, 0, 0, 0, i + 1);
            }
            i -= 1;
        }
    }

    pub fn tiefix(&mut self, ties: bool) {
        let mut j = 0;
        let mut inchord = false;
        let mut voiceno = 1;
        let mut chord_num = -1;
        let mut chord_denom = 1;
        while j < self.notes {
            match self.f(j) {
                CHORDON => {
                    inchord = true;
                    chord_num = -1;
                }
                CHORDOFFEX => inchord = false,
                CHORDOFF => {
                    if inchord && chord_num != -1 {
                        self.fnum[j as usize] = chord_num;
                        self.fden[j as usize] = chord_denom;
                    }
                    inchord = false;
                }
                NOTE | REST => {
                    if inchord && chord_num == -1 {
                        chord_num = self.fn_(j);
                        chord_denom = self.fd(j);
                    }
                }
                TIE => {
                    if ties {
                        self.dotie(j, inchord, voiceno);
                    }
                }
                VOICE => voiceno = self.fpit(j),
                _ => {}
            }
            if self.trapped {
                return;
            }
            j += 1;
        }
    }

    fn applygrace(&mut self, place: i32) {
        // applygrace_new (gfact_method is 0: no %%MIDI grace)
        let mut notesinchord = -1;
        let mut j = place;
        let mut start = -1;
        while j < self.notes && start == -1 {
            if self.f(j) == GRACEON {
                start = j;
            }
            j += 1;
        }
        let mut end = -1;
        while j < self.notes && end == -1 {
            if self.f(j) == GRACEOFF {
                end = j;
            }
            j += 1;
        }
        let mut nextinchord = false;
        let mut hostnotestart = -1;
        while hostnotestart == -1 && j < self.notes {
            let f = self.f(j);
            if f == SINGLE_BAR || f == DOUBLE_BAR {
                self.removefeatures(start, end);
                return;
            }
            if f == NOTE || f == REST {
                hostnotestart = j;
            }
            if f == CHORDON {
                nextinchord = true;
            }
            j += 1;
        }
        let mut hostnoteend = -1;
        if nextinchord {
            while hostnoteend == -1 && j < self.notes {
                let f = self.f(j);
                if f == CHORDOFF || f == CHORDOFFEX {
                    hostnoteend = j;
                }
                j += 1;
            }
        } else {
            hostnoteend = hostnotestart;
        }
        if hostnotestart == -1 {
            return;
        }
        let mut grace_num = 0i32;
        let mut grace_denom = 1i32;
        let mut p = start;
        while p <= end {
            match self.f(p) {
                NOTE | REST => {
                    if notesinchord <= 0 {
                        grace_num = grace_num.wrapping_mul(self.fd(p)).wrapping_add(grace_denom.wrapping_mul(self.fn_(p)));
                        grace_denom = grace_denom.wrapping_mul(self.fd(p));
                        reduce(&mut grace_num, &mut grace_denom, &mut self.trapped);
                        if notesinchord == 0 {
                            notesinchord += 1;
                        }
                    }
                }
                CHORDON => notesinchord = 0,
                CHORDOFF => notesinchord = -1,
                _ => {}
            }
            p += 1;
        }
        let hp = hostnotestart;
        let adjusted_num = self.fn_(hp).wrapping_mul(grace_denom).wrapping_mul(self.gfact_denom).wrapping_sub(self.fd(hp).wrapping_mul(grace_num));
        let adjusted_den = self.fd(hp).wrapping_mul(grace_denom).wrapping_mul(self.gfact_denom);
        if adjusted_num <= 0 {
            self.removefeatures(start, end);
            return;
        }
        let mut p = hostnotestart;
        while p <= hostnoteend {
            let f = self.f(p);
            if f == NOTE || f == REST || f == CHORDOFF || f == CHORDOFFEX {
                let (mut a, mut b) = (adjusted_num, adjusted_den);
                reduce(&mut a, &mut b, &mut self.trapped);
                self.fnum[p as usize] = a;
                self.fden[p as usize] = b;
            }
            p += 1;
        }
        let mut fact_num = 1;
        let mut fact_denom = self.gfact_denom;
        reduce(&mut fact_num, &mut fact_denom, &mut self.trapped);
        let mut p = start;
        while p <= end {
            self.lenmul(p, fact_num, fact_denom);
            p += 1;
        }
    }

    fn dograce(&mut self) {
        let mut j = 0;
        while j < self.notes {
            if self.f(j) == GRACEON {
                self.applygrace(j);
            }
            if self.f(j) == SETGRACE {
                self.gfact_method = self.fpit(j);
                self.gfact_num = self.fn_(j);
                self.gfact_denom = self.fd(j);
            }
            if self.trapped {
                return;
            }
            j += 1;
        }
    }

    fn check_for_timesig_preceding_bar_line(&mut self) {
        let mut i = 4;
        while i < self.notes {
            if self.f(i) == TIME && self.f(i + 1) == SINGLE_BAR {
                self.interchange_features(i, i + 1);
            }
            i += 1;
        }
    }
}

#[inline]
fn isdig(c: u8) -> bool {
    c.is_ascii_digit()
}

/// The ornament abcjs plays for these decorators (abc_midi_flattener.js findNoteModifications): of several, the last
/// written (the decorators hold the order they were read in when the ornaments are played: parse.rs).
fn ornament_of(d: &[i32; DECSIZE]) -> i32 {
    let mut best = (0, ORN_NONE);
    for (k, orn) in [(TRILL, ORN_TRILL), (ROLL, ORN_ROLL), (MORDENT, ORN_MORDENT), (PRALLTRILLER, ORN_PRALLTRILLER), (TURN, ORN_TURN), (TRILLH, ORN_TRILLH)] {
        if d[k] > best.0 {
            best = (d[k], orn);
        }
    }
    best.1
}
