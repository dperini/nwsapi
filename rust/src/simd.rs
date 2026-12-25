//! Contiguous Structure-of-Arrays (`SoA`) SIMD candidate pre-filter.
//!
//! Evaluates tag, 32-bit class bitmask, and 64-bit ancestor Bloom filter
//! predicates using:
//! - **`AArch64` NEON**: `veor`/`vbic` single-compare collapse, const-generic
//!   predicate specialization, 4x cache-line unrolling (16 elements) with lazy
//!   column loads, and branchless `vqtbl1q_u8` compaction.
//! - **x86-64 AVX2 (runtime dispatch) / SSE2**: `xor`/`andnot` single-compare
//!   collapse, const-generic specialization, and lazy column loads.
//! - **WebAssembly `simd128`**: `v128_xor`/`v128_andnot` collapse, const-generic
//!   specialization, and 4x unrolling with lazy column loads.
//! - **Scalar fallback**: const-generic specialized branchless bit-test loop.

#![allow(clippy::inline_always)]

/// Predicate applied to every element in a contiguous `SoA` slice.
///
/// Any field set to `0` acts as a wildcard (always matches).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SoaFilterPredicate {
    /// Required interned tag ID, or `0` to match any tag.
    pub tag_id: u32,
    /// Required 32-bit class bitmask (`(class_bits & mask) == mask`).
    pub class_mask: u32,
    /// Required low 32 bits of the 64-bit strict-ancestor Bloom filter.
    pub bloom_lo: u32,
    /// Required high 32 bits of the 64-bit strict-ancestor Bloom filter.
    pub bloom_hi: u32,
}

impl SoaFilterPredicate {
    #[inline]
    const fn active_mask(self) -> u8 {
        (if self.tag_id != 0 { BIT_TAG } else { 0 })
            | (if self.class_mask != 0 { BIT_CLS } else { 0 })
            | (if self.bloom_lo != 0 { BIT_BLO } else { 0 })
            | (if self.bloom_hi != 0 { BIT_BHI } else { 0 })
    }
}

const BIT_TAG: u8 = crate::engine_constants::SOA_BIT_TAG;
const BIT_CLS: u8 = crate::engine_constants::SOA_BIT_CLS;
const BIT_BLO: u8 = crate::engine_constants::SOA_BIT_BLO;
const BIT_BHI: u8 = crate::engine_constants::SOA_BIT_BHI;

/// Borrowed contiguous `SoA` columns for SIMD pre-filtering.
#[derive(Clone, Copy, Debug)]
pub struct SoaColumns<'a> {
    /// Interned tag IDs per element.
    pub tag_id: &'a [u32],
    /// Interned 32-bit class bitmasks per element.
    pub class_bits: &'a [u32],
    /// Low 32 bits of strict-ancestor Bloom filter per element.
    pub bloom_lo: &'a [u32],
    /// High 32 bits of strict-ancestor Bloom filter per element.
    pub bloom_hi: &'a [u32],
}

/// Sentinel dense parent index indicating a root element with no element parent.
pub const NO_PARENT: u32 = crate::engine_constants::NO_PARENT;

#[inline]
fn fnv1a_32(input: &str, ascii_lower: bool) -> u32 {
    let mut hash = crate::engine_constants::FNV1A_32_OFFSET;
    for mut b in input.bytes() {
        if ascii_lower {
            b = b.to_ascii_lowercase();
        }
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(crate::engine_constants::FNV1A_32_PRIME);
    }
    hash
}

/// Computes a 2-bit 64-bit bloom mask from the FNV-1a hash of a class token.
#[inline]
#[must_use]
pub fn class_bloom_bits(class: &str) -> u64 {
    let h = fnv1a_32(class, false);
    (1_u64 << (h & 63)) | (1_u64 << ((h >> 6) & 63))
}

/// Computes a 2-bit 64-bit bloom mask from the FNV-1a hash of an ASCII-lowercased attribute name.
#[inline]
#[must_use]
pub fn attr_bloom_bits(name: &str) -> u64 {
    let h = fnv1a_32(name, true);
    (1_u64 << (h & 63)) | (1_u64 << ((h >> 6) & 63))
}

/// Shared 64-bit double-FNV Bloom hash for ancestor tag (`b't'`), id (`b'i'`),
/// and class (`b'c'`) tokens, hashing UTF-16 code units so non-ASCII tokens
/// (`.café`, `.日本語`, `.🚀`) stay bit-for-bit identical with JS
/// `bloom.mts` (`token.charCodeAt(i)`).
#[inline]
#[must_use]
pub fn bloom_hash_token(prefix: u8, token: &str) -> u64 {
    const FNV_OFFSET: u32 = crate::engine_constants::FNV1A_32_OFFSET;
    const FNV_PRIME: u32 = crate::engine_constants::FNV1A_32_PRIME;
    let mut h1 = (FNV_OFFSET ^ u32::from(prefix)).wrapping_mul(FNV_PRIME);
    let mut h2 = crate::engine_constants::BLOOM_H2_SEED ^ u32::from(prefix);
    let bytes = token.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b >= 0x80 {
            for u in token[i..].encode_utf16() {
                h1 = (h1 ^ u32::from(u)).wrapping_mul(FNV_PRIME);
                h2 = (h2 ^ u32::from(u)).wrapping_mul(crate::engine_constants::BLOOM_H2_PRIME);
            }
            break;
        }
        h1 = (h1 ^ u32::from(b)).wrapping_mul(FNV_PRIME);
        h2 = (h2 ^ u32::from(b)).wrapping_mul(crate::engine_constants::BLOOM_H2_PRIME);
        i += 1;
    }
    h1 ^= h1 >> crate::engine_constants::BLOOM_H1_SHIFT;
    h2 ^= h2 >> crate::engine_constants::BLOOM_H2_SHIFT;
    (1u64 << (h1 & 63)) | (1u64 << (h2 & 63))
}

/// UTF-16 code-unit slice variant of [`bloom_hash_token`] matching JS
/// `computeBloomBits` directly.
#[inline]
#[must_use]
pub fn bloom_hash_token_utf16(prefix: u8, units: &[u16]) -> u64 {
    const FNV_OFFSET: u32 = crate::engine_constants::FNV1A_32_OFFSET;
    const FNV_PRIME: u32 = crate::engine_constants::FNV1A_32_PRIME;
    let mut h1 = (FNV_OFFSET ^ u32::from(prefix)).wrapping_mul(FNV_PRIME);
    let mut h2 = crate::engine_constants::BLOOM_H2_SEED ^ u32::from(prefix);
    for &u in units {
        h1 = (h1 ^ u32::from(u)).wrapping_mul(FNV_PRIME);
        h2 = (h2 ^ u32::from(u)).wrapping_mul(crate::engine_constants::BLOOM_H2_PRIME);
    }
    h1 ^= h1 >> crate::engine_constants::BLOOM_H1_SHIFT;
    h2 ^= h2 >> crate::engine_constants::BLOOM_H2_SHIFT;
    (1u64 << (h1 & 63)) | (1u64 << (h2 & 63))
}

/// Returns the active SIMD backend compiled into this binary.
#[must_use]
pub const fn active_simd_backend() -> &'static str {
    #[cfg(target_arch = "aarch64")]
    {
        "neon"
    }
    #[cfg(all(not(target_arch = "aarch64"), target_arch = "x86_64"))]
    {
        "sse2"
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        "wasm-simd128"
    }
    #[cfg(not(any(
        target_arch = "aarch64",
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    {
        "scalar"
    }
}

/// Returns the active SIMD backend selected at runtime (detects AVX2 on x86-64).
#[must_use]
pub fn active_simd_runtime_backend() -> &'static str {
    #[cfg(target_arch = "x86_64")]
    {
        if std::is_x86_feature_detected!("avx2") {
            return "avx2";
        }
    }
    active_simd_backend()
}

#[inline]
fn common_len(cols: &SoaColumns<'_>) -> usize {
    cols.tag_id
        .len()
        .min(cols.class_bits.len())
        .min(cols.bloom_lo.len())
        .min(cols.bloom_hi.len())
}

#[inline(always)]
#[allow(dead_code, clippy::inline_always)]
fn filter_soa_mask0(start: usize, limit: usize, out: &mut [u32]) -> usize {
    let limit = limit.min(u32::MAX as usize);
    let count = limit.saturating_sub(start).min(out.len());
    for (k, slot) in out[..count].iter_mut().enumerate() {
        *slot = (start + k) as u32;
    }
    count
}

