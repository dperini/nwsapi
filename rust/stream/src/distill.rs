//! Zero-DOM streaming AI-agent distiller (`StreamingDistiller`, Moonshot 2 MVP).
//!
//! Extracts interactive elements and semantic landmarks directly from `&[u8]` /
//! `&str` HTML chunks in O(depth) memory with hidden-subtree pruning, bounded
//! text collapsing, zero-lookahead unique CSS selector synthesis, and early
//! abort at `max_elements`.

use crate::chunked::DEFAULT_MAX_BUFFERED_TAG_BYTES;
use crate::nfa::{
    decode_entity_cow, is_effective_void_or_self_closing, is_rawtext_packed, next_foreign_state,
    pack_tag_const, pack_tag_lower_u64, parse_raw_attrs, should_implicitly_close, to_lower_stack,
};
use crate::scanner::{ChunkHtmlSink, ChunkedHtmlScanner, RawTextTransition};
use smallvec::SmallVec;
use smol_str::SmolStr;
use std::borrow::Cow;

/// Lightweight open-addressed FNV-1a string set (zero `hashbrown` dependency,
/// keeping `nwsapi-stream-wasm` compact without sacrificing O(1) lookups).
#[derive(Default)]
struct CompactStringSet {
    slots: Vec<Option<String>>,
    len: usize,
}

impl CompactStringSet {
    #[inline]
    fn hash_str(s: &str) -> usize {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for &b in s.as_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        h as usize
    }

    fn grow(&mut self) {
        let new_cap = (self.slots.len() * 2).max(16);
        let mask = new_cap - 1;
        let mut next: Vec<Option<String>> = vec![None; new_cap];
        for entry in self.slots.drain(..).flatten() {
            let mut idx = Self::hash_str(&entry) & mask;
            while next[idx].is_some() {
                idx = (idx + 1) & mask;
            }
            next[idx] = Some(entry);
        }
        self.slots = next;
    }

    fn insert(&mut self, value: String) -> bool {
        if self.len * 2 >= self.slots.len() {
            self.grow();
        }
        let mask = self.slots.len() - 1;
        let mut idx = Self::hash_str(&value) & mask;
        loop {
            match &self.slots[idx] {
                Some(existing) if existing == &value => return false,
                Some(_) => idx = (idx + 1) & mask,
                None => {
                    self.slots[idx] = Some(value);
                    self.len += 1;
                    return true;
                }
            }
        }
    }
}

const TAG_A: u64 = pack_tag_const(b"a");
const TAG_BUTTON: u64 = pack_tag_const(b"button");
const TAG_INPUT: u64 = pack_tag_const(b"input");
const TAG_SELECT: u64 = pack_tag_const(b"select");
const TAG_TEXTAREA: u64 = pack_tag_const(b"textarea");
const TAG_SUMMARY: u64 = pack_tag_const(b"summary");
const TAG_DETAILS: u64 = pack_tag_const(b"details");

const TAG_MAIN: u64 = pack_tag_const(b"main");
const TAG_NAV: u64 = pack_tag_const(b"nav");
const TAG_HEADER: u64 = pack_tag_const(b"header");
const TAG_FOOTER: u64 = pack_tag_const(b"footer");
const TAG_FORM: u64 = pack_tag_const(b"form");
const TAG_H1: u64 = pack_tag_const(b"h1");
const TAG_H2: u64 = pack_tag_const(b"h2");
const TAG_H3: u64 = pack_tag_const(b"h3");
const TAG_DIALOG: u64 = pack_tag_const(b"dialog");

const TAG_TEMPLATE: u64 = pack_tag_const(b"template");
const TAG_NOSCRIPT: u64 = pack_tag_const(b"noscript");
const TAG_SCRIPT: u64 = pack_tag_const(b"script");
const TAG_STYLE: u64 = pack_tag_const(b"style");
const TAG_HEAD: u64 = pack_tag_const(b"head");

/// Configuration options for [`StreamingDistiller`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DistillOptions {
    /// Maximum number of distilled elements before early abort (default `500`).
    pub max_elements: usize,
    /// Maximum character count per element label/value snippet (default `120`).
    pub max_text_length: usize,
    /// Include semantic landmarks (`main`, `nav`, `h1`..`h3`, `form`, `dialog`, `[role]`).
    pub include_landmarks: bool,
    /// Hard cap on buffered incomplete `<tag ...` bytes (default 64 KiB).
    pub max_buffered_tag_bytes: usize,
}

impl Default for DistillOptions {
    fn default() -> Self {
        Self {
            max_elements: 500,
            max_text_length: 120,
            include_landmarks: true,
            max_buffered_tag_bytes: DEFAULT_MAX_BUFFERED_TAG_BYTES,
        }
    }
}

/// Single distilled interactive or landmark element emitted by [`StreamingDistiller`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamDistilledElement {
    /// Zero-lookahead unique CSS selector synthesized from the ancestor stack.
    pub selector: String,
    /// Lowercase ASCII tag name.
    pub tag: SmolStr,
    /// Explicit ARIA `role` attribute, if present.
    pub role: Option<SmolStr>,
    /// Resolved human-readable label (attribute priority or collapsed inner text).
    pub label: String,
    /// Form value (`value` attribute or `<textarea>` text), if present.
    pub value: Option<String>,
    /// Checked state for checkbox/radio `<input>`, if applicable.
    pub checked: Option<bool>,
    /// Whether the element is disabled (`disabled` or `aria-disabled="true"`).
    pub disabled: bool,
    /// `href` attribute on `<a>` elements, if present.
    pub href: Option<String>,
    /// `true` for interactive controls; `false` for non-interactive landmarks.
    pub interactive: bool,
}

