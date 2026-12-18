// The alignment of a query contour with a setting's contour.
//
// Derived from FolkFriend's query engine (query/nw.rs, query/nw_simd.rs) by Tom Wyllie
// (https://github.com/TomWyllie/folkfriend, GPL-3.0), as modified for Cadence in the fork
// folkfriend-src (2026-09-01: byte comparison, the accumulator kept in a register; four and
// eight alignments per vector). Same arithmetic, bit for bit: match +2, mismatch -2, gap -1,
// the lattice's last column read as a running maximum, score 0.5 * best / n, n the SHORTER
// length, computed in f32 in that order. New here: sixteen alignments per vector (signed
// 8-bit cells with an offset, the substitution read from a per-row profile) when the query
// is short enough (n <= 84: every window of the bench); and the weighted variant
// (per-query-symbol weights, fixed point) that reduces to the same score when every weight
// is one; and the LOOP (score_loop, `ext` of score_batch): a setting's contour read again from
// its start after its end, so that a window over the end of a tune and its repeat aligns
// (2026-12-16; the measurements where the index search sets it, src/session/sessionConfig.ts).

pub const MATCH: i32 = 2;
pub const MISMATCH: i32 = -2;
pub const GAP: i32 = -1;

/// Fixed-point unit of a query symbol's weight: weight 1.0 = WEIGHT_ONE.
pub const WEIGHT_ONE: i32 = 16;

/// FolkFriend's score of `a` against `b` (bytes; the shorter one is the lattice's columns).
pub fn score(a: &[u8], b: &[u8]) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    // b at least as long as a (equal lengths: as given)
    let (a, b) = if a.len() > b.len() { (b, a) } else { (a, b) };
    lattice(a, b.iter().copied())
}

/// The score of the query `a` against the setting `b` read in a LOOP: its contour starts again
/// after its last symbol, for `ext` more symbols — a window that runs over the end of a tune
/// into its repeat aligns as a whole. Exactly `score(a, b')`, b' the contour followed by its own
/// beginning (cycled) up to `b.len() + ext` symbols, which is at least as long as `a`: the
/// query is the lattice's columns, the score is over its length.
pub fn score_loop(a: &[u8], b: &[u8], ext: usize) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    debug_assert!(b.len() + ext >= a.len());
    let l = b.len();
    lattice(a, (0..l + ext).map(|r| b[r % l]))
}

/// The lattice of FolkFriend's score, `a` its columns, `rows` the other sequence.
fn lattice(a: &[u8], rows: impl Iterator<Item = u8>) -> f32 {
    let n = a.len();
    let mut row: Vec<i32> = vec![0; n + 1];
    let mut acc: i32 = 0;
    for bc in rows {
        let mut prev_diag: i32 = 0;
        let mut left: i32 = 0;
        for (&ac, cell) in a[..n - 1].iter().zip(row[1..n].iter_mut()) {
            let curr_diag = prev_diag;
            prev_diag = *cell;
            let sub = curr_diag + if ac == bc { MATCH } else { MISMATCH };
            let v = sub.max(left.max(prev_diag) + GAP);
            *cell = v;
            left = v;
            acc = acc.max(prev_diag);
        }
        // the last column: the cell written there IS the running maximum
        let curr_diag = prev_diag;
        let prev = acc;
        let sub = curr_diag + if a[n - 1] == bc { MATCH } else { MISMATCH };
        let cell = sub.max(left.max(prev) + GAP);
        acc = cell.max(prev);
    }
    row[n] = acc;
    let high = *row.iter().max().unwrap_or(&0) as f32;
    0.5 * high / n as f32
}

