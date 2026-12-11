//! The spectral analysis of cadence-transcriptor (src/spectrum.ts), the same steps in Rust
//! for WebAssembly: Hann-windowed frames every `hop` samples; each frame's energy, its
//! SuperFlux onset value against the frame `flux_lag` frames before, optionally its enhanced
//! autocorrelation read at the periods of MIDI notes 40..100, and optionally its spectral
//! peaks (instantaneous frequency from the phase advance over a hop, magnitude after the
//! harmonic/percussive mask). See spectrum.ts for the reasons of each step.
//!
//! Fed a chunk at a time (Analyzer): the recording is never copied whole into the module,
//! whose memory never shrinks.

use rustfft::num_complex::Complex;
use rustfft::{Fft, FftPlanner};
use std::sync::Arc;
use wasm_bindgen::prelude::*;

/// The tune index search (2026-12-09): Cadence's own, derived from FolkFriend's (search/mod.rs).
pub mod search;

/// The score's alignment (2026-12-11): what src/session/recognition/followScore.ts lays a
/// recording on a tune's quavers with (align.rs).
pub mod align;

const ACF_LOW: usize = 40;
const ACF_N: usize = 61;

/// FFT of a real signal of length n through a complex one of n / 2 (spectrum.ts's RealFFT).
struct RealFft {
    n: usize,
    fft: Arc<dyn Fft<f32>>,
    z: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    /// the twiddles' real and imaginary parts, apart (read four at a time)
    wre: Vec<f32>,
    wim: Vec<f32>,
}

impl RealFft {
    fn new(n: usize) -> RealFft {
        let mut planner = FftPlanner::new();
        let fft = planner.plan_fft_forward(n / 2);
        let scratch = vec![Complex::new(0.0, 0.0); fft.get_inplace_scratch_len()];
        let a = |k: usize| 2.0 * std::f64::consts::PI * k as f64 / n as f64;
        let wre = (0..n / 2).map(|k| a(k).cos() as f32).collect();
        let wim = (0..n / 2).map(|k| -a(k).sin() as f32).collect();
        RealFft { n, fft, z: vec![Complex::new(0.0, 0.0); n / 2], scratch, wre, wim }
    }

    /// Where the n samples to transform are written (the complex input, its real and imaginary
    /// parts interleaved: the samples in their order).
    fn input(&mut self) -> &mut [f32] {
        let len = 2 * self.z.len();
        // SAFETY: Complex<f32> is repr(C), two f32
        unsafe { std::slice::from_raw_parts_mut(self.z.as_mut_ptr() as *mut f32, len) }
    }

    /// The transform of input(); out: n / 2 + 1 bins, those above `upto` left as they were.
    fn run(&mut self, out_re: &mut [f32], out_im: &mut [f32], upto: usize) {
        let m = self.n / 2;
        self.fft.process_with_scratch(&mut self.z, &mut self.scratch);
        post(&self.z, &self.wre, &self.wim, out_re, out_im, m, upto);
    }
}

/// RealFFT's last step: the n / 2 + 1 bins of the real signal from the complex transform z of its
/// sample pairs (bins 1..=upto, four at a time with SIMD: the same operations lane by lane).
#[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
fn post(z: &[Complex<f32>], wre: &[f32], wim: &[f32], out_re: &mut [f32], out_im: &mut [f32], m: usize, upto: usize) {
    out_re[0] = z[0].re + z[0].im;
    out_im[0] = 0.0;
    out_re[m] = z[0].re - z[0].im;
    out_im[m] = 0.0;
    let end = m.min(upto + 1);
    let mut k = 1;
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        let zf = z.as_ptr() as *const f32;
        let half = f32x4_splat(0.5);
        while k + 4 <= end {
            // SAFETY: k + 3 < m and m - k - 3 >= 1: every complex read is in z; out and w longer than k + 3
            unsafe {
                let a0 = v128_load(zf.add(2 * k) as *const v128);
                let a1 = v128_load(zf.add(2 * k + 4) as *const v128);
                let ar = i32x4_shuffle::<0, 2, 4, 6>(a0, a1);
                let ai = i32x4_shuffle::<1, 3, 5, 7>(a0, a1);
                // z[m - k - 3 ..= m - k], read backwards
                let b0 = v128_load(zf.add(2 * (m - k - 3)) as *const v128);
                let b1 = v128_load(zf.add(2 * (m - k - 3) + 4) as *const v128);
                let br = i32x4_shuffle::<6, 4, 2, 0>(b0, b1);
                let bi = f32x4_neg(i32x4_shuffle::<7, 5, 3, 1>(b0, b1));
                // x / 2 and x * 0.5: the same correctly rounded value
                let er = f32x4_mul(f32x4_add(ar, br), half);
                let ei = f32x4_mul(f32x4_add(ai, bi), half);
                let or = f32x4_mul(f32x4_sub(ai, bi), half);
                let oi = f32x4_mul(f32x4_neg(f32x4_sub(ar, br)), half);
                let wr = v128_load(wre.as_ptr().add(k) as *const v128);
                let wi = v128_load(wim.as_ptr().add(k) as *const v128);
                let re = f32x4_sub(f32x4_add(er, f32x4_mul(wr, or)), f32x4_mul(wi, oi));
                let im = f32x4_add(f32x4_add(ei, f32x4_mul(wr, oi)), f32x4_mul(wi, or));
                v128_store(out_re.as_mut_ptr().add(k) as *mut v128, re);
                v128_store(out_im.as_mut_ptr().add(k) as *mut v128, im);
            }
            k += 4;
        }
    }
    while k < end {
        let (ar, ai) = (z[k].re, z[k].im);
        let (br, bi) = (z[m - k].re, -z[m - k].im);
        let (er, ei) = ((ar + br) / 2.0, (ai + bi) / 2.0);
        let (or, oi) = ((ai - bi) / 2.0, -(ar - br) / 2.0);
        out_re[k] = er + wre[k] * or - wim[k] * oi;
        out_im[k] = ei + wre[k] * oi + wim[k] * or;
        k += 1;
    }
}