/// Result returned by [`StreamingDistiller::finish`], [`distill_html`], or [`distill_html_bytes`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StreamDistillResult {
    /// Distilled interactive/landmark elements in document order.
    pub elements: Vec<StreamDistilledElement>,
    /// Total elements scanned prior to EOF or early abort.
    pub total_elements: usize,
    /// `true` if `max_elements` was exceeded and scanning aborted early.
    pub truncated: bool,
}

impl StreamDistillResult {
    /// Serialize the result to compact JSON without pulling in `serde`/`serde_json`
    /// (keeps standalone WASM binaries well under 130 KB).
    #[must_use]
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(64 + self.elements.len() * 128);
        out.push_str("{\"elements\":[");
        for (idx, el) in self.elements.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str("{\"selector\":");
            push_json_string(&mut out, &el.selector);
            out.push_str(",\"tag\":");
            push_json_string(&mut out, &el.tag);
            if let Some(ref role) = el.role {
                out.push_str(",\"role\":");
                push_json_string(&mut out, role);
            }
            out.push_str(",\"label\":");
            push_json_string(&mut out, &el.label);
            if let Some(ref val) = el.value {
                out.push_str(",\"value\":");
                push_json_string(&mut out, val);
            }
            if let Some(checked) = el.checked {
                out.push_str(",\"checked\":");
                out.push_str(if checked { "true" } else { "false" });
            }
            if el.disabled {
                out.push_str(",\"disabled\":true");
            }
            if let Some(ref href) = el.href {
                out.push_str(",\"href\":");
                push_json_string(&mut out, href);
            }
            out.push_str(",\"interactive\":");
            out.push_str(if el.interactive { "true" } else { "false" });
            out.push('}');
        }
        out.push_str("],\"totalElements\":");
        push_usize(&mut out, self.total_elements);
        out.push_str(",\"truncated\":");
        out.push_str(if self.truncated { "true" } else { "false" });
        out.push('}');
        out
    }
}

struct DistillFrame {
    tag_packed: u64,
    /// Only populated for visible frames or tags exceeding 8 bytes (`tag_packed == 0`).
    tag_lower: Option<SmolStr>,
    /// Number of element children seen so far inside this frame.
    child_count: u32,
    /// 1-based child index of this frame within its parent.
    nth_child: u32,
    /// Unique `#id` anchor if this element has a stable, non-duplicate id.
    anchor_id: Option<String>,
    /// `true` if this element or any ancestor is hidden/inert (`hidden`,
    /// `aria-hidden="true"`, `display:none`, `visibility:hidden`, `<template>`, `<head>`).
    hidden: bool,
    /// `true` if children are in foreign `<svg>`/`<math>` content.
    in_foreign: bool,
    /// Index into `elements` if this open element is collecting collapsed inner text.
    text_target_index: Option<usize>,
    /// `true` if text goes into `value` (`<textarea>`) instead of `label`.
    text_into_value: bool,
}

struct TextCollector {
    element_index: usize,
    into_value: bool,
    buf: String,
    chars: usize,
    last_was_space: bool,
    truncated: bool,
}

struct DistillState {
    options: DistillOptions,
    /// Stack-only trailing incomplete UTF-8 bytes (0..=3 bytes) for split codepoints.
    utf8_tail: [u8; 4],
    utf8_tail_len: u8,
    /// Trailing incomplete HTML entity (`&amp`, `&#x27`, ...) split across text chunks.
    entity_tail: String,
    stack: SmallVec<[DistillFrame; 64]>,
    root_child_count: u32,
    elements: Vec<StreamDistilledElement>,
    active_collectors: SmallVec<[TextCollector; 8]>,
    seen_ids: CompactStringSet,
    seen_test_attrs: CompactStringSet,
    total_elements: usize,
    truncated: bool,
    aborted: bool,
}

/// Chunk-resumable zero-DOM streaming HTML distiller.
pub struct StreamingDistiller {
    scanner: ChunkedHtmlScanner,
    state: DistillState,
}

impl Default for StreamingDistiller {
    fn default() -> Self {
        Self::new(DistillOptions::default())
    }
}

impl StreamingDistiller {
    /// Create a new streaming distiller with the given options.
    #[must_use]
    pub fn new(options: DistillOptions) -> Self {
        let mut opts = options;
        opts.max_buffered_tag_bytes = opts.max_buffered_tag_bytes.max(16);
        let scanner = ChunkedHtmlScanner::new(opts.max_buffered_tag_bytes);
        Self {
            scanner,
            state: DistillState {
                options: opts,
                utf8_tail: [0; 4],
                utf8_tail_len: 0,
                entity_tail: String::new(),
                stack: SmallVec::new(),
                root_child_count: 0,
                elements: Vec::new(),
                active_collectors: SmallVec::new(),
                seen_ids: CompactStringSet::default(),
                seen_test_attrs: CompactStringSet::default(),
                total_elements: 0,
                truncated: false,
                aborted: false,
            },
        }
    }

    /// Feed a UTF-8 HTML chunk. Returns `true` when `max_elements` has been
    /// exceeded and the caller can abort reading further chunks immediately.
    pub fn write_str(&mut self, chunk: &str) -> bool {
        self.write(chunk.as_bytes())
    }

    /// Feed an arbitrary `&[u8]` HTML chunk. Returns `true` when `max_elements`
    /// has been exceeded and the caller can stop streaming immediately.
    pub fn write(&mut self, chunk: &[u8]) -> bool {
        if self.state.aborted || chunk.is_empty() {
            return self.state.aborted;
        }
        self.scanner.write(chunk, &mut self.state);
        self.state.aborted
    }

