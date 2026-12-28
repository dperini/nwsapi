//! Zero-DOM streaming AI-agent distiller (`StreamingDistiller`, Moonshot 2 MVP).
//!
//! Extracts interactive elements and semantic landmarks directly from `&[u8]` /
//! `&str` HTML chunks in O(depth) memory with hidden-subtree pruning, bounded
//! text collapsing, zero-lookahead unique CSS selector synthesis, and early
//! abort at `max_elements`.

use crate::chunked::DEFAULT_MAX_BUFFERED_TAG_BYTES;
use crate::nfa::{
    decode_entity_cow, is_effective_void_or_self_closing, is_rawtext_packed, next_foreign_state,
    pack_tag_lower_u64, should_implicitly_close, to_lower_stack,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::nfa::{read_tag_swar, scan_tag_end, StructBlockScanner};
use crate::scanner::{ChunkHtmlSink, ChunkedHtmlScanner, RawTextTransition};
use smallvec::SmallVec;
use smol_str::SmolStr;
use std::borrow::Cow;

/// Lightweight open-addressed string set with compact 4-byte bucket indices
/// (zero `hashbrown` dependency, keeping `nwsapi-stream-wasm` compact while
/// keeping the hash table L1-resident). Stores `SmolStr` so <= 23-byte IDs
/// avoid heap allocation completely.
#[derive(Default)]
struct CompactStringSet {
    /// 0 = empty, otherwise `entry_index + 1`.
    buckets: Vec<u32>,
    entries: Vec<SmolStr>,
}

impl CompactStringSet {
    #[inline]
    fn with_capacity(cap: usize) -> Self {
        let bucket_count = cap.next_power_of_two().max(16);
        Self {
            buckets: vec![0; bucket_count],
            entries: Vec::with_capacity((bucket_count * 7) / 10),
        }
    }

    #[inline]
    fn hash_str(s: &str) -> usize {
        let bytes = s.as_bytes();
        let mut h: u64 = crate::engine_constants::FNV1A_64_OFFSET ^ (bytes.len() as u64);
        let (chunks, rem) = bytes.as_chunks::<8>();
        for &chunk in chunks {
            let w = u64::from_le_bytes(chunk);
            h = (h ^ w).wrapping_mul(crate::engine_constants::FAST_PARSE_BYTES_HASH_K);
        }
        for &b in rem {
            h = (h ^ u64::from(b)).wrapping_mul(crate::engine_constants::FNV1A_64_PRIME);
        }
        (h ^ (h >> 32)) as usize
    }

    fn grow(&mut self) {
        let new_cap = (self.buckets.len() * 2).max(16);
        let mask = new_cap - 1;
        let mut next = vec![0u32; new_cap];
        for (i, entry) in self.entries.iter().enumerate() {
            let mut idx = Self::hash_str(entry) & mask;
            while next[idx] != 0 {
                idx = (idx + 1) & mask;
            }
            next[idx] = (i as u32) + 1;
        }
        self.buckets = next;
    }

    fn insert(&mut self, value: &str) -> bool {
        self.insert_str_ret(value).is_some()
    }

    #[inline]
    fn insert_str_ret(&mut self, value: &str) -> Option<SmolStr> {
        if self.entries.len() * 10 >= self.buckets.len() * 7 {
            self.grow();
        }
        let mask = self.buckets.len() - 1;
        let mut idx = Self::hash_str(value) & mask;
        loop {
            let slot = self.buckets[idx];
            if slot == 0 {
                let s = SmolStr::new(value);
                let entry_idx = self.entries.len();
                self.entries.push(s.clone());
                self.buckets[idx] = (entry_idx as u32) + 1;
                return Some(s);
            }
            if self.entries[(slot - 1) as usize].as_str() == value {
                return None;
            }
            idx = (idx + 1) & mask;
        }
    }
}

#[inline]
fn push_packed_tag(out: &mut String, packed: u64) {
    if packed == 0 {
        return;
    }
    let bytes = packed.to_le_bytes();
    let len = (71 - packed.leading_zeros() as usize) >> 3;
    if (packed & crate::engine_constants::SWAR_HIGH_BITS) == 0 {
        // SAFETY: Every byte in `bytes[..len]` has its high bit clear (`< 0x80`),
        // so it is valid ASCII UTF-8.
        unsafe {
            out.as_mut_vec().extend_from_slice(&bytes[..len]);
        }
    } else {
        out.push_str(bytes_to_cow_str(&bytes[..len]).as_ref());
    }
}

#[inline]
fn packed_tag_to_smolstr(packed: u64) -> SmolStr {
    if let Some(static_name) = crate::engine_constants::ai_tag_name_packed(packed) {
        return SmolStr::new_static(static_name);
    }
    if packed == 0 {
        return SmolStr::new_static("");
    }
    let bytes = packed.to_le_bytes();
    let len = (71 - packed.leading_zeros() as usize) >> 3;
    if (packed & crate::engine_constants::SWAR_HIGH_BITS) == 0 {
        // SAFETY: Every byte in `bytes[..len]` has its high bit clear (`< 0x80`),
        // so it is valid ASCII UTF-8.
        let s = unsafe { std::str::from_utf8_unchecked(&bytes[..len]) };
        SmolStr::new(s)
    } else {
        SmolStr::new(bytes_to_cow_str(&bytes[..len]).as_ref())
    }
}

use crate::engine_constants::{
    PATTR_CHECKED, PATTR_DATA_CY, PATTR_DISABLED, PATTR_HIDDEN, PATTR_TABINDEX, PTAG_A as TAG_A,
    PTAG_BUTTON as TAG_BUTTON, PTAG_DETAILS as TAG_DETAILS, PTAG_INPUT as TAG_INPUT,
    PTAG_SELECT as TAG_SELECT, PTAG_SUMMARY as TAG_SUMMARY, PTAG_TEXTAREA as TAG_TEXTAREA,
};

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
            max_elements: crate::engine_constants::DISTILL_DEFAULT_MAX_ELEMENTS,
            max_text_length: crate::engine_constants::DISTILL_DEFAULT_MAX_TEXT_LENGTH,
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
    anchor_id: Option<SmolStr>,
    /// Lazily cached ancestor selector prefix (populated on 2nd distilled descendant).
    cached_selector: Option<String>,
    /// `true` once at least one distilled descendant synthesized a path through this frame.
    had_distilled_child: bool,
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
    has_non_ascii: bool,
}

