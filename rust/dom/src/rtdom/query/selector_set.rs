//! Multi-selector single-pass engine (`SelectorSet`) with rightmost-key
//! bucketing, 64-bit strict-ancestor Bloom filtering, and CSS Selectors Level 4
//! specificity ordering.

use super::{
    compound_at, matches_complex, simple_not_class_name, AncestorMemoScope, AttrMatch,
    AttributeNamespace, Combinator, CompiledSelector, Complex, Compound, Handle, HostDocumentKind,
    LiveNavigator, NodeType, Pseudo, SelectorError, Tree, TypeNamespace,
};
use crate::rtdom::mutations::DirtyBatch;
use nwsapi_has::simd::{attr_bloom_bits, bloom_hash_token, NO_PARENT};
use rustc_hash::FxHashMap;
use smallvec::SmallVec;
use std::cell::RefCell;
use std::rc::{Rc, Weak};

/// CSS Selectors Level 4 specificity tuple `(id, class_attr_pseudo, type)`.
pub type RuleSpecificity = [u32; 3];

/// One matched rule in cascade order.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CascadeMatch {
    /// Index of the selector in the original `SelectorSet` input slice.
    pub index: usize,
    /// Specificity of the highest-specificity matching branch for this rule.
    pub specificity: RuleSpecificity,
}

/// Flat CSR output of a single-pass [`SelectorSet::match_all_flat`] traversal,
/// eliminating per-rule `Vec<Handle>` heap allocations.
#[derive(Clone, Debug, Default)]
pub struct SelectorSetFlatResult {
    /// Prefix-sum CSR offsets of length `rule_count + 1` into `handles`.
    pub offsets: Vec<u32>,
    /// Contiguous matched element handles grouped by rule index in document order.
    pub handles: Vec<Handle>,
    /// Number of distinct rules that matched at least one element.
    pub matched_rule_count: usize,
    /// Total element nodes visited during the single pass.
    pub elements_scanned: usize,
    /// Candidate rule checks pruned in O(1) by the 64-bit ancestor Bloom filter.
    pub bloom_pruned: usize,
}

impl SelectorSetFlatResult {
    /// Slice of matched handles for `rule_index`.
    #[inline]
    #[must_use]
    pub fn matches_for(&self, rule_index: usize) -> &[Handle] {
        let start = self.offsets.get(rule_index).copied().unwrap_or(0) as usize;
        let end = self
            .offsets
            .get(rule_index + 1)
            .copied()
            .unwrap_or(start as u32) as usize;
        &self.handles[start..end]
    }
}

/// Output of a single-pass [`SelectorSet::match_all`] traversal.
#[derive(Clone, Debug)]
pub struct SelectorSetResult {
    /// Matched element handles grouped by rule index in document order.
    pub matches: Vec<Vec<Handle>>,
    /// Number of distinct rules that matched at least one element.
    pub matched_rule_count: usize,
    /// Total element nodes visited during the single pass.
    pub elements_scanned: usize,
    /// Candidate rule checks pruned in O(1) by the 64-bit ancestor Bloom filter.
    pub bloom_pruned: usize,
}

/// Per-rule match delta returned by [`SelectorSet::recalc_diff`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuleMatchDiff {
    /// Index of the rule in the [`SelectorSet`].
    pub rule_index: usize,
    /// Newly matched handles in document order.
    pub added: Vec<Handle>,
    /// Previously matched handles that no longer match.
    pub removed: Vec<Handle>,
}

/// Result of an incremental [`SelectorSet::recalc_diff`] recalculation.
#[derive(Clone, Debug)]
pub struct SelectorSetRecalcResult {
    /// Updated full match sets for every rule in the [`SelectorSet`].
    pub result: SelectorSetResult,
    /// Sorted rule indices that were re-evaluated.
    pub dirty_rules: Vec<usize>,
    /// Rules whose matched handle set actually changed.
    pub changed_rules: Vec<RuleMatchDiff>,
    /// `true` when the batch forced full re-evaluation of all rules.
    pub fell_back_to_full: bool,
}

#[derive(Default)]
struct RuleInvalidationIndex {
    by_class: FxHashMap<String, Vec<usize>>,
    by_id: FxHashMap<String, Vec<usize>>,
    by_tag: FxHashMap<String, Vec<usize>>,
    by_attr: FxHashMap<String, Vec<usize>>,
    form_rules: Vec<usize>,
    structural_rules: Vec<usize>,
    universal_child_rules: Vec<usize>,
    wildcard_rules: Vec<usize>,
}

impl RuleInvalidationIndex {
    #[inline]
    fn push_unique(list: &mut Vec<usize>, rule_idx: usize) {
        if list.last() != Some(&rule_idx) {
            list.push(rule_idx);
        }
    }

    fn index_selector(&mut self, rule_idx: usize, compiled: &CompiledSelector) {
        for cx in compiled.0.selectors.iter() {
            self.index_complex(rule_idx, cx, false);
        }
    }

    fn index_complex(&mut self, rule_idx: usize, cx: &Complex, in_negation: bool) {
        self.index_compound(rule_idx, &cx.first, in_negation);
        for (comb, comp) in &cx.rest {
            if matches!(comb, Combinator::Adjacent | Combinator::GeneralSibling) {
                Self::push_unique(&mut self.structural_rules, rule_idx);
            }
            self.index_compound(rule_idx, comp, in_negation);
        }
    }

    fn index_compound(&mut self, rule_idx: usize, comp: &Compound, in_negation: bool) {
        if let Some(ref tag) = comp.tag {
            let entry = self.by_tag.entry(tag.to_ascii_lowercase()).or_default();
            Self::push_unique(entry, rule_idx);
        } else if comp.id.is_none() && comp.classes.is_empty() && comp.attrs.is_empty() {
            Self::push_unique(&mut self.universal_child_rules, rule_idx);
        }
        if in_negation {
            Self::push_unique(&mut self.universal_child_rules, rule_idx);
        }
        if let Some(ref id) = comp.id {
            let entry = self.by_id.entry(id.clone()).or_default();
            Self::push_unique(entry, rule_idx);
        }
        for cls in &comp.classes {
            let entry = self.by_class.entry(cls.clone()).or_default();
            Self::push_unique(entry, rule_idx);
        }
        for a in &comp.attrs {
            let lower = a
                .html_name
                .as_deref()
                .unwrap_or(&a.name)
                .to_ascii_lowercase();
            let entry = self.by_attr.entry(lower).or_default();
            Self::push_unique(entry, rule_idx);
        }
        for pseudo in &comp.pseudos {
            match pseudo {
                Pseudo::FirstChild
                | Pseudo::LastChild
                | Pseudo::OnlyChild
                | Pseudo::FirstOfType
                | Pseudo::LastOfType
                | Pseudo::OnlyOfType
                | Pseudo::NthChild(..)
                | Pseudo::NthLastChild(..)
                | Pseudo::NthOfType(..)
                | Pseudo::NthLastOfType(..)
                | Pseudo::Empty
                | Pseudo::Root
                | Pseudo::Scope => {
                    Self::push_unique(&mut self.structural_rules, rule_idx);
                }
                Pseudo::NthChildOf(_, _, list) | Pseudo::NthLastChildOf(_, _, list) => {
                    Self::push_unique(&mut self.structural_rules, rule_idx);
                    for inner in list {
                        self.index_complex(rule_idx, inner, in_negation);
                    }
                }
                Pseudo::Is(list)
                | Pseudo::Matches(list)
                | Pseudo::Where(list)
                | Pseudo::WebkitAny(list) => {
                    for inner in list {
                        self.index_complex(rule_idx, inner, in_negation);
                    }
                }
                Pseudo::Not(list) => {
                    Self::push_unique(&mut self.universal_child_rules, rule_idx);
                    for inner in list {
                        self.index_complex(rule_idx, inner, true);
                    }
                }
                Pseudo::Has(rels) => {
                    Self::push_unique(&mut self.structural_rules, rule_idx);
                    for rel in rels {
                        self.index_complex(rule_idx, &rel.complex, in_negation);
                    }
                }
                Pseudo::Checked
                | Pseudo::Disabled
                | Pseudo::Enabled
                | Pseudo::Required
                | Pseudo::Optional
                | Pseudo::ReadOnly
                | Pseudo::ReadWrite
                | Pseudo::Selected
                | Pseudo::Open(_) => {
                    Self::push_unique(&mut self.form_rules, rule_idx);
                }
                Pseudo::Link => {
                    let entry = self.by_attr.entry("href".to_owned()).or_default();
                    Self::push_unique(entry, rule_idx);
                }
                Pseudo::Lang(_) => {
                    let entry = self.by_attr.entry("lang".to_owned()).or_default();
                    Self::push_unique(entry, rule_idx);
                }
                Pseudo::Dir(_) => {
                    let entry = self.by_attr.entry("dir".to_owned()).or_default();
                    Self::push_unique(entry, rule_idx);
                }
                Pseudo::Heading(levels) => {
                    for digit in 0..6u8 {
                        if (levels & (1 << digit)) != 0 {
                            let tag = match digit {
                                0 => "h1",
                                1 => "h2",
                                2 => "h3",
                                3 => "h4",
                                4 => "h5",
                                _ => "h6",
                            };
                            let entry = self.by_tag.entry(tag.to_owned()).or_default();
                            Self::push_unique(entry, rule_idx);
                        }
                    }
                }
                _ => {
                    Self::push_unique(&mut self.wildcard_rules, rule_idx);
                }
            }
        }
    }
}

#[derive(Clone)]
struct RuleArm {
    index: usize,
    compiled: CompiledSelector,
    specificity: RuleSpecificity,
    ancestor_bloom: u64,
    bucket_only: bool,
    needs_scope: bool,
}

/// Rightmost-key indexed multi-selector matcher for single-pass DOM queries and
/// CSS cascade resolution.
pub struct SelectorSet {
    rule_count: usize,
    rules: Vec<CompiledSelector>,
    invalidation: RuleInvalidationIndex,
    uses_ancestor_bloom: bool,
    by_id: FxHashMap<String, Vec<RuleArm>>,
    by_class: FxHashMap<String, Vec<RuleArm>>,
    by_tag: FxHashMap<String, Vec<RuleArm>>,
    universal: Vec<RuleArm>,
    soa_plan: RefCell<Option<CachedSoaPlan>>,
}

#[inline]
fn element_self_bloom_parts(tag: Option<&str>, id: Option<&str>, class_attr: Option<&str>) -> u64 {
    let mut mask = tag.map_or(0u64, |t| bloom_hash_token(b't', t));
    if let Some(id) = id {
        if !id.is_empty() {
            mask |= bloom_hash_token(b'i', id);
        }
    }
    if let Some(class_attr) = class_attr {
        for tok in class_attr.split_ascii_whitespace() {
            mask |= bloom_hash_token(b'c', tok);
        }
    }
    mask
}

#[inline]
fn element_self_bloom(tree: &Tree, h: Handle) -> u64 {
    element_self_bloom_parts(
        tree.local_name(h),
        tree.get_attribute_local(h, "id"),
        tree.get_attribute_local(h, "class"),
    )
}

fn split_top_level_commas(selector: &str) -> Vec<&str> {
    let bytes = selector.as_bytes();
    let mut parts = Vec::new();
    let mut depth_paren = 0u32;
    let mut depth_bracket = 0u32;
    let mut quote = 0u8;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => quote = b,
            b'(' => depth_paren += 1,
            b')' => depth_paren = depth_paren.saturating_sub(1),
            b'[' => depth_bracket += 1,
            b']' => depth_bracket = depth_bracket.saturating_sub(1),
            b',' if depth_paren == 0 && depth_bracket == 0 => {
                let seg = super::trim_css(&selector[start..i]);
                if !seg.is_empty() {
                    parts.push(seg);
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let tail = super::trim_css(&selector[start..]);
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn skip_balanced(bytes: &[u8], open_idx: usize, open: u8, close: u8) -> usize {
    let mut depth = 0u32;
    let mut quote = 0u8;
    let mut i = open_idx;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == open {
            depth += 1;
        } else if b == close {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return i;
            }
        }
        i += 1;
    }
    bytes.len().saturating_sub(1)
}

fn read_ident_end(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b >= 128 {
            i += 1;
        } else {
            break;
        }
    }
    i
}

fn single_specificity(sel: &str) -> RuleSpecificity {
    let bytes = sel.as_bytes();
    let (mut a, mut b, mut c) = (0u32, 0u32, 0u32);
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'+' | b'~' | b'*' => i += 1,
            b'#' => {
                a += 1;
                i = read_ident_end(bytes, i + 1);
            }
            b'.' => {
                b += 1;
                i = read_ident_end(bytes, i + 1);
            }
            b'[' => {
                b += 1;
                i = skip_balanced(bytes, i, b'[', b']') + 1;
            }
            b':' => {
                let pseudo_el = i + 1 < bytes.len() && bytes[i + 1] == b':';
                let name_start = if pseudo_el { i + 2 } else { i + 1 };
                let name_end = read_ident_end(bytes, name_start);
                let name = sel[name_start..name_end].to_ascii_lowercase();
                let mut next = name_end;
                let mut arg: Option<&str> = None;
                if next < bytes.len() && bytes[next] == b'(' {
                    let close = skip_balanced(bytes, next, b'(', b')');
                    arg = Some(&sel[next + 1..close]);
                    next = close + 1;
                }
                if pseudo_el {
                    c += 1;
                } else if name == "where" {
                    // :where() contributes zero specificity.
                } else if matches!(name.as_str(), "is" | "not" | "has" | "matches") {
                    if let Some(inner) = arg {
                        let [ia, ib, ic] = max_list_specificity(inner);
                        a += ia;
                        b += ib;
                        c += ic;
                    }
                } else if matches!(name.as_str(), "nth-child" | "nth-last-child") {
                    b += 1;
                    if let Some(inner) = arg {
                        let lower = inner.to_ascii_lowercase();
                        if let Some(pos) = lower.find(" of ") {
                            let [ia, ib, ic] = max_list_specificity(&inner[pos + 4..]);
                            a += ia;
                            b += ib;
                            c += ic;
                        }
                    }
                } else {
                    b += 1;
                }
                i = next;
            }
            _ => {
                let end = read_ident_end(bytes, i);
                if end > i {
                    c += 1;
                    i = end;
                } else {
                    i += 1;
                }
            }
        }
    }
    [a, b, c]
}