#[inline(never)]
#[allow(dead_code)]
fn filter_soa_scalar_masked<const MASK: u8>(
    cols: &SoaColumns<'_>,
    start: usize,
    limit: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    let limit = limit.min(u32::MAX as usize);
    let max_out = out.len();
    let len = limit.saturating_sub(start);
    let tag_slice = &cols.tag_id[start..limit];
    let cls_slice = &cols.class_bits[start..limit];
    let blo_slice = &cols.bloom_lo[start..limit];
    let bhi_slice = &cols.bloom_hi[start..limit];
    let want_tag = pred.tag_id;
    let want_cls = pred.class_mask;
    let want_blo = pred.bloom_lo;
    let want_bhi = pred.bloom_hi;
    let mut written = 0usize;
    let mut k = 0usize;
    if (MASK & BIT_TAG) != 0 && (MASK & BIT_CLS) != 0 && max_out >= len {
        let (tag_c, _) = tag_slice.as_chunks::<4>();
        let (cls_c, _) = cls_slice.as_chunks::<4>();
        let (blo_c, _) = blo_slice.as_chunks::<4>();
        let (bhi_c, _) = bhi_slice.as_chunks::<4>();
        let chunks = tag_c.len().min(cls_c.len()).min(blo_c.len()).min(bhi_c.len());
        let out_s = &mut out[..chunks * 4];
        for ci in 0..chunks {
            let base = ci * 4;
            if ((tag_c[ci][0] ^ want_tag) | (want_cls & !cls_c[ci][0])) == 0
                && ((MASK & BIT_BLO) == 0 || (blo_c[ci][0] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (bhi_c[ci][0] & want_bhi) == want_bhi)
            {
                out_s[written] = (start + base) as u32;
                written += 1;
            }
            if ((tag_c[ci][1] ^ want_tag) | (want_cls & !cls_c[ci][1])) == 0
                && ((MASK & BIT_BLO) == 0 || (blo_c[ci][1] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (bhi_c[ci][1] & want_bhi) == want_bhi)
            {
                out_s[written] = (start + base + 1) as u32;
                written += 1;
            }
            if ((tag_c[ci][2] ^ want_tag) | (want_cls & !cls_c[ci][2])) == 0
                && ((MASK & BIT_BLO) == 0 || (blo_c[ci][2] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (bhi_c[ci][2] & want_bhi) == want_bhi)
            {
                out_s[written] = (start + base + 2) as u32;
                written += 1;
            }
            if ((tag_c[ci][3] ^ want_tag) | (want_cls & !cls_c[ci][3])) == 0
                && ((MASK & BIT_BLO) == 0 || (blo_c[ci][3] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (bhi_c[ci][3] & want_bhi) == want_bhi)
            {
                out_s[written] = (start + base + 3) as u32;
                written += 1;
            }
        }
        k = chunks * 4;
    }
    while k < len && written < max_out {
        if (MASK & BIT_TAG) != 0 && tag_slice[k] != want_tag {
            k += 1;
            continue;
        }
        if (MASK & BIT_CLS) != 0 && (cls_slice[k] & want_cls) != want_cls {
            k += 1;
            continue;
        }
        if (MASK & BIT_BLO) != 0 && (blo_slice[k] & want_blo) != want_blo {
            k += 1;
            continue;
        }
        if (MASK & BIT_BHI) != 0 && (bhi_slice[k] & want_bhi) != want_bhi {
            k += 1;
            continue;
        }
        out[written] = (start + k) as u32;
        written += 1;
        k += 1;
    }
    written
}

#[allow(unused_macros)]
macro_rules! dispatch_mask {
    ($mask:expr, $fn_name:ident, $($args:expr),+) => {
        match $mask {
            0 => $fn_name::<0>($($args),+),
            1 => $fn_name::<1>($($args),+),
            2 => $fn_name::<2>($($args),+),
            3 => $fn_name::<3>($($args),+),
            4 => $fn_name::<4>($($args),+),
            5 => $fn_name::<5>($($args),+),
            6 => $fn_name::<6>($($args),+),
            7 => $fn_name::<7>($($args),+),
            8 => $fn_name::<8>($($args),+),
            9 => $fn_name::<9>($($args),+),
            10 => $fn_name::<10>($($args),+),
            11 => $fn_name::<11>($($args),+),
            12 => $fn_name::<12>($($args),+),
            13 => $fn_name::<13>($($args),+),
            14 => $fn_name::<14>($($args),+),
            _ => $fn_name::<15>($($args),+),
        }
    };
}

#[allow(unused_macros)]
macro_rules! dispatch_nonzero_mask {
    ($mask:expr, $fn_name:ident, $($args:expr),+) => {
        match $mask {
            1 => $fn_name::<1>($($args),+),
            2 => $fn_name::<2>($($args),+),
            3 => $fn_name::<3>($($args),+),
            4 => $fn_name::<4>($($args),+),
            5 => $fn_name::<5>($($args),+),
            6 => $fn_name::<6>($($args),+),
            7 => $fn_name::<7>($($args),+),
            8 => $fn_name::<8>($($args),+),
            9 => $fn_name::<9>($($args),+),
            10 => $fn_name::<10>($($args),+),
            11 => $fn_name::<11>($($args),+),
            12 => $fn_name::<12>($($args),+),
            13 => $fn_name::<13>($($args),+),
            14 => $fn_name::<14>($($args),+),
            _ => $fn_name::<15>($($args),+),
        }
    };
}

#[allow(unused_macros)]
macro_rules! dispatch_odd_mask {
    ($mask:expr, $fn_name:ident, $($args:expr),+) => {
        match $mask {
            1 => $fn_name::<1>($($args),+),
            3 => $fn_name::<3>($($args),+),
            5 => $fn_name::<5>($($args),+),
            7 => $fn_name::<7>($($args),+),
            9 => $fn_name::<9>($($args),+),
            11 => $fn_name::<11>($($args),+),
            13 => $fn_name::<13>($($args),+),
            _ => $fn_name::<15>($($args),+),
        }
    };
}

#[allow(unused_macros)]
macro_rules! dispatch_even_nonzero_mask {
    ($mask:expr, $fn_name:ident, $($args:expr),+) => {
        match $mask {
            2 => $fn_name::<2>($($args),+),
            4 => $fn_name::<4>($($args),+),
            6 => $fn_name::<6>($($args),+),
            8 => $fn_name::<8>($($args),+),
            10 => $fn_name::<10>($($args),+),
            12 => $fn_name::<12>($($args),+),
            _ => $fn_name::<14>($($args),+),
        }
    };
}

/// Scalar reference implementation used for tails and parity testing.
#[inline]
pub fn filter_soa_scalar_into(
    cols: &SoaColumns<'_>,
    start: usize,
    end: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    let limit = end.min(common_len(cols));
    if start >= limit || out.is_empty() {
        return 0;
    }
    #[cfg(target_arch = "wasm32")]
    {
        filter_soa_scalar_runtime(pred.active_mask(), cols, start, limit, pred, out)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mask = pred.active_mask();
        if mask == 0 {
            return filter_soa_mask0(start, limit, out);
        }
        dispatch_nonzero_mask!(
            mask,
            filter_soa_scalar_masked,
            cols,
            start,
            limit,
            pred,
            out
        )
    }
}

#[cfg(target_arch = "wasm32")]
fn filter_soa_scalar_runtime(
    mask: u8,
    cols: &SoaColumns<'_>,
    start: usize,
    limit: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    let limit = limit.min(u32::MAX as usize);
    let max_out = out.len();
    let mut written = 0usize;
    let mut i = start;
    while i < limit && written < max_out {
        if ((mask & BIT_TAG) == 0 || cols.tag_id[i] == pred.tag_id)
            && ((mask & BIT_CLS) == 0 || (cols.class_bits[i] & pred.class_mask) == pred.class_mask)
            && ((mask & BIT_BLO) == 0 || (cols.bloom_lo[i] & pred.bloom_lo) == pred.bloom_lo)
            && ((mask & BIT_BHI) == 0 || (cols.bloom_hi[i] & pred.bloom_hi) == pred.bloom_hi)
        {
            out[written] = i as u32;
            written += 1;
        }
        i += 1;
    }
    written
}

/// Borrowed compact `SoA` columns using narrow `u8` tag IDs (16 tags per 128-bit
/// NEON/SSE2/WASM register, 64 tags per single cache line). Tag IDs `>= 255`
/// saturate to `TAG_U8_ESCAPE` (`255`) and fall back to `tag_id_u32` if needed.
#[derive(Clone, Copy, Debug)]
pub struct SoaColumnsCompact<'a> {
    /// Narrow `u8` tag IDs (`0` = wildcard, `1..=254` = exact tag, `255` = escape).
    pub tag_id_u8: &'a [u8],
    /// Interned 32-bit class bitmasks per element.
    pub class_bits: &'a [u32],
    /// Low 32 bits of strict-ancestor Bloom filter per element.
    pub bloom_lo: &'a [u32],
    /// High 32 bits of strict-ancestor Bloom filter per element.
    pub bloom_hi: &'a [u32],
}

/// Escape sentinel in `SoaColumnsCompact::tag_id_u8` for tag IDs `>= 255`.
pub const TAG_U8_ESCAPE: u8 = crate::engine_constants::TAG_U8_ESCAPE;

#[inline]
fn common_compact_len(cols: &SoaColumnsCompact<'_>) -> usize {
    cols.tag_id_u8
        .len()
        .min(cols.class_bits.len())
        .min(cols.bloom_lo.len())
        .min(cols.bloom_hi.len())
}

#[cfg(target_arch = "aarch64")]
#[allow(unsafe_code, clippy::inline_always)]
mod neon {
    use super::{
        common_compact_len, common_len, SoaColumns, SoaColumnsCompact,
        SoaFilterPredicate, BIT_BHI, BIT_BLO, BIT_CLS, BIT_TAG, TAG_U8_ESCAPE,
    };
    use std::arch::aarch64::{
        uint32x4_t, uint8x16_t, vandq_u8, vbicq_u32, vceqq_u32, vceqq_u8, vceqzq_u32, vdupq_n_u32,
        vdupq_n_u8, veorq_u32, vget_lane_u64, vgetq_lane_u64, vld1q_u32, vld1q_u8, vminq_u32,
        vminvq_u32, vorrq_u32, vpaddq_u8, vreinterpret_u64_u8, vreinterpretq_u16_u32,
        vreinterpretq_u16_u8, vreinterpretq_u64_u8, vreinterpretq_u8_u16, vshrn_n_u16, vuzp1q_u16,
        vuzp1q_u8,
    };

    /// Collapses 4 x 4-lane `u32` match masks (`0xFFFF_FFFF` or `0`) into a
    /// single 64-bit nibble mask (4 bits per lane: `0xF` = match, `0x0` = miss)
    /// with ONE NEON→GPR transfer per 16 elements.
    #[inline(always)]
    unsafe fn movemask_16_u32(
        m0: uint32x4_t,
        m1: uint32x4_t,
        m2: uint32x4_t,
        m3: uint32x4_t,
    ) -> u64 {
        let p01 = vuzp1q_u16(vreinterpretq_u16_u32(m0), vreinterpretq_u16_u32(m1));
        let p23 = vuzp1q_u16(vreinterpretq_u16_u32(m2), vreinterpretq_u16_u32(m3));
        let p0123 = vuzp1q_u8(vreinterpretq_u8_u16(p01), vreinterpretq_u8_u16(p23));
        let nibbles = vshrn_n_u16(vreinterpretq_u16_u8(p0123), 4);
        vget_lane_u64(vreinterpret_u64_u8(nibbles), 0)
    }

    /// Collapses a 16-lane `u8` match mask (`0xFF` or `0x00`) into a 64-bit
    /// nibble mask in ONE `vshrn_n_u16` + ONE `vget_lane_u64`.
    #[inline(always)]
    unsafe fn movemask_16_u8(m: uint8x16_t) -> u64 {
        let nibbles = vshrn_n_u16(vreinterpretq_u16_u8(m), 4);
        vget_lane_u64(vreinterpret_u64_u8(nibbles), 0)
    }

    /// Emits matching indices from a 16-lane nibble mask, optionally checking
    /// remaining Bloom/class columns ONLY on the exact matched lanes.
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    unsafe fn emit_nibble_mask<
        const CHECK_CLS: bool,
        const CHECK_BLO: bool,
        const CHECK_BHI: bool,
    >(
        mut mask64: u64,
        base: usize,
        cls_ptr: *const u32,
        blo_ptr: *const u32,
        bhi_ptr: *const u32,
        want_cls: u32,
        want_blo: u32,
        want_bhi: u32,
        out_ptr: *mut u32,
        written: &mut usize,
    ) {
        while mask64 != 0 {
            let tz = mask64.trailing_zeros();
            let lane = (tz >> 2) as usize;
            mask64 ^= 0xFu64 << tz;
            let idx = base + lane;
            if CHECK_CLS && (*cls_ptr.add(idx) & want_cls) != want_cls {
                continue;
            }
            if CHECK_BLO && (*blo_ptr.add(idx) & want_blo) != want_blo {
                continue;
            }
            if CHECK_BHI && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                continue;
            }
            *out_ptr.add(*written) = idx as u32;
            *written += 1;
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    unsafe fn eval_chunk_miss<const MASK: u8>(
        offset: usize,
        tag_ptr: *const u32,
        cls_ptr: *const u32,
        blo_ptr: *const u32,
        bhi_ptr: *const u32,
        v_tag: uint32x4_t,
        v_cls: uint32x4_t,
        v_blo: uint32x4_t,
        v_bhi: uint32x4_t,
    ) -> uint32x4_t {
        let mut miss = vdupq_n_u32(0);
        let mut init = false;
        if (MASK & BIT_TAG) != 0 {
            miss = veorq_u32(vld1q_u32(tag_ptr.add(offset)), v_tag);
            init = true;
        }
        if (MASK & BIT_CLS) != 0 {
            let c = vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(offset)));
            miss = if init { vorrq_u32(miss, c) } else { c };
            init = true;
        }
        if (MASK & BIT_BLO) != 0 {
            let b = vbicq_u32(v_blo, vld1q_u32(blo_ptr.add(offset)));
            miss = if init { vorrq_u32(miss, b) } else { b };
            init = true;
        }
        if (MASK & BIT_BHI) != 0 {
            let h = vbicq_u32(v_bhi, vld1q_u32(bhi_ptr.add(offset)));
            miss = if init { vorrq_u32(miss, h) } else { h };
        }
        vceqzq_u32(miss)
    }

    pub(super) fn filter_neon_masked<const MASK: u8>(
        cols: &SoaColumns<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;

        let tag_ptr = cols.tag_id.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();

        // SAFETY: AArch64 guarantees baseline NEON. Every load in `i..i+16` (or
        // `i..i+4`) is strictly within `limit <= cols.*.len()`. Every store is
        // guarded by `written + 16 <= max_out` (16-wide loop) or `written + 4
        // <= max_out` (4-wide tail loop).
        unsafe {
            let v_tag = vdupq_n_u32(pred.tag_id);
            let v_cls = vdupq_n_u32(pred.class_mask);
            let v_blo = vdupq_n_u32(pred.bloom_lo);
            let v_bhi = vdupq_n_u32(pred.bloom_hi);
            let want_cls = pred.class_mask;
            let want_blo = pred.bloom_lo;
            let want_bhi = pred.bloom_hi;

            // 2-stage lazy column skip:
            // Stage 1 evaluates 32 elements (2 cache lines of u32s) using
            // `veorq`/`vbicq`/`vorrq` and reduces via `vminq_u32` + `vminvq_u32`,
            // skipping `vceqzq`/`movemask_16_u32` and Bloom loads on ~82%+ of
            // 32-node blocks where zero lanes match both tag and class.
            if (MASK & BIT_TAG) != 0 && (MASK & BIT_CLS) != 0 {
                let len = limit.saturating_sub(start);
                let safe_limit32 = if max_out >= len {
                    start + (len & !31)
                } else {
                    start
                };
                while i < safe_limit32 {
                    let d0 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i))),
                    );
                    let d1 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 4)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 4))),
                    );
                    let d2 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 8)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 8))),
                    );
                    let d3 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 12)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 12))),
                    );
                    let d4 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 16)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 16))),
                    );
                    let d5 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 20)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 20))),
                    );
                    let d6 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 24)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 24))),
                    );
                    let d7 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 28)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 28))),
                    );
                    let mn0 = vminq_u32(vminq_u32(d0, d1), vminq_u32(d2, d3));
                    let mn1 = vminq_u32(vminq_u32(d4, d5), vminq_u32(d6, d7));
                    if vminvq_u32(vminq_u32(mn0, mn1)) == 0 {
                        let mask_a = movemask_16_u32(
                            vceqzq_u32(d0),
                            vceqzq_u32(d1),
                            vceqzq_u32(d2),
                            vceqzq_u32(d3),
                        );
                        if mask_a != 0 {
                            if (MASK & BIT_BLO) != 0 && (MASK & BIT_BHI) != 0 {
                                emit_nibble_mask::<false, true, true>(
                                    mask_a,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else if (MASK & BIT_BLO) != 0 {
                                emit_nibble_mask::<false, true, false>(
                                    mask_a,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else if (MASK & BIT_BHI) != 0 {
                                emit_nibble_mask::<false, false, true>(
                                    mask_a,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else {
                                emit_nibble_mask::<false, false, false>(
                                    mask_a,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            }
                        }
                        let mask_b = movemask_16_u32(
                            vceqzq_u32(d4),
                            vceqzq_u32(d5),
                            vceqzq_u32(d6),
                            vceqzq_u32(d7),
                        );
                        if mask_b != 0 {
                            if (MASK & BIT_BLO) != 0 && (MASK & BIT_BHI) != 0 {
                                emit_nibble_mask::<false, true, true>(
                                    mask_b,
                                    i + 16,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else if (MASK & BIT_BLO) != 0 {
                                emit_nibble_mask::<false, true, false>(
                                    mask_b,
                                    i + 16,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else if (MASK & BIT_BHI) != 0 {
                                emit_nibble_mask::<false, false, true>(
                                    mask_b,
                                    i + 16,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else {
                                emit_nibble_mask::<false, false, false>(
                                    mask_b,
                                    i + 16,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            }
                        }
                    }
                    i += 32;
                }
                while i + 16 <= limit && written + 16 <= max_out {
                    let d0 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i))),
                    );
                    let d1 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 4)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 4))),
                    );
                    let d2 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 8)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 8))),
                    );
                    let d3 = vorrq_u32(
                        veorq_u32(vld1q_u32(tag_ptr.add(i + 12)), v_tag),
                        vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 12))),
                    );
                    if vminvq_u32(vminq_u32(vminq_u32(d0, d1), vminq_u32(d2, d3))) == 0 {
                        let mask64 = movemask_16_u32(
                            vceqzq_u32(d0),
                            vceqzq_u32(d1),
                            vceqzq_u32(d2),
                            vceqzq_u32(d3),
                        );
                        if mask64 != 0 {
                            if (MASK & BIT_BLO) != 0 && (MASK & BIT_BHI) != 0 {
                                emit_nibble_mask::<false, true, true>(
                                    mask64,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else if (MASK & BIT_BLO) != 0 {
                                emit_nibble_mask::<false, true, false>(
                                    mask64,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else if (MASK & BIT_BHI) != 0 {
                                emit_nibble_mask::<false, false, true>(
                                    mask64,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            } else {
                                emit_nibble_mask::<false, false, false>(
                                    mask64,
                                    i,
                                    cls_ptr,
                                    blo_ptr,
                                    bhi_ptr,
                                    want_cls,
                                    want_blo,
                                    want_bhi,
                                    out_ptr,
                                    &mut written,
                                );
                            }
                        }
                    }
                    i += 16;
                }
            } else if (MASK & BIT_TAG) != 0 {
                while i + 16 <= limit && written + 16 <= max_out {
                    let m0 = vceqq_u32(vld1q_u32(tag_ptr.add(i)), v_tag);
                    let m1 = vceqq_u32(vld1q_u32(tag_ptr.add(i + 4)), v_tag);
                    let m2 = vceqq_u32(vld1q_u32(tag_ptr.add(i + 8)), v_tag);
                    let m3 = vceqq_u32(vld1q_u32(tag_ptr.add(i + 12)), v_tag);
                    let mask64 = movemask_16_u32(m0, m1, m2, m3);
                    if mask64 != 0 {
                        if (MASK & BIT_BLO) != 0 && (MASK & BIT_BHI) != 0 {
                            emit_nibble_mask::<false, true, true>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        } else if (MASK & BIT_BLO) != 0 {
                            emit_nibble_mask::<false, true, false>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        } else if (MASK & BIT_BHI) != 0 {
                            emit_nibble_mask::<false, false, true>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        } else {
                            emit_nibble_mask::<false, false, false>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        }
                    }
                    i += 16;
                }
            } else if (MASK & BIT_CLS) != 0 {
                while i + 16 <= limit && written + 16 <= max_out {
                    let m0 = vceqzq_u32(vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i))));
                    let m1 = vceqzq_u32(vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 4))));
                    let m2 = vceqzq_u32(vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 8))));
                    let m3 = vceqzq_u32(vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 12))));
                    let mask64 = movemask_16_u32(m0, m1, m2, m3);
                    if mask64 != 0 {
                        if (MASK & BIT_BLO) != 0 && (MASK & BIT_BHI) != 0 {
                            emit_nibble_mask::<false, true, true>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        } else if (MASK & BIT_BLO) != 0 {
                            emit_nibble_mask::<false, true, false>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        } else if (MASK & BIT_BHI) != 0 {
                            emit_nibble_mask::<false, false, true>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        } else {
                            emit_nibble_mask::<false, false, false>(
                                mask64,
                                i,
                                cls_ptr,
                                blo_ptr,
                                bhi_ptr,
                                want_cls,
                                want_blo,
                                want_bhi,
                                out_ptr,
                                &mut written,
                            );
                        }
                    }
                    i += 16;
                }
            } else {
                while i + 16 <= limit && written + 16 <= max_out {
                    let m0 = eval_chunk_miss::<MASK>(
                        i, tag_ptr, cls_ptr, blo_ptr, bhi_ptr, v_tag, v_cls, v_blo, v_bhi,
                    );
                    let m1 = eval_chunk_miss::<MASK>(
                        i + 4,
                        tag_ptr,
                        cls_ptr,
                        blo_ptr,
                        bhi_ptr,
                        v_tag,
                        v_cls,
                        v_blo,
                        v_bhi,
                    );
                    let m2 = eval_chunk_miss::<MASK>(
                        i + 8,
                        tag_ptr,
                        cls_ptr,
                        blo_ptr,
                        bhi_ptr,
                        v_tag,
                        v_cls,
                        v_blo,
                        v_bhi,
                    );
                    let m3 = eval_chunk_miss::<MASK>(
                        i + 12,
                        tag_ptr,
                        cls_ptr,
                        blo_ptr,
                        bhi_ptr,
                        v_tag,
                        v_cls,
                        v_blo,
                        v_bhi,
                    );
                    let mask64 = movemask_16_u32(m0, m1, m2, m3);
                    if mask64 != 0 {
                        emit_nibble_mask::<false, false, false>(
                            mask64,
                            i,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            want_cls,
                            want_blo,
                            want_bhi,
                            out_ptr,
                            &mut written,
                        );
                    }
                    i += 16;
                }
            }

            // 4-element SIMD tail before scalar cleanup.
            let v_zero = vdupq_n_u32(0);
            while i + 4 <= limit && written + 4 <= max_out {
                let m = eval_chunk_miss::<MASK>(
                    i, tag_ptr, cls_ptr, blo_ptr, bhi_ptr, v_tag, v_cls, v_blo, v_bhi,
                );
                let mask64 = movemask_16_u32(m, v_zero, v_zero, v_zero);
                if mask64 != 0 {
                    emit_nibble_mask::<false, false, false>(
                        mask64,
                        i,
                        cls_ptr,
                        blo_ptr,
                        bhi_ptr,
                        want_cls,
                        want_blo,
                        want_bhi,
                        out_ptr,
                        &mut written,
                    );
                }
                i += 4;
            }
        }

        written + super::filter_soa_scalar_into(cols, i, limit, pred, &mut out[written..])
    }

    pub(super) fn filter_soa_neon_into(
        cols: &SoaColumns<'_>,
        start: usize,
        end: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = end.min(common_len(cols));
        if start >= limit || out.is_empty() {
            return 0;
        }
        let mask = pred.active_mask();
        if mask == 0 {
            return super::filter_soa_mask0(start, limit, out);
        }
        dispatch_nonzero_mask!(
            mask,
            filter_neon_masked,
            cols,
            start,
            limit,
            pred,
            out
        )
    }

    /// Pack 8 × 16-byte NEON comparison masks (`0xFF`/`0x00` per lane) into
    /// two 64-bit 1-bit-per-lane masks using a shared final `vpaddq_u8(q_a, q_b)`.
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    unsafe fn movemask_128_u8(
        m0: uint8x16_t,
        m1: uint8x16_t,
        m2: uint8x16_t,
        m3: uint8x16_t,
        m4: uint8x16_t,
        m5: uint8x16_t,
        m6: uint8x16_t,
        m7: uint8x16_t,
        bit_weights: uint8x16_t,
    ) -> (u64, u64) {
        let q_a = vpaddq_u8(
            vpaddq_u8(vandq_u8(m0, bit_weights), vandq_u8(m1, bit_weights)),
            vpaddq_u8(vandq_u8(m2, bit_weights), vandq_u8(m3, bit_weights)),
        );
        let q_b = vpaddq_u8(
            vpaddq_u8(vandq_u8(m4, bit_weights), vandq_u8(m5, bit_weights)),
            vpaddq_u8(vandq_u8(m6, bit_weights), vandq_u8(m7, bit_weights)),
        );
        let packed = vreinterpretq_u64_u8(vpaddq_u8(q_a, q_b));
        (vgetq_lane_u64(packed, 0), vgetq_lane_u64(packed, 1))
    }

    /// Pack 4 × 16-byte NEON comparison masks (`0xFF`/`0x00` per lane) into a
    /// single 64-bit 1-bit-per-lane mask using `3 × vpaddq_u8` and 1 NEON→GPR
    /// transfer.
    #[inline]
    unsafe fn movemask_64_u8(
        m0: uint8x16_t,
        m1: uint8x16_t,
        m2: uint8x16_t,
        m3: uint8x16_t,
        bit_weights: uint8x16_t,
    ) -> u64 {
        let t0 = vandq_u8(m0, bit_weights);
        let t1 = vandq_u8(m1, bit_weights);
        let t2 = vandq_u8(m2, bit_weights);
        let t3 = vandq_u8(m3, bit_weights);
        let p01 = vpaddq_u8(t0, t1);
        let p23 = vpaddq_u8(t2, t3);
        let q = vpaddq_u8(p01, p23);
        let r = vpaddq_u8(q, q);
        vgetq_lane_u64(vreinterpretq_u64_u8(r), 0)
    }

    /// Wave 10 narrow `u8` tag NEON kernel: loads **128 tags per 2 cache lines**
    /// (`8 × 16B`), packs all 128 match bits into 2 `u64`s via shared
    /// `vpaddq_u8(q_a, q_b)`, and inspects `class_bits`/`bloom_lo`/`bloom_hi`
    /// strictly on set bits.
    #[allow(clippy::too_many_arguments)]
    fn filter_neon_compact_masked<const MASK: u8>(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        use crate::engine_constants::NEON_BIT_WEIGHTS as BIT_WEIGHTS;
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id_u8.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();
        let want_tag_u8 = pred.tag_id as u8;
        let want_cls = pred.class_mask;
        let want_blo = pred.bloom_lo;
        let want_bhi = pred.bloom_hi;

        // SAFETY: Every `vld1q_u8` load is strictly within `limit <= cols.*.len()`,
        // every scalar lane read `idx < limit <= cols.*.len()`, and every store is
        // bounded by `safe_limit128` (`max_out >= limit - start`) or `written + 128/64/16 <= max_out`.
        unsafe {
            let v_tag = vdupq_n_u8(want_tag_u8);
            let v_weights = vld1q_u8(BIT_WEIGHTS.as_ptr());
            if MASK == BIT_TAG {
                while i + 128 <= limit && written + 128 <= max_out {
                    let m0 = vceqq_u8(vld1q_u8(tag_ptr.add(i)), v_tag);
                    let m1 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 16)), v_tag);
                    let m2 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 32)), v_tag);
                    let m3 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 48)), v_tag);
                    let m4 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 64)), v_tag);
                    let m5 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 80)), v_tag);
                    let m6 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 96)), v_tag);
                    let m7 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 112)), v_tag);
                    let (mask_a, mask_b) =
                        movemask_128_u8(m0, m1, m2, m3, m4, m5, m6, m7, v_weights);
                    let base = i as u32;
                    if mask_a != 0 {
                        let mut lo = mask_a as u32;
                        while lo != 0 {
                            let tz = lo.trailing_zeros();
                            *out_ptr.add(written) = base + tz;
                            written += 1;
                            lo &= lo - 1;
                        }
                        let mut hi = (mask_a >> 32) as u32;
                        let base_hi = base + 32;
                        while hi != 0 {
                            let tz = hi.trailing_zeros();
                            *out_ptr.add(written) = base_hi + tz;
                            written += 1;
                            hi &= hi - 1;
                        }
                    }
                    if mask_b != 0 {
                        let base2 = base + 64;
                        let mut lo = mask_b as u32;
                        while lo != 0 {
                            let tz = lo.trailing_zeros();
                            *out_ptr.add(written) = base2 + tz;
                            written += 1;
                            lo &= lo - 1;
                        }
                        let mut hi = (mask_b >> 32) as u32;
                        let base2_hi = base2 + 32;
                        while hi != 0 {
                            let tz = hi.trailing_zeros();
                            *out_ptr.add(written) = base2_hi + tz;
                            written += 1;
                            hi &= hi - 1;
                        }
                    }
                    i += 128;
                }
            } else {
                #[cold]
                #[inline(always)]
                fn unlikely_hit() {}

                let len = limit.saturating_sub(start);
                let safe_limit128 = if max_out >= len {
                    start + (len & !127)
                } else {
                    start
                };
                while i < safe_limit128 {
                    let m0 = vceqq_u8(vld1q_u8(tag_ptr.add(i)), v_tag);
                    let m1 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 16)), v_tag);
                    let m2 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 32)), v_tag);
                    let m3 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 48)), v_tag);
                    let m4 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 64)), v_tag);
                    let m5 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 80)), v_tag);
                    let m6 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 96)), v_tag);
                    let m7 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 112)), v_tag);
                    let (mut ma, mut mb) =
                        movemask_128_u8(m0, m1, m2, m3, m4, m5, m6, m7, v_weights);
                    let cls_a = cls_ptr.add(i);
                    while ma != 0 {
                        let lane = ma.trailing_zeros() as usize;
                        ma &= ma - 1;
                        if (MASK & BIT_CLS) == 0 || (want_cls & !*cls_a.add(lane)) == 0 {
                            unlikely_hit();
                            let idx = i + lane;
                            if ((MASK & BIT_BLO) == 0 || (want_blo & !*blo_ptr.add(idx)) == 0)
                                && ((MASK & BIT_BHI) == 0 || (want_bhi & !*bhi_ptr.add(idx)) == 0)
                            {
                                *out_ptr.add(written) = idx as u32;
                                written += 1;
                            }
                        }
                    }
                    let i2 = i + 64;
                    let cls_b = cls_ptr.add(i2);
                    while mb != 0 {
                        let lane = mb.trailing_zeros() as usize;
                        mb &= mb - 1;
                        if (MASK & BIT_CLS) == 0 || (want_cls & !*cls_b.add(lane)) == 0 {
                            unlikely_hit();
                            let idx = i2 + lane;
                            if ((MASK & BIT_BLO) == 0 || (want_blo & !*blo_ptr.add(idx)) == 0)
                                && ((MASK & BIT_BHI) == 0 || (want_bhi & !*bhi_ptr.add(idx)) == 0)
                            {
                                *out_ptr.add(written) = idx as u32;
                                written += 1;
                            }
                        }
                    }
                    i += 128;
                }
            }
            while i + 64 <= limit && written + 64 <= max_out {
                let m0 = vceqq_u8(vld1q_u8(tag_ptr.add(i)), v_tag);
                let m1 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 16)), v_tag);
                let m2 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 32)), v_tag);
                let m3 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 48)), v_tag);
                let mut m = movemask_64_u8(m0, m1, m2, m3, v_weights);
                if MASK == BIT_TAG {
                    let mut lo = m as u32;
                    let base = i as u32;
                    while lo != 0 {
                        let tz = lo.trailing_zeros();
                        *out_ptr.add(written) = base + tz;
                        written += 1;
                        lo &= lo - 1;
                    }
                    let mut hi = (m >> 32) as u32;
                    let base_hi = base + 32;
                    while hi != 0 {
                        let tz = hi.trailing_zeros();
                        *out_ptr.add(written) = base_hi + tz;
                        written += 1;
                        hi &= hi - 1;
                    }
                    i += 64;
                    continue;
                }
                while m != 0 {
                    let lane = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let idx = i + lane;
                    if (MASK & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                        continue;
                    }
                    if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                        continue;
                    }
                    if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                        continue;
                    }
                    *out_ptr.add(written) = idx as u32;
                    written += 1;
                }
                i += 64;
            }
            while i + 16 <= limit && written + 16 <= max_out {
                let mut m = movemask_16_u8(vceqq_u8(vld1q_u8(tag_ptr.add(i)), v_tag));
                if MASK == BIT_TAG {
                    while m != 0 {
                        let tz = m.trailing_zeros();
                        let lane = (tz >> 2) as usize;
                        m ^= 0xFu64 << tz;
                        *out_ptr.add(written) = (i + lane) as u32;
                        written += 1;
                    }
                } else {
                    while m != 0 {
                        let tz = m.trailing_zeros();
                        let lane = (tz >> 2) as usize;
                        m ^= 0xFu64 << tz;
                        let idx = i + lane;
                        if (MASK & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                            continue;
                        }
                        if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                            continue;
                        }
                        if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                            continue;
                        }
                        *out_ptr.add(written) = idx as u32;
                        written += 1;
                    }
                }
                i += 16;
            }
        }
        while i < limit && written < max_out {
            if cols.tag_id_u8[i] == want_tag_u8
                && ((MASK & BIT_CLS) == 0 || (cols.class_bits[i] & want_cls) == want_cls)
                && ((MASK & BIT_BLO) == 0 || (cols.bloom_lo[i] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (cols.bloom_hi[i] & want_bhi) == want_bhi)
            {
                out[written] = i as u32;
                written += 1;
            }
            i += 1;
        }
        written
    }

    pub(super) fn filter_soa_compact_neon_into(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        end: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = end.min(common_compact_len(cols));
        if start >= limit || out.is_empty() {
            return 0;
        }
        let mask = pred.active_mask();
        if (mask & BIT_TAG) != 0 && pred.tag_id < u32::from(TAG_U8_ESCAPE) {
            return dispatch_odd_mask!(
                mask,
                filter_neon_compact_masked,
                cols,
                start,
                limit,
                pred,
                out
            );
        }
        if (mask & BIT_TAG) == 0 && mask != 0 {
            let wide = SoaColumns {
                tag_id: cols.class_bits,
                class_bits: cols.class_bits,
                bloom_lo: cols.bloom_lo,
                bloom_hi: cols.bloom_hi,
            };
            return dispatch_even_nonzero_mask!(
                mask,
                filter_neon_masked,
                &wide,
                start,
                limit,
                pred,
                out
            );
        }
        super::filter_soa_compact_scalar_into(cols, start, limit, pred, out)
    }
}

