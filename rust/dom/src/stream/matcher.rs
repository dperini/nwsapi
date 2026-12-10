//! Zero-DOM streaming HTML5 CSS4 matcher backed by a top-down forward `u64`
//! NFA + zero-copy byte scanner (for descendant/child rules) and
//! `html5ever::tokenizer::TokenSink` (for sibling/structural/chunked streaming),
//! both using O(depth) memory.

use super::compiler::{
    AttrMatcher, AttrOp, Combinator, CompiledStreamSelector, StreamBranch, StreamCompound,
    StreamPseudo, StreamSelectorError,
};
use super::nfa::{count_nfa, count_nfa_total, scan_nfa_owned, scan_nfa_ref, NfaProgram};
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use rustc_hash::FxHashMap;

/// Snapshot of a matched element captured during streaming without allocating
/// a DOM tree.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamMatch {
    /// Index of the selector rule that matched.
    pub rule_index: usize,
    /// Lowercase ASCII tag name.
    pub tag: String,
    /// Optional `id` attribute value.
    pub id: Option<String>,
    /// Whitespace-split `class` tokens.
    pub classes: Vec<String>,
    /// All `(local_name, value)` attributes on the start tag.
    pub attrs: Vec<(String, String)>,
    /// 1-based nesting depth (`1` for document root element).
    pub depth: usize,
}

/// Zero-copy borrowed view of a matched element yielded by
/// [`StreamingMatcher::scan_with_ref`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StreamMatchRef<'a> {
    /// Index of the selector rule that matched.
    pub rule_index: usize,
    /// Lowercase ASCII tag name.
    pub tag: &'a str,
    /// Optional `id` attribute value.
    pub id: Option<&'a str>,
    /// Whitespace-split `class` tokens.
    pub classes: &'a [&'a str],
    /// All `(local_name, value)` attributes on the start tag.
    pub attrs: &'a [(&'a str, &'a str)],
    /// 1-based nesting depth (`1` for document root element).
    pub depth: usize,
}