    /// Finalize the stream and return the distilled result.
    #[must_use]
    pub fn finish(mut self) -> StreamDistillResult {
        if !self.state.aborted {
            self.scanner.finish(&mut self.state);
        }
        self.state.flush_pending_text();
        let remaining = std::mem::take(&mut self.state.active_collectors);
        for collector in &remaining {
            self.state.commit_collector(collector);
        }
        StreamDistillResult {
            elements: self.state.elements,
            total_elements: self.state.total_elements,
            truncated: self.state.truncated,
        }
    }
}

impl DistillState {
    fn commit_collector(&mut self, collector: &TextCollector) {
        let trimmed = collector.buf.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut final_text = trimmed.to_owned();
        if collector.truncated {
            final_text.push('…');
        }
        if let Some(el) = self.elements.get_mut(collector.element_index) {
            if collector.into_value {
                if el.value.is_none() {
                    el.value = Some(final_text);
                }
            } else if el.label.is_empty() {
                el.label = final_text;
            }
        }
    }

    #[inline]
    fn current_hidden(&self) -> bool {
        self.stack.last().is_some_and(|f| f.hidden)
    }

    fn on_text_bytes(&mut self, mut bytes: &[u8]) {
        if bytes.is_empty() || self.active_collectors.is_empty() || self.current_hidden() {
            return;
        }

        // Complete any pending split UTF-8 codepoint using an 8-byte stack buffer
        // (zero heap allocation even on 1-byte streaming chunks).
        if self.utf8_tail_len > 0 {
            let mut stack_buf = [0u8; 8];
            let tlen = usize::from(self.utf8_tail_len);
            stack_buf[..tlen].copy_from_slice(&self.utf8_tail[..tlen]);
            let take = bytes.len().min(4 - tlen);
            stack_buf[tlen..tlen + take].copy_from_slice(&bytes[..take]);
            let total = tlen + take;
            self.utf8_tail_len = 0;

            match std::str::from_utf8(&stack_buf[..total]) {
                Ok(s) => {
                    self.on_text_str(s);
                    bytes = &bytes[take..];
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        if let Ok(prefix) = std::str::from_utf8(&stack_buf[..valid]) {
                            self.on_text_str(prefix);
                        }
                        if valid >= tlen {
                            bytes = &bytes[valid - tlen..];
                        } else {
                            // Unreachable for valid UTF-8 prefix; fall back safely
                            bytes = &bytes[take..];
                        }
                    } else if e.error_len().is_none() && total <= 3 {
                        self.utf8_tail[..total].copy_from_slice(&stack_buf[..total]);
                        self.utf8_tail_len = total as u8;
                        return;
                    } else {
                        let bad = e.error_len().unwrap_or(1);
                        self.on_text_str("\u{FFFD}");
                        let remaining_in_stack = total - bad;
                        if remaining_in_stack > 0 {
                            if bad >= tlen {
                                bytes = &bytes[bad - tlen..];
                            } else {
                                // Process remaining tail bytes before `bytes`
                                let mut rem_tail = [0u8; 4];
                                let rem_t = tlen - bad;
                                rem_tail[..rem_t].copy_from_slice(&stack_buf[bad..tlen]);
                                self.utf8_tail[..rem_t].copy_from_slice(&rem_tail[..rem_t]);
                                self.utf8_tail_len = rem_t as u8;
                                self.on_text_bytes(bytes);
                                return;
                            }
                        } else {
                            bytes = &bytes[take..];
                        }
                    }
                }
            }
        }

        if bytes.is_empty() {
            return;
        }