/// Scalar fallback for compact `u8`-tag columns.
pub fn filter_soa_compact_scalar_into(
    cols: &SoaColumnsCompact<'_>,
    start: usize,
    end: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    let limit = end.min(common_compact_len(cols)).min(u32::MAX as usize);
    let max_out = out.len();
    if start >= limit || max_out == 0 {
        return 0;
    }
    let check_tag = pred.tag_id != 0;
    let want_tag = pred.tag_id.min(u32::from(TAG_U8_ESCAPE)) as u8;
    let check_cls = pred.class_mask != 0;
    let check_blo = pred.bloom_lo != 0;
    let check_bhi = pred.bloom_hi != 0;
    let tag_slice = &cols.tag_id_u8[start..limit];
    let cls_slice = &cols.class_bits[start..limit];
    let blo_slice = &cols.bloom_lo[start..limit];
    let bhi_slice = &cols.bloom_hi[start..limit];
    let len = limit - start;
    let mut written = 0usize;
    let mut k = 0usize;
    while k < len && written < max_out {
        if check_tag && tag_slice[k] != want_tag {
            k += 1;
            continue;
        }
        if check_cls && (cls_slice[k] & pred.class_mask) != pred.class_mask {
            k += 1;
            continue;
        }
        if check_blo && (blo_slice[k] & pred.bloom_lo) != pred.bloom_lo {
            k += 1;
            continue;
        }
        if check_bhi && (bhi_slice[k] & pred.bloom_hi) != pred.bloom_hi {
            k += 1;
            continue;
        }
        out[written] = (start + k) as u32;
        written += 1;
        k += 1;
    }
    written
}