/// Cube root of x >= 0: a first guess from the float's bits, two Newton steps (relative error
/// under 1e-6) — libm's cbrt costs as much as the FFT in WebAssembly.
#[inline(always)]
fn fast_cbrt(x: f32) -> f32 {
    if x <= 0.0 {
        return 0.0;
    }
    let mut y = f32::from_bits(x.to_bits() / 3 + 0x2a51_4067);
    y = y - (y * y * y - x) / (3.0 * y * y);
    y - (y * y * y - x) / (3.0 * y * y)
}

/// Natural log of x > 0 from its exponent and a polynomial of its mantissa (absolute error
/// about 1e-5): enough for log-magnitude differences.
#[inline(always)]
fn fast_ln(x: f32) -> f32 {
    let bits = x.to_bits();
    let e = ((bits >> 23) & 0xff) as i32 - 127;
    let m = f32::from_bits((bits & 0x007f_ffff) | 0x3f80_0000); // [1, 2)
    let t = m - 1.0;
    let p = t * (0.999_999_1 + t * (-0.499_909_5 + t * (0.331_976_5 + t * (-0.240_043_3 + t * (0.164_429_5 + t * (-0.087_369_9 + t * 0.022_978_3))))));
    p + e as f32 * std::f32::consts::LN_2
}

/// atan2(y, x) from a polynomial of the smaller ratio (absolute error about 1e-5 rad, under
/// 1e-4 Hz on a peak's frequency at hop 1024): libm's costs much in WebAssembly.
#[inline(always)]
fn fast_atan2(y: f32, x: f32) -> f32 {
    use std::f32::consts::{FRAC_PI_2, PI};
    let (ax, ay) = (x.abs(), y.abs());
    if ax == 0.0 && ay == 0.0 {
        return 0.0;
    }
    let z = if ax >= ay { ay / ax } else { ax / ay };
    let s = z * z;
    let mut a = z * (0.999_977_26 + s * (-0.332_623_47 + s * (0.193_543_46 + s * (-0.116_432_87 + s * (0.052_653_32 + s * -0.011_721_20)))));
    if ay > ax {
        a = FRAC_PI_2 - a;
    }
    if x < 0.0 {
        a = PI - a;
    }
    if y < 0.0 { -a } else { a }
}

/// The per-bin functions above on four bins at a time (2026-12-11): lane by lane the very
/// operations of the scalar ones, in their order — WebAssembly's SIMD has no fused multiply-add —
/// so the same bits (the build without SIMD gives the same analysis, spectrumStreamWasm.test.ts).
/// So for every SIMD step of this file; a sum stays one value after the other, in bin order.
#[cfg(target_feature = "simd128")]
mod lanes {
    use core::arch::wasm32::*;

    /// fast_cbrt of each lane.
    #[inline(always)]
    pub fn cbrt(x: v128) -> v128 {
        // bits / 3, exactly: (bits x 0xAAAAAAAB) >> 33 in 64 bits
        let k = u32x4_splat(0xAAAA_AAAB);
        let lo = u64x2_shr(u64x2_extmul_low_u32x4(x, k), 33);
        let hi = u64x2_shr(u64x2_extmul_high_u32x4(x, k), 33);
        let mut y = i32x4_add(i32x4_shuffle::<0, 2, 4, 6>(lo, hi), u32x4_splat(0x2a51_4067));
        let three = f32x4_splat(3.0);
        for _ in 0..2 {
            let num = f32x4_sub(f32x4_mul(f32x4_mul(y, y), y), x);
            let den = f32x4_mul(f32x4_mul(three, y), y);
            y = f32x4_sub(y, f32x4_div(num, den));
        }
        // x <= 0: 0
        v128_and(y, f32x4_gt(x, f32x4_splat(0.0)))
    }

    /// fast_ln of each lane (x > 0).
    #[inline(always)]
    pub fn ln(x: v128) -> v128 {
        let e = f32x4_convert_i32x4(i32x4_sub(v128_and(u32x4_shr(x, 23), u32x4_splat(0xff)), i32x4_splat(127)));
        let m = v128_or(v128_and(x, u32x4_splat(0x007f_ffff)), u32x4_splat(0x3f80_0000));
        let t = f32x4_sub(m, f32x4_splat(1.0));
        let c = f32x4_splat;
        let mut p = f32x4_mul(t, c(0.022_978_3));
        p = f32x4_mul(t, f32x4_add(c(-0.087_369_9), p));
        p = f32x4_mul(t, f32x4_add(c(0.164_429_5), p));
        p = f32x4_mul(t, f32x4_add(c(-0.240_043_3), p));
        p = f32x4_mul(t, f32x4_add(c(0.331_976_5), p));
        p = f32x4_mul(t, f32x4_add(c(-0.499_909_5), p));
        p = f32x4_mul(t, f32x4_add(c(0.999_999_1), p));
        f32x4_add(p, f32x4_mul(e, c(std::f32::consts::LN_2)))
    }
}

/// The magnitudes of bins 0..=upto.
#[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
fn magnitudes(re: &[f32], im: &[f32], mags: &mut [f32], upto: usize) {
    let mut k0 = 0;
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        while k0 + 4 <= upto + 1 {
            // SAFETY: k0 + 3 <= upto, and every row is at least upto + 1 long
            unsafe {
                let r = v128_load(re.as_ptr().add(k0) as *const v128);
                let i = v128_load(im.as_ptr().add(k0) as *const v128);
                let p = f32x4_add(f32x4_mul(r, r), f32x4_mul(i, i));
                v128_store(mags.as_mut_ptr().add(k0) as *mut v128, f32x4_sqrt(p));
            }
            k0 += 4;
        }
    }
    for k in k0..=upto {
        mags[k] = (re[k] * re[k] + im[k] * im[k]).sqrt();
    }
}