        match std::str::from_utf8(bytes) {
            Ok(s) => self.on_text_str(s),
            Err(e) => {
                let valid_up_to = e.valid_up_to();
                if valid_up_to > 0 {
                    if let Ok(prefix) = std::str::from_utf8(&bytes[..valid_up_to]) {
                        self.on_text_str(prefix);
                    }
                }
                let rem = &bytes[valid_up_to..];
                if e.error_len().is_none() && rem.len() <= 3 {
                    self.utf8_tail[..rem.len()].copy_from_slice(rem);
                    self.utf8_tail_len = rem.len() as u8;
                } else {
                    self.on_text_str(&String::from_utf8_lossy(rem));
                }
            }
        }
    }

    fn flush_pending_text(&mut self) {
        if self.utf8_tail_len > 0 {
            let len = usize::from(self.utf8_tail_len);
            let tail = self.utf8_tail;
            self.utf8_tail_len = 0;
            self.on_text_str(&String::from_utf8_lossy(&tail[..len]));
        }
        if !self.entity_tail.is_empty() {
            let tail = std::mem::take(&mut self.entity_tail);
            self.push_decoded_text(&tail);
        }
    }

    fn on_text_str(&mut self, raw: &str) {
        if raw.is_empty() || self.active_collectors.is_empty() {
            return;
        }
        let owned;
        let slice = if self.entity_tail.is_empty() {
            raw
        } else {
            let mut buf = std::mem::take(&mut self.entity_tail);
            buf.push_str(raw);
            owned = buf;
            owned.as_str()
        };
        let split_at = find_trailing_incomplete_entity(slice);
        if split_at < slice.len() {
            self.entity_tail.push_str(&slice[split_at..]);
        }
        if split_at > 0 {
            self.push_decoded_text(&slice[..split_at]);
        }
    }

    fn push_decoded_text(&mut self, raw: &str) {
        if raw.is_empty() || self.active_collectors.is_empty() {
            return;
        }
        let decoded = decode_entity_cow(raw);
        let text = decoded.as_ref();
        let limit = self.options.max_text_length;
        if limit == 0 {
            return;
        }
        for collector in &mut self.active_collectors {
            if collector.truncated {
                continue;
            }
            for ch in text.chars() {
                if ch.is_ascii_whitespace() {
                    if !collector.buf.is_empty() && !collector.last_was_space {
                        collector.last_was_space = true;
                    }
                    continue;
                }
                if collector.last_was_space {
                    if collector.chars >= limit {
                        collector.truncated = true;
                        break;
                    }
                    collector.buf.push(' ');
                    collector.chars += 1;
                    collector.last_was_space = false;
                }
                if collector.chars >= limit {
                    collector.truncated = true;
                    break;
                }
                collector.buf.push(ch);
                collector.chars += 1;
            }
        }
    }

    fn pop_frame(&mut self) {
        if let Some(frame) = self.stack.pop() {
            if let Some(el_idx) = frame.text_target_index {
                if let Some(pos) = self.active_collectors.iter().rposition(|c| {
                    c.element_index == el_idx && c.into_value == frame.text_into_value
                }) {
                    let collector = self.active_collectors.remove(pos);
                    self.commit_collector(&collector);
                }
            }
        }
        if self.active_collectors.is_empty() {
            self.utf8_tail_len = 0;
            self.entity_tail.clear();
        }
    }

    fn synthesize_selector(
        &mut self,
        tag_lower: &str,
        nth_child: u32,
        stable_id: Option<&str>,
        scanned: &ScannedRawAttrs<'_>,
    ) -> String {
        if let Some(id) = stable_id {
            let mut out = String::with_capacity(id.len() + 1);
            out.push('#');
            push_css_ident(&mut out, id);
            return out;
        }
        for (attr_name, raw_opt) in [
            ("data-testid", scanned.data_testid),
            ("data-test", scanned.data_test),
            ("data-cy", scanned.data_cy),
        ] {
            if let Some(raw_val) = raw_opt {
                let val = decode_entity_cow(raw_val);
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    let mut key = String::with_capacity(attr_name.len() + 1 + trimmed.len());
                    key.push_str(attr_name);
                    key.push('=');
                    key.push_str(trimmed);
                    if self.seen_test_attrs.insert(key) {
                        let mut out = String::with_capacity(attr_name.len() + trimmed.len() + 6);
                        out.push('[');
                        out.push_str(attr_name);
                        out.push_str("=\"");
                        push_css_string_escaped(&mut out, trimmed);
                        out.push_str("\"]");
                        return out;
                    }
                }
            }
        }
        // Build O(depth) path from nearest anchored `#id` ancestor (or root).
        let anchor_pos = self.stack.iter().rposition(|f| f.anchor_id.is_some());
        let mut out = String::with_capacity(64);
        let start = if let Some(pos) = anchor_pos {
            if let Some(ref aid) = self.stack[pos].anchor_id {
                out.push('#');
                push_css_ident(&mut out, aid);
            }
            pos + 1
        } else {
            0
        };
        for frame in &self.stack[start..] {
            if !out.is_empty() {
                out.push_str(" > ");
            }
            if let Some(ref t) = frame.tag_lower {
                out.push_str(t);
            }
            out.push_str(":nth-child(");
            push_usize(&mut out, frame.nth_child as usize);
            out.push(')');
        }
        if !out.is_empty() {
            out.push_str(" > ");
        }
        out.push_str(tag_lower);
        out.push_str(":nth-child(");
        push_usize(&mut out, nth_child as usize);
        out.push(')');
        out
    }
}

impl ChunkHtmlSink for DistillState {
    #[inline]
    fn on_bytes(&mut self, slice: &[u8], is_data_text: bool) {
        if is_data_text {
            self.on_text_bytes(slice);
        } else {
            self.flush_pending_text();
        }
    }

    #[inline]
    fn is_aborted(&self) -> bool {
        self.aborted
    }