/// Returns `true` when the active target has a hardware SIMD kernel for compact
/// `u8` tag columns (`filter_soa_compact_into`).
#[must_use]
pub const fn has_compact_u8_simd() -> bool {
    cfg!(any(
        target_arch = "aarch64",
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))
}

/// Filters dense element indices in `[start, end)` using compact `u8` tag IDs
/// (16 tags per 128-bit NEON/SSE2/WASM register, 32 tags per 256-bit AVX2 register).
#[inline]
#[optimize(speed)]
pub fn filter_soa_compact_into(
    cols: &SoaColumnsCompact<'_>,
    start: usize,
    end: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    #[cfg(target_arch = "aarch64")]
    {
        neon::filter_soa_compact_neon_into(cols, start, end, pred, out)
    }
    #[cfg(all(not(target_arch = "aarch64"), target_arch = "x86_64"))]
    {
        x86::filter_soa_compact_x86_into(cols, start, end, pred, out)
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        wasm_simd::filter_soa_compact_wasm_simd_into(cols, start, end, pred, out)
    }
    #[cfg(not(any(
        target_arch = "aarch64",
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    {
        filter_soa_compact_scalar_into(cols, start, end, pred, out)
    }
}

#[cfg(target_arch = "x86_64")]
// `_mm256_loadu_si256` / `_mm_loadu_si128` perform unaligned vector loads.
#[allow(unsafe_code, clippy::cast_ptr_alignment)]
mod x86 {
    use super::{
        common_compact_len, common_len, filter_soa_compact_scalar_into, filter_soa_mask0,
        SoaColumns, SoaColumnsCompact, SoaFilterPredicate, BIT_BHI, BIT_BLO, BIT_CLS, BIT_TAG,
        TAG_U8_ESCAPE,
    };
    use std::arch::x86_64::{
        __m256i, _mm256_andnot_si256, _mm256_castsi256_ps, _mm256_cmpeq_epi32, _mm256_cmpeq_epi8,
        _mm256_loadu_si256, _mm256_min_epu32, _mm256_movemask_epi8, _mm256_movemask_ps,
        _mm256_or_si256, _mm256_set1_epi32, _mm256_set1_epi8, _mm256_setzero_si256,
        _mm256_testz_si256, _mm256_xor_si256,
    };
    #[cfg(not(target_feature = "avx2"))]
    use std::arch::x86_64::{
        __m128i, _mm_andnot_si128, _mm_castsi128_ps, _mm_cmpeq_epi32, _mm_cmpeq_epi8,
        _mm_loadu_si128, _mm_movemask_epi8, _mm_movemask_ps, _mm_or_si128, _mm_set1_epi32,
        _mm_set1_epi8, _mm_setzero_si128, _mm_xor_si128,
    };

    #[inline(always)]
    unsafe fn emit_bitmask(mut bitmask: u32, base: usize, out_ptr: *mut u32, written: &mut usize) {
        while bitmask != 0 {
            let lane = bitmask.trailing_zeros() as usize;
            *out_ptr.add(*written) = (base + lane) as u32;
            *written += 1;
            bitmask &= bitmask - 1;
        }
    }

    #[target_feature(enable = "avx2")]
    unsafe fn filter_avx2_masked<const MASK: u8>(
        cols: &SoaColumns<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        if MASK == 0 {
            return filter_soa_mask0(start, limit, out);
        }
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();

        let v_tag = _mm256_set1_epi32(pred.tag_id.cast_signed());
        let v_cls = _mm256_set1_epi32(pred.class_mask.cast_signed());
        let v_blo = _mm256_set1_epi32(pred.bloom_lo.cast_signed());
        let v_bhi = _mm256_set1_epi32(pred.bloom_hi.cast_signed());
        let v_zero = _mm256_setzero_si256();
        let want_blo = pred.bloom_lo;
        let want_bhi = pred.bloom_hi;

        // 2-stage 32-element (4 × 8-lane AVX2) lazy column skip when both tag
        // and class predicates are active: evaluate `(tag ^ v_tag) | (v_cls & !cls)`
        // across 32 nodes per iteration and skip Bloom loads + movemask whenever
        // zero lanes match both tag and class.
        if (MASK & BIT_TAG) != 0 && (MASK & BIT_CLS) != 0 {
            let len = limit.saturating_sub(start);
            let safe_limit32 = if max_out >= len {
                start + (len & !31)
            } else {
                start
            };
            while i < safe_limit32 {
                let d0 = _mm256_or_si256(
                    _mm256_xor_si256(_mm256_loadu_si256(tag_ptr.add(i).cast()), v_tag),
                    _mm256_andnot_si256(_mm256_loadu_si256(cls_ptr.add(i).cast()), v_cls),
                );
                let d1 = _mm256_or_si256(
                    _mm256_xor_si256(_mm256_loadu_si256(tag_ptr.add(i + 8).cast()), v_tag),
                    _mm256_andnot_si256(_mm256_loadu_si256(cls_ptr.add(i + 8).cast()), v_cls),
                );
                let d2 = _mm256_or_si256(
                    _mm256_xor_si256(_mm256_loadu_si256(tag_ptr.add(i + 16).cast()), v_tag),
                    _mm256_andnot_si256(_mm256_loadu_si256(cls_ptr.add(i + 16).cast()), v_cls),
                );
                let d3 = _mm256_or_si256(
                    _mm256_xor_si256(_mm256_loadu_si256(tag_ptr.add(i + 24).cast()), v_tag),
                    _mm256_andnot_si256(_mm256_loadu_si256(cls_ptr.add(i + 24).cast()), v_cls),
                );
                let m01 = _mm256_min_epu32(d0, d1);
                let m23 = _mm256_min_epu32(d2, d3);
                let m_all = _mm256_min_epu32(m01, m23);
                let has_zero = _mm256_cmpeq_epi32(m_all, v_zero);
                if _mm256_testz_si256(has_zero, has_zero) == 0 {
                    let m0 = _mm256_movemask_ps(_mm256_castsi256_ps(_mm256_cmpeq_epi32(d0, v_zero)))
                        .cast_unsigned();
                    let m1 = _mm256_movemask_ps(_mm256_castsi256_ps(_mm256_cmpeq_epi32(d1, v_zero)))
                        .cast_unsigned();
                    let m2 = _mm256_movemask_ps(_mm256_castsi256_ps(_mm256_cmpeq_epi32(d2, v_zero)))
                        .cast_unsigned();
                    let m3 = _mm256_movemask_ps(_mm256_castsi256_ps(_mm256_cmpeq_epi32(d3, v_zero)))
                        .cast_unsigned();
                    let mut bitmask = m0 | (m1 << 8) | (m2 << 16) | (m3 << 24);
                    while bitmask != 0 {
                        let lane = bitmask.trailing_zeros() as usize;
                        bitmask &= bitmask - 1;
                        let idx = i + lane;
                        if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                            continue;
                        }
                        if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                            continue;
                        }
                        *out_ptr.add(written) = idx as u32;
                        written += 1;
                    }
                }
                i += 32;
            }
        }

        while i + 8 <= limit && written + 8 <= max_out {
            let mut miss: __m256i = v_zero;
            let mut init = false;
            if (MASK & BIT_TAG) != 0 {
                let t = _mm256_loadu_si256(tag_ptr.add(i).cast());
                miss = _mm256_xor_si256(t, v_tag);
                let eq = _mm256_cmpeq_epi32(miss, v_zero);
                if (MASK & !BIT_TAG) != 0 && _mm256_movemask_ps(_mm256_castsi256_ps(eq)) == 0 {
                    i += 8;
                    continue;
                }
                init = true;
            }
            if (MASK & BIT_CLS) != 0 {
                let c = _mm256_andnot_si256(_mm256_loadu_si256(cls_ptr.add(i).cast()), v_cls);
                miss = if init { _mm256_or_si256(miss, c) } else { c };
                init = true;
            }
            if (MASK & BIT_BLO) != 0 {
                let b = _mm256_andnot_si256(_mm256_loadu_si256(blo_ptr.add(i).cast()), v_blo);
                miss = if init { _mm256_or_si256(miss, b) } else { b };
                init = true;
            }
            if (MASK & BIT_BHI) != 0 {
                let h = _mm256_andnot_si256(_mm256_loadu_si256(bhi_ptr.add(i).cast()), v_bhi);
                miss = if init { _mm256_or_si256(miss, h) } else { h };
            }
            let eq = _mm256_cmpeq_epi32(miss, v_zero);
            let bitmask = _mm256_movemask_ps(_mm256_castsi256_ps(eq)).cast_unsigned();
            emit_bitmask(bitmask, i, out_ptr, &mut written);
            i += 8;
        }

        written + super::filter_soa_scalar_into(cols, i, limit, pred, &mut out[written..])
    }

    #[cfg(not(target_feature = "avx2"))]
    fn filter_sse2_masked<const MASK: u8>(
        cols: &SoaColumns<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        if MASK == 0 {
            return filter_soa_mask0(start, limit, out);
        }
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();

        // SAFETY: x86-64 guarantees SSE2. All 16-byte loads are strictly within
        // `limit <= cols.*.len()`, and stores are bounded by `written + 4 <= max_out`.
        unsafe {
            let v_tag = _mm_set1_epi32(pred.tag_id.cast_signed());
            let v_cls = _mm_set1_epi32(pred.class_mask.cast_signed());
            let v_blo = _mm_set1_epi32(pred.bloom_lo.cast_signed());
            let v_bhi = _mm_set1_epi32(pred.bloom_hi.cast_signed());
            let v_zero = _mm_setzero_si128();

            while i + 4 <= limit && written + 4 <= max_out {
                let mut miss: __m128i = v_zero;
                let mut init = false;
                if (MASK & BIT_TAG) != 0 {
                    let t = _mm_loadu_si128(tag_ptr.add(i).cast());
                    miss = _mm_xor_si128(t, v_tag);
                    if (MASK & !BIT_TAG) != 0
                        && _mm_movemask_ps(_mm_castsi128_ps(_mm_cmpeq_epi32(miss, v_zero))) == 0
                    {
                        i += 4;
                        continue;
                    }
                    init = true;
                }
                if (MASK & BIT_CLS) != 0 {
                    let c = _mm_andnot_si128(_mm_loadu_si128(cls_ptr.add(i).cast()), v_cls);
                    miss = if init { _mm_or_si128(miss, c) } else { c };
                    init = true;
                }
                if (MASK & BIT_BLO) != 0 {
                    let b = _mm_andnot_si128(_mm_loadu_si128(blo_ptr.add(i).cast()), v_blo);
                    miss = if init { _mm_or_si128(miss, b) } else { b };
                    init = true;
                }
                if (MASK & BIT_BHI) != 0 {
                    let h = _mm_andnot_si128(_mm_loadu_si128(bhi_ptr.add(i).cast()), v_bhi);
                    miss = if init { _mm_or_si128(miss, h) } else { h };
                }
                let eq = _mm_cmpeq_epi32(miss, v_zero);
                let bitmask = _mm_movemask_ps(_mm_castsi128_ps(eq)).cast_unsigned();
                emit_bitmask(bitmask, i, out_ptr, &mut written);
                i += 4;
            }
        }

        written + super::filter_soa_scalar_into(cols, i, limit, pred, &mut out[written..])
    }

    #[target_feature(enable = "avx2")]
    unsafe fn filter_avx2_compact_masked<const MASK: u8>(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id_u8.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();
        let want_tag_u8 = pred.tag_id as u8;
        let want_cls = pred.class_mask;
        let want_blo = pred.bloom_lo;
        let want_bhi = pred.bloom_hi;
        let v_tag = _mm256_set1_epi8(want_tag_u8.cast_signed());

        let len = limit.saturating_sub(start);
        let safe_limit64 = if max_out >= len {
            start + (len & !63)
        } else {
            start
        };
        while i < safe_limit64 {
            let eq0 = _mm256_cmpeq_epi8(_mm256_loadu_si256(tag_ptr.add(i).cast()), v_tag);
            let eq1 = _mm256_cmpeq_epi8(_mm256_loadu_si256(tag_ptr.add(i + 32).cast()), v_tag);
            let m0 = u64::from(_mm256_movemask_epi8(eq0).cast_unsigned());
            let m1 = u64::from(_mm256_movemask_epi8(eq1).cast_unsigned());
            let mut bitmask = m0 | (m1 << 32);
            if MASK == BIT_TAG {
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    *out_ptr.add(written) = (i + lane) as u32;
                    written += 1;
                }
            } else {
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    let idx = i + lane;
                    if (MASK & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                        continue;
                    }
                    if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                        continue;
                    }
                    if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                        continue;
                    }
                    *out_ptr.add(written) = idx as u32;
                    written += 1;
                }
            }
            i += 64;
        }
        while i + 64 <= limit && written + 64 <= max_out {
            let eq0 = _mm256_cmpeq_epi8(_mm256_loadu_si256(tag_ptr.add(i).cast()), v_tag);
            let eq1 = _mm256_cmpeq_epi8(_mm256_loadu_si256(tag_ptr.add(i + 32).cast()), v_tag);
            let m0 = u64::from(_mm256_movemask_epi8(eq0).cast_unsigned());
            let m1 = u64::from(_mm256_movemask_epi8(eq1).cast_unsigned());
            let mut bitmask = m0 | (m1 << 32);
            if MASK == BIT_TAG {
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    *out_ptr.add(written) = (i + lane) as u32;
                    written += 1;
                }
            } else {
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    let idx = i + lane;
                    if (MASK & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                        continue;
                    }
                    if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                        continue;
                    }
                    if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                        continue;
                    }
                    *out_ptr.add(written) = idx as u32;
                    written += 1;
                }
            }
            i += 64;
        }
        while i + 32 <= limit && written + 32 <= max_out {
            let t = _mm256_loadu_si256(tag_ptr.add(i).cast());
            let mut bitmask = _mm256_movemask_epi8(_mm256_cmpeq_epi8(t, v_tag)).cast_unsigned();
            if MASK == BIT_TAG {
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    *out_ptr.add(written) = (i + lane) as u32;
                    written += 1;
                }
            } else {
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    let idx = i + lane;
                    if (MASK & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                        continue;
                    }
                    if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                        continue;
                    }
                    if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                        continue;
                    }
                    *out_ptr.add(written) = idx as u32;
                    written += 1;
                }
            }
            i += 32;
        }
        while i < limit && written < max_out {
            if cols.tag_id_u8[i] == want_tag_u8
                && ((MASK & BIT_CLS) == 0 || (cols.class_bits[i] & want_cls) == want_cls)
                && ((MASK & BIT_BLO) == 0 || (cols.bloom_lo[i] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (cols.bloom_hi[i] & want_bhi) == want_bhi)
            {
                out[written] = i as u32;
                written += 1;
            }
            i += 1;
        }
        written
    }

    #[cfg(not(target_feature = "avx2"))]
    fn filter_sse2_compact_masked<const MASK: u8>(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id_u8.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();
        let want_tag_u8 = pred.tag_id as u8;
        let want_cls = pred.class_mask;
        let want_blo = pred.bloom_lo;
        let want_bhi = pred.bloom_hi;

        // SAFETY: x86-64 guarantees SSE2. All 16-byte loads are within
        // `limit <= cols.tag_id_u8.len()` and stores within `out[..max_out]`.
        unsafe {
            let v_tag = _mm_set1_epi8(want_tag_u8.cast_signed());
            while i + 16 <= limit && written + 16 <= max_out {
                let t = _mm_loadu_si128(tag_ptr.add(i).cast());
                let mut bitmask = _mm_movemask_epi8(_mm_cmpeq_epi8(t, v_tag)).cast_unsigned();
                while bitmask != 0 {
                    let lane = bitmask.trailing_zeros() as usize;
                    bitmask &= bitmask - 1;
                    let idx = i + lane;
                    if (MASK & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                        continue;
                    }
                    if (MASK & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                        continue;
                    }
                    if (MASK & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                        continue;
                    }
                    *out_ptr.add(written) = idx as u32;
                    written += 1;
                }
                i += 16;
            }
        }
        while i < limit && written < max_out {
            if cols.tag_id_u8[i] == want_tag_u8
                && ((MASK & BIT_CLS) == 0 || (cols.class_bits[i] & want_cls) == want_cls)
                && ((MASK & BIT_BLO) == 0 || (cols.bloom_lo[i] & want_blo) == want_blo)
                && ((MASK & BIT_BHI) == 0 || (cols.bloom_hi[i] & want_bhi) == want_bhi)
            {
                out[written] = i as u32;
                written += 1;
            }
            i += 1;
        }
        written
    }

    pub(super) fn filter_soa_compact_x86_into(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        end: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = end.min(common_compact_len(cols));
        if start >= limit || out.is_empty() {
            return 0;
        }
        let mask = pred.active_mask();
        if (mask & BIT_TAG) != 0 && pred.tag_id < u32::from(TAG_U8_ESCAPE) {
            #[cfg(target_feature = "avx2")]
            {
                // SAFETY: AVX2 is statically enabled for this compilation unit.
                return unsafe {
                    dispatch_odd_mask!(
                        mask,
                        filter_avx2_compact_masked,
                        cols,
                        start,
                        limit,
                        pred,
                        out
                    )
                };
            }
            #[cfg(not(target_feature = "avx2"))]
            {
                if std::is_x86_feature_detected!("avx2") {
                    // SAFETY: Runtime feature check confirmed AVX2 support.
                    return unsafe {
                        dispatch_odd_mask!(
                            mask,
                            filter_avx2_compact_masked,
                            cols,
                            start,
                            limit,
                            pred,
                            out
                        )
                    };
                }
                return dispatch_odd_mask!(
                    mask,
                    filter_sse2_compact_masked,
                    cols,
                    start,
                    limit,
                    pred,
                    out
                );
            }
        }
        if (mask & BIT_TAG) == 0 && mask != 0 {
            let wide = SoaColumns {
                tag_id: cols.class_bits,
                class_bits: cols.class_bits,
                bloom_lo: cols.bloom_lo,
                bloom_hi: cols.bloom_hi,
            };
            return filter_soa_x86_into(&wide, start, limit, pred, out);
        }
        filter_soa_compact_scalar_into(cols, start, limit, pred, out)
    }

    pub(super) fn filter_soa_x86_into(
        cols: &SoaColumns<'_>,
        start: usize,
        end: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = end.min(common_len(cols));
        if start >= limit || out.is_empty() {
            return 0;
        }
        let mask = pred.active_mask();
        #[cfg(target_feature = "avx2")]
        {
            // SAFETY: AVX2 is statically enabled for this compilation unit.
            unsafe { dispatch_mask!(mask, filter_avx2_masked, cols, start, limit, pred, out) }
        }
        #[cfg(not(target_feature = "avx2"))]
        {
            if std::is_x86_feature_detected!("avx2") {
                // SAFETY: Runtime feature check confirmed AVX2 support.
                return unsafe {
                    dispatch_mask!(mask, filter_avx2_masked, cols, start, limit, pred, out)
                };
            }
            dispatch_mask!(mask, filter_sse2_masked, cols, start, limit, pred, out)
        }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(unsafe_code)]