fn max_list_specificity(list: &str) -> RuleSpecificity {
    let mut best = [0u32; 3];
    for branch in split_top_level_commas(list) {
        let s = single_specificity(branch);
        if s > best {
            best = s;
        }
    }
    best
}

fn split_complex(branch: &str) -> (Vec<&str>, Vec<u8>) {
    let trimmed = super::trim_css(branch);
    let bytes = trimmed.as_bytes();
    let mut compounds = Vec::new();
    let mut combinators = Vec::new();
    let mut depth_paren = 0u32;
    let mut depth_bracket = 0u32;
    let mut quote = 0u8;
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => {
                quote = b;
                i += 1;
            }
            b'(' => {
                depth_paren += 1;
                i += 1;
            }
            b')' => {
                depth_paren = depth_paren.saturating_sub(1);
                i += 1;
            }
            b'[' => {
                depth_bracket += 1;
                i += 1;
            }
            b']' => {
                depth_bracket = depth_bracket.saturating_sub(1);
                i += 1;
            }
            b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'+' | b'~'
                if depth_paren == 0 && depth_bracket == 0 =>
            {
                let seg = super::trim_css(&trimmed[start..i]);
                if !seg.is_empty() {
                    compounds.push(seg);
                }
                let mut comb = b' ';
                let mut j = i;
                while j < bytes.len() {
                    match bytes[j] {
                        b'>' | b'+' | b'~' => {
                            comb = bytes[j];
                            j += 1;
                        }
                        b' ' | b'\t' | b'\n' | b'\r' => j += 1,
                        _ => break,
                    }
                }
                if !compounds.is_empty() && j < bytes.len() {
                    combinators.push(comb);
                }
                start = j;
                i = j;
            }
            _ => i += 1,
        }
    }
    let tail = super::trim_css(&trimmed[start..]);
    if !tail.is_empty() {
        compounds.push(tail);
    }
    (compounds, combinators)
}

