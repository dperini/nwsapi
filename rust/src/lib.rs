#![deny(unsafe_code)]

//! Experimental Rust selector matching for NWSAPI v3.
//! The optional `jit` feature adds native code generation on `AArch64` and x86-64.

#[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
#[allow(unsafe_code)]
pub mod jit;

pub mod engine_constants;
pub mod has_policy;
pub mod simd;

use std::collections::HashSet;
use std::hash::Hash;

/// Relationship between a selected element and an element matching its `:has()` argument.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Relationship {
    Child,
    Descendant,
}

/// Keeps the anchors that have at least one witness in the requested relationship.
///
/// The caller supplies anchors and witnesses that already match their respective
/// compounds. Anchors should be unique and in document order. Output preserves
/// their order. The parent callback must return the DOM parent in the same query
/// tree, stopping at the root or an earlier traversal boundary. Its links must
/// be acyclic. Both inputs and the callback must see the same tree snapshot.
pub fn filter_anchors<H: Copy + Eq + Hash>(
    anchors: impl IntoIterator<Item = H>,
    witnesses: impl IntoIterator<Item = H>,
    relationship: Relationship,
    mut parent: impl FnMut(H) -> Option<H>,
) -> Vec<H> {
    let mut marked = HashSet::new();
    for witness in witnesses {
        let mut ancestor = parent(witness);
        while let Some(node) = ancestor {
            // An earlier walk through this node already marked all its ancestors.
            if !marked.insert(node) || relationship == Relationship::Child {
                break;
            }
            ancestor = parent(node);
        }
    }
    anchors
        .into_iter()
        .filter(|anchor| marked.contains(anchor))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{filter_anchors, Relationship};

    #[test]
    fn preserves_anchor_order_and_strict_relationships() {
        // 0 -> (1 -> (2 -> 3, 4), 5 -> 6, 7); 8 is disconnected.
        let parents = [
            None,
            Some(0),
            Some(1),
            Some(2),
            Some(1),
            Some(0),
            Some(5),
            Some(0),
            None,
        ];
        let anchors = [0, 1, 2, 3, 5, 7, 8];
        let witnesses = [6, 4, 3, 3, 8];
        let parent = |node: usize| parents[node];

        assert_eq!(
            filter_anchors(anchors, witnesses, Relationship::Child, parent),
            [1, 2, 5]
        );
        assert_eq!(
            filter_anchors(anchors, witnesses, Relationship::Descendant, parent),
            [0, 1, 2, 5]
        );
        assert_eq!(
            filter_anchors(anchors, [], Relationship::Descendant, parent),
            [] as [usize; 0]
        );
    }

    #[test]
    fn generated_engine_constants_helpers_cover_all_preinterned_entries() {
        use crate::engine_constants::{
            lookup_preinterned_attr_packed, lookup_preinterned_tag_packed, swar_lower_u64,
            PREINTERNED_ATTR_NAMES, PREINTERNED_TAG_NAMES,
        };

        fn pack_le_u64(s: &str) -> u64 {
            let mut acc = 0u64;
            for (i, &b) in s.as_bytes().iter().enumerate() {
                acc |= u64::from(b) << (i * 8);
            }
            acc
        }

        for (idx, &name) in PREINTERNED_TAG_NAMES.iter().enumerate() {
            if name.starts_with('#') {
                continue;
            }
            let packed = swar_lower_u64(pack_le_u64(&name.to_ascii_uppercase()));
            assert_eq!(
                lookup_preinterned_tag_packed(packed),
                Some(idx as u32),
                "tag mismatch for {name}"
            );
        }
        assert_eq!(lookup_preinterned_tag_packed(0), None);
        assert_eq!(lookup_preinterned_tag_packed(pack_le_u64("zzzzzz")), None);

        for (idx, &name) in PREINTERNED_ATTR_NAMES.iter().enumerate() {
            let packed = swar_lower_u64(pack_le_u64(&name.to_ascii_uppercase()));
            assert_eq!(
                lookup_preinterned_attr_packed(packed),
                Some(idx as u32),
                "attr mismatch for {name}"
            );
        }
        assert_eq!(lookup_preinterned_attr_packed(0), None);
        assert_eq!(lookup_preinterned_attr_packed(pack_le_u64("zzzzzz")), None);
    }

    #[test]
    fn generated_pack_lower_and_fast_parse_flags_edge_cases() {
        use crate::engine_constants::{
            fast_parse_tag_flags, is_void_packed, pack_lower_u64, FAST_PARSE_TF_BAILOUT,
            FAST_PARSE_TF_CLOSES_P, FAST_PARSE_TF_INBODY_SPECIAL, FAST_PARSE_TF_VOID,
            PTAG_FIELDSET, PTAG_PARAM,
        };

        assert_eq!(pack_lower_u64(b""), 0);
        assert_eq!(pack_lower_u64(b"123456789"), 0);
        assert_eq!(pack_lower_u64(b"\0"), 0);
        assert_eq!(pack_lower_u64(b"a\0"), 0);
        assert_eq!(pack_lower_u64(b"div\0"), 0);
        assert_eq!(pack_lower_u64(b"1234567\0"), 0);
        assert_eq!(pack_lower_u64(b"FIELDSET"), PTAG_FIELDSET);
        assert_eq!(pack_lower_u64(b"PARAM"), PTAG_PARAM);
        assert!(is_void_packed(PTAG_PARAM));
        assert!(!is_void_packed(PTAG_FIELDSET));
        assert_ne!(
            fast_parse_tag_flags(PTAG_FIELDSET, "fieldset") & FAST_PARSE_TF_CLOSES_P,
            0
        );
        assert_ne!(
            fast_parse_tag_flags(PTAG_PARAM, "param") & FAST_PARSE_TF_VOID,
            0
        );
        assert_eq!(
            fast_parse_tag_flags(0, "blockquote"),
            FAST_PARSE_TF_CLOSES_P | FAST_PARSE_TF_INBODY_SPECIAL
        );
        assert_eq!(fast_parse_tag_flags(0, "plaintext"), FAST_PARSE_TF_BAILOUT);
        assert!(crate::engine_constants::is_serialize_void_packed(
            crate::engine_constants::PTAG_KEYGEN
        ));
        assert!(crate::engine_constants::is_serialize_rawtext(
            crate::engine_constants::PTAG_STYLE,
            "style"
        ));
        assert!(crate::engine_constants::is_serialize_rawtext(
            0,
            "plaintext"
        ));
        assert!(!crate::engine_constants::is_serialize_rawtext(0, "div"));
    }
}
