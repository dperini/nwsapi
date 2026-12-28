//! Zero-copy WASM linear-memory `SoA` slab with in-place SIMD candidate filtering.
//!
//! Uses a **single contiguous 64-byte-aligned backing slab** inside WASM linear
//! memory so JavaScript can back `SoaSnapshot` columns directly over
//! `wasm.memory.buffer` with zero marshalling copies, incremental in-place
//! updates, and full SIMD pre-filtering.

use nwsapi::engine_constants::{
    SHARED_SOA_COLUMN_COUNT as COLUMN_COUNT, SHARED_SOA_COL_BLOOM_HI as COL_BLOOM_HI,
    SHARED_SOA_COL_BLOOM_LO as COL_BLOOM_LO, SHARED_SOA_COL_CLASS_BITS as COL_CLASS_BITS,
    SHARED_SOA_COL_CLASS_BITS_HI as COL_CLASS_BITS_HI, SHARED_SOA_COL_RESULTS as COL_RESULTS,
    SHARED_SOA_COL_TAG_ID as COL_TAG_ID, SHARED_SOA_MIN_STRIDE,
};
use nwsapi::simd::{
    active_simd_backend, filter_soa_compact_into, filter_soa_into, filter_soa_v2_into, SoaColumns,
    SoaColumnsCompact, SoaColumnsV2, SoaFilterPredicate, SoaFilterPredicateV2,
};
use wasm_bindgen::prelude::*;

/// 64-byte cache-line-aligned block of 16 `u32` words.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
struct AlignedBlock64([u32; SHARED_SOA_MIN_STRIDE]);

/// Round column stride up to a multiple of 16 `u32`s (64 bytes = 1 cache line).
#[inline]
const fn align_stride(cap: usize) -> usize {
    let min_cap = if cap < SHARED_SOA_MIN_STRIDE {
        SHARED_SOA_MIN_STRIDE
    } else {
        cap
    };
    (min_cap + (SHARED_SOA_MIN_STRIDE - 1)) & !(SHARED_SOA_MIN_STRIDE - 1)
}

/// Number of `AlignedBlock64` blocks needed for `COLUMN_COUNT` `u32` columns
/// plus the trailing `tag_id_u8` byte column at 64-byte alignment.
#[inline]
const fn total_slab_blocks(stride: usize) -> usize {
    let u32_blocks = (stride / SHARED_SOA_MIN_STRIDE) * COLUMN_COUNT;
    let u8_blocks = stride.div_ceil(64);
    u32_blocks + u8_blocks
}

fn alloc_aligned_slab(stride: usize) -> Box<[AlignedBlock64]> {
    vec![AlignedBlock64([0u32; SHARED_SOA_MIN_STRIDE]); total_slab_blocks(stride)]
        .into_boxed_slice()
}

/// Contiguous 64-byte-aligned Structure-of-Arrays slab owned inside WASM linear memory.
///
/// Packs the 6 active `u32` columns (`tag_id`, `class_bits`, `class_bits_hi`,
/// `bloom_lo`, `bloom_hi`, `results`) followed by `tag_id_u8` in a single
/// 64-byte-aligned allocation so JS `rebindViews()` derives every column offset
/// from just `slab_ptr()` + `capacity()`. Optional `parent_idx` and `id_id`
/// columns are allocated lazily only when explicitly requested.
#[wasm_bindgen]
pub struct SharedSoaBuffer {
    len: usize,
    stride: usize,
    slab: Box<[AlignedBlock64]>,
    aux_parent_idx: Vec<u32>,
    aux_id_id: Vec<u32>,
}

impl SharedSoaBuffer {
    #[inline]
    fn u32_words_len(&self) -> usize {
        self.stride * COLUMN_COUNT
    }

    #[inline]
    fn slab_u32_ptr(&self) -> *const u32 {
        self.slab.as_ptr().cast::<u32>()
    }

    #[inline]
    fn slab_u32_mut_ptr(&mut self) -> *mut u32 {
        self.slab.as_mut_ptr().cast::<u32>()
    }