/// The sum of the squared magnitudes of bins 0..=upto, one bin after the other (the energy).
fn bins_energy(re: &[f32], im: &[f32], upto: usize) -> f32 {
    let mut e = 0f32;
    for k in 0..=upto {
        e += re[k] * re[k] + im[k] * im[k];
    }
    e
}

/// fast_cbrt of mags[0..=half] into out[0..=half].
#[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
fn cube_roots(mags: &[f32], out: &mut [f32], half: usize) {
    let mut k0 = 0;
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        while k0 + 4 <= half + 1 {
            // SAFETY: k0 + 3 <= half; mags is half + 1 long, out longer
            unsafe {
                let c = lanes::cbrt(v128_load(mags.as_ptr().add(k0) as *const v128));
                v128_store(out.as_mut_ptr().add(k0) as *mut v128, c);
            }
            k0 += 4;
        }
    }
    for k in k0..=half {
        out[k] = fast_cbrt(mags[k]);
    }
}

/// fast_ln(1e-6 + mags[k]) into logs[k], k in lo..=hi.
#[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
fn log_magnitudes(mags: &[f32], logs: &mut [f32], lo: usize, hi: usize) {
    let mut k0 = lo;
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        let tiny = f32x4_splat(1e-6);
        while k0 + 4 <= hi + 1 {
            // SAFETY: k0 + 3 <= hi, both rows longer than hi
            unsafe {
                let m = v128_load(mags.as_ptr().add(k0) as *const v128);
                v128_store(logs.as_mut_ptr().add(k0) as *mut v128, lanes::ln(f32x4_add(tiny, m)));
            }
            k0 += 4;
        }
    }
    for k in k0..=hi {
        logs[k] = fast_ln(1e-6 + mags[k]);
    }
}

/// Restores the min-heap h below i.
#[inline(always)]
fn sift_down(h: &mut [f32], mut i: usize) {
    let n = h.len();
    loop {
        let (l, r) = (2 * i + 1, 2 * i + 2);
        let mut m = i;
        if l < n && h[l] < h[m] {
            m = l;
        }
        if r < n && h[r] < h[m] {
            m = r;
        }
        if m == i {
            return;
        }
        h.swap(i, m);
        i = m;
    }
}

/// The lesser and the greater of a and b (no NaN here: magnitudes).
#[inline(always)]
fn sort2(a: &mut f32, b: &mut f32) {
    let (x, y) = (*a, *b);
    *a = if y < x { y } else { x };
    *b = if y < x { x } else { y };
}

/// The median of three (median()'s value, without sorting).
#[inline(always)]
fn median3(a: f32, b: f32, c: f32) -> f32 {
    let (lo, hi) = if b < a { (b, a) } else { (a, b) };
    let m = if c < hi { c } else { hi };
    if m < lo { lo } else { m }
}

/// The median of nine (median()'s value): the 19 exchanges of Paeth's network.
#[inline(always)]
fn median9(mut p: [f32; 9]) -> f32 {
    macro_rules! s { ($i:expr, $j:expr) => { let (mut x, mut y) = (p[$i], p[$j]); sort2(&mut x, &mut y); p[$i] = x; p[$j] = y; } }
    s!(1, 2); s!(4, 5); s!(7, 8);
    s!(0, 1); s!(3, 4); s!(6, 7);
    s!(1, 2); s!(4, 5); s!(7, 8);
    s!(0, 3); s!(5, 8); s!(4, 7);
    s!(3, 6); s!(1, 4); s!(2, 5);
    s!(4, 7); s!(4, 2); s!(6, 4);
    s!(4, 2);
    p[4]
}

/// x rounded half away from zero (f32::round, which WebAssembly has no instruction for).
#[inline(always)]
fn round_away(x: f32) -> f32 {
    let t = x.trunc();
    let d = x - t; // exact
    if d >= 0.5 {
        t + 1.0
    } else if d <= -0.5 {
        t - 1.0
    } else {
        t
    }
}

fn median(v: &mut [f32]) -> f32 {
    // insertion sort of a short slice
    for i in 1..v.len() {
        let x = v[i];
        let mut j = i;
        while j > 0 && v[j - 1] > x {
            v[j] = v[j - 1];
            j -= 1;
        }
        v[j] = x;
    }
    v[v.len() / 2]
}

/// One analysis: per frame, energy and onset value; the autocorrelation (frames x 61) and
/// the peaks (frame t's from start[t] to start[t + 1]) when asked for. From Analyzer::take,
/// the frames completed since the previous take, the first of them frame `first` of the
/// stream (start[] counted from their own first peak).
#[wasm_bindgen]
pub struct Spectrum {
    first: usize,
    frames: usize,
    start: Vec<u32>,
    freq: Vec<f32>,
    mag: Vec<f32>,
    energy: Vec<f32>,
    flux: Vec<f32>,
    acf: Vec<f32>,
}

#[wasm_bindgen]
impl Spectrum {
    pub fn first(&self) -> usize { self.first }
    pub fn frames(&self) -> usize { self.frames }
    pub fn start(&self) -> Vec<u32> { self.start.clone() }
    pub fn freq(&self) -> Vec<f32> { self.freq.clone() }
    pub fn mag(&self) -> Vec<f32> { self.mag.clone() }
    pub fn energy(&self) -> Vec<f32> { self.energy.clone() }
    pub fn flux(&self) -> Vec<f32> { self.flux.clone() }
    pub fn acf(&self) -> Vec<f32> { self.acf.clone() }
}

