//! Zero-copy WASM linear-memory `SoA` slab with in-place SIMD candidate filtering.
//!
//! Uses a **single contiguous 64-byte-aligned backing slab** inside WASM linear
//! memory so JavaScript can back `SoaSnapshot` columns directly over
//! `wasm.memory.buffer` with zero marshalling copies, incremental in-place
//! updates, and full SIMD pre-filtering.

use nwsapi::simd::{
    active_simd_backend, filter_soa_compact_into, filter_soa_into, filter_soa_v2_into, SoaColumns,
    SoaColumnsCompact, SoaColumnsV2, SoaFilterPredicate, SoaFilterPredicateV2,
};
use wasm_bindgen::prelude::*;

const COLUMN_COUNT: usize = 8;
const COL_PARENT_IDX: usize = 0;
const COL_TAG_ID: usize = 1;
const COL_ID_ID: usize = 2;
const COL_CLASS_BITS: usize = 3;
const COL_CLASS_BITS_HI: usize = 4;
const COL_BLOOM_LO: usize = 5;
const COL_BLOOM_HI: usize = 6;
const COL_RESULTS: usize = 7;

/// Round column stride up to a multiple of 16 `u32`s (64 bytes = 1 cache line).
#[inline]
const fn align_stride(cap: usize) -> usize {
    let min_cap = if cap < 16 { 16 } else { cap };
    (min_cap + 15) & !15
}

/// Contiguous Structure-of-Arrays slab owned inside WASM linear memory.
///
/// All 7 columns live in one contiguous `Vec<u32>` with 64-byte-aligned column
/// strides (`stride * 4` bytes), enabling single-allocation growth and direct
/// zero-copy `Int32Array`/`Uint32Array` column backing in JS.
#[wasm_bindgen]
pub struct SharedSoaBuffer {
    len: usize,
    stride: usize,
    slab: Vec<u32>,
    tag_id_u8: Vec<u8>,
}

impl SharedSoaBuffer {
    #[inline]
    fn col_offset(&self, col: usize) -> usize {
        col * self.stride
    }

    #[inline]
    fn col_ptr(&mut self, col: usize) -> *mut u32 {
        // SAFETY: `col < COLUMN_COUNT` and `slab.len() == COLUMN_COUNT * stride`.
        unsafe { self.slab.as_mut_ptr().add(self.col_offset(col)) }
    }
}

#[wasm_bindgen]
impl SharedSoaBuffer {
    /// Allocate a zero-copy contiguous `SoA` slab sized for `capacity` elements.
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        let stride = align_stride(capacity);
        Self {
            len: 0,
            stride,
            slab: vec![0u32; stride * COLUMN_COUNT],
            tag_id_u8: vec![0u8; stride],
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
        let mut next_slab = vec![0u32; next_stride * COLUMN_COUNT];
        let copy_len = self.len.min(self.stride);
        if copy_len > 0 {
            for col in 0..COLUMN_COUNT {
                let src_start = col * self.stride;
                let dst_start = col * next_stride;
                next_slab[dst_start..dst_start + copy_len]
                    .copy_from_slice(&self.slab[src_start..src_start + copy_len]);
            }
        }
        self.slab = next_slab;
        let mut next_u8 = vec![0u8; next_stride];
        if copy_len > 0 {
            next_u8[..copy_len].copy_from_slice(&self.tag_id_u8[..copy_len]);
        }
        self.tag_id_u8 = next_u8;
        self.stride = next_stride;
    }

    /// Update the active element count (clamped to `capacity()`).
    pub fn set_len(&mut self, len: usize) {
        self.len = len.min(self.stride);
    }

    #[must_use]
    pub fn slab_ptr(&mut self) -> *mut u32 {
        self.slab.as_mut_ptr()
    }

    #[must_use]
    pub fn column_stride(&self) -> usize {
        self.stride
    }

    #[must_use]
    pub fn parent_idx_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_PARENT_IDX)
    }

    #[must_use]
    pub fn tag_id_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_TAG_ID)
    }

    #[must_use]
    pub fn id_id_ptr(&mut self) -> *mut u32 {
        self.col_ptr(COL_ID_ID)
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
        // SAFETY: `COL_RESULTS < COLUMN_COUNT` and `slab.len() == COLUMN_COUNT * stride`.
        unsafe { self.slab.as_ptr().add(self.col_offset(COL_RESULTS)) }
    }

    /// Pointer to the compact `u8` tag-ID column in WASM linear memory for 16-wide
    /// `simd128` tag filtering (`filter_simd_compact`).
    #[must_use]
    pub fn tag_id_u8_ptr(&mut self) -> *mut u8 {
        self.tag_id_u8.as_mut_ptr()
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
        let (inputs, results_tail) = self.slab.split_at_mut(COL_RESULTS * stride);
        let cls_start = COL_CLASS_BITS * stride;
        let blo_start = COL_BLOOM_LO * stride;
        let bhi_start = COL_BLOOM_HI * stride;
        let cols = SoaColumnsCompact {
            tag_id_u8: &self.tag_id_u8[..len],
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
        filter_soa_compact_into(&cols, start, limit, pred, &mut results_tail[..stride])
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
        let (inputs, results_tail) = self.slab.split_at_mut(COL_RESULTS * stride);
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
        let (inputs, results_tail) = self.slab.split_at_mut(COL_RESULTS * stride);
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
