// abccontour — port of abcMIDI's genmidi.c writetrack() and queues.c (abc2midi 4.84, github.com/sshlien/abcmidi):
// the features played into note-on / note-off events, repeats and variant endings included. abcMIDI: Copyright (C)
// 1999 James Allwright, Seymour Shlien and contributors; GPL-2.0-or-later. This file is a derivative work distributed
// under the GNU General Public License, version 2 or (at your option) any later version.
//
// Instead of a MIDI file, each track's note events are kept with the time a reader of the file would find for them
// (the sum of the deltas as written; abc2midi writes a negative delta as its low 7 bits).

use crate::abc::*;
use crate::parse::at;

impl Abc {
    pub fn set_meter(&mut self, n: i32, m: i32) {
        self.mtime_num = n;
        self.mtime_denom = m;
        self.time_num = n;
        self.time_denom = m;
        self.barsize = n;
        if m > 4 {
            self.b_num = m / 4;
            self.b_denom = 1;
        } else {
            self.b_num = 1;
            self.b_denom = cdiv(4, m, &mut self.trapped);
        }
    }

    /// A MIDI event written with the current delta_time (which the caller then zeroes).
    #[inline]
    fn write_delta(&mut self, delta: i32) {
        let d: u32 = if delta < 0 { (delta & 0x7f) as u32 } else { delta as u32 };
        self.file_time = self.file_time.wrapping_add(d);
    }

    fn emit(&mut self, on: bool, delta: i32, note: i32) {
        self.write_delta(delta);
        let t = self.file_time;
        if let Some(tr) = self.tracks.last_mut() {
            tr.push(Ev { on, time: t, note });
        }
    }

    // ---- queues.c
    fn qinit(&mut self) {
        self.qhead = -1;
        self.freehead = 0;
        for i in 0..QSIZE - 1 {
            self.q[i].next = i as i32 + 1;
        }
        self.q[QSIZE - 1].next = -1;
    }

    fn add_to_q(&mut self, num: i32, denom: i32, pitch: i32, chan: i32, effect: i32, d: i32) {
        let mut wait = cdiv(self.div_factor.wrapping_mul(num), denom, &mut self.trapped).wrapping_add(d);
        if self.freehead == -1 {
            return; // "Too many notes in chord"
        }
        let i = self.freehead as usize;
        self.freehead = self.q[i].next;
        self.q[i].pitch = pitch;
        self.q[i].chan = chan;
        self.q[i].effect = effect;
        // walk the list; `prev` is the item whose next is being looked at (None: Qhead)
        let mut prev: Option<usize> = None;
        loop {
            let cur = match prev {
                None => self.qhead,
                Some(p) => self.q[p].next,
            };
            if cur == -1 {
                match prev {
                    None => self.qhead = i as i32,
                    Some(p) => self.q[p].next = i as i32,
                }
                self.q[i].next = -1;
                self.q[i].delay = wait;
                return;
            }
            let c = cur as usize;
            if self.q[c].delay > wait {
                self.q[c].delay = self.q[c].delay - wait - self.notedelay;
                if self.q[c].delay < 0 {
                    self.q[c].delay = 0;
                }
                self.q[i].next = cur;
                self.q[i].delay = wait;
                match prev {
                    None => self.qhead = i as i32,
                    Some(p) => self.q[p].next = i as i32,
                }
                return;
            }
            wait -= self.q[c].delay;
            prev = Some(c);
        }
    }

    fn remove_from_q(&mut self, i: i32) {
        if i == -1 {
            self.exited = true;
            return;
        }
        let iu = i as usize;
        self.qhead = self.q[iu].next;
        self.q[iu].next = self.freehead;
        self.freehead = i;
    }