/// The weighted score (for later research; not FolkFriend's): every query symbol carries a
/// weight (fixed point, WEIGHT_ONE = 1.0) multiplying its match or mismatch; gaps cost
/// WEIGHT_ONE; normalised by the query's total weight when the query is the shorter
/// sequence, by WEIGHT_ONE per setting symbol otherwise. All weights WEIGHT_ONE: every cell
/// is WEIGHT_ONE times FolkFriend's (a power of two), so the score is the same f32.
pub fn score_weighted(query: &[u8], weights: &[i32], setting: &[u8]) -> f32 {
    if query.is_empty() || setting.is_empty() {
        return 0.0;
    }
    let query_cols = query.len() <= setting.len();
    let (a, b) = if query_cols { (query, setting) } else { (setting, query) };
    let n = a.len();
    let wcol = |c: usize| if query_cols { weights[c] } else { WEIGHT_ONE };
    let mut row: Vec<i32> = vec![0; n + 1];
    let mut acc: i32 = 0;
    for (r, &bc) in b.iter().enumerate() {
        let wrow = if query_cols { WEIGHT_ONE } else { weights[r] };
        let mut prev_diag: i32 = 0;
        let mut left: i32 = 0;
        for col in 1..n {
            let curr_diag = prev_diag;
            prev_diag = row[col];
            let w = if query_cols { wcol(col - 1) } else { wrow };
            let sub = curr_diag + w * if a[col - 1] == bc { MATCH } else { MISMATCH };
            let v = sub.max(left.max(prev_diag) + GAP * WEIGHT_ONE);
            row[col] = v;
            left = v;
            acc = acc.max(prev_diag);
        }
        let curr_diag = prev_diag;
        let prev = acc;
        let w = if query_cols { wcol(n - 1) } else { wrow };
        let sub = curr_diag + w * if a[n - 1] == bc { MATCH } else { MISMATCH };
        let cell = sub.max(left.max(prev) + GAP * WEIGHT_ONE);
        acc = cell.max(prev);
    }
    row[n] = acc;
    let high = *row.iter().max().unwrap_or(&0) as f32;
    let norm: i32 = if query_cols { weights.iter().sum() } else { n as i32 * WEIGHT_ONE };
    if norm <= 0 {
        return 0.0;
    }
    0.5 * high / norm as f32
}
/// Lanes of the widest kernel this build has for a query of `n` symbols (every setting at
/// least `n` long): 16 (8-bit cells, n <= MAX_N_I8), 8 (16-bit cells), or 1 (scalar).
pub fn lanes_for(n: usize) -> usize {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        if n <= MAX_N_I8 {
            return 16;
        }
        if n < MAX_N_I16 {
            return 8;
        }
    }
    let _ = n;
    1
}

/// The 8-bit kernel's bound (i8_profile): every query of the bench is shorter.
pub const MAX_N_I8: usize = 84;
/// FolkFriend's bound for its 16-bit kernel.
pub const MAX_N_I16: usize = 10_000;