    #[inline]
    fn slab_u32_slice(&self) -> &[u32] {
        // SAFETY: `AlignedBlock64` is `#[repr(C, align(64))]` wrapping `[u32; 16]`,
        // and `slab.len() * 16 >= stride * COLUMN_COUNT`.
        unsafe { std::slice::from_raw_parts(self.slab_u32_ptr(), self.u32_words_len()) }
    }

    #[inline]
    fn slab_u32_slice_mut(&mut self) -> &mut [u32] {
        let words = self.u32_words_len();
        // SAFETY: `AlignedBlock64` is `#[repr(C, align(64))]` wrapping `[u32; 16]`,
        // and `slab.len() * 16 >= words`.
        unsafe { std::slice::from_raw_parts_mut(self.slab_u32_mut_ptr(), words) }
    }

    #[inline]
    fn tag_id_u8_byte_offset(&self) -> usize {
        self.u32_words_len() * 4
    }

    #[inline]
    fn tag_id_u8_slice(&self) -> &[u8] {
        let byte_off = self.tag_id_u8_byte_offset();
        // SAFETY: `total_slab_blocks(stride)` reserves at least `stride` bytes
        // immediately after the `COLUMN_COUNT` `u32` columns.
        unsafe {
            std::slice::from_raw_parts(self.slab.as_ptr().cast::<u8>().add(byte_off), self.stride)
        }
    }

    #[inline]
    fn tag_id_u8_slice_mut(&mut self) -> &mut [u8] {
        let byte_off = self.tag_id_u8_byte_offset();
        let stride = self.stride;
        // SAFETY: `total_slab_blocks(stride)` reserves at least `stride` bytes
        // immediately after the `COLUMN_COUNT` `u32` columns.
        unsafe {
            std::slice::from_raw_parts_mut(
                self.slab.as_mut_ptr().cast::<u8>().add(byte_off),
                stride,
            )
        }
    }

    #[inline]
    fn col_offset(&self, col: usize) -> usize {
        col * self.stride
    }

    #[inline]
    fn col_ptr(&mut self, col: usize) -> *mut u32 {
        let off = self.col_offset(col);
        // SAFETY: `col < COLUMN_COUNT` and `u32_words_len() == COLUMN_COUNT * stride`.
        unsafe { self.slab_u32_mut_ptr().add(off) }
    }
}

