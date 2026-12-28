//! Chunk-resumable zero-DOM streaming HTML5 rewriter (`ChunkedRewriter`).
//!
//! Designed for Edge Workers, Node `Transform` streams, and WASM `TransformStream`
//! pipelines: accepts arbitrary `&[u8]` / `&str` chunk boundaries (down to 1 byte)
//! with strictly bounded O(depth + `max_buffered_tag_bytes`) memory and zero
//! `html5ever` dependency.
//!
//! Automatically uses the 64-state [`NfaProgram`] fast path and promotes to the
//! 256-state [`WideNfaProgram`] when combined selector rules exceed 64 states.

use crate::compiler::{CompiledStreamSelector, StreamSelectorError};
#[cfg(not(target_arch = "wasm32"))]
use crate::nfa::NfaProgram;
use crate::nfa::{
    apply_class_add_cow, apply_class_remove_cow, decode_entity_cow,
    is_effective_void_or_self_closing, is_rawtext_packed, next_foreign_state, pack_tag_lower_u64,
    parse_raw_attrs, should_implicitly_close, to_lower_stack, write_start_tag_bytes,
};
use crate::scanner::{ChunkHtmlSink, ChunkedHtmlScanner, RawTextTransition};
use crate::wide_nfa::{WideMask, WideNfaProgram};
use crate::RewriteAction;
use smallvec::SmallVec;
use smol_str::SmolStr;
use std::borrow::Cow;

/// Default hard cap (64 KiB) on buffered incomplete `<tag ...` bytes before
/// flushing as literal text to bound memory on adversarial/malformed streams.
pub const DEFAULT_MAX_BUFFERED_TAG_BYTES: usize =
    crate::engine_constants::DISTILL_DEFAULT_MAX_BUFFERED_TAG_BYTES;

enum ChunkedNfa {
    #[cfg(not(target_arch = "wasm32"))]
    Narrow(Box<NfaProgram>),
    Wide(Box<WideNfaProgram>),
}

impl ChunkedNfa {
    fn try_compile(selectors: &[CompiledStreamSelector]) -> Option<Self> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(nfa) = NfaProgram::try_compile(selectors) {
            return Some(Self::Narrow(Box::new(nfa)));
        }
        WideNfaProgram::try_compile(selectors).map(|w| Self::Wide(Box::new(w)))
    }

    fn step(
        &self,
        parent_ready: (WideMask, WideMask),
        depth: usize,
        packed: u64,
        raw_name: &str,
        attr_bytes: &[u8],
        matched_rules: &mut SmallVec<[usize; 8]>,
    ) -> (WideMask, WideMask) {
        let (parent_child, parent_desc) = parent_ready;
        match self {
            #[cfg(not(target_arch = "wasm32"))]
            Self::Narrow(nfa) => {
                let p_child = parent_child.0[0];
                let p_desc = parent_desc.0[0];
                let mut active = nfa.start_any_mask | p_child | p_desc;
                if depth == 1 {
                    active |= nfa.start_root_mask;
                }
                let mut tag_buf = [0u8; 32];
                let tag_mask = nfa.tag_mask_packed(packed, raw_name, &mut tag_buf);
                let candidates = active & tag_mask;

                let matched = if candidates == 0 {
                    0
                } else if (candidates & nfa.attr_check_mask) == 0 {
                    if depth == 1 {
                        candidates
                    } else {
                        candidates & !nfa.root_check_mask
                    }
                } else {
                    let attr_cow = bytes_to_cow_str(attr_bytes);
                    let mut parsed_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
                    parse_raw_attrs(attr_cow.as_ref(), &mut parsed_attrs);
                    nfa.evaluate_candidates(candidates, depth, &parsed_attrs)
                };

                let mut hits = matched & nfa.accept_mask;
                while hits != 0 {
                    let bit = hits.trailing_zeros() as usize;
                    hits &= hits - 1;
                    let r = usize::from(nfa.accept_rule[bit]);
                    if !matched_rules.contains(&r) {
                        matched_rules.push(r);
                    }
                }

                let next_child = (matched & nfa.child_trans_mask) << 1;
                let next_desc = p_desc | ((matched & nfa.desc_trans_mask) << 1);
                (
                    WideMask([next_child, 0, 0, 0]),
                    WideMask([next_desc, 0, 0, 0]),
                )
            }
            Self::Wide(wide) => {
                let mut active = wide.start_any_mask.or(parent_child).or(parent_desc);
                if depth == 1 {
                    active = active.or(wide.start_root_mask);
                }
                let mut tag_buf = [0u8; 32];
                let tag_mask = wide.tag_mask_packed(packed, raw_name, &mut tag_buf);
                let candidates = active.and(tag_mask);

                let matched = if candidates.is_zero() {
                    WideMask::ZERO
                } else if candidates.and(wide.attr_check_mask).is_zero() {
                    if depth == 1 {
                        candidates
                    } else {
                        candidates.and_not(wide.root_check_mask)
                    }
                } else {
                    let attr_cow = bytes_to_cow_str(attr_bytes);
                    let mut parsed_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
                    parse_raw_attrs(attr_cow.as_ref(), &mut parsed_attrs);
                    wide.evaluate_candidates(candidates, depth, &parsed_attrs)
                };

                wide.collect_matched_rules(matched, matched_rules);

                let next_child = matched.and(wide.child_trans_mask).shl1();
                let next_desc = parent_desc.or(matched.and(wide.desc_trans_mask).shl1());
                (next_child, next_desc)
            }
        }
    }
}

/// Compact 32-byte stack frame for `ChunkedRewriter` / `SingleCountSink`.
/// Narrow (<= 64-state) masks live inline in `child_lo`/`desc_lo`; wide
/// (65..=256-state) masks and `> 8`-byte tag names are indexed in side tables
/// on `FrameStorage` (`u32::MAX` sentinel when absent).
#[derive(Clone, Copy)]
struct ChunkFrame {
    tag_packed: u64,
    child_lo: u64,
    desc_lo: u64,
    long_tag_idx: u32,
    wide_idx: u32,
}

const _: () = assert!(std::mem::size_of::<ChunkFrame>() == 32);

const FLAG_FOREIGN: u32 = crate::engine_constants::CHUNK_FLAG_FOREIGN;
const WIDE_IDX_MASK: u32 = crate::engine_constants::CHUNK_WIDE_IDX_MASK;
const WIDE_IDX_NONE: u32 = WIDE_IDX_MASK;

impl ChunkFrame {
    #[inline]
    const fn in_foreign(self) -> bool {
        (self.wide_idx & FLAG_FOREIGN) != 0
    }