impl StreamMatchRef<'_> {
    /// Materialize an owned [`StreamMatch`] from this borrowed view.
    #[must_use]
    pub fn to_owned_match(&self) -> StreamMatch {
        StreamMatch {
            rule_index: self.rule_index,
            tag: self.tag.to_owned(),
            id: self.id.map(str::to_owned),
            classes: self.classes.iter().map(|&c| c.to_owned()).collect(),
            attrs: self
                .attrs
                .iter()
                .map(|&(k, v)| (k.to_owned(), v.to_owned()))
                .collect(),
            depth: self.depth,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct ElementSummary {
    pub tag: String,
    pub id: Option<String>,
    pub classes: Vec<String>,
    pub attrs: Vec<(String, String)>,
    pub child_index: usize,
    pub type_index: usize,
    pub depth: usize,
}

#[derive(Clone, Debug)]
struct StackFrame {
    elem: ElementSummary,
    child_count: usize,
    child_type_counts: Option<FxHashMap<String, usize>>,
    /// Preceding element siblings of children under this parent (empty unless
    /// a rule uses `+` or `~`; length <= 1 when only `+` is used).
    prev_siblings: Vec<ElementSummary>,
}

#[inline]
pub(crate) fn is_void_tag(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

#[inline]
fn tag_name_lower_owned(raw: &str) -> String {
    if raw.bytes().any(|b| b.is_ascii_uppercase()) {
        raw.to_ascii_lowercase()
    } else {
        raw.to_owned()
    }
}

fn eq_str(a: &str, b: &str, ci: bool) -> bool {
    if ci {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn match_attr(elem: &ElementSummary, matcher: &AttrMatcher) -> bool {
    let Some((_, val)) = elem.attrs.iter().find(|(k, _)| k == &matcher.name) else {
        return false;
    };
    let ci = matcher.case_insensitive;
    match matcher.op {
        AttrOp::Exists => true,
        AttrOp::Equals => eq_str(val, &matcher.value, ci),
        AttrOp::Includes => {
            !matcher.value.is_empty()
                && val
                    .split_ascii_whitespace()
                    .any(|tok| eq_str(tok, &matcher.value, ci))
        }
        AttrOp::DashMatch => {
            eq_str(val, &matcher.value, ci)
                || (val.len() > matcher.value.len()
                    && val.as_bytes()[matcher.value.len()] == b'-'
                    && eq_str(&val[..matcher.value.len()], &matcher.value, ci))
        }
        AttrOp::Prefix => {
            !matcher.value.is_empty()
                && val.len() >= matcher.value.len()
                && eq_str(&val[..matcher.value.len()], &matcher.value, ci)
        }
        AttrOp::Suffix => {
            !matcher.value.is_empty()
                && val.len() >= matcher.value.len()
                && eq_str(&val[val.len() - matcher.value.len()..], &matcher.value, ci)
        }
        AttrOp::Substring => {
            if matcher.value.is_empty() {
                false
            } else if ci {
                val.to_ascii_lowercase()
                    .contains(&matcher.value.to_ascii_lowercase())
            } else {
                val.contains(&matcher.value)
            }
        }
    }
}

fn match_compound(
    elem: &ElementSummary,
    ancestors: &[StackFrame],
    siblings: &[ElementSummary],
    comp: &StreamCompound,
) -> bool {
    if let Some(ref tag) = comp.tag {
        if elem.tag != *tag {
            return false;
        }
    }
    if let Some(ref want_id) = comp.id {
        if elem.id.as_deref() != Some(want_id.as_str()) {
            return false;
        }
    }
    for cls in &comp.classes {
        if !elem.classes.iter().any(|c| c == cls) {
            return false;
        }
    }
    for attr in &comp.attrs {
        if !match_attr(elem, attr) {
            return false;
        }
    }
    for pseudo in &comp.pseudos {
        let ok = match pseudo {
            StreamPseudo::Root => elem.depth == 1,
            StreamPseudo::FirstChild => elem.child_index == 1,
            StreamPseudo::FirstOfType => elem.type_index == 1,
            StreamPseudo::NthChild(ab) => ab.matches(elem.child_index),
            StreamPseudo::NthOfType(ab) => ab.matches(elem.type_index),
            StreamPseudo::Not(branches) => !branches
                .iter()
                .any(|b| match_branch(elem, ancestors, siblings, b)),
            StreamPseudo::Is(branches) => branches
                .iter()
                .any(|b| match_branch(elem, ancestors, siblings, b)),
        };
        if !ok {
            return false;
        }
    }
    true
}

fn match_branch_at(
    elem: &ElementSummary,
    ancestors: &[StackFrame],
    siblings: &[ElementSummary],
    branch: &StreamBranch,
    step: usize,
) -> bool {
    if !match_compound(elem, ancestors, siblings, &branch.compounds[step]) {
        return false;
    }
    if step == 0 {
        return true;
    }
    let comb = branch.combinators[step - 1];
    match comb {
        Combinator::Child => {
            let Some((parent, grand_ancestors)) = ancestors.split_last() else {
                return false;
            };
            let parent_sibs = grand_ancestors
                .last()
                .map_or(&[][..], |g| g.prev_siblings.as_slice());
            match_branch_at(&parent.elem, grand_ancestors, parent_sibs, branch, step - 1)
        }
        Combinator::Descendant => {
            for idx in (0..ancestors.len()).rev() {
                let frame = &ancestors[idx];
                let grand = &ancestors[..idx];
                let sibs = grand.last().map_or(&[][..], |g| g.prev_siblings.as_slice());
                if match_branch_at(&frame.elem, grand, sibs, branch, step - 1) {
                    return true;
                }
            }
            false
        }
        Combinator::AdjacentSibling => {
            let Some((prev, earlier)) = siblings.split_last() else {
                return false;
            };
            match_branch_at(prev, ancestors, earlier, branch, step - 1)
        }
        Combinator::GeneralSibling => {
            for idx in (0..siblings.len()).rev() {
                if match_branch_at(
                    &siblings[idx],
                    ancestors,
                    &siblings[..idx],
                    branch,
                    step - 1,
                ) {
                    return true;
                }
            }
            false
        }
    }
}

fn match_branch(
    elem: &ElementSummary,
    ancestors: &[StackFrame],
    siblings: &[ElementSummary],
    branch: &StreamBranch,
) -> bool {
    match_branch_at(
        elem,
        ancestors,
        siblings,
        branch,
        branch.compounds.len() - 1,
    )
}

fn matches_compiled(
    elem: &ElementSummary,
    ancestors: &[StackFrame],
    siblings: &[ElementSummary],
    compiled: &CompiledStreamSelector,
) -> bool {
    compiled
        .branches
        .iter()
        .any(|b| match_branch(elem, ancestors, siblings, b))
}

#[derive(Clone, Copy)]
pub(crate) struct SummaryCapture {
    pub id: bool,
    pub classes: bool,
    pub attrs: bool,
}

impl SummaryCapture {
    pub const ALL: Self = Self {
        id: true,
        classes: true,
        attrs: true,
    };
}

pub(crate) fn summary_from_tag(
    tag: &Tag,
    child_index: usize,
    type_index: usize,
    depth: usize,
    capture: SummaryCapture,
) -> ElementSummary {
    let name = tag_name_lower_owned(tag.name.as_ref());
    let mut id = None;
    let mut classes = Vec::new();
    let mut attrs = if capture.attrs {
        Vec::with_capacity(tag.attrs.len())
    } else {
        Vec::new()
    };
    if capture.id || capture.classes || capture.attrs {
        for a in &tag.attrs {
            let local = a.name.local.as_ref();
            let k_is_id = local == "id" || local.eq_ignore_ascii_case("id");
            let k_is_class = !k_is_id && (local == "class" || local.eq_ignore_ascii_case("class"));
            if capture.attrs {
                let k = tag_name_lower_owned(local);
                let v = a.value.to_string();
                if capture.id && k_is_id && id.is_none() {
                    id = Some(v.clone());
                } else if capture.classes && k_is_class {
                    for tok in v.split_ascii_whitespace() {
                        classes.push(tok.to_owned());
                    }
                }
                attrs.push((k, v));
            } else if capture.id && k_is_id && id.is_none() {
                id = Some(a.value.to_string());
            } else if capture.classes && k_is_class {
                for tok in a.value.as_ref().split_ascii_whitespace() {
                    classes.push(tok.to_owned());
                }
            }
        }
    }
    ElementSummary {
        tag: name,
        id,
        classes,
        attrs,
        child_index,
        type_index,
        depth,
    }
}

struct MatchSink<'a, F> {
    rules: &'a [CompiledStreamSelector],
    keep_all_siblings: bool,
    keep_prev_sibling: bool,
    needs_type_counts: bool,
    capture: SummaryCapture,
    stack: Vec<StackFrame>,
    root_child_count: usize,
    root_type_counts: Option<FxHashMap<String, usize>>,
    root_siblings: Vec<ElementSummary>,
    on_match: F,
}

impl<F: FnMut(usize, &ElementSummary, &Tag)> MatchSink<'_, F> {
    fn handle_start_tag(&mut self, tag: &Tag) {
        let raw_name = tag.name.as_ref();
        let depth = self.stack.len() + 1;
        let (child_index, type_index) = if let Some(parent) = self.stack.last_mut() {
            parent.child_count += 1;
            let ti = if self.needs_type_counts {
                let map = parent
                    .child_type_counts
                    .get_or_insert_with(FxHashMap::default);
                if let Some(tc) = map.get_mut(raw_name) {
                    *tc += 1;
                    *tc
                } else {
                    let key = tag_name_lower_owned(raw_name);
                    let tc = map.entry(key).or_insert(0);
                    *tc += 1;
                    *tc
                }
            } else {
                0
            };
            (parent.child_count, ti)
        } else {
            self.root_child_count += 1;
            let ti = if self.needs_type_counts {
                let map = self.root_type_counts.get_or_insert_with(FxHashMap::default);
                if let Some(tc) = map.get_mut(raw_name) {
                    *tc += 1;
                    *tc
                } else {
                    let key = tag_name_lower_owned(raw_name);
                    let tc = map.entry(key).or_insert(0);
                    *tc += 1;
                    *tc
                }
            } else {
                0
            };
            (self.root_child_count, ti)
        };

        let elem = summary_from_tag(tag, child_index, type_index, depth, self.capture);
        let siblings = self
            .stack
            .last()
            .map_or(self.root_siblings.as_slice(), |p| {
                p.prev_siblings.as_slice()
            });

        for (rule_index, rule) in self.rules.iter().enumerate() {
            if matches_compiled(&elem, &self.stack, siblings, rule) {
                (self.on_match)(rule_index, &elem, tag);
            }
        }

        // Record sibling history only if any compiled selector uses `+` or `~`.
        if self.keep_all_siblings || self.keep_prev_sibling {
            let target_sibs = self
                .stack
                .last_mut()
                .map_or(&mut self.root_siblings, |p| &mut p.prev_siblings);
            if !self.keep_all_siblings {
                target_sibs.clear();
            }
            if !tag.self_closing && !is_void_tag(&elem.tag) {
                target_sibs.push(elem.clone());
            } else {
                target_sibs.push(elem);
                return;
            }
        }

        if !tag.self_closing && !is_void_tag(&elem.tag) {
            self.stack.push(StackFrame {
                elem,
                child_count: 0,
                child_type_counts: None,
                prev_siblings: Vec::new(),
            });
        }
    }

    fn handle_end_tag(&mut self, tag: &Tag) {
        let raw_name = tag.name.as_ref();
        if let Some(pos) = self
            .stack
            .iter()
            .rposition(|f| f.elem.tag.eq_ignore_ascii_case(raw_name))
        {
            self.stack.truncate(pos);
        }
    }
}

/// Zero-DOM streaming CSS4 selector matcher using O(depth) stack memory.
pub struct StreamingMatcher {
    rules: Vec<CompiledStreamSelector>,
    nfa: Option<NfaProgram>,
    keep_all_siblings: bool,
    keep_prev_sibling: bool,
    needs_type_counts: bool,
    needs_id: bool,
    needs_classes: bool,
    needs_attrs: bool,
}

impl StreamingMatcher {
    /// Compile one or more forward-matchable CSS4 selectors for streaming scans.
    ///
    /// # Errors
    /// Returns [`StreamSelectorError`] if any selector is invalid or uses a
    /// lookahead-only pseudo-class.
    pub fn compile<S: AsRef<str>>(selectors: &[S]) -> Result<Self, StreamSelectorError> {
        let mut rules = Vec::with_capacity(selectors.len());
        let mut keep_all_siblings = false;
        let mut keep_prev_sibling = false;
        let mut needs_type_counts = false;
        let mut needs_id = false;
        let mut needs_classes = false;
        let mut needs_attrs = false;
        for s in selectors {
            let compiled = CompiledStreamSelector::compile(s.as_ref())?;
            keep_all_siblings |= compiled.needs_general_sibling;
            keep_prev_sibling |= compiled.needs_adjacent_sibling;
            needs_type_counts |= compiled.needs_type_counts;
            needs_id |= compiled.needs_id;
            needs_classes |= compiled.needs_classes;
            needs_attrs |= compiled.needs_attrs;
            rules.push(compiled);
        }
        let nfa = NfaProgram::try_compile(&rules);
        Ok(Self {
            rules,
            nfa,
            keep_all_siblings,
            keep_prev_sibling,
            needs_type_counts,
            needs_id,
            needs_classes,
            needs_attrs,
        })
    }

    /// Returns `true` when this matcher uses the top-down forward `u64` NFA
    /// zero-copy byte scanner on single-buffer scans.
    #[must_use]
    pub const fn uses_nfa(&self) -> bool {
        self.nfa.is_some()
    }

    /// Scan `html` in a single streaming pass (no DOM tree allocated), invoking
    /// `on_match` for every matching element as its start tag arrives.
    pub fn scan_with(&self, html: &str, on_match: impl FnMut(StreamMatch)) {
        if let Some(ref nfa) = self.nfa {
            scan_nfa_owned(nfa, html, on_match);
            return;
        }
        self.scan_chunks(std::iter::once(html), on_match);
    }

    /// Scan `html` in a single streaming pass, yielding zero-copy borrowed
    /// [`StreamMatchRef`] views without cloning `String`/`Vec` fields on hits.
    pub fn scan_with_ref(&self, html: &str, mut on_match: impl FnMut(StreamMatchRef<'_>)) {
        if let Some(ref nfa) = self.nfa {
            scan_nfa_ref(nfa, html, on_match);
            return;
        }
        self.scan_chunks_internal(
            std::iter::once(html),
            SummaryCapture::ALL,
            |rule_index, elem, _tag| {
                let class_refs: Vec<&str> = elem.classes.iter().map(String::as_str).collect();
                let attr_refs: Vec<(&str, &str)> = elem
                    .attrs
                    .iter()
                    .map(|(k, v)| (k.as_str(), v.as_str()))
                    .collect();
                on_match(StreamMatchRef {
                    rule_index,
                    tag: elem.tag.as_str(),
                    id: elem.id.as_deref(),
                    classes: &class_refs,
                    attrs: &attr_refs,
                    depth: elem.depth,
                });
            },
        );
    }

    /// Count total matches across all compiled rules in `html` without
    /// allocating any [`StreamMatch`] snapshots or per-rule count vectors.
    #[must_use]
    pub fn count(&self, html: &str) -> usize {
        if let Some(ref nfa) = self.nfa {
            return count_nfa_total(nfa, html);
        }
        self.count_per_rule(html).into_iter().sum()
    }

    /// Count matches per compiled selector rule in `html` without allocating
    /// any [`StreamMatch`] snapshots.
    #[must_use]
    pub fn count_per_rule(&self, html: &str) -> Vec<usize> {
        let mut counts = vec![0usize; self.rules.len()];
        if let Some(ref nfa) = self.nfa {
            count_nfa(nfa, html, &mut counts);
            return counts;
        }
        let capture = SummaryCapture {
            id: self.needs_id,
            classes: self.needs_classes,
            attrs: self.needs_attrs,
        };
        self.scan_chunks_internal(std::iter::once(html), capture, |rule_index, _, _| {
            if let Some(slot) = counts.get_mut(rule_index) {
                *slot += 1;
            }
        });
        counts
    }

    /// Scan an arbitrary sequence of HTML chunks with O(depth) memory.
    pub fn scan_chunks<'a>(
        &self,
        chunks: impl IntoIterator<Item = &'a str>,
        mut on_match: impl FnMut(StreamMatch),
    ) {
        let capture = SummaryCapture {
            id: self.needs_id,
            classes: self.needs_classes,
            attrs: self.needs_attrs,
        };
        let needs_full = !capture.id || !capture.classes || !capture.attrs;
        self.scan_chunks_internal(chunks, capture, |rule_index, elem, tag| {
            if needs_full {
                let full = summary_from_tag(
                    tag,
                    elem.child_index,
                    elem.type_index,
                    elem.depth,
                    SummaryCapture::ALL,
                );
                on_match(StreamMatch {
                    rule_index,
                    tag: full.tag,
                    id: full.id,
                    classes: full.classes,
                    attrs: full.attrs,
                    depth: full.depth,
                });
            } else {
                on_match(StreamMatch {
                    rule_index,
                    tag: elem.tag.clone(),
                    id: elem.id.clone(),
                    classes: elem.classes.clone(),
                    attrs: elem.attrs.clone(),
                    depth: elem.depth,
                });
            }
        });
    }

    fn scan_chunks_internal<'a>(
        &self,
        chunks: impl IntoIterator<Item = &'a str>,
        capture: SummaryCapture,
        on_match: impl FnMut(usize, &ElementSummary, &Tag),
    ) {
        let sink = RefCellSink::new(MatchSink {
            rules: &self.rules,
            keep_all_siblings: self.keep_all_siblings,
            keep_prev_sibling: self.keep_prev_sibling,
            needs_type_counts: self.needs_type_counts,
            capture,
            stack: Vec::with_capacity(32),
            root_child_count: 0,
            root_type_counts: None,
            root_siblings: Vec::new(),
            on_match,
        });
        let tokenizer = Tokenizer::new(sink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        for chunk in chunks {
            queue.push_back(StrTendril::from(chunk));
            let _ = tokenizer.feed(&queue);
        }
        tokenizer.end();
    }

    /// Scan `html` and collect all matches into a `Vec<StreamMatch>`.
    #[must_use]
    pub fn scan(&self, html: &str) -> Vec<StreamMatch> {
        let mut out = Vec::new();
        self.scan_with(html, |m| out.push(m));
        out
    }
}

/// Interior-mutable wrapper so `html5ever`'s `&self` `TokenSink::process_token`
/// can mutate our streaming stack cleanly without `unsafe`.
struct RefCellSink<S>(std::cell::RefCell<S>);

impl<S> RefCellSink<S> {
    const fn new(inner: S) -> Self {
        Self(std::cell::RefCell::new(inner))
    }
}

impl<F: FnMut(usize, &ElementSummary, &Tag)> TokenSink for RefCellSink<MatchSink<'_, F>> {
    type Handle = ();

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        if let Token::TagToken(tag) = token {
            let mut sink = self.0.borrow_mut();
            match tag.kind {
                TagKind::StartTag => sink.handle_start_tag(&tag),
                TagKind::EndTag => sink.handle_end_tag(&tag),
            }
        }
        TokenSinkResult::Continue
    }
}

/// Helper re-export so `rewriter.rs` can share the exact same matcher logic.
pub(crate) struct StreamEngineState<'a> {
    pub rules: &'a [CompiledStreamSelector],
    pub keep_all_siblings: bool,
    pub keep_prev_sibling: bool,
    pub needs_type_counts: bool,
    stack: Vec<StackFrame>,
    root_child_count: usize,
    root_type_counts: Option<FxHashMap<String, usize>>,
    root_siblings: Vec<ElementSummary>,
}