struct DistillState {
    options: DistillOptions,
    /// Stack-only trailing incomplete UTF-8 bytes (0..=3 bytes) for split codepoints.
    utf8_tail: [u8; 4],
    utf8_tail_len: u8,
    /// Trailing incomplete HTML entity (`&amp`, `&#x27`, ...) split across text chunks.
    entity_tail: String,
    stack: SmallVec<[DistillFrame; 24]>,
    root_child_count: u32,
    elements: Vec<StreamDistilledElement>,
    /// Only contains untruncated collectors; truncated collectors are committed
    /// and removed immediately so this stays length 0..1 on real pages.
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
        let elem_cap = opts.max_elements.min(512);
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
                elements: Vec::with_capacity(elem_cap),
                active_collectors: SmallVec::new(),
                seen_ids: CompactStringSet::with_capacity(512),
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
        for collector in remaining {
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
    #[inline]
    fn commit_collector(&mut self, collector: TextCollector) {
        commit_collector_into(&mut self.elements, collector);
    }

    #[inline]
    fn flush_truncated_collectors(&mut self) {
        let mut idx = 0;
        while idx < self.active_collectors.len() {
            if self.active_collectors[idx].truncated {
                let c = self.active_collectors.remove(idx);
                commit_collector_into(&mut self.elements, c);
            } else {
                idx += 1;
            }
        }
    }

    #[inline]
    fn current_hidden(&self) -> bool {
        self.stack.last().is_some_and(|f| f.hidden)
    }

    #[inline]
    fn on_text_bytes(&mut self, mut bytes: &[u8]) {
        if self.active_collectors.is_empty() || bytes.is_empty() || self.current_hidden() {
            return;
        }
        // Single-pass fast path for pure ASCII text without `&` entities or pending split tails.
        if self.utf8_tail_len == 0 && self.entity_tail.is_empty() {
            let consumed = self.push_ascii_prefix_bytes(bytes);
            if consumed == bytes.len() || self.active_collectors.is_empty() {
                return;
            }
            bytes = &bytes[consumed..];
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
                        if let Some(prefix) = std::str::from_utf8(&stack_buf[..valid])
                            .ok()
                            .filter(|_| valid > 0)
                        {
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
                if let Some(prefix) = std::str::from_utf8(&bytes[..valid_up_to])
                    .ok()
                    .filter(|_| valid_up_to > 0)
                {
                    self.on_text_str(prefix);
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

    #[inline]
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

    /// Single-pass ASCII run-copying text collector. Consumes as much of `bytes`
    /// as is pure ASCII without `&` entities, returning the byte index where a
    /// `&` or non-ASCII byte was encountered (or `bytes.len()` if fully consumed).
    #[inline]
    fn push_ascii_prefix_bytes(&mut self, bytes: &[u8]) -> usize {
        let limit = self.options.max_text_length;
        if limit == 0 {
            return bytes.len();
        }
        let len = bytes.len();
        let mut i = 0usize;
        let mut any_truncated = false;
        while i < len && !self.active_collectors.is_empty() {
            let cls = DISTILL_TEXT_LUT[bytes[i] as usize];
            if cls == 1 {
                i += 1;
                while i < len && DISTILL_TEXT_LUT[bytes[i] as usize] == 1 {
                    i += 1;
                }
                for collector in &mut self.active_collectors {
                    if !collector.buf.is_empty() {
                        collector.last_was_space = true;
                    }
                }
                continue;
            }
            if cls == 2 {
                if any_truncated {
                    self.flush_truncated_collectors();
                }
                return i;
            }
            let run_start = i;
            i += 1;
            while i < len && DISTILL_TEXT_LUT[bytes[i] as usize] == 0 {
                i += 1;
            }
            let run = &bytes[run_start..i];
            let hint = (len - run_start).max(32).min(limit + 3);
            if self.active_collectors.len() == 1 {
                if push_ascii_run_into(&mut self.active_collectors[0], run, limit, hint) {
                    let c = self.active_collectors.pop().unwrap();
                    commit_collector_into(&mut self.elements, c);
                    break;
                }
            } else {
                for collector in &mut self.active_collectors {
                    if !collector.truncated && push_ascii_run_into(collector, run, limit, hint) {
                        any_truncated = true;
                    }
                }
                if any_truncated {
                    self.flush_truncated_collectors();
                    any_truncated = false;
                }
            }
        }
        i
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
        let mut any_truncated = false;
        for collector in &mut self.active_collectors {
            if push_decoded_str_into(collector, text, limit) {
                any_truncated = true;
            }
        }
        if any_truncated {
            self.flush_truncated_collectors();
        }
    }

    fn pop_frame(&mut self) {
        if let Some(frame) = self.stack.pop() {
            if let Some(pos) = frame.text_target_index.and_then(|el_idx| {
                self.active_collectors.iter().rposition(|c| {
                    c.element_index == el_idx && c.into_value == frame.text_into_value
                })
            }) {
                let collector = self.active_collectors.remove(pos);
                self.commit_collector(collector);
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
            if let Some(raw_bytes) = raw_opt {
                let raw_cow = bytes_to_cow_str(raw_bytes);
                let val = decode_entity_cow(raw_cow.as_ref());
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    let mut key = String::with_capacity(attr_name.len() + 1 + trimmed.len());
                    key.push_str(attr_name);
                    key.push('=');
                    key.push_str(trimmed);
                    if self.seen_test_attrs.insert(&key) {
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
        // Build path from nearest cached prefix or anchored `#id` ancestor (or root),
        // lazily caching ancestor prefixes once an ancestor serves a 2nd distilled descendant.
        let stack_len = self.stack.len();
        let mut base = stack_len;
        let mut i = stack_len;
        while i > 0 {
            i -= 1;
            if self.stack[i].cached_selector.is_some() || self.stack[i].anchor_id.is_some() {
                base = i;
                break;
            }
        }
        let mut out = if base < stack_len {
            if let Some(ref cached) = self.stack[base].cached_selector {
                let mut s = String::with_capacity(
                    cached.len() + (stack_len - base) * 20 + tag_lower.len() + 18,
                );
                s.push_str(cached);
                s
            } else {
                let mut s = String::with_capacity(64);
                if let Some(ref aid) = self.stack[base].anchor_id {
                    s.push('#');
                    push_css_ident(&mut s, aid);
                }
                if self.stack[base].had_distilled_child {
                    self.stack[base].cached_selector = Some(s.clone());
                } else {
                    self.stack[base].had_distilled_child = true;
                }
                s
            }
        } else {
            String::with_capacity(stack_len * 20 + tag_lower.len() + 18)
        };
        let start = if base < stack_len { base + 1 } else { 0 };
        for frame in &mut self.stack[start..] {
            if !out.is_empty() {
                out.push_str(" > ");
            }
            if frame.tag_packed != 0 {
                push_packed_tag(&mut out, frame.tag_packed);
            } else if let Some(ref t) = frame.tag_lower {
                out.push_str(t);
            }
            out.push_str(":nth-child(");
            push_usize(&mut out, frame.nth_child as usize);
            out.push(')');
            if frame.had_distilled_child {
                frame.cached_selector = Some(out.clone());
            } else {
                frame.had_distilled_child = true;
            }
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
        let raw_packed = pack_tag_lower_u64(raw_bytes);
        let packed = if raw_packed != 0 && raw_bytes.last() != Some(&0) {
            raw_packed
        } else {
            0
        };

        let found = if packed != 0 {
            if self.stack.last().is_some_and(|f| f.tag_packed == packed) {
                self.pop_frame();
                return;
            }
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
        let raw_packed = pack_tag_lower_u64(raw_name_bytes);
        let packed = if raw_packed != 0 && raw_name_bytes.last() != Some(&0) {
            raw_packed
        } else {
            0
        };
        let raw_name_cow = if packed == 0 {
            bytes_to_cow_str(raw_name_bytes)
        } else {
            Cow::Borrowed("")
        };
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
                    cached_selector: None,
                    had_distilled_child: false,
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

        let is_non_rendered_tag = crate::engine_constants::is_non_rendered_packed(packed);
        if is_non_rendered_tag {
            if !void_or_self {
                let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                self.stack.push(DistillFrame {
                    tag_packed: packed,
                    tag_lower: None,
                    child_count: 0,
                    nth_child,
                    anchor_id: None,
                    cached_selector: None,
                    had_distilled_child: false,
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

        // Specialized zero-overhead fast path for non-AI tags (span, li, p, div, td, code, ...):
        // avoids initializing 232-byte `ScannedRawAttrs` and checking irrelevant AI attributes.
        if !is_intrinsic_ai_tag(packed, self.options.include_landmarks) {
            let non_ai = if attr_bytes.is_empty() {
                NonAiScan::Plain { id: None }
            } else {
                scan_non_ai_attrs(attr_bytes)
            };
            match non_ai {
                NonAiScan::Hidden => {
                    if !void_or_self {
                        let child_in_foreign =
                            next_foreign_state(parent_in_foreign, packed, raw_name);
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
                            cached_selector: None,
                            had_distilled_child: false,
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
                NonAiScan::Plain { id } => {
                    let mut stable_id: Option<SmolStr> = None;
                    if let Some(raw_id_bytes) = id {
                        let raw_id_cow = bytes_to_cow_str(raw_id_bytes);
                        let decoded_id = decode_entity_cow(raw_id_cow.as_ref());
                        let id_str = decoded_id.trim();
                        if !id_str.is_empty() && !is_volatile_id(id_str) {
                            stable_id = self.seen_ids.insert_str_ret(id_str);
                        }
                    }
                    if !void_or_self {
                        let child_in_foreign =
                            next_foreign_state(parent_in_foreign, packed, raw_name);
                        let tag_lower = if packed != 0 {
                            None
                        } else {
                            let mut lower_buf = [0u8; 32];
                            Some(SmolStr::new(
                                to_lower_stack(raw_name, &mut lower_buf).as_ref(),
                            ))
                        };
                        self.stack.push(DistillFrame {
                            tag_packed: packed,
                            tag_lower,
                            child_count: 0,
                            nth_child,
                            anchor_id: stable_id,
                            cached_selector: None,
                            had_distilled_child: false,
                            hidden: false,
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
                NonAiScan::BecameAi => {}
            }
        }

        // Zero-alloc single-pass byte-slice attribute scan (no upfront UTF-8 scan or SmallVec).
        let scanned = if attr_bytes.is_empty() {
            ScannedRawAttrs::default()
        } else {
            scan_raw_attrs_direct(packed, attr_bytes)
        };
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
                    cached_selector: None,
                    had_distilled_child: false,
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
        let mut stable_id: Option<SmolStr> = None;
        if let Some(raw_id_bytes) = scanned.id {
            let raw_id_cow = bytes_to_cow_str(raw_id_bytes);
            let decoded_id = decode_entity_cow(raw_id_cow.as_ref());
            let id_str = decoded_id.trim();
            if !id_str.is_empty() && !is_volatile_id(id_str) {
                stable_id = self.seen_ids.insert_str_ret(id_str);
            }
        }

        let mut text_target_index: Option<usize> = None;
        let mut text_into_value = false;

        let role_decoded = scanned.role.and_then(|vb| {
            let vc = bytes_to_cow_str(vb);
            let d = decode_entity_cow(vc.as_ref());
            let t = d.trim();
            if t.is_empty() {
                None
            } else {
                Some(SmolStr::new(t.to_ascii_lowercase()))
            }
        });
        let input_type_decoded = scanned.input_type.map(|vb| {
            let vc = bytes_to_cow_str(vb);
            let d = decode_entity_cow(vc.as_ref());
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

        let mut long_tag_lower: Option<SmolStr> = None;

        if interactive || landmark {
            if self.elements.len() >= self.options.max_elements {
                self.truncated = true;
                self.aborted = true;
                return RawTextTransition::None;
            }

            let tag_lower_smol = if packed != 0 {
                packed_tag_to_smolstr(packed)
            } else {
                let mut lower_buf = [0u8; 32];
                let s = SmolStr::new(to_lower_stack(raw_name, &mut lower_buf).as_ref());
                long_tag_lower = Some(s.clone());
                s
            };

            let selector = self.synthesize_selector(
                &tag_lower_smol,
                nth_child,
                stable_id.as_deref(),
                &scanned,
            );

            // Decode only the highest-priority non-empty label attribute without double-allocating.
            let label = first_non_empty_label(
                &[
                    scanned.aria_label,
                    scanned.title,
                    scanned.placeholder,
                    scanned.alt,
                    scanned.name,
                ],
                self.options.max_text_length,
            );

            let checked = if packed == TAG_INPUT
                && input_type_decoded
                    .as_deref()
                    .is_some_and(|t| t == "checkbox" || t == "radio")
            {
                Some(scanned.has_checked)
            } else {
                None
            };

            let value = scanned.value.map(decode_attr_owned);
            let href = if packed == TAG_A {
                scanned.href.map(decode_attr_owned)
            } else {
                None
            };

            let el_index = self.elements.len();
            let can_collect = self.options.max_text_length > 0;
            let needs_inner_text =
                can_collect && !void_or_self && label.is_empty() && packed != TAG_TEXTAREA;
            let needs_textarea_val =
                can_collect && !void_or_self && packed == TAG_TEXTAREA && value.is_none();

            self.elements.push(StreamDistilledElement {
                selector,
                tag: tag_lower_smol,
                role: role_decoded,
                label,
                value,
                checked,
                disabled: scanned.disabled,
                href,
                interactive,
            });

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
                    has_non_ascii: false,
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
                    has_non_ascii: false,
                });
            }
        }

        if !void_or_self {
            let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            let tag_lower = if packed != 0 {
                None
            } else {
                Some(long_tag_lower.unwrap_or_else(|| {
                    let mut lower_buf = [0u8; 32];
                    SmolStr::new(to_lower_stack(raw_name, &mut lower_buf).as_ref())
                }))
            };
            self.stack.push(DistillFrame {
                tag_packed: packed,
                tag_lower,
                child_count: 0,
                nth_child,
                anchor_id: stable_id,
                cached_selector: None,
                had_distilled_child: false,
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
    let is_plaintext =
        std::str::from_utf8(&lower_bytes).is_ok_and(crate::engine_constants::is_rawtext_long);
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

#[inline]
fn commit_collector_into(elements: &mut [StreamDistilledElement], collector: TextCollector) {
    if collector.buf.is_empty() {
        return;
    }
    let mut final_text = collector.buf;
    if collector.has_non_ascii {
        let trimmed_end = final_text.trim_end().len();
        final_text.truncate(trimmed_end);
        let trimmed_start = final_text.len() - final_text.trim_start().len();
        if trimmed_start > 0 {
            final_text.drain(..trimmed_start);
        }
        if final_text.is_empty() {
            return;
        }
    }
    if collector.truncated {
        final_text.push('…');
    }
    if let Some(el) = elements.get_mut(collector.element_index) {
        if collector.into_value {
            if el.value.is_none() {
                el.value = Some(final_text);
            }
        } else if el.label.is_empty() {
            el.label = final_text;
        }
    }
}

/// Pushes a verified pure-ASCII non-whitespace run into `collector`. Returns
/// `true` if `collector` reached `limit` and became truncated.
#[inline]
fn push_ascii_run_into(
    collector: &mut TextCollector,
    run: &[u8],
    limit: usize,
    reserve_hint: usize,
) -> bool {
    if collector.last_was_space {
        if collector.chars >= limit {
            collector.truncated = true;
            return true;
        }
        collector.buf.push(' ');
        collector.chars += 1;
        collector.last_was_space = false;
    }
    let avail = limit - collector.chars;
    if avail == 0 {
        collector.truncated = true;
        return true;
    }
    if collector.buf.is_empty() {
        collector.buf.reserve(reserve_hint);
    }
    let take = run.len().min(avail);
    // SAFETY: Caller guarantees every byte in `run` is `< 0x80` (valid ASCII UTF-8).
    unsafe {
        collector.buf.as_mut_vec().extend_from_slice(&run[..take]);
    }
    collector.chars += take;
    if take < run.len() {
        collector.truncated = true;
        return true;
    }
    false
}

#[inline]
fn push_decoded_str_into(collector: &mut TextCollector, text: &str, limit: usize) -> bool {
    if text.is_ascii() {
        for &b in text.as_bytes() {
            if DISTILL_WS_LUT[b as usize] != 0 {
                if !collector.buf.is_empty() && !collector.last_was_space {
                    collector.last_was_space = true;
                }
                continue;
            }
            if collector.last_was_space {
                if collector.chars >= limit {
                    collector.truncated = true;
                    return true;
                }
                collector.buf.push(' ');
                collector.chars += 1;
                collector.last_was_space = false;
            }
            if collector.chars >= limit {
                collector.truncated = true;
                return true;
            }
            if collector.buf.is_empty() {
                collector.buf.reserve(text.len().max(32).min(limit + 3));
            }
            collector.buf.push(b as char);
            collector.chars += 1;
        }
    } else {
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
                    return true;
                }
                collector.buf.push(' ');
                collector.chars += 1;
                collector.last_was_space = false;
            }
            if collector.chars >= limit {
                collector.truncated = true;
                return true;
            }
            if collector.buf.is_empty() {
                collector.buf.reserve(text.len().max(32).min(limit + 3));
            }
            if !ch.is_ascii() {
                collector.has_non_ascii = true;
            }
            collector.buf.push(ch);
            collector.chars += 1;
        }
    }
    false
}

#[inline]
fn is_plain_ascii_no_amp(bytes: &[u8]) -> bool {
    let (chunks, rem) = bytes.as_chunks::<8>();
    for &chunk in chunks {
        let w = u64::from_le_bytes(chunk);
        if (w & crate::engine_constants::SWAR_HIGH_BITS) != 0 {
            return false;
        }
        let x = w ^ crate::engine_constants::SWAR_AMP_MASK; // '&' == 0x26
        if x.wrapping_sub(crate::engine_constants::SWAR_LOW_BITS)
            & !x
            & crate::engine_constants::SWAR_HIGH_BITS
            != 0
        {
            return false;
        }
    }
    for &b in rem {
        if b >= 0x80 || b == b'&' {
            return false;
        }
    }
    true
}

#[inline]
fn decode_attr_owned(bytes: &[u8]) -> String {
    if is_plain_ascii_no_amp(bytes) {
        // SAFETY: Every byte is strictly `< 0x80`, hence valid ASCII UTF-8.
        return unsafe { String::from_utf8_unchecked(bytes.to_vec()) };
    }
    decode_entity_cow(bytes_to_cow_str(bytes).as_ref()).into_owned()
}

/// Convenience one-shot HTML string distiller.
#[must_use]
pub fn distill_html(html: &str, options: &DistillOptions) -> StreamDistillResult {
    #[cfg(not(target_arch = "wasm32"))]
    {
        distill_bytes_oneshot(html.as_bytes(), options)
    }
    #[cfg(target_arch = "wasm32")]
    {
        let mut distiller = StreamingDistiller::new(options.clone());
        let _ = distiller.write_str(html);
        distiller.finish()
    }
}

/// Convenience one-shot HTML byte slice distiller.
#[must_use]
pub fn distill_html_bytes(html: &[u8], options: &DistillOptions) -> StreamDistillResult {
    #[cfg(not(target_arch = "wasm32"))]
    {
        distill_bytes_oneshot(html, options)
    }
    #[cfg(target_arch = "wasm32")]
    {
        let mut distiller = StreamingDistiller::new(options.clone());
        let _ = distiller.write(html);
        distiller.finish()
    }
}

#[cfg(not(target_arch = "wasm32"))]
use crate::engine_constants::DISTILL_ONESHOT_NAME_END;

#[cfg(not(target_arch = "wasm32"))]
struct BorrowedStringSet<'a> {
    buckets: Vec<u32>,
    entries: Vec<Cow<'a, str>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl<'a> BorrowedStringSet<'a> {
    #[inline]
    fn with_capacity(cap: usize) -> Self {
        let bucket_count = cap.next_power_of_two().max(16);
        Self {
            buckets: vec![0; bucket_count],
            entries: Vec::with_capacity((bucket_count * 7) / 10),
        }
    }

    #[inline]
    fn empty() -> Self {
        Self {
            buckets: Vec::new(),
            entries: Vec::new(),
        }
    }

    fn grow(&mut self) {
        let new_cap = (self.buckets.len() * 2).max(16);
        let mask = new_cap - 1;
        let mut next = vec![0u32; new_cap];
        for (i, entry) in self.entries.iter().enumerate() {
            let mut idx = CompactStringSet::hash_str(entry) & mask;
            while next[idx] != 0 {
                idx = (idx + 1) & mask;
            }
            next[idx] = (i as u32) + 1;
        }
        self.buckets = next;
    }

    #[inline]
    fn insert_cow_idx(&mut self, value: Cow<'a, str>) -> Option<u32> {
        if self.entries.len() * 10 >= self.buckets.len() * 7 {
            self.grow();
        }
        let mask = self.buckets.len() - 1;
        let mut idx = CompactStringSet::hash_str(&value) & mask;
        loop {
            let slot = self.buckets[idx];
            if slot == 0 {
                let entry_idx = self.entries.len() as u32;
                self.entries.push(value);
                self.buckets[idx] = entry_idx + 1;
                return Some(entry_idx);
            }
            if self.entries[(slot - 1) as usize].as_ref() == value.as_ref() {
                return None;
            }
            idx = (idx + 1) & mask;
        }
    }

    #[inline]
    fn get(&self, idx: u32) -> &str {
        self.entries[idx as usize].as_ref()
    }
}

#[cfg(not(target_arch = "wasm32"))]
const FRAME_HIDDEN: u8 = crate::engine_constants::DISTILL_FRAME_HIDDEN;
#[cfg(not(target_arch = "wasm32"))]
const FRAME_IN_FOREIGN: u8 = crate::engine_constants::DISTILL_FRAME_IN_FOREIGN;
#[cfg(not(target_arch = "wasm32"))]
const FRAME_HAD_DISTILLED: u8 = crate::engine_constants::DISTILL_FRAME_HAD_DISTILLED;
#[cfg(not(target_arch = "wasm32"))]
const FRAME_TEXT_VALUE: u8 = crate::engine_constants::DISTILL_FRAME_TEXT_VALUE;
#[cfg(not(target_arch = "wasm32"))]
const FRAME_IMPLICIT_CLOSEABLE: u8 = crate::engine_constants::DISTILL_FRAME_IMPLICIT_CLOSEABLE;
#[cfg(not(target_arch = "wasm32"))]
const NONE_U32: u32 = crate::engine_constants::DISTILL_NONE_U32;

#[cfg(not(target_arch = "wasm32"))]
use crate::engine_constants::is_implicit_closeable_packed;

#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy)]
struct FastFrame {
    tag_packed: u64,
    tag_start: u32,
    tag_len: u32,
    child_count: u32,
    nth_child: u32,
    anchor_id_idx: u32,
    cached_sel_idx: u32,
    text_target_index: u32,
    flags: u8,
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn decode_trimmed_cow(raw_bytes: &[u8]) -> Cow<'_, str> {
    if is_plain_ascii_no_amp(raw_bytes) {
        let t = trim_ascii_bytes(raw_bytes);
        // SAFETY: Every byte in `t` is verified `< 0x80` (pure ASCII UTF-8).
        return Cow::Borrowed(unsafe { std::str::from_utf8_unchecked(t) });
    }
    let cow = bytes_to_cow_str(raw_bytes);
    match decode_entity_cow(cow.as_ref()) {
        Cow::Borrowed(s) => {
            let trimmed = s.trim();
            match cow {
                Cow::Borrowed(orig) => {
                    let offset = trimmed.as_ptr() as usize - orig.as_ptr() as usize;
                    Cow::Borrowed(&orig[offset..offset + trimmed.len()])
                }
                Cow::Owned(_) => Cow::Owned(trimmed.to_owned()),
            }
        }
        Cow::Owned(s) => {
            let trimmed = s.trim();
            if trimmed.len() == s.len() {
                Cow::Owned(s)
            } else {
                Cow::Owned(trimmed.to_owned())
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
enum OneShotNonAi<'a> {
    Hidden(usize, bool),
    BecameAi,
    Plain(usize, bool, Option<&'a [u8]>),
}

/// Fused single-pass start-tag terminator + non-AI attribute scanner. Finds `>`,
/// `self_closing`, hidden triggers, `id`, and AI-promotion attributes in ONE pass.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn scan_non_ai_until_gt(bytes: &[u8], start: usize) -> Option<OneShotNonAi<'_>> {
    let len = bytes.len();
    if start < len && bytes[start] == b'>' {
        return Some(OneShotNonAi::Plain(start + 1, false, None));
    }
    let mut id: Option<&[u8]> = None;
    let mut i = start;
    let mut saw_slash = false;
    while i < len {
        let ws_start = i;
        while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
            i += 1;
        }
        if i > ws_start {
            saw_slash = false;
        }
        if i >= len {
            return None;
        }
        let b = bytes[i];
        if b == b'>' {
            return Some(OneShotNonAi::Plain(i + 1, saw_slash, id));
        }
        if b == b'/' {
            saw_slash = true;
            i += 1;
            continue;
        }
        saw_slash = false;
        let name_start = i;
        if bytes[i] == b'=' {
            i += 1;
        }
        while i < len && DISTILL_ONESHOT_NAME_END[bytes[i] as usize] == 0 {
            i += 1;
        }
        let k = &bytes[name_start..i];
        while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
            i += 1;
        }
        let mut hit_gt = false;
        let v: &[u8] = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let c = bytes[i];
            if c == b'>' {
                hit_gt = true;
                b""
            } else if c == b'"' || c == b'\'' {
                i += 1;
                let vs = i;
                let inline_end = (i + 12).min(len);
                let mut found_q = usize::MAX;
                while i < inline_end {
                    if bytes[i] == c {
                        found_q = i;
                        break;
                    }
                    i += 1;
                }
                if found_q == usize::MAX {
                    let rel = memchr::memchr(c, &bytes[i..])?;
                    let ve = i + rel;
                    i = ve + 1;
                    &bytes[vs..ve]
                } else {
                    i = found_q + 1;
                    &bytes[vs..found_q]
                }
            } else {
                let vs = i;
                while i < len && DISTILL_WS_LUT[bytes[i] as usize] == 0 && bytes[i] != b'>' {
                    i += 1;
                }
                &bytes[vs..i]
            }
        } else {
            b""
        };
        let b0 = k[0] | 0x20;
        match k.len() {
            2 => {
                if b0 == b'i' && (k[1] | 0x20) == b'd' && id.is_none() {
                    id = Some(v);
                }
            }
            4 => {
                if b0 == b'r' && k.eq_ignore_ascii_case(b"role") {
                    return Some(OneShotNonAi::BecameAi);
                }
            }
            5 => {
                if b0 == b's'
                    && k.eq_ignore_ascii_case(b"style")
                    && style_hides_element(bytes_to_cow_str(v).as_ref())
                {
                    let (te, sc) = if hit_gt {
                        (i + 1, false)
                    } else {
                        scan_tag_end(bytes, i)?
                    };
                    return Some(OneShotNonAi::Hidden(te, sc));
                }
            }
            6 => {
                if b0 == b'h' && k.eq_ignore_ascii_case(b"hidden") {
                    let (te, sc) = if hit_gt {
                        (i + 1, false)
                    } else {
                        scan_tag_end(bytes, i)?
                    };
                    return Some(OneShotNonAi::Hidden(te, sc));
                }
            }
            8 => {
                if b0 == b't'
                    && k.eq_ignore_ascii_case(b"tabindex")
                    && attr_trimmed_is_tabindex_focusable(v)
                {
                    return Some(OneShotNonAi::BecameAi);
                }
            }
            11 => {
                if b0 == b'a'
                    && k.eq_ignore_ascii_case(b"aria-hidden")
                    && attr_trimmed_eq_ignore_ascii_case(v, b"true")
                {
                    let (te, sc) = if hit_gt {
                        (i + 1, false)
                    } else {
                        scan_tag_end(bytes, i)?
                    };
                    return Some(OneShotNonAi::Hidden(te, sc));
                }
            }
            15 if b0 == b'c'
                && k.eq_ignore_ascii_case(b"contenteditable")
                && attr_trimmed_is_contenteditable(v) =>
            {
                return Some(OneShotNonAi::BecameAi);
            }
            _ => {}
        }
        if hit_gt {
            return Some(OneShotNonAi::Plain(i + 1, false, id));
        }
    }
    None
}

/// Fused single-pass start-tag terminator + full AI attribute scanner.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn scan_ai_until_gt(
    packed: u64,
    bytes: &[u8],
    start: usize,
) -> Option<(usize, bool, ScannedRawAttrs<'_>)> {
    let len = bytes.len();
    let mut out = ScannedRawAttrs::default();
    if start < len && bytes[start] == b'>' {
        return Some((start + 1, false, out));
    }
    let mut i = start;
    let mut saw_slash = false;
    while i < len {
        let ws_start = i;
        while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
            i += 1;
        }
        if i > ws_start {
            saw_slash = false;
        }
        if i >= len {
            return None;
        }
        let b = bytes[i];
        if b == b'>' {
            return Some((i + 1, saw_slash, out));
        }
        if b == b'/' {
            saw_slash = true;
            i += 1;
            continue;
        }
        saw_slash = false;
        let name_start = i;
        if bytes[i] == b'=' {
            i += 1;
        }
        while i < len && DISTILL_ONESHOT_NAME_END[bytes[i] as usize] == 0 {
            i += 1;
        }
        let k = &bytes[name_start..i];
        while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
            i += 1;
        }
        let mut hit_gt = false;
        let v: &[u8] = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let c = bytes[i];
            if c == b'>' {
                hit_gt = true;
                b""
            } else if c == b'"' || c == b'\'' {
                i += 1;
                let vs = i;
                let inline_end = (i + 12).min(len);
                let mut found_q = usize::MAX;
                while i < inline_end {
                    if bytes[i] == c {
                        found_q = i;
                        break;
                    }
                    i += 1;
                }
                if found_q == usize::MAX {
                    let rel = memchr::memchr(c, &bytes[i..])?;
                    let ve = i + rel;
                    i = ve + 1;
                    &bytes[vs..ve]
                } else {
                    i = found_q + 1;
                    &bytes[vs..found_q]
                }
            } else {
                let vs = i;
                while i < len && DISTILL_WS_LUT[bytes[i] as usize] == 0 && bytes[i] != b'>' {
                    i += 1;
                }
                &bytes[vs..i]
            }
        } else {
            b""
        };
        let b0 = k[0] | 0x20;
        match k.len() {
            2 => {
                if b0 == b'i' && (k[1] | 0x20) == b'd' && out.id.is_none() {
                    out.id = Some(v);
                }
            }
            3 => {
                if b0 == b'a' && k.eq_ignore_ascii_case(b"alt") {
                    out.alt = Some(v);
                }
            }
            4 => {
                let w = u32::from_le_bytes([k[0], k[1], k[2], k[3]])
                    | crate::engine_constants::SWAR_ASCII_CASE_32;
                if w == u32::from_le_bytes(*b"href") {
                    out.href = Some(v);
                } else if w == u32::from_le_bytes(*b"role") {
                    out.role = Some(v);
                } else if w == u32::from_le_bytes(*b"name") {
                    out.name = Some(v);
                } else if packed == TAG_INPUT && w == u32::from_le_bytes(*b"type") {
                    out.input_type = Some(v);
                }
            }
            5 => {
                if b0 == b'c' {
                    if hit_gt {
                        return Some((i + 1, false, out));
                    }
                    continue;
                }
                if b0 == b's' && k.eq_ignore_ascii_case(b"style") {
                    if style_hides_element(bytes_to_cow_str(v).as_ref()) {
                        out.hidden = true;
                        let (te, sc) = if hit_gt {
                            (i + 1, false)
                        } else {
                            scan_tag_end(bytes, i)?
                        };
                        return Some((te, sc, out));
                    }
                } else if b0 == b't' && k.eq_ignore_ascii_case(b"title") {
                    out.title = Some(v);
                } else if b0 == b'v'
                    && matches!(packed, TAG_INPUT | TAG_TEXTAREA | TAG_SELECT)
                    && k.eq_ignore_ascii_case(b"value")
                {
                    out.value = Some(v);
                }
            }
            6..=8 => match crate::engine_constants::pack_lower_u64(k) {
                PATTR_HIDDEN => {
                    out.hidden = true;
                    let (te, sc) = if hit_gt {
                        (i + 1, false)
                    } else {
                        scan_tag_end(bytes, i)?
                    };
                    return Some((te, sc, out));
                }
                PATTR_CHECKED => out.has_checked = true,
                PATTR_DATA_CY if out.data_cy.is_none() => {
                    out.data_cy = Some(v);
                }
                PATTR_DISABLED => out.disabled = true,
                PATTR_TABINDEX if attr_trimmed_is_tabindex_focusable(v) => {
                    out.tabindex_focusable = true;
                }
                _ => {}
            },
            9 => {
                if b0 == b'd' && k.eq_ignore_ascii_case(b"data-test") && out.data_test.is_none() {
                    out.data_test = Some(v);
                }
            }
            10 => {
                if b0 == b'a' && k.eq_ignore_ascii_case(b"aria-label") {
                    out.aria_label = Some(v);
                }
            }
            11 => {
                if b0 == b'a' && k.eq_ignore_ascii_case(b"aria-hidden") {
                    if attr_trimmed_eq_ignore_ascii_case(v, b"true") {
                        out.hidden = true;
                        let (te, sc) = if hit_gt {
                            (i + 1, false)
                        } else {
                            scan_tag_end(bytes, i)?
                        };
                        return Some((te, sc, out));
                    }
                } else if b0 == b'd'
                    && k.eq_ignore_ascii_case(b"data-testid")
                    && out.data_testid.is_none()
                {
                    out.data_testid = Some(v);
                } else if b0 == b'p' && k.eq_ignore_ascii_case(b"placeholder") {
                    out.placeholder = Some(v);
                }
            }
            13 => {
                if b0 == b'a'
                    && k.eq_ignore_ascii_case(b"aria-disabled")
                    && attr_trimmed_eq_ignore_ascii_case(v, b"true")
                {
                    out.disabled = true;
                }
            }
            15 if b0 == b'c'
                && k.eq_ignore_ascii_case(b"contenteditable")
                && attr_trimmed_is_contenteditable(v) =>
            {
                out.contenteditable = true;
            }
            _ => {}
        }
        if hit_gt {
            return Some((i + 1, false, out));
        }
    }
    None
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn skip_rawtext_oneshot(html: &[u8], start: usize, tag_bytes: &[u8]) -> Option<usize> {
    let tlen = tag_bytes.len();
    let len = html.len();
    let mut search = start;
    while search < len {
        let rel = memchr::memchr(b'<', &html[search..])?;
        let lt = search + rel;
        if lt + 2 + tlen >= len {
            return None;
        }
        if html[lt + 1] == b'/' && html[lt + 2..lt + 2 + tlen].eq_ignore_ascii_case(tag_bytes) {
            let after = html[lt + 2 + tlen];
            if after == b'>' || after == b'/' || after.is_ascii_whitespace() {
                return Some(lt);
            }
        }
        search = lt + 1;
    }
    None
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn push_oneshot_text(
    bytes: &[u8],
    limit: usize,
    active_collectors: &mut SmallVec<[TextCollector; 8]>,
    elements: &mut [StreamDistilledElement],
) {
    if active_collectors.is_empty() || bytes.is_empty() || limit == 0 {
        return;
    }
    let len = bytes.len();
    let mut i = 0usize;

    // Ultra-fast single-collector path (95%+ of calls once outer landmarks commit).
    if active_collectors.len() == 1 {
        let collector = &mut active_collectors[0];
        let mut chars = collector.chars;
        let mut last_ws = collector.last_was_space;
        while i < len {
            let cls = DISTILL_TEXT_LUT[bytes[i] as usize];
            if cls == 1 {
                i += 1;
                while i < len && DISTILL_TEXT_LUT[bytes[i] as usize] == 1 {
                    i += 1;
                }
                if !collector.buf.is_empty() {
                    last_ws = true;
                }
                continue;
            }
            if cls == 2 {
                collector.chars = chars;
                collector.last_was_space = last_ws;
                let rem = bytes_to_cow_str(&bytes[i..]);
                let decoded = decode_entity_cow(rem.as_ref());
                if push_decoded_str_into(collector, decoded.as_ref(), limit) {
                    let c = active_collectors.pop().unwrap();
                    commit_collector_into(elements, c);
                }
                return;
            }
            let run_start = i;
            i += 1;
            while i < len && DISTILL_TEXT_LUT[bytes[i] as usize] == 0 {
                i += 1;
            }
            if last_ws {
                if chars >= limit {
                    collector.chars = chars;
                    collector.last_was_space = true;
                    collector.truncated = true;
                    let c = active_collectors.pop().unwrap();
                    commit_collector_into(elements, c);
                    return;
                }
                collector.buf.push(' ');
                chars += 1;
                last_ws = false;
            }
            let avail = limit - chars;
            if avail == 0 {
                collector.chars = chars;
                collector.last_was_space = false;
                collector.truncated = true;
                let c = active_collectors.pop().unwrap();
                commit_collector_into(elements, c);
                return;
            }
            if collector.buf.is_empty() {
                collector
                    .buf
                    .reserve((len - run_start).max(32).min(limit + 3));
            }
            let run_len = i - run_start;
            let take = run_len.min(avail);
            // SAFETY: Every byte in `bytes[run_start..run_start + take]` had
            // `DISTILL_TEXT_LUT[b] == 0`, guaranteeing `b < 0x80` (valid UTF-8).
            unsafe {
                collector
                    .buf
                    .as_mut_vec()
                    .extend_from_slice(&bytes[run_start..run_start + take]);
            }
            chars += take;
            if take < run_len {
                collector.chars = chars;
                collector.last_was_space = false;
                collector.truncated = true;
                let c = active_collectors.pop().unwrap();
                commit_collector_into(elements, c);
                return;
            }
        }
        collector.chars = chars;
        collector.last_was_space = last_ws;
        return;
    }

    let mut any_truncated = false;
    while i < len && !active_collectors.is_empty() {
        let cls = DISTILL_TEXT_LUT[bytes[i] as usize];
        if cls == 1 {
            i += 1;
            while i < len && DISTILL_TEXT_LUT[bytes[i] as usize] == 1 {
                i += 1;
            }
            for collector in active_collectors.iter_mut() {
                if !collector.buf.is_empty() {
                    collector.last_was_space = true;
                }
            }
            continue;
        }
        if cls == 2 {
            if any_truncated {
                let mut idx = 0;
                while idx < active_collectors.len() {
                    if active_collectors[idx].truncated {
                        let c = active_collectors.remove(idx);
                        commit_collector_into(elements, c);
                    } else {
                        idx += 1;
                    }
                }
            }
            if active_collectors.is_empty() {
                return;
            }
            let rem = bytes_to_cow_str(&bytes[i..]);
            let decoded = decode_entity_cow(rem.as_ref());
            let text = decoded.as_ref();
            let mut trunc = false;
            for collector in active_collectors.iter_mut() {
                if push_decoded_str_into(collector, text, limit) {
                    trunc = true;
                }
            }
            if trunc {
                let mut idx = 0;
                while idx < active_collectors.len() {
                    if active_collectors[idx].truncated {
                        let c = active_collectors.remove(idx);
                        commit_collector_into(elements, c);
                    } else {
                        idx += 1;
                    }
                }
            }
            return;
        }
        let run_start = i;
        i += 1;
        while i < len && DISTILL_TEXT_LUT[bytes[i] as usize] == 0 {
            i += 1;
        }
        let run = &bytes[run_start..i];
        let hint = (len - run_start).max(32).min(limit + 3);
        for collector in active_collectors.iter_mut() {
            if !collector.truncated && push_ascii_run_into(collector, run, limit, hint) {
                any_truncated = true;
            }
        }
        if any_truncated {
            let mut idx = 0;
            while idx < active_collectors.len() {
                if active_collectors[idx].truncated {
                    let c = active_collectors.remove(idx);
                    commit_collector_into(elements, c);
                } else {
                    idx += 1;
                }
            }
            any_truncated = false;
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn pop_fast_frame(
    stack: &mut SmallVec<[FastFrame; 32]>,
    active_collectors: &mut SmallVec<[TextCollector; 8]>,
    elements: &mut [StreamDistilledElement],
) {
    if let Some(frame) = stack.pop() {
        if frame.text_target_index != NONE_U32 && !active_collectors.is_empty() {
            let el_idx = frame.text_target_index as usize;
            let into_val = (frame.flags & FRAME_TEXT_VALUE) != 0;
            if let Some(pos) = active_collectors
                .iter()
                .rposition(|c| c.element_index == el_idx && c.into_value == into_val)
            {
                let collector = active_collectors.remove(pos);
                commit_collector_into(elements, collector);
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::too_many_arguments)]
fn synthesize_selector_oneshot<'a>(
    html: &'a [u8],
    stack: &mut [FastFrame],
    seen_ids: &BorrowedStringSet<'a>,
    seen_test_attrs: &mut BorrowedStringSet<'a>,
    cached_selectors: &mut Vec<String>,
    tag_lower: &str,
    nth_child: u32,
    stable_id_idx: u32,
    scanned: &ScannedRawAttrs<'a>,
) -> String {
    if stable_id_idx != NONE_U32 {
        let id = seen_ids.get(stable_id_idx);
        let mut out = String::with_capacity(id.len() + 1);
        out.push('#');
        push_css_ident(&mut out, id);
        return out;
    }
    if scanned.data_testid.is_some() || scanned.data_test.is_some() || scanned.data_cy.is_some() {
        for (attr_name, raw_opt) in [
            ("data-testid", scanned.data_testid),
            ("data-test", scanned.data_test),
            ("data-cy", scanned.data_cy),
        ] {
            if let Some(raw_bytes) = raw_opt {
                let val = decode_trimmed_cow(raw_bytes);
                let trimmed = val.as_ref();
                if !trimmed.is_empty() {
                    let mut key = String::with_capacity(attr_name.len() + 1 + trimmed.len());
                    key.push_str(attr_name);
                    key.push('=');
                    key.push_str(trimmed);
                    if seen_test_attrs.insert_cow_idx(Cow::Owned(key)).is_some() {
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
    }

    let stack_len = stack.len();
    let mut base = stack_len;
    let mut i = stack_len;
    while i > 0 {
        i -= 1;
        if stack[i].cached_sel_idx != NONE_U32 || stack[i].anchor_id_idx != NONE_U32 {
            base = i;
            break;
        }
    }
    let mut out = if base < stack_len {
        let cidx = stack[base].cached_sel_idx;
        if cidx == NONE_U32 {
            let aid = seen_ids.get(stack[base].anchor_id_idx);
            let mut s = String::with_capacity(
                aid.len() + 1 + (stack_len - base) * 20 + tag_lower.len() + 18,
            );
            s.push('#');
            push_css_ident(&mut s, aid);
            if (stack[base].flags & FRAME_HAD_DISTILLED) != 0 {
                let new_idx = cached_selectors.len() as u32;
                cached_selectors.push(s.clone());
                stack[base].cached_sel_idx = new_idx;
            } else {
                stack[base].flags |= FRAME_HAD_DISTILLED;
            }
            s
        } else {
            let cached = &cached_selectors[cidx as usize];
            let mut s = String::with_capacity(
                cached.len() + (stack_len - base) * 20 + tag_lower.len() + 18,
            );
            s.push_str(cached);
            s
        }
    } else {
        String::with_capacity(stack_len * 20 + tag_lower.len() + 18)
    };
    let start = if base < stack_len { base + 1 } else { 0 };
    for frame in &mut stack[start..] {
        if !out.is_empty() {
            out.push_str(" > ");
        }
        if frame.tag_packed != 0 {
            push_packed_tag(&mut out, frame.tag_packed);
        } else {
            let raw = &html[frame.tag_start as usize..(frame.tag_start + frame.tag_len) as usize];
            let cow = bytes_to_cow_str(raw);
            let mut lower_buf = [0u8; 32];
            out.push_str(to_lower_stack(cow.as_ref(), &mut lower_buf).as_ref());
        }
        out.push_str(":nth-child(");
        push_usize(&mut out, frame.nth_child as usize);
        out.push(')');
        if (frame.flags & FRAME_HAD_DISTILLED) != 0 {
            let new_idx = cached_selectors.len() as u32;
            cached_selectors.push(out.clone());
            frame.cached_sel_idx = new_idx;
        } else {
            frame.flags |= FRAME_HAD_DISTILLED;
        }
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

/// Fused single-pass one-shot HTML distiller (no `ChunkedHtmlScanner` double-pass,
/// zero-Drop 40-byte `FastFrame`, borrowed `Cow<'a, str>` ID dedup).
#[cfg(not(target_arch = "wasm32"))]
fn distill_bytes_oneshot(html: &[u8], options: &DistillOptions) -> StreamDistillResult {
    let elem_cap = options.max_elements.min(512);
    let mut elements: Vec<StreamDistilledElement> = Vec::with_capacity(elem_cap);
    let mut stack: SmallVec<[FastFrame; 32]> = SmallVec::new();
    let mut active_collectors: SmallVec<[TextCollector; 8]> = SmallVec::new();
    let mut seen_ids = BorrowedStringSet::with_capacity(512);
    let mut seen_test_attrs = BorrowedStringSet::empty();
    let mut cached_selectors: Vec<String> = Vec::with_capacity(64);

    let mut root_child_count: u32 = 0;
    let mut total_elements: usize = 0;
    let mut truncated = false;

    let len = html.len();
    let mut pos = 0usize;
    let mut simd = StructBlockScanner::new(html);
    let max_elements = options.max_elements;
    let max_text_length = options.max_text_length;
    let include_landmarks = options.include_landmarks;

    while pos < len {
        let Some(lt) = simd.next_lt(pos) else {
            if !active_collectors.is_empty()
                && stack.last().is_none_or(|f| (f.flags & FRAME_HIDDEN) == 0)
            {
                push_oneshot_text(
                    &html[pos..],
                    max_text_length,
                    &mut active_collectors,
                    &mut elements,
                );
            }
            break;
        };
        if lt > pos
            && !active_collectors.is_empty()
            && stack.last().is_none_or(|f| (f.flags & FRAME_HIDDEN) == 0)
        {
            push_oneshot_text(
                &html[pos..lt],
                max_text_length,
                &mut active_collectors,
                &mut elements,
            );
        }
        if lt + 1 >= len {
            if !active_collectors.is_empty()
                && stack.last().is_none_or(|f| (f.flags & FRAME_HIDDEN) == 0)
            {
                push_oneshot_text(
                    &html[lt..],
                    max_text_length,
                    &mut active_collectors,
                    &mut elements,
                );
            }
            break;
        }
        let b1 = html[lt + 1];
        if b1 == b'!' {
            if lt + 4 <= len && html[lt + 2] == b'-' && html[lt + 3] == b'-' {
                let body = lt + 4;
                if body < len && html[body] == b'>' {
                    pos = body + 1;
                    continue;
                }
                if body + 1 < len && html[body] == b'-' && html[body + 1] == b'>' {
                    pos = body + 2;
                    continue;
                }
                let mut scan = body;
                let mut closed = false;
                while scan < len {
                    let Some(r) = memchr::memchr(b'>', &html[scan..]) else {
                        break;
                    };
                    let gt = scan + r;
                    if (gt >= body + 2 && html[gt - 1] == b'-' && html[gt - 2] == b'-')
                        || (gt >= body + 3
                            && html[gt - 1] == b'!'
                            && html[gt - 2] == b'-'
                            && html[gt - 3] == b'-')
                    {
                        pos = gt + 1;
                        closed = true;
                        break;
                    }
                    scan = gt + 1;
                }
                if !closed {
                    break;
                }
                continue;
            }
            if let Some(r) = memchr::memchr(b'>', &html[lt + 2..]) {
                pos = lt + 2 + r + 1;
                continue;
            }
            break;
        }
        if b1 == b'?' {
            if let Some(r) = memchr::memchr(b'>', &html[lt + 2..]) {
                pos = lt + 2 + r + 1;
                continue;
            }
            break;
        }
        if b1 == b'/' {
            // Single-pass end-tag name pack + `>` scan (avoids memchr call on </a>, </span>, </li>).
            let (mut name_end, mut raw_packed) = read_tag_swar(html, lt + 2);
            let gt = if name_end < len && html[name_end] == b'>' {
                name_end
            } else {
                // Match `StreamingDistiller::on_end_tag`: `/` is not an end-tag name terminator.
                if name_end < len && html[name_end] == b'/' {
                    while name_end < len
                        && html[name_end] != b'>'
                        && DISTILL_WS_LUT[html[name_end] as usize] == 0
                    {
                        name_end += 1;
                    }
                    raw_packed = pack_tag_lower_u64(&html[lt + 2..name_end]);
                }
                let mut g = name_end;
                while g < len && html[g] != b'>' {
                    g += 1;
                }
                if g >= len {
                    break;
                }
                g
            };
            let tag_end = gt + 1;
            if name_end > lt + 2 {
                let raw_bytes = &html[lt + 2..name_end];
                let packed = if raw_packed != 0 && raw_bytes.last() != Some(&0) {
                    raw_packed
                } else {
                    0
                };
                if packed != 0 {
                    if stack.last().is_some_and(|f| f.tag_packed == packed) {
                        pop_fast_frame(&mut stack, &mut active_collectors, &mut elements);
                    } else if let Some(found) = stack.iter().rposition(|f| f.tag_packed == packed) {
                        while stack.len() > found {
                            pop_fast_frame(&mut stack, &mut active_collectors, &mut elements);
                        }
                    }
                } else {
                    let raw_cow = bytes_to_cow_str(raw_bytes);
                    let raw_name = raw_cow.as_ref();
                    if let Some(found) = stack.iter().rposition(|f| {
                        f.tag_packed == 0 && {
                            let fs =
                                &html[f.tag_start as usize..(f.tag_start + f.tag_len) as usize];
                            bytes_to_cow_str(fs).eq_ignore_ascii_case(raw_name)
                        }
                    }) {
                        while stack.len() > found {
                            pop_fast_frame(&mut stack, &mut active_collectors, &mut elements);
                        }
                    }
                }
            }
            pos = tag_end;
            continue;
        }
        if !b1.is_ascii_alphabetic() {
            if !active_collectors.is_empty()
                && stack.last().is_none_or(|f| (f.flags & FRAME_HIDDEN) == 0)
            {
                push_oneshot_text(
                    &html[lt..=lt],
                    max_text_length,
                    &mut active_collectors,
                    &mut elements,
                );
            }
            pos = lt + 1;
            continue;
        }

        // Start tag: read tag name in one pass.
        let (name_end, raw_packed) = read_tag_swar(html, lt + 1);
        if name_end >= len {
            if !active_collectors.is_empty()
                && stack.last().is_none_or(|f| (f.flags & FRAME_HIDDEN) == 0)
            {
                push_oneshot_text(
                    &html[lt..],
                    max_text_length,
                    &mut active_collectors,
                    &mut elements,
                );
            }
            break;
        }
        let raw_name_bytes = &html[lt + 1..name_end];
        let packed = if raw_packed != 0 && raw_name_bytes.last() != Some(&0) {
            raw_packed
        } else {
            0
        };
        let raw_name_cow = if packed == 0 {
            bytes_to_cow_str(raw_name_bytes)
        } else {
            Cow::Borrowed("")
        };
        let raw_name = raw_name_cow.as_ref();

        let parent_hidden = stack.last().is_some_and(|f| (f.flags & FRAME_HIDDEN) != 0);
        let top_will_close = parent_hidden
            && stack.last().is_some_and(|top| {
                (top.flags & FRAME_IMPLICIT_CLOSEABLE) != 0
                    && should_implicitly_close(top.tag_packed, packed, raw_name)
            });
        let is_non_rendered_tag = crate::engine_constants::is_non_rendered_packed(packed);

        // Determine tag_end + attributes in a SINGLE pass (or skip attr parsing when hidden).
        let (tag_end, self_closing, scanned_opt, plain_id, attr_hidden) =
            if (parent_hidden && !top_will_close) || is_non_rendered_tag {
                let Some((te, sc)) = scan_tag_end(html, name_end) else {
                    if !active_collectors.is_empty() && !parent_hidden {
                        push_oneshot_text(
                            &html[lt..],
                            max_text_length,
                            &mut active_collectors,
                            &mut elements,
                        );
                    }
                    break;
                };
                (te, sc, None, None, true)
            } else if !is_intrinsic_ai_tag(packed, include_landmarks) {
                let Some(non_ai) = scan_non_ai_until_gt(html, name_end) else {
                    if !active_collectors.is_empty() && !parent_hidden {
                        push_oneshot_text(
                            &html[lt..],
                            max_text_length,
                            &mut active_collectors,
                            &mut elements,
                        );
                    }
                    break;
                };
                match non_ai {
                    OneShotNonAi::Hidden(te, sc) => (te, sc, None, None, true),
                    OneShotNonAi::Plain(te, sc, id) => (te, sc, None, id, false),
                    OneShotNonAi::BecameAi => {
                        let Some((te, sc, scanned)) = scan_ai_until_gt(packed, html, name_end)
                        else {
                            if !active_collectors.is_empty() && !parent_hidden {
                                push_oneshot_text(
                                    &html[lt..],
                                    max_text_length,
                                    &mut active_collectors,
                                    &mut elements,
                                );
                            }
                            break;
                        };
                        let h = scanned.hidden;
                        (te, sc, Some(scanned), None, h)
                    }
                }
            } else {
                let Some((te, sc, scanned)) = scan_ai_until_gt(packed, html, name_end) else {
                    if !active_collectors.is_empty() && !parent_hidden {
                        push_oneshot_text(
                            &html[lt..],
                            max_text_length,
                            &mut active_collectors,
                            &mut elements,
                        );
                    }
                    break;
                };
                let h = scanned.hidden;
                (te, sc, Some(scanned), None, h)
            };

        pos = tag_end;

        // Implicit end-tag closing (only checks tags in the WHATWG implicit-close table).
        while let Some(top) = stack.last() {
            if (top.flags & FRAME_IMPLICIT_CLOSEABLE) != 0
                && should_implicitly_close(top.tag_packed, packed, raw_name)
            {
                pop_fast_frame(&mut stack, &mut active_collectors, &mut elements);
            } else {
                break;
            }
        }

        let nth_child = if let Some(parent) = stack.last_mut() {
            parent.child_count = parent.child_count.saturating_add(1);
            parent.child_count
        } else {
            root_child_count = root_child_count.saturating_add(1);
            root_child_count
        };
        total_elements = total_elements.saturating_add(1);

        let cur_parent_hidden = stack.last().is_some_and(|f| (f.flags & FRAME_HIDDEN) != 0);
        let parent_in_foreign = stack
            .last()
            .is_some_and(|f| (f.flags & FRAME_IN_FOREIGN) != 0);
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);

        if cur_parent_hidden || is_non_rendered_tag || attr_hidden {
            if !void_or_self {
                let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                let mut flags = FRAME_HIDDEN;
                if child_in_foreign {
                    flags |= FRAME_IN_FOREIGN;
                } else if is_implicit_closeable_packed(packed) {
                    flags |= FRAME_IMPLICIT_CLOSEABLE;
                }
                stack.push(FastFrame {
                    tag_packed: packed,
                    tag_start: (lt + 1) as u32,
                    tag_len: raw_name_bytes.len() as u32,
                    child_count: 0,
                    nth_child,
                    anchor_id_idx: NONE_U32,
                    cached_sel_idx: NONE_U32,
                    text_target_index: NONE_U32,
                    flags,
                });
                if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                    if packed == 0 && crate::engine_constants::is_rawtext_long(raw_name) {
                        break;
                    }
                    if let Some(close_lt) = skip_rawtext_oneshot(html, pos, raw_name_bytes) {
                        pos = close_lt;
                    } else {
                        break;
                    }
                }
            }
            continue;
        }

        // Fast path for non-AI plain elements.
        let Some(scanned) = scanned_opt else {
            let mut stable_id_idx = NONE_U32;
            if let Some(raw_id_bytes) = plain_id {
                let id_cow = decode_trimmed_cow(raw_id_bytes);
                if !id_cow.is_empty() && !is_volatile_id(id_cow.as_ref()) {
                    if let Some(idx) = seen_ids.insert_cow_idx(id_cow) {
                        stable_id_idx = idx;
                    }
                }
            }
            if !void_or_self {
                let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                let mut flags = 0u8;
                if child_in_foreign {
                    flags |= FRAME_IN_FOREIGN;
                } else if is_implicit_closeable_packed(packed) {
                    flags |= FRAME_IMPLICIT_CLOSEABLE;
                }
                stack.push(FastFrame {
                    tag_packed: packed,
                    tag_start: (lt + 1) as u32,
                    tag_len: raw_name_bytes.len() as u32,
                    child_count: 0,
                    nth_child,
                    anchor_id_idx: stable_id_idx,
                    cached_sel_idx: NONE_U32,
                    text_target_index: NONE_U32,
                    flags,
                });
                if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                    if packed == 0 && crate::engine_constants::is_rawtext_long(raw_name) {
                        break;
                    }
                    if let Some(close_lt) = skip_rawtext_oneshot(html, pos, raw_name_bytes) {
                        pos = close_lt;
                    } else {
                        break;
                    }
                }
            }
            continue;
        };

        // Track stable unique `#id` (zero-copy borrowed into `seen_ids`).
        let mut stable_id_idx = NONE_U32;
        if let Some(idx) = scanned
            .id
            .map(decode_trimmed_cow)
            .filter(|id_cow| !id_cow.is_empty() && !is_volatile_id(id_cow.as_ref()))
            .and_then(|id_cow| seen_ids.insert_cow_idx(id_cow))
        {
            stable_id_idx = idx;
        }

        let role_decoded = scanned.role.and_then(|vb| {
            let d = decode_trimmed_cow(vb);
            let t = d.as_ref();
            if t.is_empty() {
                None
            } else {
                let mut lower_buf = [0u8; 32];
                Some(SmolStr::new(to_lower_stack(t, &mut lower_buf).as_ref()))
            }
        });
        let input_type_decoded = scanned.input_type.map(|vb| {
            let d = decode_trimmed_cow(vb);
            let mut lower_buf = [0u8; 32];
            SmolStr::new(to_lower_stack(d.as_ref(), &mut lower_buf).as_ref())
        });

        let interactive = is_interactive_raw(
            packed,
            &scanned,
            role_decoded.as_deref(),
            input_type_decoded.as_deref(),
        );
        let landmark =
            !interactive && include_landmarks && is_landmark_raw(packed, role_decoded.is_some());

        let mut text_target_index = NONE_U32;
        let mut text_into_value = false;

        if interactive || landmark {
            if elements.len() >= max_elements {
                truncated = true;
                break;
            }

            let tag_lower_smol = if packed != 0 {
                packed_tag_to_smolstr(packed)
            } else {
                let mut lower_buf = [0u8; 32];
                SmolStr::new(to_lower_stack(raw_name, &mut lower_buf).as_ref())
            };

            let selector = synthesize_selector_oneshot(
                html,
                &mut stack,
                &seen_ids,
                &mut seen_test_attrs,
                &mut cached_selectors,
                &tag_lower_smol,
                nth_child,
                stable_id_idx,
                &scanned,
            );

            let label = if scanned.aria_label.is_some()
                || scanned.title.is_some()
                || scanned.placeholder.is_some()
                || scanned.alt.is_some()
                || scanned.name.is_some()
            {
                first_non_empty_label(
                    &[
                        scanned.aria_label,
                        scanned.title,
                        scanned.placeholder,
                        scanned.alt,
                        scanned.name,
                    ],
                    max_text_length,
                )
            } else {
                String::new()
            };

            let checked = if packed == TAG_INPUT
                && input_type_decoded
                    .as_deref()
                    .is_some_and(|t| t == "checkbox" || t == "radio")
            {
                Some(scanned.has_checked)
            } else {
                None
            };

            let value = scanned.value.map(decode_attr_owned);
            let href = if packed == TAG_A {
                scanned.href.map(decode_attr_owned)
            } else {
                None
            };

            let el_index = elements.len();
            let can_collect = max_text_length > 0;
            let needs_inner_text =
                can_collect && !void_or_self && label.is_empty() && packed != TAG_TEXTAREA;
            let needs_textarea_val =
                can_collect && !void_or_self && packed == TAG_TEXTAREA && value.is_none();

            elements.push(StreamDistilledElement {
                selector,
                tag: tag_lower_smol,
                role: role_decoded,
                label,
                value,
                checked,
                disabled: scanned.disabled,
                href,
                interactive,
            });

            if needs_textarea_val {
                text_target_index = el_index as u32;
                text_into_value = true;
                active_collectors.push(TextCollector {
                    element_index: el_index,
                    into_value: true,
                    buf: String::new(),
                    chars: 0,
                    last_was_space: false,
                    truncated: false,
                    has_non_ascii: false,
                });
            } else if needs_inner_text {
                text_target_index = el_index as u32;
                text_into_value = false;
                active_collectors.push(TextCollector {
                    element_index: el_index,
                    into_value: false,
                    buf: String::new(),
                    chars: 0,
                    last_was_space: false,
                    truncated: false,
                    has_non_ascii: false,
                });
            }
        }

        if !void_or_self {
            let child_in_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            let mut flags = 0u8;
            if child_in_foreign {
                flags |= FRAME_IN_FOREIGN;
            } else if is_implicit_closeable_packed(packed) {
                flags |= FRAME_IMPLICIT_CLOSEABLE;
            }
            if text_into_value {
                flags |= FRAME_TEXT_VALUE;
            }
            stack.push(FastFrame {
                tag_packed: packed,
                tag_start: (lt + 1) as u32,
                tag_len: raw_name_bytes.len() as u32,
                child_count: 0,
                nth_child,
                anchor_id_idx: stable_id_idx,
                cached_sel_idx: NONE_U32,
                text_target_index,
                flags,
            });
            if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                if packed == 0 && crate::engine_constants::is_rawtext_long(raw_name) {
                    break;
                }
                let emit_text = packed == TAG_TEXTAREA;
                if let Some(close_lt) = skip_rawtext_oneshot(html, pos, raw_name_bytes) {
                    if emit_text && close_lt > pos && !active_collectors.is_empty() {
                        push_oneshot_text(
                            &html[pos..close_lt],
                            max_text_length,
                            &mut active_collectors,
                            &mut elements,
                        );
                    }
                    pos = close_lt;
                } else {
                    if emit_text && len > pos && !active_collectors.is_empty() {
                        push_oneshot_text(
                            &html[pos..],
                            max_text_length,
                            &mut active_collectors,
                            &mut elements,
                        );
                    }
                    break;
                }
            }
        }
    }

    for collector in active_collectors {
        commit_collector_into(&mut elements, collector);
    }

    StreamDistillResult {
        elements,
        total_elements,
        truncated,
    }
}

#[derive(Default)]
struct ScannedRawAttrs<'a> {
    hidden: bool,
    id: Option<&'a [u8]>,
    data_testid: Option<&'a [u8]>,
    data_test: Option<&'a [u8]>,
    data_cy: Option<&'a [u8]>,
    role: Option<&'a [u8]>,
    aria_label: Option<&'a [u8]>,
    title: Option<&'a [u8]>,
    placeholder: Option<&'a [u8]>,
    alt: Option<&'a [u8]>,
    name: Option<&'a [u8]>,
    href: Option<&'a [u8]>,
    value: Option<&'a [u8]>,
    input_type: Option<&'a [u8]>,
    tabindex_focusable: bool,
    contenteditable: bool,
    has_checked: bool,
    disabled: bool,
}

#[inline]
fn trim_ascii_bytes(mut s: &[u8]) -> &[u8] {
    while let Some(&b) = s.first() {
        if b.is_ascii_whitespace() {
            s = &s[1..];
        } else {
            break;
        }
    }
    while let Some(&b) = s.last() {
        if b.is_ascii_whitespace() {
            s = &s[..s.len() - 1];
        } else {
            break;
        }
    }
    s
}

#[inline]
fn attr_trimmed_eq_ignore_ascii_case(v: &[u8], expected: &[u8]) -> bool {
    if v.is_ascii() {
        trim_ascii_bytes(v).eq_ignore_ascii_case(expected)
    } else {
        bytes_to_cow_str(v)
            .trim()
            .as_bytes()
            .eq_ignore_ascii_case(expected)
    }
}

#[inline]
fn attr_trimmed_is_tabindex_focusable(v: &[u8]) -> bool {
    if v.is_ascii() {
        let t = trim_ascii_bytes(v);
        !t.is_empty() && t != b"-1"
    } else {
        let cow = bytes_to_cow_str(v);
        let t = cow.trim();
        !t.is_empty() && t != "-1"
    }
}

#[inline]
fn attr_trimmed_is_contenteditable(v: &[u8]) -> bool {
    if v.is_ascii() {
        let t = trim_ascii_bytes(v);
        t.is_empty() || t.eq_ignore_ascii_case(b"true")
    } else {
        let cow = bytes_to_cow_str(v);
        let t = cow.trim();
        t.is_empty() || t.eq_ignore_ascii_case("true")
    }
}

use crate::engine_constants::{
    CSS_IDENT_SAFE_LUT, DISTILL_ATTR_NAME_END, DISTILL_TEXT_LUT, HTML_WS_LUT as DISTILL_WS_LUT,
};

#[inline]
const fn is_intrinsic_ai_tag(packed: u64, include_landmarks: bool) -> bool {
    crate::engine_constants::is_ai_interactive_tag_packed(packed)
        || (include_landmarks && crate::engine_constants::is_ai_landmark_tag_packed(packed))
}

enum NonAiScan<'a> {
    Hidden,
    BecameAi,
    Plain { id: Option<&'a [u8]> },
}

/// Fast specialized attribute scanner for non-AI tags (`span`, `li`, `p`, `div`,
/// `td`, `code`, ...): only checks `id`, hidden triggers (`hidden`, `style`,
/// `aria-hidden`), and AI-promotion attributes (`role`, `tabindex`, `contenteditable`).
#[inline]
fn scan_non_ai_attrs(bytes: &[u8]) -> NonAiScan<'_> {
    let mut id: Option<&[u8]> = None;
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        while i < len && (DISTILL_WS_LUT[bytes[i] as usize] != 0 || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        if bytes[i] == b'=' {
            i += 1;
        }
        while i < len && DISTILL_ATTR_NAME_END[bytes[i] as usize] == 0 {
            i += 1;
        }
        let k = &bytes[name_start..i];
        while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
            i += 1;
        }
        let v: &[u8] = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let vs = i;
                let inline_end = (i + 24).min(len);
                let mut found_q = usize::MAX;
                while i < inline_end {
                    if bytes[i] == q {
                        found_q = i;
                        break;
                    }
                    i += 1;
                }
                if found_q != usize::MAX {
                    i = found_q + 1;
                    &bytes[vs..found_q]
                } else if let Some(rel) = memchr::memchr(q, &bytes[i..]) {
                    let ve = i + rel;
                    i = ve + 1;
                    &bytes[vs..ve]
                } else {
                    i = len;
                    &bytes[vs..len]
                }
            } else {
                let vs = i;
                while i < len && DISTILL_WS_LUT[bytes[i] as usize] == 0 {
                    i += 1;
                }
                &bytes[vs..i]
            }
        } else {
            b""
        };
        let b0 = k[0] | 0x20;
        match k.len() {
            2 => {
                if b0 == b'i' && (k[1] | 0x20) == b'd' && id.is_none() {
                    id = Some(v);
                }
            }
            4 => {
                if b0 == b'r' && k.eq_ignore_ascii_case(b"role") {
                    return NonAiScan::BecameAi;
                }
            }
            5 => {
                if b0 == b's'
                    && k.eq_ignore_ascii_case(b"style")
                    && style_hides_element(bytes_to_cow_str(v).as_ref())
                {
                    return NonAiScan::Hidden;
                }
            }
            6 => {
                if b0 == b'h' && k.eq_ignore_ascii_case(b"hidden") {
                    return NonAiScan::Hidden;
                }
            }
            8 => {
                if b0 == b't'
                    && k.eq_ignore_ascii_case(b"tabindex")
                    && attr_trimmed_is_tabindex_focusable(v)
                {
                    return NonAiScan::BecameAi;
                }
            }
            11 => {
                if b0 == b'a'
                    && k.eq_ignore_ascii_case(b"aria-hidden")
                    && attr_trimmed_eq_ignore_ascii_case(v, b"true")
                {
                    return NonAiScan::Hidden;
                }
            }
            15 if b0 == b'c'
                && k.eq_ignore_ascii_case(b"contenteditable")
                && attr_trimmed_is_contenteditable(v) =>
            {
                return NonAiScan::BecameAi;
            }
            _ => {}
        }
    }
    NonAiScan::Plain { id }
}

/// Zero-alloc single-pass byte-slice attribute parser + length-switched scanner.
#[inline]
fn scan_raw_attrs_direct<'a>(packed: u64, bytes: &'a [u8]) -> ScannedRawAttrs<'a> {
    let mut out = ScannedRawAttrs::default();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        while i < len && (DISTILL_WS_LUT[bytes[i] as usize] != 0 || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        if bytes[i] == b'=' {
            i += 1;
        }
        while i < len && DISTILL_ATTR_NAME_END[bytes[i] as usize] == 0 {
            i += 1;
        }
        let k = &bytes[name_start..i];
        while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
            i += 1;
        }
        let v: &'a [u8] = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && DISTILL_WS_LUT[bytes[i] as usize] != 0 {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let vs = i;
                let inline_end = (i + 24).min(len);
                let mut found_q = usize::MAX;
                while i < inline_end {
                    if bytes[i] == q {
                        found_q = i;
                        break;
                    }
                    i += 1;
                }
                if found_q != usize::MAX {
                    i = found_q + 1;
                    &bytes[vs..found_q]
                } else if let Some(rel) = memchr::memchr(q, &bytes[i..]) {
                    let ve = i + rel;
                    i = ve + 1;
                    &bytes[vs..ve]
                } else {
                    i = len;
                    &bytes[vs..len]
                }
            } else {
                let vs = i;
                while i < len && DISTILL_WS_LUT[bytes[i] as usize] == 0 {
                    i += 1;
                }
                &bytes[vs..i]
            }
        } else {
            b""
        };
        let b0 = k[0] | 0x20;
        match k.len() {
            2 => {
                if b0 == b'i' && (k[1] | 0x20) == b'd' && out.id.is_none() {
                    out.id = Some(v);
                }
            }
            3 => {
                if b0 == b'a' && k.eq_ignore_ascii_case(b"alt") {
                    out.alt = Some(v);
                }
            }
            4 => {
                if b0 == b'h' && k.eq_ignore_ascii_case(b"href") {
                    out.href = Some(v);
                } else if b0 == b'r' && k.eq_ignore_ascii_case(b"role") {
                    out.role = Some(v);
                } else if b0 == b'n' && k.eq_ignore_ascii_case(b"name") {
                    out.name = Some(v);
                } else if b0 == b't' && packed == TAG_INPUT && k.eq_ignore_ascii_case(b"type") {
                    out.input_type = Some(v);
                }
            }
            5 => {
                // Fast reject `class` (most frequent 5-byte attribute in HTML!)
                if b0 == b'c' {
                    continue;
                }
                if b0 == b's' && k.eq_ignore_ascii_case(b"style") {
                    if style_hides_element(bytes_to_cow_str(v).as_ref()) {
                        out.hidden = true;
                        return out;
                    }
                } else if b0 == b't' && k.eq_ignore_ascii_case(b"title") {
                    out.title = Some(v);
                } else if b0 == b'v'
                    && matches!(packed, TAG_INPUT | TAG_TEXTAREA | TAG_SELECT)
                    && k.eq_ignore_ascii_case(b"value")
                {
                    out.value = Some(v);
                }
            }
            6..=8 => match crate::engine_constants::pack_lower_u64(k) {
                PATTR_HIDDEN => {
                    out.hidden = true;
                    return out;
                }
                PATTR_CHECKED => out.has_checked = true,
                PATTR_DATA_CY if out.data_cy.is_none() => {
                    out.data_cy = Some(v);
                }
                PATTR_DISABLED => out.disabled = true,
                PATTR_TABINDEX if attr_trimmed_is_tabindex_focusable(v) => {
                    out.tabindex_focusable = true;
                }
                _ => {}
            },
            9 => {
                if k.eq_ignore_ascii_case(b"data-test") && out.data_test.is_none() {
                    out.data_test = Some(v);
                }
            }
            10 => {
                if k.eq_ignore_ascii_case(b"aria-label") {
                    out.aria_label = Some(v);
                }
            }
            11 => {
                if k.eq_ignore_ascii_case(b"aria-hidden") {
                    if attr_trimmed_eq_ignore_ascii_case(v, b"true") {
                        out.hidden = true;
                        return out;
                    }
                } else if k.eq_ignore_ascii_case(b"data-testid") && out.data_testid.is_none() {
                    out.data_testid = Some(v);
                } else if k.eq_ignore_ascii_case(b"placeholder") {
                    out.placeholder = Some(v);
                }
            }
            13 => {
                if k.eq_ignore_ascii_case(b"aria-disabled")
                    && attr_trimmed_eq_ignore_ascii_case(v, b"true")
                {
                    out.disabled = true;
                }
            }
            15 if k.eq_ignore_ascii_case(b"contenteditable")
                && attr_trimmed_is_contenteditable(v) =>
            {
                out.contenteditable = true;
            }
            _ => {}
        }
    }
    out
}

fn first_non_empty_label(candidates: &[Option<&[u8]>], max_chars: usize) -> String {
    for &cand in candidates {
        if let Some(raw_bytes) = cand {
            let raw = bytes_to_cow_str(raw_bytes);
            let d = decode_entity_cow(raw.as_ref());
            if !d.trim().is_empty() {
                return truncate_collapsed(d.as_ref(), max_chars);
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
    crate::engine_constants::is_ai_interactive_role(role)
}

#[inline]
fn is_landmark_raw(packed: u64, has_role: bool) -> bool {
    crate::engine_constants::is_ai_landmark_tag_packed(packed) || has_role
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

#[inline]
fn push_css_ident(out: &mut String, ident: &str) {
    let bytes = ident.as_bytes();
    if !bytes.is_empty()
        && !bytes[0].is_ascii_digit()
        && bytes.iter().all(|&b| CSS_IDENT_SAFE_LUT[b as usize] != 0)
    {
        out.push_str(ident);
        return;
    }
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
                let hex = crate::engine_constants::HEX_LOWER_DIGITS;
                let code = c as u32;
                out.push_str("\\u00");
                out.push(hex[((code >> 4) & 0xf) as usize] as char);
                out.push(hex[(code & 0xf) as usize] as char);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[inline]
fn push_usize(out: &mut String, mut n: usize) {
    if n < 10 {
        out.push((b'0' + n as u8) as char);
        return;
    }
    if n < 100 {
        let d0 = b'0' + (n / 10) as u8;
        let d1 = b'0' + (n % 10) as u8;
        // SAFETY: `d0` and `d1` are ASCII digits `'0'..='9'`.
        unsafe {
            let v = out.as_mut_vec();
            v.push(d0);
            v.push(d1);
        }
        return;
    }
    let mut buf = [0u8; 20];
    let mut idx = buf.len();
    while n > 0 {
        idx -= 1;
        buf[idx] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    // SAFETY: Every byte in `buf[idx..]` is an ASCII digit `'0'..='9'`.
    unsafe {
        out.as_mut_vec().extend_from_slice(&buf[idx..]);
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
#[allow(clippy::all, clippy::pedantic)]
mod tests {
    use super::*;

    fn check_distill_parity<T: PartialEq + std::fmt::Debug>(
        failures: &mut Vec<String>,
        fuzz_failures: &mut usize,
        label: &str,
        doc: &[u8],
        oneshot: &T,
        r1: &T,
    ) {
        if oneshot != r1 {
            *fuzz_failures += 1;
            if *fuzz_failures <= 10 {
                failures.push(format!(
                    "{label} doc={:?}:\n  oneshot: {oneshot:?}\n  stream:  {r1:?}",
                    String::from_utf8_lossy(doc)
                ));
            }
        }
    }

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

    #[test]
    fn streaming_distiller_non_ascii_tags_invalid_utf8_and_unicode_ws_attrs() {
        // 1. Multi-byte UTF-8 tag (<= 8 bytes) as both ancestor and interactive element.
        let html = concat!(
            "<café><button>Go</button></café>",
            "<café role=\"button\">Direct</café>",
            "<button aria-hidden=\"\u{00A0}true\">HiddenNBSP</button>",
            "<div tabindex=\"\u{00A0}-1\">NotFocusable</div>",
            "<button aria-disabled=\"\u{00A0}true\">DisNBSP</button>",
            "<div contenteditable=\"\u{00A0}true\">EditNBSP</div>",
        );
        let res = distill_html(html, &DistillOptions::default());
        assert_eq!(res.elements.len(), 4);
        assert_eq!(
            res.elements[0].selector,
            "café:nth-child(1) > button:nth-child(1)"
        );
        assert_eq!(res.elements[1].tag, "café");
        assert_eq!(res.elements[1].selector, "café:nth-child(2)");
        assert_eq!(res.elements[2].label, "DisNBSP");
        assert!(res.elements[2].disabled);
        assert_eq!(res.elements[3].label, "EditNBSP");
        assert!(res.elements[3].interactive);

        // 2. Invalid UTF-8 tag bytes (<= 8 bytes) must decode lossily to U+FFFD, not empty string.
        let bad_bytes = b"<a\xff role=\"button\">Bad</a\xff><a\xff><button>Child</button></a\xff>";
        let res_bad = distill_html_bytes(bad_bytes, &DistillOptions::default());
        assert_eq!(res_bad.elements.len(), 2);
        assert_eq!(res_bad.elements[0].tag, "a\u{FFFD}");
        assert_eq!(res_bad.elements[0].selector, "a\u{FFFD}:nth-child(1)");
        assert_eq!(
            res_bad.elements[1].selector,
            "a\u{FFFD}:nth-child(2) > button:nth-child(1)"
        );

        // 3. Attribute edge cases: spaces around `=`, empty values, duplicate ids/testids/hrefs,
        // single quotes, unquoted values, and multi-byte UTF-8 values.
        let edge_html = concat!(
            "<a id = \"first-id\" id=\"second-id\" href = '' href=\"/final\" aria-label=\"A\" aria-label = 'B café'>Link</a>",
            "<button data-testid=\"t1\" data-testid=\"t2\" data-test=\"x\" data-cy=\"y\">Btn</button>",
            "<a href=/unquoted-url>Unq</a>",
            "<a href=\"\">EmptyHref</a>",
            "<input type = checkbox checked disabled value=\"v1\" value=\"v2\" placeholder=\"Ph\">",
        );
        let res_edge = distill_html(edge_html, &DistillOptions::default());
        assert_eq!(res_edge.elements.len(), 5);
        assert_eq!(res_edge.elements[0].selector, "#first-id");
        assert_eq!(res_edge.elements[0].href.as_deref(), Some("/final"));
        assert_eq!(res_edge.elements[0].label, "B café");
        assert_eq!(res_edge.elements[1].selector, "[data-testid=\"t1\"]");
        assert_eq!(res_edge.elements[2].href.as_deref(), Some("/unquoted-url"));
        assert_eq!(res_edge.elements[3].href.as_deref(), Some(""));
        assert_eq!(res_edge.elements[4].checked, Some(true));
        assert!(res_edge.elements[4].disabled);
        assert_eq!(res_edge.elements[4].value.as_deref(), Some("v2"));
        assert_eq!(res_edge.elements[4].label, "Ph");

        // 4. >24-byte quoted attributes, uppercase CLASS/ID/STYLE, and ASCII vs entity text parity.
        let long_href = "/very/long/path/that/exceeds/twenty/four/bytes/easily";
        let html4 = format!(
            "<a CLASS=\"ignored-cls\" ID=\"upper-id\" HREF=\"{long_href}\">  Hello   World  </a>\
             <button STYLE=\"display: none\">Hidden</button>\
             <button>Plain   ASCII\t\ntext</button>\
             <button>Entity &amp;   ASCII</button>"
        );
        let res4 = distill_html(&html4, &DistillOptions::default());
        assert_eq!(res4.elements.len(), 3);
        assert_eq!(res4.elements[0].selector, "#upper-id");
        assert_eq!(res4.elements[0].href.as_deref(), Some(long_href));
        assert_eq!(res4.elements[0].label, "Hello World");
        assert_eq!(res4.elements[1].label, "Plain ASCII text");
        assert_eq!(res4.elements[2].label, "Entity & ASCII");
    }

    #[test]
    fn streaming_distiller_selectors_html_parity_and_chunk_invariance() {
        let html = include_str!("../../../bench/fixtures/selectors.html");
        let opts = DistillOptions::default();
        let res = distill_html_bytes(html.as_bytes(), &opts);
        assert_eq!(res.elements.len(), 500);
        assert!(res.truncated);
        let res_str = distill_html(html, &opts);
        assert_eq!(res_str, res);
        // Chunk invariance on real fixture (4096-byte chunks)
        let mut d = StreamingDistiller::new(opts);
        for chunk in html.as_bytes().chunks(4096) {
            if d.write(chunk) {
                break;
            }
        }
        assert_eq!(d.finish(), res);
    }

    #[test]
    fn oneshot_matches_streaming_on_implicit_close_hidden_and_edge_cases() {
        let html = concat!(
            "<p hidden>Secret<div id=\"vis\"><button>Visible After Implicit Close</button></div>",
            "<div id=\"123:a.b\"><a href=\"/x\"></a><a href=\"/y\">   </a>",
            "<a href=\"/z\">\u{00A0}NBSP\u{00A0}</a>",
            "<a href=\"/amp?a=1&amp;b=2\">A &amp; B</a></div>",
            "<nav id=\"big\">",
            "0123456789 0123456789 0123456789 ",
            "<a href=\"/inner\">Inner Link</a>",
            "</nav>",
            "<div><button>StillOpen</button></div/><span>AfterBadEnd</span></div>",
            "<div role=\"button\" style=\"display:none\">HiddenRole</div>",
            "<div style=\"display:none\" role=\"button\">HiddenRole2</div>",
            "<a href=\"/unclosed"
        );
        let opts = DistillOptions {
            max_text_length: 20,
            ..DistillOptions::default()
        };
        let oneshot = distill_html_bytes(html.as_bytes(), &opts);
        let mut streaming = StreamingDistiller::new(opts.clone());
        for chunk in html.as_bytes().chunks(5) {
            let _ = streaming.write(chunk);
        }
        assert_eq!(oneshot, streaming.finish());
        assert_eq!(oneshot.elements[0].label, "Visible After Implic…");
        assert_eq!(oneshot.elements[1].label, "");
        assert_eq!(oneshot.elements[2].label, "");
        assert_eq!(oneshot.elements[3].label, "NBSP");
        assert_eq!(oneshot.elements[4].href.as_deref(), Some("/amp?a=1&b=2"));
        assert_eq!(oneshot.elements[5].selector, "#big");
        assert_eq!(oneshot.elements[6].label, "Inner Link");
        assert_eq!(oneshot.elements[7].label, "StillOpen");
        assert_eq!(oneshot.elements.len(), 8);

        // max_text_length == 0 produces empty labels identically
        let zero_opts = DistillOptions {
            max_text_length: 0,
            ..DistillOptions::default()
        };
        let z1 = distill_html(html, &zero_opts);
        let mut z2 = StreamingDistiller::new(zero_opts);
        let _ = z2.write_str(html);
        assert_eq!(z1, z2.finish());
        assert!(z1.elements.iter().all(|e| e.label.is_empty()));
    }

    #[test]
    fn adversarial_oneshot_vs_streaming_parity() {
        let cases: &[(&str, &[u8])] = &[
            ("hidden_p_unclosed_div", b"<nav><p hidden><div id=\"unclosed"),
            ("hidden_p_unclosed_h1", b"<nav><p hidden><h1 id=\"unclosed"),
            ("hidden_p_unclosed_role", b"<nav><p hidden><div role=\"button\" id=\"unclosed"),
            ("hidden_p_unclosed_a", b"<nav><p hidden><a href=\"/x\""),
            ("stray_eq_quoted_gt_a", b"<a =\"b>c\" href=\"/ok\">Link</a>"),
            ("stray_eq_sp_quoted_gt_a", b"<a = \"b>c\" href=\"/ok\">Link</a>"),
            ("stray_eq_quoted_gt_div", b"<div =\"b>c\" id=\"x\"><button>Go</button></div>"),
            ("stray_eq_after_unquoted", b"<div data-x=a =\"b>c\" id=\"y\"><button>Go</button></div>"),
            ("stray_eq_attr", b"<a =href=\"/ok\">Link</a>"),
            ("stray_eq_unclosed_quote", b"<nav><a =\"unclosed"),
            ("unquoted_eq_quote_gt", b"<a data-x=a=\"b>c\" href=\"/ok\">Link</a>"),
            ("unquoted_quote_gt", b"<a data-x=a\"b>c href=\"/ok\">Link</a>"),
            ("svg_unquoted_slash", b"<svg><g id=foo/></svg><button>After</button>"),
            ("svg_hidden_slash", b"<svg><g hidden/></svg><button>After</button>"),
            ("svg_aria_hidden_unq_slash", b"<svg><g aria-hidden=true/></svg><button>After</button>"),
            ("svg_style_unq_slash", b"<svg><g style=display:none/></svg><button>After</button>"),
            ("svg_a_unq_slash", b"<svg><a href=/x/></svg><button>After</button>"),
            ("svg_a_quoted_slash", b"<svg><a href=\"/x\"/></svg><button>After</button>"),
            ("html_a_self_close", b"<a href=\"/x\" /><span>Inside</span></a>"),
            ("nul_in_tag_end", b"<a\0 role=\"button\">Bad</a\0>"),
            ("nul_in_tag_mid", b"<a\0b role=\"button\">Bad</a\0b>"),
            ("invalid_utf8_lead_space", b"<button>\xc3 hello   world</button>"),
            ("invalid_utf8_3byte_ascii", b"<button>\xe0AB  CD</button>"),
            ("textarea_unclosed_end", b"<nav><textarea>hello</textarea foo"),
            ("textarea_slash_end", b"<nav><textarea>hello</textarea/x>world</textarea></nav>"),
            ("title_rawtext", b"<nav><title>ignored</title><a href=\"/a\">A</a></nav>"),
            ("xmp_rawtext", b"<nav><xmp><button>nope</button></xmp><button>yes</button></nav>"),
            ("plaintext_rawtext", b"<nav><plaintext><button>nope</button></plaintext><button>no</button></nav>"),
            ("iframe_rawtext", b"<nav><iframe><button>nope</button></iframe><button>yes</button></nav>"),
            ("comment_variants", b"<nav><!--><button>1</button><!---><button>2</button><!----><button>3</button><!----!><button>4</button><!---!>still--><button>5</button></nav>"),
            ("entity_split_comment", b"<nav>hello &amp<!-- c -->;world</nav>"),
            ("unclosed_end_tag_eof", b"<nav>hello</nav"),
            ("end_tag_quoted_gt", b"<div><button>A</button></div a=\">\"><button>B</button></div>"),
            ("unicode_ws_em_ideo", "<button aria-hidden=\"\u{2003}true\">H1</button><button aria-hidden=\"\u{3000}true\">H2</button><div style=\"\u{00A0}display:\u{2003}none\"><button>H3</button></div><button aria-label=\"\u{00A0}Hello\u{00A0}\">Inner</button><button>\u{2003}EmSpace\u{3000}</button>".as_bytes()),
            ("entity_casing_and_num", b"<button>&Amp; &amp; &AMP; &Lt; &lt; &LT; &apos; &APOS; &nbsp; &NBSP; &#0; &#x1f680; &#999999999;</button>"),
            ("hidden_attr_followed_by_quote_gt", b"<div hidden title=\"a>b\"><button>Nope</button></div><button>Yes</button>"),
            ("style_hidden_followed_by_unq_slash", b"<svg><g style=\"display:none\" x=1/></svg><button>Yes</button>"),
        ];

        let opts = DistillOptions {
            max_text_length: 40,
            ..DistillOptions::default()
        };
        let mut failures = Vec::new();
        let mut dummy_count = 0usize;
        for &(name, input) in cases {
            let oneshot = distill_html_bytes(input, &opts);
            let mut s1 = StreamingDistiller::new(opts.clone());
            for chunk in input.chunks(1) {
                if s1.write(chunk) {
                    break;
                }
            }
            let r1 = s1.finish();
            check_distill_parity(&mut failures, &mut dummy_count, name, input, &oneshot, &r1);
        }
        // Deterministic token-soup fuzzer comparing oneshot vs streaming (chunk=1 and chunk=13)
        let tokens: &[&[u8]] = &[
            b"<",
            b">",
            b"/",
            b"=",
            b"\"",
            b"'",
            b" ",
            b"\t",
            b"\n",
            b"\0",
            b"a",
            b"p",
            b"div",
            b"nav",
            b"button",
            b"h1",
            b"svg",
            b"textarea",
            b"script",
            b"title",
            b"tr",
            b"td",
            b"li",
            b"href",
            b"id",
            b"role",
            b"hidden",
            b"aria-hidden",
            b"style",
            b"tabindex",
            b"contenteditable",
            b"data-testid",
            b"disabled",
            b"value",
            b"type",
            b"true",
            b"display:none",
            b"checkbox",
            b"x",
            b"y",
            b"-1",
            b"<!--",
            b"-->",
            b"--!>",
            b"<!>",
            b"<?x>",
            b"</",
            b"&amp;",
            b"&lt;",
            b"&",
            b"\xc3",
            b"\xa9",
            b"\xff",
            b"\xc2\xa0",
        ];
        let mut seed: u64 = crate::engine_constants::FAST_PARSE_CACHE_HASH_MUL;
        let mut fuzz_failures = 0usize;
        for _case_idx in 0..1000usize {
            let mut doc = Vec::with_capacity(256);
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let tok_count = 8 + (seed as usize % 40);
            for _ in 0..tok_count {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                doc.extend_from_slice(tokens[seed as usize % tokens.len()]);
            }
            let oneshot = distill_html_bytes(&doc, &opts);
            let mut s1 = StreamingDistiller::new(opts.clone());
            for chunk in doc.chunks(13) {
                if s1.write(chunk) {
                    break;
                }
            }
            let r1 = s1.finish();
            check_distill_parity(
                &mut failures,
                &mut fuzz_failures,
                "FUZZ",
                &doc,
                &oneshot,
                &r1,
            );
        }
        // Structured malformed HTML fuzzer (generates real start/end tags with adversarial attrs)
        let tags: &[&[u8]] = &[
            b"div",
            b"p",
            b"a",
            b"button",
            b"nav",
            b"h1",
            b"span",
            b"svg",
            b"g",
            b"textarea",
            b"input",
            b"li",
            b"tr",
            b"td",
            b"title",
            b"script",
            b"xmp",
            b"a\0",
            b"longtagname123",
        ];
        let attr_names: &[&[u8]] = &[
            b"id",
            b"href",
            b"role",
            b"hidden",
            b"aria-hidden",
            b"style",
            b"tabindex",
            b"contenteditable",
            b"data-testid",
            b"disabled",
            b"aria-disabled",
            b"type",
            b"value",
            b"checked",
            b"aria-label",
            b"title",
            b"class",
            b"data-x",
            b"",
        ];
        let attr_vals: &[&[u8]] = &[
            b"",
            b"true",
            b"display:none",
            b"visibility:hidden",
            b"button",
            b"link",
            b"/x",
            b"/x/",
            b"a>b",
            b"a=\"b>c\"",
            b"a'b>c",
            b"a=b",
            b"-1",
            b"0",
            b"checkbox",
            b"hidden",
            b"\xc2\xa0true",
            b"\xe2\x80\x83true",
            b"foo&amp;bar",
            b"foo/",
        ];
        let quotes: &[&[u8]] = &[b"\"", b"'", b""];
        for _case_idx in 0..1000usize {
            let mut doc = Vec::with_capacity(512);
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let elems = 4 + (seed as usize % 15);
            for _ in 0..elems {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let kind = seed as usize % 10;
                if kind == 0 {
                    doc.extend_from_slice(b"<!--");
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    doc.extend_from_slice(
                        [b"-->".as_slice(), b"--!>", b">", b"->", b"-!>-->"][seed as usize % 5],
                    );
                } else if kind == 1 {
                    doc.extend_from_slice(b"</");
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    doc.extend_from_slice(tags[seed as usize % tags.len()]);
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    doc.extend_from_slice(
                        [b">".as_slice(), b" >", b"/>", b" a=\">\">"][seed as usize % 4],
                    );
                } else if kind == 2 {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    doc.extend_from_slice(
                        [
                            b"hello ".as_slice(),
                            b"&amp; world",
                            b"\xc3 hi",
                            b"\xc2\xa0nb\xc2\xa0",
                            b"a<2b",
                            b"12345678901234567890",
                        ][seed as usize % 6],
                    );
                } else {
                    doc.push(b'<');
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    doc.extend_from_slice(tags[seed as usize % tags.len()]);
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    let nattrs = seed as usize % 4;
                    for _ in 0..nattrs {
                        seed ^= seed << 13;
                        seed ^= seed >> 7;
                        seed ^= seed << 17;
                        doc.extend_from_slice(
                            [b" ".as_slice(), b"/", b" / ", b"  "][seed as usize % 4],
                        );
                        seed ^= seed << 13;
                        seed ^= seed >> 7;
                        seed ^= seed << 17;
                        doc.extend_from_slice(attr_names[seed as usize % attr_names.len()]);
                        seed ^= seed << 13;
                        seed ^= seed >> 7;
                        seed ^= seed << 17;
                        if (seed & 3) != 0 {
                            doc.push(b'=');
                            seed ^= seed << 13;
                            seed ^= seed >> 7;
                            seed ^= seed << 17;
                            let q = quotes[seed as usize % quotes.len()];
                            doc.extend_from_slice(q);
                            seed ^= seed << 13;
                            seed ^= seed >> 7;
                            seed ^= seed << 17;
                            doc.extend_from_slice(attr_vals[seed as usize % attr_vals.len()]);
                            doc.extend_from_slice(q);
                        }
                    }
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    doc.extend_from_slice(
                        [b">".as_slice(), b"/>", b" />", b"/ >", b""][seed as usize % 5],
                    );
                }
            }
            let oneshot = distill_html_bytes(&doc, &opts);
            let mut s1 = StreamingDistiller::new(opts.clone());
            for chunk in doc.chunks(7) {
                if s1.write(chunk) {
                    break;
                }
            }
            let r1 = s1.finish();
            check_distill_parity(
                &mut failures,
                &mut fuzz_failures,
                "STRUCT_FUZZ",
                &doc,
                &oneshot,
                &r1,
            );
        }
        assert!(
            failures.is_empty(),
            "Divergences found ({fuzz_failures} fuzz):\n{}",
            failures.join("\n")
        );
        let mut syn_fail = Vec::new();
        let mut syn_cnt = 0usize;
        let d_a = distill_html("<button>A</button>", &opts);
        let d_b = distill_html("<button>B</button>", &opts);
        check_distill_parity(&mut syn_fail, &mut syn_cnt, "SYN", b"<button>", &d_a, &d_b);
        assert_eq!(syn_cnt, 1);
        assert_eq!(syn_fail.len(), 1);

        // Exercise to_json escaping (\n\r\t\x01), CompactStringSet::insert + grow,
        // header/footer/h2/h3, long custom tags, rawtext, truncated ASCII/Unicode, and EOF splits.
        let mut rich_bytes: Vec<u8> = Vec::new();
        rich_bytes.extend_from_slice(
            b"<!DOCTYPE html><html><head><title>T</title><style>body{}</style><script>var s='<button>no</button>';</script></head><body>",
        );
        rich_bytes.extend_from_slice(b"<header><nav><h2>H2</h2><h3>H3</h3></nav></header><main>");
        rich_bytes.extend_from_slice(
            b"<custom-very-long-element-name role=\"button\" aria-label=\" &amp; spaced \">  hello &amp; world  </custom-very-long-element-name>",
        );
        rich_bytes.extend_from_slice(
            b"<input type=\"text\" value=\"a\nb\rc\td\x01e\" placeholder=\"  ph &lt;1&gt;  \" />",
        );
        rich_bytes.extend_from_slice(
            b"<a href=\"/x\" data-a=1 / ><span class=\"c1 c2\">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</span></a>",
        );
        rich_bytes.extend_from_slice(
            b"<button>caf\xc3\xa9 \xf0\x9f\x9a\x80 caf\xc3\xa9 \xf0\x9f\x9a\x80 caf\xc3\xa9 \xf0\x9f\x9a\x80 caf\xc3\xa9</button>",
        );
        rich_bytes.extend_from_slice(b"<button>tail\xc3</button>");
        rich_bytes.extend_from_slice(
            b"<textarea>raw text <button>no</button></textarea><footer><a href=\"/f\" data-testid=\"ft-link\">Foot</a></footer></main><button>trailing<",
        );
        let one_rich = distill_html_bytes(&rich_bytes, &opts);
        let json_rich = one_rich.to_json();
        assert!(json_rich.contains("\\n"));
        assert!(json_rich.contains("\\r"));
        assert!(json_rich.contains("\\t"));
        assert!(json_rich.contains("\\u0001"));
        let mut sd_rich = StreamingDistiller::new(opts.clone());
        for ch in rich_bytes.chunks(2) {
            if sd_rich.write(ch) {
                break;
            }
        }
        assert_eq!(one_rich, sd_rich.finish());

        let mut many_btns = String::from("<html><body><div>");
        for i in 0..80 {
            use std::fmt::Write as _;
            let _ = write!(
                many_btns,
                "<button data-x=\"{i}\" data-testid=\"t-{i}\">Same</button>"
            );
        }
        many_btns.push_str("</div></body></html>");
        let opts_many = DistillOptions {
            max_elements: 60,
            max_text_length: 20,
            ..DistillOptions::default()
        };
        let r_many = distill_html(&many_btns, &opts_many);
        assert_eq!(r_many.elements.len(), 60);
        let mut sd_many = StreamingDistiller::new(opts_many);
        for ch in many_btns.as_bytes().chunks(5) {
            if sd_many.write(ch) {
                break;
            }
        }
        assert_eq!(r_many, sd_many.finish());

        let trunc_opts = DistillOptions {
            max_elements: 100,
            max_text_length: 5,
            ..DistillOptions::default()
        };
        for doc in [
            "<button>a < b</button>",
            "<button>a <",
            "<button>a <div",
            "<button>a <script x=1",
            "<button>a <div role=\"button\" x=1",
            "<button>a <a href=\"/x\"",
            "<button>a <!-- unclosed comment",
            "<button>a <!unclosed bang",
            "<button>a </unclosed",
            "<button>a <span unclosed",
            "<button>a <?pi unclosed",
            "<button><textarea>raw text without close",
            "<button><script>unclosed script",
            "<button>abcde fghij</button>",
            "<button>abc   defgh</button>",
            "<button>abcdefghij</button>",
            "<button><button>nestedabcdefghij</button></button>",
            "<button><button>nested   abc   def</button></button>",
            "<custom-very-long-ancestor-tag><button>inside long</button></custom-very-long-ancestor-tag>",
            "<button>café  naïve  extra</button>",
            "<button>café🚀extra</button>",
            "<button>  \u{3000}hello\u{3000}world  </button>",
            "<div hidden><button>a < b</button><button>eof<",
            "<button aria-hidden=\"true\">skip</button><button aria-hidden=\"false\">keep</button>",
            "<button style=\"DISPLAY: NONE\">skip</button><button style=\"opacity:0\">keep</button>",
            "<button id=\"12345\">num-id</button><button id=\"a-b_c\">ok-id</button>",
            "<input type=\"hidden\" value=\"sec\"><input type=\"checkbox\" checked name=\"cb\"><input type=\"radio\" name=\"r\">",
            "<a href=\"#\">empty-link</a><a name=\"anchor\">not-href</a><img alt=\"pic\" src=\"x.png\">",
            "<h1 id=\"h1\">Head1</h1><h4>Head4</h4><h5>Head5</h5><h6>Head6</h6>",
            "<button>1&amp;2&lt;3&gt;4&quot;5&apos;6&nbsp;7&#65;8&#x42;9&unknown;0&#x110000;&#xD800;&#;1</button>",
        ] {
            let one = distill_html(doc, &trunc_opts);
            let mut st = StreamingDistiller::new(trunc_opts.clone());
            for ch in doc.as_bytes().chunks(2) {
                if st.write(ch) {
                    break;
                }
            }
            let two = st.finish();
            assert_eq!(one.elements.len(), two.elements.len(), "doc={doc:?}");
        }
        let bad_utf8: &[&[u8]] = &[
            b"<button>ok\xc3",
            b"X\xe2\x82",
            b"Y\xf0\x9f\x9a",
            b"Z\xff\xfe",
            b"end\xc3\xa9</button>",
        ];
        let mut st_bad = StreamingDistiller::new(trunc_opts);
        for chunk in bad_utf8 {
            st_bad.write(chunk);
        }
        assert_eq!(st_bad.finish().elements.len(), 1);

        // Additional distill coverage sweep:
        let mut st_empty = StreamingDistiller::new(DistillOptions {
            max_elements: 1,
            max_text_length: 0,
            ..DistillOptions::default()
        });
        assert!(!st_empty.write(b""));
        assert!(st_empty.write(b"<dialog>Dlg</dialog><button>One</button><button>Two</button>"));
        assert!(st_empty.write(b"<button>AfterAbort</button>"));
        let _ = st_empty.finish();

        let mut st_utf = StreamingDistiller::new(DistillOptions {
            max_text_length: 8,
            ..DistillOptions::default()
        });
        st_utf.write(b"<button>\xc3\xc3");
        st_utf.write(b"\xa9 ok \xff\xff\xff\xff</button><button>a&am");
        st_utf.write(b"</button><button>abcdefghijkl</button><button>caf\xc3\xa9\xc3\xa9\xc3\xa9\xc3\xa9\xc3\xa9</button>");
        let _ = st_utf.finish();

        let edge_opts = DistillOptions {
            max_elements: 200,
            max_text_length: 8,
            ..DistillOptions::default()
        };
        let mut edge_html = String::from(concat!(
            r#"<dialog id="dlg">Dialog</dialog>"#,
            r#"<div hidden><custom-very-long-hidden-tag><script>var a=1;</script><style>a{}</style></custom-very-long-hidden-tag></div>"#,
            r#"<custom-very-long-non-ai-tag><button>InsideLong</button></custom-very-long-non-ai-tag>"#,
            r#"<button data-cy="cy-1">CY</button><button data-test="dt-1">DT</button>"#,
            r#"<button data-testid="">EmptyTid</button><button id="">EmptyId</button><a href="">EmptyHref</a>"#,
            r#"<button data-testid='a"b\c'>EscTid</button>"#,
            r#"<button hidden>HidBtn</button><button hidden="1">HidBtn2</button>"#,
            r#"<button aria-label="  &amp; very long aria label text  " placeholder="  very long placeholder text  ">B</button>"#,
            r#"<button aria-label="   " placeholder="   " title="   "></button>"#,
            r#"<button style="no_colon; display: none">StyleHid</button>"#,
            r#"<div style="no_colon; display: none"><button>InStyleHid</button></div>"#,
            r#"<div a = "1" id = "spaced" b=>Spaced</div>"#,
            r#"<button a = "1" b=>SpacedBtn</button>"#,
            r#"<div hidden=>HidEq</div><div style="display:none"=>HidStEq</div><div aria-hidden="true"=>HidAhEq</div>"#,
            r#"<div tabindex="0">Tab0</div><div contenteditable="true">CE</div><div onclick="f()">OC</div>"#,
            r#"<img alt="AltText" src="x.png" role="button"/>"#,
            r#"<input type="hidden"=>HidIn>"#,
            r#"<button style="display:none"=>BtnStEq</button><button aria-hidden="true"=>BtnAhEq</button>"#,
            r#"<nav><button>01234567890123456789</button></nav>"#,
            r#"<nav><button>a&amp;b&amp;c&amp;d&amp;e&amp;f</button></nav>"#,
            r#"<nav><button>café naïve extra long text</button></nav>"#,
            r#"<a href="  /foo&amp;bar  ">AmpHref</a><a href="  /café  ">UtfHref</a>"#,
            r#"<svg><g><button>InSvg</button></g></svg>"#,
            r#"<p>a</><p>b</p>"#,
        ));
        for i in 0..45 {
            use std::fmt::Write as _;
            let _ = write!(edge_html, r#"<button data-testid="tid-{i}">B{i}</button>"#);
        }
        let one_e = distill_html(&edge_html, &edge_opts);
        assert_ne!(one_e.elements.len(), 0);
        let mut st_e = StreamingDistiller::new(edge_opts.clone());
        for ch in edge_html.as_bytes().chunks(3) {
            let _ = st_e.write(ch);
        }
        assert_eq!(one_e, st_e.finish());

        for raw_doc in [
            "<div hidden><plaintext>ignored",
            "<div hidden><script>unclosed script",
            "<div hidden><script>ok</script></div><button>after</button>",
            "<xmp><button>ignored</button></xmp><button>after-xmp</button>",
            "<xmp>unclosed xmp",
            "<noembed>raw</noembed>",
            "<iframe src=\"/x\">fallback</iframe>",
            "<nav>12345 <button>67890</button></nav>",
            "<nav>12345 <button>67890&amp;123</button></nav>",
            "<nav>1234567890 <button>abc</button></nav>",
            "<nav>1234567 <button>ab cd ef</button></nav>",
            "<div hidden=><button>x</button></div>",
            "<button hidden=>x</button>",
            "<input type=>",
            "<button aria-hidden=>x</button>",
            "<button style=>x</button>",
            "<div style=><button>x</button></div>",
            "<div aria-hidden=><button>x</button></div>",
            "<div a = ",
            "<button a = ",
            "<button a=\"unclosed",
            "<div a=\"unclosed",
            "<script>a</scr",
            "<textarea>a</text",
            "<plaintext>tail",
            "<button>plain text no close",
            "<div hidden><xmp>h</xmp></div>",
            "<button>   </button>",
            "<button aria-label=\"ab cd ef gh\">x</button>",
            "<nav>01234567<button>a&amp;b</button></nav>",
            "<nav>0123456<button>   xyz</button></nav>",
            "<textarea>   </textarea>",
        ] {
            let _ = distill_html(raw_doc, &edge_opts);
            let mut st_r = StreamingDistiller::new(edge_opts.clone());
            st_r.write_str(raw_doc);
            let _ = st_r.finish();
        }
        let _ = distill_html(
            "<button>abc</button>",
            &DistillOptions {
                max_text_length: 0,
                ..DistillOptions::default()
            },
        );
        let dup_and_hid = concat!(
            r#"<custom-very-long-hidden-self hidden>x</custom-very-long-hidden-self>"#,
            r#"<textarea hidden>hidden ta</textarea><img hidden src="x.png"/>"#,
            r#"<input id="a" id="b" type="text" type="email" value="v1" value="v2" data-test="t1" data-test="t2" data-cy="c1" data-cy="c2" aria-label="l1" aria-label="l2" placeholder="p1" placeholder="p2" contenteditable="false">"#,
            r#"<div id="d1" id="d2" role="presentation" tabindex="-1" contenteditable="false" style="color:red">plain</div>"#,
            r#"<div style="display:block"><button>vis</button></div>"#,
            r#"<button id="   " name="   " title="   ">ws-id</button><a href="   " name="   ">ws-href</a>"#,
            r#"<p role="button">imp-ai<p>next</p>"#,
            r#"<nav>12345 <button>67890 &amp; x</button></nav>"#,
            r#"<plaintext role="button">pt-ai"#,
        );
        let _ = distill_html(dup_and_hid, &edge_opts);
        let mut st_dup = StreamingDistiller::new(edge_opts.clone());
        st_dup.write_str(dup_and_hid);
        let _ = st_dup.finish();
        let mut st_zero = StreamingDistiller::new(DistillOptions {
            max_text_length: 0,
            ..DistillOptions::default()
        });
        st_zero.write_str("<button>abc</button>");
        let _ = st_zero.finish();
        let _ = scan_raw_attrs_direct(0, b"id=\"unclosed");
        let _ = scan_raw_attrs_direct(0, b"id=unq");
        let mut tmp_s = String::new();
        push_packed_tag(&mut tmp_s, 0);
        assert_eq!(tmp_s, "");
        push_packed_tag(&mut tmp_s, 0xffu64);
        assert_ne!(tmp_s, "");
        assert_eq!(trim_ascii_bytes(b"  abc  "), b"abc");
        let _ = decode_trimmed_cow(b" \xff ");
        let _ = decode_trimmed_cow(b"a&amp;b");
        let _ = decode_trimmed_cow(b" a&amp;b ");
        let _ = decode_trimmed_cow("  caf\u{00e9}  ".as_bytes());
        assert_eq!(
            first_non_empty_label(&[None, Some(b"   ".as_slice())], 10),
            ""
        );
        let mut tc = TextCollector {
            element_index: 0,
            into_value: false,
            buf: String::new(),
            chars: 0,
            last_was_space: false,
            truncated: false,
            has_non_ascii: false,
        };
        assert!(push_ascii_run_into(&mut tc, b"abcdef", 3, 8));
        let mut tc2 = TextCollector {
            element_index: 0,
            into_value: false,
            buf: "abc".to_owned(),
            chars: 3,
            last_was_space: true,
            truncated: false,
            has_non_ascii: false,
        };
        assert!(push_ascii_run_into(&mut tc2, b"def", 3, 8));
        let mut tc3 = TextCollector {
            element_index: 0,
            into_value: false,
            buf: "abc".to_owned(),
            chars: 3,
            last_was_space: true,
            truncated: false,
            has_non_ascii: false,
        };
        assert!(push_decoded_str_into(&mut tc3, "café", 3));
        let mut tc4 = TextCollector {
            element_index: 0,
            into_value: false,
            buf: String::new(),
            chars: 0,
            last_was_space: false,
            truncated: false,
            has_non_ascii: false,
        };
        let _ = push_ascii_run_into(&mut tc4, b"\xff\xfe", 5, 8);
        assert_ne!(truncate_collapsed("ab cd ef", 3), "");

        // Wave 3: StreamingDistiller::default(), select/summary/details/dialog tag_name_from_packed,
        // is_volatile_id hex-no-digit & hex-with-digit, direct utf8_tail recovery, multi-collector truncation
        let mut st_def = StreamingDistiller::default();
        st_def.write_str("<select><option>a</option></select><details><summary>S</summary></details><dialog><button>ok</button></dialog>");
        let _ = st_def.finish();
        assert!(!is_volatile_id("abcdefabcdefabcdef"));
        assert!(is_volatile_id("abcdef1234567890"));
        assert!(is_volatile_id(":r0:"));
        let role_ws = r#"<button role="   ">ok</button><button>	</button><button> </button>"#;
        let _ = distill_html(role_ws, &DistillOptions::default());
        let mut st_u = StreamingDistiller::default();
        st_u.state.elements.push(StreamDistilledElement {
            tag: SmolStr::new_static("button"),
            role: None,
            label: String::new(),
            href: None,
            value: None,
            checked: None,
            disabled: false,
            interactive: true,
            selector: "button".to_owned(),
        });
        st_u.state.active_collectors.push(TextCollector {
            element_index: 0,
            into_value: false,
            buf: String::new(),
            chars: 0,
            last_was_space: false,
            truncated: false,
            has_non_ascii: false,
        });
        st_u.state.utf8_tail[0] = 0xff;
        st_u.state.utf8_tail[1] = b'a';
        st_u.state.utf8_tail_len = 2;
        st_u.state.on_text_bytes(b"bc");
        st_u.state.utf8_tail[0] = 0xff;
        st_u.state.utf8_tail_len = 1;
        st_u.state.on_text_bytes(b"");
        let mut push_buf = String::new();
        push_usize(&mut push_buf, 123_456);
        assert_eq!(push_buf, "123456");

        // Zero max_text_length, JSON backslash escaping, and multi-collector entity truncation.
        let zero_opts = DistillOptions {
            max_text_length: 0,
            ..DistillOptions::default()
        };
        let _ = distill_html("<main><button>&amp; abc</button></main>", &zero_opts);
        let mut st_zero = StreamingDistiller::new(zero_opts);
        st_zero.write_str("<main><button>&amp; abc");
        st_zero.state.push_decoded_text("");
        st_zero.state.push_decoded_text("ignored");
        st_zero.write_str("</button></main>");
        let _ = st_zero.finish();

        let backslash_doc = distill_html(
            r"<main><button>path\to\file</button></main>",
            &DistillOptions::default(),
        );
        assert!(backslash_doc.to_json().contains(r"path\\to\\file"));

        let trunc_opts = DistillOptions {
            max_text_length: 4,
            ..DistillOptions::default()
        };
        let multi_entity_html =
            r#"<a href="/x"><button>abcdef &amp; more</button> tail &amp; end</a>"#;
        let _ = distill_html(multi_entity_html, &trunc_opts);
        let mut st_trunc = StreamingDistiller::new(trunc_opts);
        st_trunc.write_str(multi_entity_html);
        let _ = st_trunc.finish();

        // Unquoted attributes hitting '>' directly (class=, style=, hidden=, aria-hidden=, id=, href=)
        // and unclosed rawtext <title> flushed at finish().
        let unquoted_html = concat!(
            "<main id=anc><button class=btn>1</button><button>1b</button><button>1c</button>",
            "<div style=display:none><button>no</button></div>",
            "<div hidden=hidden><button>no</button></div>",
            "<div aria-hidden=true><button>no</button></div>",
            "<button style=display:none>2</button>",
            "<button hidden=hidden>3</button>",
            "<button aria-hidden=true>4</button>",
            "<a id=myid href=\"/unclosed-very-long-quoted-attribute-over-24-bytes>5</a></main><script>abc</scr"
        );
        let _ = distill_html(unquoted_html, &DistillOptions::default());
        let mut st_unq = StreamingDistiller::default();
        for ch in unquoted_html.as_bytes().chunks(5) {
            st_unq.write(ch);
        }
        let _ = st_unq.finish();
        let mut st_carry = StreamingDistiller::default();
        st_carry.write(b"<main><button>ok</button><div unclosed");
        let _ = st_carry.finish();
        let mut st_raw_carry = StreamingDistiller::default();
        st_raw_carry.write(b"<title>partial title</ti");
        let _ = st_raw_carry.finish();

        // Boolean attributes ending directly at '>' (hit_gt == true) and multi-collector truncation + entities.
        let bool_gt = "<main><div hidden><button>no</button></div><button class>c</button><button hidden>h</button></main>";
        let _ = distill_html(bool_gt, &DistillOptions::default());

        let mut two_elems = vec![
            StreamDistilledElement {
                tag: SmolStr::new_static("a"),
                role: None,
                label: String::new(),
                href: None,
                value: None,
                checked: None,
                disabled: false,
                interactive: true,
                selector: "a".to_owned(),
            },
            StreamDistilledElement {
                tag: SmolStr::new_static("button"),
                role: None,
                label: String::new(),
                href: None,
                value: None,
                checked: None,
                disabled: false,
                interactive: true,
                selector: "button".to_owned(),
            },
        ];
        let make_col = |idx: usize, s: &str| TextCollector {
            element_index: idx,
            into_value: false,
            buf: s.to_owned(),
            chars: s.len(),
            last_was_space: false,
            truncated: false,
            has_non_ascii: false,
        };
        let mut two_cols: SmallVec<[TextCollector; 8]> = SmallVec::new();
        two_cols.push(make_col(0, "abc"));
        two_cols.push(make_col(1, ""));
        push_oneshot_text(b"de &amp; f", 4, &mut two_cols, &mut two_elems);
        push_oneshot_text(b"x", 0, &mut two_cols, &mut two_elems);

        let mut st_two = StreamingDistiller::new(DistillOptions {
            max_text_length: 4,
            ..DistillOptions::default()
        });
        st_two.state.elements = two_elems;
        st_two.state.active_collectors.push(make_col(0, "abc"));
        st_two.state.active_collectors.push(make_col(1, ""));
        let _ = st_two.state.push_ascii_prefix_bytes(b"de &amp;");
        st_two.state.options.max_text_length = 0;
        let _ = st_two.state.push_ascii_prefix_bytes(b"abc");

        assert_eq!(packed_tag_to_smolstr(0).as_str(), "");
        assert_eq!(truncate_collapsed("", 5), "");
        st_two.state.elements[0].value = Some("preset".to_owned());
        st_two.state.elements[0].label = "preset".to_owned();
        commit_collector_into(
            &mut st_two.state.elements,
            TextCollector {
                element_index: 0,
                into_value: true,
                buf: "ignored".to_owned(),
                chars: 7,
                last_was_space: false,
                truncated: false,
                has_non_ascii: false,
            },
        );
        commit_collector_into(
            &mut st_two.state.elements,
            TextCollector {
                element_index: 0,
                into_value: false,
                buf: "ignored".to_owned(),
                chars: 7,
                last_was_space: false,
                truncated: false,
                has_non_ascii: false,
            },
        );
    }

    #[test]
    fn distill_options_zero_limits_and_landmarks_off() {
        let opts = DistillOptions {
            max_elements: 0,
            max_text_length: 0,
            include_landmarks: false,
            max_buffered_tag_bytes: 8,
        };
        let res = distill_html("<main><button>Hi</button></main>", &opts);
        assert!(res.elements.is_empty());
        let res2 = distill_html("<div data-very-long-attr=\"1234567890\"></div>", &opts);
        assert!(res2.elements.is_empty());
    }

    #[test]
    fn distill_empty_whitespace_and_landmarks_edge_cases() {
        let opts = DistillOptions::default();
        assert!(distill_html("", &opts).elements.is_empty());
        assert!(distill_html("   \n\t  ", &opts).elements.is_empty());

        let mut st = StreamingDistiller::new(opts.clone());
        let _ = st.write_str("   \t\n");
        let streamed_ws = st.finish();
        assert!(streamed_ws.elements.is_empty());

        let landmarks_html = concat!(
            "<header>H</header><nav>N</nav><main>M</main>",
            "<aside>A</aside><footer>F</footer><search>S</search>",
            "<div role=\"banner\">B</div><div role=\"region\" aria-label=\"R\">Rg</div>"
        );
        let with_lm = distill_html(landmarks_html, &opts);
        assert!(!with_lm.elements.is_empty());

        let mut no_lm_opts = DistillOptions::default();
        no_lm_opts.include_landmarks = false;
        let without_lm = distill_html(landmarks_html, &no_lm_opts);
        assert!(without_lm.elements.len() <= with_lm.elements.len());

        let mut trunc_opts = DistillOptions::default();
        trunc_opts.max_text_length = 4;
        let trunc_res = distill_html("<button>HelloWorld</button>", &trunc_opts);
        assert_eq!(trunc_res.elements.len(), 1);
        assert!(trunc_res.elements[0].label.len() <= 7);
    }

    #[test]
    fn distill_rawtext_comments_and_attribute_edges() {
        let opts = DistillOptions::default();
        let html = concat!(
            "<!DOCTYPE html><!-- comment -->",
            "<script>var x = '<button>fake</button>';</script>",
            "<style>.a { content: '<a href=\"x\">y</a>'; }</style>",
            "<textarea name=\"bio\">inside</textarea>",
            "<input type=\"hidden\" name=\"tok\" value=\"1\">",
            "<button hidden>Hidden</button>",
            "<button aria-hidden=\"true\">AriaHidden</button>",
            "<button disabled aria-label=\"Save\" title=\"SaveBtn\">S</button>",
            "<input type=\"checkbox\" checked>",
            "<div role=\"button\" tabindex=\"0\" contenteditable=\"true\">Custom</div>",
            "<a href=\"/home\" placeholder=\"p\" alt=\"a\">Home</a>",
            "<!-- unclosed comment"
        );
        let res = distill_html(html, &opts);
        assert!(!res.elements.is_empty());
        assert!(res
            .elements
            .iter()
            .all(|e| e.label != "fake" && e.label != "Hidden" && e.label != "AriaHidden"));

        let mut st = StreamingDistiller::new(opts);
        for b in html.as_bytes().chunks(3) {
            let _ = st.write(b);
        }
        let streamed = st.finish();
        assert_eq!(streamed.elements.len(), res.elements.len());
    }
}

#[cfg(test)]
#[path = "tests/inline_stream_distill.rs"]
mod cov_inline;