    #[inline]
    fn masks(self, wide_masks: &[(WideMask, WideMask)]) -> (WideMask, WideMask) {
        let idx = self.wide_idx & WIDE_IDX_MASK;
        if idx == WIDE_IDX_NONE {
            (
                WideMask([self.child_lo, 0, 0, 0]),
                WideMask([self.desc_lo, 0, 0, 0]),
            )
        } else {
            wide_masks[idx as usize]
        }
    }

    #[inline]
    fn new(
        tag_packed: u64,
        long_tag_idx: u32,
        child_ready: WideMask,
        desc_ready: WideMask,
        in_foreign: bool,
        wide_masks: &mut Vec<(WideMask, WideMask)>,
    ) -> Self {
        let is_narrow = child_ready.0[1] == 0
            && child_ready.0[2] == 0
            && child_ready.0[3] == 0
            && desc_ready.0[1] == 0
            && desc_ready.0[2] == 0
            && desc_ready.0[3] == 0;
        let idx = if is_narrow {
            WIDE_IDX_NONE
        } else {
            let i = wide_masks.len() as u32;
            wide_masks.push((child_ready, desc_ready));
            i
        };
        Self {
            tag_packed,
            child_lo: child_ready.0[0],
            desc_lo: desc_ready.0[0],
            long_tag_idx,
            wide_idx: idx | if in_foreign { FLAG_FOREIGN } else { 0 },
        }
    }
}

struct RewriterState {
    stack: SmallVec<[ChunkFrame; 32]>,
    long_tags: Vec<SmolStr>,
    wide_masks: Vec<(WideMask, WideMask)>,
    skip_until_depth: Option<usize>,
    pending_appends: Vec<(usize, String)>,
}

impl RewriterState {
    fn new() -> Self {
        Self {
            stack: SmallVec::new(),
            long_tags: Vec::new(),
            wide_masks: Vec::new(),
            skip_until_depth: None,
            pending_appends: Vec::new(),
        }
    }

    fn reset(&mut self) {
        self.stack.clear();
        self.long_tags.clear();
        self.wide_masks.clear();
        self.skip_until_depth = None;
        self.pending_appends.clear();
    }
}

/// Chunk-resumable streaming HTML5 rewriter backed by the zero-`html5ever`
/// 64/256-state bitmask NFA and unified SIMD `ChunkedHtmlScanner`.
pub struct ChunkedRewriter {
    selectors: Vec<CompiledStreamSelector>,
    actions: Vec<RewriteAction>,
    total_states: usize,
    nfa: Option<ChunkedNfa>,
    nfa_dirty: bool,
    scanner: ChunkedHtmlScanner,
    state: RewriterState,
    finished: bool,
}

impl Default for ChunkedRewriter {
    fn default() -> Self {
        Self::new()
    }
}

impl ChunkedRewriter {
    /// Create a new chunked rewriter with the default 64 KiB tag-buffer cap.
    #[must_use]
    pub fn new() -> Self {
        Self::with_max_buffered_tag_bytes(DEFAULT_MAX_BUFFERED_TAG_BYTES)
    }

    /// Create a new chunked rewriter with a custom incomplete-tag buffer cap.
    #[must_use]
    pub fn with_max_buffered_tag_bytes(max_buffered_tag_bytes: usize) -> Self {
        Self {
            selectors: Vec::new(),
            actions: Vec::new(),
            total_states: 0,
            nfa: None,
            nfa_dirty: false,
            scanner: ChunkedHtmlScanner::new(max_buffered_tag_bytes),
            state: RewriterState::new(),
            finished: false,
        }
    }

    /// Register a forward CSS selector rule paired with a [`RewriteAction`].
    ///
    /// Validates eligibility and the 256-state Wide NFA budget in O(1) and
    /// compiles the combined NFA lazily on first chunk write so registering
    /// `R` rules is `O(R)` instead of `O(R²)`.
    ///
    /// # Errors
    /// Returns [`StreamSelectorError`] if the selector is invalid, requires
    /// lookahead, uses sibling/positional pseudo-classes unsupported by the
    /// NFA, or exceeds the 256-state Wide NFA budget.
    pub fn on(
        &mut self,
        selector: &str,
        action: RewriteAction,
    ) -> Result<&mut Self, StreamSelectorError> {
        let compiled = CompiledStreamSelector::compile(selector)?;
        let mut added_states = 0usize;
        let eligible = compiled.nfa_eligible
            && compiled.branches.iter().all(|b| {
                added_states += b.compounds.len();
                b.combinators.iter().all(|c| {
                    matches!(
                        c,
                        crate::compiler::Combinator::Child
                            | crate::compiler::Combinator::Descendant
                    )
                })
            });
        if !eligible
            || added_states == 0
            || self.total_states + added_states > 256
            || self.selectors.len() >= usize::from(u16::MAX)
        {
            return Err(StreamSelectorError::Unsupported(
                "selector exceeds 256-state chunked NFA budget or uses sibling/positional rules",
            ));
        }
        self.total_states += added_states;
        self.selectors.push(compiled);
        self.actions.push(action);
        self.nfa_dirty = true;
        Ok(self)
    }

    fn ensure_nfa(&mut self) {
        if self.nfa_dirty {
            self.nfa = ChunkedNfa::try_compile(&self.selectors);
            self.nfa_dirty = false;
        }
    }

    /// Reset streaming state (stack, carry buffer, pending appends) while
    /// preserving all compiled rules so the rewriter can process another document.
    pub fn reset(&mut self) {
        self.scanner.reset();
        self.state.reset();
        self.finished = false;
    }

    /// Feed a UTF-8 HTML chunk and return the rewritten output produced so far.
    #[must_use]
    pub fn write(&mut self, chunk: &str) -> String {
        let mut out = Vec::with_capacity(chunk.len() + 32);
        self.write_bytes(chunk.as_bytes(), &mut out);
        // SAFETY/FALLBACK: all split boundaries in `write_bytes` occur on ASCII
        // delimiters (`<`, `>`, `-`), so UTF-8 chunks always yield valid UTF-8.
        String::from_utf8(out)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
    }

    /// Finish the UTF-8 stream, flushing any buffered tail and EOF `AppendInner`
    /// snippets.
    #[must_use]
    pub fn finish(&mut self) -> String {
        let mut out = Vec::new();
        self.finish_bytes(&mut out);
        String::from_utf8(out)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
    }