impl<'a> StreamEngineState<'a> {
    pub fn new(
        rules: &'a [CompiledStreamSelector],
        keep_all_siblings: bool,
        keep_prev_sibling: bool,
        needs_type_counts: bool,
    ) -> Self {
        Self {
            rules,
            keep_all_siblings,
            keep_prev_sibling,
            needs_type_counts,
            stack: Vec::with_capacity(32),
            root_child_count: 0,
            root_type_counts: None,
            root_siblings: Vec::new(),
        }
    }

    /// Lightweight push used while inside a `RemoveElement` skipped subtree:
    /// maintains stack depth for matching end tags without evaluating rules or
    /// parsing attributes.
    pub fn push_skipped_start_tag(&mut self, tag: &Tag) {
        let raw_name = tag.name.as_ref();
        if tag.self_closing || is_void_tag(raw_name) {
            return;
        }
        let name = tag_name_lower_owned(raw_name);
        if is_void_tag(&name) {
            return;
        }
        let depth = self.stack.len() + 1;
        self.stack.push(StackFrame {
            elem: ElementSummary {
                tag: name,
                id: None,
                classes: Vec::new(),
                attrs: Vec::new(),
                child_index: 0,
                type_index: 0,
                depth,
            },
            child_count: 0,
            child_type_counts: None,
            prev_siblings: Vec::new(),
        });
    }

