//! The score's alignment (src/session/recognition/followScore.ts), in Rust: the dynamic programme
//! that lays a recording's frames on a tune's quavers, each quaver of a free length around the
//! tempo's. The same sums in the same order as the TypeScript it replaced (2026-12-11), in f64,
//! the same ties kept: the same alignment, bit for bit (incremental-decoder/calage, 40 of 40 on
//! the bounds bench), 3.5 times faster with SIMD, 2.2 without.
//!
//! Given per pitch row the cumulative emission over the frames (`c`: row p at p·(frames+1)) and
//! the cumulative score of "not this tune" (`g`), kept here for every tempo and key tried on
//! them (`begin`); the work runs a slice of frames at a time (`run`), the page showing how far
//! it is, then is read back (`finish`).
//!
//! Memory: a quaver ending at frame t reads frames t − d_max to t − d_min only, so the rows
//! before are kept in rings of d_max + 1 rows; the best end is followed as the frames go. What
//! grows with the recording is the lengths chosen (2 bytes a frame and a quaver), for the path.

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct ScoreAligner {
    c: Vec<f64>,
    g: Vec<f64>,
    frames: usize,
    // the alignment in hand
    rows: Vec<usize>,
    pen: Vec<f64>,
    d_min: usize,
    d_max: usize,
    /// rows in the rings: d_max + 1
    ring: usize,
    /// from[t·n + i]: the length of quaver i ending at frame t on the best path there; negative
    /// when it was the first, entered from "not this tune"; 0: none.
    from: Vec<i16>,
    /// by frame s (ring row s % ring): max(best[s, i], g[s]) — what the quaver after i starts
    /// from — and +1 where best won (best >= g), −1 where "not this tune" did.
    m: Vec<f64>,
    sgn: Vec<f64>,
    /// by frame s (ring row s % ring): c of each quaver's pitch row at s.
    cs: Vec<f64>,
    /// per quaver, the best of the frame in hand, and its length (signed)
    b: Vec<f64>,
    arg: Vec<f64>,
    t: usize,
    // the best end so far: total, frame, quaver (−1: none)
    total: f64,
    end_t: usize,
    end_i: i64,
}

#[wasm_bindgen]
impl ScoreAligner {
    #[wasm_bindgen(constructor)]
    pub fn new(c: &[f64], g: &[f64], frames: usize) -> ScoreAligner {
        ScoreAligner {
            c: c.to_vec(),
            g: g.to_vec(),
            frames,
            rows: Vec::new(),
            pen: Vec::new(),
            d_min: 1,
            d_max: 1,
            ring: 2,
            from: Vec::new(),
            m: Vec::new(),
            sgn: Vec::new(),
            cs: Vec::new(),
            b: Vec::new(),
            arg: Vec::new(),
            t: 0,
            total: 0.0,
            end_t: 0,
            end_i: -1,
        }
    }

    /// A new alignment: `rows`, each quaver's pitch row (0..48); `pen`, the length penalty by
    /// length in frames (read at d_min..=d_max).
    pub fn begin(&mut self, rows: &[u32], pen: &[f64], d_min: usize, d_max: usize) {
        let n = rows.len();
        let w = self.frames + 1;
        self.rows = rows.iter().map(|&p| p as usize * w).collect();
        self.pen = pen.to_vec();
        self.d_min = d_min;
        self.d_max = d_max;
        self.ring = d_max + 1;
        let fill = |v: &mut Vec<f64>, len: usize, x: f64| {
            v.clear();
            v.resize(len, x);
        };
        self.from.clear();
        self.from.resize(w * n, 0);
        fill(&mut self.m, self.ring * n, 0.0);
        fill(&mut self.sgn, self.ring * n, -1.0);
        fill(&mut self.cs, self.ring * n, 0.0);
        fill(&mut self.b, n, f64::NEG_INFINITY);
        fill(&mut self.arg, n, 0.0);
        // frame 0: no quaver ends there, so "not this tune" (g[0]) is what any first one starts from
        let g0 = self.g[0];
        for i in 0..n {
            self.m[i] = g0;
            self.cs[i] = self.c[self.rows[i]];
        }
        self.t = 0;
        self.total = self.g[self.frames];
        self.end_t = 0;
        self.end_i = -1;
    }