mod wasm_simd {
    use super::{
        common_compact_len, common_len, filter_soa_compact_scalar_into, filter_soa_mask0,
        SoaColumns, SoaColumnsCompact, SoaFilterPredicate, BIT_BHI, BIT_BLO, BIT_CLS, BIT_TAG,
        TAG_U8_ESCAPE,
    };
    use core::arch::wasm32::{
        i8x16_bitmask, i8x16_eq, i8x16_splat, u32x4_bitmask, u32x4_eq, u32x4_splat, v128, v128_and,
        v128_andnot, v128_any_true, v128_load, v128_or, v128_xor,
    };

    #[inline(always)]
    unsafe fn emit_bitmask(mut bitmask: u8, base: usize, out_ptr: *mut u32, written: &mut usize) {
        while bitmask != 0 {
            let lane = bitmask.trailing_zeros() as usize;
            *out_ptr.add(*written) = (base + lane) as u32;
            *written += 1;
            bitmask &= bitmask - 1;
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    unsafe fn finish_chunk(
        mask: u8,
        skip: u8,
        prim: v128,
        offset: usize,
        cls_ptr: *const u32,
        blo_ptr: *const u32,
        bhi_ptr: *const u32,
        v_cls: v128,
        v_blo: v128,
        v_bhi: v128,
        v_zero: v128,
    ) -> v128 {
        let rest = mask & !skip;
        if rest == 0 {
            return prim;
        }
        let mut miss = v_zero;
        let mut init = false;
        if (rest & BIT_CLS) != 0 {
            miss = v128_andnot(v_cls, v128_load(cls_ptr.add(offset).cast()));
            init = true;
        }
        if (rest & BIT_BLO) != 0 {
            let b = v128_andnot(v_blo, v128_load(blo_ptr.add(offset).cast()));
            miss = if init { v128_or(miss, b) } else { b };
            init = true;
        }
        if (rest & BIT_BHI) != 0 {
            let h = v128_andnot(v_bhi, v128_load(bhi_ptr.add(offset).cast()));
            miss = if init { v128_or(miss, h) } else { h };
        }
        v128_and(prim, u32x4_eq(miss, v_zero))
    }

    fn filter_wasm_masked(
        mask: u8,
        cols: &SoaColumns<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        if mask == 0 {
            return filter_soa_mask0(start, limit, out);
        }
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();

        // SAFETY: `simd128` target feature is enabled; every 16-byte load is
        // strictly within `limit <= cols.*.len()`, and every store is strictly
        // within `out[..max_out]`.
        unsafe {
            let v_tag = u32x4_splat(pred.tag_id);
            let v_cls = u32x4_splat(pred.class_mask);
            let v_blo = u32x4_splat(pred.bloom_lo);
            let v_bhi = u32x4_splat(pred.bloom_hi);
            let v_zero = u32x4_splat(0);

            if (mask & BIT_TAG) != 0 {
                while i + 16 <= limit && written + 16 <= max_out {
                    let m0 = u32x4_eq(v128_load(tag_ptr.add(i).cast()), v_tag);
                    let m1 = u32x4_eq(v128_load(tag_ptr.add(i + 4).cast()), v_tag);
                    let m2 = u32x4_eq(v128_load(tag_ptr.add(i + 8).cast()), v_tag);
                    let m3 = u32x4_eq(v128_load(tag_ptr.add(i + 12).cast()), v_tag);
                    let any = v128_or(v128_or(m0, m1), v128_or(m2, m3));
                    if v128_any_true(any) {
                        let f0 = finish_chunk(
                            mask, BIT_TAG, m0, i, cls_ptr, blo_ptr, bhi_ptr, v_cls, v_blo, v_bhi,
                            v_zero,
                        );
                        let f1 = finish_chunk(
                            mask,
                            BIT_TAG,
                            m1,
                            i + 4,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            v_cls,
                            v_blo,
                            v_bhi,
                            v_zero,
                        );
                        let f2 = finish_chunk(
                            mask,
                            BIT_TAG,
                            m2,
                            i + 8,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            v_cls,
                            v_blo,
                            v_bhi,
                            v_zero,
                        );
                        let f3 = finish_chunk(
                            mask,
                            BIT_TAG,
                            m3,
                            i + 12,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            v_cls,
                            v_blo,
                            v_bhi,
                            v_zero,
                        );
                        emit_bitmask(u32x4_bitmask(f0), i, out_ptr, &mut written);
                        emit_bitmask(u32x4_bitmask(f1), i + 4, out_ptr, &mut written);
                        emit_bitmask(u32x4_bitmask(f2), i + 8, out_ptr, &mut written);
                        emit_bitmask(u32x4_bitmask(f3), i + 12, out_ptr, &mut written);
                    }
                    i += 16;
                }
            } else if (mask & BIT_CLS) != 0 {
                while i + 16 <= limit && written + 16 <= max_out {
                    let m0 = u32x4_eq(v128_andnot(v_cls, v128_load(cls_ptr.add(i).cast())), v_zero);
                    let m1 = u32x4_eq(
                        v128_andnot(v_cls, v128_load(cls_ptr.add(i + 4).cast())),
                        v_zero,
                    );
                    let m2 = u32x4_eq(
                        v128_andnot(v_cls, v128_load(cls_ptr.add(i + 8).cast())),
                        v_zero,
                    );
                    let m3 = u32x4_eq(
                        v128_andnot(v_cls, v128_load(cls_ptr.add(i + 12).cast())),
                        v_zero,
                    );
                    let any = v128_or(v128_or(m0, m1), v128_or(m2, m3));
                    if v128_any_true(any) {
                        let f0 = finish_chunk(
                            mask, BIT_CLS, m0, i, cls_ptr, blo_ptr, bhi_ptr, v_cls, v_blo, v_bhi,
                            v_zero,
                        );
                        let f1 = finish_chunk(
                            mask,
                            BIT_CLS,
                            m1,
                            i + 4,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            v_cls,
                            v_blo,
                            v_bhi,
                            v_zero,
                        );
                        let f2 = finish_chunk(
                            mask,
                            BIT_CLS,
                            m2,
                            i + 8,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            v_cls,
                            v_blo,
                            v_bhi,
                            v_zero,
                        );
                        let f3 = finish_chunk(
                            mask,
                            BIT_CLS,
                            m3,
                            i + 12,
                            cls_ptr,
                            blo_ptr,
                            bhi_ptr,
                            v_cls,
                            v_blo,
                            v_bhi,
                            v_zero,
                        );
                        emit_bitmask(u32x4_bitmask(f0), i, out_ptr, &mut written);
                        emit_bitmask(u32x4_bitmask(f1), i + 4, out_ptr, &mut written);
                        emit_bitmask(u32x4_bitmask(f2), i + 8, out_ptr, &mut written);
                        emit_bitmask(u32x4_bitmask(f3), i + 12, out_ptr, &mut written);
                    }
                    i += 16;
                }
            }

            while i + 4 <= limit && written + 4 <= max_out {
                let mut miss = v_zero;
                let mut init = false;
                if (mask & BIT_TAG) != 0 {
                    miss = v128_xor(v128_load(tag_ptr.add(i).cast()), v_tag);
                    init = true;
                }
                if (mask & BIT_CLS) != 0 {
                    let c = v128_andnot(v_cls, v128_load(cls_ptr.add(i).cast()));
                    miss = if init { v128_or(miss, c) } else { c };
                    init = true;
                }
                if (mask & BIT_BLO) != 0 {
                    let b = v128_andnot(v_blo, v128_load(blo_ptr.add(i).cast()));
                    miss = if init { v128_or(miss, b) } else { b };
                    init = true;
                }
                if (mask & BIT_BHI) != 0 {
                    let h = v128_andnot(v_bhi, v128_load(bhi_ptr.add(i).cast()));
                    miss = if init { v128_or(miss, h) } else { h };
                }
                let eq = u32x4_eq(miss, v_zero);
                emit_bitmask(u32x4_bitmask(eq), i, out_ptr, &mut written);
                i += 4;
            }
        }

        written + super::filter_soa_scalar_into(cols, i, limit, pred, &mut out[written..])
    }

    fn filter_wasm_compact_masked(
        mask: u8,
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = limit.min(u32::MAX as usize);
        let max_out = out.len();
        let mut written = 0usize;
        let mut i = start;
        let tag_ptr = cols.tag_id_u8.as_ptr();
        let cls_ptr = cols.class_bits.as_ptr();
        let blo_ptr = cols.bloom_lo.as_ptr();
        let bhi_ptr = cols.bloom_hi.as_ptr();
        let out_ptr = out.as_mut_ptr();
        let want_tag_u8 = pred.tag_id as u8;
        let want_cls = pred.class_mask;
        let want_blo = pred.bloom_lo;
        let want_bhi = pred.bloom_hi;

        // SAFETY: `simd128` target feature is enabled; every 16-byte load is
        // strictly within `limit <= cols.tag_id_u8.len()`, and stores are
        // bounded by `written + 64 <= max_out` (or 16).
        unsafe {
            let v_tag = i8x16_splat(want_tag_u8.cast_signed());
            while i + 64 <= limit && written + 64 <= max_out {
                let eq0 = i8x16_eq(v128_load(tag_ptr.add(i).cast()), v_tag);
                let eq1 = i8x16_eq(v128_load(tag_ptr.add(i + 16).cast()), v_tag);
                let eq2 = i8x16_eq(v128_load(tag_ptr.add(i + 32).cast()), v_tag);
                let eq3 = i8x16_eq(v128_load(tag_ptr.add(i + 48).cast()), v_tag);
                let any = v128_or(v128_or(eq0, eq1), v128_or(eq2, eq3));
                if !v128_any_true(any) {
                    i += 64;
                    continue;
                }
                let m0 = u64::from(i8x16_bitmask(eq0));
                let m1 = u64::from(i8x16_bitmask(eq1));
                let m2 = u64::from(i8x16_bitmask(eq2));
                let m3 = u64::from(i8x16_bitmask(eq3));
                let mut bitmask = m0 | (m1 << 16) | (m2 << 32) | (m3 << 48);
                if mask == BIT_TAG {
                    while bitmask != 0 {
                        let lane = bitmask.trailing_zeros() as usize;
                        bitmask &= bitmask - 1;
                        *out_ptr.add(written) = (i + lane) as u32;
                        written += 1;
                    }
                } else {
                    while bitmask != 0 {
                        let lane = bitmask.trailing_zeros() as usize;
                        bitmask &= bitmask - 1;
                        let idx = i + lane;
                        if (mask & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                            continue;
                        }
                        if (mask & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                            continue;
                        }
                        if (mask & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                            continue;
                        }
                        *out_ptr.add(written) = idx as u32;
                        written += 1;
                    }
                }
                i += 64;
            }
            while i + 16 <= limit && written + 16 <= max_out {
                let t = v128_load(tag_ptr.add(i).cast());
                let mut bitmask = i8x16_bitmask(i8x16_eq(t, v_tag));
                if mask == BIT_TAG {
                    while bitmask != 0 {
                        let lane = bitmask.trailing_zeros() as usize;
                        bitmask &= bitmask - 1;
                        *out_ptr.add(written) = (i + lane) as u32;
                        written += 1;
                    }
                } else {
                    while bitmask != 0 {
                        let lane = bitmask.trailing_zeros() as usize;
                        bitmask &= bitmask - 1;
                        let idx = i + lane;
                        if (mask & BIT_CLS) != 0 && (*cls_ptr.add(idx) & want_cls) != want_cls {
                            continue;
                        }
                        if (mask & BIT_BLO) != 0 && (*blo_ptr.add(idx) & want_blo) != want_blo {
                            continue;
                        }
                        if (mask & BIT_BHI) != 0 && (*bhi_ptr.add(idx) & want_bhi) != want_bhi {
                            continue;
                        }
                        *out_ptr.add(written) = idx as u32;
                        written += 1;
                    }
                }
                i += 16;
            }
        }
        while i < limit && written < max_out {
            if cols.tag_id_u8[i] == want_tag_u8
                && ((mask & BIT_CLS) == 0 || (cols.class_bits[i] & want_cls) == want_cls)
                && ((mask & BIT_BLO) == 0 || (cols.bloom_lo[i] & want_blo) == want_blo)
                && ((mask & BIT_BHI) == 0 || (cols.bloom_hi[i] & want_bhi) == want_bhi)
            {
                out[written] = i as u32;
                written += 1;
            }
            i += 1;
        }
        written
    }

    pub(super) fn filter_soa_compact_wasm_simd_into(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        end: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = end.min(common_compact_len(cols));
        if start >= limit || out.is_empty() {
            return 0;
        }
        let mask = pred.active_mask();
        if (mask & BIT_TAG) != 0 && pred.tag_id < u32::from(TAG_U8_ESCAPE) {
            return filter_wasm_compact_masked(mask, cols, start, limit, pred, out);
        }
        if (mask & BIT_TAG) == 0 && mask != 0 {
            let wide = SoaColumns {
                tag_id: cols.class_bits,
                class_bits: cols.class_bits,
                bloom_lo: cols.bloom_lo,
                bloom_hi: cols.bloom_hi,
            };
            return filter_wasm_masked(mask, &wide, start, limit, pred, out);
        }
        filter_soa_compact_scalar_into(cols, start, limit, pred, out)
    }

    pub(super) fn filter_soa_wasm_simd_into(
        cols: &SoaColumns<'_>,
        start: usize,
        end: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        let limit = end.min(common_len(cols));
        if start >= limit || out.is_empty() {
            return 0;
        }
        filter_wasm_masked(pred.active_mask(), cols, start, limit, pred, out)
    }
}

/// Filters dense element indices in `[start, end)` matching `pred`, writing
/// matched indices directly into `out` and returning the count written.
#[inline]
#[optimize(speed)]
pub fn filter_soa_into(
    cols: &SoaColumns<'_>,
    start: usize,
    end: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    #[cfg(target_arch = "aarch64")]
    {
        neon::filter_soa_neon_into(cols, start, end, pred, out)
    }
    #[cfg(all(not(target_arch = "aarch64"), target_arch = "x86_64"))]
    {
        x86::filter_soa_x86_into(cols, start, end, pred, out)
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        wasm_simd::filter_soa_wasm_simd_into(cols, start, end, pred, out)
    }
    #[cfg(not(any(
        target_arch = "aarch64",
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    {
        filter_soa_scalar_into(cols, start, end, pred, out)
    }
}

/// Filters dense element indices across the full `SoA` columns and returns a
/// `Vec<u32>` of matched indices in document order.
#[must_use]
pub fn filter_soa_candidates(cols: &SoaColumns<'_>, pred: SoaFilterPredicate) -> Vec<u32> {
    let len = common_len(cols);
    let mut out = vec![0u32; len];
    let count = filter_soa_into(cols, 0, len, pred, &mut out);
    out.truncate(count);
    out
}

/// Predicate v2 supporting full 64-bit class bitmasks (`class_mask` + `class_mask_hi`)
/// and 64-bit strict-ancestor Bloom masks.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SoaFilterPredicateV2 {
    /// Required interned tag ID, or `0` to match any tag.
    pub tag_id: u32,
    /// Required low 32-bit class bitmask (class IDs `0..32`).
    pub class_mask: u32,
    /// Required high 32-bit class bitmask (class IDs `32..64`).
    pub class_mask_hi: u32,
    /// Required low 32 bits of the 64-bit strict-ancestor Bloom filter.
    pub bloom_lo: u32,
    /// Required high 32 bits of the 64-bit strict-ancestor Bloom filter.
    pub bloom_hi: u32,
}

/// Borrowed contiguous `SoA` columns v2 (`SoaTwinSlab v2`) including `class_bits_hi`.
#[derive(Clone, Copy, Debug)]
pub struct SoaColumnsV2<'a> {
    /// Interned tag IDs per element.
    pub tag_id: &'a [u32],
    /// Low 32-bit class bitmasks per element (`0..32`).
    pub class_bits: &'a [u32],
    /// High 32-bit class bitmasks per element (`32..64`).
    pub class_bits_hi: &'a [u32],
    /// Low 32 bits of strict-ancestor Bloom filter per element.
    pub bloom_lo: &'a [u32],
    /// High 32 bits of strict-ancestor Bloom filter per element.
    pub bloom_hi: &'a [u32],
}