    fn timestep(&mut self, t: i32, atend: bool) {
        let mut time = t;
        while self.qhead != -1 && self.q[self.qhead as usize].delay < time {
            let h = self.qhead as usize;
            let headtime = self.q[h].delay;
            self.delta_time = self.delta_time.wrapping_add(headtime);
            time -= headtime;
            self.q[h].delay -= headtime; // advanceQ
            if self.q[h].pitch == -1 {
                let _ = atend; // gchord / drum requests: none here
            } else {
                let (dt, p) = (self.delta_time, self.q[h].pitch);
                if self.q[h].effect == 1 {
                    // note_effect() (!bend!): 8 pitch wheel events of delta/8, the note off with what is left, then
                    // one more pitch wheel event with that same delta (the time counted twice in the file)
                    let d8 = dt / 8;
                    for _ in 0..8 {
                        self.write_delta(d8);
                    }
                    let rest = dt.wrapping_sub(d8.wrapping_mul(8));
                    if self.channel < 16 {
                        self.emit(false, rest, p);
                    }
                    self.write_delta(rest);
                } else if self.channel < 16 {
                    // (effect 10, !shape!, has its own writer; taken as a plain note off here)
                    self.emit(false, dt, p);
                }
                self.delta_time = 0;
            }
            self.remove_from_q(self.qhead);
        }
        if self.qhead != -1 {
            let h = self.qhead as usize;
            self.q[h].delay -= time;
        }
        self.delta_time = self.delta_time.wrapping_add(time).wrapping_sub(self.totalnotedelay);
    }

    fn clear_q(&mut self) {
        let mut time = 0;
        while self.qhead != -1 && self.q[self.qhead as usize].pitch == -1 {
            let i = self.qhead as usize;
            time += self.q[i].delay;
            self.qhead = self.q[i].next;
            self.q[i].next = self.freehead;
            self.freehead = i as i32;
        }
        if self.qhead != -1 {
            self.timestep(time, true);
        }
        while self.qhead != -1 {
            let d = self.q[self.qhead as usize].delay;
            self.timestep(d + 1, true);
            if self.exited {
                return;
            }
        }
        self.timestep(25, false);
    }

    // ---- genmidi.c
    fn delay(&mut self, a: i32, b: i32, c: i32) {
        let tr = &mut self.trapped;
        let da = self.div_factor.wrapping_mul(a);
        let mut dt = cdiv(da, b, tr).wrapping_add(c);
        self.err_num = self.err_num.wrapping_mul(b).wrapping_add(crem(da, b, tr).wrapping_mul(self.err_denom));
        self.err_denom = self.err_denom.wrapping_mul(b);
        let (mut x, mut y) = (self.err_num, self.err_denom);
        reduce(&mut x, &mut y, tr);
        self.err_num = x;
        self.err_denom = y;
        dt = dt.wrapping_add(cdiv(self.err_num, self.err_denom, tr));
        self.err_num = crem(self.err_num, self.err_denom, tr);
        if self.trapped {
            return;
        }
        self.timestep(dt, false);
    }

    fn findchannel(&mut self) -> i32 {
        let mut j = 0;
        while j < 16 && self.channel_in_use[j] != 0 {
            j += 1;
        }
        if j >= 16 && self.no_more_free_channels == 0 {
            self.no_more_free_channels = 1;
            j = 0;
        }
        if j < 19 {
            self.channel_in_use[j] = 1;
        }
        j as i32
    }

    fn findvoice(&mut self, initplace: i32, voice: i32) -> i32 {
        let mut j = initplace;
        while j < self.notes {
            let f = self.f(j);
            if f == PART {
                j = self.partbreak(j);
                if voice == 1 {
                    return j;
                }
                j += 1;
            } else if f == VOICE && self.fpit(j) == voice {
                return j;
            } else {
                j += 1;
            }
        }
        j
    }

    /// partbreak(): at a part label, on to the next part of the header's P: list (if there is one).
    fn partbreak(&mut self, place: i32) -> i32 {
        let mut newplace = place;
        if self.parts != -1 {
            newplace = self.findpart(newplace);
        }
        self.partlabel = self.fpit(newplace) - b'A' as i32;
        newplace
    }