    fn on_end_tag(&mut self, buf: &[u8], lt: usize, tag_end: usize) {
        self.flush_pending_text();
        let mut name_end = lt + 2;
        while name_end < tag_end - 1 && !buf[name_end].is_ascii_whitespace() {
            name_end += 1;
        }
        if name_end <= lt + 2 {
            return;
        }
        let raw_bytes = &buf[lt + 2..name_end];
        let packed = pack_tag_lower_u64(raw_bytes);

        let found = if packed != 0 {
            self.stack.iter().rposition(|f| f.tag_packed == packed)
        } else {
            let raw_cow = bytes_to_cow_str(raw_bytes);
            let raw_name = raw_cow.as_ref();
            self.stack.iter().rposition(|f| {
                f.tag_packed == 0
                    && f.tag_lower
                        .as_deref()
                        .is_some_and(|s| s.eq_ignore_ascii_case(raw_name))
            })
        };

        if let Some(pos) = found {
            while self.stack.len() > pos {
                self.pop_frame();
            }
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
        self.flush_pending_text();
        let raw_name_bytes = &buf[lt + 1..name_end];
        let packed = pack_tag_lower_u64(raw_name_bytes);
        let raw_name_cow = bytes_to_cow_str(raw_name_bytes);
        let raw_name = raw_name_cow.as_ref();

        while let Some(top) = self.stack.last() {
            if !top.in_foreign && should_implicitly_close(top.tag_packed, packed, raw_name) {
                self.pop_frame();
            } else {
                break;
            }
        }

        let nth_child = if let Some(parent) = self.stack.last_mut() {
            parent.child_count = parent.child_count.saturating_add(1);
            parent.child_count
        } else {
            self.root_child_count = self.root_child_count.saturating_add(1);
            self.root_child_count
        };

        self.total_elements = self.total_elements.saturating_add(1);

        let parent_hidden = self.current_hidden();
        let parent_in_foreign = self.stack.last().is_some_and(|f| f.in_foreign);
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);

        // Fast-path short-circuit for already-hidden subtrees (skip attr parsing & SmolStr).
        if parent_hidden {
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
                self.stack.push(DistillFrame {
                    tag_packed: packed,
                    tag_lower,
                    child_count: 0,
                    nth_child,
                    anchor_id: None,
                    hidden: true,
                    in_foreign: child_in_foreign,
                    text_target_index: None,
                    text_into_value: false,
                });
                if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                    return make_rawtext_transition(raw_name_bytes, false);
                }
            }
            return RawTextTransition::None;
        }

        let is_non_rendered_tag = matches!(
            packed,
            TAG_HEAD | TAG_SCRIPT | TAG_STYLE | TAG_TEMPLATE | TAG_NOSCRIPT
        );
        if is_non_rendered_tag {
            if !void_or_self {
                let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                self.stack.push(DistillFrame {
                    tag_packed: packed,
                    tag_lower: None,
                    child_count: 0,
                    nth_child,
                    anchor_id: None,
                    hidden: true,
                    in_foreign: child_in_foreign,
                    text_target_index: None,
                    text_into_value: false,
                });
                if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                    return make_rawtext_transition(raw_name_bytes, false);
                }
            }
            return RawTextTransition::None;
        }

        let raw_attr_end = if self_closing && tag_end >= 2 {
            tag_end - 2
        } else {
            tag_end - 1
        };
        let attr_bytes = &buf[name_end..raw_attr_end];
        let attr_cow = bytes_to_cow_str(attr_bytes);
        let mut raw_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
        if !attr_cow.is_empty() {
            parse_raw_attrs(attr_cow.as_ref(), &mut raw_attrs);
        }

        // Single-pass borrowed attribute scan (0 String allocations for non-distilled tags).
        let scanned = scan_raw_attrs_single_pass(packed, &raw_attrs);
        if scanned.hidden {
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
                self.stack.push(DistillFrame {
                    tag_packed: packed,
                    tag_lower,
                    child_count: 0,
                    nth_child,
                    anchor_id: None,
                    hidden: true,
                    in_foreign: child_in_foreign,
                    text_target_index: None,
                    text_into_value: false,
                });
                if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                    return make_rawtext_transition(raw_name_bytes, false);
                }
            }
            return RawTextTransition::None;
        }

        // Track stable unique `#id` even on non-distilled ancestors for clean child selectors.
        let mut stable_id: Option<String> = None;
        if let Some(raw_id) = scanned.id {
            let decoded_id = decode_entity_cow(raw_id);
            let id_str = decoded_id.trim();
            if !id_str.is_empty()
                && !is_volatile_id(id_str)
                && self.seen_ids.insert(id_str.to_owned())
            {
                stable_id = Some(id_str.to_owned());
            }
        }

        let mut text_target_index: Option<usize> = None;
        let mut text_into_value = false;

        let role_decoded = scanned.role.and_then(|v| {
            let d = decode_entity_cow(v);
            let t = d.trim();
            if t.is_empty() {
                None
            } else {
                Some(SmolStr::new(t.to_ascii_lowercase()))
            }
        });
        let input_type_decoded = scanned.input_type.map(|v| {
            let d = decode_entity_cow(v);
            SmolStr::new(d.trim().to_ascii_lowercase())
        });

        let interactive = is_interactive_raw(
            packed,
            &scanned,
            role_decoded.as_deref(),
            input_type_decoded.as_deref(),
        );
        let landmark = !interactive
            && self.options.include_landmarks
            && is_landmark_raw(packed, role_decoded.is_some());

        let mut tag_lower_cached: Option<SmolStr> = None;

        if interactive || landmark {
            if self.elements.len() >= self.options.max_elements {
                self.truncated = true;
                self.aborted = true;
                return RawTextTransition::None;
            }

            let mut lower_buf = [0u8; 32];
            let tag_lower_smol = SmolStr::new(to_lower_stack(raw_name, &mut lower_buf).as_ref());

            let selector = self.synthesize_selector(
                &tag_lower_smol,
                nth_child,
                stable_id.as_deref(),
                &scanned,
            );

            // Decode only the highest-priority non-empty label attribute.
            let attr_label = first_non_empty_decoded(&[
                scanned.aria_label,
                scanned.title,
                scanned.placeholder,
                scanned.alt,
                scanned.name,
            ]);
            let label = truncate_collapsed(&attr_label, self.options.max_text_length);

            let checked = if packed == TAG_INPUT
                && input_type_decoded
                    .as_deref()
                    .is_some_and(|t| t == "checkbox" || t == "radio")
            {
                Some(scanned.has_checked)
            } else {
                None
            };

            let value = scanned.value.map(|v| decode_entity_cow(v).into_owned());
            let href = if packed == TAG_A {
                scanned.href.map(|v| decode_entity_cow(v).into_owned())
            } else {
                None
            };

            let el_index = self.elements.len();
            let needs_inner_text = !void_or_self && label.is_empty() && packed != TAG_TEXTAREA;
            let needs_textarea_val = !void_or_self && packed == TAG_TEXTAREA && value.is_none();

            self.elements.push(StreamDistilledElement {
                selector,
                tag: tag_lower_smol.clone(),
                role: role_decoded,
                label,
                value,
                checked,
                disabled: scanned.disabled,
                href,
                interactive,
            });
            tag_lower_cached = Some(tag_lower_smol);

            if needs_textarea_val {
                text_target_index = Some(el_index);
                text_into_value = true;
                self.active_collectors.push(TextCollector {
                    element_index: el_index,
                    into_value: true,
                    buf: String::new(),
                    chars: 0,
                    last_was_space: false,
                    truncated: false,
                });
            } else if needs_inner_text {
                text_target_index = Some(el_index);
                text_into_value = false;
                self.active_collectors.push(TextCollector {
                    element_index: el_index,
                    into_value: false,
                    buf: String::new(),
                    chars: 0,
                    last_was_space: false,
                    truncated: false,
                });
            }
        }

        if !void_or_self {
            let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            let tag_lower = tag_lower_cached.unwrap_or_else(|| {
                let mut lower_buf = [0u8; 32];
                SmolStr::new(to_lower_stack(raw_name, &mut lower_buf).as_ref())
            });
            self.stack.push(DistillFrame {
                tag_packed: packed,
                tag_lower: Some(tag_lower),
                child_count: 0,
                nth_child,
                anchor_id: stable_id,
                hidden: false,
                in_foreign: child_in_foreign,
                text_target_index,
                text_into_value,
            });
            if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                return make_rawtext_transition(raw_name_bytes, packed == TAG_TEXTAREA);
            }
        }
        RawTextTransition::None
    }
}