/// Filters dense element indices in `[start, end)` using SIMD across all 5
/// `SoA` columns including `class_bits_hi`.
#[must_use]
pub fn filter_soa_v2_into(
    cols: &SoaColumnsV2<'_>,
    start: usize,
    end: usize,
    pred: SoaFilterPredicateV2,
    out: &mut [u32],
) -> usize {
    let len = cols
        .tag_id
        .len()
        .min(cols.class_bits.len())
        .min(cols.class_bits_hi.len())
        .min(cols.bloom_lo.len())
        .min(cols.bloom_hi.len());
    let limit = end.min(len);
    if start >= limit || out.is_empty() {
        return 0;
    }
    if pred.class_mask_hi == 0 {
        let base = SoaColumns {
            tag_id: cols.tag_id,
            class_bits: cols.class_bits,
            bloom_lo: cols.bloom_lo,
            bloom_hi: cols.bloom_hi,
        };
        return filter_soa_into(
            &base,
            start,
            limit,
            SoaFilterPredicate {
                tag_id: pred.tag_id,
                class_mask: pred.class_mask,
                bloom_lo: pred.bloom_lo,
                bloom_hi: pred.bloom_hi,
            },
            out,
        );
    }
    if pred.class_mask == 0 {
        let swapped = SoaColumns {
            tag_id: cols.tag_id,
            class_bits: cols.class_bits_hi,
            bloom_lo: cols.bloom_lo,
            bloom_hi: cols.bloom_hi,
        };
        return filter_soa_into(
            &swapped,
            start,
            limit,
            SoaFilterPredicate {
                tag_id: pred.tag_id,
                class_mask: pred.class_mask_hi,
                bloom_lo: pred.bloom_lo,
                bloom_hi: pred.bloom_hi,
            },
            out,
        );
    }
    let base = SoaColumns {
        tag_id: cols.tag_id,
        class_bits: cols.class_bits,
        bloom_lo: cols.bloom_lo,
        bloom_hi: cols.bloom_hi,
    };
    let base_pred = SoaFilterPredicate {
        tag_id: pred.tag_id,
        class_mask: pred.class_mask,
        bloom_lo: pred.bloom_lo,
        bloom_hi: pred.bloom_hi,
    };
    let want_hi = pred.class_mask_hi;
    let hi_col = cols.class_bits_hi;
    let max_out = out.len();
    let mut kept = 0usize;
    let mut scratch = [0u32; 256];
    let mut pos = start;
    while pos < limit && kept < max_out {
        let chunk_end = (pos + scratch.len()).min(limit);
        let n = filter_soa_into(&base, pos, chunk_end, base_pred, &mut scratch);
        for &idx_u32 in &scratch[..n] {
            let idx = idx_u32 as usize;
            if (hi_col[idx] & want_hi) == want_hi {
                out[kept] = idx_u32;
                kept += 1;
                if kept >= max_out {
                    break;
                }
            }
        }
        pos = chunk_end;
    }
    kept
}

/// 64-byte cache-line-aligned column chunk for zero-split SIMD loads.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug)]
struct AlignedBlock64([u32; 16]);

/// 64-byte aligned owned `SoA` column slab (`SoaTwinSlab v2`) for zero-copy
/// Node-API / WASM / Rust SIMD scanning.
#[derive(Clone, Debug)]
pub struct SharedSoaBuffer {
    len: usize,
    stride_blocks: usize,
    /// Five contiguous 64B-aligned slabs:
    /// `[0] tag_id`, `[1] class_bits`, `[2] class_bits_hi`, `[3] bloom_lo`, `[4] bloom_hi`.
    slabs: Vec<AlignedBlock64>,
}

impl SharedSoaBuffer {
    /// Allocate a 64-byte-aligned `SoA` buffer with capacity for at least `cap` elements.
    #[must_use]
    pub fn with_capacity(cap: usize) -> Self {
        let stride_blocks = cap.div_ceil(16).max(1);
        Self {
            len: 0,
            stride_blocks,
            slabs: vec![AlignedBlock64([0u32; 16]); stride_blocks * 5],
        }
    }

    /// Number of populated elements.
    #[inline]
    #[must_use]
    pub const fn len(&self) -> usize {
        self.len
    }

    /// Returns `true` if no elements are stored.
    #[inline]
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Element capacity (always a multiple of 16, i.e., 64 bytes).
    #[inline]
    #[must_use]
    pub const fn capacity(&self) -> usize {
        self.stride_blocks * 16
    }

    /// Resize logical length to `new_len`, growing aligned backing storage if needed.
    pub fn resize(&mut self, new_len: usize) {
        if new_len > self.capacity() {
            let new_stride = new_len.div_ceil(16).max(self.stride_blocks * 2);
            let mut next = vec![AlignedBlock64([0u32; 16]); new_stride * 5];
            let old_stride = self.stride_blocks;
            for col in 0..5 {
                next[col * new_stride..col * new_stride + old_stride]
                    .copy_from_slice(&self.slabs[col * old_stride..(col + 1) * old_stride]);
            }
            self.slabs = next;
            self.stride_blocks = new_stride;
        }
        self.len = new_len;
    }

