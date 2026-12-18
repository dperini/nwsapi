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
    apply_class_add, apply_class_remove, is_effective_void_or_self_closing, is_rawtext_packed,
    next_foreign_state, pack_tag_lower_u64, parse_raw_attrs, parse_raw_attrs_owned,
    should_implicitly_close, to_lower_stack, write_start_tag,
};
use crate::scanner::{ChunkHtmlSink, ChunkedHtmlScanner, RawTextTransition};
use crate::wide_nfa::{WideMask, WideNfaProgram};
use crate::RewriteAction;
use smallvec::SmallVec;
use smol_str::SmolStr;
use std::borrow::Cow;

/// Default hard cap (64 KiB) on buffered incomplete `<tag ...` bytes before
/// flushing as literal text to bound memory on adversarial/malformed streams.
pub const DEFAULT_MAX_BUFFERED_TAG_BYTES: usize = 64 * 1024;

enum ChunkedNfa {
    #[cfg(not(target_arch = "wasm32"))]
    Narrow(NfaProgram),
    Wide(WideNfaProgram),
}

impl ChunkedNfa {
    fn try_compile(selectors: &[CompiledStreamSelector]) -> Option<Self> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(nfa) = NfaProgram::try_compile(selectors) {
            return Some(Self::Narrow(nfa));
        }
        WideNfaProgram::try_compile(selectors).map(Self::Wide)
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

struct ChunkFrame {
    tag_packed: u64,
    tag_lower: Option<SmolStr>,
    child_ready: WideMask,
    desc_ready: WideMask,
    in_foreign: bool,
}

struct RewriterState {
    stack: SmallVec<[ChunkFrame; 32]>,
    skip_until_depth: Option<usize>,
    pending_appends: Vec<(usize, String)>,
}

impl RewriterState {
    fn new() -> Self {
        Self {
            stack: SmallVec::new(),
            skip_until_depth: None,
            pending_appends: Vec::new(),
        }
    }