#[wasm_bindgen]
impl SharedSoaBuffer {
    /// Allocate a zero-copy 64-byte-aligned contiguous `SoA` slab sized for `capacity` elements.
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        let stride = align_stride(capacity);
        Self {
            len: 0,
            stride,
            slab: alloc_aligned_slab(stride),
            aux_parent_idx: Vec::new(),
            aux_id_id: Vec::new(),
        }
    }

    /// Return the active SIMD backend (`"wasm-simd128"`, `"neon"`, `"sse2"`, or `"scalar"`).
    #[wasm_bindgen]
    #[must_use]
    pub fn simd_backend() -> String {
        active_simd_backend().to_owned()
    }

    /// Current element capacity (64-byte-aligned stride) of every column.
    #[must_use]
    pub fn capacity(&self) -> usize {
        self.stride
    }

    /// Current active element count (`<= capacity()`).
    #[must_use]
    pub fn len(&self) -> usize {
        self.len
    }

    /// Whether the buffer currently holds zero elements.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Ensure capacity for at least `min_capacity` elements while preserving
    /// existing `[0..len)` column data. Callers in JS must re-bind views over
    /// `wasm.memory.buffer` after grow.
    pub fn reserve(&mut self, min_capacity: usize) {
        if min_capacity <= self.stride {
            return;
        }
        let next_stride = align_stride(min_capacity.next_power_of_two());
        let mut next = Self {
            len: self.len,
            stride: next_stride,
            slab: alloc_aligned_slab(next_stride),
            aux_parent_idx: Vec::new(),
            aux_id_id: Vec::new(),
        };
        let copy_len = self.len.min(self.stride);
        if copy_len > 0 {
            let src_u32 = self.slab_u32_slice();
            let old_stride = self.stride;
            let dst_u32 = next.slab_u32_slice_mut();
            for col in 0..COLUMN_COUNT {
                let src_start = col * old_stride;
                let dst_start = col * next_stride;
                dst_u32[dst_start..dst_start + copy_len]
                    .copy_from_slice(&src_u32[src_start..src_start + copy_len]);
            }
            next.tag_id_u8_slice_mut()[..copy_len]
                .copy_from_slice(&self.tag_id_u8_slice()[..copy_len]);
        }
        if !self.aux_parent_idx.is_empty() {
            let mut next_parent = vec![0u32; next_stride];
            if copy_len > 0 {
                next_parent[..copy_len].copy_from_slice(&self.aux_parent_idx[..copy_len]);
            }
            next.aux_parent_idx = next_parent;
        }
        if !self.aux_id_id.is_empty() {
            let mut next_id = vec![0u32; next_stride];
            if copy_len > 0 {
                next_id[..copy_len].copy_from_slice(&self.aux_id_id[..copy_len]);
            }
            next.aux_id_id = next_id;
        }
        *self = next;
    }

    /// Update the active element count (clamped to `capacity()`).
    pub fn set_len(&mut self, len: usize) {
        self.len = len.min(self.stride);
    }

    #[must_use]
    pub fn slab_ptr(&mut self) -> *mut u32 {
        self.slab_u32_mut_ptr()
    }

    #[must_use]
    pub fn column_stride(&self) -> usize {
        self.stride
    }

    #[must_use]
    pub fn parent_idx_ptr(&mut self) -> *mut u32 {
        if self.aux_parent_idx.len() < self.stride {
            self.aux_parent_idx.resize(self.stride, 0);
        }
        self.aux_parent_idx.as_mut_ptr()
    }

    #[must_use]
    pub fn tag_id_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_TAG_ID)
    }

    #[must_use]
    pub fn id_id_ptr(&mut self) -> *mut u32 {
        if self.aux_id_id.len() < self.stride {
            self.aux_id_id.resize(self.stride, 0);
        }
        self.aux_id_id.as_mut_ptr()
    }

    #[must_use]
    pub fn class_bits_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_CLASS_BITS)
    }

    #[must_use]
    pub fn class_bits_hi_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_CLASS_BITS_HI)
    }

    #[must_use]
    pub fn bloom_lo_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_BLOOM_LO)
    }

    #[must_use]
    pub fn bloom_hi_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_BLOOM_HI)
    }

    #[must_use]
    pub fn result_ptr(&self) -> *const u32 {
        // SAFETY: `COL_RESULTS < COLUMN_COUNT` and `u32_words_len() == COLUMN_COUNT * stride`.
        unsafe { self.slab_u32_ptr().add(self.col_offset(COL_RESULTS)) }
    }

    /// Pointer to the compact `u8` tag-ID column in WASM linear memory for 16-wide
    /// `simd128` tag filtering (`filter_simd_compact`).
    #[must_use]
    pub fn tag_id_u8_ptr(&mut self) -> *mut u8 {
        self.tag_id_u8_slice_mut().as_mut_ptr()
    }

    /// Run the compact `u8` tag SIMD pre-filter directly over `[start, end)` in
    /// WASM linear memory (`4×` denser `i8x16` loads), writing matched dense
    /// indices into `result_ptr()` and returning the match count.
    #[allow(clippy::too_many_arguments)]
    pub fn filter_simd_compact(
        &mut self,
        start: usize,
        end: usize,
        want_tag: u32,
        want_class_mask: u32,
        want_bloom_lo: u32,
        want_bloom_hi: u32,
    ) -> usize {
        let limit = end.min(self.len);
        let stride = self.stride;
        let len = self.len;
        let base_ptr = self.slab.as_mut_ptr().cast::<u32>();
        let u8_byte_off = self.tag_id_u8_byte_offset();
        // SAFETY: `tag_id_u8`, `class_bits`, `bloom_lo`, `bloom_hi`, and `results` occupy
        // disjoint non-overlapping slices within the single `slab` allocation.
        let (tag_u8, class_bits, bloom_lo, bloom_hi, results_tail) = unsafe {
            (
                std::slice::from_raw_parts(base_ptr.cast::<u8>().add(u8_byte_off), len),
                std::slice::from_raw_parts(base_ptr.add(COL_CLASS_BITS * stride), len),
                std::slice::from_raw_parts(base_ptr.add(COL_BLOOM_LO * stride), len),
                std::slice::from_raw_parts(base_ptr.add(COL_BLOOM_HI * stride), len),
                std::slice::from_raw_parts_mut(base_ptr.add(COL_RESULTS * stride), stride),
            )
        };
        let cols = SoaColumnsCompact {
            tag_id_u8: tag_u8,
            class_bits,
            bloom_lo,
            bloom_hi,
        };
        let pred = SoaFilterPredicate {
            tag_id: want_tag,
            class_mask: want_class_mask,
            bloom_lo: want_bloom_lo,
            bloom_hi: want_bloom_hi,
        };
        filter_soa_compact_into(&cols, start, limit, pred, results_tail)
    }

    /// Run the SIMD candidate pre-filter directly over `[start, end)` in WASM
    /// linear memory, writing matched dense indices into `result_ptr()` and
    /// returning the match count.
    #[allow(clippy::too_many_arguments)]
    pub fn filter_simd(
        &mut self,
        start: usize,
        end: usize,
        want_tag: u32,
        want_class_mask: u32,
        want_bloom_lo: u32,
        want_bloom_hi: u32,
    ) -> usize {
        let limit = end.min(self.len);
        let stride = self.stride;
        let len = self.len;
        let (inputs, results_tail) = self.slab_u32_slice_mut().split_at_mut(COL_RESULTS * stride);
        let tag_start = COL_TAG_ID * stride;
        let cls_start = COL_CLASS_BITS * stride;
        let blo_start = COL_BLOOM_LO * stride;
        let bhi_start = COL_BLOOM_HI * stride;
        let cols = SoaColumns {
            tag_id: &inputs[tag_start..tag_start + len],
            class_bits: &inputs[cls_start..cls_start + len],
            bloom_lo: &inputs[blo_start..blo_start + len],
            bloom_hi: &inputs[bhi_start..bhi_start + len],
        };
        let pred = SoaFilterPredicate {
            tag_id: want_tag,
            class_mask: want_class_mask,
            bloom_lo: want_bloom_lo,
            bloom_hi: want_bloom_hi,
        };
        filter_soa_into(&cols, start, limit, pred, &mut results_tail[..stride])
    }

    /// Run the 64-bit class bitmask (`class_bits` + `class_bits_hi`) SIMD
    /// pre-filter directly over `[start, end)` in WASM linear memory, writing
    /// matched dense indices into `result_ptr()` and returning the match count.
    #[allow(clippy::too_many_arguments)]
    pub fn filter_simd_v2(
        &mut self,
        start: usize,
        end: usize,
        want_tag: u32,
        want_class_lo: u32,
        want_class_hi: u32,
        want_bloom_lo: u32,
        want_bloom_hi: u32,
    ) -> usize {
        let limit = end.min(self.len);
        let stride = self.stride;
        let len = self.len;
        let (inputs, results_tail) = self.slab_u32_slice_mut().split_at_mut(COL_RESULTS * stride);
        let tag_start = COL_TAG_ID * stride;
        let cls_lo_start = COL_CLASS_BITS * stride;
        let cls_hi_start = COL_CLASS_BITS_HI * stride;
        let blo_start = COL_BLOOM_LO * stride;
        let bhi_start = COL_BLOOM_HI * stride;
        let cols = SoaColumnsV2 {
            tag_id: &inputs[tag_start..tag_start + len],
            class_bits: &inputs[cls_lo_start..cls_lo_start + len],
            class_bits_hi: &inputs[cls_hi_start..cls_hi_start + len],
            bloom_lo: &inputs[blo_start..blo_start + len],
            bloom_hi: &inputs[bhi_start..bhi_start + len],
        };
        let pred = SoaFilterPredicateV2 {
            tag_id: want_tag,
            class_mask: want_class_lo,
            class_mask_hi: want_class_hi,
            bloom_lo: want_bloom_lo,
            bloom_hi: want_bloom_hi,
        };
        filter_soa_v2_into(&cols, start, limit, pred, &mut results_tail[..stride])
    }
}

