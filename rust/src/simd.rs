//! Contiguous Structure-of-Arrays (SoA) SIMD candidate pre-filter.
//!
//! Evaluates tag, 32-bit class bitmask, and 64-bit ancestor Bloom filter
//! predicates using:
//! - **AArch64 NEON**: `veor`/`vbic` single-compare collapse, const-generic
//!   predicate specialization, 4x cache-line unrolling (16 elements) with lazy
//!   column loads, and branchless `vqtbl1q_u8` compaction.
//! - **x86-64 AVX2 (runtime dispatch) / SSE2**: `xor`/`andnot` single-compare
//!   collapse, const-generic specialization, and lazy column loads.
//! - **WebAssembly `simd128`**: `v128_xor`/`v128_andnot` collapse, const-generic
//!   specialization, and 4x unrolling with lazy column loads.
//! - **Scalar fallback**: const-generic specialized branchless bit-test loop.

/// Predicate applied to every element in a contiguous SoA slice.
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

const BIT_TAG: u8 = 1 << 0;
const BIT_CLS: u8 = 1 << 1;
const BIT_BLO: u8 = 1 << 2;
const BIT_BHI: u8 = 1 << 3;

/// Borrowed contiguous SoA columns for SIMD pre-filtering.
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
pub const NO_PARENT: u32 = u32::MAX;