/// The analysis fed a chunk at a time: a frame is analysed as soon as its samples are in, its
/// peaks once the frames its harmonic mask reads are (hpss_time / 2 frames later). take()
/// hands out the frames completed so far and forgets them (a live session of hours keeps
/// only the rings, the frames not yet taken and under a window of samples).
#[wasm_bindgen]
pub struct Analyzer {
    n: usize, h: usize, half: usize, floor: f32, kt: usize, kf: usize, hpss_time: usize, hpss_freq: usize,
    ring: usize, kmin: usize, kmax: usize, expected: f32, rate: f32, fmin: f32, fmax: f32,
    acf: bool, acf_every: usize, want_peaks: bool, lag: usize, flux_on: bool, max_peaks: usize, want_energy: bool, upto: usize, loud: Vec<f32>, cand: Vec<(u32, f32, f32, f32)>,
    fft: RealFft, win: Vec<f32>, lags: Vec<(usize, f32, f32)>,
    mags: Vec<Vec<f32>>, res: Vec<Vec<f32>>, ims: Vec<Vec<f32>>, logs: Vec<Vec<f32>>,
    are: Vec<f32>, aim: Vec<f32>, tv: Vec<f32>, fv: Vec<f32>,
    buf: Vec<f32>, frames: usize,
    // what is not yet taken: energy, flux and acf of the frames from `taken` on, the peaks and
    // their starts (counted from freq[0]) of the frames taken..taken + start.len()
    taken: usize, acf_last: Vec<f32>,
    start: Vec<u32>, freq: Vec<f32>, mag: Vec<f32>, energy: Vec<f32>, flux: Vec<f32>, acf_out: Vec<f32>,
}

/// The first `n` values of `v`, removed from it.
fn take_front(v: &mut Vec<f32>, n: usize) -> Vec<f32> {
    if n == v.len() {
        return std::mem::take(v);
    }
    let rest = v.split_off(n);
    std::mem::replace(v, rest)
}

#[wasm_bindgen]
impl Analyzer {
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        rate: f32, size: usize, hop: usize, floor_db: f32, fmin: f32, fmax: f32,
        hpss_time: usize, hpss_freq: usize, acf: bool, acf_every: usize, want_peaks: bool, flux_lag: usize,
        max_peaks: usize, want_energy: bool,
    ) -> Analyzer {
        let n = size;
        let half = n / 2;
        let kt = if hpss_time > 0 { hpss_time >> 1 } else { 0 };
        let ring = 2 * kt + 2;
        let lag = flux_lag.max(1);
        let kmax = ((fmax * n as f32 / rate).ceil() as usize).min(half - 2);
        // the last bin read: the peaks' harmonic mask reads hpss_freq / 2 bins above kmax
        let upto = if acf { half } else { (kmax + (hpss_freq >> 1) + 1).min(half) };
        let lags = (0..ACF_N * 3)
            .map(|j| {
                let m = (ACF_LOW + j / 3) as f64 + ((j % 3) as f64 - 1.0) / 3.0;
                let l = (rate as f64 / (440.0 * 2f64.powf((m - 69.0) / 12.0))) as f32;
                // read at bins i and i + 1 with weights 1 - fr and fr (none past the half)
                let i = l.floor() as usize;
                let fr = l - i as f32;
                // (a lag past the half reads bin 0 with weights 0: a value of 0 never above the best)
                if i + 1 >= half { (0, 0.0, 0.0) } else { (i, 1.0 - fr, fr) }
            })
            .collect();
        Analyzer {
            n, h: hop, half, floor: 10f32.powf(-floor_db / 20.0), kt, kf: hpss_freq >> 1, hpss_time, hpss_freq,
            ring,
            kmin: ((fmin * n as f32 / rate).floor() as usize).max(2),
            kmax,
            expected: 2.0 * std::f32::consts::PI * hop as f32 / n as f32,
            rate, fmin, fmax, acf, acf_every: acf_every.max(1), want_peaks, lag, flux_on: flux_lag > 0, max_peaks, want_energy, upto, loud: Vec::new(), cand: Vec::new(),
            fft: RealFft::new(n),
            win: (0..n).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos()) as f32).collect(),
            lags,
            mags: vec![vec![0f32; half + 1]; ring],
            res: vec![vec![0f32; half + 1]; ring],
            ims: vec![vec![0f32; half + 1]; ring],
            logs: vec![vec![-20f32; half + 1]; lag + 1],
            are: vec![0f32; half + 1], aim: vec![0f32; half + 1],
            tv: vec![0f32; hpss_time.max(1)], fv: vec![0f32; hpss_freq.max(1)],
            buf: Vec::with_capacity(4 * n), frames: 0,
            taken: 0, acf_last: vec![0f32; ACF_N],
            start: Vec::new(), freq: Vec::new(), mag: Vec::new(), energy: Vec::new(), flux: Vec::new(), acf_out: Vec::new(),
        }
    }

    /// More samples.
    pub fn push(&mut self, chunk: &[f32]) {
        self.buf.extend_from_slice(chunk);
        let mut off = 0;
        while self.buf.len() - off >= self.n {
            self.frame(off);
            off += self.h;
        }
        self.buf.drain(..off);
    }

    /// The frames completed since the previous take (possibly none), forgotten here.
    pub fn take(&mut self) -> Spectrum {
        let done = if self.want_peaks { self.taken + self.start.len() } else { self.frames };
        let n = done - self.taken;
        let mut start = if self.want_peaks { std::mem::take(&mut self.start) } else { vec![0; n] };
        start.push(self.freq.len() as u32);
        let s = Spectrum {
            first: self.taken,
            frames: n,
            start,
            freq: std::mem::take(&mut self.freq),
            mag: std::mem::take(&mut self.mag),
            energy: take_front(&mut self.energy, n),
            flux: take_front(&mut self.flux, n),
            acf: if self.acf { take_front(&mut self.acf_out, n * ACF_N) } else { Vec::new() },
        };
        self.taken = done;
        s
    }

    /// The pending frames completed (their mask reads the frames there are), then as take():
    /// the analysis of everything pushed when take() was never called.
    pub fn finish(mut self) -> Spectrum {
        if self.want_peaks {
            for t in (self.taken + self.start.len())..self.frames {
                self.peaks_of(t, self.frames - 1);
            }
        }
        self.take()
    }
}