#[inline]
fn make_rawtext_transition(raw_name_bytes: &[u8], emit_text: bool) -> RawTextTransition {
    let mut lower_bytes: SmallVec<[u8; 16]> = SmallVec::with_capacity(raw_name_bytes.len());
    for &b in raw_name_bytes {
        lower_bytes.push(b.to_ascii_lowercase());
    }
    let is_plaintext = lower_bytes.as_slice() == b"plaintext";
    RawTextTransition::Enter {
        tag_lower: lower_bytes,
        is_plaintext,
        emit_text,
    }
}

#[inline]
fn bytes_to_cow_str(bytes: &[u8]) -> Cow<'_, str> {
    match std::str::from_utf8(bytes) {
        Ok(s) => Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(bytes),
    }
}

/// Convenience one-shot HTML string distiller.
#[must_use]
pub fn distill_html(html: &str, options: &DistillOptions) -> StreamDistillResult {
    let mut distiller = StreamingDistiller::new(options.clone());
    let _ = distiller.write_str(html);
    distiller.finish()
}

/// Convenience one-shot HTML byte slice distiller.
#[must_use]
pub fn distill_html_bytes(html: &[u8], options: &DistillOptions) -> StreamDistillResult {
    let mut distiller = StreamingDistiller::new(options.clone());
    let _ = distiller.write(html);
    distiller.finish()
}

#[derive(Default)]
struct ScannedRawAttrs<'a> {
    hidden: bool,
    id: Option<&'a str>,
    data_testid: Option<&'a str>,
    data_test: Option<&'a str>,
    data_cy: Option<&'a str>,
    role: Option<&'a str>,
    aria_label: Option<&'a str>,
    title: Option<&'a str>,
    placeholder: Option<&'a str>,
    alt: Option<&'a str>,
    name: Option<&'a str>,
    href: Option<&'a str>,
    value: Option<&'a str>,
    input_type: Option<&'a str>,
    tabindex_focusable: bool,
    contenteditable: bool,
    has_checked: bool,
    disabled: bool,
}

/// Single-pass zero-allocation attribute scan combining hidden checks, `#id`,
/// test-id anchors, and interactive/landmark metadata.
fn scan_raw_attrs_single_pass<'a>(
    packed: u64,
    raw_attrs: &[(&'a str, &'a str)],
) -> ScannedRawAttrs<'a> {
    let mut out = ScannedRawAttrs::default();
    for &(k, v) in raw_attrs {
        if k.eq_ignore_ascii_case("hidden")
            || (k.eq_ignore_ascii_case("aria-hidden") && v.trim().eq_ignore_ascii_case("true"))
            || (k.eq_ignore_ascii_case("style") && style_hides_element(v))
        {
            out.hidden = true;
            return out;
        }
        if k.eq_ignore_ascii_case("id") {
            if out.id.is_none() {
                out.id = Some(v);
            }
        } else if k.eq_ignore_ascii_case("data-testid") {
            if out.data_testid.is_none() {
                out.data_testid = Some(v);
            }
        } else if k.eq_ignore_ascii_case("data-test") {
            if out.data_test.is_none() {
                out.data_test = Some(v);
            }
        } else if k.eq_ignore_ascii_case("data-cy") {
            if out.data_cy.is_none() {
                out.data_cy = Some(v);
            }
        } else if k.eq_ignore_ascii_case("role") {
            out.role = Some(v);
        } else if k.eq_ignore_ascii_case("aria-label") {
            out.aria_label = Some(v);
        } else if k.eq_ignore_ascii_case("title") {
            out.title = Some(v);
        } else if k.eq_ignore_ascii_case("placeholder") {
            out.placeholder = Some(v);
        } else if k.eq_ignore_ascii_case("alt") {
            out.alt = Some(v);
        } else if k.eq_ignore_ascii_case("name") {
            out.name = Some(v);
        } else if k.eq_ignore_ascii_case("href") {
            out.href = Some(v);
        } else if k.eq_ignore_ascii_case("value")
            && matches!(packed, TAG_INPUT | TAG_TEXTAREA | TAG_SELECT)
        {
            out.value = Some(v);
        } else if k.eq_ignore_ascii_case("type") && packed == TAG_INPUT {
            out.input_type = Some(v);
        } else if k.eq_ignore_ascii_case("tabindex") {
            let t = v.trim();
            if !t.is_empty() && t != "-1" {
                out.tabindex_focusable = true;
            }
        } else if k.eq_ignore_ascii_case("contenteditable") {
            let t = v.trim();
            if t.is_empty() || t.eq_ignore_ascii_case("true") {
                out.contenteditable = true;
            }
        } else if k.eq_ignore_ascii_case("checked") {
            out.has_checked = true;
        } else if k.eq_ignore_ascii_case("disabled")
            || (k.eq_ignore_ascii_case("aria-disabled") && v.trim().eq_ignore_ascii_case("true"))
        {
            out.disabled = true;
        }
    }
    out
}