    fn findpart(&mut self, _j: i32) -> i32 {
        self.partno += 1;
        let label = |a: &Abc, k: i32| at(&a.part, k as usize) as i32 - b'A' as i32;
        if self.partno < self.parts {
            self.partlabel = label(self, self.partno);
        }
        // (a label outside A-Z cannot come from read_spec; skipped like an undefined part)
        while self.partno < self.parts && (!(0..26).contains(&self.partlabel) || self.part_start[self.partlabel as usize] == -1) {
            self.partno += 1;
            if self.partno < self.parts {
                self.partlabel = label(self, self.partno);
            }
        }
        if self.partno >= self.parts {
            self.notes
        } else {
            let l = self.partlabel as usize;
            self.part_count[l] += 1;
            self.part_start[l]
        }
    }

    fn checkbar(&mut self, _pass: i32) {
        if self.bar_num > 0 {
            self.barno += 1;
        }
        self.bar_num = 0;
        self.bar_denom = 1;
    }

    fn softcheckbar(&mut self, pass: i32) {
        if self.barchecking != 0
            && (self.bar_num.wrapping_sub(self.barsize.wrapping_mul(self.bar_denom)) >= 0 || self.barno <= 0)
        {
            self.checkbar(pass);
        }
    }

    fn inlist(&self, place: i32, passno: i32) -> bool {
        let d = self.fd(place);
        if d != 0 {
            return passno == d;
        }
        let empty = Vec::new();
        let p = self.atext.get(self.fpit(place) as usize).unwrap_or(&empty);
        let mut i = 0;
        let mut found = false;
        while !found && at(p, i) != 0 {
            if !at(p, i).is_ascii_digit() {
                found = true;
            }
            let a = crate::parse::readnump(p, &mut i);
            if passno == a {
                found = true;
            }
            if at(p, i) == b'-' {
                i += 1;
                let b = crate::parse::readnump(p, &mut i);
                if passno >= a && passno <= b {
                    found = true;
                }
            }
            if at(p, i) == b',' {
                i += 1;
            }
        }
        found
    }

    fn starttrack(&mut self, tracknum: usize, noteson: bool) {
        self.transpose = 0;
        let (n, m) = (self.header_time_num, self.header_time_denom);
        self.set_meter(n, m);
        self.div_factor = DIV;
        self.qinit();
        self.partno = -1;
        self.partlabel = -1;
        self.part_count = [0; 26];
        if noteson {
            self.channel = self.trackdescriptor[tracknum].midichannel;
            if self.channel == -1 {
                self.channel = self.findchannel();
                self.trackdescriptor[tracknum].midichannel = self.channel;
            }
            if (0..19).contains(&self.channel) {
                self.channel_in_use[self.channel as usize] = 1;
            }
        } else {
            self.channel = 0;
        }
    }

    fn noteon(&mut self, j: i32) {
        let pitch = if self.channel == 9 { self.fpit(j) } else { self.fpit(j) + self.transpose + self.global_transpose };
        if self.channel < 16 {
            let dt = self.delta_time;
            self.emit(true, dt, pitch);
        }
        self.delta_time = 0;
    }