impl Analyzer {
    /// The next frame, from the buffered samples at `off`.
    fn frame(&mut self, off: usize) {
        let (n, half, f) = (self.n, self.half, self.frames);
        window(self.fft.input(), &self.buf[off..off + n], &self.win);
        let slot = f % self.ring;
        // without the autocorrelation, only the bins up to the peaks' and the onset function's
        // last are read: the others are never computed, the energy (the one-sided sum of the
        // squared magnitudes) taken from the samples (Parseval)
        let upto = self.upto;
        let s2 = if self.want_energy && upto < half { sum_of_squares(self.fft.input()) } else { 0.0 };
        self.fft.run(&mut self.res[slot], &mut self.ims[slot], upto);
        magnitudes(&self.res[slot], &self.ims[slot], &mut self.mags[slot], upto);
        let e = if !self.want_energy {
            0.0
        } else if upto < half {
            let (r0, rh) = (self.res[slot][0], self.res[slot][half]);
            (n as f32 * s2 + r0 * r0 + rh * rh) / 2.0
        } else {
            bins_energy(&self.res[slot], &self.ims[slot], upto)
        };
        self.energy.push(e);
        if self.acf {
            if f % self.acf_every != 0 {
                // the last one computed, held (it may have been taken already)
                self.acf_out.extend_from_slice(&self.acf_last);
            } else {
                let ax = self.fft.input();
                cube_roots(&self.mags[slot], ax, half);
                for k in 1..half {
                    ax[n - k] = ax[k];
                }
                self.fft.run(&mut self.are, &mut self.aim, half);
                acf_at_lags(&self.lags, &self.are, &mut self.acf_last);
                self.acf_out.extend_from_slice(&self.acf_last);
            }
        }
        // SuperFlux against the frame `lag` before (flux_lag 0: no onset function, all zeros)
        if self.flux_on {
            let cur = f % (self.lag + 1);
            let prev = (f + 1) % (self.lag + 1);
            log_magnitudes(&self.mags[slot], &mut self.logs[cur], self.kmin - 1, self.kmax + 1);
            let fl = superflux(&self.logs[prev], &self.logs[cur], self.kmin, self.kmax);
            self.flux.push(if f >= self.lag { fl } else { 0.0 });
        } else {
            self.flux.push(0.0);
        }
        self.frames += 1;
        if self.want_peaks && f >= self.kt {
            self.peaks_of(f - self.kt, f);
        }
    }