#[cfg(test)]
mod tests {
    use super::SharedSoaBuffer;

    #[test]
    fn shared_soa_buffer_alloc_grow_and_simd_filters() {
        let mut buf = SharedSoaBuffer::new(4);
        assert_eq!(buf.capacity(), 16);
        assert_eq!(buf.column_stride(), 16);
        assert_eq!(buf.len(), 0);
        assert!(buf.is_empty());
        assert_ne!(SharedSoaBuffer::simd_backend(), "");

        // Populate columns via raw pointers before growing.
        let n = 12usize;
        buf.set_len(n);
        assert_eq!(buf.len(), n);
        assert!(!buf.is_empty());
        let _slab = buf.slab_ptr();
        let parent_ptr = buf.parent_idx_ptr();
        let id_ptr = buf.id_id_ptr();
        let tag_ptr = buf.tag_id_ptr();
        let tag_u8_ptr = buf.tag_id_u8_ptr();
        let cls_lo_ptr = buf.class_bits_ptr();
        let cls_hi_ptr = buf.class_bits_hi_ptr();
        let bloom_lo_ptr = buf.bloom_lo_ptr();
        let bloom_hi_ptr = buf.bloom_hi_ptr();

        // SAFETY: `buf.capacity() >= 16 > n` and every pointer points to an initialized
        // column slice of length `buf.capacity()`.
        unsafe {
            for i in 0..n {
                *parent_ptr.add(i) = i as u32;
                *id_ptr.add(i) = (i + 1) as u32;
                let matched = i % 3 == 0;
                *tag_ptr.add(i) = if matched { 7 } else { 2 };
                *tag_u8_ptr.add(i) = if matched { 7 } else { 2 };
                *cls_lo_ptr.add(i) = if matched { 0b101 } else { 0 };
                *cls_hi_ptr.add(i) = if matched { 0b10 } else { 0 };
                *bloom_lo_ptr.add(i) = if matched { 0xF0 } else { 0 };
                *bloom_hi_ptr.add(i) = if matched { 0x0F } else { 0 };
            }
        }

        // No-op reserve when already large enough, then grow with aux columns preserved.
        buf.reserve(8);
        assert_eq!(buf.capacity(), 16);
        buf.reserve(25);
        assert!(buf.capacity() >= 32);
        assert_eq!(buf.len(), n);

        // Verify filter_simd, filter_simd_compact, and filter_simd_v2 all find indices [0, 3, 6, 9].
        let count_u32 = buf.filter_simd(0, 100, 7, 0b101, 0xF0, 0x0F);
        assert_eq!(count_u32, 4);
        // SAFETY: `result_ptr()` holds at least `count_u32` written indices.
        let hits = unsafe { std::slice::from_raw_parts(buf.result_ptr(), count_u32) };
        assert_eq!(hits, &[0, 3, 6, 9]);

        let count_u8 = buf.filter_simd_compact(0, 100, 7, 0b101, 0xF0, 0x0F);
        assert_eq!(count_u8, 4);
        // SAFETY: `result_ptr()` holds at least `count_u8` written indices.
        let hits_u8 = unsafe { std::slice::from_raw_parts(buf.result_ptr(), count_u8) };
        assert_eq!(hits_u8, &[0, 3, 6, 9]);

        let wide_count = buf.filter_simd_v2(0, 100, 7, 0b101, 0b10, 0xF0, 0x0F);
        assert_eq!(wide_count, 4);
        // SAFETY: `result_ptr()` holds at least `wide_count` written indices.
        let wide_hits = unsafe { std::slice::from_raw_parts(buf.result_ptr(), wide_count) };
        assert_eq!(wide_hits, &[0, 3, 6, 9]);

        // Grow while empty (both without and with lazy aux columns allocated).
        let mut empty = SharedSoaBuffer::new(16);
        empty.reserve(40);
        assert!(empty.capacity() >= 64);
        assert!(empty.is_empty());
        let _p = empty.parent_idx_ptr();
        let _id = empty.id_id_ptr();
        empty.reserve(100);
        assert!(empty.capacity() >= 128);
    }
}