fn extract_compound_tokens(compound: &str) -> (Option<String>, Vec<String>, Vec<String>) {
    let bytes = compound.as_bytes();
    let mut tag = None;
    let mut ids = Vec::new();
    let mut classes = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        match bytes[i] {
            b'[' => i = skip_balanced(bytes, i, b'[', b']') + 1,
            b':' => {
                let mut next = read_ident_end(
                    bytes,
                    i + 1 + usize::from(i + 1 < bytes.len() && bytes[i + 1] == b':'),
                );
                if next < bytes.len() && bytes[next] == b'(' {
                    next = skip_balanced(bytes, next, b'(', b')') + 1;
                }
                i = next;
            }
            b'#' | b'.' => {
                let is_id = bytes[i] == b'#';
                let end = read_ident_end(bytes, i + 1);
                if end > i + 1 && !compound[i + 1..end].contains('\\') {
                    let tok = compound[i + 1..end].to_owned();
                    if is_id {
                        ids.push(tok);
                    } else {
                        classes.push(tok);
                    }
                }
                i = end;
            }
            b'*' => i += 1,
            _ if i == 0 => {
                let end = read_ident_end(bytes, 0);
                if end > 0 && !compound[..end].contains('\\') {
                    tag = Some(compound[..end].to_ascii_lowercase());
                    i = end;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    (tag, ids, classes)
}

enum BucketKey {
    Id(String),
    Class(String),
    Tag(String),
    Universal,
}

fn is_simple_bucket_only(rightmost: &str, key: &BucketKey) -> bool {
    if rightmost.contains(['[', ':', '\\', '*', '|', ' ', '\t', '\n', '\r']) {
        return false;
    }
    match key {
        BucketKey::Id(id) => {
            rightmost.len() == id.len() + 1 && rightmost.starts_with('#') && &rightmost[1..] == id
        }
        BucketKey::Class(cls) => {
            rightmost.len() == cls.len() + 1 && rightmost.starts_with('.') && &rightmost[1..] == cls
        }
        BucketKey::Tag(tag) => rightmost == tag,
        BucketKey::Universal => false,
    }
}

fn analyze_branch(branch: &str) -> (BucketKey, u64, bool) {
    let (compounds, combinators) = split_complex(branch);
    let Some(&rightmost) = compounds.last() else {
        return (BucketKey::Universal, 0, false);
    };
    let (tag, ids, classes) = extract_compound_tokens(rightmost);
    let key = if let Some(id) = ids.into_iter().next() {
        BucketKey::Id(id)
    } else if let Some(cls) = classes.into_iter().next() {
        BucketKey::Class(cls)
    } else if let Some(t) = tag {
        BucketKey::Tag(t)
    } else {
        BucketKey::Universal
    };

    let bucket_only =
        combinators.is_empty() && compounds.len() == 1 && is_simple_bucket_only(rightmost, &key);

    let mut bloom = 0u64;
    for idx in (0..combinators.len()).rev() {
        if combinators[idx] != b' ' && combinators[idx] != b'>' {
            continue;
        }
        let (a_tag, a_ids, a_classes) = extract_compound_tokens(compounds[idx]);
        if let Some(t) = a_tag {
            bloom |= bloom_hash_token(b't', &t);
        }
        for id in a_ids {
            bloom |= bloom_hash_token(b'i', &id);
        }
        for cls in a_classes {
            bloom |= bloom_hash_token(b'c', &cls);
        }
    }
    (key, bloom, bucket_only)
}

#[inline]
fn eval_arm(arm: &RuleArm, tree: &Tree, live: LiveNavigator<'_>, node: Handle) -> bool {
    if arm.bucket_only {
        return true;
    }
    if !arm.needs_scope && !arm.compiled.0.has_positions() && arm.compiled.0.selectors.len() == 1 {
        return matches_complex(&live, node, &arm.compiled.0.selectors[0]);
    }
    arm.compiled.matches(tree, node)
}

impl SelectorSet {
    /// Compile a slice of CSS4 selectors into a single rightmost-key indexed
    /// `SelectorSet` for single-pass matching and cascade ordering.
    ///
    /// # Errors
    /// Returns [`SelectorError`] if any selector fails CSS4 syntax validation.
    pub fn compile<S: AsRef<str>>(selectors: &[S]) -> Result<Self, SelectorError> {
        let mut by_id: FxHashMap<String, Vec<RuleArm>> = FxHashMap::default();
        let mut by_class: FxHashMap<String, Vec<RuleArm>> = FxHashMap::default();
        let mut by_tag: FxHashMap<String, Vec<RuleArm>> = FxHashMap::default();
        let mut universal: Vec<RuleArm> = Vec::new();
        let mut rules: Vec<CompiledSelector> = Vec::with_capacity(selectors.len());
        let mut invalidation = RuleInvalidationIndex::default();
        let mut uses_ancestor_bloom = false;

        for (index, raw) in selectors.iter().enumerate() {
            let selector_str = raw.as_ref();
            // Single-parse fast path: parse once and reuse for single-branch rules.
            let full_compiled = CompiledSelector::parse(selector_str)?;
            invalidation.index_selector(index, &full_compiled);
            rules.push(full_compiled.clone());
            let branches = split_top_level_commas(selector_str);
            let single_branch = branches.len() == 1;
            let mut single_compiled = single_branch.then_some(full_compiled);
            for branch in branches {
                let compiled = if let Some(c) = single_compiled.take() {
                    c
                } else {
                    CompiledSelector::parse(branch)?
                };
                let specificity = single_specificity(branch);
                let (key, ancestor_bloom, bucket_only) = analyze_branch(branch);
                if ancestor_bloom != 0 {
                    uses_ancestor_bloom = true;
                }
                let needs_scope = branch
                    .as_bytes()
                    .windows(6)
                    .any(|w| w.eq_ignore_ascii_case(b":scope"));
                let arm = RuleArm {
                    index,
                    compiled,
                    specificity,
                    ancestor_bloom,
                    bucket_only,
                    needs_scope,
                };
                match key {
                    BucketKey::Id(k) => by_id.entry(k).or_default().push(arm),
                    BucketKey::Class(k) => by_class.entry(k).or_default().push(arm),
                    BucketKey::Tag(k) => by_tag.entry(k).or_default().push(arm),
                    BucketKey::Universal => universal.push(arm),
                }
            }
        }

        Ok(Self {
            rule_count: selectors.len(),
            rules,
            invalidation,
            uses_ancestor_bloom,
            by_id,
            by_class,
            by_tag,
            universal,
            soa_plan: RefCell::new(None),
        })
    }

    /// Incrementally recalculate matched rules after a [`DirtyBatch`] of DOM
    /// mutations, re-evaluating ONLY rules whose inverted-index dependencies
    /// intersect the batch and returning exact per-rule `(added, removed)` diffs.
    #[must_use]
    pub fn recalc_diff(
        &self,
        tree: &Tree,
        prev: &SelectorSetResult,
        batch: &DirtyBatch,
        root: Option<Handle>,
    ) -> SelectorSetRecalcResult {
        if self.rule_count == 0 {
            return SelectorSetRecalcResult {
                result: SelectorSetResult {
                    matches: Vec::new(),
                    matched_rule_count: 0,
                    elements_scanned: 0,
                    bloom_pruned: 0,
                },
                dirty_rules: Vec::new(),
                changed_rules: Vec::new(),
                fell_back_to_full: false,
            };
        }
        if batch.is_empty() && prev.matches.len() == self.rule_count {
            return SelectorSetRecalcResult {
                result: prev.clone(),
                dirty_rules: Vec::new(),
                changed_rules: Vec::new(),
                fell_back_to_full: false,
            };
        }
        let mut force_full = batch.full_recalc || prev.matches.len() != self.rule_count;
        let mut dirty_mask = vec![false; self.rule_count];

        let mark_slice = |mask: &mut [bool], ids: &[usize]| {
            for &r in ids {
                mask[r] = true;
            }
        };

        if !force_full {
            let inv = &self.invalidation;
            if batch.class_attr_touched {
                if let Some(ids) = inv.by_attr.get("class") {
                    mark_slice(&mut dirty_mask, ids);
                }
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
            }
            for (_, cls) in &batch.classes {
                if let Some(ids) = inv.by_class.get(cls.as_str()) {
                    mark_slice(&mut dirty_mask, ids);
                }
                if let Some(ids) = inv.by_attr.get("class") {
                    mark_slice(&mut dirty_mask, ids);
                }
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
            }
            if batch.id_attr_touched {
                if let Some(ids) = inv.by_attr.get("id") {
                    mark_slice(&mut dirty_mask, ids);
                }
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
            }
            for (_, id) in &batch.ids {
                if let Some(ids) = inv.by_id.get(id.as_str()) {
                    mark_slice(&mut dirty_mask, ids);
                }
                if let Some(ids) = inv.by_attr.get("id") {
                    mark_slice(&mut dirty_mask, ids);
                }
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
            }
            for (_, attr) in &batch.attrs {
                if let Some(ids) = inv.by_attr.get(attr.as_str()) {
                    mark_slice(&mut dirty_mask, ids);
                }
                if matches!(
                    attr.as_str(),
                    "disabled"
                        | "checked"
                        | "selected"
                        | "readonly"
                        | "required"
                        | "type"
                        | "open"
                        | "form"
                        | "contenteditable"
                ) {
                    mark_slice(&mut dirty_mask, &inv.form_rules);
                }
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
            }
            if !batch.text_targets.is_empty() {
                mark_slice(&mut dirty_mask, &inv.structural_rules);
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
            }
            if !batch.child_list_parents.is_empty() || !batch.mutated_children.is_empty() {
                mark_slice(&mut dirty_mask, &inv.structural_rules);
                mark_slice(&mut dirty_mask, &inv.universal_child_rules);
                mark_slice(&mut dirty_mask, &inv.wildcard_rules);
                // Inspect mutated child subtrees (capped at 64 nodes for O(1) bound).
                let mut stack: SmallVec<[Handle; 32]> = SmallVec::new();
                for &child in &batch.mutated_children {
                    stack.push(child);
                }
                let mut visited = 0usize;
                while let Some(node) = stack.pop() {
                    visited += 1;
                    if visited > 64 {
                        force_full = true;
                        break;
                    }
                    if tree.node_type(node) == NodeType::Element {
                        if let Some(tag) = tree.local_name(node) {
                            let lower = tag.to_ascii_lowercase();
                            if let Some(ids) = inv.by_tag.get(lower.as_str()) {
                                mark_slice(&mut dirty_mask, ids);
                            }
                            if matches!(
                                lower.as_str(),
                                "input"
                                    | "button"
                                    | "select"
                                    | "textarea"
                                    | "option"
                                    | "optgroup"
                                    | "fieldset"
                                    | "legend"
                                    | "form"
                                    | "details"
                                    | "dialog"
                            ) {
                                mark_slice(&mut dirty_mask, &inv.form_rules);
                            }
                        }
                        if let Some(id) = tree.get_attribute_local(node, "id") {
                            if let Some(ids) = inv.by_id.get(id) {
                                mark_slice(&mut dirty_mask, ids);
                            }
                        }
                        if let Some(cls_attr) = tree.get_attribute_local(node, "class") {
                            for tok in cls_attr.split_ascii_whitespace() {
                                if let Some(ids) = inv.by_class.get(tok) {
                                    mark_slice(&mut dirty_mask, ids);
                                }
                            }
                        }
                        for (k, _) in tree.attributes(node) {
                            let lower = k.to_ascii_lowercase();
                            if let Some(ids) = inv.by_attr.get(lower.as_str()) {
                                mark_slice(&mut dirty_mask, ids);
                            }
                        }
                    }
                    for c in tree.children(node) {
                        stack.push(c);
                    }
                }
            }
        }

        let dirty_rules: Vec<usize> = if force_full {
            (0..self.rule_count).collect()
        } else {
            dirty_mask
                .iter()
                .enumerate()
                .filter_map(|(i, &d)| d.then_some(i))
                .collect()
        };

        if dirty_rules.is_empty() {
            return SelectorSetRecalcResult {
                result: prev.clone(),
                dirty_rules,
                changed_rules: Vec::new(),
                fell_back_to_full: false,
            };
        }

        if force_full || dirty_rules.len().saturating_mul(2) >= self.rule_count {
            let next = self.match_all(tree, root);
            let mut changed_rules = Vec::new();
            for (r, new_vec) in next.matches.iter().enumerate().take(self.rule_count) {
                let old = prev.matches.get(r).map_or(&[][..], Vec::as_slice);
                if let Some(diff) = diff_sorted_handles(r, old, new_vec.as_slice()) {
                    changed_rules.push(diff);
                }
            }
            return SelectorSetRecalcResult {
                result: next,
                dirty_rules: (0..self.rule_count).collect(),
                changed_rules,
                fell_back_to_full: true,
            };
        }

        let mut next_matches = prev.matches.clone();
        let mut changed_rules = Vec::new();
        for &r in &dirty_rules {
            let new_hits = self.rules[r].select(tree, root);
            if let Some(diff) = diff_sorted_handles(r, &prev.matches[r], &new_hits) {
                changed_rules.push(diff);
            }
            next_matches[r] = new_hits;
        }
        let matched_rule_count = next_matches.iter().filter(|m| !m.is_empty()).count();
        SelectorSetRecalcResult {
            result: SelectorSetResult {
                matches: next_matches,
                matched_rule_count,
                elements_scanned: prev.elements_scanned,
                bloom_pruned: prev.bloom_pruned,
            },
            dirty_rules,
            changed_rules,
            fell_back_to_full: false,
        }
    }

    /// Number of selectors compiled into this set.
    #[must_use]
    pub const fn len(&self) -> usize {
        self.rule_count
    }

    /// Returns `true` when the set contains zero selectors.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.rule_count == 0
    }

    fn ancestor_bloom_of(tree: &Tree, node: Handle) -> u64 {
        let mut bloom = 0u64;
        let mut cur = tree.parent(node);
        while let Some(p) = cur {
            if tree.node_type(p) == NodeType::Element {
                bloom |= element_self_bloom(tree, p);
            }
            cur = tree.parent(p);
        }
        bloom
    }

    #[inline]
    fn visit_candidate_arms_parts<'a>(
        &'a self,
        tag: Option<&str>,
        id: Option<&str>,
        class_attr: Option<&str>,
        mut f: impl FnMut(&'a RuleArm),
    ) {
        if !self.by_id.is_empty() {
            if let Some(id) = id {
                if let Some(arms) = self.by_id.get(id) {
                    for arm in arms {
                        f(arm);
                    }
                }
            }
        }
        if !self.by_class.is_empty() {
            if let Some(class_attr) = class_attr {
                for tok in class_attr.split_ascii_whitespace() {
                    if let Some(arms) = self.by_class.get(tok) {
                        for arm in arms {
                            f(arm);
                        }
                    }
                }
            }
        }
        if !self.by_tag.is_empty() {
            if let Some(tag) = tag {
                if let Some(arms) = self.by_tag.get(tag) {
                    for arm in arms {
                        f(arm);
                    }
                }
            }
        }
        for arm in &self.universal {
            f(arm);
        }
    }

    /// Return all rule indices that match `node`, sorted in ascending source order.
    #[must_use]
    pub fn match_element(&self, tree: &Tree, node: Handle) -> Vec<usize> {
        if self.rule_count == 0 || tree.node_type(node) != NodeType::Element {
            return Vec::new();
        }
        let _ancestor_memo = AncestorMemoScope::new();
        let live = LiveNavigator(tree);
        let anc_bloom = if self.uses_ancestor_bloom {
            Self::ancestor_bloom_of(tree, node)
        } else {
            0
        };
        let tag = (!self.by_tag.is_empty())
            .then(|| tree.local_name(node))
            .flatten();
        let id = (!self.by_id.is_empty())
            .then(|| tree.get_attribute_local(node, "id"))
            .flatten();
        let class_attr = (!self.by_class.is_empty())
            .then(|| tree.get_attribute_local(node, "class"))
            .flatten();
        let mut seen = vec![false; self.rule_count];
        let mut matched = Vec::new();
        self.visit_candidate_arms_parts(tag, id, class_attr, |arm| {
            if seen[arm.index] {
                return;
            }
            if (anc_bloom & arm.ancestor_bloom) != arm.ancestor_bloom {
                return;
            }
            if eval_arm(arm, tree, live, node) {
                seen[arm.index] = true;
                matched.push(arm.index);
            }
        });
        matched.sort_unstable();
        matched
    }

    /// Return matched rules ordered by CSS Selectors Level 4 specificity then
    /// source order (the CSS cascade winning order).
    #[must_use]
    pub fn cascade(&self, tree: &Tree, node: Handle) -> Vec<CascadeMatch> {
        if self.rule_count == 0 || tree.node_type(node) != NodeType::Element {
            return Vec::new();
        }
        let _ancestor_memo = AncestorMemoScope::new();
        let live = LiveNavigator(tree);
        let anc_bloom = if self.uses_ancestor_bloom {
            if let Some(snap) = tree.soa_snapshot_if_hot() {
                if let Some(dense) = snap.dense_index(node) {
                    u64::from(snap.ancestor_bloom_lo()[dense])
                        | (u64::from(snap.ancestor_bloom_hi()[dense]) << 32)
                } else {
                    Self::ancestor_bloom_of(tree, node)
                }
            } else {
                Self::ancestor_bloom_of(tree, node)
            }
        } else {
            0
        };
        let tag = (!self.by_tag.is_empty())
            .then(|| tree.local_name(node))
            .flatten();
        let id = (!self.by_id.is_empty())
            .then(|| tree.get_attribute_local(node, "id"))
            .flatten();
        let class_attr = (!self.by_class.is_empty())
            .then(|| tree.get_attribute_local(node, "class"))
            .flatten();
        let mut best: Vec<(usize, RuleSpecificity)> = Vec::new();
        self.visit_candidate_arms_parts(tag, id, class_attr, |arm| {
            if (anc_bloom & arm.ancestor_bloom) != arm.ancestor_bloom {
                return;
            }
            if eval_arm(arm, tree, live, node) {
                if let Some(slot) = best.iter_mut().find(|(idx, _)| *idx == arm.index) {
                    if arm.specificity > slot.1 {
                        slot.1 = arm.specificity;
                    }
                } else {
                    best.push((arm.index, arm.specificity));
                }
            }
        });
        let mut out: Vec<CascadeMatch> = best
            .into_iter()
            .map(|(index, specificity)| CascadeMatch { index, specificity })
            .collect();
        out.sort_unstable_by(|a, b| {
            a.specificity
                .cmp(&b.specificity)
                .then(a.index.cmp(&b.index))
        });
        out
    }

    /// Evaluate all compiled selectors across `tree` into a flat CSR
    /// [`SelectorSetFlatResult`] with zero per-rule `Vec` heap allocations.
    #[must_use]
    pub fn match_all_flat(&self, tree: &Tree, root: Option<Handle>) -> SelectorSetFlatResult {
        let mut out = SelectorSetFlatResult::default();
        self.match_all_flat_into(tree, root, &mut out);
        out
    }

    /// Evaluate all compiled selectors into a caller-supplied flat CSR
    /// [`SelectorSetFlatResult`], reusing existing backing buffers with zero
    /// per-rule `Vec<Handle>` allocations on the `SoA` fast path.
    pub fn match_all_flat_into(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        out: &mut SelectorSetFlatResult,
    ) {
        if self.rule_count == 0 {
            out.offsets.clear();
            out.offsets.push(0);
            out.handles.clear();
            out.matched_rule_count = 0;
            out.elements_scanned = 0;
            out.bloom_pruned = 0;
            return;
        }
        if tree.compat_mode() != "BackCompat"
            && tree.host_document != Some(HostDocumentKind::Xml)
            && self.match_all_soa_flat_into(tree, root, out)
        {
            return;
        }
        let mut grouped = SelectorSetResult {
            matches: Vec::new(),
            matched_rule_count: 0,
            elements_scanned: 0,
            bloom_pruned: 0,
        };
        self.match_all_into(tree, root, &mut grouped);
        let total: usize = grouped.matches.iter().map(Vec::len).sum();
        out.offsets.clear();
        out.offsets.reserve(self.rule_count + 1);
        out.handles.clear();
        out.handles.reserve(total);
        out.offsets.push(0);
        for rule_hits in &grouped.matches {
            out.handles.extend_from_slice(rule_hits);
            out.offsets.push(out.handles.len() as u32);
        }
        out.matched_rule_count = grouped.matched_rule_count;
        out.elements_scanned = grouped.elements_scanned;
        out.bloom_pruned = grouped.bloom_pruned;
    }

    /// Evaluate all compiled selectors across `tree` (or the subtree under `root`)
    /// in **one single document-order traversal**, maintaining a live 64-bit
    /// ancestor Bloom stack for O(1) descendant pruning.
    #[must_use]
    pub fn match_all(&self, tree: &Tree, root: Option<Handle>) -> SelectorSetResult {
        let mut out = SelectorSetResult {
            matches: Vec::new(),
            matched_rule_count: 0,
            elements_scanned: 0,
            bloom_pruned: 0,
        };
        self.match_all_into(tree, root, &mut out);
        out
    }

    /// Evaluate all compiled selectors into a caller-supplied [`SelectorSetResult`],
    /// reusing existing per-rule `Vec<Handle>` capacities for zero-allocation
    /// steady-state evaluation.
    pub fn match_all_into(&self, tree: &Tree, root: Option<Handle>, out: &mut SelectorSetResult) {
        if self.rule_count == 0 {
            out.matches.clear();
            out.matched_rule_count = 0;
            out.elements_scanned = 0;
            out.bloom_pruned = 0;
            return;
        }

        if tree.compat_mode() != "BackCompat"
            && tree.host_document != Some(HostDocumentKind::Xml)
            && self.match_all_soa_into(tree, root, out)
        {
            return;
        }

        if out.matches.len() != self.rule_count {
            out.matches.resize_with(self.rule_count, Vec::new);
        }
        for bucket in &mut out.matches {
            bucket.clear();
        }
        let matches = &mut out.matches;
        let _ancestor_memo = AncestorMemoScope::new();
        let live = LiveNavigator(tree);
        let start_root = root.unwrap_or_else(|| tree.root());
        let initial_bloom =
            if self.uses_ancestor_bloom && tree.node_type(start_root) == NodeType::Element {
                Self::ancestor_bloom_of(tree, start_root) | element_self_bloom(tree, start_root)
            } else {
                0u64
            };

        let mut seen_stamp = vec![0u32; self.rule_count];
        let mut stamp = 0u32;
        let mut elements_scanned = 0usize;
        let mut bloom_pruned = 0usize;

        let read_tag = !self.by_tag.is_empty() || self.uses_ancestor_bloom;
        let read_id = !self.by_id.is_empty() || self.uses_ancestor_bloom;
        let read_class = !self.by_class.is_empty() || self.uses_ancestor_bloom;

        // Zero-alloc iterative preorder DFS carrying `(handle, strict_ancestor_bloom)`.
        let mut stack: Vec<(Handle, u64)> = Vec::with_capacity(64);
        tree.for_each_child(start_root, |c| {
            if tree.node_type(c) == NodeType::Element {
                stack.push((c, initial_bloom));
            }
        });
        stack.reverse();

        while let Some((node, anc_bloom)) = stack.pop() {
            elements_scanned += 1;
            stamp = stamp.wrapping_add(1);
            if stamp == 0 {
                seen_stamp.fill(0);
                stamp = 1;
            }

            let tag = read_tag.then(|| tree.local_name(node)).flatten();
            let id = read_id
                .then(|| tree.get_attribute_local(node, "id"))
                .flatten();
            let class_attr = read_class
                .then(|| tree.get_attribute_local(node, "class"))
                .flatten();

            self.visit_candidate_arms_parts(tag, id, class_attr, |arm| {
                if seen_stamp[arm.index] == stamp {
                    return;
                }
                if (anc_bloom & arm.ancestor_bloom) != arm.ancestor_bloom {
                    bloom_pruned += 1;
                    return;
                }
                if eval_arm(arm, tree, live, node) {
                    seen_stamp[arm.index] = stamp;
                    matches[arm.index].push(node);
                }
            });

            let base = stack.len();
            tree.for_each_child(node, |ch| {
                if tree.node_type(ch) == NodeType::Element {
                    stack.push((ch, 0));
                }
            });
            if stack.len() > base {
                let child_bloom = if self.uses_ancestor_bloom {
                    anc_bloom | element_self_bloom_parts(tag, id, class_attr)
                } else {
                    0
                };
                for slot in &mut stack[base..] {
                    slot.1 = child_bloom;
                }
                stack[base..].reverse();
            }
        }

        out.matched_rule_count = out.matches.iter().filter(|m| !m.is_empty()).count();
        out.elements_scanned = elements_scanned;
        out.bloom_pruned = bloom_pruned;
    }

    fn build_soa_plan(
        &self,
        tree_version: u64,
        snap: &Rc<super::super::tree::SoaSnapshot>,
    ) -> CachedSoaPlan {
        let total_elems = snap.len();
        let mut resolved: Vec<SoaResolvedArm> = Vec::new();
        let mut arm_indices: Vec<u32> = Vec::new();
        let mut has_fallback = false;
        let mut arm_counts_per_rule = vec![0u32; self.rule_count];

        let mut id_buckets: Vec<(u32, u32, u32)> = Vec::new();
        if !self.by_id.is_empty() {
            for (k, arms) in &self.by_id {
                if let Some(id_num) = snap.ids.get(k) {
                    let range_start = arm_indices.len() as u32;
                    for arm in arms {
                        if let Some(ra) =
                            SoaResolvedArm::resolve(arm, snap, BucketConstraint::Id(id_num))
                        {
                            has_fallback |= matches!(ra.eval, SoaArmEval::PrefilterFallback(_, _));
                            arm_counts_per_rule[ra.index] += 1;
                            let idx = resolved.len() as u32;
                            resolved.push(ra);
                            arm_indices.push(idx);
                        }
                    }
                    let range_end = arm_indices.len() as u32;
                    if range_end > range_start {
                        id_buckets.push((id_num, range_start, range_end));
                    }
                }
            }
        }

        // Collect tag arms (including promoted `tag.class` arms from `by_class`
        // whose tag posting list is smaller than `total_elems / 4`, e.g. `div.example`!).
        let mut tag_arm_map: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
        if !self.by_tag.is_empty() {
            for (k, arms) in &self.by_tag {
                if let Some(tid) = snap.tags.get(k) {
                    let entry = tag_arm_map.entry(tid).or_default();
                    for arm in arms {
                        if let Some(ra) =
                            SoaResolvedArm::resolve(arm, snap, BucketConstraint::Tag(tid))
                        {
                            has_fallback |= matches!(ra.eval, SoaArmEval::PrefilterFallback(_, _));
                            arm_counts_per_rule[ra.index] += 1;
                            let idx = resolved.len() as u32;
                            resolved.push(ra);
                            entry.push(idx);
                        }
                    }
                }
            }
        }

        let mut class_watch_lo = 0u64;
        let mut class_watch_hi = 0u64;
        let mut class_ranges = [(0u32, 0u32); 128];
        if !self.by_class.is_empty() {
            for (k, arms) in &self.by_class {
                if let Some((lo, hi)) = snap.classes.get_bit_128(k) {
                    let bit_idx = if lo != 0 {
                        lo.trailing_zeros() as usize
                    } else {
                        64 + hi.trailing_zeros() as usize
                    };
                    let mut remaining_arms: SmallVec<[u32; 4]> = SmallVec::new();
                    for arm in arms {
                        // Check if this class-bucketed arm has a selective concrete subject tag
                        // (e.g., `div.example`): dispatching via CSR `tag_postings` touches 94
                        // elements instead of scanning 6,352 `class_bits`!
                        let promoted_tid = if !arm.needs_scope
                            && !arm.compiled.0.has_positions()
                            && arm.compiled.0.selectors.len() == 1
                        {
                            let sel = &arm.compiled.0.selectors[0];
                            let subj = compound_at(sel, sel.rest.len());
                            if subj.namespace == TypeNamespace::Default {
                                subj.tag.as_deref().filter(|&t| t != "*").and_then(|tag| {
                                    let tid = if tag.bytes().any(|b| b.is_ascii_uppercase()) {
                                        snap.tags.get(&tag.to_ascii_lowercase())
                                    } else {
                                        snap.tags.get(tag)
                                    }?;
                                    (snap.tag_posting(tid).len() * 4 <= total_elems).then_some(tid)
                                })
                            } else {
                                None
                            }
                        } else {
                            None
                        };

                        if let Some(tid) = promoted_tid {
                            if let Some(ra) =
                                SoaResolvedArm::resolve(arm, snap, BucketConstraint::Tag(tid))
                            {
                                has_fallback |=
                                    matches!(ra.eval, SoaArmEval::PrefilterFallback(_, _));
                                arm_counts_per_rule[ra.index] += 1;
                                let idx = resolved.len() as u32;
                                resolved.push(ra);
                                tag_arm_map.entry(tid).or_default().push(idx);
                            }
                        } else if let Some(ra) =
                            SoaResolvedArm::resolve(arm, snap, BucketConstraint::Class(lo, hi))
                        {
                            has_fallback |= matches!(ra.eval, SoaArmEval::PrefilterFallback(_, _));
                            arm_counts_per_rule[ra.index] += 1;
                            let idx = resolved.len() as u32;
                            resolved.push(ra);
                            remaining_arms.push(idx);
                        }
                    }
                    if !remaining_arms.is_empty() {
                        if lo != 0 {
                            class_watch_lo |= lo;
                        } else {
                            class_watch_hi |= hi;
                        }
                        let range_start = arm_indices.len() as u32;
                        arm_indices.extend_from_slice(&remaining_arms);
                        class_ranges[bit_idx] = (range_start, arm_indices.len() as u32);
                    }
                }
            }
        }

        let mut tag_buckets: Vec<(u32, u32, u32)> = Vec::with_capacity(tag_arm_map.len());
        for (tid, indices) in tag_arm_map {
            if !indices.is_empty() {
                let s = arm_indices.len() as u32;
                arm_indices.extend_from_slice(&indices);
                tag_buckets.push((tid, s, arm_indices.len() as u32));
            }
        }

        let univ_start = arm_indices.len() as u32;
        for arm in &self.universal {
            if let Some(ra) = SoaResolvedArm::resolve(arm, snap, BucketConstraint::None) {
                has_fallback |= matches!(ra.eval, SoaArmEval::PrefilterFallback(_, _));
                arm_counts_per_rule[ra.index] += 1;
                let idx = resolved.len() as u32;
                resolved.push(ra);
                arm_indices.push(idx);
            }
        }
        let universal_range = (univ_start, arm_indices.len() as u32);

        let multi_arm_rules: Vec<bool> = arm_counts_per_rule.iter().map(|&c| c > 1).collect();
        let any_multi_arm = multi_arm_rules.iter().any(|&b| b);

        // Seed initial per-rule output capacities from lazy per-kind CSR postings so cold
        // `SelectorSet::match_all` avoids dozens of `Vec` growths.
        let mut last_counts = vec![0usize; self.rule_count];
        for &(iid, s, e) in &id_buckets {
            let cap = snap.id_posting(iid).len();
            for &arm_idx in &arm_indices[s as usize..e as usize] {
                let r = resolved[arm_idx as usize].index;
                last_counts[r] = last_counts[r].saturating_add(cap);
            }
        }
        for &(tid, s, e) in &tag_buckets {
            let cap = snap.tag_posting(tid).len();
            for &arm_idx in &arm_indices[s as usize..e as usize] {
                let ra = &resolved[arm_idx as usize];
                let est = if matches!(ra.eval, SoaArmEval::AlwaysTrue) {
                    cap
                } else {
                    cap.min(2048)
                };
                last_counts[ra.index] = last_counts[ra.index].saturating_add(est);
            }
        }
        let mut cw_lo = class_watch_lo;
        while cw_lo != 0 {
            let bit = cw_lo.trailing_zeros() as usize;
            cw_lo &= cw_lo - 1;
            let cap = snap.class_posting(bit).len();
            let (s, e) = class_ranges[bit];
            for &arm_idx in &arm_indices[s as usize..e as usize] {
                let r = resolved[arm_idx as usize].index;
                last_counts[r] = last_counts[r].saturating_add(cap);
            }
        }
        let mut cw_hi = class_watch_hi;
        while cw_hi != 0 {
            let bit = 64 + cw_hi.trailing_zeros() as usize;
            cw_hi &= cw_hi - 1;
            let cap = snap.class_posting(bit).len();
            let (s, e) = class_ranges[bit];
            for &arm_idx in &arm_indices[s as usize..e as usize] {
                let r = resolved[arm_idx as usize].index;
                last_counts[r] = last_counts[r].saturating_add(cap);
            }
        }

        CachedSoaPlan {
            tree_version,
            snap_weak: Rc::downgrade(snap),
            resolved,
            arm_indices,
            id_buckets,
            tag_buckets,
            class_watch_lo,
            class_watch_hi,
            class_ranges,
            universal_range,
            has_fallback,
            any_multi_arm,
            multi_arm_rules,
            last_counts,
            flat_rule_csr: None,
        }
    }

    fn match_all_soa_flat_into(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        out: &mut SelectorSetFlatResult,
    ) -> bool {
        #[inline]
        fn clip_posting(slice: &[u32], is_scoped: bool, start: usize, end: usize) -> &[u32] {
            if !is_scoped || slice.is_empty() {
                return slice;
            }
            let s_u32 = start as u32;
            let e_u32 = end as u32;
            let lo = slice.partition_point(|&d| d < s_u32);
            let hi = slice[lo..].partition_point(|&d| d < e_u32) + lo;
            &slice[lo..hi]
        }

        let snap = tree.soa_snapshot();
        if !snap.tags.is_exact()
            || snap.has_non_html_elements
            || !snap.ids.is_exact()
            || !snap.classes.is_exact_128()
        {
            return false;
        }
        let Some((start, end)) = (match root {
            Some(r) if tree.node_type(r) != NodeType::Document => snap.subtree_range(r),
            _ => Some((0, snap.len())),
        }) else {
            return false;
        };
        let is_scoped = root.is_some_and(|r| tree.node_type(r) != NodeType::Document);

        let mut plan_cell = self.soa_plan.borrow_mut();
        let reuse = plan_cell.as_ref().is_some_and(|p| {
            p.tree_version == tree.version
                && p.snap_weak.strong_count() > 0
                && std::ptr::eq(p.snap_weak.as_ptr(), Rc::as_ptr(&snap))
        });
        if !reuse {
            *plan_cell = Some(self.build_soa_plan(tree.version, &snap));
        }
        let plan = plan_cell.as_mut().expect("plan populated");
        plan.ensure_flat_rule_csr(self.rule_count);

        out.offsets.clear();
        out.offsets.reserve(self.rule_count + 1);
        out.handles.clear();
        let est_total: usize = plan.last_counts.iter().sum();
        if out.handles.capacity() < est_total {
            out.handles.reserve(est_total);
        }

        let _ancestor_memo = plan.has_fallback.then(AncestorMemoScope::new);
        let live = LiveNavigator(tree);
        let resolved = plan.resolved.as_slice();
        let handles = snap.handles();
        let anc_lo = snap.ancestor_bloom_lo();
        let anc_hi = snap.ancestor_bloom_hi();
        let (rule_offsets, rule_arms) = plan.flat_rule_csr.as_ref().expect("csr initialized");
        let mut multi_dense: Vec<u32> = Vec::new();
        let mut bloom_pruned = 0usize;
        let mut matched_rule_count = 0usize;

        out.offsets.push(0);
        for rule_idx in 0..self.rule_count {
            let before = out.handles.len();
            let rs = rule_offsets[rule_idx] as usize;
            let re = rule_offsets[rule_idx + 1] as usize;
            let arm_count = re - rs;
            if arm_count == 1 {
                let (arm_idx, src) = rule_arms[rs];
                let ra = &resolved[arm_idx as usize];
                match src {
                    FlatArmSource::Id(id_num) => {
                        let slice = clip_posting(snap.id_posting(id_num), is_scoped, start, end);
                        if !slice.is_empty() {
                            eval_arm_over_slice_handles(
                                ra,
                                &snap,
                                slice,
                                tree,
                                live,
                                &mut out.handles,
                                &mut bloom_pruned,
                            );
                        }
                    }
                    FlatArmSource::Tag(tid) => {
                        let slice = clip_posting(snap.tag_posting(tid), is_scoped, start, end);
                        if !slice.is_empty() {
                            eval_arm_over_slice_handles(
                                ra,
                                &snap,
                                slice,
                                tree,
                                live,
                                &mut out.handles,
                                &mut bloom_pruned,
                            );
                        }
                    }
                    FlatArmSource::Class(bit) => {
                        let slice = clip_posting(
                            snap.class_posting(usize::from(bit)),
                            is_scoped,
                            start,
                            end,
                        );
                        if !slice.is_empty() {
                            eval_arm_over_slice_handles(
                                ra,
                                &snap,
                                slice,
                                tree,
                                live,
                                &mut out.handles,
                                &mut bloom_pruned,
                            );
                        }
                    }
                    FlatArmSource::Universal => {
                        for d in start..end {
                            if ra.ancestor_bloom != 0 {
                                let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                                if (ab & ra.ancestor_bloom) != ra.ancestor_bloom {
                                    bloom_pruned += 1;
                                    continue;
                                }
                            }
                            if ra.matches(&snap, d, tree, live) {
                                out.handles.push(Handle::from_raw(handles[d]));
                            }
                        }
                    }
                }
            } else if arm_count > 1 {
                multi_dense.clear();
                for &(arm_idx, src) in &rule_arms[rs..re] {
                    let ra = &resolved[arm_idx as usize];
                    match src {
                        FlatArmSource::Id(id_num) => {
                            let slice =
                                clip_posting(snap.id_posting(id_num), is_scoped, start, end);
                            if !slice.is_empty() {
                                eval_arm_over_slice_dense(
                                    ra,
                                    &snap,
                                    slice,
                                    tree,
                                    live,
                                    &mut multi_dense,
                                    &mut bloom_pruned,
                                );
                            }
                        }
                        FlatArmSource::Tag(tid) => {
                            let slice = clip_posting(snap.tag_posting(tid), is_scoped, start, end);
                            if !slice.is_empty() {
                                eval_arm_over_slice_dense(
                                    ra,
                                    &snap,
                                    slice,
                                    tree,
                                    live,
                                    &mut multi_dense,
                                    &mut bloom_pruned,
                                );
                            }
                        }
                        FlatArmSource::Class(bit) => {
                            let slice = clip_posting(
                                snap.class_posting(usize::from(bit)),
                                is_scoped,
                                start,
                                end,
                            );
                            if !slice.is_empty() {
                                eval_arm_over_slice_dense(
                                    ra,
                                    &snap,
                                    slice,
                                    tree,
                                    live,
                                    &mut multi_dense,
                                    &mut bloom_pruned,
                                );
                            }
                        }
                        FlatArmSource::Universal => {
                            for d in start..end {
                                if ra.ancestor_bloom != 0 {
                                    let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                                    if (ab & ra.ancestor_bloom) != ra.ancestor_bloom {
                                        bloom_pruned += 1;
                                        continue;
                                    }
                                }
                                if ra.matches(&snap, d, tree, live) {
                                    multi_dense.push(d as u32);
                                }
                            }
                        }
                    }
                }
                if !multi_dense.is_empty() {
                    multi_dense.sort_unstable();
                    multi_dense.dedup();
                    out.handles.reserve(multi_dense.len());
                    for &d in &multi_dense {
                        out.handles.push(Handle::from_raw(handles[d as usize]));
                    }
                }
            }
            let after = out.handles.len();
            let count = after - before;
            if count > 0 {
                matched_rule_count += 1;
            }
            if root.is_none() && count > plan.last_counts[rule_idx] {
                plan.last_counts[rule_idx] = count;
            }
            out.offsets.push(after as u32);
        }

        out.matched_rule_count = matched_rule_count;
        out.elements_scanned = end - start;
        out.bloom_pruned = bloom_pruned;
        true
    }

    fn match_all_soa_into(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        out: &mut SelectorSetResult,
    ) -> bool {
        #[inline]
        fn clip_posting(slice: &[u32], is_scoped: bool, start: usize, end: usize) -> &[u32] {
            if !is_scoped || slice.is_empty() {
                return slice;
            }
            let s_u32 = start as u32;
            let e_u32 = end as u32;
            let lo = slice.partition_point(|&d| d < s_u32);
            let hi = slice[lo..].partition_point(|&d| d < e_u32) + lo;
            &slice[lo..hi]
        }

        let snap = tree.soa_snapshot();
        if !snap.tags.is_exact()
            || snap.has_non_html_elements
            || !snap.ids.is_exact()
            || !snap.classes.is_exact_128()
        {
            return false;
        }
        let Some((start, end)) = (match root {
            Some(r) if tree.node_type(r) != NodeType::Document => snap.subtree_range(r),
            _ => Some((0, snap.len())),
        }) else {
            return false;
        };
        let is_scoped = root.is_some_and(|r| tree.node_type(r) != NodeType::Document);

        let mut plan_cell = self.soa_plan.borrow_mut();
        let reuse = plan_cell.as_ref().is_some_and(|p| {
            p.tree_version == tree.version
                && p.snap_weak.strong_count() > 0
                && std::ptr::eq(p.snap_weak.as_ptr(), Rc::as_ptr(&snap))
        });
        if !reuse {
            *plan_cell = Some(self.build_soa_plan(tree.version, &snap));
        }
        let plan = plan_cell.as_mut().expect("plan populated");

        if out.matches.len() == self.rule_count {
            for (i, bucket) in out.matches.iter_mut().enumerate() {
                bucket.clear();
                let cap = plan.last_counts[i];
                if bucket.capacity() < cap {
                    bucket.reserve(cap);
                }
            }
        } else {
            out.matches = plan
                .last_counts
                .iter()
                .map(|&cap| {
                    if cap > 0 {
                        Vec::with_capacity(cap)
                    } else {
                        Vec::new()
                    }
                })
                .collect();
        }
        let matches = &mut out.matches;

        let _ancestor_memo = plan.has_fallback.then(AncestorMemoScope::new);
        let live = LiveNavigator(tree);
        let mut bloom_pruned = 0usize;

        let resolved = plan.resolved.as_slice();
        let arm_indices = plan.arm_indices.as_slice();
        let handles = snap.handles();
        let any_multi_arm = plan.any_multi_arm;
        let multi_arm_rules = plan.multi_arm_rules.as_slice();
        let mut multi_dense: Vec<Vec<u32>> = if any_multi_arm {
            vec![Vec::new(); self.rule_count]
        } else {
            Vec::new()
        };

        // 1. ID buckets: O(|id_postings|) — typically 1 element!
        for &(id_num, s, e) in &plan.id_buckets {
            let slice = clip_posting(snap.id_posting(id_num), is_scoped, start, end);
            if slice.is_empty() {
                continue;
            }
            for &arm_idx in &arm_indices[s as usize..e as usize] {
                let ra = &resolved[arm_idx as usize];
                if any_multi_arm && multi_arm_rules[ra.index] {
                    eval_arm_over_slice_dense(
                        ra,
                        &snap,
                        slice,
                        tree,
                        live,
                        &mut multi_dense[ra.index],
                        &mut bloom_pruned,
                    );
                } else {
                    eval_arm_over_slice_handles(
                        ra,
                        &snap,
                        slice,
                        tree,
                        live,
                        &mut matches[ra.index],
                        &mut bloom_pruned,
                    );
                }
            }
        }

        // 2. Tag buckets: O(|tag_postings|) with monomorphic opcode loops!
        for &(tid, s, e) in &plan.tag_buckets {
            let slice = clip_posting(snap.tag_posting(tid), is_scoped, start, end);
            if slice.is_empty() {
                continue;
            }
            for &arm_idx in &arm_indices[s as usize..e as usize] {
                let ra = &resolved[arm_idx as usize];
                if any_multi_arm && multi_arm_rules[ra.index] {
                    eval_arm_over_slice_dense(
                        ra,
                        &snap,
                        slice,
                        tree,
                        live,
                        &mut multi_dense[ra.index],
                        &mut bloom_pruned,
                    );
                } else {
                    eval_arm_over_slice_handles(
                        ra,
                        &snap,
                        slice,
                        tree,
                        live,
                        &mut matches[ra.index],
                        &mut bloom_pruned,
                    );
                }
            }
        }

        // 3. Class buckets: O(|class_postings|) CSR lookup instead of O(N) full scan!
        let class_watch_lo = plan.class_watch_lo;
        let class_watch_hi = plan.class_watch_hi;
        if (class_watch_lo | class_watch_hi) != 0 {
            let class_ranges = &plan.class_ranges;
            let mut cw_lo = class_watch_lo;
            while cw_lo != 0 {
                let bit = cw_lo.trailing_zeros() as usize;
                cw_lo &= cw_lo - 1;
                let slice = clip_posting(snap.class_posting(bit), is_scoped, start, end);
                if slice.is_empty() {
                    continue;
                }
                let (s, e) = class_ranges[bit];
                for &arm_idx in &arm_indices[s as usize..e as usize] {
                    let ra = &resolved[arm_idx as usize];
                    if any_multi_arm && multi_arm_rules[ra.index] {
                        eval_arm_over_slice_dense(
                            ra,
                            &snap,
                            slice,
                            tree,
                            live,
                            &mut multi_dense[ra.index],
                            &mut bloom_pruned,
                        );
                    } else {
                        eval_arm_over_slice_handles(
                            ra,
                            &snap,
                            slice,
                            tree,
                            live,
                            &mut matches[ra.index],
                            &mut bloom_pruned,
                        );
                    }
                }
            }
            let mut cw_hi = class_watch_hi;
            while cw_hi != 0 {
                let bit = 64 + cw_hi.trailing_zeros() as usize;
                cw_hi &= cw_hi - 1;
                let slice = clip_posting(snap.class_posting(bit), is_scoped, start, end);
                if slice.is_empty() {
                    continue;
                }
                let (s, e) = class_ranges[bit];
                for &arm_idx in &arm_indices[s as usize..e as usize] {
                    let ra = &resolved[arm_idx as usize];
                    if any_multi_arm && multi_arm_rules[ra.index] {
                        eval_arm_over_slice_dense(
                            ra,
                            &snap,
                            slice,
                            tree,
                            live,
                            &mut multi_dense[ra.index],
                            &mut bloom_pruned,
                        );
                    } else {
                        eval_arm_over_slice_handles(
                            ra,
                            &snap,
                            slice,
                            tree,
                            live,
                            &mut matches[ra.index],
                            &mut bloom_pruned,
                        );
                    }
                }
            }
        }

        // 4. Universal bucket (only if present).
        let (univ_s, univ_e) = plan.universal_range;
        if univ_s < univ_e {
            let anc_lo = snap.ancestor_bloom_lo();
            let anc_hi = snap.ancestor_bloom_hi();
            for &arm_idx in &arm_indices[univ_s as usize..univ_e as usize] {
                let ra = &resolved[arm_idx as usize];
                for d in start..end {
                    if ra.ancestor_bloom != 0 {
                        let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                        if (ab & ra.ancestor_bloom) != ra.ancestor_bloom {
                            bloom_pruned += 1;
                            continue;
                        }
                    }
                    if ra.matches(&snap, d, tree, live) {
                        if any_multi_arm && multi_arm_rules[ra.index] {
                            multi_dense[ra.index].push(d as u32);
                        } else {
                            matches[ra.index].push(Handle::from_raw(handles[d]));
                        }
                    }
                }
            }
        }

        // Deduplicate and restore strict document order for multi-arm rules.
        if any_multi_arm {
            for (rule_idx, dense_list) in multi_dense.iter_mut().enumerate() {
                if !dense_list.is_empty() {
                    dense_list.sort_unstable();
                    dense_list.dedup();
                    let dst = &mut matches[rule_idx];
                    dst.reserve(dense_list.len());
                    for &d in dense_list.iter() {
                        dst.push(Handle::from_raw(handles[d as usize]));
                    }
                }
            }
        }

        let mut matched_rule_count = 0usize;
        for (i, m) in matches.iter().enumerate() {
            let len = m.len();
            if len > 0 {
                matched_rule_count += 1;
            }
            if root.is_none() && len > plan.last_counts[i] {
                plan.last_counts[i] = len;
            }
        }
        out.matched_rule_count = matched_rule_count;
        out.elements_scanned = end - start;
        out.bloom_pruned = bloom_pruned;
        true
    }
}

#[derive(Clone, Copy)]
enum BucketConstraint {
    None,
    Id(u32),
    Tag(u32),
    Class(u64, u64),
}

#[derive(Clone, Copy)]
enum FlatArmSource {
    Id(u32),
    Tag(u32),
    Class(u8),
    Universal,
}

type FlatRuleCsr = (Vec<u32>, Vec<(u32, FlatArmSource)>);

struct CachedSoaPlan {
    tree_version: u64,
    snap_weak: Weak<super::super::tree::SoaSnapshot>,
    resolved: Vec<SoaResolvedArm>,
    arm_indices: Vec<u32>,
    id_buckets: Vec<(u32, u32, u32)>,
    tag_buckets: Vec<(u32, u32, u32)>,
    class_watch_lo: u64,
    class_watch_hi: u64,
    class_ranges: [(u32, u32); 128],
    universal_range: (u32, u32),
    has_fallback: bool,
    any_multi_arm: bool,
    multi_arm_rules: Vec<bool>,
    last_counts: Vec<usize>,
    flat_rule_csr: Option<FlatRuleCsr>,
}

impl CachedSoaPlan {
    fn ensure_flat_rule_csr(&mut self, rule_count: usize) {
        if self.flat_rule_csr.is_some() {
            return;
        }
        let mut counts = vec![0u32; rule_count];
        for ra in &self.resolved {
            counts[ra.index] += 1;
        }
        let mut offsets = Vec::with_capacity(rule_count + 1);
        let mut sum = 0u32;
        offsets.push(0);
        for &c in &counts {
            sum += c;
            offsets.push(sum);
        }
        let mut cursors = offsets[..rule_count].to_vec();
        let mut arms = vec![(0u32, FlatArmSource::Universal); sum as usize];
        for &(id_num, s, e) in &self.id_buckets {
            for &arm_idx in &self.arm_indices[s as usize..e as usize] {
                let r = self.resolved[arm_idx as usize].index;
                let dst = cursors[r] as usize;
                arms[dst] = (arm_idx, FlatArmSource::Id(id_num));
                cursors[r] += 1;
            }
        }
        for &(tid, s, e) in &self.tag_buckets {
            for &arm_idx in &self.arm_indices[s as usize..e as usize] {
                let r = self.resolved[arm_idx as usize].index;
                let dst = cursors[r] as usize;
                arms[dst] = (arm_idx, FlatArmSource::Tag(tid));
                cursors[r] += 1;
            }
        }
        let mut cw_lo = self.class_watch_lo;
        while cw_lo != 0 {
            let bit = cw_lo.trailing_zeros() as usize;
            cw_lo &= cw_lo - 1;
            let (s, e) = self.class_ranges[bit];
            for &arm_idx in &self.arm_indices[s as usize..e as usize] {
                let r = self.resolved[arm_idx as usize].index;
                let dst = cursors[r] as usize;
                arms[dst] = (arm_idx, FlatArmSource::Class(bit as u8));
                cursors[r] += 1;
            }
        }
        let mut cw_hi = self.class_watch_hi;
        while cw_hi != 0 {
            let bit = 64 + cw_hi.trailing_zeros() as usize;
            cw_hi &= cw_hi - 1;
            let (s, e) = self.class_ranges[bit];
            for &arm_idx in &self.arm_indices[s as usize..e as usize] {
                let r = self.resolved[arm_idx as usize].index;
                let dst = cursors[r] as usize;
                arms[dst] = (arm_idx, FlatArmSource::Class(bit as u8));
                cursors[r] += 1;
            }
        }
        let (us, ue) = self.universal_range;
        for &arm_idx in &self.arm_indices[us as usize..ue as usize] {
            let r = self.resolved[arm_idx as usize].index;
            let dst = cursors[r] as usize;
            arms[dst] = (arm_idx, FlatArmSource::Universal);
            cursors[r] += 1;
        }
        self.flat_rule_csr = Some((offsets, arms));
    }
}

#[derive(Clone, Copy)]
enum SoaNthKind {
    First,
    Last,
    Only,
    Odd,
    Even,
    Nth(i64, i64),
    NthLast(i64, i64),
}

impl SoaNthKind {
    #[inline]
    fn matches(self, idx: u32, count: u32) -> bool {
        match self {
            Self::First => idx == 1,
            Self::Last => idx == count,
            Self::Only => idx == 1 && count == 1,
            Self::Odd => (idx & 1) != 0,
            Self::Even => (idx & 1) == 0,
            Self::Nth(a, b) => an_plus_b_matches(a, b, i64::from(idx)),
            Self::NthLast(a, b) => an_plus_b_matches(a, b, i64::from(count - idx + 1)),
        }
    }
}

#[inline]
fn an_plus_b_matches(a: i64, b: i64, pos: i64) -> bool {
    if a == 0 {
        return pos == b;
    }
    let diff = pos - b;
    if a > 0 {
        diff >= 0 && diff % a == 0
    } else {
        diff <= 0 && (-diff) % (-a) == 0
    }
}

#[derive(Clone, Copy)]
enum SoaComb {
    Child,
    Descendant,
    Adjacent,
    GeneralSibling,
}

#[derive(Clone, Copy)]
struct SoaStepPred {
    combinator: Option<SoaComb>,
    tag_id: u32,
    id_id: u32,
    cls_lo: u64,
    cls_hi: u64,
    neg_lo: u64,
    neg_hi: u64,
    attr_presence: u64,
    attr_bloom: u64,
    nth: Option<SoaNthKind>,
}

impl SoaStepPred {
    fn from_compound(
        compound: &Compound,
        combinator: Option<SoaComb>,
        snap: &super::super::tree::SoaSnapshot,
    ) -> Option<(Self, bool)> {
        if compound.namespace != TypeNamespace::Default {
            return Some((Self::empty(combinator), false));
        }
        let mut tag_id = 0u32;
        if let Some(tag) = compound.tag.as_deref().filter(|&t| t != "*") {
            let lower = if tag.bytes().any(|b| b.is_ascii_uppercase()) {
                std::borrow::Cow::Owned(tag.to_ascii_lowercase())
            } else {
                std::borrow::Cow::Borrowed(tag)
            };
            tag_id = snap.tags.get(lower.as_ref())?;
        }
        let mut id_id = 0u32;
        if let Some(id_str) = compound.id.as_deref() {
            id_id = snap.ids.get(id_str)?;
        }
        let mut cls_lo = 0u64;
        let mut cls_hi = 0u64;
        for cls in &compound.classes {
            let (lo, hi) = snap.classes.get_bit_128(cls)?;
            cls_lo |= lo;
            cls_hi |= hi;
        }
        let mut neg_lo = 0u64;
        let mut neg_hi = 0u64;
        let mut nth: Option<SoaNthKind> = None;
        let mut exact = true;
        for pseudo in &compound.pseudos {
            if let Some(cls) = simple_not_class_name(pseudo) {
                if let Some((lo, hi)) = snap.classes.get_bit_128(cls) {
                    neg_lo |= lo;
                    neg_hi |= hi;
                }
            } else if nth.is_none() {
                match pseudo {
                    Pseudo::FirstChild => nth = Some(SoaNthKind::First),
                    Pseudo::LastChild => nth = Some(SoaNthKind::Last),
                    Pseudo::OnlyChild => nth = Some(SoaNthKind::Only),
                    Pseudo::NthChild(2, 1) => nth = Some(SoaNthKind::Odd),
                    Pseudo::NthChild(2, 0) => nth = Some(SoaNthKind::Even),
                    Pseudo::NthChild(a, b) => nth = Some(SoaNthKind::Nth(*a, *b)),
                    Pseudo::NthLastChild(a, b) => nth = Some(SoaNthKind::NthLast(*a, *b)),
                    _ => exact = false,
                }
            } else {
                exact = false;
            }
        }
        let mut attr_presence = 0u64;
        let mut attr_bloom = 0u64;
        for a in &compound.attrs {
            if matches!(
                a.namespace,
                AttributeNamespace::Default | AttributeNamespace::Null
            ) && !matches!(
                &a.m,
                AttrMatch::Units(m)
                    if m.matches_missing_html(false) || m.matches_missing_html(true)
            ) {
                if matches!(&a.m, AttrMatch::Present) && !snap.has_non_html_elements {
                    let lookup_name = a.html_name.as_deref().unwrap_or(&a.name);
                    match snap.attr_names.lookup(lookup_name) {
                        super::super::tree::AttrPresenceLookup::Bit(bit) => {
                            attr_presence |= bit;
                        }
                        super::super::tree::AttrPresenceLookup::Absent => return None,
                        super::super::tree::AttrPresenceLookup::Overflow => {
                            exact = false;
                            attr_bloom |= attr_bloom_bits(&a.name);
                        }
                    }
                } else {
                    exact = false;
                    attr_bloom |= attr_bloom_bits(&a.name);
                }
            } else {
                exact = false;
            }
        }
        Some((
            Self {
                combinator,
                tag_id,
                id_id,
                cls_lo,
                cls_hi,
                neg_lo,
                neg_hi,
                attr_presence,
                attr_bloom,
                nth,
            },
            exact,
        ))
    }

    const fn empty(combinator: Option<SoaComb>) -> Self {
        Self {
            combinator,
            tag_id: 0,
            id_id: 0,
            cls_lo: 0,
            cls_hi: 0,
            neg_lo: 0,
            neg_hi: 0,
            attr_presence: 0,
            attr_bloom: 0,
            nth: None,
        }
    }

    #[inline]
    fn strip_bucket_constraint(&mut self, constraint: BucketConstraint) {
        match constraint {
            BucketConstraint::None => {}
            BucketConstraint::Id(id_num) => {
                if self.id_id == id_num {
                    self.id_id = 0;
                }
            }
            BucketConstraint::Tag(tid) => {
                if self.tag_id == tid {
                    self.tag_id = 0;
                }
            }
            BucketConstraint::Class(lo, hi) => {
                self.cls_lo &= !lo;
                self.cls_hi &= !hi;
            }
        }
    }

    #[inline]
    const fn is_trivial(&self) -> bool {
        self.tag_id == 0
            && self.id_id == 0
            && self.cls_lo == 0
            && self.cls_hi == 0
            && self.neg_lo == 0
            && self.neg_hi == 0
            && self.attr_presence == 0
            && self.attr_bloom == 0
            && self.nth.is_none()
    }

    #[inline]
    const fn is_tag_only(&self) -> Option<u32> {
        if self.tag_id != 0
            && self.id_id == 0
            && self.cls_lo == 0
            && self.cls_hi == 0
            && self.neg_lo == 0
            && self.neg_hi == 0
            && self.attr_presence == 0
            && self.attr_bloom == 0
            && self.nth.is_none()
        {
            Some(self.tag_id)
        } else {
            None
        }
    }

    #[inline]
    fn matches(&self, snap: &super::super::tree::SoaSnapshot, d: usize) -> bool {
        if self.tag_id != 0 && snap.tag_id()[d] != self.tag_id {
            return false;
        }
        if self.id_id != 0 && snap.id_id()[d] != self.id_id {
            return false;
        }
        if self.cls_lo != 0 && (snap.class_bits()[d] & self.cls_lo) != self.cls_lo {
            return false;
        }
        if self.cls_hi != 0 {
            let cls_hi = snap.class_bits_hi();
            if cls_hi.is_empty() || (cls_hi[d] & self.cls_hi) != self.cls_hi {
                return false;
            }
        }
        if self.neg_lo != 0 && (snap.class_bits()[d] & self.neg_lo) != 0 {
            return false;
        }
        if self.neg_hi != 0 {
            let cls_hi = snap.class_bits_hi();
            if !cls_hi.is_empty() && (cls_hi[d] & self.neg_hi) != 0 {
                return false;
            }
        }
        if self.attr_presence != 0
            && (snap.attr_presence()[d] & self.attr_presence) != self.attr_presence
        {
            return false;
        }
        if self.attr_bloom != 0 && (snap.attr_bloom()[d] & self.attr_bloom) != self.attr_bloom {
            return false;
        }
        if let Some(nth) = self.nth {
            if !nth.matches(snap.child_index()[d], snap.child_count()[d]) {
                return false;
            }
        }
        true
    }
}

enum SoaArmEval {
    AlwaysTrue,
    AttrPresenceOnly(u64),
    ClassLoOnly(u64),
    NotClassLoOnly(u64),
    NthOdd,
    NthEven,
    ChildTagOnly(u8),
    AdjacentTagOnly(u8),
    DescendantTagOnly(u8),
    GeneralSiblingTagOnly(u8),
    ExactSingle(SoaStepPred),
    ExactChain(Box<[SoaStepPred]>),
    PrefilterFallback(SoaStepPred, Box<RuleArm>),
}

struct SoaResolvedArm {
    index: usize,
    ancestor_bloom: u64,
    eval: SoaArmEval,
}

impl SoaResolvedArm {
    fn specialize_single(pred: SoaStepPred) -> SoaArmEval {
        if pred.is_trivial() {
            return SoaArmEval::AlwaysTrue;
        }
        if pred.tag_id == 0
            && pred.id_id == 0
            && pred.cls_hi == 0
            && pred.neg_hi == 0
            && pred.attr_bloom == 0
        {
            if pred.attr_presence != 0 && pred.cls_lo == 0 && pred.neg_lo == 0 && pred.nth.is_none()
            {
                return SoaArmEval::AttrPresenceOnly(pred.attr_presence);
            }
            if pred.cls_lo != 0 && pred.attr_presence == 0 && pred.neg_lo == 0 && pred.nth.is_none()
            {
                return SoaArmEval::ClassLoOnly(pred.cls_lo);
            }
            if pred.neg_lo != 0 && pred.attr_presence == 0 && pred.cls_lo == 0 && pred.nth.is_none()
            {
                return SoaArmEval::NotClassLoOnly(pred.neg_lo);
            }
            if pred.attr_presence == 0 && pred.cls_lo == 0 && pred.neg_lo == 0 {
                match pred.nth {
                    Some(SoaNthKind::Odd) => return SoaArmEval::NthOdd,
                    Some(SoaNthKind::Even) => return SoaArmEval::NthEven,
                    _ => {}
                }
            }
        }
        SoaArmEval::ExactSingle(pred)
    }

    fn resolve(
        arm: &RuleArm,
        snap: &super::super::tree::SoaSnapshot,
        constraint: BucketConstraint,
    ) -> Option<Self> {
        if arm.bucket_only {
            // Check whether the bucket constraint alone already proves the arm
            // (always true for Id/Tag/Class buckets matching the arm's key).
            return Some(Self {
                index: arm.index,
                ancestor_bloom: arm.ancestor_bloom,
                eval: SoaArmEval::AlwaysTrue,
            });
        }
        if arm.needs_scope || arm.compiled.0.has_positions() || arm.compiled.0.selectors.len() != 1
        {
            return Some(Self {
                index: arm.index,
                ancestor_bloom: arm.ancestor_bloom,
                eval: SoaArmEval::PrefilterFallback(
                    SoaStepPred::empty(None),
                    Box::new(arm.clone()),
                ),
            });
        }
        let sel = &arm.compiled.0.selectors[0];
        let n = sel.rest.len();
        let (mut subj_pred, subj_exact) =
            SoaStepPred::from_compound(compound_at(sel, n), None, snap)?;
        subj_pred.strip_bucket_constraint(constraint);
        if n == 0 && subj_exact {
            return Some(Self {
                index: arm.index,
                ancestor_bloom: arm.ancestor_bloom,
                eval: Self::specialize_single(subj_pred),
            });
        }
        let mut all_exact = subj_exact;
        let mut steps = Vec::with_capacity(n + 1);
        steps.push(subj_pred);
        for pos in (0..n).rev() {
            let soa_comb = match &sel.rest[pos].0 {
                Combinator::Child => SoaComb::Child,
                Combinator::Descendant => SoaComb::Descendant,
                Combinator::Adjacent => SoaComb::Adjacent,
                Combinator::GeneralSibling => SoaComb::GeneralSibling,
                _ => {
                    all_exact = false;
                    break;
                }
            };
            let (pred, step_exact) =
                SoaStepPred::from_compound(compound_at(sel, pos), Some(soa_comb), snap)?;
            all_exact &= step_exact;
            steps.push(pred);
        }
        let eval = if all_exact {
            if steps.len() == 2 && steps[0].is_trivial() && snap.tags.len() < 255 {
                if let Some(tid) = steps[1].is_tag_only().filter(|&t| t < 255) {
                    let t_u8 = tid as u8;
                    match steps[1].combinator {
                        Some(SoaComb::Child) => SoaArmEval::ChildTagOnly(t_u8),
                        Some(SoaComb::Adjacent) => SoaArmEval::AdjacentTagOnly(t_u8),
                        Some(SoaComb::Descendant) => SoaArmEval::DescendantTagOnly(t_u8),
                        Some(SoaComb::GeneralSibling) => SoaArmEval::GeneralSiblingTagOnly(t_u8),
                        None => SoaArmEval::ExactChain(steps.into_boxed_slice()),
                    }
                } else {
                    SoaArmEval::ExactChain(steps.into_boxed_slice())
                }
            } else {
                SoaArmEval::ExactChain(steps.into_boxed_slice())
            }
        } else {
            SoaArmEval::PrefilterFallback(subj_pred, Box::new(arm.clone()))
        };
        Some(Self {
            index: arm.index,
            ancestor_bloom: arm.ancestor_bloom,
            eval,
        })
    }

    #[inline]
    fn matches(
        &self,
        snap: &super::super::tree::SoaSnapshot,
        d: usize,
        tree: &Tree,
        live: LiveNavigator<'_>,
    ) -> bool {
        match &self.eval {
            SoaArmEval::AlwaysTrue => true,
            SoaArmEval::AttrPresenceOnly(mask) => (snap.attr_presence()[d] & *mask) == *mask,
            SoaArmEval::ClassLoOnly(mask) => (snap.class_bits()[d] & *mask) == *mask,
            SoaArmEval::NotClassLoOnly(mask) => (snap.class_bits()[d] & *mask) == 0,
            SoaArmEval::NthOdd => (snap.child_index()[d] & 1) != 0,
            SoaArmEval::NthEven => (snap.child_index()[d] & 1) == 0,
            SoaArmEval::ChildTagOnly(want_u8) => {
                let p = snap.parent_idx()[d];
                p != NO_PARENT && snap.tag_id_u8()[p as usize] == *want_u8
            }
            SoaArmEval::AdjacentTagOnly(want_u8) => {
                let s = snap.prev_sib_idx()[d];
                s != NO_PARENT && snap.tag_id_u8()[s as usize] == *want_u8
            }
            SoaArmEval::DescendantTagOnly(want_u8) => {
                let parents = snap.parent_idx();
                let tags = snap.tag_id_u8();
                let mut p = parents[d];
                while p != NO_PARENT {
                    let pu = p as usize;
                    if tags[pu] == *want_u8 {
                        return true;
                    }
                    p = parents[pu];
                }
                false
            }
            SoaArmEval::GeneralSiblingTagOnly(want_u8) => {
                let prevs = snap.prev_sib_idx();
                let tags = snap.tag_id_u8();
                let mut s = prevs[d];
                while s != NO_PARENT {
                    let su = s as usize;
                    if tags[su] == *want_u8 {
                        return true;
                    }
                    s = prevs[su];
                }
                false
            }
            SoaArmEval::ExactSingle(pred) => pred.matches(snap, d),
            SoaArmEval::ExactChain(steps) => {
                steps[0].matches(snap, d) && match_soa_chain(snap, d, steps, 1)
            }
            SoaArmEval::PrefilterFallback(pred, arm) => {
                pred.matches(snap, d)
                    && eval_arm(arm, tree, live, Handle::from_raw(snap.handles()[d]))
            }
        }
    }
}

/// Monomorphic inner loops over a CSR posting slice: dispatches the `SoaArmEval`
/// opcode ONCE outside the loop, eliminating per-element enum branching!
macro_rules! impl_eval_arm_over_slice {
    ($fn_name:ident, $out_ty:ty, $emit:expr) => {
        #[inline]
        fn $fn_name(
            ra: &SoaResolvedArm,
            snap: &super::super::tree::SoaSnapshot,
            slice: &[u32],
            tree: &Tree,
            live: LiveNavigator<'_>,
            out: &mut Vec<$out_ty>,
            bloom_pruned: &mut usize,
        ) {
            let handles = snap.handles();
            let emit: fn(&[u32], usize) -> $out_ty = $emit;
            match &ra.eval {
                SoaArmEval::AlwaysTrue => {
                    if ra.ancestor_bloom == 0 {
                        out.reserve(slice.len());
                        for &d_u32 in slice {
                            out.push(emit(handles, d_u32 as usize));
                        }
                    } else {
                        let anc_lo = snap.ancestor_bloom_lo();
                        let anc_hi = snap.ancestor_bloom_hi();
                        let want_ab = ra.ancestor_bloom;
                        for &d_u32 in slice {
                            let d = d_u32 as usize;
                            let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                            if (ab & want_ab) == want_ab {
                                out.push(emit(handles, d));
                            } else {
                                *bloom_pruned += 1;
                            }
                        }
                    }
                }
                SoaArmEval::AttrPresenceOnly(mask) => {
                    let pres = snap.attr_presence();
                    let m = *mask;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if (pres[d] & m) == m {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::ClassLoOnly(mask) => {
                    let cls = snap.class_bits();
                    let m = *mask;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if (cls[d] & m) == m {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::NotClassLoOnly(mask) => {
                    let cls = snap.class_bits();
                    let m = *mask;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if (cls[d] & m) == 0 {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::NthOdd => {
                    let cidx = snap.child_index();
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if (cidx[d] & 1) != 0 {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::NthEven => {
                    let cidx = snap.child_index();
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if (cidx[d] & 1) == 0 {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::ChildTagOnly(want_u8) => {
                    let parents = snap.parent_idx();
                    let tags = snap.tag_id_u8();
                    let w = *want_u8;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        let p = parents[d];
                        if p != NO_PARENT && tags[p as usize] == w {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::AdjacentTagOnly(want_u8) => {
                    let prevs = snap.prev_sib_idx();
                    let tags = snap.tag_id_u8();
                    let w = *want_u8;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        let s = prevs[d];
                        if s != NO_PARENT && tags[s as usize] == w {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::DescendantTagOnly(want_u8) => {
                    let parents = snap.parent_idx();
                    let tags = snap.tag_id_u8();
                    let anc_lo = snap.ancestor_bloom_lo();
                    let anc_hi = snap.ancestor_bloom_hi();
                    let want_ab = ra.ancestor_bloom;
                    let w = *want_u8;
                    let mut last_parent = u32::MAX - 1;
                    let mut last_ok = false;
                    let mut last_pruned = false;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        let p0 = parents[d];
                        if p0 == last_parent {
                            if last_ok {
                                out.push(emit(handles, d));
                            } else if last_pruned {
                                *bloom_pruned += 1;
                            }
                            continue;
                        }
                        if want_ab != 0 {
                            let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                            if (ab & want_ab) != want_ab {
                                *bloom_pruned += 1;
                                last_parent = p0;
                                last_ok = false;
                                last_pruned = true;
                                continue;
                            }
                        }
                        let mut p = p0;
                        let mut ok = false;
                        while p != NO_PARENT {
                            let pu = p as usize;
                            if tags[pu] == w {
                                ok = true;
                                break;
                            }
                            p = parents[pu];
                        }
                        last_parent = p0;
                        last_ok = ok;
                        last_pruned = false;
                        if ok {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::GeneralSiblingTagOnly(want_u8) => {
                    let parents = snap.parent_idx();
                    let prevs = snap.prev_sib_idx();
                    let tags = snap.tag_id_u8();
                    let w = *want_u8;
                    let mut last_parent = u32::MAX - 1;
                    let mut last_matched = false;
                    let mut last_node = u32::MAX;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        let p = parents[d];
                        if p == last_parent {
                            if last_matched {
                                out.push(emit(handles, d));
                                continue;
                            }
                            let mut s = prevs[d];
                            let mut found = false;
                            while s != NO_PARENT {
                                let su = s as usize;
                                if tags[su] == w {
                                    found = true;
                                    break;
                                }
                                if s == last_node {
                                    break;
                                }
                                s = prevs[su];
                            }
                            last_node = d_u32;
                            if found {
                                last_matched = true;
                                out.push(emit(handles, d));
                            }
                        } else {
                            let mut s = prevs[d];
                            let mut found = false;
                            while s != NO_PARENT {
                                let su = s as usize;
                                if tags[su] == w {
                                    found = true;
                                    break;
                                }
                                s = prevs[su];
                            }
                            last_parent = p;
                            last_matched = found;
                            last_node = d_u32;
                            if found {
                                out.push(emit(handles, d));
                            }
                        }
                    }
                }
                SoaArmEval::ExactSingle(pred) => {
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if pred.matches(snap, d) {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::ExactChain(steps) => {
                    let anc_lo = snap.ancestor_bloom_lo();
                    let anc_hi = snap.ancestor_bloom_hi();
                    let want_ab = ra.ancestor_bloom;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if want_ab != 0 {
                            let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                            if (ab & want_ab) != want_ab {
                                *bloom_pruned += 1;
                                continue;
                            }
                        }
                        if steps[0].matches(snap, d) && match_soa_chain(snap, d, steps, 1) {
                            out.push(emit(handles, d));
                        }
                    }
                }
                SoaArmEval::PrefilterFallback(pred, arm) => {
                    let anc_lo = snap.ancestor_bloom_lo();
                    let anc_hi = snap.ancestor_bloom_hi();
                    let want_ab = ra.ancestor_bloom;
                    for &d_u32 in slice {
                        let d = d_u32 as usize;
                        if want_ab != 0 {
                            let ab = u64::from(anc_lo[d]) | (u64::from(anc_hi[d]) << 32);
                            if (ab & want_ab) != want_ab {
                                *bloom_pruned += 1;
                                continue;
                            }
                        }
                        if pred.matches(snap, d)
                            && eval_arm(arm, tree, live, Handle::from_raw(handles[d]))
                        {
                            out.push(emit(handles, d));
                        }
                    }
                }
            }
        }
    };
}

impl_eval_arm_over_slice!(eval_arm_over_slice_handles, Handle, |handles, d| {
    Handle::from_raw(handles[d])
});
impl_eval_arm_over_slice!(eval_arm_over_slice_dense, u32, |_handles, d| d as u32);

fn match_soa_chain(
    snap: &super::super::tree::SoaSnapshot,
    d: usize,
    steps: &[SoaStepPred],
    idx: usize,
) -> bool {
    if idx >= steps.len() {
        return true;
    }
    let step = &steps[idx];
    match step.combinator {
        Some(SoaComb::Child) => {
            let p = snap.parent_idx()[d];
            p != NO_PARENT
                && step.matches(snap, p as usize)
                && match_soa_chain(snap, p as usize, steps, idx + 1)
        }
        Some(SoaComb::Descendant) => {
            let parents = snap.parent_idx();
            let mut p = parents[d];
            while p != NO_PARENT {
                let pu = p as usize;
                if step.matches(snap, pu) && match_soa_chain(snap, pu, steps, idx + 1) {
                    return true;
                }
                p = parents[pu];
            }
            false
        }
        Some(SoaComb::Adjacent) => {
            let s = snap.prev_sib_idx()[d];
            s != NO_PARENT
                && step.matches(snap, s as usize)
                && match_soa_chain(snap, s as usize, steps, idx + 1)
        }
        Some(SoaComb::GeneralSibling) => {
            let prevs = snap.prev_sib_idx();
            let mut s = prevs[d];
            while s != NO_PARENT {
                let su = s as usize;
                if step.matches(snap, su) && match_soa_chain(snap, su, steps, idx + 1) {
                    return true;
                }
                s = prevs[su];
            }
            false
        }
        None => false,
    }
}

fn diff_sorted_handles(rule_index: usize, old: &[Handle], new: &[Handle]) -> Option<RuleMatchDiff> {
    if old == new {
        return None;
    }
    let mut added = Vec::new();
    let mut removed = Vec::new();
    if old.len() <= 16 && new.len() <= 16 {
        for &h in new {
            if !old.contains(&h) {
                added.push(h);
            }
        }
        for &h in old {
            if !new.contains(&h) {
                removed.push(h);
            }
        }
    } else {
        let old_set: rustc_hash::FxHashSet<Handle> = old.iter().copied().collect();
        let new_set: rustc_hash::FxHashSet<Handle> = new.iter().copied().collect();
        for &h in new {
            if !old_set.contains(&h) {
                added.push(h);
            }
        }
        for &h in old {
            if !new_set.contains(&h) {
                removed.push(h);
            }
        }
    }
    if added.is_empty() && removed.is_empty() {
        None
    } else {
        Some(RuleMatchDiff {
            rule_index,
            added,
            removed,
        })
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::*;

    #[test]
    fn selector_set_matches_individual_queries_and_orders_cascade() {
        let html = r#"
            <main id="app" class="shell">
                <nav class="nav"><a id="home" class="link active" href="/">Home</a></nav>
                <section class="cards">
                    <article id="c1" class="card featured" data-kind="hero">
                        <h2 class="title">Hero</h2>
                        <button id="cta" class="btn primary">Go</button>
                    </article>
                    <article id="c2" class="card">
                        <h2 class="title">Normal</h2>
                        <button id="sec" class="btn">More</button>
                    </article>
                </section>
            </main>
        "#;
        let tree = Tree::parse(html);
        let rules = [
            "#cta",
            ".card",
            "button.btn.primary",
            "section.cards > article.featured h2.title",
            "nav.nav a.active[href=\"/\"]",
            "article:has(> button.primary)",
            ":where(.card, .nav) > *",
            "footer .missing",
            "[data-kind=\"hero\"]",
        ];

        let set = SelectorSet::compile(&rules).expect("valid selectors");
        assert_eq!(set.len(), rules.len());

        let result = set.match_all(&tree, None);
        assert!(result.elements_scanned > 0);
        assert!(result.bloom_pruned > 0);

        for (i, rule) in rules.iter().enumerate() {
            let expected = tree.query_selector_all(rule);
            assert_eq!(
                result.matches[i].as_slice(),
                &*expected,
                "mismatch on rule {i}: {rule}"
            );
        }

        // Specificity + cascade order check on #cta
        let cascade_rules = [
            "#cta",
            ":where(button.btn.primary)",
            "button",
            ".btn",
            "button.btn",
            "section .btn.primary",
            ".primary",
        ];
        let cset = SelectorSet::compile(&cascade_rules).expect("valid cascade rules");
        let cta = tree.query_selector("#cta").expect("cta");
        assert_eq!(cset.match_element(&tree, cta), vec![0, 1, 2, 3, 4, 5, 6]);
        let ordered: Vec<usize> = cset
            .cascade(&tree, cta)
            .into_iter()
            .map(|m| m.index)
            .collect();
        assert_eq!(ordered, vec![1, 2, 3, 6, 4, 5, 0]);
    }

    #[test]
    fn selector_set_match_all_handles_detached_subtrees_and_fragments() {
        let mut tree = Tree::parse("<main><p class='in-doc'>Doc</p></main>");
        let detached = tree.create_element("section");
        let item1 = tree.create_element("div");
        tree.set_attribute(item1, "class", "item");
        let item2 = tree.create_element("span");
        tree.set_attribute(item2, "class", "item active");
        tree.append_child(detached, item1);
        tree.append_child(item1, item2);

        let set = SelectorSet::compile(&[".item", "div > span.active"]).expect("valid");
        let res = set.match_all(&tree, Some(detached));
        assert_eq!(res.matches[0], vec![item1, item2]);
        assert_eq!(res.matches[1], vec![item2]);
        assert_eq!(res.matched_rule_count, 2);

        let frag = tree.create_document_fragment();
        let fbtn = tree.create_element("button");
        tree.set_attribute(fbtn, "class", "item");
        tree.append_child(frag, fbtn);
        let frag_res = set.match_all(&tree, Some(frag));
        assert_eq!(frag_res.matches[0], vec![fbtn]);
        assert_eq!(frag_res.matches[1], Vec::new());
    }

    #[test]
    fn selector_set_rebuilds_cached_plan_across_dropped_and_recreated_trees() {
        let set = SelectorSet::compile(&["div.a", "span[data-x]"]).expect("valid");
        for iter in 0..8 {
            let html = if iter % 2 == 0 {
                "<!DOCTYPE html><html><head></head><body><div class=\"a\"></div><span data-x=\"1\"></span></body></html>"
            } else {
                "<!DOCTYPE html><html><head></head><body><section class=\"b\"></section><span data-y=\"1\"></span><div class=\"a\"></div><span data-x=\"2\"></span></body></html>"
            };
            let tree = Tree::parse(html);
            let res = set.match_all(&tree, None);
            assert_eq!(res.matches[0].len(), 1);
            assert_eq!(res.matches[1].len(), 1);
        }
    }

    #[test]
    fn soa_simd_any_namespace_attr_matches_namespaced_attr_on_html_element() {
        let mut tree = Tree::parse(
            "<!DOCTYPE html><html><head></head><body><div id=\"target\"></div><span></span></body></html>",
        );
        let target = tree.query_selector("#target").unwrap();
        tree.set_attribute_ns(target, Some("http://example.com/ns"), "x:foo", "1");
        // Warm up SoA snapshot via two queries so try_select_soa_simd activates.
        let _ = tree.query_selector_all("div");
        let _ = tree.query_selector_all("div");
        let matched = tree.query_selector_all("[*|foo]");
        assert_eq!(&*matched, &[target]);
        let matched_again = tree.query_selector_all("[*|foo]");
        assert_eq!(&*matched_again, &[target]);
    }

    #[test]
    fn selector_set_general_sibling_same_tag_and_class_bucket() {
        let html = concat!(
            "<!DOCTYPE html><html><body>",
            "<section>",
            "<p id=\"p1\"></p>",
            "<p id=\"p2\"></p>",
            "<span></span>",
            "<p id=\"p3\"></p>",
            "</section>",
            "<article>",
            "<div class=\"foo\" id=\"d1\"></div>",
            "<span class=\"foo\" id=\"s1\"></span>",
            "<em class=\"foo\" id=\"e1\"></em>",
            "</article>",
            "</body></html>"
        );
        let tree = Tree::parse(html);
        let p2 = tree.query_selector("#p2").unwrap();
        let p3 = tree.query_selector("#p3").unwrap();
        let s1 = tree.query_selector("#s1").unwrap();
        let e1 = tree.query_selector("#e1").unwrap();

        let set = SelectorSet::compile(&["p ~ p", "div ~ .foo"]).expect("valid");
        let res = set.match_all(&tree, None);
        assert_eq!(res.matches[0], vec![p2, p3], "p ~ p must match p2 and p3");
        assert_eq!(
            res.matches[1],
            vec![s1, e1],
            "div ~ .foo must match s1 and e1"
        );
    }

    #[test]
    fn selector_set_match_all_flat_and_reuse_parity() {
        let html = concat!(
            "<!DOCTYPE html><html><body>",
            "<section id=\"s1\"><div id=\"d1\" class=\"card active\"><span class=\"lbl\">1</span></div></section>",
            "<section id=\"s2\"><div id=\"d2\" class=\"card\"><p class=\"lbl\">2</p></div><em id=\"e1\"></em></section>",
            "</body></html>"
        );
        let tree = Tree::parse(html);
        let selectors = [
            "#d1",
            "div.card",
            ".lbl",
            "section > div.active, em",
            "section p:nth-child(1)",
            "*",
        ];
        let set = SelectorSet::compile(&selectors).expect("valid");
        let grouped = set.match_all(&tree, None);
        let flat = set.match_all_flat(&tree, None);
        assert_eq!(flat.matched_rule_count, grouped.matched_rule_count);
        assert_eq!(flat.elements_scanned, grouped.elements_scanned);
        assert_eq!(flat.offsets.len(), selectors.len() + 1);
        for (i, expected) in grouped.matches.iter().enumerate() {
            assert_eq!(flat.matches_for(i), expected.as_slice(), "rule {i}");
        }

        // Reuse buffer across scoped element root query.
        let s2 = tree.query_selector("#s2").unwrap();
        let grouped_s2 = set.match_all(&tree, Some(s2));
        let mut reused = flat;
        set.match_all_flat_into(&tree, Some(s2), &mut reused);
        assert_eq!(reused.matched_rule_count, grouped_s2.matched_rule_count);
        for (i, expected) in grouped_s2.matches.iter().enumerate() {
            assert_eq!(
                reused.matches_for(i),
                expected.as_slice(),
                "scoped rule {i}"
            );
        }
    }

    #[test]
    fn selector_set_recalc_diff_evaluates_only_dirty_rules_and_matches_full_recalc() {
        let html = concat!(
            "<!DOCTYPE html><html><body>",
            "<section id=\"s1\">",
            "<button id=\"b1\" class=\"btn\">One</button>",
            "<button id=\"b2\" class=\"btn active\" data-state=\"ready\">Two</button>",
            "<div class=\"card\"><span class=\"lbl\">Lbl</span></div>",
            "</section>",
            "</body></html>"
        );
        let mut tree = Tree::parse(html);
        tree.enable_dirty_tracking();

        let selectors = [
            "button.active",         // 0
            "#b1",                   // 1
            "[data-state=\"done\"]", // 2
            "div.card > span.lbl",   // 3
            "button:disabled",       // 4
            "section > button",      // 5
        ];
        let set = SelectorSet::compile(&selectors).expect("valid");
        let b1 = tree.query_selector("#b1").unwrap();
        let b2 = tree.query_selector("#b2").unwrap();
        let s1 = tree.query_selector("#s1").unwrap();

        let base = set.match_all(&tree, None);

        // 1. Toggle `.active` on #b1 -> ONLY rule 0 should re-evaluate!
        tree.set_attribute(b1, "class", "btn active");
        let batch1 = tree.take_dirty_batch();
        let r1 = set.recalc_diff(&tree, &base, &batch1, None);
        assert!(!r1.fell_back_to_full);
        assert_eq!(r1.dirty_rules, vec![0]);
        assert_eq!(
            r1.changed_rules,
            vec![RuleMatchDiff {
                rule_index: 0,
                added: vec![b1],
                removed: vec![],
            }]
        );
        assert_eq!(r1.result.matches, set.match_all(&tree, None).matches);

        // 2. Update `data-state` on #b2 -> ONLY rule 2 should re-evaluate!
        tree.set_attribute(b2, "data-state", "done");
        let batch2 = tree.take_dirty_batch();
        let r2 = set.recalc_diff(&tree, &r1.result, &batch2, None);
        assert!(!r2.fell_back_to_full);
        assert_eq!(r2.dirty_rules, vec![2]);
        assert_eq!(
            r2.changed_rules,
            vec![RuleMatchDiff {
                rule_index: 2,
                added: vec![b2],
                removed: vec![],
            }]
        );
        assert_eq!(r2.result.matches, set.match_all(&tree, None).matches);

        // 3. Add `disabled` attribute to #b1 -> ONLY form rule 4 re-evaluates!
        tree.set_attribute(b1, "disabled", "");
        let batch3 = tree.take_dirty_batch();
        let r3 = set.recalc_diff(&tree, &r2.result, &batch3, None);
        assert!(!r3.fell_back_to_full);
        assert_eq!(r3.dirty_rules, vec![4]);
        assert_eq!(
            r3.changed_rules,
            vec![RuleMatchDiff {
                rule_index: 4,
                added: vec![b1],
                removed: vec![],
            }]
        );
        assert_eq!(r3.result.matches, set.match_all(&tree, None).matches);

        // 4. Append a new `<button>` under `#s1` -> incremental child-list recalc!
        let b3 = tree.create_element("button");
        tree.append_child(s1, b3);
        let batch4 = tree.take_dirty_batch();
        let r4 = set.recalc_diff(&tree, &r3.result, &batch4, None);
        assert_eq!(r4.result.matches, set.match_all(&tree, None).matches);
        assert!(r4
            .changed_rules
            .iter()
            .any(|d| d.rule_index == 5 && d.added == vec![b3]));

        // 5. Empty batch -> O(1) no-op!
        let empty = tree.take_dirty_batch();
        assert!(empty.is_empty());
        let r5 = set.recalc_diff(&tree, &r4.result, &empty, None);
        assert_eq!(r5.dirty_rules, Vec::<usize>::new());
        assert_eq!(r5.changed_rules, Vec::<RuleMatchDiff>::new());
    }

    #[test]
    fn selector_set_recalc_diff_handles_empty_class_id_attrs_and_fieldset_legend() {
        let html = concat!(
            "<!DOCTYPE html><html><body>",
            "<div id=\"host\"></div>",
            "<fieldset id=\"fs\" disabled><input id=\"inp\" type=\"text\"></fieldset>",
            "</body></html>"
        );
        let mut tree = Tree::parse(html);
        tree.enable_dirty_tracking();

        let selectors = [
            "div[class]",     // 0
            "div[id]",        // 1
            "input:enabled",  // 2
            "input:disabled", // 3
            ".unrelated",     // 4
        ];
        let set = SelectorSet::compile(&selectors).expect("valid");
        let host = tree.query_selector("#host").unwrap();
        let fs = tree.query_selector("#fs").unwrap();
        let inp = tree.query_selector("#inp").unwrap();

        let base = set.match_all(&tree, None);
        assert_eq!(base.matches[0], Vec::<Handle>::new());
        assert_eq!(base.matches[1], vec![host]);
        assert_eq!(base.matches[2], Vec::<Handle>::new());
        assert_eq!(base.matches[3], vec![inp]);

        // Adding empty `class=""` must still invalidate `[class]` without dirtying `.unrelated`
        tree.set_attribute(host, "class", "");
        let b1 = tree.take_dirty_batch();
        assert!(!b1.is_empty());
        let r1 = set.recalc_diff(&tree, &base, &b1, None);
        assert_eq!(r1.dirty_rules, vec![0]);
        assert_eq!(r1.result.matches[0], vec![host]);
        assert_eq!(r1.result.matches, set.match_all(&tree, None).matches);

        // Removing `id` and re-adding empty `id=""` must invalidate `[id]`
        tree.remove_attribute(host, "id");
        let b2 = tree.take_dirty_batch();
        let r2 = set.recalc_diff(&tree, &r1.result, &b2, None);
        assert_eq!(r2.result.matches[1], Vec::<Handle>::new());
        assert_eq!(r2.result.matches, set.match_all(&tree, None).matches);

        tree.set_attribute(host, "id", "");
        let b3 = tree.take_dirty_batch();
        assert!(!b3.is_empty());
        let r3 = set.recalc_diff(&tree, &r2.result, &b3, None);
        assert_eq!(r3.dirty_rules, vec![1]);
        assert_eq!(r3.result.matches[1], vec![host]);
        assert_eq!(r3.result.matches, set.match_all(&tree, None).matches);

        // Inserting `<legend>` containing `<input>` as first child of `<fieldset disabled>`
        // enables the input inside `<legend>` and must dirty `:enabled`/`:disabled`.
        let legend = tree.create_element("legend");
        tree.insert_before(fs, legend, Some(inp));
        tree.append_child(legend, inp);
        let b4 = tree.take_dirty_batch();
        let r4 = set.recalc_diff(&tree, &r3.result, &b4, None);
        assert_eq!(r4.result.matches, set.match_all(&tree, None).matches);
        assert_eq!(r4.result.matches[2], vec![inp]);
        assert_eq!(r4.result.matches[3], Vec::<Handle>::new());
    }
}