    /// The peaks of frame `t`, the frames up to `last` analysed.
    #[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
    fn peaks_of(&mut self, t: usize, last: usize) {
        let ring = self.ring;
        let (n, h, rate, half) = (self.n, self.h, self.rate, self.half);
        while self.taken + self.start.len() <= t {
            self.start.push(self.freq.len() as u32);
        }
        let mag = &self.mags[t % ring];
        let (re, im) = (&self.res[t % ring], &self.ims[t % ring]);
        let (pre, pim) = (&self.res[(t + ring - 1) % ring], &self.ims[(t + ring - 1) % ring]);
        let thr = loudest(mag, self.kmin, self.kmax) * self.floor;
        // the candidates: local maxima above the floor, their frequency in range
        let mut cand = std::mem::take(&mut self.cand);
        cand.clear();
        // a bin from which the phase advance (at most half a turn: n / 2h bins) cannot leave
        // [fmin, fmax]: its frequency is computed only if the peak is kept
        let reach = n as f32 / (2.0 * h as f32) + 1.0;
        let (safe_lo, safe_hi) = (self.fmin * n as f32 / rate + reach, self.fmax * n as f32 / rate - reach);
        let defer = |k: usize| t > 0 && k as f32 >= safe_lo && k as f32 <= safe_hi;
        let hz_of = |k: usize, m: f32| -> f32 {
            if t > 0 {
                // the phase advance over a hop: the angle of z times the previous frame's
                // conjugate (one atan2 instead of two; equal modulo 2 pi)
                let (cr, ci) = (re[k] * pre[k] + im[k] * pim[k], im[k] * pre[k] - re[k] * pim[k]);
                let mut d = fast_atan2(ci, cr) - k as f32 * self.expected;
                d -= 2.0 * std::f32::consts::PI * round_away(d / (2.0 * std::f32::consts::PI));
                (k as f32 + d * n as f32 / (2.0 * std::f32::consts::PI * h as f32)) * rate / n as f32
            } else {
                let a = (mag[k - 1] + 1e-12).ln();
                let b = (m + 1e-12).ln();
                let c = (mag[k + 1] + 1e-12).ln();
                let den = a - 2.0 * b + c;
                (k as f32 + 0.5 * (a - c) / if den != 0.0 { den } else { 1.0 }) * rate / n as f32
            }
        };
        let mut consider = |k: usize| {
            let m = mag[k];
            if defer(k) {
                // (NaN: the frequency computed if the peak is kept)
                cand.push((k as u32, m, f32::NAN, f32::NEG_INFINITY));
                return;
            }
            let hz = hz_of(k, m);
            if hz < self.fmin || hz > self.fmax {
                return;
            }
            cand.push((k as u32, m, hz, f32::NEG_INFINITY));
        };
        // each bin's test, four at a time with SIMD (comparisons only)
        let mut k = self.kmin;
        #[cfg(target_feature = "simd128")]
        {
            use core::arch::wasm32::*;
            let th = f32x4_splat(thr);
            while k + 3 <= self.kmax {
                // SAFETY: k >= 2 and k + 4 <= kmax + 1 < the row's length
                let hit = unsafe {
                    let p = mag.as_ptr().add(k);
                    let m = v128_load(p as *const v128);
                    let ok = v128_and(v128_and(f32x4_ge(m, th), f32x4_gt(m, v128_load(p.sub(1) as *const v128))), f32x4_ge(m, v128_load(p.add(1) as *const v128)));
                    i32x4_bitmask(ok)
                };
                for j in 0..4 {
                    if hit & (1 << j) != 0 {
                        consider(k + j);
                    }
                }
                k += 4;
            }
        }
        for k in k..=self.kmax {
            let m = mag[k];
            if m < thr || m <= mag[k - 1] || m < mag[k + 1] {
                continue;
            }
            consider(k);
        }
        // each candidate's magnitude after the harmonic mask; only the frame's max_peaks loudest
        // kept (those at least as loud as the max_peaks-th). The mask never raises a magnitude:
        // the masked magnitudes of the max_peaks loudest candidates bound the kept ones' from
        // below, and a candidate quieter than that bound is never masked (same peaks, less work).
        let mp = self.max_peaks;
        let capped = mp > 0 && cand.len() > mp;
        let hpss = self.hpss_time > 0;
        let (kt, kf, hf) = (self.kt, self.kf, self.hpss_freq);
        // the frames the time median reads (the same for every bin of the frame)
        let (u0, u1) = (t.saturating_sub(kt), (t + kt).min(last));
        let three = u1 - u0 == 2;
        let (r0, r1, r2) = if three { (&self.mags[u0 % ring], &self.mags[(u0 + 1) % ring], &self.mags[u1 % ring]) } else { (mag, mag, mag) };
        let mask = |k: usize, m: f32, tv: &mut [f32], fv: &mut [f32]| -> f32 {
            if !hpss {
                return m;
            }
            let hm = if three {
                median3(r0[k], r1[k], r2[k])
            } else {
                let mut c = 0;
                for u in u0..=u1 {
                    tv[c] = self.mags[u % ring][k];
                    c += 1;
                }
                median(&mut tv[..c])
            };
            let pm = if hf == 9 && k >= 4 && k + 4 <= half {
                let mut p = [0f32; 9];
                p.copy_from_slice(&mag[k - 4..=k + 4]);
                median9(p)
            } else {
                for j in 0..hf {
                    fv[j] = mag[(k + j).saturating_sub(kf).min(half)];
                }
                median(&mut fv[..hf])
            };
            m * (hm * hm) / (hm * hm + pm * pm + 1e-20)
        };
        let mut keep = f32::NEG_INFINITY;
        if capped && hpss {
            self.loud.clear();
            self.loud.extend(cand.iter().map(|c| c.1));
            let (_, &mut mth, _) = self.loud.select_nth_unstable_by(mp - 1, |a, b| b.partial_cmp(a).unwrap());
            self.loud.clear();
            for c in cand.iter_mut() {
                if c.1 >= mth {
                    c.3 = mask(c.0 as usize, c.1, &mut self.tv, &mut self.fv);
                    self.loud.push(c.3);
                }
            }
            // the max_peaks greatest masked magnitudes so far, a min-heap: its least (the
            // max_peaks-th so far) only rises, never above the frame's max_peaks-th; a candidate
            // quieter than it cannot reach it (2026-12-11: the same peaks, a fifth fewer masks)
            let heap = &mut self.loud;
            if heap.len() > mp {
                heap.select_nth_unstable_by(mp - 1, |a, b| b.partial_cmp(a).unwrap());
                heap.truncate(mp);
            }
            for i in (0..mp / 2).rev() {
                sift_down(heap, i);
            }
            for c in cand.iter_mut() {
                if c.3 == f32::NEG_INFINITY && c.1 >= heap[0] {
                    c.3 = mask(c.0 as usize, c.1, &mut self.tv, &mut self.fv);
                    if c.3 > heap[0] {
                        heap[0] = c.3;
                        sift_down(heap, 0);
                    }
                }
            }
            keep = heap[0];
        } else {
            for c in cand.iter_mut() {
                c.3 = mask(c.0 as usize, c.1, &mut self.tv, &mut self.fv);
            }
            if capped {
                self.loud.clear();
                self.loud.extend(cand.iter().map(|c| c.3));
                let (_, &mut w, _) = self.loud.select_nth_unstable_by(mp - 1, |a, b| b.partial_cmp(a).unwrap());
                keep = w;
            }
        }
        for c in cand.iter() {
            if c.3 != f32::NEG_INFINITY && c.3 >= keep {
                self.freq.push(if c.2.is_nan() { hz_of(c.0 as usize, c.1) } else { c.2 });
                self.mag.push(c.3);
            }
        }
        self.cand = cand;
    }
}

/// The greatest of mag[lo..=hi] (0 if none is above).
#[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
fn loudest(mag: &[f32], lo: usize, hi: usize) -> f32 {
    let mut max = 0f32;
    let mut k = lo;
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        let mut v = f32x4_splat(0.0);
        while k + 3 <= hi {
            // SAFETY: k + 3 <= hi < mag.len()
            v = f32x4_pmax(v, unsafe { v128_load(mag.as_ptr().add(k) as *const v128) });
            k += 4;
        }
        for x in [f32x4_extract_lane::<0>(v), f32x4_extract_lane::<1>(v), f32x4_extract_lane::<2>(v), f32x4_extract_lane::<3>(v)] {
            if x > max {
                max = x;
            }
        }
    }
    for k in k..=hi {
        if mag[k] > max {
            max = mag[k];
        }
    }
    max
}