    /// Feed an arbitrary `&[u8]` chunk (may split UTF-8 characters or HTML tags
    /// at any byte offset) and append rewritten bytes into `out`.
    pub fn write_bytes(&mut self, chunk: &[u8], out: &mut Vec<u8>) {
        if chunk.is_empty() || self.finished {
            return;
        }
        self.ensure_nfa();
        let Some(ref nfa) = self.nfa else {
            out.extend_from_slice(chunk);
            return;
        };
        let mut sink = RewriterSink {
            nfa,
            actions: &self.actions,
            state: &mut self.state,
            out,
        };
        self.scanner.write(chunk, &mut sink);
    }

    /// Signal EOF, flushing any remaining carried bytes and open `AppendInner`
    /// payloads into `out`.
    pub fn finish_bytes(&mut self, out: &mut Vec<u8>) {
        if self.finished {
            return;
        }
        self.finished = true;
        self.ensure_nfa();
        if let Some(ref nfa) = self.nfa {
            let mut sink = RewriterSink {
                nfa,
                actions: &self.actions,
                state: &mut self.state,
                out,
            };
            self.scanner.finish(&mut sink);
        }
        let limit_depth = self.state.skip_until_depth.unwrap_or(usize::MAX);
        while let Some((d, snippet)) = self.state.pending_appends.pop() {
            if d < limit_depth {
                out.extend_from_slice(snippet.as_bytes());
            }
        }
    }

    /// Count elements matching a single forward selector in `html` using the
    /// shared `ChunkedHtmlScanner` + 64/256-state NFA (avoids pulling a second
    /// HTML scanner monomorphization into standalone WASM builds).
    ///
    /// # Errors
    /// Returns [`StreamSelectorError`] if `selector` is invalid or unsupported
    /// by the streaming NFA.
    pub fn count_selector_str(selector: &str, html: &str) -> Result<usize, StreamSelectorError> {
        let compiled = CompiledStreamSelector::compile(selector)?;
        let nfa = ChunkedNfa::try_compile(&[compiled]).ok_or(StreamSelectorError::Unsupported(
            "selector exceeds 256-state chunked NFA budget or uses sibling/positional rules",
        ))?;
        let mut scanner = ChunkedHtmlScanner::new(DEFAULT_MAX_BUFFERED_TAG_BYTES);
        let mut sink = SingleCountSink {
            nfa: &nfa,
            stack: SmallVec::new(),
            long_tags: Vec::new(),
            wide_masks: Vec::new(),
            count: 0,
        };
        scanner.write(html.as_bytes(), &mut sink);
        scanner.finish(&mut sink);
        Ok(sink.count)
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    fn narrow_nfa(&self) -> Option<&NfaProgram> {
        match self.nfa.as_ref() {
            Some(ChunkedNfa::Narrow(n)) => Some(n),
            _ => None,
        }
    }
}

struct SingleCountSink<'a> {
    nfa: &'a ChunkedNfa,
    stack: SmallVec<[ChunkFrame; 32]>,
    long_tags: Vec<SmolStr>,
    wide_masks: Vec<(WideMask, WideMask)>,
    count: usize,
}

impl ChunkHtmlSink for SingleCountSink<'_> {
    #[inline]
    fn on_bytes(&mut self, _slice: &[u8], _is_data_text: bool) {}

    fn on_end_tag(&mut self, buf: &[u8], lt: usize, tag_end: usize) {
        let mut name_end = lt + 2;
        while name_end < tag_end - 1 && !buf[name_end].is_ascii_whitespace() {
            name_end += 1;
        }
        if name_end <= lt + 2 {
            return;
        }
        let raw_bytes = &buf[lt + 2..name_end];
        let packed = pack_tag_lower_u64(raw_bytes);
        if packed != 0 {
            pop_chunk_end_tag_packed(&mut self.stack, packed);
        } else {
            let raw_str = bytes_to_cow_str(raw_bytes);
            pop_chunk_end_tag_long(&mut self.stack, &self.long_tags, raw_str.as_ref());
        }
    }

    fn on_start_tag(
        &mut self,
        buf: &[u8],
        lt: usize,
        name_end: usize,
        tag_end: usize,
        self_closing: bool,
    ) -> RawTextTransition {
        let raw_name_bytes = &buf[lt + 1..name_end];
        let packed = pack_tag_lower_u64(raw_name_bytes);
        let raw_name_cow = bytes_to_cow_str(raw_name_bytes);
        let raw_name = raw_name_cow.as_ref();

        while let Some(top) = self.stack.last() {
            if !top.in_foreign() && should_implicitly_close(top.tag_packed, packed, raw_name) {
                self.stack.pop();
            } else {
                break;
            }
        }

        let parent_in_foreign = self.stack.last().is_some_and(|f| f.in_foreign());
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        let (parent_child, parent_desc) = self
            .stack
            .last()
            .map_or((WideMask::ZERO, WideMask::ZERO), |f| {
                f.masks(&self.wide_masks)
            });
        let raw_attr_end = if self_closing && tag_end >= 2 {
            tag_end - 2
        } else {
            tag_end - 1
        };
        let depth = self.stack.len() + 1;
        let mut matched_rules: SmallVec<[usize; 8]> = SmallVec::new();
        let (child_ready, desc_ready) = self.nfa.step(
            (parent_child, parent_desc),
            depth,
            packed,
            raw_name,
            &buf[name_end..raw_attr_end],
            &mut matched_rules,
        );
        if !matched_rules.is_empty() {
            self.count += 1;
        }
        if !void_or_self {
            let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            let long_tag_idx = if packed == 0 {
                let mut lower_buf = [0u8; 32];
                let idx = self.long_tags.len() as u32;
                self.long_tags.push(SmolStr::new(
                    to_lower_stack(raw_name, &mut lower_buf).as_ref(),
                ));
                idx
            } else {
                u32::MAX
            };
            self.stack.push(ChunkFrame::new(
                packed,
                long_tag_idx,
                child_ready,
                desc_ready,
                child_in_foreign,
                &mut self.wide_masks,
            ));
            if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                let mut lower_bytes: SmallVec<[u8; 16]> =
                    SmallVec::with_capacity(raw_name_bytes.len());
                for &b in raw_name_bytes {
                    lower_bytes.push(b.to_ascii_lowercase());
                }
                let is_plaintext = crate::engine_constants::is_rawtext_long(raw_name);
                return RawTextTransition::Enter {
                    tag_lower: lower_bytes,
                    is_plaintext,
                    emit_text: false,
                };
            }
        }
        RawTextTransition::None
    }
}