    /// A note with an ornament played as abcjs plays it (Cadence's abcjs patch, abc_midi_flattener.js
    /// doModifiedNotes; abcjs is MIT, Paul Rosen and Gregory Dyke): its notes, each started where abcjs starts it and
    /// as long, in ticks (abcjs's shortest note, 1/32 of a whole note, is div_factor / 8), each ended 1 tick early
    /// like every note here (d). The time gone through is kept in orn_advanced, for the delay of the note (or of its
    /// chord) to take it off. A trill's last note may run past the note's end, as abcjs's does.
    #[allow(clippy::too_many_arguments)]
    fn play_ornament(&mut self, orn: i32, pitch: i32, num: i32, denom: i32, ch: i32, effect: i32, d: i32) {
        let total = cdiv(self.div_factor.wrapping_mul(num), denom, &mut self.trapped);
        let s = self.div_factor / 8;
        if self.trapped || s <= 0 {
            return;
        }
        // (start, length, pitch) of each note
        let mut notes: Vec<(i32, i32, i32)> = Vec::new();
        match orn {
            ORN_TRILL | ORN_TRILLH => {
                // the note above (a tone; trillh: a semitone) and the note in turn, from above
                let up = if orn == ORN_TRILL { 2 } else { 1 };
                let (mut t, mut k) = (0, 0);
                while t < total {
                    notes.push((t, s, if k % 2 == 0 { pitch + up } else { pitch }));
                    t += s;
                    k += 1;
                }
            }
            ORN_ROLL => {
                // the note again and again, a 1/32 note every 1/16
                let mut t = 0;
                while t < total {
                    notes.push((t, s, pitch));
                    t += 2 * s;
                }
            }
            ORN_PRALLTRILLER | ORN_MORDENT => {
                // the note, a tone above (pralltriller) or below (mordent), the note for what is left
                let other = if orn == ORN_PRALLTRILLER { pitch + 2 } else { pitch - 2 };
                notes.push((0, s, pitch));
                notes.push((s, s, other));
                notes.push((2 * s, total - 2 * s, pitch));
            }
            ORN_TURN => {
                // a tone above, the note, a semitone below, the note: a quarter of its length each
                let q = total / 4;
                notes.push((0, q, pitch + 2));
                notes.push((q, q, pitch));
                notes.push((2 * q, q, pitch - 1));
                notes.push((3 * q, q, pitch));
            }
            _ => {}
        }
        let mut at = 0;
        for (t, len, p) in notes {
            if len <= 0 {
                continue;
            }
            if t > at {
                self.timestep(t - at, false);
                at = t;
            }
            if self.channel < 16 {
                let dt = self.delta_time;
                self.emit(true, dt, p);
            }
            self.delta_time = 0;
            let df = self.div_factor;
            self.add_to_q(len, df, p, ch, effect, d);
        }
        self.orn_advanced += at;
    }

    /// The note of the chord opening at j that is played: its highest (the melody, as a tune is usually written).
    fn chord_choice(&self, j: i32) -> i32 {
        let mut best = -1;
        let mut i = j + 1;
        while i < self.notes {
            let f = self.f(i);
            if f == CHORDOFF || f == CHORDOFFEX {
                break;
            }
            if f == NOTE || f == TNOTE {
                if best < 0 || self.fpit(i) > self.fpit(best) {
                    best = i;
                }
            }
            i += 1;
        }
        best
    }

    /// writetrack(), repeats read as abcjs reads them: the voice's features laid out in the order they are played
    /// (repeats.rs),
    /// repeat signs as plain bars, its ties joined there (a note tied into the first note of a repeat is tied the
    /// first time only), then played straight through.
    pub fn writetrack(&mut self, xtrack: i32) {
        let td = self.trackdescriptor[xtrack as usize];
        let several = xtrack == 0 && self.ntracks > 1;
        if several {
            // the first track of a file of several, which plays no note
            return self.writetrack_inner(xtrack);
        }
        let order = self.abcjs_order(td.voicenum);
        let len = order.len();
        let cap = len + 8;
        let mut ft = vec![0; cap];
        let mut fp = vec![0; cap];
        let mut fnum = vec![0; cap];
        let mut fden = vec![0; cap];
        let mut fpl = vec![0; cap];
        let mut forn = vec![0; cap];
        let mut n = 0;
        for &j in &order {
            let mut f = self.f(j);
            match f {
                PLAY_ON_REP | VOICE | PART => continue,
                BAR_REP | REP_BAR | DOUBLE_REP => f = DOUBLE_BAR,
                _ => {}
            }
            let (i, ju) = (n, j as usize);
            ft[i] = f;
            fp[i] = self.fp[ju];
            fnum[i] = self.fnum[ju];
            fden[i] = self.fden[ju];
            fpl[i] = self.fpl[ju];
            forn[i] = self.forn[ju];
            n += 1;
        }
        // the tape in place of the feature list, one voice (VOICE 1 everywhere: no voice features left)
        std::mem::swap(&mut self.ft, &mut ft);
        std::mem::swap(&mut self.fp, &mut fp);
        std::mem::swap(&mut self.fnum, &mut fnum);
        std::mem::swap(&mut self.fden, &mut fden);
        std::mem::swap(&mut self.fpl, &mut fpl);
        std::mem::swap(&mut self.forn, &mut forn);
        let (notes, maxnotes, voicesused) = (self.notes, self.maxnotes, self.voicesused);
        self.notes = n as i32;
        self.maxnotes = cap as i32;
        self.voicesused = 0;
        self.tiefix(true);
        self.writetrack_inner(xtrack);
        std::mem::swap(&mut self.ft, &mut ft);
        std::mem::swap(&mut self.fp, &mut fp);
        std::mem::swap(&mut self.fnum, &mut fnum);
        std::mem::swap(&mut self.fden, &mut fden);
        std::mem::swap(&mut self.fpl, &mut fpl);
        std::mem::swap(&mut self.forn, &mut forn);
        self.notes = notes;
        self.maxnotes = maxnotes;
        self.voicesused = voicesused;
    }