fn first_non_empty_decoded(candidates: &[Option<&str>]) -> String {
    for &cand in candidates {
        if let Some(raw) = cand {
            let d = decode_entity_cow(raw);
            if !d.trim().is_empty() {
                return d.into_owned();
            }
        }
    }
    String::new()
}

#[inline]
fn is_interactive_raw(
    packed: u64,
    attrs: &ScannedRawAttrs<'_>,
    role: Option<&str>,
    input_type: Option<&str>,
) -> bool {
    match packed {
        TAG_A => attrs.href.is_some(),
        TAG_BUTTON | TAG_SELECT | TAG_TEXTAREA | TAG_SUMMARY | TAG_DETAILS => true,
        TAG_INPUT => input_type.is_none_or(|t| t != "hidden"),
        _ => {
            attrs.tabindex_focusable
                || attrs.contenteditable
                || role.is_some_and(is_interactive_role)
        }
    }
}

#[inline]
fn is_interactive_role(role: &str) -> bool {
    matches!(
        role,
        "button"
            | "link"
            | "checkbox"
            | "radio"
            | "switch"
            | "tab"
            | "menuitem"
            | "option"
            | "combobox"
            | "listbox"
            | "searchbox"
            | "slider"
            | "spinbutton"
            | "textbox"
    )
}

#[inline]
fn is_landmark_raw(packed: u64, has_role: bool) -> bool {
    matches!(
        packed,
        TAG_MAIN
            | TAG_NAV
            | TAG_HEADER
            | TAG_FOOTER
            | TAG_FORM
            | TAG_H1
            | TAG_H2
            | TAG_H3
            | TAG_DIALOG
    ) || has_role
}

/// Checks for `display\s*:\s*none` or `visibility\s*:\s*hidden` (ASCII CI)
/// across `;`-delimited inline style declarations without regex overhead.
fn style_hides_element(style: &str) -> bool {
    for decl in style.split(';') {
        let Some((prop, val)) = decl.split_once(':') else {
            continue;
        };
        let prop = prop.trim();
        let val = val.trim();
        // Strip optional `!important` suffix.
        let val = val.split('!').next().map_or(val, str::trim);
        if (prop.eq_ignore_ascii_case("display") && val.eq_ignore_ascii_case("none"))
            || (prop.eq_ignore_ascii_case("visibility") && val.eq_ignore_ascii_case("hidden"))
        {
            return true;
        }
    }
    false
}

/// Heuristic matching `3-ts` volatile ID detection: skip React `:r0:`, UUIDs,
/// pure digits, or long hex/numeric generated suffixes.
fn is_volatile_id(id: &str) -> bool {
    if id.starts_with(':') || id.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    if id.len() >= 16 && id.bytes().filter(u8::is_ascii_hexdigit).count() * 4 >= id.len() * 3 {
        let has_digit = id.bytes().any(|b| b.is_ascii_digit());
        if has_digit {
            return true;
        }
    }
    false
}

fn truncate_collapsed(input: &str, max_chars: usize) -> String {
    if input.is_empty() || max_chars == 0 {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().min(max_chars + 4));
    let mut chars = 0usize;
    let mut last_space = false;
    let mut truncated = false;
    for ch in input.chars() {
        if ch.is_ascii_whitespace() {
            if !out.is_empty() && !last_space {
                last_space = true;
            }
            continue;
        }
        if last_space {
            if chars >= max_chars {
                truncated = true;
                break;
            }
            out.push(' ');
            chars += 1;
            last_space = false;
        }
        if chars >= max_chars {
            truncated = true;
            break;
        }
        out.push(ch);
        chars += 1;
    }
    if truncated {
        out.push('…');
    }
    out
}

fn push_css_ident(out: &mut String, ident: &str) {
    for (idx, ch) in ident.chars().enumerate() {
        if idx == 0 && ch.is_ascii_digit() {
            out.push('\\');
            out.push('3');
            out.push(ch);
            out.push(' ');
        } else if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || !ch.is_ascii() {
            out.push(ch);
        } else {
            out.push('\\');
            out.push(ch);
        }
    }
}

fn push_css_string_escaped(out: &mut String, val: &str) {
    for ch in val.chars() {
        if ch == '\\' || ch == '"' {
            out.push('\\');
        }
        out.push(ch);
    }
}

fn push_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                let code = c as u32;
                out.push_str("\\u00");
                out.push(HEX[((code >> 4) & 0xf) as usize] as char);
                out.push(HEX[(code & 0xf) as usize] as char);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_usize(out: &mut String, mut n: usize) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut idx = buf.len();
    while n > 0 {
        idx -= 1;
        buf[idx] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    if let Ok(s) = std::str::from_utf8(&buf[idx..]) {
        out.push_str(s);
    }
}