struct RewriterSink<'a> {
    nfa: &'a ChunkedNfa,
    actions: &'a [RewriteAction],
    state: &'a mut RewriterState,
    out: &'a mut Vec<u8>,
}

impl RewriterSink<'_> {
    #[inline]
    fn emit_raw(&mut self, slice: &[u8]) {
        if self.state.skip_until_depth.is_none() && !slice.is_empty() {
            self.out.extend_from_slice(slice);
        }
    }
}

impl ChunkHtmlSink for RewriterSink<'_> {
    #[inline]
    fn on_bytes(&mut self, slice: &[u8], _is_data_text: bool) {
        self.emit_raw(slice);
    }

    fn on_end_tag(&mut self, buf: &[u8], lt: usize, tag_end: usize) {
        let mut name_end = lt + 2;
        while name_end < tag_end - 1 && !buf[name_end].is_ascii_whitespace() {
            name_end += 1;
        }
        if name_end > lt + 2 {
            let raw_bytes = &buf[lt + 2..name_end];
            let packed = pack_tag_lower_u64(raw_bytes);
            if packed != 0 {
                pop_chunk_end_tag_packed(&mut self.state.stack, packed);
            } else {
                let raw_str = bytes_to_cow_str(raw_bytes);
                pop_chunk_end_tag_long(
                    &mut self.state.stack,
                    &self.state.long_tags,
                    raw_str.as_ref(),
                );
            }
            let new_depth = self.state.stack.len();

            if let Some(skip_depth) = self.state.skip_until_depth {
                if new_depth > skip_depth {
                    return;
                }
                self.state.skip_until_depth = None;
                if new_depth == skip_depth {
                    return;
                }
                // `new_depth < skip_depth`: end tag closed an ancestor of the
                // removed element; fall through to flush ancestor appends + end tag.
            }

            while let Some(&(d, _)) = self.state.pending_appends.last() {
                if d >= new_depth {
                    if let Some((_, snippet)) = self.state.pending_appends.pop() {
                        self.out.extend_from_slice(snippet.as_bytes());
                    }
                } else {
                    break;
                }
            }
            self.out.extend_from_slice(&buf[lt..tag_end]);
        } else {
            self.emit_raw(&buf[lt..tag_end]);
        }
    }

    fn on_start_tag(
        &mut self,
        buf: &[u8],
        lt: usize,
        name_end: usize,
        tag_end: usize,
        self_closing: bool,
    ) -> RawTextTransition {
        let raw_name_bytes = &buf[lt + 1..name_end];
        let packed = pack_tag_lower_u64(raw_name_bytes);
        let raw_name_cow = bytes_to_cow_str(raw_name_bytes);
        let raw_name = raw_name_cow.as_ref();

        // WHATWG §13.2.6.4 implicit end-tag closing before opening this start tag.
        while let Some(top) = self.state.stack.last() {
            if !top.in_foreign() && should_implicitly_close(top.tag_packed, packed, raw_name) {
                self.state.stack.pop();
                let new_depth = self.state.stack.len();
                if let Some(skip_depth) = self.state.skip_until_depth {
                    if new_depth <= skip_depth {
                        self.state.skip_until_depth = None;
                    }
                } else {
                    while let Some(&(d, _)) = self.state.pending_appends.last() {
                        if d >= new_depth {
                            if let Some((_, snippet)) = self.state.pending_appends.pop() {
                                self.out.extend_from_slice(snippet.as_bytes());
                            }
                        } else {
                            break;
                        }
                    }
                }
            } else {
                break;
            }
        }

        let parent_in_foreign = self.state.stack.last().is_some_and(|f| f.in_foreign());
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        let raw_attr_end = if self_closing && tag_end >= 2 {
            tag_end - 2
        } else {
            tag_end - 1
        };
        let attr_bytes = &buf[name_end..raw_attr_end];
        let depth = self.state.stack.len() + 1;

        let (parent_child, parent_desc) = self
            .state
            .stack
            .last()
            .map_or((WideMask::ZERO, WideMask::ZERO), |f| {
                f.masks(&self.state.wide_masks)
            });
        let mut matched_rules: SmallVec<[usize; 8]> = SmallVec::new();
        let (child_ready, desc_ready) = self.nfa.step(
            (parent_child, parent_desc),
            depth,
            packed,
            raw_name,
            attr_bytes,
            &mut matched_rules,
        );

        let prev_depth = self.state.stack.len();
        if !void_or_self {
            let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            let long_tag_idx = if packed == 0 {
                let mut lower_buf = [0u8; 32];
                let idx = self.state.long_tags.len() as u32;
                self.state.long_tags.push(SmolStr::new(
                    to_lower_stack(raw_name, &mut lower_buf).as_ref(),
                ));
                idx
            } else {
                u32::MAX
            };
            self.state.stack.push(ChunkFrame::new(
                packed,
                long_tag_idx,
                child_ready,
                desc_ready,
                child_in_foreign,
                &mut self.state.wide_masks,
            ));
        }

        if self.state.skip_until_depth.is_none() {
            if matched_rules.is_empty() {
                self.out.extend_from_slice(&buf[lt..tag_end]);
            } else {
                let mut remove_el = false;
                let mut needs_attr_rewrite = false;
                let mut prepends: SmallVec<[&str; 4]> = SmallVec::new();
                let mut appends: SmallVec<[&str; 4]> = SmallVec::new();

                for &rule_idx in &matched_rules {
                    match &self.actions[rule_idx] {
                        RewriteAction::RemoveElement => remove_el = true,
                        RewriteAction::PrependInner(s) => prepends.push(s.as_str()),
                        RewriteAction::AppendInner(s) => appends.push(s.as_str()),
                        RewriteAction::AddClass(_)
                        | RewriteAction::RemoveClass(_)
                        | RewriteAction::SetAttr(_, _)
                        | RewriteAction::RemoveAttr(_) => needs_attr_rewrite = true,
                    }
                }

                if remove_el {
                    if !void_or_self {
                        self.state.skip_until_depth = Some(prev_depth);
                    }
                } else {
                    if needs_attr_rewrite {
                        let attr_cow = bytes_to_cow_str(attr_bytes);
                        let mut raw_parsed: SmallVec<[(&str, &str); 16]> = SmallVec::new();
                        parse_raw_attrs(attr_cow.as_ref(), &mut raw_parsed);
                        let mut attrs: SmallVec<[(Cow<'_, str>, Cow<'_, str>); 16]> =
                            SmallVec::with_capacity(raw_parsed.len() + 2);
                        for (k, v) in raw_parsed {
                            let k_cow = if k.bytes().any(|b| b.is_ascii_uppercase()) {
                                Cow::Owned(k.to_ascii_lowercase())
                            } else {
                                Cow::Borrowed(k)
                            };
                            attrs.push((k_cow, decode_entity_cow(v)));
                        }
                        for &rule_idx in &matched_rules {
                            match &self.actions[rule_idx] {
                                RewriteAction::AddClass(cls) => {
                                    apply_class_add_cow(&mut attrs, cls.as_str());
                                }
                                RewriteAction::RemoveClass(cls) => {
                                    apply_class_remove_cow(&mut attrs, cls.as_str());
                                }
                                RewriteAction::SetAttr(k, v) => {
                                    let k_lower: Cow<'_, str> =
                                        if k.bytes().any(|b| b.is_ascii_uppercase()) {
                                            Cow::Owned(k.to_ascii_lowercase())
                                        } else {
                                            Cow::Borrowed(k.as_str())
                                        };
                                    if let Some((_, existing)) = attrs
                                        .iter_mut()
                                        .find(|(ek, _)| ek.as_ref() == k_lower.as_ref())
                                    {
                                        *existing = Cow::Borrowed(v.as_str());
                                    } else {
                                        attrs.push((k_lower, Cow::Borrowed(v.as_str())));
                                    }
                                }
                                RewriteAction::RemoveAttr(k) => {
                                    attrs.retain(|(ek, _)| !ek.eq_ignore_ascii_case(k.as_str()));
                                }
                                RewriteAction::PrependInner(_)
                                | RewriteAction::AppendInner(_)
                                | RewriteAction::RemoveElement => {}
                            }
                        }
                        let mut lower_buf = [0u8; 32];
                        let tag_lower = to_lower_stack(raw_name, &mut lower_buf);
                        write_start_tag_bytes(self.out, tag_lower.as_ref(), &attrs, self_closing);
                    } else {
                        self.out.extend_from_slice(&buf[lt..tag_end]);
                    }

                    for snippet in prepends {
                        self.out.extend_from_slice(snippet.as_bytes());
                    }
                    if !void_or_self && !appends.is_empty() {
                        self.state
                            .pending_appends
                            .push((prev_depth, appends.concat()));
                    }
                }
            }
        }

        if !void_or_self && !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
            let mut lower_bytes: SmallVec<[u8; 16]> = SmallVec::with_capacity(raw_name_bytes.len());
            for &b in raw_name_bytes {
                lower_bytes.push(b.to_ascii_lowercase());
            }
            let is_plaintext = crate::engine_constants::is_rawtext_long(raw_name);
            return RawTextTransition::Enter {
                tag_lower: lower_bytes,
                is_plaintext,
                emit_text: false,
            };
        }
        RawTextTransition::None
    }
}