/// Scores `a` (the query, n symbols) against `bs`, `lanes` at a time as lanes_for says:
/// `ext` 0, every one at least n long, out[k] = score(a, bs[k]); `ext` > 0, every one read in a
/// loop (score_loop), none empty and each at least n long once `ext` is added.
pub fn score_batch(a: &[u8], bs: &[&[u8]], ext: usize, out: &mut [f32]) {
    let lanes = lanes_for(a.len());
    let mut k = 0;
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        // the tail padded with its last setting, the padding's scores dropped
        let run = |k: &mut usize, out: &mut [f32], f: &dyn Fn(&[&[u8]]) -> Vec<f32>| {
            while *k < bs.len() {
                let last = bs[bs.len() - 1];
                let chunk: Vec<&[u8]> = (0..lanes).map(|i| if *k + i < bs.len() { bs[*k + i] } else { last }).collect();
                let s = f(&chunk);
                let m = (bs.len() - *k).min(lanes);
                out[*k..*k + m].copy_from_slice(&s[..m]);
                *k += m;
            }
        };
        match lanes {
            16 => run(&mut k, out, &|c| simd::i8_profile(a, c, ext)),
            8 => run(&mut k, out, &|c| simd::x8(a, std::array::from_fn(|i| c[i]), ext).to_vec()),
            _ => {}
        }
    }
    let _ = lanes;
    while k < bs.len() {
        out[k] = if ext == 0 { score(a, bs[k]) } else { score_loop(a, bs[k], ext) };
        k += 1;
    }
}
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use core::arch::wasm32::*;

    // One row of the lattice for every lane; `active` all ones for the lanes still running
    // (a finished lane keeps its cells and its accumulator, as the scalar version stops).
    macro_rules! lattice {
        ($name:ident, $lanes:expr, $splat:ident, $add:ident, $max:ident, $eq:ident, $mk:ident, $lane_t:ty, $extract:ident) => {
            pub fn $name(a: &[u8], bs: [&[u8]; $lanes], ext: usize) -> [f32; $lanes] {
                let n = a.len();
                // a lane's rows: its contour, then (ext > 0) its beginning again, read in a loop
                let lens: [usize; $lanes] = std::array::from_fn(|k| bs[k].len() + if bs[k].is_empty() { 0 } else { ext });
                debug_assert!(n > 0 && lens.iter().all(|&m| m >= n));
                let m_min = *lens.iter().min().unwrap();
                let m_max = *lens.iter().max().unwrap();
                let vmatch = $splat(super::MATCH as $lane_t);
                let vmiss = $splat(super::MISMATCH as $lane_t);
                let vgap = $splat(super::GAP as $lane_t);
                let cols: Vec<v128> = a.iter().map(|&c| $splat(c as $lane_t)).collect();
                let mut rows: Vec<v128> = vec![$splat(0); n + 1];
                let mut acc = $splat(0);
                let mut row = 0usize;
                while row < m_max {
                    let masked = row >= m_min;
                    let bc = $mk(std::array::from_fn(|k| if row < lens[k] { bs[k][row % bs[k].len()] as $lane_t } else { 0 }));
                    let active = if masked { $mk(std::array::from_fn(|k| if row < lens[k] { -1 } else { 0 })) } else { $splat(-1) };
                    let mut prev_diag = $splat(0);
                    let mut left = $splat(0);
                    if !masked {
                        for col in 1..n {
                            let curr_diag = prev_diag;
                            prev_diag = rows[col];
                            let s = v128_bitselect(vmatch, vmiss, $eq(cols[col - 1], bc));
                            let v = $max($add(curr_diag, s), $add($max(left, prev_diag), vgap));
                            acc = $max(acc, prev_diag);
                            rows[col] = v;
                            left = v;
                        }
                        let curr_diag = prev_diag;
                        let prev = acc;
                        let s = v128_bitselect(vmatch, vmiss, $eq(cols[n - 1], bc));
                        let v = $max($add(curr_diag, s), $add($max(left, prev), vgap));
                        acc = $max(v, prev);
                    } else {
                        for col in 1..n {
                            let curr_diag = prev_diag;
                            prev_diag = rows[col];
                            let s = v128_bitselect(vmatch, vmiss, $eq(cols[col - 1], bc));
                            let v = $max($add(curr_diag, s), $add($max(left, prev_diag), vgap));
                            let v = v128_bitselect(v, prev_diag, active);
                            acc = v128_bitselect($max(acc, prev_diag), acc, active);
                            rows[col] = v;
                            left = v;
                        }
                        let curr_diag = prev_diag;
                        let prev = acc;
                        let s = v128_bitselect(vmatch, vmiss, $eq(cols[n - 1], bc));
                        let v = $max($add(curr_diag, s), $add($max(left, prev), vgap));
                        acc = v128_bitselect($max(v, prev), acc, active);
                    }
                    row += 1;
                }
                rows[n] = acc;
                let mut best = $splat(0); // rows[0] is never written: 0 is in the maximum
                for r in &rows {
                    best = $max(best, *r);
                }
                let norm = n as f32;
                let lanes: [$lane_t; $lanes] = $extract(best);
                std::array::from_fn(|k| 0.5 * lanes[k] as i32 as f32 / norm)
            }
        };
    }

    fn mk8(v: [i16; 8]) -> v128 {
        i16x8(v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7])
    }
    fn ex8(v: v128) -> [i16; 8] {
        let mut out = [0i16; 8];
        unsafe { v128_store(out.as_mut_ptr() as *mut v128, v) };
        out
    }

    lattice!(x8, 8, i16x8_splat, i16x8_add, i16x8_max, i16x8_eq, mk8, i16, ex8);

    /// 16 settings, cells signed bytes minus an offset o = max(0, 2n - 127) (true range
    /// [-(n-1), 2n] -> [-128, 127] for n <= 85), the substitution read from a per-row profile
    /// (for each of the 12 pitch classes, +2 where the lane's symbol is it, -2 elsewhere):
    /// five vector operations a cell. A substitution clamped at -128 is under the gap term,
    /// which is at least -(n-1) - o: it cannot win. Every `bs` at least n long once `ext` is
    /// added (ext > 0: read in a loop, as score_loop), n <= MAX_N_I8, `a` pitch classes 0..11.
    pub fn i8_profile(a: &[u8], bs: &[&[u8]], ext: usize) -> Vec<f32> {
        let n = a.len();
        let lens: Vec<usize> = bs.iter().map(|b| b.len() + if b.is_empty() { 0 } else { ext }).collect();
        assert!(n > 0 && n <= super::MAX_N_I8 && bs.len() == 16 && lens.iter().all(|&m| m >= n) && a.iter().all(|&c| c < 12));
        let o = (2 * n as i32 - 127).max(0);
        let zero = i8x16_splat(-o as i8);
        let gap = i8x16_splat(-1);
        let vmatch = i8x16_splat(super::MATCH as i8);
        let vmiss = i8x16_splat(super::MISMATCH as i8);
        let mut rows: Vec<v128> = vec![zero; n + 1];
        let mut acc = zero;
        let m_min = *lens.iter().min().unwrap();
        let m_max = *lens.iter().max().unwrap();
        let mut bytes = [0u8; 16];
        let mut prof = [zero; 12];
        let a_last = a[n - 1] as usize;
        for row in 0..m_max {
            let masked = row >= m_min;
            for k in 0..16 {
                bytes[k] = if row < lens[k] { bs[k][row % bs[k].len()] } else { 0xff };
            }
            let bc = unsafe { v128_load(bytes.as_ptr() as *const v128) };
            for (v, p) in prof.iter_mut().enumerate() {
                *p = v128_bitselect(vmatch, vmiss, i8x16_eq(i8x16_splat(v as i8), bc));
            }
            let mut prev_diag = zero;
            let mut left = zero;
            if !masked {
                for (&ac, cell) in a[..n - 1].iter().zip(rows[1..n].iter_mut()) {
                    let up = *cell;
                    let v = i8x16_max(i8x16_add_sat(prev_diag, unsafe { *prof.get_unchecked(ac as usize) }), i8x16_add_sat(i8x16_max(left, up), gap));
                    acc = i8x16_max(acc, up);
                    prev_diag = up;
                    *cell = v;
                    left = v;
                }
                let v = i8x16_max(i8x16_add_sat(prev_diag, prof[a_last]), i8x16_add_sat(i8x16_max(left, acc), gap));
                acc = i8x16_max(v, acc);
            } else {
                for k in 0..16 {
                    bytes[k] = if row < lens[k] { 0xff } else { 0 };
                }
                let active = unsafe { v128_load(bytes.as_ptr() as *const v128) };
                for (&ac, cell) in a[..n - 1].iter().zip(rows[1..n].iter_mut()) {
                    let up = *cell;
                    let v = i8x16_max(i8x16_add_sat(prev_diag, unsafe { *prof.get_unchecked(ac as usize) }), i8x16_add_sat(i8x16_max(left, up), gap));
                    let v = v128_bitselect(v, up, active);
                    acc = v128_bitselect(i8x16_max(acc, up), acc, active);
                    prev_diag = up;
                    *cell = v;
                    left = v;
                }
                let v = i8x16_max(i8x16_add_sat(prev_diag, prof[a_last]), i8x16_add_sat(i8x16_max(left, acc), gap));
                acc = v128_bitselect(i8x16_max(v, acc), acc, active);
            }
        }
        // rows[0] holds the offset zero: it is in the maximum
        let mut best = acc;
        for r in &rows[..n] {
            best = i8x16_max(best, *r);
        }
        let mut lanes = [0i8; 16];
        unsafe { v128_store(lanes.as_mut_ptr() as *mut v128, best) };
        let norm = n as f32;
        lanes.iter().map(|&x| 0.5 * (x as i32 + o) as f32 / norm).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// FolkFriend's original body, transcribed literally (the reference of the rewrite).
    fn reference(a: &[u8], b: &[u8]) -> f32 {
        if a.is_empty() || b.is_empty() {
            return 0.0;
        }
        let (a, b) = if a.len() > b.len() { (b, a) } else { (a, b) };
        let n = a.len();
        let mut last_row = vec![0i32; n + 1];
        for row in 0..b.len() {
            let mut prev_diag = 0;
            for col in 1..=n {
                let curr_diag = prev_diag;
                prev_diag = last_row[col];
                let s = if a[col - 1] == b[row] { MATCH } else { MISMATCH };
                last_row[col] = (curr_diag + s).max((last_row[col - 1] + GAP).max(last_row[col] + GAP));
                last_row[n] = last_row[n].max(prev_diag);
            }
        }
        let high = *last_row.iter().max().unwrap() as f32;
        0.5 * high / n as f32
    }

    fn lcg(seed: &mut u64) -> u32 {
        *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (*seed >> 33) as u32
    }

    #[test]
    fn rewrite_matches_reference_and_unit_weights() {
        let mut seed = 7u64;
        for _ in 0..3000 {
            let la = (lcg(&mut seed) % 90) as usize;
            let lb = (lcg(&mut seed) % 300) as usize;
            let k = 1 + lcg(&mut seed) % 12;
            let a: Vec<u8> = (0..la).map(|_| b'a' + (lcg(&mut seed) % k) as u8).collect();
            let b: Vec<u8> = (0..lb).map(|_| b'a' + (lcg(&mut seed) % k) as u8).collect();
            let r = reference(&a, &b);
            assert_eq!(score(&a, &b).to_bits(), r.to_bits());
            assert_eq!(score(&b, &a).to_bits(), reference(&b, &a).to_bits());
            let w = vec![WEIGHT_ONE; a.len()];
            assert_eq!(score_weighted(&a, &w, &b).to_bits(), r.to_bits(), "{:?} {:?}", a, b);
        }
    }

    /// The loop is exactly FolkFriend's score against the contour followed by its beginning.
    #[test]
    fn loop_is_the_score_against_the_cycled_contour() {
        let mut seed = 11u64;
        for _ in 0..3000 {
            let la = 1 + (lcg(&mut seed) % 90) as usize;
            let lb = 1 + (lcg(&mut seed) % 300) as usize;
            let ext = la.max(96) + (lcg(&mut seed) % 4) as usize;
            let k = 1 + lcg(&mut seed) % 12;
            let a: Vec<u8> = (0..la).map(|_| (lcg(&mut seed) % k) as u8).collect();
            let b: Vec<u8> = (0..lb).map(|_| (lcg(&mut seed) % k) as u8).collect();
            let cycled: Vec<u8> = (0..lb + ext).map(|r| b[r % lb]).collect();
            assert_eq!(score_loop(&a, &b, ext).to_bits(), reference(&a, &cycled).to_bits(), "{:?} {:?} {}", a, b, ext);
            let mut out = [0f32; 1];
            score_batch(&a, &[&b], ext, &mut out);
            assert_eq!(out[0].to_bits(), score_loop(&a, &b, ext).to_bits());
        }
    }
}