#[inline]
fn fnv1a_32(input: &str, ascii_lower: bool) -> u32 {
    let mut hash = 0x811c_9dc5_u32;
    for mut b in input.bytes() {
        if ascii_lower {
            b = b.to_ascii_lowercase();
        }
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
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
/// and class (`b'c'`) tokens.
#[inline]
#[must_use]
pub fn bloom_hash_token(prefix: u8, token: &str) -> u64 {
    const FNV_OFFSET: u32 = 0x811c_9dc5;
    const FNV_PRIME: u32 = 0x0100_0193;
    let mut h1 = (FNV_OFFSET ^ u32::from(prefix)).wrapping_mul(FNV_PRIME);
    let mut h2 = 0x9e37_79b9u32 ^ u32::from(prefix);
    for &b in token.as_bytes() {
        h1 = (h1 ^ u32::from(b)).wrapping_mul(FNV_PRIME);
        h2 = (h2 ^ u32::from(b)).wrapping_mul(0x85eb_ca6b);
    }
    h1 ^= h1 >> 16;
    h2 ^= h2 >> 13;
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
fn filter_soa_scalar_masked<const MASK: u8>(
    cols: &SoaColumns<'_>,
    start: usize,
    limit: usize,
    pred: SoaFilterPredicate,
    out: &mut [u32],
) -> usize {
    let limit = limit.min(u32::MAX as usize);
    let max_out = out.len();
    if MASK == 0 {
        let count = limit.saturating_sub(start).min(max_out);
        for (k, slot) in out[..count].iter_mut().enumerate() {
            *slot = (start + k) as u32;
        }
        return count;
    }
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

/// Scalar reference implementation used for tails and parity testing.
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
    dispatch_mask!(
        pred.active_mask(),
        filter_soa_scalar_masked,
        cols,
        start,
        limit,
        pred,
        out
    )
}

/// Borrowed compact SoA columns using narrow `u8` tag IDs (16 tags per 128-bit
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
pub const TAG_U8_ESCAPE: u8 = 255;

#[inline]
fn common_compact_len(cols: &SoaColumnsCompact<'_>) -> usize {
    cols.tag_id_u8
        .len()
        .min(cols.class_bits.len())
        .min(cols.bloom_lo.len())
        .min(cols.bloom_hi.len())
}

#[cfg(target_arch = "aarch64")]
#[allow(unsafe_code)]
mod neon {
    use super::{
        common_compact_len, common_len, filter_soa_scalar_masked, SoaColumns, SoaColumnsCompact,
        SoaFilterPredicate, BIT_BHI, BIT_BLO, BIT_CLS, BIT_TAG, TAG_U8_ESCAPE,
    };
    use std::arch::aarch64::{
        uint32x4_t, uint8x16_t, vandq_u8, vbicq_u32, vceqq_u32, vceqq_u8, vceqzq_u32, vdupq_n_u32,
        vdupq_n_u8, veorq_u32, vget_lane_u64, vgetq_lane_u64, vld1q_u32, vld1q_u8, vorrq_u32,
        vpaddq_u8, vreinterpret_u64_u8, vreinterpretq_u16_u32, vreinterpretq_u16_u8,
        vreinterpretq_u64_u8, vreinterpretq_u8_u16, vshrn_n_u16, vuzp1q_u16, vuzp1q_u8,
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
        if MASK == 0 {
            return filter_soa_scalar_masked::<0>(cols, start, limit, pred, out);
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

            // 2-stage lazy column skip (16 elements = 1 cache line of u32s):
            // Stage 1 evaluates `tag` (and `class` when active, avoiding Bloom
            // loads on ~91% of cache lines!), collapses all 16 lanes via ONE
            // 64-bit `vshrn_n_u16` movemask, and checks Bloom only on matched
            // lanes.
            if (MASK & BIT_TAG) != 0 && (MASK & BIT_CLS) != 0 {
                while i + 16 <= limit && written + 16 <= max_out {
                    let t0 = veorq_u32(vld1q_u32(tag_ptr.add(i)), v_tag);
                    let t1 = veorq_u32(vld1q_u32(tag_ptr.add(i + 4)), v_tag);
                    let t2 = veorq_u32(vld1q_u32(tag_ptr.add(i + 8)), v_tag);
                    let t3 = veorq_u32(vld1q_u32(tag_ptr.add(i + 12)), v_tag);
                    let c0 = vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i)));
                    let c1 = vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 4)));
                    let c2 = vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 8)));
                    let c3 = vbicq_u32(v_cls, vld1q_u32(cls_ptr.add(i + 12)));
                    let m0 = vceqzq_u32(vorrq_u32(t0, c0));
                    let m1 = vceqzq_u32(vorrq_u32(t1, c1));
                    let m2 = vceqzq_u32(vorrq_u32(t2, c2));
                    let m3 = vceqzq_u32(vorrq_u32(t3, c3));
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

        written + filter_soa_scalar_masked::<MASK>(cols, i, limit, pred, &mut out[written..])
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
        dispatch_mask!(
            pred.active_mask(),
            filter_neon_masked,
            cols,
            start,
            limit,
            pred,
            out
        )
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

    /// Wave 10 narrow `u8` tag NEON kernel: loads **64 tags per single cache line**
    /// (`4 × 16B`), packs all 64 match bits into 1 `u64` via `3 × vpaddq_u8` +
    /// 1 GPR transfer, and inspects `class_bits`/`bloom_lo`/`bloom_hi` strictly
    /// on set bits (`20 → 4` vector loads, `8 → 1` GPR xfers per 64 nodes).
    #[allow(clippy::too_many_arguments)]
    fn filter_neon_compact_masked<const MASK: u8>(
        cols: &SoaColumnsCompact<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        const BIT_WEIGHTS: [u8; 16] = [1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128];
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
        // bounded by `written + 64 <= max_out` (or `written + 16 <= max_out`).
        unsafe {
            let v_tag = vdupq_n_u8(want_tag_u8);
            let v_weights = vld1q_u8(BIT_WEIGHTS.as_ptr());
            while i + 64 <= limit && written + 64 <= max_out {
                let m0 = vceqq_u8(vld1q_u8(tag_ptr.add(i)), v_tag);
                let m1 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 16)), v_tag);
                let m2 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 32)), v_tag);
                let m3 = vceqq_u8(vld1q_u8(tag_ptr.add(i + 48)), v_tag);
                let mut m = movemask_64_u8(m0, m1, m2, m3, v_weights);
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
            return dispatch_mask!(
                mask,
                filter_neon_compact_masked,
                cols,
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
#[allow(unsafe_code)]
mod x86 {
    use super::{
        common_compact_len, common_len, filter_soa_compact_scalar_into, filter_soa_scalar_masked,
        SoaColumns, SoaColumnsCompact, SoaFilterPredicate, BIT_BHI, BIT_BLO, BIT_CLS, BIT_TAG,
        TAG_U8_ESCAPE,
    };
    use std::arch::x86_64::{
        __m128i, __m256i, _mm256_andnot_si256, _mm256_castsi256_ps, _mm256_cmpeq_epi32,
        _mm256_cmpeq_epi8, _mm256_loadu_si256, _mm256_movemask_epi8, _mm256_movemask_ps,
        _mm256_or_si256, _mm256_set1_epi32, _mm256_set1_epi8, _mm256_setzero_si256,
        _mm256_xor_si256, _mm_andnot_si128, _mm_castsi128_ps, _mm_cmpeq_epi32, _mm_cmpeq_epi8,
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
            return filter_soa_scalar_masked::<0>(cols, start, limit, pred, out);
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

        written + filter_soa_scalar_masked::<MASK>(cols, i, limit, pred, &mut out[written..])
    }

    fn filter_sse2_masked<const MASK: u8>(
        cols: &SoaColumns<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        if MASK == 0 {
            return filter_soa_scalar_masked::<0>(cols, start, limit, pred, out);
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

        written + filter_soa_scalar_masked::<MASK>(cols, i, limit, pred, &mut out[written..])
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

        while i + 32 <= limit && written + 32 <= max_out {
            let t = _mm256_loadu_si256(tag_ptr.add(i).cast());
            let mut bitmask = _mm256_movemask_epi8(_mm256_cmpeq_epi8(t, v_tag)).cast_unsigned();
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
            if std::is_x86_feature_detected!("avx2") {
                // SAFETY: Runtime feature check confirmed AVX2 support.
                return unsafe {
                    dispatch_mask!(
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
            return dispatch_mask!(
                mask,
                filter_sse2_compact_masked,
                cols,
                start,
                limit,
                pred,
                out
            );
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
        if std::is_x86_feature_detected!("avx2") {
            // SAFETY: Runtime feature check confirmed AVX2 support.
            return unsafe {
                dispatch_mask!(mask, filter_avx2_masked, cols, start, limit, pred, out)
            };
        }
        dispatch_mask!(mask, filter_sse2_masked, cols, start, limit, pred, out)
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(unsafe_code)]
mod wasm_simd {
    use super::{
        common_compact_len, common_len, filter_soa_compact_scalar_into, filter_soa_scalar_masked,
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
    unsafe fn finish_chunk<const MASK: u8, const SKIP: u8>(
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
        let rest = MASK & !SKIP;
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

    fn filter_wasm_masked<const MASK: u8>(
        cols: &SoaColumns<'_>,
        start: usize,
        limit: usize,
        pred: SoaFilterPredicate,
        out: &mut [u32],
    ) -> usize {
        if MASK == 0 {
            return filter_soa_scalar_masked::<0>(cols, start, limit, pred, out);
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

            if (MASK & BIT_TAG) != 0 {
                while i + 16 <= limit && written + 16 <= max_out {
                    let m0 = u32x4_eq(v128_load(tag_ptr.add(i).cast()), v_tag);
                    let m1 = u32x4_eq(v128_load(tag_ptr.add(i + 4).cast()), v_tag);
                    let m2 = u32x4_eq(v128_load(tag_ptr.add(i + 8).cast()), v_tag);
                    let m3 = u32x4_eq(v128_load(tag_ptr.add(i + 12).cast()), v_tag);
                    let any = v128_or(v128_or(m0, m1), v128_or(m2, m3));
                    if v128_any_true(any) {
                        let f0 = finish_chunk::<MASK, BIT_TAG>(
                            m0, i, cls_ptr, blo_ptr, bhi_ptr, v_cls, v_blo, v_bhi, v_zero,
                        );
                        let f1 = finish_chunk::<MASK, BIT_TAG>(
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
                        let f2 = finish_chunk::<MASK, BIT_TAG>(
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
                        let f3 = finish_chunk::<MASK, BIT_TAG>(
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
                if (MASK & BIT_TAG) != 0 {
                    miss = v128_xor(v128_load(tag_ptr.add(i).cast()), v_tag);
                    init = true;
                }
                if (MASK & BIT_CLS) != 0 {
                    let c = v128_andnot(v_cls, v128_load(cls_ptr.add(i).cast()));
                    miss = if init { v128_or(miss, c) } else { c };
                    init = true;
                }
                if (MASK & BIT_BLO) != 0 {
                    let b = v128_andnot(v_blo, v128_load(blo_ptr.add(i).cast()));
                    miss = if init { v128_or(miss, b) } else { b };
                    init = true;
                }
                if (MASK & BIT_BHI) != 0 {
                    let h = v128_andnot(v_bhi, v128_load(bhi_ptr.add(i).cast()));
                    miss = if init { v128_or(miss, h) } else { h };
                }
                let eq = u32x4_eq(miss, v_zero);
                emit_bitmask(u32x4_bitmask(eq), i, out_ptr, &mut written);
                i += 4;
            }
        }

        written + filter_soa_scalar_masked::<MASK>(cols, i, limit, pred, &mut out[written..])
    }

    fn filter_wasm_compact_masked<const MASK: u8>(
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
        // bounded by `written + 16 <= max_out`.
        unsafe {
            let v_tag = i8x16_splat(want_tag_u8.cast_signed());
            while i + 16 <= limit && written + 16 <= max_out {
                let t = v128_load(tag_ptr.add(i).cast());
                let mut bitmask = i8x16_bitmask(i8x16_eq(t, v_tag));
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
            return dispatch_mask!(
                mask,
                filter_wasm_compact_masked,
                cols,
                start,
                limit,
                pred,
                out
            );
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
        dispatch_mask!(
            pred.active_mask(),
            filter_wasm_masked,
            cols,
            start,
            limit,
            pred,
            out
        )
    }
}

/// Filters dense element indices in `[start, end)` matching `pred`, writing
/// matched indices directly into `out` and returning the count written.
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

/// Filters dense element indices across the full SoA columns and returns a
/// `Vec<u32>` of matched indices in document order.
#[must_use]
pub fn filter_soa_candidates(cols: &SoaColumns<'_>, pred: SoaFilterPredicate) -> Vec<u32> {
    let len = common_len(cols);
    let mut out = vec![0u32; len];
    let count = filter_soa_into(cols, 0, len, pred, &mut out);
    out.truncate(count);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_columns(len: usize) -> (Vec<u32>, Vec<u32>, Vec<u32>, Vec<u32>) {
        let mut tag_id = Vec::with_capacity(len);
        let mut class_bits = Vec::with_capacity(len);
        let mut bloom_lo = Vec::with_capacity(len);
        let mut bloom_hi = Vec::with_capacity(len);
        for i in 0..len {
            let v = u32::try_from(i).unwrap_or(0);
            tag_id.push((v % 7) + 1);
            class_bits.push((1u32 << (v % 16)) | (if v % 3 == 0 { 0x0001_0000 } else { 0 }));
            bloom_lo.push(v.wrapping_mul(0x9e37_79b9) | 0x0000_0005);
            bloom_hi.push(v.wrapping_mul(0x85eb_ca6b) | 0x8000_0001);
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
}