#[inline]
fn bytes_to_cow_str(bytes: &[u8]) -> Cow<'_, str> {
    match std::str::from_utf8(bytes) {
        Ok(s) => Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(bytes),
    }
}

#[inline]
fn pop_chunk_end_tag_packed(stack: &mut SmallVec<[ChunkFrame; 32]>, packed: u64) {
    if stack.last().is_some_and(|last| last.tag_packed == packed) {
        stack.pop();
        return;
    }
    if let Some(pos) = stack.iter().rposition(|f| f.tag_packed == packed) {
        stack.truncate(pos);
    }
}

#[inline]
fn pop_chunk_end_tag_long(
    stack: &mut SmallVec<[ChunkFrame; 32]>,
    long_tags: &[SmolStr],
    raw_name: &str,
) {
    if let Some(last) = stack.last() {
        if last.tag_packed == 0
            && last.long_tag_idx != u32::MAX
            && long_tags
                .get(last.long_tag_idx as usize)
                .is_some_and(|s| s.eq_ignore_ascii_case(raw_name))
        {
            stack.pop();
            return;
        }
    }
    if let Some(pos) = stack.iter().rposition(|f| {
        f.tag_packed == 0
            && f.long_tag_idx != u32::MAX
            && long_tags
                .get(f.long_tag_idx as usize)
                .is_some_and(|s| s.eq_ignore_ascii_case(raw_name))
    }) {
        stack.truncate(pos);
    }
}

#[cfg(test)]
#[allow(clippy::all, clippy::pedantic)]
mod tests {
    use super::*;
    use crate::nfa::rewrite_nfa_single_pass;

    fn run_chunked(rw: &mut ChunkedRewriter, html: &str, chunk_size: usize) -> String {
        rw.reset();
        let mut out = Vec::with_capacity(html.len() + 64);
        for chunk in html.as_bytes().chunks(chunk_size) {
            rw.write_bytes(chunk, &mut out);
        }
        rw.finish_bytes(&mut out);
        String::from_utf8(out).expect("valid utf-8 output")
    }