#[inline]
fn find_trailing_incomplete_entity(s: &str) -> usize {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let min_start = len.saturating_sub(12);
    let mut i = len;
    while i > min_start {
        i -= 1;
        let b = bytes[i];
        if b == b'&' {
            return i;
        }
        if !(b.is_ascii_alphanumeric() || b == b'#') {
            return len;
        }
    }
    len
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_distiller_skips_hidden_subtrees_and_synthesizes_selectors() {
        let html = concat!(
            "<!DOCTYPE html><html><head><title>Ignored</title></head><body>",
            "<main id=\"app\">",
            "<h1>Welcome &amp; Hello   World</h1>",
            "<div hidden><button id=\"secret-btn\">Hidden 1</button></div>",
            "<div aria-hidden=\"true\"><a href=\"/secret\">Hidden 2</a></div>",
            "<div style=\"color:red; display: none !important\"><input type=\"text\" placeholder=\"Hidden 3\"></div>",
            "<div style=\"visibility: hidden\"><button>Hidden 4</button></div>",
            "<input type=\"hidden\" name=\"csrf\" value=\"tok\">",
            "<a href=\"/docs\" data-testid=\"docs-link\">Docs</a>",
            "<button id=\"submit-btn\" disabled>  Submit   Order </button>",
            "<input type=\"checkbox\" checked name=\"agree\">",
            "<textarea name=\"bio\">Hello   world</textarea>",
            "</main></body></html>"
        );

        let res = distill_html(html, &DistillOptions::default());
        assert!(!res.truncated);
        let selectors: Vec<&str> = res.elements.iter().map(|e| e.selector.as_str()).collect();
        assert_eq!(
            selectors,
            vec![
                "#app",
                "#app > h1:nth-child(1)",
                "[data-testid=\"docs-link\"]",
                "#submit-btn",
                "#app > input:nth-child(9)",
                "#app > textarea:nth-child(10)",
            ]
        );
        assert_eq!(res.elements[1].label, "Welcome & Hello World");
        assert_eq!(res.elements[2].href.as_deref(), Some("/docs"));
        assert!(res.elements[2].interactive);
        assert_eq!(res.elements[3].label, "Submit Order");
        assert!(res.elements[3].disabled);
        assert_eq!(res.elements[4].checked, Some(true));
        assert_eq!(res.elements[5].value.as_deref(), Some("Hello world"));

        let json = res.to_json();
        assert!(json.contains("\"selector\":\"#submit-btn\""));
        assert!(json.contains("\"truncated\":false"));
    }

    #[test]
    fn streaming_distiller_early_aborts_at_max_elements_and_is_chunk_invariant() {
        use std::fmt::Write as _;
        let mut html = String::from("<html><body><main id=\"list\">");
        for i in 0..50 {
            let _ = write!(html, "<button>Item {i} café</button>");
        }
        html.push_str("</main></body></html>");

        let opts = DistillOptions {
            max_elements: 5,
            max_text_length: 12,
            include_landmarks: false,
            ..DistillOptions::default()
        };

        let expected = distill_html(&html, &opts);
        assert!(expected.truncated);
        assert_eq!(expected.elements.len(), 5);
        assert_eq!(expected.elements[0].label, "Item 0 café");

        for chunk_size in [1, 3, 7, 19, 64] {
            let mut distiller = StreamingDistiller::new(opts.clone());
            let mut aborted_early = false;
            let mut bytes_fed = 0usize;
            for chunk in html.as_bytes().chunks(chunk_size) {
                bytes_fed += chunk.len();
                if distiller.write(chunk) {
                    aborted_early = true;
                    break;
                }
            }
            assert!(
                aborted_early,
                "expected early abort at chunk_size={chunk_size}"
            );
            assert!(
                bytes_fed < html.len(),
                "expected to stop reading before EOF at chunk_size={chunk_size}"
            );
            let actual = distiller.finish();
            assert_eq!(
                actual, expected,
                "chunk invariance mismatch at chunk_size={chunk_size}"
            );
        }
    }

    #[test]
    fn streaming_distiller_decodes_split_entities_and_svg_title_across_1_byte_chunks() {
        let html = concat!(
            "<main>",
            "<button id=\"ent\">Tom &amp; Jerry &lt;3&#39;s &quot;Go&quot;</button>",
            "<svg><title><button id=\"svg-btn\">Inside &amp; Title</button></title></svg>",
            "<!-- comment --!><button id=\"after-bang\">After 🚀</button>",
            "</main>"
        );
        let opts = DistillOptions {
            include_landmarks: false,
            ..DistillOptions::default()
        };
        let expected = distill_html(html, &opts);
        assert_eq!(expected.elements.len(), 3);
        assert_eq!(expected.elements[0].label, "Tom & Jerry <3's \"Go\"");
        assert_eq!(expected.elements[1].selector, "#svg-btn");
        assert_eq!(expected.elements[1].label, "Inside & Title");
        assert_eq!(expected.elements[2].selector, "#after-bang");
        assert_eq!(expected.elements[2].label, "After 🚀");

        for chunk_size in [1, 2, 3, 5, 11] {
            let mut distiller = StreamingDistiller::new(opts.clone());
            for chunk in html.as_bytes().chunks(chunk_size) {
                let _ = distiller.write(chunk);
            }
            let actual = distiller.finish();
            assert_eq!(
                actual, expected,
                "entity/svg-title/bang-comment chunk invariance mismatch at chunk_size={chunk_size}"
            );
        }
    }
}