    #[inline]
    #[allow(unsafe_code)]
    fn col_slice(&self, col: usize) -> &[u32] {
        let base = col * self.stride_blocks;
        let ptr = self.slabs[base..].as_ptr().cast::<u32>();
        // SAFETY: `AlignedBlock64` is `#[repr(C)]` containing `[u32; 16]`,
        // `stride_blocks` blocks hold `stride_blocks * 16 >= self.len` contiguous `u32`s.
        unsafe { std::slice::from_raw_parts(ptr, self.len) }
    }

    #[inline]
    #[allow(unsafe_code)]
    fn col_slice_mut(&mut self, col: usize) -> &mut [u32] {
        let base = col * self.stride_blocks;
        let len = self.len;
        let ptr = self.slabs[base..].as_mut_ptr().cast::<u32>();
        // SAFETY: `AlignedBlock64` is `#[repr(C)]` containing `[u32; 16]`,
        // `stride_blocks` blocks hold `stride_blocks * 16 >= len` contiguous `u32`s.
        unsafe { std::slice::from_raw_parts_mut(ptr, len) }
    }

    /// Borrow `tag_id` column slice (64-byte aligned start pointer).
    #[inline]
    #[must_use]
    pub fn tag_id(&self) -> &[u32] {
        self.col_slice(0)
    }

    /// Borrow `class_bits` column slice (64-byte aligned start pointer).
    #[inline]
    #[must_use]
    pub fn class_bits(&self) -> &[u32] {
        self.col_slice(1)
    }

    /// Borrow `class_bits_hi` column slice (64-byte aligned start pointer).
    #[inline]
    #[must_use]
    pub fn class_bits_hi(&self) -> &[u32] {
        self.col_slice(2)
    }

    /// Borrow `bloom_lo` column slice (64-byte aligned start pointer).
    #[inline]
    #[must_use]
    pub fn bloom_lo(&self) -> &[u32] {
        self.col_slice(3)
    }

    /// Borrow `bloom_hi` column slice (64-byte aligned start pointer).
    #[inline]
    #[must_use]
    pub fn bloom_hi(&self) -> &[u32] {
        self.col_slice(4)
    }

    /// Mutable `tag_id` slice.
    #[inline]
    pub fn tag_id_mut(&mut self) -> &mut [u32] {
        self.col_slice_mut(0)
    }

    /// Mutable `class_bits` slice.
    #[inline]
    pub fn class_bits_mut(&mut self) -> &mut [u32] {
        self.col_slice_mut(1)
    }

    /// Mutable `class_bits_hi` slice.
    #[inline]
    pub fn class_bits_hi_mut(&mut self) -> &mut [u32] {
        self.col_slice_mut(2)
    }

    /// Mutable `bloom_lo` slice.
    #[inline]
    pub fn bloom_lo_mut(&mut self) -> &mut [u32] {
        self.col_slice_mut(3)
    }

    /// Mutable `bloom_hi` slice.
    #[inline]
    pub fn bloom_hi_mut(&mut self) -> &mut [u32] {
        self.col_slice_mut(4)
    }

    /// Borrow all 5 columns as a [`SoaColumnsV2`] view.
    #[inline]
    #[must_use]
    pub fn as_columns_v2(&self) -> SoaColumnsV2<'_> {
        SoaColumnsV2 {
            tag_id: self.tag_id(),
            class_bits: self.class_bits(),
            class_bits_hi: self.class_bits_hi(),
            bloom_lo: self.bloom_lo(),
            bloom_hi: self.bloom_hi(),
        }
    }

    /// Run SIMD v2 filtering directly against this 64-byte-aligned buffer.
    #[inline]
    #[must_use]
    pub fn filter_into(
        &self,
        start: usize,
        end: usize,
        pred: SoaFilterPredicateV2,
        out: &mut [u32],
    ) -> usize {
        filter_soa_v2_into(&self.as_columns_v2(), start, end, pred, out)
    }
}

/// Canonical synthetic 4096-element SIMD prefilter benchmark fixture shared across
/// Rust, Blood, and Rattle harnesses (parameters come from `engine_constants`).
#[derive(Clone, Debug)]
pub struct SimdBenchFixture {
    /// Wide `u32` tag IDs (`1..=SIMD_BENCH_TAG_MOD`).
    pub tag_id: Vec<u32>,
    /// Compact `u8` tag IDs mirroring `tag_id`.
    pub tag_id_u8: Vec<u8>,
    /// 32-bit class bitmasks.
    pub class_bits: Vec<u32>,
    /// Low 32-bit ancestor Bloom filter masks.
    pub bloom_lo: Vec<u32>,
    /// High 32-bit ancestor Bloom filter masks.
    pub bloom_hi: Vec<u32>,
    /// Canonical benchmark filter predicate.
    pub pred: SoaFilterPredicate,
}

impl SimdBenchFixture {
    /// Constructs the canonical 4096-element SIMD prefilter benchmark fixture.
    #[must_use]
    pub fn build() -> Self {
        use crate::engine_constants::{
            SIMD_BENCH_BLOOM_HI, SIMD_BENCH_BLOOM_LO_MATCH, SIMD_BENCH_BLOOM_LO_MOD,
            SIMD_BENCH_CLASS_DEFAULT, SIMD_BENCH_CLASS_MATCH, SIMD_BENCH_CLASS_MOD,
            SIMD_BENCH_LEN, SIMD_BENCH_PRED_TAG, SIMD_BENCH_TAG_MOD,
        };
        let len = SIMD_BENCH_LEN;
        let tag_id: Vec<u32> = (0..len)
            .map(|i| u32::try_from((i % SIMD_BENCH_TAG_MOD) + 1).unwrap_or(1))
            .collect();
        let tag_id_u8: Vec<u8> = tag_id.iter().map(|&t| t as u8).collect();
        let class_bits: Vec<u32> = (0..len)
            .map(|i| {
                if i % SIMD_BENCH_CLASS_MOD == 0 {
                    SIMD_BENCH_CLASS_MATCH
                } else {
                    SIMD_BENCH_CLASS_DEFAULT
                }
            })
            .collect();
        let bloom_lo: Vec<u32> = (0..len)
            .map(|i| {
                if i % SIMD_BENCH_BLOOM_LO_MOD == 0 {
                    SIMD_BENCH_BLOOM_LO_MATCH
                } else {
                    0
                }
            })
            .collect();
        let bloom_hi = vec![SIMD_BENCH_BLOOM_HI; len];
        let pred = SoaFilterPredicate {
            tag_id: SIMD_BENCH_PRED_TAG,
            class_mask: SIMD_BENCH_CLASS_MATCH,
            bloom_lo: SIMD_BENCH_BLOOM_LO_MATCH,
            bloom_hi: SIMD_BENCH_BLOOM_HI,
        };
        Self {
            tag_id,
            tag_id_u8,
            class_bits,
            bloom_lo,
            bloom_hi,
            pred,
        }
    }