    #[test]
    fn chunked_rewriter_matches_single_pass_across_all_chunk_sizes() {
        let html = concat!(
            "<!DOCTYPE html><html><body>",
            "<!--><main id=\"app\">",
            "<script>const x = '<a class=\"ext\" href=\"/fake\">no</a>';</script>",
            "<h1>Café 🚀</h1>",
            "<div class=\"ad\"><p>Remove me</p></div>",
            "<a class=\"ext\" href=\"https://a.test\" data-x=\"1>2\">Link</a>",
            "<button class=\"cta\">Go</button>",
            "<div /><span class=\"in-div\">Keep</span></div>",
            "<svg><path d=\"M0 0\" /><rect class=\"shape\" /></svg>",
            "<p>First<p>Second",
            "</main></body></html>"
        );

        let mut rw = ChunkedRewriter::new();
        rw.on(
            "a.ext",
            RewriteAction::SetAttr("rel".to_owned(), "noopener".to_owned()),
        )
        .unwrap()
        .on("button.cta", RewriteAction::AddClass("tracked".to_owned()))
        .unwrap()
        .on("div.ad", RewriteAction::RemoveElement)
        .unwrap()
        .on(
            "main > h1",
            RewriteAction::AppendInner("<span>!</span>".to_owned()),
        )
        .unwrap()
        .on(
            "div > span.in-div",
            RewriteAction::AddClass("ok".to_owned()),
        )
        .unwrap()
        .on(
            "svg > rect.shape",
            RewriteAction::SetAttr("fill".to_owned(), "red".to_owned()),
        )
        .unwrap()
        .on("p", RewriteAction::AppendInner("[P]".to_owned()))
        .unwrap();

        rw.ensure_nfa();
        let expected = rewrite_nfa_single_pass(rw.narrow_nfa().unwrap(), &rw.actions, html);
        assert!(expected.contains("<h1>Café 🚀<span>!</span></h1>"));
        assert!(!expected.contains("Remove me"));
        assert!(expected.contains(r#"rel="noopener""#));
        assert!(expected.contains(r#"class="cta tracked""#));
        assert!(expected.contains(r#"class="in-div ok""#));
        assert!(expected.contains(r#"fill="red""#));
        assert!(expected.contains("<p>First[P]<p>Second[P]"));
        assert!(expected.contains(r#"const x = '<a class="ext" href="/fake">no</a>';"#));

        for chunk_size in [1, 2, 3, 5, 7, 13, 19, 64, html.len()] {
            let actual = run_chunked(&mut rw, html, chunk_size);
            assert_eq!(
                actual, expected,
                "chunked rewriter mismatch at chunk_size={chunk_size}"
            );
        }
    }

    #[test]
    fn chunked_rewriter_flushes_pending_appends_at_eof() {
        let mut rw = ChunkedRewriter::new();
        rw.on("main", RewriteAction::AppendInner("[MAIN]".to_owned()))
            .unwrap()
            .on("p", RewriteAction::AppendInner("[P]".to_owned()))
            .unwrap();
        let html = "<main><p>hello<p>world";
        for chunk_size in [1, 4, 9, html.len()] {
            assert_eq!(
                run_chunked(&mut rw, html, chunk_size),
                "<main><p>hello[P]<p>world[P][MAIN]",
                "EOF pending_appends mismatch at chunk_size={chunk_size}"
            );
        }
    }

    #[test]
    fn chunked_rewriter_enforces_max_buffered_tag_bytes_cap() {
        let mut rw = ChunkedRewriter::with_max_buffered_tag_bytes(32);
        rw.on("span", RewriteAction::AddClass("hit".to_owned()))
            .unwrap();
        let huge_unclosed = format!("<div data-a=\"{}\"><span>ok</span>", "x".repeat(128));
        let mut out = String::new();
        for chunk in huge_unclosed.as_bytes().chunks(16) {
            out.push_str(&rw.write(std::str::from_utf8(chunk).unwrap()));
        }
        out.push_str(&rw.finish());
        assert!(out.contains("<span class=\"hit\">ok</span>"));
        assert!(rw.scanner.carry_len() <= 32);
    }

    #[test]
    fn chunked_rewriter_preserves_ancestor_close_and_nested_foreign_svg_across_chunks() {
        let mut rw = ChunkedRewriter::new();
        rw.on("div.outer", RewriteAction::AppendInner("[END]".to_owned()))
            .unwrap()
            .on("span.ad", RewriteAction::RemoveElement)
            .unwrap()
            .on(
                "svg > rect.nested",
                RewriteAction::SetAttr("fill".to_owned(), "blue".to_owned()),
            )
            .unwrap()
            .on(
                "svg > title > b.t",
                RewriteAction::AddClass("hit".to_owned()),
            )
            .unwrap();
        let html = concat!(
            r#"<div class="outer"><span class="ad">gone</div>"#,
            r#"<svg><title><b class="t">x</b></title><foreignObject><svg><path /><rect class="nested" /></svg></foreignObject></svg>"#
        );
        rw.ensure_nfa();
        let expected = rewrite_nfa_single_pass(rw.narrow_nfa().unwrap(), &rw.actions, html);
        assert!(expected.starts_with(r#"<div class="outer">[END]</div>"#));
        assert!(expected.contains(r#"class="t hit""#));
        assert!(expected.contains(r#"fill="blue""#));
        for chunk_size in [1, 3, 7, 17, html.len()] {
            assert_eq!(
                run_chunked(&mut rw, html, chunk_size),
                expected,
                "mismatch at chunk_size={chunk_size}"
            );
        }
    }

    #[test]
    fn chunked_rewriter_handles_utf8_attrs_tailwind_escapes_multi_id_and_bang_comment() {
        let html = concat!(
            r#"<!-- hidden --!><div class="sm:flex w-1/2" data-label="café">ok</div>"#,
            r#"<div id="b">nope</div>"#,
            r#"<span data-label="CAFé">ci</span>"#,
            r#"<span data-label="CAFÉ">no-unicode-fold</span>"#
        );
        let mut rw = ChunkedRewriter::new();
        rw.on(
            r#".sm\:flex.w-1\/2[data-label="café"]"#,
            RewriteAction::AddClass("matched".to_owned()),
        )
        .unwrap()
        .on("#a#b", RewriteAction::AddClass("impossible".to_owned()))
        .unwrap()
        .on(
            r#"span[data-label="café" i]"#,
            RewriteAction::AddClass("ci-hit".to_owned()),
        )
        .unwrap();

        rw.ensure_nfa();
        let expected = rewrite_nfa_single_pass(rw.narrow_nfa().unwrap(), &rw.actions, html);
        assert!(expected.contains(r#"class="sm:flex w-1/2 matched""#));
        assert!(!expected.contains("impossible"));
        assert!(expected.contains(r#"<span data-label="CAFé" class="ci-hit">ci</span>"#));
        assert!(expected.contains(r#"<span data-label="CAFÉ">no-unicode-fold</span>"#));

        for chunk_size in [1, 2, 3, 5, html.len()] {
            assert_eq!(
                run_chunked(&mut rw, html, chunk_size),
                expected,
                "bang-comment/utf8/tailwind mismatch at chunk_size={chunk_size}"
            );
        }
    }

    #[test]
    fn chunked_rewriter_auto_promotes_to_256_state_wide_nfa() {
        use std::fmt::Write as _;
        let mut rw = ChunkedRewriter::new();
        let mut html = String::from("<main>");
        // Register 75 distinct rules (exceeds 64-state narrow NFA, fits in 256-state WideNfaProgram)
        for i in 0..75usize {
            let sel = format!("div.r{i}");
            let cls = format!("hit{i}");
            rw.on(&sel, RewriteAction::AddClass(cls)).unwrap();
            if i == 0 || i == 63 || i == 64 || i == 74 {
                let _ = write!(html, r#"<div class="r{i}">item</div>"#);
            }
        }
        html.push_str("</main>");
        rw.ensure_nfa();
        assert!(matches!(rw.nfa, Some(ChunkedNfa::Wide(_))));

        for chunk_size in [1, 7, 31, html.len()] {
            let out = run_chunked(&mut rw, &html, chunk_size);
            assert!(out.contains(r#"class="r0 hit0""#), "missing r0");
            assert!(out.contains(r#"class="r63 hit63""#), "missing r63");
            assert!(out.contains(r#"class="r64 hit64""#), "missing r64");
            assert!(out.contains(r#"class="r74 hit74""#), "missing r74");
        }
    }

    #[test]
    fn wide_nfa_256_state_boundary_and_compiler_edge_cases() {
        // 256 states accepted; 257th cleanly rejected.
        let mut rw = ChunkedRewriter::new();
        for i in 0..256usize {
            rw.on(
                &format!("div.s{i}"),
                RewriteAction::AddClass("ok".to_owned()),
            )
            .expect("up to 256 states must succeed");
        }
        assert!(rw
            .on("div.s256", RewriteAction::AddClass("overflow".to_owned()))
            .is_err());

        // count_selector_str also supports >64 states via WideNfaProgram
        let wide_sel: String = (0..70)
            .map(|i| format!("span.k{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let html = r#"<span class="k0"></span><span class="k64"></span><span class="k69"></span>"#;
        assert_eq!(
            ChunkedRewriter::count_selector_str(&wide_sel, html).unwrap(),
            3
        );

        // Compiler rejects malformed `[a=]`, `[a="b" bogus]`, `div*`, and handles `\é` safely
        assert!(CompiledStreamSelector::compile("[a=]").is_err());
        assert!(CompiledStreamSelector::compile(r#"[a="b" bogus]"#).is_err());
        assert!(CompiledStreamSelector::compile("div*").is_err());
        assert!(CompiledStreamSelector::compile(r#"[a="\é"], div"#).is_ok());

        // HTML5 edge comments across 1-byte chunk splits (`<!--!>` stays open; `<!----!>` closes)
        let comment_html =
            r#"<!--!><div class="inside"></div>--!><!----!><!---><!--><div class="live"></div>"#;
        let mut rw2 = ChunkedRewriter::new();
        rw2.on("div", RewriteAction::AddClass("hit".to_owned()))
            .unwrap();
        for cs in [1, 2, 3, comment_html.len()] {
            let out = run_chunked(&mut rw2, comment_html, cs);
            assert!(
                out.contains(r#"<div class="inside"></div>"#),
                "<!--!> must not close comment (chunk_size={cs})"
            );
            assert!(
                out.contains(r#"<div class="live hit"></div>"#),
                "live div after comments must match (chunk_size={cs})"
            );
        }

        // Empty default, invalid UTF-8 bytes, long custom tags, skipped rawtext inside RemoveElement,
        // scanner EOF carry/comment/rawtext edges, and wide NFA :root.
        let mut empty = ChunkedRewriter::default();
        assert_eq!(empty.write(""), "");
        assert_eq!(empty.write("<div>hi</div>"), "<div>hi</div>");
        assert_eq!(empty.finish(), "");

        let mut rw_long = ChunkedRewriter::new();
        rw_long
            .on(
                "custom-very-long-element-name > span",
                RewriteAction::AddClass("x".to_owned()),
            )
            .unwrap();
        let out_long = format!(
            "{}{}",
            rw_long.write("<custom-very-long-element-name><span>a</span></custom-very-long-element-name><custom-very-long-element-name><span>b</span>"),
            rw_long.finish()
        );
        assert!(out_long.contains(r#"class="x""#));

        let mut rw_bytes = ChunkedRewriter::new();
        rw_bytes
            .on("div.drop", RewriteAction::RemoveElement)
            .unwrap()
            .on(
                "br",
                RewriteAction::SetAttr("data-x".to_owned(), "1".to_owned()),
            )
            .unwrap();
        let mut out_buf = Vec::new();
        rw_bytes.write_bytes(b"", &mut out_buf);
        rw_bytes.write_bytes(
            b"\xff<div class=\"drop\"><script>var a=1;</script><style>a{}</style><span>x</span></div><br/><!-- a--b --><script>x</script ><script>y</script/>",
            &mut out_buf,
        );
        rw_bytes.write_bytes(b"<div a=\"unclosed\xfe", &mut out_buf);
        rw_bytes.finish_bytes(&mut out_buf);
        assert!(String::from_utf8_lossy(&out_buf).contains("data-x=\"1\""));

        let mut rw_pt = ChunkedRewriter::new();
        rw_pt.on("div.drop", RewriteAction::RemoveElement).unwrap();
        let mut pt_buf = Vec::new();
        rw_pt.write_bytes(b"<div class=\"drop\"><plaintext>ignored</div>", &mut pt_buf);
        rw_pt.finish_bytes(&mut pt_buf);

        for eof_doc in [
            "<p>ok</p><!-- unclosed comment",
            "<p>ok</p><script>unclosed</scr",
            "<p>ok</p><title>unclosed</titlex>",
            "<p>ok</p><div a=\"1\"",
        ] {
            let mut rw_eof = ChunkedRewriter::new();
            rw_eof
                .on("p", RewriteAction::AddClass("a".to_owned()))
                .unwrap();
            let mut b = Vec::new();
            for ch in eof_doc.as_bytes().chunks(3) {
                rw_eof.write_bytes(ch, &mut b);
            }
            rw_eof.finish_bytes(&mut b);
            assert!(String::from_utf8_lossy(&b).contains(r#"class="a""#));
        }

        let mut wide = ChunkedRewriter::new();
        wide.on(":root", RewriteAction::AddClass("root-hit".to_owned()))
            .unwrap();
        for i in 0..65 {
            wide.on(
                &format!("x-tag-{i}"),
                RewriteAction::AddClass("w".to_owned()),
            )
            .unwrap();
        }
        let res = run_chunked(
            &mut wide,
            "<html><body><x-tag-0></x-tag-0></body></html>",
            7,
        );
        assert!(res.contains(r#"class="root-hit""#));
        assert!(res.contains(r#"class="w""#));

        let mut rw_utf1 = ChunkedRewriter::new();
        rw_utf1
            .on("p", RewriteAction::AppendInner("!".to_owned()))
            .unwrap();
        let mut tmp1 = Vec::new();
        rw_utf1.write_bytes(b"<div a=\"\xff", &mut tmp1);
        let w_lossy = rw_utf1.write("\"><p>ok</p>");
        assert!(w_lossy.contains('\u{FFFD}'));
        let _ = rw_utf1.finish();

        let mut rw_utf2 = ChunkedRewriter::new();
        rw_utf2
            .on("p", RewriteAction::AppendInner("!".to_owned()))
            .unwrap();
        let mut tmp2 = Vec::new();
        rw_utf2.write_bytes(b"<div a=\"\xff", &mut tmp2);
        let f_lossy = rw_utf2.finish();
        assert!(f_lossy.contains('\u{FFFD}'));

        let mut rw_lossy = ChunkedRewriter::new();
        rw_lossy
            .on("section.rm", RewriteAction::RemoveElement)
            .unwrap()
            .on("p", RewriteAction::AddClass("hit".to_owned()))
            .unwrap();
        let mut raw_out = Vec::new();
        rw_lossy.write_bytes(
            b"<section class=\"rm\"><script>if(a<b){}</script><p>inside</p></section><custom-very-long-outer><custom-very-long-inner><span>hi</span></custom-very-long-outer><p>after</p><script>var z=1;</script><plaintext>tail",
            &mut raw_out,
        );
        rw_lossy.finish_bytes(&mut raw_out);
        assert!(String::from_utf8_lossy(&raw_out).contains("<p class=\"hit\">after</p>"));

        let mut rw_raw = ChunkedRewriter::new();
        rw_raw
            .on("p", RewriteAction::AddClass("x".to_owned()))
            .unwrap();
        let raw_res = run_chunked(
            &mut rw_raw,
            "<style>p{}</style><script>1<2</script><p>hi</p><plaintext><p>no</p>",
            1,
        );
        assert!(raw_res.contains("<p class=\"x\">hi</p>"));

        let mut rw_dup = ChunkedRewriter::new();
        rw_dup
            .on("p.rm", RewriteAction::RemoveElement)
            .unwrap()
            .on("img.rm", RewriteAction::RemoveElement)
            .unwrap()
            .on("div", RewriteAction::AppendInner("[D]".to_owned()))
            .unwrap()
            .on("span", RewriteAction::AppendInner("[S]".to_owned()))
            .unwrap();
        let mut out_dup = Vec::new();
        rw_dup.write_bytes(
            b"<div class=\"x\"><span>hi</span></><p class=\"rm\"><style>a{}</style><br/>dropped<p>kept<img class=\"rm\" src=\"a\"/></div>",
            &mut out_dup,
        );
        rw_dup.finish_bytes(&mut out_dup);
        rw_dup.finish_bytes(&mut out_dup);
        let dup_s = String::from_utf8(out_dup).unwrap();
        assert!(dup_s.contains("kept"));
        assert!(!dup_s.contains("dropped"));
        assert!(dup_s.contains("[S]</span>"));
        assert!(dup_s.contains("[D]</div>"));

        let mut rw_wide = ChunkedRewriter::new();
        for i in 0..70 {
            rw_wide
                .on(
                    &format!("div.w{i}"),
                    RewriteAction::AddClass("hit".to_owned()),
                )
                .unwrap();
        }
        rw_wide
            .on(
                "custom-long-tag > div.w0",
                RewriteAction::PrependInner("<i>pre</i>".to_owned()),
            )
            .unwrap()
            .on(
                "div.w0",
                RewriteAction::SetAttr("DATA-UP".to_owned(), "1".to_owned()),
            )
            .unwrap()
            .on(
                "div.w0",
                RewriteAction::SetAttr("data-up".to_owned(), "2".to_owned()),
            )
            .unwrap()
            .on("div.w0", RewriteAction::RemoveAttr("data-drop".to_owned()))
            .unwrap()
            .on("span.drop-wide", RewriteAction::RemoveElement)
            .unwrap();
        rw_wide.ensure_nfa();
        assert!(rw_wide.narrow_nfa().is_none());
        let wide_out = run_chunked(
            &mut rw_wide,
            r#"<custom-long-tag><div class="w0" DATA-EXIST="1" data-up="old" data-drop="x">body<span class="drop-wide">no</span></div></custom-long-tag>"#,
            11,
        );
        assert!(wide_out.contains("<i>pre</i>"));
        assert!(wide_out.contains(r#"data-up="2""#));
        assert!(!wide_out.contains("data-drop"));
        assert!(!wide_out.contains("drop-wide"));
        // Exercise invalid UTF-8 byte fallback in bytes_to_cow_str.
        rw_wide.reset();
        let mut bad_out = Vec::new();
        rw_wide.write_bytes(
            b"<custom-long-\xff><div class=\"w0\">\xff</div></custom-long-\xff>",
            &mut bad_out,
        );
        rw_wide.finish_bytes(&mut bad_out);
        assert_ne!(bad_out, [] as [u8; 0]);

        let c1 = ChunkedRewriter::count_selector_str(
            "p, svg > rect",
            "<p>1</p></><svg><rect /></svg><script><p>no</p></script><plaintext><p>no2</p>",
        )
        .unwrap();
        assert_eq!(c1, 2);

        let mut rw_rc = ChunkedRewriter::new();
        rw_rc
            .on("div.k", RewriteAction::RemoveClass("k".to_owned()))
            .unwrap();
        let rc_res = run_chunked(
            &mut rw_rc,
            r#"<custom-long-tag><div class="k">1</div><div class="a k b">2</div></custom-long-tag>"#,
            7,
        );
        assert!(rc_res.contains("<div>1</div>"));
        assert!(rc_res.contains(r#"class="a b""#));
    }

    #[test]
    fn cov_w17_chunked_clusters() {
        let mut rw = ChunkedRewriter::new();
        rw.on("div", RewriteAction::AppendInner("<i>end</i>".to_owned()))
            .unwrap()
            .on("span.rm", RewriteAction::RemoveElement)
            .unwrap();
        let out = run_chunked(
            &mut rw,
            "<custom-long-tag><p><div><span class=\"rm\">x</span></div></custom-long-tag><div>unclosed",
            5,
        );
        assert!(out.contains("<i>end</i>"));
        assert!(!out.contains("class=\"rm\""));

        let c =
            ChunkedRewriter::count_selector_str("div, div.a", "<div class=\"a\">1</div>").unwrap();
        assert_eq!(c, 1);
    }

    #[test]
    fn cov_w19_8_chunked_gaps() {
        let mut rw = ChunkedRewriter::new();
        rw.on("div", RewriteAction::AppendInner("<i>end</i>".to_owned()))
            .unwrap()
            .on("span.rm", RewriteAction::RemoveElement)
            .unwrap();
        let out = run_chunked(
            &mut rw,
            "<custom-long-tag><p><div><span class=\"rm\">x</span></div></custom-long-tag><div>unclosed",
            3,
        );
        assert!(out.contains("<i>end</i>"));
        assert!(!out.contains("class=\"rm\""));
    }
}
