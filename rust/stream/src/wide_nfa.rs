//! 256-state Wide Bitset NFA (`[u64; 4]`) providing 4× rule capacity over the
//! 64-state [`crate::NfaProgram`] for large streaming stylesheets and multi-rule
//! rewriters while keeping zero-allocation bitmask transitions.

use crate::compiler::{AttrOp, Combinator, CompiledStreamSelector, StreamPseudo};
use crate::nfa::{
    pack_tag_lower_u64, state_matches_attrs, to_lower_stack, FastAttrCheck, NfaState,
};
use smallvec::SmallVec;

/// 256-bit state bitset (`4 × u64`) for up to 256 NFA compound states.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct WideMask(pub [u64; crate::engine_constants::WIDE_NFA_WORDS]);

impl WideMask {
    pub const ZERO: Self = Self([0; crate::engine_constants::WIDE_NFA_WORDS]);

    #[inline]
    #[must_use]
    pub const fn is_zero(self) -> bool {
        (self.0[0] | self.0[1] | self.0[2] | self.0[3]) == 0
    }

    #[inline]
    pub fn set_bit(&mut self, idx: usize) {
        self.0[idx >> 6] |= 1u64 << (idx & 63);
    }

    #[inline]
    #[must_use]
    pub const fn or(self, rhs: Self) -> Self {
        Self([
            self.0[0] | rhs.0[0],
            self.0[1] | rhs.0[1],
            self.0[2] | rhs.0[2],
            self.0[3] | rhs.0[3],
        ])
    }

    #[inline]
    #[must_use]
    pub const fn and(self, rhs: Self) -> Self {
        Self([
            self.0[0] & rhs.0[0],
            self.0[1] & rhs.0[1],
            self.0[2] & rhs.0[2],
            self.0[3] & rhs.0[3],
        ])
    }

    #[inline]
    #[must_use]
    pub const fn and_not(self, rhs: Self) -> Self {
        Self([
            self.0[0] & !rhs.0[0],
            self.0[1] & !rhs.0[1],
            self.0[2] & !rhs.0[2],
            self.0[3] & !rhs.0[3],
        ])
    }

    /// Shift left by 1 bit across all 4 limbs (advancing state `i -> i + 1`).
    #[inline]
    #[must_use]
    pub const fn shl1(self) -> Self {
        Self([
            self.0[0] << 1,
            (self.0[1] << 1) | (self.0[0] >> 63),
            (self.0[2] << 1) | (self.0[1] >> 63),
            (self.0[3] << 1) | (self.0[2] >> 63),
        ])
    }
}

/// Compiled top-down forward Wide NFA supporting up to **256** compound states.
pub struct WideNfaProgram {
    pub(crate) states: Vec<NfaState>,
    pub(crate) start_any_mask: WideMask,
    pub(crate) start_root_mask: WideMask,
    pub(crate) child_trans_mask: WideMask,
    pub(crate) desc_trans_mask: WideMask,
    pub(crate) accept_mask: WideMask,
    pub(crate) attr_check_mask: WideMask,
    pub(crate) root_check_mask: WideMask,
    pub(crate) wildcard_tag_mask: WideMask,
    pub(crate) small_tags: Vec<(u64, WideMask)>,
    pub(crate) long_tags: Vec<(String, WideMask)>,
    pub(crate) accept_rule: Vec<u16>,
}

impl WideNfaProgram {
    /// Maximum compound states supported by [`WideNfaProgram`].
    pub const MAX_STATES: usize = crate::engine_constants::WIDE_NFA_MAX_STATES;