    /// Borrowed wide `u32` columns view.
    #[inline]
    #[must_use]
    pub fn columns(&self) -> SoaColumns<'_> {
        SoaColumns {
            tag_id: &self.tag_id,
            class_bits: &self.class_bits,
            bloom_lo: &self.bloom_lo,
            bloom_hi: &self.bloom_hi,
        }
    }

    /// Borrowed compact `u8`-tag columns view.
    #[inline]
    #[must_use]
    pub fn compact_columns(&self) -> SoaColumnsCompact<'_> {
        SoaColumnsCompact {
            tag_id_u8: &self.tag_id_u8,
            class_bits: &self.class_bits,
            bloom_lo: &self.bloom_lo,
            bloom_hi: &self.bloom_hi,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine_constants::{BLOOM_H2_PRIME, BLOOM_H2_SEED, SIMD_BENCH_BLOOM_HI};

    fn synthetic_columns(len: usize) -> (Vec<u32>, Vec<u32>, Vec<u32>, Vec<u32>) {
        let mut tag_id = Vec::with_capacity(len);
        let mut class_bits = Vec::with_capacity(len);
        let mut bloom_lo = Vec::with_capacity(len);
        let mut bloom_hi = Vec::with_capacity(len);
        for i in 0..len {
            let v = u32::try_from(i).unwrap_or(0);
            tag_id.push((v % 7) + 1);
            class_bits.push((1u32 << (v % 16)) | (if v % 3 == 0 { 0x0001_0000 } else { 0 }));
            bloom_lo.push(v.wrapping_mul(BLOOM_H2_SEED) | 0x0000_0005);
            bloom_hi.push(v.wrapping_mul(BLOOM_H2_PRIME) | SIMD_BENCH_BLOOM_HI);
        }
        (tag_id, class_bits, bloom_lo, bloom_hi)
    }

    #[test]
    fn simd_matches_scalar_across_edge_lengths_and_all_16_predicate_masks() {
        let mut predicates = Vec::with_capacity(17);
        for mask in 0u8..16 {
            predicates.push(SoaFilterPredicate {
                tag_id: if (mask & BIT_TAG) != 0 { 2 } else { 0 },
                class_mask: if (mask & BIT_CLS) != 0 {
                    0x0001_0000
                } else {
                    0
                },
                bloom_lo: if (mask & BIT_BLO) != 0 {
                    0x0000_0005
                } else {
                    0
                },
                bloom_hi: if (mask & BIT_BHI) != 0 {
                    0x8000_0001
                } else {
                    0
                },
            });
        }
        // Plus impossible predicate (0 matches across full cache lines).
        predicates.push(SoaFilterPredicate {
            tag_id: 99,
            class_mask: 0xffff_ffff,
            bloom_lo: 0xffff_ffff,
            bloom_hi: 0xffff_ffff,
        });

        for len in [
            0usize, 1, 2, 3, 4, 5, 7, 8, 15, 16, 17, 31, 32, 33, 63, 64, 65, 257,
        ] {
            let (tag_id, class_bits, bloom_lo, bloom_hi) = synthetic_columns(len);
            let cols = SoaColumns {
                tag_id: &tag_id,
                class_bits: &class_bits,
                bloom_lo: &bloom_lo,
                bloom_hi: &bloom_hi,
            };
            for &pred in &predicates {
                let simd = filter_soa_candidates(&cols, pred);
                let mut scalar = vec![0u32; len];
                let count = filter_soa_scalar_into(&cols, 0, len, pred, &mut scalar);
                scalar.truncate(count);
                assert_eq!(simd, scalar, "mismatch for len={len}, pred={pred:?}");
            }
        }
    }

    #[test]
    fn simd_respects_subrange_and_output_capacity() {
        let (tag_id, class_bits, bloom_lo, bloom_hi) = synthetic_columns(64);
        let cols = SoaColumns {
            tag_id: &tag_id,
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        let pred = SoaFilterPredicate {
            tag_id: 3,
            class_mask: 0,
            bloom_lo: 0,
            bloom_hi: 0,
        };
        let mut out_simd = [0u32; 3];
        let mut out_scalar = [0u32; 3];
        let n_simd = filter_soa_into(&cols, 5, 58, pred, &mut out_simd);
        let n_scalar = filter_soa_scalar_into(&cols, 5, 58, pred, &mut out_scalar);
        assert_eq!(n_simd, n_scalar);
        assert_eq!(&out_simd[..n_simd], &out_scalar[..n_scalar]);
    }

    #[test]
    fn compact_u8_simd_matches_scalar_across_edge_lengths_and_masks() {
        for len in [
            0usize, 1, 7, 15, 16, 17, 31, 32, 63, 64, 65, 127, 128, 129, 257, 513,
        ] {
            let (tag_id, class_bits, bloom_lo, bloom_hi) = synthetic_columns(len);
            let tag_id_u8: Vec<u8> = tag_id.iter().map(|&t| t.min(255) as u8).collect();
            let cols = SoaColumns {
                tag_id: &tag_id,
                class_bits: &class_bits,
                bloom_lo: &bloom_lo,
                bloom_hi: &bloom_hi,
            };
            let compact = SoaColumnsCompact {
                tag_id_u8: &tag_id_u8,
                class_bits: &class_bits,
                bloom_lo: &bloom_lo,
                bloom_hi: &bloom_hi,
            };
            for mask in 0u8..16 {
                let pred = SoaFilterPredicate {
                    tag_id: if (mask & BIT_TAG) != 0 { 2 } else { 0 },
                    class_mask: if (mask & BIT_CLS) != 0 {
                        0x0001_0000
                    } else {
                        0
                    },
                    bloom_lo: if (mask & BIT_BLO) != 0 {
                        0x0000_0005
                    } else {
                        0
                    },
                    bloom_hi: if (mask & BIT_BHI) != 0 {
                        0x8000_0001
                    } else {
                        0
                    },
                };
                let mut out_compact = vec![0u32; len];
                let mut out_scalar = vec![0u32; len];
                let n_compact = filter_soa_compact_into(&compact, 0, len, pred, &mut out_compact);
                let n_scalar = filter_soa_scalar_into(&cols, 0, len, pred, &mut out_scalar);
                assert_eq!(
                    &out_compact[..n_compact],
                    &out_scalar[..n_scalar],
                    "compact mismatch for len={len}, mask={mask}"
                );
            }
        }
    }

    #[test]
    fn compact_u8_saturates_escaped_tag_ids_above_254() {
        let tag_id_u8 = vec![1u8, TAG_U8_ESCAPE, 2, TAG_U8_ESCAPE, 1];
        let class_bits = vec![0u32; 5];
        let bloom_lo = vec![0u32; 5];
        let bloom_hi = vec![0u32; 5];
        let compact = SoaColumnsCompact {
            tag_id_u8: &tag_id_u8,
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        let pred = SoaFilterPredicate {
            tag_id: 257, // 257 as u8 == 1; must saturate to TAG_U8_ESCAPE (255), NOT wrap to 1
            class_mask: 0,
            bloom_lo: 0,
            bloom_hi: 0,
        };
        let mut out = [0u32; 5];
        let n = filter_soa_compact_into(&compact, 0, 5, pred, &mut out);
        assert_eq!(&out[..n], &[1, 3]);
    }

    #[test]
    fn bloom_hash_token_matches_utf16_for_ascii_and_non_ascii() {
        for (prefix, token) in [
            (b't', "div"),
            (b'c', "active"),
            (b'c', "café"),
            (b'c', "日本語"),
            (b'c', "🚀-rocket"),
            (b'i', "über-id"),
        ] {
            let utf16: Vec<u16> = token.encode_utf16().collect();
            let from_str = bloom_hash_token(prefix, token);
            let from_u16 = bloom_hash_token_utf16(prefix, &utf16);
            assert_eq!(
                from_str, from_u16,
                "UTF-16 Bloom parity mismatch for {token}"
            );
            assert_ne!(from_str, 0);
        }
        // Explicitly verify non-ASCII produces UTF-16 hash rather than UTF-8 hash
        let cafe_utf16: Vec<u16> = "café".encode_utf16().collect();
        assert_eq!(
            bloom_hash_token(b'c', "café"),
            bloom_hash_token_utf16(b'c', &cafe_utf16)
        );
    }

    #[test]
    fn filter_soa_v2_into_small_out_buffer_does_not_drop_dual_matches() {
        // 12 elements match `class_mask` (lo) only, and elements 15 & 18 match BOTH lo and hi.
        let mut buf = SharedSoaBuffer::with_capacity(20);
        buf.resize(20);
        for i in 0..20 {
            buf.tag_id_mut()[i] = 1;
            buf.class_bits_mut()[i] = u32::from(i < 12 || i == 15 || i == 18);
            buf.class_bits_hi_mut()[i] = if i == 15 || i == 18 { 0b10 } else { 0 };
            buf.bloom_lo_mut()[i] = 0;
            buf.bloom_hi_mut()[i] = 0;
        }
        let pred = SoaFilterPredicateV2 {
            tag_id: 1,
            class_mask: 0b1,
            class_mask_hi: 0b10,
            bloom_lo: 0,
            bloom_hi: 0,
        };
        // Output buffer has capacity 2 (far smaller than the 12 lo-only matches!)
        let mut out = [0u32; 2];
        let written = buf.filter_into(0, 20, pred, &mut out);
        assert_eq!(written, 2);
        assert_eq!(&out[..written], &[15, 18]);
    }

    #[test]
    fn filter_truncation_and_start_offset_parity_across_all_masks() {
        let len = 300usize;
        let tag_u32: Vec<u32> = (0..len).map(|i| ((i % 7) + 1) as u32).collect();
        let tag_u8: Vec<u8> = tag_u32.iter().map(|&t| t as u8).collect();
        let class_bits: Vec<u32> = (0..len)
            .map(|i| if i % 3 == 0 { 0b101 } else { 0b001 })
            .collect();
        let bloom_lo: Vec<u32> = (0..len)
            .map(|i| if i % 2 == 0 { 0x0f } else { 0x01 })
            .collect();
        let bloom_hi: Vec<u32> = (0..len)
            .map(|i| if i % 5 == 0 { 0x8000_0003 } else { 0x8000_0001 })
            .collect();
        let cols = SoaColumns {
            tag_id: &tag_u32,
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        let compact = SoaColumnsCompact {
            tag_id_u8: &tag_u8,
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        for start in [0usize, 1, 7, 33, 129] {
            for mask in 0u8..16u8 {
                let pred = SoaFilterPredicate {
                    tag_id: if (mask & BIT_TAG) != 0 { 3 } else { 0 },
                    class_mask: if (mask & BIT_CLS) != 0 { 0b101 } else { 0 },
                    bloom_lo: if (mask & BIT_BLO) != 0 { 0x0f } else { 0 },
                    bloom_hi: if (mask & BIT_BHI) != 0 {
                        0x8000_0003
                    } else {
                        0
                    },
                };
                // Reference naive scan
                let expected: Vec<u32> = (start..len)
                    .filter(|&i| {
                        (pred.tag_id == 0 || tag_u32[i] == pred.tag_id)
                            && (pred.class_mask == 0
                                || (class_bits[i] & pred.class_mask) == pred.class_mask)
                            && (pred.bloom_lo == 0
                                || (bloom_lo[i] & pred.bloom_lo) == pred.bloom_lo)
                            && (pred.bloom_hi == 0
                                || (bloom_hi[i] & pred.bloom_hi) == pred.bloom_hi)
                    })
                    .map(|i| i as u32)
                    .collect();

                for max_out in [0usize, 1, 3, 5, 17, 31, 63, 127, expected.len(), len] {
                    let want_n = expected.len().min(max_out);
                    let mut out_scalar = vec![0u32; max_out];
                    let mut out_simd = vec![0u32; max_out];
                    let mut out_compact = vec![0u32; max_out];
                    let ns = filter_soa_scalar_into(&cols, start, len, pred, &mut out_scalar);
                    let nv = filter_soa_into(&cols, start, len, pred, &mut out_simd);
                    let nc = filter_soa_compact_into(&compact, start, len, pred, &mut out_compact);
                    assert_eq!(
                        &out_scalar[..ns],
                        &expected[..want_n],
                        "scalar mismatch start={start} mask={mask} max_out={max_out}"
                    );
                    assert_eq!(
                        &out_simd[..nv],
                        &expected[..want_n],
                        "simd mismatch start={start} mask={mask} max_out={max_out}"
                    );
                    assert_eq!(
                        &out_compact[..nc],
                        &expected[..want_n],
                        "compact mismatch start={start} mask={mask} max_out={max_out}"
                    );
                }
            }
        }
    }

    #[test]
    fn simd_edge_cases_and_v2_and_metadata() {
        assert_ne!(active_simd_backend(), "");
        assert_ne!(active_simd_runtime_backend(), "");
        let _ = has_compact_u8_simd();

        // Bloom helpers edge cases
        assert_ne!(class_bloom_bits("btn-primary"), 0);
        assert_eq!(attr_bloom_bits("DATA-ID"), attr_bloom_bits("data-id"));
        assert_eq!(bloom_hash_token(b'c', ""), bloom_hash_token_utf16(b'c', &[]));

        let (tag_id, class_bits, bloom_lo, bloom_hi) = synthetic_columns(130);
        let tag_u8: Vec<u8> = tag_id.iter().map(|&t| t.min(254) as u8).collect();
        let cols = SoaColumns {
            tag_id: &tag_id,
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        let compact = SoaColumnsCompact {
            tag_id_u8: &tag_u8,
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };

        // Empty output & inverted/empty ranges
        let pred_all = SoaFilterPredicate::default();
        assert_eq!(filter_soa_scalar_into(&cols, 0, 10, pred_all, &mut []), 0);
        assert_eq!(filter_soa_into(&cols, 0, 10, pred_all, &mut []), 0);
        assert_eq!(filter_soa_compact_scalar_into(&compact, 0, 10, pred_all, &mut []), 0);
        assert_eq!(filter_soa_compact_into(&compact, 0, 10, pred_all, &mut []), 0);
        assert_eq!(filter_soa_scalar_into(&cols, 20, 10, pred_all, &mut [0; 4]), 0);
        assert_eq!(filter_soa_into(&cols, 20, 10, pred_all, &mut [0; 4]), 0);
        assert_eq!(filter_soa_compact_scalar_into(&compact, 20, 10, pred_all, &mut [0; 4]), 0);
        assert_eq!(filter_soa_compact_into(&compact, 20, 10, pred_all, &mut [0; 4]), 0);

        // Mismatched column lengths
        let short_cols = SoaColumns {
            tag_id: &tag_id[..5],
            class_bits: &class_bits,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        let mut out = [0u32; 16];
        assert_eq!(filter_soa_into(&short_cols, 0, 100, pred_all, &mut out), 5);

        // Small output capacities with all-matching predicate
        for cap in [1usize, 2, 3, 7, 15, 16, 17, 31, 32, 33] {
            let mut o_scalar = vec![0u32; cap];
            let mut o_simd = vec![0u32; cap];
            let mut o_compact = vec![0u32; cap];
            let ns = filter_soa_scalar_into(&cols, 1, 130, pred_all, &mut o_scalar);
            let nv = filter_soa_into(&cols, 1, 130, pred_all, &mut o_simd);
            let nc = filter_soa_compact_into(&compact, 1, 130, pred_all, &mut o_compact);
            assert_eq!(ns, cap);
            assert_eq!(nv, cap);
            assert_eq!(nc, cap);
            assert_eq!(o_scalar, o_simd);
            assert_eq!(o_scalar, o_compact);
        }

        // Exercise filter_soa_candidates, filter_soa_v2_into (all class_mask/class_mask_hi combos),
        // compact tag_id == 0 and tag_id >= TAG_U8_ESCAPE, and SharedSoaBuffer grow/shrink/slices.
        let cands = filter_soa_candidates(
            &cols,
            SoaFilterPredicate {
                tag_id: 2,
                class_mask: 1,
                bloom_lo: 1,
                bloom_hi: 1,
            },
        );
        assert_ne!(cands.len(), 0);

        let class_bits_hi: Vec<u32> = (0..130)
            .map(|i| if i % 3 == 0 { 0b101 } else { 0b001 })
            .collect();
        let cols_v2 = SoaColumnsV2 {
            tag_id: &tag_id,
            class_bits: &class_bits,
            class_bits_hi: &class_bits_hi,
            bloom_lo: &bloom_lo,
            bloom_hi: &bloom_hi,
        };
        let mut out_v2 = vec![0u32; 130];
        assert_eq!(
            filter_soa_v2_into(&cols_v2, 10, 5, SoaFilterPredicateV2::default(), &mut out_v2),
            0
        );
        assert_eq!(
            filter_soa_v2_into(&cols_v2, 0, 10, SoaFilterPredicateV2::default(), &mut []),
            0
        );
        for pred_v2 in [
            SoaFilterPredicateV2 { tag_id: 2, class_mask: 1, class_mask_hi: 0, bloom_lo: 0, bloom_hi: 0 },
            SoaFilterPredicateV2 { tag_id: 2, class_mask: 0, class_mask_hi: 0b101, bloom_lo: 0, bloom_hi: 0 },
            SoaFilterPredicateV2 { tag_id: 0, class_mask: 1, class_mask_hi: 0b101, bloom_lo: 1, bloom_hi: 1 },
            SoaFilterPredicateV2 { tag_id: 2, class_mask: 1, class_mask_hi: 0b101, bloom_lo: 0, bloom_hi: 0 },
        ] {
            let n = filter_soa_v2_into(&cols_v2, 0, 130, pred_v2, &mut out_v2);
            let mut small = [0u32; 2];
            let ns = filter_soa_v2_into(&cols_v2, 0, 130, pred_v2, &mut small);
            assert_eq!(ns, n.min(2));
            assert_eq!(&small[..ns], &out_v2[..ns]);
        }

        // Compact tag_id == 0 (class/bloom only), tag_id >= 255 (escape fallback), and bloom mismatches
        for p in [
            SoaFilterPredicate { tag_id: 0, class_mask: 1, bloom_lo: 0, bloom_hi: 0 },
            SoaFilterPredicate { tag_id: 0, class_mask: 0, bloom_lo: 0b100, bloom_hi: 0 },
            SoaFilterPredicate { tag_id: 0, class_mask: 0, bloom_lo: 0, bloom_hi: 0b100 },
            SoaFilterPredicate { tag_id: 0, class_mask: 1, bloom_lo: 0b100, bloom_hi: 0 },
            SoaFilterPredicate { tag_id: 0, class_mask: 1, bloom_lo: 0, bloom_hi: 0b100 },
            SoaFilterPredicate { tag_id: 0, class_mask: 0, bloom_lo: 1, bloom_hi: 0b100 },
            SoaFilterPredicate { tag_id: 0, class_mask: 1, bloom_lo: 1, bloom_hi: 1 },
            SoaFilterPredicate { tag_id: 300, class_mask: 1, bloom_lo: 0, bloom_hi: 0 },
            SoaFilterPredicate { tag_id: 2, class_mask: 1, bloom_lo: 1, bloom_hi: 1 },
            SoaFilterPredicate { tag_id: 2, class_mask: 1, bloom_lo: 0b100, bloom_hi: 0 },
            SoaFilterPredicate { tag_id: 2, class_mask: 1, bloom_lo: 0, bloom_hi: 0b100 },
        ] {
            let mut os = vec![0u32; 130];
            let mut oc = vec![0u32; 130];
            let ns = filter_soa_compact_scalar_into(&compact, 0, 130, p, &mut os);
            let nc = filter_soa_compact_into(&compact, 0, 130, p, &mut oc);
            assert_eq!(ns, nc);
            assert_eq!(&os[..ns], &oc[..nc]);
        }

        let mut buf = SharedSoaBuffer::with_capacity(8);
        assert!(buf.is_empty());
        assert_eq!(buf.len(), 0);
        assert!(buf.capacity() >= 16);
        buf.resize(40);
        assert!(!buf.is_empty());
        assert_eq!(buf.len(), 40);
        assert!(buf.capacity() >= 48);
        buf.resize(12);
        assert_eq!(buf.len(), 12);
    }

    #[test]
    fn shared_bench_fixture_and_generated_helpers_match_expected() {
        use crate::engine_constants::{
            lookup_preinterned_attr_packed, lookup_preinterned_tag_packed, swar_lower_u64,
            AID_HREF, EXPECTED_SIMD_PREFILTER_4096, SIMD_BENCH_LEN, TID_DIV,
        };
        let fx = SimdBenchFixture::build();
        let cols = fx.columns();
        let compact = fx.compact_columns();
        let mut out_simd = vec![0u32; SIMD_BENCH_LEN];
        let mut out_compact = vec![0u32; SIMD_BENCH_LEN];
        let mut out_scalar = vec![0u32; SIMD_BENCH_LEN];
        let n_simd = filter_soa_into(&cols, 0, SIMD_BENCH_LEN, fx.pred, &mut out_simd);
        let n_compact = filter_soa_compact_into(&compact, 0, SIMD_BENCH_LEN, fx.pred, &mut out_compact);
        let n_scalar = filter_soa_scalar_into(&cols, 0, SIMD_BENCH_LEN, fx.pred, &mut out_scalar);
        assert_eq!(n_simd, EXPECTED_SIMD_PREFILTER_4096);
        assert_eq!(n_compact, EXPECTED_SIMD_PREFILTER_4096);
        assert_eq!(n_scalar, EXPECTED_SIMD_PREFILTER_4096);
        assert_eq!(&out_simd[..n_simd], &out_scalar[..n_scalar]);
        assert_eq!(&out_compact[..n_compact], &out_scalar[..n_scalar]);

        let div_packed = swar_lower_u64(u64::from_le_bytes(*b"DIV\0\0\0\0\0"));
        assert_eq!(lookup_preinterned_tag_packed(div_packed), Some(TID_DIV));
        assert_eq!(lookup_preinterned_tag_packed(0), None);
        let href_packed = swar_lower_u64(u64::from_le_bytes(*b"HREF\0\0\0\0"));
        assert_eq!(lookup_preinterned_attr_packed(href_packed), Some(AID_HREF));
        assert_eq!(lookup_preinterned_attr_packed(0), None);
    }
}