    /// Runs the alignment up to frame `until` (at most the last); returns the frame reached.
    pub fn run(&mut self, until: usize) -> usize {
        let n = self.rows.len();
        let until = until.min(self.frames);
        let (ring, d_min, d_max) = (self.ring, self.d_min, self.d_max);
        let g_end = self.g[self.frames];
        let mut t = self.t + 1;
        while t <= until {
            let top = d_max.min(t);
            let gt = self.g[t];
            let here = (t % ring) * n;
            for i in 0..n {
                self.cs[here + i] = self.c[self.rows[i] + t];
            }
            self.b.fill(f64::NEG_INFINITY);
            self.arg.fill(0.0);
            // Lengths outer, quavers inner: each length reads whole rows (frame s) in order. Each
            // quaver still tries its lengths shortest first and keeps the first best (v > b), as
            // the TypeScript did.
            let mut k = d_min;
            while k <= top {
                let at = ((t - k) % ring) * n;
                let (mrow, srow, crow) = (&self.m[at..at + n], &self.sgn[at..at + n], &self.cs[at..at + n]);
                let ct = &self.cs[here..here + n];
                let (b, arg) = (&mut self.b, &mut self.arg);
                let pk = self.pen[k];
                let kf = k as f64;
                // quaver 0 follows the last
                {
                    let v = mrow[n - 1] + ct[0] - crow[0] + pk;
                    if v > b[0] {
                        b[0] = v;
                        arg[0] = kf * srow[n - 1];
                    }
                }
                #[cfg(target_feature = "simd128")]
                let from_i = {
                    // two quavers at a time, each lane the scalar sum below in the same order
                    use core::arch::wasm32::*;
                    let (vpk, vk) = (f64x2_splat(pk), f64x2_splat(kf));
                    let mut i = 1;
                    while i + 2 <= n {
                        // SAFETY: i + 1 < n, every row n long
                        unsafe {
                            let mv = v128_load(mrow.as_ptr().add(i - 1) as *const v128);
                            let cv = v128_load(ct.as_ptr().add(i) as *const v128);
                            let rv = v128_load(crow.as_ptr().add(i) as *const v128);
                            let v = f64x2_add(f64x2_sub(f64x2_add(mv, cv), rv), vpk);
                            let bp = b.as_mut_ptr().add(i) as *mut v128;
                            let ap = arg.as_mut_ptr().add(i) as *mut v128;
                            let bv = v128_load(bp);
                            let up = f64x2_gt(v, bv);
                            v128_store(bp, v128_bitselect(v, bv, up));
                            let sv = v128_load(srow.as_ptr().add(i - 1) as *const v128);
                            v128_store(ap, v128_bitselect(f64x2_mul(vk, sv), v128_load(ap), up));
                        }
                        i += 2;
                    }
                    i
                };
                #[cfg(not(target_feature = "simd128"))]
                let from_i = 1;
                for i in from_i..n {
                    // (max(best, g) + c[row, t]) − c[row, s] + pen[k], as the TypeScript summed it
                    let v = mrow[i - 1] + ct[i] - crow[i] + pk;
                    if v > b[i] {
                        b[i] = v;
                        arg[i] = kf * srow[i - 1];
                    }
                }
                k += 1;
            }
            let base = t * n;
            for i in 0..n {
                let bi = self.b[i];
                self.from[base + i] = self.arg[i] as i16;
                let won = bi >= gt;
                self.m[here + i] = if won { bi } else { gt };
                self.sgn[here + i] = if won { 1.0 } else { -1.0 };
                // the best end: frame by frame, quaver by quaver, the first best kept
                let v = bi + g_end - gt;
                if v > self.total {
                    self.total = v;
                    self.end_t = t;
                    self.end_i = i as i64;
                }
            }
            t += 1;
        }
        self.t = until;
        until
    }