    /// Compile up to 256 compound states across `rules` into a [`WideNfaProgram`].
    #[must_use]
    pub fn try_compile(rules: &[CompiledStreamSelector]) -> Option<Self> {
        if rules.is_empty() || rules.len() > usize::from(u16::MAX) {
            return None;
        }
        let mut total_states = 0usize;
        for rule in rules {
            if !rule.nfa_eligible {
                return None;
            }
            for branch in &rule.branches {
                total_states += branch.compounds.len();
                if total_states > Self::MAX_STATES {
                    return None;
                }
            }
        }
        if total_states == 0 {
            return None;
        }

        let mut states = Vec::with_capacity(total_states);
        let mut start_any_mask = WideMask::ZERO;
        let mut start_root_mask = WideMask::ZERO;
        let mut child_trans_mask = WideMask::ZERO;
        let mut desc_trans_mask = WideMask::ZERO;
        let mut accept_mask = WideMask::ZERO;
        let mut attr_check_mask = WideMask::ZERO;
        let mut root_check_mask = WideMask::ZERO;
        let mut wildcard_tag_mask = WideMask::ZERO;
        let mut small_tags: Vec<(u64, WideMask)> = Vec::new();
        let mut long_tags: Vec<(String, WideMask)> = Vec::new();
        let mut accept_rule = vec![0u16; total_states];

        for (rule_idx, rule) in rules.iter().enumerate() {
            for branch in &rule.branches {
                let base = states.len();
                let len = branch.compounds.len();
                for (step, comp) in branch.compounds.iter().enumerate() {
                    let bit_idx = base + step;
                    let needs_root = comp.pseudos.iter().any(|p| matches!(p, StreamPseudo::Root));
                    let needs_attr_parse =
                        comp.id.is_some() || !comp.classes.is_empty() || !comp.attrs.is_empty();

                    if step == 0 {
                        if needs_root {
                            start_root_mask.set_bit(bit_idx);
                        } else {
                            start_any_mask.set_bit(bit_idx);
                        }
                    }
                    if needs_root {
                        root_check_mask.set_bit(bit_idx);
                    }
                    if needs_attr_parse {
                        attr_check_mask.set_bit(bit_idx);
                    }
                    if let Some(ref tag) = comp.tag {
                        let packed = pack_tag_lower_u64(tag.as_bytes());
                        if packed != 0 {
                            if let Some(entry) = small_tags.iter_mut().find(|e| e.0 == packed) {
                                entry.1.set_bit(bit_idx);
                            } else {
                                let mut m = WideMask::ZERO;
                                m.set_bit(bit_idx);
                                small_tags.push((packed, m));
                            }
                        } else if let Some(entry) =
                            long_tags.iter_mut().find(|e| e.0.as_str() == tag.as_str())
                        {
                            entry.1.set_bit(bit_idx);
                        } else {
                            let mut m = WideMask::ZERO;
                            m.set_bit(bit_idx);
                            long_tags.push((tag.clone(), m));
                        }
                    } else {
                        wildcard_tag_mask.set_bit(bit_idx);
                    }
                    if step + 1 < len {
                        match branch.combinators[step] {
                            Combinator::Child => child_trans_mask.set_bit(bit_idx),
                            Combinator::Descendant => desc_trans_mask.set_bit(bit_idx),
                            Combinator::AdjacentSibling | Combinator::GeneralSibling => {
                                return None;
                            }
                        }
                    } else {
                        accept_mask.set_bit(bit_idx);
                        accept_rule[bit_idx] = rule_idx as u16;
                    }

                    let fast_attr = if comp.id.is_none()
                        && comp.classes.is_empty()
                        && comp.attrs.len() == 1
                        && matches!(comp.attrs[0].op, AttrOp::Exists)
                    {
                        let p = pack_tag_lower_u64(comp.attrs[0].name.as_bytes());
                        if p != 0 {
                            FastAttrCheck::SingleAttrExists(p)
                        } else {
                            FastAttrCheck::None
                        }
                    } else if comp.id.is_none() && comp.classes.len() == 1 && comp.attrs.is_empty()
                    {
                        FastAttrCheck::SingleClass(comp.classes[0].clone())
                    } else {
                        FastAttrCheck::None
                    };

                    states.push(NfaState {
                        id: comp.id.clone(),
                        classes: comp.classes.clone(),
                        attrs: comp.attrs.clone(),
                        fast_attr,
                    });
                }
            }
        }

        Some(Self {
            states,
            start_any_mask,
            start_root_mask,
            child_trans_mask,
            desc_trans_mask,
            accept_mask,
            attr_check_mask,
            root_check_mask,
            wildcard_tag_mask,
            small_tags,
            long_tags,
            accept_rule,
        })
    }