/// The windowed samples buf x win into x.
fn window(x: &mut [f32], buf: &[f32], win: &[f32]) {
    for ((x, b), w) in x.iter_mut().zip(buf).zip(win) {
        *x = b * w;
    }
}
/// The sum of the squares of x, one after the other.
fn sum_of_squares(x: &[f32]) -> f32 {
    let mut s2 = 0f32;
    for v in x {
        s2 += v * v;
    }
    s2
}
/// The autocorrelation (the real part of the transform of the magnitudes' cube roots) read at
/// each note's three lags (its pitch and a third of a semitone either side): the greatest of
/// them, 0 if none is above.
fn acf_at_lags(lags: &[(usize, f32, f32)], are: &[f32], acf_last: &mut [f32]) {
    for note in 0..ACF_N {
        let mut best = 0f32;
        for j in 0..3 {
            let (i, a, b) = lags[note * 3 + j];
            // SAFETY: i + 1 < half < are.len() (new())
            let v = unsafe { *are.get_unchecked(i) * a + *are.get_unchecked(i + 1) * b };
            if v > best {
                best = v;
            }
        }
        acf_last[note] = best;
    }
}
/// SuperFlux: the rises of the log magnitudes cl over the greatest of the three bins around in
/// the frame before (pl), summed over kmin..=kmax in bin order.
#[cfg_attr(not(target_feature = "simd128"), allow(unused_mut))]
fn superflux(pl: &[f32], cl: &[f32], kmin: usize, kmax: usize) -> f32 {
    let mut fl = 0f32;
    let mut k = kmin;
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        let zero = f32x4_splat(0.0);
        while k + 3 <= kmax {
            // SAFETY: k - 1 >= 0 and k + 4 <= kmax + 1, both rows longer than kmax + 1
            let d = unsafe {
                let before = f32x4_pmax(f32x4_pmax(v128_load(pl.as_ptr().add(k - 1) as *const v128), v128_load(pl.as_ptr().add(k) as *const v128)), v128_load(pl.as_ptr().add(k + 1) as *const v128));
                f32x4_pmax(f32x4_sub(v128_load(cl.as_ptr().add(k) as *const v128), before), zero)
            };
            // summed in bin order, a rise of 0 adding nothing (the logs are finite, never -0)
            fl += f32x4_extract_lane::<0>(d);
            fl += f32x4_extract_lane::<1>(d);
            fl += f32x4_extract_lane::<2>(d);
            fl += f32x4_extract_lane::<3>(d);
            k += 4;
        }
    }
    for k in k..=kmax {
        let before = pl[k - 1].max(pl[k]).max(pl[k + 1]);
        let d = cl[k] - before;
        if d > 0.0 {
            fl += d;
        }
    }
    fl
}