    fn writetrack_inner(&mut self, xtrack: i32) {
        self.tracks.push(Vec::new());
        self.file_time = 0;
        let mut timekey = true;
        self.delta_time = 1;
        let mut trackvoice;
        let mut noteson = true;
        let mut in_varend = false;
        let mut maxpass = 2;
        self.notedelay = self.staticnotedelay;
        self.chordattack = self.staticchordattack;
        self.trim_num = 0;
        self.trim_denom = 1;
        let mut graceflag = false;
        self.channel_in_use[9] = 1;
        let mut effecton = 0;
        let td = self.trackdescriptor[xtrack as usize];
        trackvoice = td.voicenum;
        if xtrack == 0 && self.ntracks > 1 {
            // type 1 files have no notes in their first track
            noteson = false;
            trackvoice = 1;
            timekey = false;
        }
        let _ = timekey;
        self.starttrack(xtrack as usize, noteson);
        let mut inchord = false;
        let mut j = 0;
        if self.voicesused != 0 && trackvoice != 1 {
            j = self.findvoice(j, trackvoice);
        }
        // the one note of a chord played (its highest, chord_choice)
        let mut chosen: i32 = -1;
        self.barno = 0;
        self.bar_num = 0;
        self.bar_denom = 1;
        self.err_num = 0;
        self.err_denom = 1;
        let mut pass = 1;
        let mut state = (j, self.barno, self.div_factor, self.transpose, self.channel);
        let mut slurring = false;
        let mut expect_repeat = false;
        // uninitialised locals in C whose address is taken: on the shadow stack, they keep what the previous
        // track left there (it matters when a chord left open in that track leaves notecount > 1)
        let mut note_num: i32 = self.wt_note_num;
        let mut note_denom: i32 = self.wt_note_denom;
        while j < self.notes {
            if self.trapped || self.exited {
                self.wt_note_num = note_num;
                self.wt_note_denom = note_denom;
                return;
            }
            let fj = self.f(j);
            if chosen >= 0 && inchord && (fj == NOTE || fj == TNOTE) && j != chosen {
                j += 1;
                continue;
            }
            match fj {
                NOTE => {
                    // Ornaments::Played: an ornament marked on the note is played instead (play_ornament); not with a
                    // %%MIDI trim or expand (abc2midi's trim is on, of 0: no trim)
                    let mut orn = if self.ornaments_played && self.channel != 9 && self.trim_num == 0 && self.expand == 0 && !graceflag {
                        self.forn[j as usize]
                    } else {
                        ORN_NONE
                    };
                    if noteson {
                        if inchord {
                            self.notecount += 1;
                            if self.notecount > 1 {
                                // chordattack 0: no random spread
                                self.delta_time = self.delta_time.wrapping_add(self.notedelay);
                                self.totalnotedelay += self.notedelay;
                            }
                        }
                        if orn == ORN_NONE {
                            self.noteon(j);
                        }
                        let ch = self.channel;
                        let d = -self.totalnotedelay - 1;
                        if ch == 9 {
                            let (n, dd, p) = (self.fn_(j), self.fd(j), self.fpit(j));
                            self.add_to_q(n, dd, p, ch, 0, d);
                        } else {
                            let ju = j as usize;
                            if self.notecount > 1
                                && note_num.wrapping_mul(self.fden[ju]) != note_denom.wrapping_mul(self.fnum[ju])
                            {
                                self.fnum[ju] = note_num;
                                self.fden[ju] = note_denom;
                            }
                            note_num = self.fnum[ju];
                            note_denom = self.fden[ju];
                            if slurring && self.f(j + 2) == SLUR_OFF {
                                slurring = false;
                            }
                            let pitch = self.fp[ju] + self.transpose + self.global_transpose;
                            if orn != ORN_NONE && note_denom <= 0 {
                                orn = ORN_NONE; // left to abc2midi's own end of it below
                                self.noteon(j);
                            }
                            if orn != ORN_NONE {
                                self.play_ornament(orn, pitch, note_num, note_denom, ch, effecton, d);
                            } else if self.trim != 0 && !slurring && !graceflag {
                                let (mut tn, mut tdn) = (note_num, note_denom);
                                if tn.wrapping_mul(self.trim_denom) > self.trim_num.wrapping_mul(tdn) {
                                    addfract(&mut tn, &mut tdn, -self.trim_num, self.trim_denom, &mut self.trapped);
                                }
                                if tdn <= 0 {
                                    // "note length denominator is zero or less": exit(1)
                                    self.exited = true;
                                    return;
                                }
                                self.add_to_q(tn, tdn, pitch, ch, effecton, d);
                            } else if self.expand != 0 {
                                let (mut tn, mut tdn) = (note_num, note_denom);
                                addfract(&mut tn, &mut tdn, self.expand_num, self.expand_denom, &mut self.trapped);
                                self.add_to_q(tn, tdn, pitch, ch, effecton, d);
                            } else {
                                self.add_to_q(note_num, note_denom, pitch, ch, effecton, d);
                            }
                        }
                    }
                    if !inchord {
                        let (n, d) = (self.fn_(j), self.fd(j));
                        let gone = std::mem::take(&mut self.orn_advanced);
                        self.delay(n, d, -gone);
                        self.addunits(n, d);
                        self.notecount = 0;
                        self.totalnotedelay = 0;
                    }
                    effecton = 0;
                }
                TNOTE => {
                    if noteson {
                        self.noteon(j);
                        let ch = self.channel;
                        let d = -self.totalnotedelay - 1;
                        let (n, dd) = (self.fn_(j), self.fd(j));
                        let p = if ch == 9 { self.fpit(j) } else { self.fpit(j) + self.transpose + self.global_transpose };
                        self.add_to_q(n, dd, p, ch, if ch == 9 { 0 } else { effecton }, d);
                        effecton = 0;
                    }
                }
                REST => {
                    if !inchord {
                        let (n, d) = (self.fn_(j), self.fd(j));
                        self.delay(n, d, 0);
                        self.addunits(n, d);
                    }
                }
                CHORDON => {
                    inchord = true;
                    chosen = self.chord_choice(j);
                }
                CHORDOFF | CHORDOFFEX => {
                    inchord = false;
                    let (n, d) = (self.fn_(j), self.fd(j));
                    let gone = std::mem::take(&mut self.orn_advanced);
                    self.delay(n, d, -gone);
                    self.totalnotedelay = 0;
                    self.notecount = 0;
                    self.notedelay = self.staticnotedelay;
                    self.chordattack = self.staticchordattack;
                    note_num = n;
                    note_denom = d;
                    self.addunits(n, d);
                    if self.trim != 0 && note_num.wrapping_mul(self.trim_denom) > self.trim_num.wrapping_mul(note_denom) {
                        addfract(&mut note_num, &mut note_denom, -self.trim_num, self.trim_denom, &mut self.trapped);
                    }
                }
                PART => {
                    in_varend = false;
                    j = self.findvoice(j, trackvoice);
                }
                VOICE => {
                    j = self.findvoice(j, trackvoice);
                }
                SINGLE_BAR => self.checkbar(pass),
                DOUBLE_BAR => {
                    in_varend = false;
                    self.softcheckbar(pass);
                }
                BAR_REP => {
                    in_varend = false;
                    self.softcheckbar(pass);
                    state = (j, self.barno, self.div_factor, self.transpose, self.channel);
                    expect_repeat = true;
                    pass = 1;
                    maxpass = 2;
                }
                REP_BAR => {
                    in_varend = false;
                    self.softcheckbar(pass);
                    if pass == 1 {
                        if expect_repeat {
                            pass += 1;
                            j = state.0;
                            self.barno = state.1;
                            self.div_factor = state.2;
                            self.transpose = state.3;
                            self.channel = state.4;
                            slurring = false;
                            expect_repeat = false;
                        }
                    } else if pass < maxpass {
                        expect_repeat = false;
                        pass += 1;
                        j = state.0;
                        self.barno = state.1;
                        self.div_factor = state.2;
                        self.transpose = state.3;
                        self.channel = state.4;
                        slurring = false;
                    }
                }
                PLAY_ON_REP => {
                    let mut passnum = -1;
                    if expect_repeat || pass > 1 {
                        passnum = pass;
                    }
                    if passnum == -1 {
                        passnum = 1;
                    }
                    if !self.inlist(j, passnum) {
                        j += 1;
                        if self.f(j) == VOICE {
                            j = self.findvoice(j, trackvoice);
                        }
                        while j < self.notes {
                            let f = self.f(j);
                            if f == REP_BAR || f == BAR_REP || f == PART || f == DOUBLE_BAR || f == THICK_THIN || f == THIN_THICK || f == PLAY_ON_REP {
                                break;
                            }
                            j += 1;
                            if self.f(j) == VOICE {
                                j = self.findvoice(j, trackvoice);
                            }
                        }
                        self.barno += 1;
                        if j != self.notes && self.f(j) == PART {
                            j -= 1;
                        }
                    } else {
                        in_varend = true;
                        if maxpass < 4 {
                            maxpass = pass + 1;
                        }
                    }
                }
                DOUBLE_REP => {
                    in_varend = false;
                    self.softcheckbar(pass);
                    if pass > 1 {
                        expect_repeat = true;
                        state = (j, self.barno, self.div_factor, self.transpose, self.channel);
                        pass = 1;
                        maxpass = 2;
                    } else if !expect_repeat {
                        expect_repeat = true;
                        state = (j, self.barno, self.div_factor, self.transpose, self.channel);
                        pass = 1;
                    } else {
                        j = state.0;
                        self.barno = state.1;
                        self.div_factor = state.2;
                        self.transpose = state.3;
                        self.channel = state.4;
                        slurring = false;
                        pass += 1;
                    }
                }
                ARPEGGIO => {
                    self.notedelay = 3 * self.staticnotedelay;
                    self.chordattack = 3 * self.staticchordattack;
                }
                GRACEON => graceflag = true,
                GRACEOFF => graceflag = false,
                TIME => {
                    if timekey {
                        self.barchecking = self.fpit(j);
                        let (n, d) = (self.fn_(j), self.fd(j));
                        self.set_meter(n, d);
                    }
                }
                TEMPO => {
                    // a set_tempo meta event: written with delta_time in a single-track file
                    if xtrack == 0 && self.ntracks == 1 {
                        let dt = self.delta_time;
                        self.write_delta(dt);
                        self.delta_time = 0;
                    }
                }
                CHANNEL => self.channel = self.fpit(j),
                TRANSPOSE => self.transpose = self.fpit(j),
                GTRANSPOSE => self.global_transpose = self.fpit(j),
                RTRANSPOSE => self.global_transpose += self.fpit(j),
                SLUR_ON => slurring = true,
                SLUR_OFF => slurring = false,
                SETTRIM => {
                    self.trim_num = self.fn_(j);
                    self.trim_denom = self.fd(j);
                    self.trim = (self.trim_num > 0) as i32;
                }
                EXPAND => {
                    self.expand_num = self.fn_(j);
                    self.expand_denom = self.fd(j);
                    if self.expand_num > 0 {
                        self.trim = 0;
                        self.expand = 1;
                    } else {
                        self.expand = 0;
                    }
                }
                EFFECT => {
                    effecton = if self.fpit(j) == 1 { 1 } else { 10 };
                }
                _ => {}
            }
            let _ = in_varend;
            j += 1;
        }
        self.wt_note_num = note_num;
        self.wt_note_denom = note_denom;
        self.clear_q();
    }
}