    /// Number of compiled compound states (`1..=256`).
    #[inline]
    #[must_use]
    pub fn state_count(&self) -> usize {
        self.states.len()
    }

    #[inline]
    pub(crate) fn tag_mask_packed(
        &self,
        packed: u64,
        raw_name: &str,
        tag_buf: &mut [u8; 32],
    ) -> WideMask {
        if packed != 0 {
            let mut m = self.wildcard_tag_mask;
            for &(k, v) in &self.small_tags {
                if k == packed {
                    m = m.or(v);
                    break;
                }
            }
            return m;
        }
        if self.long_tags.is_empty() {
            return self.wildcard_tag_mask;
        }
        let lower = to_lower_stack(raw_name, tag_buf);
        let lower_ref = lower.as_ref();
        let mut m = self.wildcard_tag_mask;
        for (k, v) in &self.long_tags {
            if k.as_str() == lower_ref {
                m = m.or(*v);
                break;
            }
        }
        m
    }

    #[inline]
    pub(crate) fn evaluate_candidates(
        &self,
        mut candidates: WideMask,
        depth: usize,
        raw_attrs: &[(&str, &str)],
    ) -> WideMask {
        if depth != 1 {
            candidates = candidates.and_not(self.root_check_mask);
        }
        let check = candidates.and(self.attr_check_mask);
        if check.is_zero() {
            return candidates;
        }
        let mut matched = candidates.and_not(self.attr_check_mask);
        for (limb, &word) in check.0.iter().enumerate() {
            let mut bits = word;
            while bits != 0 {
                let bit = bits.trailing_zeros() as usize;
                bits &= bits - 1;
                let idx = (limb << 6) + bit;
                if state_matches_attrs(&self.states[idx], raw_attrs) {
                    matched.set_bit(idx);
                }
            }
        }
        matched
    }