    /// The alignment's total, its last quaver's end frame and index (−1: none), then each onset
    /// aligned as (frame, quaver index) pairs, in order. Call once `run` has reached the last
    /// frame.
    pub fn finish(&self) -> Vec<f64> {
        let n = self.rows.len();
        let mut onsets: Vec<(usize, usize)> = Vec::new();
        let (mut t, mut i) = (self.end_t, self.end_i);
        while i >= 0 && t > 0 {
            let k = self.from[t * n + i as usize];
            let s = t - k.unsigned_abs() as usize;
            onsets.push((s, i as usize));
            if k < 0 {
                break;
            }
            t = s;
            i = if i == 0 { n as i64 - 1 } else { i - 1 };
        }
        onsets.reverse();
        let mut out = Vec::with_capacity(3 + 2 * onsets.len());
        out.push(self.total);
        out.push(self.end_t as f64);
        out.push(self.end_i as f64);
        for (f, q) in onsets {
            out.push(f as f64);
            out.push(q as f64);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The TypeScript this replaced (followScore.ts until 2026-12-11), as it was: frame-major,
    /// every length compared again, the best end looked for afterwards.
    fn reference(c: &[f64], g: &[f64], frames: usize, rows: &[u32], pen: &[f64], d_min: usize, d_max: usize) -> Vec<f64> {
        let n = rows.len();
        let w = frames + 1;
        let row_of: Vec<usize> = rows.iter().map(|&p| p as usize * w).collect();
        let mut best = vec![f64::NEG_INFINITY; w * n];
        let mut from = vec![0i16; w * n];
        for t in 1..=frames {
            let top = d_max.min(t);
            for i in 0..n {
                let prev = if i == 0 { n - 1 } else { i - 1 };
                let row = row_of[i];
                let ct = c[row + t];
                let (mut b, mut arg) = (f64::NEG_INFINITY, 0i16);
                for k in d_min..=top {
                    let s = t - k;
                    let via_prev = best[s * n + prev];
                    let via_start = g[s];
                    let v = (if via_prev >= via_start { via_prev } else { via_start }) + ct - c[row + s] + pen[k];
                    if v > b {
                        b = v;
                        arg = if via_prev >= via_start { k as i16 } else { -(k as i16) };
                    }
                }
                best[t * n + i] = b;
                from[t * n + i] = arg;
            }
        }
        let (mut end_t, mut end_i, mut total) = (0usize, -1i64, g[frames]);
        for t in 1..=frames {
            for i in 0..n {
                let v = best[t * n + i] + g[frames] - g[t];
                if v > total {
                    total = v;
                    end_t = t;
                    end_i = i as i64;
                }
            }
        }
        let mut out = vec![total, end_t as f64, end_i as f64];
        let mut onsets = Vec::new();
        let (mut t, mut i) = (end_t, end_i);
        while i >= 0 && t > 0 {
            let k = from[t * n + i as usize];
            let s = t - k.unsigned_abs() as usize;
            onsets.push((s, i as usize));
            if k < 0 {
                break;
            }
            t = s;
            i = if i == 0 { n as i64 - 1 } else { i - 1 };
        }
        onsets.reverse();
        for (f, q) in onsets {
            out.push(f as f64);
            out.push(q as f64);
        }
        out
    }

    /// A small deterministic generator (no dependency).
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> f64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.0 >> 11) as f64 / (1u64 << 53) as f64
        }
    }

    #[test]
    fn same_as_the_typescript_it_replaced() {
        let mut r = Lcg(7);
        for case in 0..12 {
            let frames = 200 + 97 * case;
            let n = 9 + 13 * case;
            let w = frames + 1;
            // cumulative emissions: log shares, a tune's pitch louder now and then
            let mut c = vec![0f64; 48 * w];
            for p in 0..48 {
                for t in 0..frames {
                    let e = (0.01 + r.next() * if r.next() < 0.3 { 0.9 } else { 0.05 }).ln();
                    c[p * w + t + 1] = c[p * w + t] + e;
                }
            }
            let mut g = vec![0f64; w];
            for t in 0..frames {
                g[t + 1] = g[t] + (-2.0 - r.next());
            }
            let rows: Vec<u32> = (0..n).map(|_| (r.next() * 48.0) as u32 % 48).collect();
            let d = 2.5 + case as f64 * 2.0;
            let (d_min, d_max) = (((d * 0.45) as usize).max(1), (d * 2.2).ceil() as usize);
            let mut pen = vec![0f64; d_max + 1];
            for (k, p) in pen.iter_mut().enumerate().skip(d_min) {
                *p = -2.0 * ((k as f64) / d).ln().powi(2);
            }
            let want = reference(&c, &g, frames, &rows, &pen, d_min, d_max);
            let mut a = ScoreAligner::new(&c, &g, frames);
            a.begin(&rows, &pen, d_min, d_max);
            let mut t = 0;
            while t < frames {
                t = a.run(t + 61);
            }
            let got = a.finish();
            assert_eq!(got.len(), want.len(), "case {case}");
            for (x, y) in got.iter().zip(&want) {
                assert_eq!(x.to_bits(), y.to_bits(), "case {case}");
            }
        }
    }
}