    fn reset(&mut self) {
        self.stack.clear();
        self.skip_until_depth = None;
        self.pending_appends.clear();
    }
}

/// Chunk-resumable streaming HTML5 rewriter backed by the zero-`html5ever`
/// 64/256-state bitmask NFA and unified SIMD `ChunkedHtmlScanner`.
pub struct ChunkedRewriter {
    selectors: Vec<CompiledStreamSelector>,
    actions: Vec<RewriteAction>,
    nfa: Option<ChunkedNfa>,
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
            nfa: None,
            scanner: ChunkedHtmlScanner::new(max_buffered_tag_bytes),
            state: RewriterState::new(),
            finished: false,
        }
    }

    /// Register a forward CSS selector rule paired with a [`RewriteAction`].
    ///
    /// Automatically promotes from the 64-state [`NfaProgram`] to the 256-state
    /// [`WideNfaProgram`] when total states exceed 64.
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
        self.selectors.push(compiled);
        if let Some(nfa) = ChunkedNfa::try_compile(&self.selectors) {
            self.nfa = Some(nfa);
            self.actions.push(action);
            Ok(self)
        } else {
            self.selectors.pop();
            Err(StreamSelectorError::Unsupported(
                "selector exceeds 256-state chunked NFA budget or uses sibling/positional rules",
            ))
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
            pop_chunk_end_tag_long(&mut self.stack, raw_str.as_ref());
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
            if !top.in_foreign && should_implicitly_close(top.tag_packed, packed, raw_name) {
                self.stack.pop();
            } else {
                break;
            }
        }

        let parent_in_foreign = self.stack.last().is_some_and(|f| f.in_foreign);
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        let (parent_child, parent_desc) = self
            .stack
            .last()
            .map_or((WideMask::ZERO, WideMask::ZERO), |f| {
                (f.child_ready, f.desc_ready)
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
            let tag_lower = if packed == 0 {
                let mut lower_buf = [0u8; 32];
                Some(SmolStr::new(
                    to_lower_stack(raw_name, &mut lower_buf).as_ref(),
                ))
            } else {
                None
            };
            self.stack.push(ChunkFrame {
                tag_packed: packed,
                tag_lower,
                child_ready,
                desc_ready,
                in_foreign: child_in_foreign,
            });
            if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                let mut lower_bytes: SmallVec<[u8; 16]> =
                    SmallVec::with_capacity(raw_name_bytes.len());
                for &b in raw_name_bytes {
                    lower_bytes.push(b.to_ascii_lowercase());
                }
                let is_plaintext = lower_bytes.as_slice() == b"plaintext";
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
                pop_chunk_end_tag_long(&mut self.state.stack, raw_str.as_ref());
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
            if !top.in_foreign && should_implicitly_close(top.tag_packed, packed, raw_name) {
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

        let parent_in_foreign = self.state.stack.last().is_some_and(|f| f.in_foreign);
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
                (f.child_ready, f.desc_ready)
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
            let tag_lower = if packed == 0 {
                let mut lower_buf = [0u8; 32];
                Some(SmolStr::new(
                    to_lower_stack(raw_name, &mut lower_buf).as_ref(),
                ))
            } else {
                None
            };
            self.state.stack.push(ChunkFrame {
                tag_packed: packed,
                tag_lower,
                child_ready,
                desc_ready,
                in_foreign: child_in_foreign,
            });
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
                        let mut attrs = parse_raw_attrs_owned(attr_cow.as_ref());
                        for &rule_idx in &matched_rules {
                            match &self.actions[rule_idx] {
                                RewriteAction::AddClass(cls) => apply_class_add(&mut attrs, cls),
                                RewriteAction::RemoveClass(cls) => {
                                    apply_class_remove(&mut attrs, cls);
                                }
                                RewriteAction::SetAttr(k, v) => {
                                    let lower = k.to_ascii_lowercase();
                                    if let Some((_, existing)) =
                                        attrs.iter_mut().find(|(ek, _)| *ek == lower)
                                    {
                                        existing.clone_from(v);
                                    } else {
                                        attrs.push((lower, v.clone()));
                                    }
                                }
                                RewriteAction::RemoveAttr(k) => {
                                    let lower = k.to_ascii_lowercase();
                                    attrs.retain(|(ek, _)| *ek != lower);
                                }
                                RewriteAction::PrependInner(_)
                                | RewriteAction::AppendInner(_)
                                | RewriteAction::RemoveElement => {}
                            }
                        }
                        let mut lower_buf = [0u8; 32];
                        let tag_lower = to_lower_stack(raw_name, &mut lower_buf);
                        let mut rewritten_tag = String::with_capacity(tag_end - lt + 32);
                        write_start_tag(
                            &mut rewritten_tag,
                            tag_lower.as_ref(),
                            &attrs,
                            self_closing,
                        );
                        self.out.extend_from_slice(rewritten_tag.as_bytes());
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
            let is_plaintext = lower_bytes.as_slice() == b"plaintext";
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
    if let Some(last) = stack.last() {
        if last.tag_packed == packed {
            stack.pop();
            return;
        }
    }
    if let Some(pos) = stack.iter().rposition(|f| f.tag_packed == packed) {
        stack.truncate(pos);
    }
}

#[inline]
fn pop_chunk_end_tag_long(stack: &mut SmallVec<[ChunkFrame; 32]>, raw_name: &str) {
    if let Some(last) = stack.last() {
        if last.tag_packed == 0
            && last
                .tag_lower
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case(raw_name))
        {
            stack.pop();
            return;
        }
    }
    if let Some(pos) = stack.iter().rposition(|f| {
        f.tag_packed == 0
            && f.tag_lower
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case(raw_name))
    }) {
        stack.truncate(pos);
    }
}

#[cfg(test)]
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
    }
}