    pub fn push_start_tag(&mut self, tag: &Tag) -> (ElementSummary, Vec<usize>, bool) {
        let raw_name = tag.name.as_ref();
        let depth = self.stack.len() + 1;
        let (child_index, type_index) = if let Some(parent) = self.stack.last_mut() {
            parent.child_count += 1;
            let ti = if self.needs_type_counts {
                let map = parent
                    .child_type_counts
                    .get_or_insert_with(FxHashMap::default);
                if let Some(tc) = map.get_mut(raw_name) {
                    *tc += 1;
                    *tc
                } else {
                    let key = tag_name_lower_owned(raw_name);
                    let tc = map.entry(key).or_insert(0);
                    *tc += 1;
                    *tc
                }
            } else {
                0
            };
            (parent.child_count, ti)
        } else {
            self.root_child_count += 1;
            let ti = if self.needs_type_counts {
                let map = self.root_type_counts.get_or_insert_with(FxHashMap::default);
                if let Some(tc) = map.get_mut(raw_name) {
                    *tc += 1;
                    *tc
                } else {
                    let key = tag_name_lower_owned(raw_name);
                    let tc = map.entry(key).or_insert(0);
                    *tc += 1;
                    *tc
                }
            } else {
                0
            };
            (self.root_child_count, ti)
        };

        let elem = summary_from_tag(tag, child_index, type_index, depth, SummaryCapture::ALL);
        let siblings = self
            .stack
            .last()
            .map_or(self.root_siblings.as_slice(), |p| {
                p.prev_siblings.as_slice()
            });

        let mut matched_rules = Vec::new();
        for (idx, rule) in self.rules.iter().enumerate() {
            if matches_compiled(&elem, &self.stack, siblings, rule) {
                matched_rules.push(idx);
            }
        }

        if self.keep_all_siblings || self.keep_prev_sibling {
            let target_sibs = self
                .stack
                .last_mut()
                .map_or(&mut self.root_siblings, |p| &mut p.prev_siblings);
            if !self.keep_all_siblings {
                target_sibs.clear();
            }
            target_sibs.push(elem.clone());
        }

        let pushed = !tag.self_closing && !is_void_tag(&elem.tag);
        if pushed {
            // Only clone full attrs/classes/id into the ancestor stack if any
            // rule needs ancestor attributes/classes/id; otherwise move/clone
            // only what's needed.
            self.stack.push(StackFrame {
                elem: elem.clone(),
                child_count: 0,
                child_type_counts: None,
                prev_siblings: Vec::new(),
            });
        }
        (elem, matched_rules, pushed)
    }

    pub fn pop_end_tag(&mut self, tag: &Tag) -> usize {
        let raw_name = tag.name.as_ref();
        if let Some(pos) = self
            .stack
            .iter()
            .rposition(|f| f.elem.tag.eq_ignore_ascii_case(raw_name))
        {
            self.stack.truncate(pos);
            return pos;
        }
        self.stack.len()
    }

    pub fn depth(&self) -> usize {
        self.stack.len()
    }
}

// Keep TendrilSink imported only when used; silence unused import warning cleanly.
#[allow(dead_code)]
fn _touch_tendril_sink<T: TendrilSink<html5ever::tendril::fmt::UTF8>>() {}