/// The whole recording at once (the benches): an Analyzer fed it in one chunk.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn analyse(
    pcm: &[f32], rate: f32, size: usize, hop: usize, floor_db: f32, fmin: f32, fmax: f32,
    hpss_time: usize, hpss_freq: usize, acf: bool, acf_every: usize, want_peaks: bool, flux_lag: usize,
    max_peaks: usize, want_energy: bool,
) -> Spectrum {
    let mut a = Analyzer::new(rate, size, hop, floor_db, fmin, fmax, hpss_time, hpss_freq, acf, acf_every, want_peaks, flux_lag, max_peaks, want_energy);
    a.push(pcm);
    a.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48000.0;

    /// A deterministic generator (an LCG), uniform in [0, 1).
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> f32 {
            self.0 = (self.0 * 1103515245 + 12345) & 0x7fff_ffff;
            self.0 as f32 / 2147483648.0
        }
    }

    /// 4 s: digital silence, harmonic tones over noise, clicks and a chord (as spectrumStream.test.ts).
    fn signal() -> Vec<f32> {
        let len = 4 * RATE as usize;
        let mut rnd = Lcg(11);
        let mut out: Vec<f32> = (0..len).map(|_| 0.003 * (rnd.next() - 0.5)).collect();
        let tone = |out: &mut Vec<f32>, pitch: f32, start: f32, length: f32, gain: f32| {
            let f0 = 440.0 * 2f32.powf((pitch - 69.0) / 12.0);
            let (s, n) = ((start * RATE) as usize, (length * RATE) as usize);
            for i in 0..n.min(len.saturating_sub(s)) {
                let t = i as f32 / RATE;
                let env = 1f32.min(t / 0.005).min((length - t) / 0.01);
                let v: f32 = (1..=8).map(|h| (2.0 * std::f32::consts::PI * h as f32 * f0 * t + h as f32).sin() / h as f32).sum();
                out[s + i] += gain * env * v;
            }
        };
        for (k, p) in [62, 66, 69, 74, 71, 67, 64, 62, 69, 76, 74, 73, 71, 69].iter().enumerate() {
            tone(&mut out, *p as f32, 0.2 + 0.25 * k as f32, 0.24, 0.2);
        }
        for p in [50, 57, 62, 66] {
            tone(&mut out, p as f32, 1.5, 2.0, 0.08);
        }
        let mut s = (0.33 * RATE) as usize;
        while s < len {
            for i in 0..96.min(len - s) {
                out[s + i] += 0.5 * (-(i as f32) / 20.0).exp() * (rnd.next() - 0.5);
            }
            s += (0.37 * RATE) as usize;
        }
        out[..(0.1 * RATE) as usize].fill(0.0);
        out
    }

    /// size, hop, floor_db, fmin, fmax, hpss_time, hpss_freq, acf, acf_every, peaks, flux_lag, max_peaks:
    /// decoder.ts's analyseAudio (short, grid, long), the long window without its mask, the
    /// benches', the defaults, every step at once.
    type Opts = (usize, usize, f32, f32, f32, usize, usize, bool, usize, bool, usize, usize);
    const SETS: [Opts; 8] = [
        (1024, 256, 50.0, 60.0, 8000.0, 0, 9, true, 1, false, 4, 0),
        (2048, 256, 50.0, 60.0, 8000.0, 0, 9, false, 1, false, 4, 0),
        (8192, 1024, 50.0, 60.0, 8000.0, 3, 9, false, 1, true, 0, 60),
        (8192, 1024, 50.0, 60.0, 8000.0, 0, 9, false, 1, true, 0, 60),
        (2048, 256, 50.0, 60.0, 8000.0, 0, 9, true, 1, false, 4, 0),
        (4096, 512, 50.0, 60.0, 8000.0, 5, 9, false, 1, true, 1, 60),
        (2048, 256, 50.0, 60.0, 8000.0, 0, 9, false, 1, true, 1, 0),
        (1024, 256, 40.0, 100.0, 5000.0, 9, 7, true, 3, true, 2, 20),
    ];

    fn analyzer(o: &Opts) -> Analyzer {
        Analyzer::new(RATE, o.0, o.1, o.2, o.3, o.4, o.5, o.6, o.7, o.8, o.9, o.10, o.11, true)
    }

    fn bits(v: &[f32]) -> Vec<u32> {
        v.iter().map(|x| x.to_bits()).collect()
    }

    /// The stretches put back together, checked consecutive and well formed.
    fn concat(parts: Vec<Spectrum>) -> Spectrum {
        let mut all = Spectrum { first: 0, frames: 0, start: Vec::new(), freq: Vec::new(), mag: Vec::new(), energy: Vec::new(), flux: Vec::new(), acf: Vec::new() };
        for p in parts {
            assert_eq!(p.first, all.frames);
            assert_eq!(p.start.len(), p.frames + 1);
            assert_eq!(p.start[0], 0);
            assert_eq!(p.start[p.frames] as usize, p.freq.len());
            let base = all.freq.len() as u32;
            all.start.extend(p.start[..p.frames].iter().map(|s| s + base));
            all.frames += p.frames;
            all.freq.extend(p.freq);
            all.mag.extend(p.mag);
            all.energy.extend(p.energy);
            all.flux.extend(p.flux);
            all.acf.extend(p.acf);
        }
        all.start.push(all.freq.len() as u32);
        all
    }

    fn assert_same(got: &Spectrum, want: &Spectrum) {
        assert_eq!(got.first, want.first);
        assert_eq!(got.frames, want.frames);
        assert_eq!(got.start, want.start);
        assert!(bits(&got.freq) == bits(&want.freq), "freq");
        assert!(bits(&got.mag) == bits(&want.mag), "mag");
        assert!(bits(&got.energy) == bits(&want.energy), "energy");
        assert!(bits(&got.flux) == bits(&want.flux), "flux");
        assert!(bits(&got.acf) == bits(&want.acf), "acf");
    }

    #[test]
    fn any_chunking_and_take_schedule_gives_the_one_shot_analysis() {
        let pcm = signal();
        for o in SETS.iter() {
            let want = analyse(&pcm, RATE, o.0, o.1, o.2, o.3, o.4, o.5, o.6, o.7, o.8, o.9, o.10, o.11, true);
            assert!(want.frames > 0);
            for chunking in [1usize, 997, 4096, 0, usize::MAX] {
                for schedule in 0..3 {
                    // chunking 0: random sizes; schedule 0: take never, 1: after each push, 2: at random
                    let (mut sizes, mut takes) = (Lcg(5), Lcg(9));
                    let mut a = analyzer(o);
                    let mut parts = Vec::new();
                    let mut i = 0;
                    while i < pcm.len() {
                        let n = if chunking == 0 { 1 + (sizes.next() * 12000.0) as usize } else { chunking };
                        let end = i.saturating_add(n).min(pcm.len());
                        a.push(&pcm[i..end]);
                        i = end;
                        if schedule == 1 || (schedule == 2 && takes.next() < 0.1) {
                            parts.push(a.take());
                        }
                    }
                    parts.push(a.finish());
                    assert_same(&concat(parts), &want);
                }
            }
        }
    }

    #[test]
    fn without_the_energy_the_same_analysis_and_zeros() {
        let pcm = signal();
        for o in SETS.iter() {
            let want = analyse(&pcm, RATE, o.0, o.1, o.2, o.3, o.4, o.5, o.6, o.7, o.8, o.9, o.10, o.11, true);
            let mut got = analyse(&pcm, RATE, o.0, o.1, o.2, o.3, o.4, o.5, o.6, o.7, o.8, o.9, o.10, o.11, false);
            assert_eq!(got.energy.len(), want.energy.len());
            assert!(got.energy.iter().all(|&e| e.to_bits() == 0));
            got.energy = want.energy.clone();
            assert_same(&got, &want);
        }
    }

    #[test]
    fn completes_each_frame_once_the_frames_its_mask_reads_are_in() {
        let pcm = signal();
        for o in SETS.iter() {
            let pending = if o.9 { o.5 >> 1 } else { 0 };
            let mut a = analyzer(o);
            let mut taken = 0;
            let mut i = 0;
            while i < pcm.len() {
                let end = (i + 997).min(pcm.len());
                a.push(&pcm[i..end]);
                i = end;
                let s = a.take();
                assert_eq!(s.first, taken);
                taken += s.frames;
                let analysed = if i >= o.0 { (i - o.0) / o.1 + 1 } else { 0 };
                assert_eq!(taken, analysed.saturating_sub(pending));
            }
            let last = a.finish();
            assert_eq!(last.first, taken);
            assert_eq!(taken + last.frames, (pcm.len() - o.0) / o.1 + 1);
        }
    }
}
