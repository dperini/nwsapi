//! Zero-copy Node-API SIMD filter operating directly on caller-owned
//! JavaScript `Uint32Array` typed-array backing stores.

use nwsapi::simd::{
    active_simd_backend, filter_soa_compact_into, filter_soa_into, SoaColumns, SoaColumnsCompact,
    SoaFilterPredicate,
};

/// Active native SIMD backend compiled into `nwsapi-node`.
#[must_use]
pub const fn simd_backend_name() -> &'static str {
    active_simd_backend()
}

/// Filter contiguous typed-array slices in place with zero copies.
#[allow(clippy::too_many_arguments)]
pub fn filter_shared_columns(
    tag_id: &[u32],
    class_bits: &[u32],
    bloom_lo: &[u32],
    bloom_hi: &[u32],
    start: usize,
    end: usize,
    want_tag: u32,
    want_class_mask: u32,
    want_bloom_lo: u32,
    want_bloom_hi: u32,
    out: &mut [u32],
) -> usize {
    let cols = SoaColumns {
        tag_id,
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
    filter_soa_into(&cols, start, end, pred, out)
}

/// Filter compact `u8` tag-ID + `u32` class/bloom typed-array slices in place
/// using 64-element NEON / 32-element AVX2 narrow-tag SIMD with zero copies.
#[allow(clippy::too_many_arguments)]
pub fn filter_shared_columns_compact(
    tag_id_u8: &[u8],
    class_bits: &[u32],
    bloom_lo: &[u32],
    bloom_hi: &[u32],
    start: usize,
    end: usize,
    want_tag: u32,
    want_class_mask: u32,
    want_bloom_lo: u32,
    want_bloom_hi: u32,
    out: &mut [u32],
) -> usize {
    let cols = SoaColumnsCompact {
        tag_id_u8,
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
    filter_soa_compact_into(&cols, start, end, pred, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_columns_filter_matches_expected_indices() {
        assert_ne!(simd_backend_name(), "");
        let tag_id = [1u32, 2, 1, 2, 1, 1, 3, 1];
        let class_bits = [0b101u32, 0b101, 0b001, 0b111, 0b111, 0b100, 0b111, 0b101];
        let bloom_lo = [0b11u32, 0b11, 0b11, 0b01, 0b11, 0b11, 0b11, 0b10];
        let bloom_hi = [0u32; 8];
        let mut out = [0u32; 8];

        let count = filter_shared_columns(
            &tag_id,
            &class_bits,
            &bloom_lo,
            &bloom_hi,
            0,
            8,
            1,
            0b101,
            0b11,
            0,
            &mut out,
        );
        assert_eq!(&out[..count], &[0, 4]);

        let tag_u8 = [1u8, 2, 1, 2, 1, 1, 3, 1];
        let mut out_u8 = [0u32; 8];
        let count_u8 = filter_shared_columns_compact(
            &tag_u8,
            &class_bits,
            &bloom_lo,
            &bloom_hi,
            0,
            8,
            1,
            0b101,
            0b11,
            0,
            &mut out_u8,
        );
        assert_eq!(&out_u8[..count_u8], &[0, 4]);
    }
}