    #[inline]
    pub(crate) fn collect_matched_rules(&self, matched: WideMask, out: &mut SmallVec<[usize; 8]>) {
        let hits = matched.and(self.accept_mask);
        for (limb, &word) in hits.0.iter().enumerate() {
            let mut bits = word;
            while bits != 0 {
                let bit = bits.trailing_zeros() as usize;
                bits &= bits - 1;
                let idx = (limb << 6) + bit;
                let r = usize::from(self.accept_rule[idx]);
                if !out.contains(&r) {
                    out.push(r);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{WideMask, WideNfaProgram};
    use crate::compiler::{CompiledStreamSelector, StreamBranch, StreamCompound};
    use smallvec::SmallVec;

    #[test]
    fn wide_mask_bit_ops_and_cross_limb_shift() {
        assert!(WideMask::ZERO.is_zero());
        let mut m = WideMask::ZERO;
        m.set_bit(63);
        m.set_bit(127);
        m.set_bit(191);
        assert!(!m.is_zero());
        let shifted = m.shl1();
        assert_eq!(shifted.0, [0, 1, 1, 1]);
        assert_eq!(m.or(shifted).and(shifted), shifted);
        assert_eq!(m.or(shifted).and_not(shifted), m);
    }

    #[test]
    fn wide_nfa_try_compile_limits_long_tags_root_and_matching() {
        // Empty rules -> None
        assert!(WideNfaProgram::try_compile(&[]).is_none());

        // Non-eligible rule (sibling combinator / :first-child) -> None
        let non_elig = CompiledStreamSelector::compile("div:first-child").expect("valid");
        assert!(WideNfaProgram::try_compile(&[non_elig]).is_none());

        // > 256 states -> None
        let too_many: Vec<CompiledStreamSelector> = (0..257)
            .map(|i| CompiledStreamSelector::compile(&format!("div.c{i}")).expect("valid"))
            .collect();
        assert!(WideNfaProgram::try_compile(&too_many).is_none());

        // Zero-compound empty rule -> None
        let empty_rule = CompiledStreamSelector {
            branches: vec![StreamBranch {
                compounds: Vec::new(),
                combinators: Vec::new(),
            }],
            needs_adjacent_sibling: false,
            needs_general_sibling: false,
            needs_type_counts: false,
            needs_id: false,
            needs_classes: false,
            needs_attrs: false,
            nfa_eligible: true,
        };
        assert!(WideNfaProgram::try_compile(&[empty_rule]).is_none());

        // Build > 64 states exercising small tags (deduped), long tags (>8 bytes, deduped),
        // wildcard tags, :root, child/descendant combinators, SingleAttrExists (short & long attr),
        // SingleClass, and multi-attr fallback.
        let mut rules: Vec<CompiledStreamSelector> = (0..66)
            .map(|i| CompiledStreamSelector::compile(&format!("div.k{i}")).expect("valid"))
            .collect();
        rules.push(
            CompiledStreamSelector::compile(
                ":root > blockquote[data-x], blockquote[data-very-long-attr-name] * > span[id=a][data-b=c]",
            )
            .expect("valid"),
        );
        let prog = WideNfaProgram::try_compile(&rules).expect("compiles into WideNfa");
        assert!(prog.state_count() > 64);

        let mut tag_buf = [0u8; 32];
        // Short tag lookup
        let div_packed = crate::nfa::pack_tag_lower_u64(b"div");
        let div_mask = prog.tag_mask_packed(div_packed, "div", &mut tag_buf);
        assert!(!div_mask.is_zero());
        // Long tag lookup (> 8 bytes -> packed == 0)
        let bq_mask = prog.tag_mask_packed(0, "BLOCKQUOTE", &mut tag_buf);
        assert!(!bq_mask.is_zero());
        let miss_long = prog.tag_mask_packed(0, "figcaption", &mut tag_buf);
        assert_eq!(miss_long, prog.wildcard_tag_mask);

        // Evaluate candidates at depth 1 (keeps :root) vs depth 2 (drops :root)
        let matched_d1 = prog.evaluate_candidates(prog.start_root_mask, 1, &[]);
        assert_eq!(matched_d1, prog.start_root_mask);
        let matched_d2 = prog.evaluate_candidates(prog.start_root_mask, 2, &[]);
        assert!(matched_d2.is_zero());

        // Match class k65 in upper limb (bit >= 64) and collect rule index
        let matched_div = prog.evaluate_candidates(div_mask, 2, &[("class", "k65")]);
        let mut out = SmallVec::new();
        prog.collect_matched_rules(matched_div, &mut out);
        assert_eq!(out.as_slice(), &[65]);

        // Program with no long tags hits early return in tag_mask_packed
        let simple = CompiledStreamSelector::compile("p").expect("valid");
        let simple_prog = WideNfaProgram::try_compile(&[simple]).expect("simple wide nfa");
        let mut buf2 = [0u8; 32];
        assert_eq!(
            simple_prog.tag_mask_packed(0, "blockquote", &mut buf2),
            simple_prog.wildcard_tag_mask
        );
        // No attr checks needed hits fast path in evaluate_candidates
        assert_eq!(
            simple_prog.evaluate_candidates(simple_prog.start_any_mask, 2, &[]),
            simple_prog.start_any_mask
        );
    }

    #[test]
    fn wide_nfa_rejects_forged_sibling_combinator() {
        let forged = CompiledStreamSelector {
            branches: vec![StreamBranch {
                compounds: vec![StreamCompound::default(), StreamCompound::default()],
                combinators: vec![crate::compiler::Combinator::AdjacentSibling],
            }],
            needs_adjacent_sibling: false,
            needs_general_sibling: false,
            needs_type_counts: false,
            needs_id: false,
            needs_classes: false,
            needs_attrs: false,
            nfa_eligible: true,
        };
        assert!(WideNfaProgram::try_compile(&[forged]).is_none());
    }
}
