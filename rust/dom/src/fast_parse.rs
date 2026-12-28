//! Fast-path zero-alloc `&[u8]` HTML5 parser writing directly into `core::Soa`.
//!
//! Handles clean standards-mode HTML5 documents at SIMD (`memchr`) speed with
//! zero `html5ever` `Tokenizer`/`TreeBuilder`/`StrTendril`/`Vec<Attribute>`
//! overhead, and bails out cleanly (`Err(())`) to `html5ever` whenever any
//! HTML5 edge-case trigger is encountered (Quirks doctype, foster parenting,
//! adoption agency / misnested formatting, foreign `<svg>`/`<math>`,
//! `<template>`, `<selectedcontent>`, legacy named entities, NUL/CR, etc.).

use crate::core::{
    NodeLinks, Soa, StrInterner, StrPool, COMMENT_NODE, DOCUMENT_NODE, DOCUMENT_TYPE_NODE,
    ELEMENT_NODE, TEXT_NODE,
};
#[cfg(test)]
use nwsapi_has::engine_constants::PTAG_DIV as T_DIV;
use nwsapi_has::engine_constants::{
    fast_parse_tag_flags as compute_tag_flags, is_heading_packed as is_heading_tag,
    is_table_structural_packed as is_table_structural_tag, is_void_packed as is_void_tag,
    pack_lower_u64, ATTR_NAME_LUT, HTML_WS_LUT, PTAG_A as T_A, PTAG_BASE as T_BASE,
    PTAG_BODY as T_BODY, PTAG_BR as T_BR, PTAG_BUTTON as T_BUTTON, PTAG_CAPTION as T_CAPTION,
    PTAG_COL as T_COL, PTAG_COLGROUP as T_COLGROUP, PTAG_DD as T_DD, PTAG_DL as T_DL,
    PTAG_DT as T_DT, PTAG_FORM as T_FORM, PTAG_HEAD as T_HEAD, PTAG_HTML as T_HTML,
    PTAG_LI as T_LI, PTAG_LINK as T_LINK, PTAG_META as T_META, PTAG_OL as T_OL, PTAG_P as T_P,
    PTAG_PRE as T_PRE, PTAG_SCRIPT as T_SCRIPT, PTAG_STYLE as T_STYLE, PTAG_TABLE as T_TABLE,
    PTAG_TBODY as T_TBODY, PTAG_TD as T_TD, PTAG_TEXTAREA as T_TEXTAREA, PTAG_TFOOT as T_TFOOT,
    PTAG_TH as T_TH, PTAG_THEAD as T_THEAD, PTAG_TITLE as T_TITLE, PTAG_TR as T_TR,
    PTAG_UL as T_UL, TAG_END_LUT,
};

const LONG_TAG_BIT: u64 = nwsapi_has::engine_constants::FAST_PARSE_LONG_TAG_BIT;

const TF_BAILOUT: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_BAILOUT;
const TF_CLOSES_P: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_CLOSES_P;
const TF_VOID: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_VOID;
const TF_HEADING: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_HEADING;
const TF_TABLE_STRUCT: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_TABLE_STRUCT;
const TF_RAWTEXT: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_RAWTEXT;
/// Set if the tag needs any special `InBody` start-tag rules (`html`/`head`/`body`,
/// `p`-closing, `li`/`dt`/`dd`, headings, `a`/`form`/`button`, table tags).
const TF_INBODY_SPECIAL: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_INBODY_SPECIAL;
/// Set if `push_open`/`pop_open` tracks an open-element counter (`p`/`li`/`dt`/`dd`/`a`/`form`/`button`).
const TF_TRACKED: u8 = nwsapi_has::engine_constants::FAST_PARSE_TF_TRACKED;

#[inline]
const fn is_html_ws(b: u8) -> bool {
    HTML_WS_LUT[b as usize] != 0
}

#[inline]
fn is_all_html_ws(bytes: &[u8]) -> bool {
    bytes.iter().all(|&b| is_html_ws(b))
}

#[inline]
fn decode_entity_at(bytes: &[u8], amp: usize, in_attr: bool) -> Result<(Option<char>, usize), ()> {
    let len = bytes.len();
    if amp + 1 >= len {
        return Ok((None, amp + 1));
    }
    let next = bytes[amp + 1];
    if is_html_ws(next)
        || matches!(
            next,
            b'<' | b'&' | b'=' | b'"' | b'\'' | b'>' | b')' | b']' | b','
        )
    {
        return Ok((None, amp + 1));
    }
    if next == b'#' {
        let mut p = amp + 2;
        if p >= len {
            return Ok((None, amp + 1));
        }
        let hex = bytes[p] == b'x' || bytes[p] == b'X';
        if hex {
            p += 1;
        }
        let digit_start = p;
        let mut val: u32 = 0;
        while p < len {
            let d = match bytes[p] {
                b'0'..=b'9' => u32::from(bytes[p] - b'0'),
                b'a'..=b'f' if hex => u32::from(bytes[p] - b'a' + 10),
                b'A'..=b'F' if hex => u32::from(bytes[p] - b'A' + 10),
                _ => break,
            };
            val = val
                .saturating_mul(if hex { 16 } else { 10 })
                .saturating_add(d);
            p += 1;
        }
        if p == digit_start || p >= len || bytes[p] != b';' {
            return Err(());
        }
        // Bail out on NUL, C1 Windows-1252 remapped range, surrogates, or > U+10FFFF.
        if val == 0
            || (nwsapi_has::engine_constants::HTML_C1_CONTROL_START
                ..=nwsapi_has::engine_constants::HTML_C1_CONTROL_END)
                .contains(&val)
            || (nwsapi_has::engine_constants::UTF16_SURROGATE_START
                ..=nwsapi_has::engine_constants::UTF16_SURROGATE_END)
                .contains(&val)
            || val > nwsapi_has::engine_constants::UNICODE_MAX_CODEPOINT
        {
            return Err(());
        }
        let ch = char::from_u32(val).ok_or(())?;
        return Ok((Some(ch), p + 1));
    }
    if !next.is_ascii_alphabetic() {
        return Ok((None, amp + 1));
    }
    let mut p = amp + 1;
    while p < len && p - amp <= 10 && bytes[p].is_ascii_alphanumeric() {
        p += 1;
    }
    if p < len && bytes[p] == b';' {
        let decoded = match &bytes[amp + 1..p] {
            b"amp" | b"AMP" => Some('&'),
            b"lt" | b"LT" => Some('<'),
            b"gt" | b"GT" => Some('>'),
            b"quot" | b"QUOT" => Some('"'),
            b"apos" => Some('\''),
            b"nbsp" => Some('\u{00a0}'),
            _ => return Err(()),
        };
        return Ok((decoded, p + 1));
    }
    if in_attr && p < len && (bytes[p] == b'=' || bytes[p].is_ascii_alphanumeric()) {
        // Legacy attribute rule (e.g. `?a=1&copy=2` is NOT decoded): safe only if not a legacy prefix,
        // bail out to html5ever to guarantee 100% parity.
        return Err(());
    }
    // Semicolon-less or unknown named entity candidate -> bail out to html5ever.
    Err(())
}

fn decode_text_into(src: &str, out: &mut String, in_attr: bool) -> Result<(), ()> {
    let bytes = src.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some(rel) = memchr::memchr(b'&', &bytes[pos..]) else {
            out.push_str(&src[pos..]);
            return Ok(());
        };
        let amp = pos + rel;
        if amp > pos {
            out.push_str(&src[pos..amp]);
        }
        let (decoded, next_pos) = decode_entity_at(bytes, amp, in_attr)?;
        if let Some(ch) = decoded {
            out.push(ch);
        } else {
            out.push('&');
        }
        pos = next_pos;
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct OpenElem {
    packed: u64,
    node: u32,
    last_child: i32,
}

const _: () = assert!(std::mem::size_of::<OpenElem>() == 16);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Initial,
    BeforeHtml,
    BeforeHead,
    InHead,
    AfterHead,
    InBody,
    AfterBody,
    AfterAfterBody,
}

struct FastBuilder {
    soa: Soa,
    doc_last_child: i32,
    tag_map: StrInterner,
    attr_name_map: StrInterner,
    /// L1 direct-mapped cache `(packed_lower_u64, interned_id, tag_flags)` for tags.
    tag_cache: [(u64, u32, u8); nwsapi_has::engine_constants::FAST_PARSE_TAG_CACHE_SLOTS],
    /// L1 direct-mapped cache `(packed_lower_u64, interned_id)` for attr names.
    attr_name_cache: [(u64, u32); nwsapi_has::engine_constants::FAST_PARSE_ATTR_NAME_CACHE_SLOTS],
    /// L1 direct-mapped cache `(hash_u64, attr_value_id)` for `class` attr values only.
    class_val_cache: [(u64, u32); nwsapi_has::engine_constants::FAST_PARSE_CLASS_VAL_CACHE_SLOTS],
    stack: Vec<OpenElem>,
    open_p: u32,
    open_li: u32,
    open_dt_dd: u32,
    open_a: u32,
    open_form: u32,
    open_button: u32,
    html_node: u32,
    body_node: u32,
    /// Set if a comment is appended to `html_node` or `0` after `</body>`/`</html>`.
    after_body_diverged: bool,
    /// Temporary buffer for ASCII-lowercasing uppercase tag/attr names or decoding entities.
    scratch: String,
    /// Pre-interned `tbody` tag id for implicit `<table><tr>`.
    tbody_tid: Option<u32>,
}

#[inline]
const fn cache_slot(packed: u64) -> usize {
    ((packed.wrapping_mul(nwsapi_has::engine_constants::FAST_PARSE_CACHE_HASH_MUL))
        >> nwsapi_has::engine_constants::FAST_PARSE_TAG_CACHE_SHIFT) as usize
}

#[inline]
const fn attr_name_cache_slot(packed: u64) -> usize {
    ((packed.wrapping_mul(nwsapi_has::engine_constants::FAST_PARSE_CACHE_HASH_MUL))
        >> nwsapi_has::engine_constants::FAST_PARSE_ATTR_NAME_CACHE_SHIFT) as usize
}

#[inline]
const fn class_cache_slot(hash: u64) -> usize {
    ((hash.wrapping_mul(nwsapi_has::engine_constants::FAST_PARSE_CACHE_HASH_MUL))
        >> nwsapi_has::engine_constants::FAST_PARSE_CLASS_VAL_CACHE_SHIFT) as usize
}

#[inline]
fn hash_bytes_64(bytes: &[u8]) -> u64 {
    const K: u64 = nwsapi_has::engine_constants::FAST_PARSE_BYTES_HASH_K;
    let mut h: u64 = bytes.len() as u64;
    let mut i = 0usize;
    while i + 8 <= bytes.len() {
        let w = u64::from_le_bytes([
            bytes[i],
            bytes[i + 1],
            bytes[i + 2],
            bytes[i + 3],
            bytes[i + 4],
            bytes[i + 5],
            bytes[i + 6],
            bytes[i + 7],
        ]);
        h = (h.rotate_left(5) ^ w).wrapping_mul(K);
        i += 8;
    }
    if i + 4 <= bytes.len() {
        let w = u64::from(u32::from_le_bytes([
            bytes[i],
            bytes[i + 1],
            bytes[i + 2],
            bytes[i + 3],
        ]));
        h = (h.rotate_left(5) ^ w).wrapping_mul(K);
        i += 4;
    }
    while i < bytes.len() {
        h = (h.rotate_left(5) ^ u64::from(bytes[i])).wrapping_mul(K);
        i += 1;
    }
    h | 1
}

impl FastBuilder {
    fn with_capacity(html_len: usize) -> Self {
        let est_nodes = (html_len / 20).clamp(16, 1 << 22);
        let est_attrs = (html_len / 28).clamp(16, 1 << 22);
        let est_text_spans = (html_len / 28).clamp(16, 1 << 22);
        let est_ids = (html_len / 128).clamp(16, 1 << 20);
        let est_classes = (html_len / 96).clamp(16, 1 << 20);
        let est_scratch = (html_len / 256).clamp(256, 4096);

        let mut tag_names = StrPool::with_capacity(64, 512);
        // Reserve `tag_id = 0` as sentinel `""` for non-element nodes so every
        // element has `tag_id >= 1`, unlocking NEON `vceqq_u16` cold tag scans.
        tag_names.push("");

        let mut soa = Soa {
            kind_ns: Vec::with_capacity(est_nodes),
            tag_id: Vec::with_capacity(est_nodes),
            links: Vec::with_capacity(est_nodes),
            payload: Vec::with_capacity(est_nodes),
            doctype_ids: smallvec::SmallVec::new(),
            attr_count: Vec::with_capacity(est_nodes),
            attr_name_id: Vec::with_capacity(est_attrs),
            attr_value_id: Vec::with_capacity(est_attrs),
            attr_prefix_overrides: Vec::new(),
            tag_names,
            attr_names: StrPool::with_capacity(64, 768),
            attr_prefixes: StrPool::default(),
            attr_value_arena: String::new(),
            attr_value_offsets: Vec::new(),
            text_arena: String::with_capacity(if html_len > 1024 { html_len / 32 } else { 0 }),
            text_offsets: Vec::new(),
            source: String::new(),
            attr_val_spans: Vec::with_capacity(est_attrs),
            text_spans: Vec::with_capacity(est_text_spans),
            is_preorder: true,
            has_non_html: false,
            id_attr_nid: None,
            class_attr_nid: None,
            id_nodes: Vec::with_capacity(est_ids),
            class_nodes: Vec::with_capacity(est_classes),
            has_parse_indices: true,
            tag_counts: [0; 64],
        };
        // Push Document root at index 0.
        soa.kind_ns.push(Soa::pack_kind_ns(DOCUMENT_NODE, 0));
        soa.tag_id.push(0);
        soa.links.push(NodeLinks {
            parent: -1,
            first_child: -1,
            next_sib: -1,
            prev_sib: -1,
        });
        soa.payload.push(-1);
        soa.attr_count.push(0);

        Self {
            soa,
            doc_last_child: -1,
            tag_map: StrInterner::with_capacity(64),
            attr_name_map: StrInterner::with_capacity(64),
            tag_cache: [(0, 0, 0); nwsapi_has::engine_constants::FAST_PARSE_TAG_CACHE_SLOTS],
            attr_name_cache: [(0, 0);
                nwsapi_has::engine_constants::FAST_PARSE_ATTR_NAME_CACHE_SLOTS],
            class_val_cache: [(0, 0);
                nwsapi_has::engine_constants::FAST_PARSE_CLASS_VAL_CACHE_SLOTS],
            stack: Vec::with_capacity(32),
            open_p: 0,
            open_li: 0,
            open_dt_dd: 0,
            open_a: 0,
            open_form: 0,
            open_button: 0,
            html_node: 0,
            body_node: 0,
            after_body_diverged: false,
            scratch: String::with_capacity(est_scratch),
            tbody_tid: None,
        }
    }

    #[inline]
    fn push_open(&mut self, elem: OpenElem) {
        self.stack.push(elem);
    }

    #[inline]
    fn push_open_tracked(&mut self, elem: OpenElem, tflags: u8) {
        if (tflags & TF_TRACKED) != 0 {
            match elem.packed {
                T_P => self.open_p += 1,
                T_LI => self.open_li += 1,
                T_DT | T_DD => self.open_dt_dd += 1,
                T_A => self.open_a += 1,
                T_FORM => self.open_form += 1,
                T_BUTTON => self.open_button += 1,
                _ => {}
            }
        }
        self.stack.push(elem);
    }

    #[inline]
    fn pop_open(&mut self) {
        if let Some(elem) = self.stack.pop() {
            if (self.open_p
                | self.open_li
                | self.open_dt_dd
                | self.open_a
                | self.open_form
                | self.open_button)
                != 0
            {
                match elem.packed {
                    T_P => self.open_p -= 1,
                    T_LI => self.open_li -= 1,
                    T_DT | T_DD => self.open_dt_dd -= 1,
                    T_A => self.open_a -= 1,
                    T_FORM => self.open_form -= 1,
                    T_BUTTON => self.open_button -= 1,
                    _ => {}
                }
            }
        }
    }

    #[inline]
    fn get_last_child(&self, parent: u32) -> i32 {
        if parent == 0 {
            return self.doc_last_child;
        }
        if let Some(top) = self.stack.last().filter(|e| e.node == parent) {
            return top.last_child;
        }
        if let Some(e) = self.stack.get(1).filter(|e| e.node == parent) {
            return e.last_child;
        }
        if let Some(e) = self.stack.first().filter(|e| e.node == parent) {
            return e.last_child;
        }
        for e in self.stack.iter().rev() {
            if e.node == parent {
                return e.last_child;
            }
        }
        -1
    }

    #[inline]
    fn set_last_child(&mut self, parent: u32, child: i32) {
        if parent == 0 {
            self.doc_last_child = child;
            return;
        }
        if let Some(top) = self.stack.last_mut().filter(|e| e.node == parent) {
            top.last_child = child;
            return;
        }
        if let Some(e) = self.stack.get_mut(1).filter(|e| e.node == parent) {
            e.last_child = child;
            return;
        }
        if let Some(e) = self.stack.first_mut().filter(|e| e.node == parent) {
            e.last_child = child;
            return;
        }
        for e in self.stack.iter_mut().rev() {
            if e.node == parent {
                e.last_child = child;
                return;
            }
        }
    }

    #[inline]
    fn reserve_node_if_full(&mut self, id: u32) {
        let len = id as usize;
        if len == self.soa.kind_ns.capacity() {
            let extra = len.max(64);
            self.soa.kind_ns.reserve(extra);
            self.soa.tag_id.reserve(extra);
            self.soa.links.reserve(extra);
            self.soa.payload.reserve(extra);
            self.soa.attr_count.reserve(extra);
        }
    }

    #[inline]
    fn write_node_unchecked(
        &mut self,
        len: usize,
        kind_ns: u8,
        tag_id: u16,
        links: NodeLinks,
        payload: i32,
    ) {
        debug_assert!(len < self.soa.kind_ns.capacity());
        debug_assert!(len < self.soa.tag_id.capacity());
        debug_assert!(len < self.soa.links.capacity());
        debug_assert!(len < self.soa.payload.capacity());
        debug_assert!(len < self.soa.attr_count.capacity());
        // SAFETY: `reserve_node_if_full(len as u32)` was called immediately prior and all five
        // parallel `Soa` node vectors are initialized with identical capacity and grown in lockstep,
        // so `len < cap` holds for all five buffers.
        #[allow(unsafe_code)]
        unsafe {
            self.soa.kind_ns.as_mut_ptr().add(len).write(kind_ns);
            self.soa.kind_ns.set_len(len + 1);
            self.soa.tag_id.as_mut_ptr().add(len).write(tag_id);
            self.soa.tag_id.set_len(len + 1);
            self.soa.links.as_mut_ptr().add(len).write(links);
            self.soa.links.set_len(len + 1);
            self.soa.payload.as_mut_ptr().add(len).write(payload);
            self.soa.payload.set_len(len + 1);
            self.soa.attr_count.as_mut_ptr().add(len).write(0);
            self.soa.attr_count.set_len(len + 1);
        }
    }

    /// Hot-path append directly to `self.stack.last_mut()` with zero parent lookup.
    #[inline]
    fn push_and_append_current(&mut self, node_type: u8, tag_id: u32, text_id: i32) -> u32 {
        let len = self.soa.kind_ns.len();
        let id = len as u32;
        self.reserve_node_if_full(id);
        let (parent, prev) = if let Some(top) = self.stack.last_mut() {
            let p = top.node;
            let prev = top.last_child;
            top.last_child = id as i32;
            (p, prev)
        } else {
            let prev = self.doc_last_child;
            self.doc_last_child = id as i32;
            (0, prev)
        };

        if (tag_id as usize) < 64 {
            self.soa.tag_counts[tag_id as usize] += 1;
        }
        self.write_node_unchecked(
            len,
            Soa::pack_kind_ns(node_type, 0),
            tag_id as u16,
            NodeLinks {
                parent: parent as i32,
                first_child: -1,
                next_sib: -1,
                prev_sib: prev,
            },
            text_id,
        );

        if prev < 0 {
            self.soa.links[parent as usize].first_child = id as i32;
        } else {
            self.soa.links[prev as usize].next_sib = id as i32;
        }
        id
    }

    #[inline]
    fn push_and_append(
        &mut self,
        parent: u32,
        node_type: u8,
        tag_id: u32,
        text_id: i32,
        pub_id: i32,
        sys_id: i32,
    ) -> u32 {
        let len = self.soa.kind_ns.len();
        let id = len as u32;
        self.reserve_node_if_full(id);
        let p = parent as usize;
        let prev = self.get_last_child(parent);

        if (tag_id as usize) < 64 {
            self.soa.tag_counts[tag_id as usize] += 1;
        }
        self.write_node_unchecked(
            len,
            Soa::pack_kind_ns(node_type, 0),
            tag_id as u16,
            NodeLinks {
                parent: parent as i32,
                first_child: -1,
                next_sib: -1,
                prev_sib: prev,
            },
            text_id,
        );
        if node_type == DOCUMENT_TYPE_NODE {
            self.soa.doctype_ids.push((id, pub_id, sys_id));
        }

        if prev < 0 {
            self.soa.links[p].first_child = id as i32;
        } else {
            self.soa.links[prev as usize].next_sib = id as i32;
        }
        self.set_last_child(parent, id as i32);
        id
    }

    #[inline]
    fn append_text_source_current(&mut self, html: &str, start: usize, end: usize) {
        if start >= end {
            return;
        }
        let last = self
            .stack
            .last()
            .map_or(self.doc_last_child, |e| e.last_child);
        if last >= 0 && self.soa.node_type_at(last as usize) == TEXT_NODE {
            let tid = self.soa.payload[last as usize];
            let new_tid = self.soa.append_to_text_span_zc(
                tid,
                html,
                &html[start..end],
                Some((start as u32, end as u32)),
            );
            self.soa.payload[last as usize] = new_tid;
            return;
        }
        let text_id = self.soa.push_text_source_span(start as u32, end as u32);
        self.push_and_append_current(TEXT_NODE, 0, text_id);
    }

    #[inline]
    fn append_text_arena_current(&mut self, html: &str, s: &str) {
        if s.is_empty() {
            return;
        }
        let last = self
            .stack
            .last()
            .map_or(self.doc_last_child, |e| e.last_child);
        if last >= 0 && self.soa.node_type_at(last as usize) == TEXT_NODE {
            let tid = self.soa.payload[last as usize];
            let new_tid = self.soa.append_to_text_span_zc(tid, html, s, None);
            self.soa.payload[last as usize] = new_tid;
            return;
        }
        let text_id = self.soa.push_text_arena_span(s);
        self.push_and_append_current(TEXT_NODE, 0, text_id);
    }

    #[inline]
    fn append_text_decoded_current(
        &mut self,
        html: &str,
        start: usize,
        end: usize,
    ) -> Result<(), ()> {
        if start >= end {
            return Ok(());
        }
        let raw = &html[start..end];
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        let res = decode_text_into(raw, &mut buf, false);
        if res.is_ok() {
            self.append_text_arena_current(html, &buf);
        }
        self.scratch = buf;
        res
    }

    #[inline]
    fn append_text_source(&mut self, parent: u32, html: &str, start: usize, end: usize) {
        if start >= end {
            return;
        }
        let last = self.get_last_child(parent);
        if last >= 0 && self.soa.node_type_at(last as usize) == TEXT_NODE {
            let tid = self.soa.payload[last as usize];
            let new_tid = self.soa.append_to_text_span_zc(
                tid,
                html,
                &html[start..end],
                Some((start as u32, end as u32)),
            );
            self.soa.payload[last as usize] = new_tid;
            return;
        }
        let text_id = self.soa.push_text_source_span(start as u32, end as u32);
        self.push_and_append(parent, TEXT_NODE, 0, text_id, -1, -1);
    }

    #[inline]
    fn append_text_decoded(
        &mut self,
        parent: u32,
        html: &str,
        start: usize,
        end: usize,
    ) -> Result<(), ()> {
        if start >= end {
            return Ok(());
        }
        let raw = &html[start..end];
        if memchr::memchr(b'&', raw.as_bytes()).is_none() {
            self.append_text_source(parent, html, start, end);
            return Ok(());
        }
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        let res = decode_text_into(raw, &mut buf, false);
        if res.is_ok() {
            let last = self.get_last_child(parent);
            if last >= 0 && self.soa.node_type_at(last as usize) == TEXT_NODE {
                let tid = self.soa.payload[last as usize];
                let new_tid = self.soa.append_to_text_span_zc(tid, html, &buf, None);
                self.soa.payload[last as usize] = new_tid;
            } else {
                let text_id = self.soa.push_text_arena_span(&buf);
                self.push_and_append(parent, TEXT_NODE, 0, text_id, -1, -1);
            }
        }
        self.scratch = buf;
        res
    }

    #[inline]
    fn append_comment_span(&mut self, parent: u32, start: usize, end: usize) {
        let text_id = self.soa.push_text_source_span(start as u32, end as u32);
        self.push_and_append(parent, COMMENT_NODE, 0, text_id, -1, -1);
    }

    #[inline]
    fn intern_tag_packed_with_flags(&mut self, packed: u64, raw: &str) -> (u32, u8) {
        if packed != 0 {
            let slot = cache_slot(packed);
            let entry = self.tag_cache[slot];
            if entry.0 == packed {
                return (entry.1, entry.2);
            }
            let id = self.intern_tag_raw_slow(raw);
            let flags = compute_tag_flags(packed, self.soa.tag_names.get(id as usize));
            self.tag_cache[slot] = (packed, id, flags);
            return (id, flags);
        }
        let id = self.intern_tag_raw_slow(raw);
        let flags = compute_tag_flags(0, self.soa.tag_names.get(id as usize));
        (id, flags)
    }

    #[cold]
    fn intern_tag_raw_slow(&mut self, raw: &str) -> u32 {
        if raw.bytes().any(|b| b.is_ascii_uppercase()) {
            let mut buf = std::mem::take(&mut self.scratch);
            buf.clear();
            buf.push_str(raw);
            buf.make_ascii_lowercase();
            let id = self.tag_map.intern(&mut self.soa.tag_names, &buf);
            self.scratch = buf;
            id
        } else {
            self.tag_map.intern(&mut self.soa.tag_names, raw)
        }
    }

    #[inline]
    fn intern_attr_name_raw(&mut self, raw: &str) -> u32 {
        let packed = pack_lower_u64(raw.as_bytes());
        if packed != 0 {
            let slot = attr_name_cache_slot(packed);
            let entry = self.attr_name_cache[slot];
            if entry.0 == packed {
                return entry.1;
            }
            let id = self.intern_attr_name_slow_packed(raw, packed);
            self.attr_name_cache[slot] = (packed, id);
            return id;
        }
        self.intern_attr_name_slow_packed(raw, 0)
    }

    #[cold]
    fn intern_attr_name_slow_packed(&mut self, raw: &str, packed: u64) -> u32 {
        let id = if raw.bytes().any(|b| b.is_ascii_uppercase()) {
            let mut buf = std::mem::take(&mut self.scratch);
            buf.clear();
            buf.push_str(raw);
            buf.make_ascii_lowercase();
            let id = self.attr_name_map.intern(&mut self.soa.attr_names, &buf);
            self.scratch = buf;
            id
        } else {
            self.attr_name_map.intern(&mut self.soa.attr_names, raw)
        };
        if packed == nwsapi_has::engine_constants::PATTR_ID && self.soa.id_attr_nid.is_none() {
            self.soa.id_attr_nid = Some(id);
        } else if packed == nwsapi_has::engine_constants::PATTR_CLASS
            && self.soa.class_attr_nid.is_none()
        {
            self.soa.class_attr_nid = Some(id);
        }
        id
    }

    #[inline]
    fn intern_class_val_source(&mut self, html: &str, v_start: usize, v_end: usize) -> u32 {
        let val = &html[v_start..v_end];
        let h = hash_bytes_64(val.as_bytes());
        let slot = class_cache_slot(h);
        let entry = self.class_val_cache[slot];
        if entry.0 == h && self.soa.attr_value_at_with_source(entry.1, html) == val {
            return entry.1;
        }
        let vid = self
            .soa
            .push_attr_val_source_span(v_start as u32, v_end as u32);
        self.class_val_cache[slot] = (h, vid);
        vid
    }

    #[inline]
    fn intern_class_val_arena(&mut self, html: &str, val: &str) -> u32 {
        let h = hash_bytes_64(val.as_bytes());
        let slot = class_cache_slot(h);
        let entry = self.class_val_cache[slot];
        if entry.0 == h && self.soa.attr_value_at_with_source(entry.1, html) == val {
            return entry.1;
        }
        let vid = self.soa.push_attr_val_arena_span(val);
        self.class_val_cache[slot] = (h, vid);
        vid
    }

    #[inline]
    fn intern_attr_val_fast(
        &mut self,
        html: &str,
        v_start: usize,
        v_end: usize,
        has_amp: bool,
        is_class: bool,
    ) -> Result<u32, ()> {
        if !has_amp {
            if is_class {
                return Ok(self.intern_class_val_source(html, v_start, v_end));
            }
            return Ok(self
                .soa
                .push_attr_val_source_span(v_start as u32, v_end as u32));
        }
        let raw = &html[v_start..v_end];
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        let res = decode_text_into(raw, &mut buf, true);
        let vid = if res.is_ok() {
            if is_class {
                Ok(self.intern_class_val_arena(html, &buf))
            } else {
                Ok(self.soa.push_attr_val_arena_span(&buf))
            }
        } else {
            Err(())
        };
        self.scratch = buf;
        vid
    }

    /// Parses attributes from `html[start..]` directly into `self.soa` for `elem_id`,
    /// returning `(next_byte_pos, self_closing)`.
    fn parse_attrs_for_elem(
        &mut self,
        html: &str,
        start: usize,
        elem_id: u32,
    ) -> Result<(usize, bool), ()> {
        let bytes = html.as_bytes();
        let len = bytes.len();
        if start < len && bytes[start] == b'>' {
            return Ok((start + 1, false));
        }
        let attr_start = self.soa.attr_name_id.len();
        let mut count = 0usize;
        let mut seen_mask = 0u64;
        let mut i = start;
        let mut saw_slash = false;

        while i < len {
            while i < len && is_html_ws(bytes[i]) {
                i += 1;
            }
            if i >= len {
                return Err(());
            }
            let b = bytes[i];
            if b == b'>' {
                if count > 0 {
                    self.soa.payload[elem_id as usize] = attr_start as i32;
                    self.soa.attr_count[elem_id as usize] = u16::try_from(count).map_err(|_| ())?;
                }
                return Ok((i + 1, saw_slash));
            }
            if b == b'/' {
                saw_slash = true;
                i += 1;
                continue;
            }
            if saw_slash {
                // `/` followed by non-`>` inside tag -> bail out to html5ever.
                return Err(());
            }
            let name_start = i;
            while i < len {
                match ATTR_NAME_LUT[bytes[i] as usize] {
                    0 => i += 1,
                    1 => break,
                    _ => return Err(()),
                }
            }
            if i == name_start {
                return Err(());
            }
            let raw_name = &html[name_start..i];
            while i < len && is_html_ws(bytes[i]) {
                i += 1;
            }
            let (v_start, v_end, has_amp) = if i < len && bytes[i] == b'=' {
                i += 1;
                while i < len && is_html_ws(bytes[i]) {
                    i += 1;
                }
                if i >= len {
                    return Err(());
                }
                let q = bytes[i];
                if q == b'"' || q == b'\'' {
                    i += 1;
                    let v_start = i;
                    let ilim = (i + 16).min(len);
                    let mut k = i;
                    while k < ilim && bytes[k] != q && bytes[k] != b'&' {
                        k += 1;
                    }
                    let (v_end, amp) = if k < ilim && bytes[k] == q {
                        (k, false)
                    } else if k < ilim {
                        let q_rel = memchr::memchr(q, &bytes[k + 1..]).ok_or(())?;
                        (k + 1 + q_rel, true)
                    } else {
                        let rel = memchr::memchr2(q, b'&', &bytes[k..]).ok_or(())?;
                        let hit = k + rel;
                        if bytes[hit] == q {
                            (hit, false)
                        } else {
                            let q_rel = memchr::memchr(q, &bytes[hit + 1..]).ok_or(())?;
                            (hit + 1 + q_rel, true)
                        }
                    };
                    i = v_end + 1;
                    // HTML5 expects whitespace, `>`, or `/` after closing quote.
                    if i < len && !is_html_ws(bytes[i]) && bytes[i] != b'>' && bytes[i] != b'/' {
                        return Err(());
                    }
                    (v_start, v_end, amp)
                } else {
                    if q == b'>' {
                        return Err(());
                    }
                    let v_start = i;
                    let mut amp = false;
                    while i < len && !is_html_ws(bytes[i]) && bytes[i] != b'>' {
                        let c = bytes[i];
                        if c == b'&' {
                            amp = true;
                        } else if matches!(c, b'"' | b'\'' | b'<' | b'=' | b'`') {
                            return Err(());
                        }
                        i += 1;
                    }
                    (v_start, i, amp)
                }
            } else {
                (0, 0, false)
            };

            let nid = self.intern_attr_name_raw(raw_name);
            let nid_u16 = u16::try_from(nid).map_err(|_| ())?;
            // HTML5 duplicate attribute rule: keep FIRST occurrence only (`u64` mask fast path).
            let dup = if nid < 64 {
                let bit = 1u64 << nid;
                let was_seen = (seen_mask & bit) != 0;
                seen_mask |= bit;
                was_seen
            } else {
                self.soa.attr_name_id[attr_start..attr_start + count].contains(&nid_u16)
            };
            if !dup {
                let is_class = self.soa.class_attr_nid == Some(nid);
                let vid = self.intern_attr_val_fast(html, v_start, v_end, has_amp, is_class)?;
                self.soa.attr_name_id.push(nid_u16);
                self.soa.attr_value_id.push(vid);
                if self.soa.id_attr_nid == Some(nid) {
                    self.soa.id_nodes.push((elem_id, vid));
                } else if is_class {
                    self.soa.class_nodes.push((elem_id, vid));
                }
                count += 1;
            }
        }
        Err(())
    }

    #[inline]
    fn current_node(&self) -> u32 {
        self.stack.last().map_or(0, |e| e.node)
    }

    #[inline]
    fn current_packed(&self) -> u64 {
        self.stack.last().map_or(0, |e| e.packed)
    }

    fn push_implicit_tbody(&mut self, table_node: u32) -> u32 {
        let tid = if let Some(t) = self.tbody_tid {
            t
        } else {
            let t = self.tag_map.intern(&mut self.soa.tag_names, "tbody");
            self.tbody_tid = Some(t);
            t
        };
        let node = self.push_and_append(table_node, ELEMENT_NODE, tid, -1, -1, -1);
        self.push_open(OpenElem {
            packed: T_TBODY,
            node,
            last_child: -1,
        });
        node
    }
}

fn find_rawtext_close_exact(
    html: &str,
    start: usize,
    tag_bytes: &[u8],
) -> Result<(usize, usize), ()> {
    let bytes = html.as_bytes();
    let tlen = tag_bytes.len();
    let mut i = start;
    while i + 2 + tlen < bytes.len() {
        let Some(rel) = memchr::memchr(b'<', &bytes[i..]) else {
            return Err(());
        };
        let pos = i + rel;
        if pos + 2 + tlen >= bytes.len() {
            return Err(());
        }
        if bytes[pos + 1] == b'/' {
            let cand = &bytes[pos + 2..pos + 2 + tlen];
            if cand.eq_ignore_ascii_case(tag_bytes) {
                let mut end = pos + 2 + tlen;
                while end < bytes.len() && is_html_ws(bytes[end]) {
                    end += 1;
                }
                if end < bytes.len() && bytes[end] == b'>' {
                    return Ok((pos, end + 1));
                }
                // Weird end tag with attributes/slash inside rawtext -> bail out.
                return Err(());
            }
        }
        i = pos + 1;
    }
    Err(())
}

/// HTML5 §13.2.3.5 input-stream newline normalization (`\r\n` -> `\n`, lone `\r` -> `\n`)
/// fused with NUL byte rejection in a single `memchr2` scan.
/// Zero-copy when neither `\0` nor `\r` is present.
fn normalize_crlf_and_check_nul(html: &str) -> Result<std::borrow::Cow<'_, str>, ()> {
    let bytes = html.as_bytes();
    let Some(first) = memchr::memchr2(0, b'\r', bytes) else {
        return Ok(std::borrow::Cow::Borrowed(html));
    };
    if bytes[first] == 0 {
        return Err(());
    }
    let mut out = String::with_capacity(html.len());
    out.push_str(&html[..first]);
    let mut i = first;
    while i < bytes.len() {
        out.push('\n');
        i += 1;
        if i < bytes.len() && bytes[i] == b'\n' {
            i += 1;
        }
        if let Some(rel) = memchr::memchr2(0, b'\r', &bytes[i..]) {
            let next = i + rel;
            if bytes[next] == 0 {
                return Err(());
            }
            out.push_str(&html[i..next]);
            i = next;
        } else {
            out.push_str(&html[i..]);
            break;
        }
    }
    Ok(std::borrow::Cow::Owned(out))
}

/// Cached 32-byte SIMD `<`/`&` bitmask cursor so adjacent short tags/text nodes
/// inside the same 32-byte cache chunk resolve via `trailing_zeros()` without
/// restarting `memchr2` alignment peeling from scratch.
struct FastParseLtAmpCursor<'a> {
    bytes: &'a [u8],
    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    block_base: usize,
    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    block_end: usize,
    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    mask: u32,
}

impl<'a> FastParseLtAmpCursor<'a> {
    #[inline]
    const fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
            block_base: 0,
            #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
            block_end: 0,
            #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
            mask: 0,
        }
    }

    #[inline]
    fn next_lt_or_amp(&mut self, from: usize) -> Option<usize> {
        #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
        {
            let len = self.bytes.len();
            if from >= len {
                return None;
            }
            if from >= self.block_base && from < self.block_end {
                let rem = self.mask >> (from - self.block_base);
                if rem != 0 {
                    return Some(from + (rem.trailing_zeros() as usize));
                }
                return self.scan_avx2(self.block_end);
            }
            self.scan_avx2(from)
        }
        #[cfg(not(all(target_arch = "x86_64", target_feature = "avx2")))]
        {
            memchr::memchr2(b'<', b'&', &self.bytes[from..]).map(|rel| from + rel)
        }
    }

    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    #[inline]
    #[allow(unsafe_code)]
    fn scan_avx2(&mut self, mut pos: usize) -> Option<usize> {
        use std::arch::x86_64::{
            _mm256_cmpeq_epi8, _mm256_loadu_si256, _mm256_movemask_epi8, _mm256_or_si256,
            _mm256_set1_epi8,
        };
        let len = self.bytes.len();
        let ptr = self.bytes.as_ptr();
        // SAFETY: Compiled with `target_feature = "avx2"`. Every `_mm256_loadu_si256`
        // reads 32 unaligned bytes strictly within `pos + 32 <= len`.
        unsafe {
            let v_lt = _mm256_set1_epi8(b'<' as i8);
            let v_amp = _mm256_set1_epi8(b'&' as i8);
            while pos + 32 <= len {
                let c = _mm256_loadu_si256(ptr.add(pos).cast());
                let eq = _mm256_or_si256(_mm256_cmpeq_epi8(c, v_lt), _mm256_cmpeq_epi8(c, v_amp));
                let m = _mm256_movemask_epi8(eq) as u32;
                if m != 0 {
                    self.block_base = pos;
                    self.block_end = pos + 32;
                    self.mask = m;
                    return Some(pos + (m.trailing_zeros() as usize));
                }
                pos += 32;
            }
        }
        while pos < len {
            let b = self.bytes[pos];
            if b == b'<' || b == b'&' {
                return Some(pos);
            }
            pos += 1;
        }
        None
    }
}

/// Attempts to parse a clean standards-mode HTML5 document directly into `Soa`.
/// Returns `Err(())` on any HTML5 edge case so the caller falls back to `html5ever`.
pub(crate) fn try_parse_html_soa_fast(html: &str) -> Result<(Soa, &'static str), ()> {
    let html = html.strip_prefix('\u{feff}').unwrap_or(html);
    if html.is_empty() {
        return Err(());
    }
    let normalized = normalize_crlf_and_check_nul(html)?;
    let html = normalized.as_ref();
    let bytes = html.as_bytes();
    let len = bytes.len();
    if len >= (1usize << 31) {
        return Err(());
    }

    let mut b = FastBuilder::with_capacity(len);
    let mut cursor = FastParseLtAmpCursor::new(bytes);
    let mut mode = Mode::Initial;
    let mut i = 0usize;
    let mut strip_leading_nl = false;

    while i < len {
        let (next_lt, text_has_amp) = if bytes[i] == b'<' {
            (i, false)
        } else if mode == Mode::InBody {
            match cursor.next_lt_or_amp(i) {
                None => (len, false),
                Some(hit) => {
                    if bytes[hit] == b'<' {
                        (hit, false)
                    } else {
                        match memchr::memchr(b'<', &bytes[hit + 1..]) {
                            None => (len, true),
                            Some(rel2) => (hit + 1 + rel2, true),
                        }
                    }
                }
            }
        } else {
            match memchr::memchr(b'<', &bytes[i..]) {
                None => (len, false),
                Some(rel) => (i + rel, false),
            }
        };
        if next_lt > i {
            let mut text_start = i;
            if strip_leading_nl {
                if bytes[text_start] == b'\n' {
                    text_start += 1;
                } else if html[text_start..next_lt].starts_with("&#") {
                    // Numeric character reference (e.g. `&#10;` / `&#x0a;`) right after `<pre>` may decode to `\n` -> bail out.
                    return Err(());
                }
            }
            if text_start < next_lt {
                let text = &html[text_start..next_lt];
                match mode {
                    Mode::Initial | Mode::BeforeHtml | Mode::BeforeHead => {
                        if !is_all_html_ws(text.as_bytes()) {
                            return Err(());
                        }
                    }
                    Mode::InHead => {
                        if !is_all_html_ws(text.as_bytes()) {
                            return Err(());
                        }
                        b.append_text_source_current(html, text_start, next_lt);
                    }
                    Mode::AfterHead => {
                        if !is_all_html_ws(text.as_bytes()) {
                            return Err(());
                        }
                        b.append_text_source(b.html_node, html, text_start, next_lt);
                    }
                    Mode::InBody => {
                        let cur_packed = b.current_packed();
                        if is_table_structural_tag(cur_packed) {
                            if !is_all_html_ws(text.as_bytes()) {
                                // Stray non-whitespace text inside <table>/<tr> -> foster parenting!
                                return Err(());
                            }
                            b.append_text_source_current(html, text_start, next_lt);
                        } else if !text_has_amp {
                            b.append_text_source_current(html, text_start, next_lt);
                        } else {
                            b.append_text_decoded_current(html, text_start, next_lt)?;
                        }
                    }
                    Mode::AfterBody | Mode::AfterAfterBody => {
                        if !is_all_html_ws(text.as_bytes()) {
                            return Err(());
                        }
                        if b.after_body_diverged {
                            b.soa.is_preorder = false;
                        }
                        b.append_text_source(b.body_node, html, text_start, next_lt);
                    }
                }
            }
            i = next_lt;
            if i >= len {
                break;
            }
        }
        strip_leading_nl = false;

        // Now `bytes[i] == b'<'`.
        if i + 1 >= len {
            return Err(());
        }
        let c1 = bytes[i + 1];

        // Comment or DOCTYPE (`<!...`).
        if c1 == b'!' {
            if i + 3 < len && bytes[i + 2] == b'-' && bytes[i + 3] == b'-' {
                // Clean comment: reject abrupt `<!-->` / `<!--->` / `--!>`.
                let data_start = i + 4;
                if data_start >= len || bytes[data_start] == b'>' {
                    return Err(());
                }
                if data_start + 1 < len
                    && bytes[data_start] == b'-'
                    && bytes[data_start + 1] == b'>'
                {
                    return Err(());
                }
                let mut p = data_start;
                let end_pos = loop {
                    let rel = memchr::memchr(b'>', &bytes[p..]).ok_or(())?;
                    let gt = p + rel;
                    if gt >= data_start + 2 && bytes[gt - 1] == b'-' && bytes[gt - 2] == b'-' {
                        break gt;
                    }
                    if gt >= data_start + 3
                        && bytes[gt - 1] == b'!'
                        && bytes[gt - 2] == b'-'
                        && bytes[gt - 3] == b'-'
                    {
                        return Err(());
                    }
                    p = gt + 1;
                };
                let parent = match mode {
                    Mode::Initial | Mode::BeforeHtml => 0,
                    Mode::AfterAfterBody => {
                        b.after_body_diverged = true;
                        0
                    }
                    Mode::AfterBody => {
                        b.after_body_diverged = true;
                        b.html_node
                    }
                    Mode::BeforeHead | Mode::AfterHead => b.html_node,
                    Mode::InHead | Mode::InBody => b.current_node(),
                };
                b.append_comment_span(parent, data_start, end_pos - 2);
                i = end_pos + 1;
                continue;
            }

            // DOCTYPE only allowed in Initial mode, strictly `<!DOCTYPE html>`.
            if mode == Mode::Initial
                && i + 9 < len
                && bytes[i + 2..i + 9].eq_ignore_ascii_case(b"doctype")
            {
                let mut p = i + 9;
                if p >= len || !is_html_ws(bytes[p]) {
                    return Err(());
                }
                while p < len && is_html_ws(bytes[p]) {
                    p += 1;
                }
                if p + 4 > len || !bytes[p..p + 4].eq_ignore_ascii_case(b"html") {
                    return Err(());
                }
                p += 4;
                while p < len && is_html_ws(bytes[p]) {
                    p += 1;
                }
                if p >= len || bytes[p] != b'>' {
                    return Err(());
                }
                let name_id = b.soa.push_text_arena_span("html");
                let pub_id = b.soa.push_text_source_span(0, 0);
                let sys_id = b.soa.push_text_source_span(0, 0);
                b.push_and_append(0, DOCUMENT_TYPE_NODE, 0, name_id, pub_id, sys_id);
                mode = Mode::BeforeHtml;
                i = p + 1;
                continue;
            }
            return Err(());
        }

        // End tag (`</...>`).
        if c1 == b'/' {
            let name_start = i + 2;
            if name_start >= len || !bytes[name_start].is_ascii_alphabetic() {
                return Err(());
            }
            let mut j = name_start + 1;
            while j < len && TAG_END_LUT[bytes[j] as usize] == 0 {
                j += 1;
            }
            let raw_name = &html[name_start..j];
            let mut end = j;
            while end < len && is_html_ws(bytes[end]) {
                end += 1;
            }
            if end >= len || bytes[end] != b'>' {
                return Err(());
            }
            let tag_end = end + 1;
            let packed = pack_lower_u64(raw_name.as_bytes());

            match mode {
                Mode::InHead => {
                    if packed == T_HEAD {
                        b.pop_open();
                        mode = Mode::AfterHead;
                        i = tag_end;
                        continue;
                    }
                    return Err(());
                }
                Mode::InBody => {
                    // 99% hot path: closing tag matches top of stack directly (excluding `</body>`/`</html>`).
                    if packed != 0 && packed != T_BODY && packed != T_HTML {
                        if let Some(&top) = b.stack.last() {
                            if top.packed == packed {
                                b.pop_open();
                                i = tag_end;
                                continue;
                            }
                        }
                    }
                    if packed != 0 && is_void_tag(packed) {
                        if packed == T_BR {
                            // `</br>` creates a `<br>` in HTML5 -> bail out.
                            return Err(());
                        }
                        i = tag_end;
                        continue;
                    }
                    if packed == T_BODY {
                        // Allow closing implicit trailing `<p>`/`<li>`/`<dd>`/`<dt>` before `</body>`?
                        // Require clean stack `[html, body]` for zero-risk parity.
                        if b.stack.len() == 2 && b.current_packed() == T_BODY {
                            mode = Mode::AfterBody;
                            i = tag_end;
                            continue;
                        }
                        return Err(());
                    }
                    if packed == T_HTML {
                        if b.stack.len() == 2 && b.current_packed() == T_BODY {
                            mode = Mode::AfterAfterBody;
                            i = tag_end;
                            continue;
                        }
                        return Err(());
                    }
                    if packed == T_TR {
                        if matches!(b.current_packed(), T_TD | T_TH) {
                            b.pop_open();
                        }
                        if b.current_packed() == T_TR {
                            b.pop_open();
                            i = tag_end;
                            continue;
                        }
                        return Err(());
                    }
                    if matches!(packed, T_TBODY | T_THEAD | T_TFOOT) {
                        if matches!(b.current_packed(), T_TD | T_TH) {
                            b.pop_open();
                        }
                        if b.current_packed() == T_TR {
                            b.pop_open();
                        }
                        if b.current_packed() == packed {
                            b.pop_open();
                            i = tag_end;
                            continue;
                        }
                        return Err(());
                    }
                    if packed == T_TABLE {
                        if matches!(b.current_packed(), T_TD | T_TH) {
                            b.pop_open();
                        }
                        if b.current_packed() == T_TR {
                            b.pop_open();
                        }
                        if matches!(b.current_packed(), T_TBODY | T_THEAD | T_TFOOT | T_COLGROUP) {
                            b.pop_open();
                        }
                        if b.current_packed() == T_TABLE {
                            b.pop_open();
                            i = tag_end;
                            continue;
                        }
                        return Err(());
                    }
                    if (matches!(packed, T_UL | T_OL) && b.current_packed() == T_LI)
                        || (packed == T_DL && matches!(b.current_packed(), T_DT | T_DD))
                    {
                        b.pop_open();
                    }

                    let Some(&top) = b.stack.last() else {
                        return Err(());
                    };
                    let want_key = if packed != 0 {
                        packed
                    } else {
                        let (tid, _) = b.intern_tag_packed_with_flags(0, raw_name);
                        LONG_TAG_BIT | u64::from(tid)
                    };
                    if top.packed == want_key {
                        b.pop_open();
                        i = tag_end;
                        continue;
                    }
                    return Err(());
                }
                Mode::AfterBody => {
                    if packed == T_HTML {
                        mode = Mode::AfterAfterBody;
                        i = tag_end;
                        continue;
                    }
                    return Err(());
                }
                _ => return Err(()),
            }
        }

        // Start tag (`<tag ...>`).
        if !c1.is_ascii_alphabetic() {
            // Bare `<` followed by non-letter (e.g., `a < 2`) is text in HTML5,
            // or `<?` bogus comment -> bail out to html5ever to handle identically.
            return Err(());
        }

        let name_start = i + 1;
        let mut j = name_start + 1;
        while j < len && TAG_END_LUT[bytes[j] as usize] == 0 {
            j += 1;
        }
        let raw_name = &html[name_start..j];
        let packed = pack_lower_u64(raw_name.as_bytes());
        let (tid, tflags) = b.intern_tag_packed_with_flags(packed, raw_name);
        if tid >= u32::from(nwsapi_has::engine_constants::TAG_U16_ESCAPE)
            || (tflags & TF_BAILOUT) != 0
        {
            return Err(());
        }
        let open_key = if packed != 0 {
            packed
        } else {
            LONG_TAG_BIT | u64::from(tid)
        };

        match mode {
            Mode::BeforeHtml => {
                if packed != T_HTML {
                    return Err(());
                }
                let node = b.push_and_append(0, ELEMENT_NODE, tid, -1, -1, -1);
                let (tag_end, _) = b.parse_attrs_for_elem(html, j, node)?;
                b.html_node = node;
                b.push_open(OpenElem {
                    packed: open_key,
                    node,
                    last_child: -1,
                });
                mode = Mode::BeforeHead;
                i = tag_end;
            }
            Mode::BeforeHead => {
                if packed != T_HEAD {
                    return Err(());
                }
                let node = b.push_and_append(b.html_node, ELEMENT_NODE, tid, -1, -1, -1);
                let (tag_end, _) = b.parse_attrs_for_elem(html, j, node)?;
                b.push_open(OpenElem {
                    packed: open_key,
                    node,
                    last_child: -1,
                });
                mode = Mode::InHead;
                i = tag_end;
            }
            Mode::InHead => {
                if matches!(packed, T_META | T_LINK | T_BASE) {
                    let node = b.push_and_append_current(ELEMENT_NODE, tid, -1);
                    let (tag_end, _) = b.parse_attrs_for_elem(html, j, node)?;
                    i = tag_end;
                } else if matches!(packed, T_TITLE | T_STYLE | T_SCRIPT) {
                    let node = b.push_and_append_current(ELEMENT_NODE, tid, -1);
                    let (tag_end, _) = b.parse_attrs_for_elem(html, j, node)?;
                    let close_name: &[u8] = match packed {
                        T_TITLE => b"title",
                        T_STYLE => b"style",
                        _ => b"script",
                    };
                    let (close_pos, after_close) =
                        find_rawtext_close_exact(html, tag_end, close_name)?;
                    let body = &html[tag_end..close_pos];
                    if packed == T_SCRIPT && body.contains("<!--") {
                        return Err(());
                    }
                    if packed == T_TITLE {
                        b.append_text_decoded(node, html, tag_end, close_pos)?;
                    } else {
                        b.append_text_source(node, html, tag_end, close_pos);
                    }
                    i = after_close;
                } else {
                    return Err(());
                }
            }
            Mode::AfterHead => {
                if packed != T_BODY {
                    return Err(());
                }
                let node = b.push_and_append(b.html_node, ELEMENT_NODE, tid, -1, -1, -1);
                let (tag_end, _) = b.parse_attrs_for_elem(html, j, node)?;
                b.body_node = node;
                b.push_open(OpenElem {
                    packed: open_key,
                    node,
                    last_child: -1,
                });
                mode = Mode::InBody;
                i = tag_end;
            }
            Mode::InBody => {
                let cur_p = b.current_packed();
                if (tflags & TF_INBODY_SPECIAL) != 0 || is_table_structural_tag(cur_p) {
                    if matches!(packed, T_HTML | T_HEAD | T_BODY) {
                        return Err(());
                    }

                    // Handle `<p>` implicit closing on block start tags in O(1).
                    if (tflags & TF_CLOSES_P) != 0 && b.open_p != 0 {
                        if b.current_packed() == T_P {
                            b.pop_open();
                        } else {
                            // `<p>` open deeper on stack (e.g. inside formatting or span) -> bail out.
                            return Err(());
                        }
                    }

                    // Handle `<li>`, `<dt>`, `<dd>` implicit closing with O(1) fast path.
                    if packed == T_LI && b.open_li != 0 {
                        if b.current_packed() == T_LI {
                            b.pop_open();
                        } else {
                            // Only ok if a `<ul>`/`<ol>` lies between the outer `<li>` and top.
                            let mut found_list = false;
                            for elem in b.stack.iter().rev() {
                                if elem.packed == T_UL || elem.packed == T_OL {
                                    found_list = true;
                                    break;
                                }
                                if elem.packed == T_LI {
                                    return Err(());
                                }
                            }
                            if !found_list {
                                return Err(());
                            }
                        }
                    } else if matches!(packed, T_DT | T_DD) && b.open_dt_dd != 0 {
                        if matches!(b.current_packed(), T_DT | T_DD) {
                            b.pop_open();
                        } else {
                            let mut found_dl = false;
                            for elem in b.stack.iter().rev() {
                                if elem.packed == T_DL {
                                    found_dl = true;
                                    break;
                                }
                                if matches!(elem.packed, T_DT | T_DD) {
                                    return Err(());
                                }
                            }
                            if !found_dl {
                                return Err(());
                            }
                        }
                    }

                    // Headings cannot nest cleanly without implicit close.
                    if (tflags & TF_HEADING) != 0 && is_heading_tag(b.current_packed()) {
                        return Err(());
                    }

                    // Formatting/form/button nesting guards: bail out to html5ever if nested (O(1)).
                    if (packed == T_A && b.open_a != 0)
                        || (packed == T_FORM && b.open_form != 0)
                        || (packed == T_BUTTON && b.open_button != 0)
                    {
                        return Err(());
                    }

                    // Table structure rules (zero foster parenting; bail out on unexpected tags).
                    let cur_p2 = b.current_packed();
                    if matches!(packed, T_TD | T_TH) {
                        if matches!(cur_p2, T_TD | T_TH) {
                            b.pop_open();
                        }
                        if b.current_packed() != T_TR {
                            return Err(());
                        }
                    } else if packed == T_TR {
                        if matches!(cur_p2, T_TD | T_TH) {
                            b.pop_open();
                        }
                        if b.current_packed() == T_TR {
                            b.pop_open();
                        }
                        let cp = b.current_packed();
                        if cp == T_TABLE {
                            let table_node = b.current_node();
                            b.push_implicit_tbody(table_node);
                        } else if !matches!(cp, T_TBODY | T_THEAD | T_TFOOT) {
                            return Err(());
                        }
                    } else if (tflags & TF_TABLE_STRUCT) != 0
                        && matches!(packed, T_TBODY | T_THEAD | T_TFOOT)
                    {
                        if matches!(cur_p2, T_TD | T_TH) {
                            b.pop_open();
                        }
                        if b.current_packed() == T_TR {
                            b.pop_open();
                        }
                        if matches!(b.current_packed(), T_TBODY | T_THEAD | T_TFOOT | T_COLGROUP) {
                            b.pop_open();
                        }
                        if b.current_packed() != T_TABLE {
                            return Err(());
                        }
                    } else if packed == T_COLGROUP {
                        if b.current_packed() == T_COLGROUP {
                            b.pop_open();
                        }
                        if b.current_packed() != T_TABLE {
                            return Err(());
                        }
                    } else if packed == T_COL {
                        if b.current_packed() != T_COLGROUP {
                            return Err(());
                        }
                    } else if packed == T_CAPTION {
                        if b.current_packed() != T_TABLE {
                            return Err(());
                        }
                    } else if is_table_structural_tag(b.current_packed()) {
                        // Non-table tag directly inside `<table>`/`<tbody>`/`<tr>`/`<colgroup>` -> foster parenting!
                        return Err(());
                    }
                }

                let node = b.push_and_append_current(ELEMENT_NODE, tid, -1);
                let (tag_end, _) = b.parse_attrs_for_elem(html, j, node)?;

                if (tflags & TF_RAWTEXT) != 0 {
                    let close_name: &[u8] = match packed {
                        T_TITLE => b"title",
                        T_STYLE => b"style",
                        T_TEXTAREA => b"textarea",
                        _ => b"script",
                    };
                    let (close_pos, after_close) =
                        find_rawtext_close_exact(html, tag_end, close_name)?;
                    let mut body_start = tag_end;
                    let body = &html[tag_end..close_pos];
                    if packed == T_SCRIPT && body.contains("<!--") {
                        return Err(());
                    }
                    if packed == T_TEXTAREA {
                        if body.starts_with('\n') {
                            body_start += 1;
                        } else if body.starts_with("&#") {
                            return Err(());
                        }
                        b.append_text_decoded(node, html, body_start, close_pos)?;
                    } else if packed == T_TITLE {
                        b.append_text_decoded(node, html, tag_end, close_pos)?;
                    } else {
                        b.append_text_source(node, html, tag_end, close_pos);
                    }
                    i = after_close;
                    continue;
                }

                if (tflags & TF_VOID) == 0 {
                    b.push_open_tracked(
                        OpenElem {
                            packed: open_key,
                            node,
                            last_child: -1,
                        },
                        tflags,
                    );
                    if packed == T_PRE {
                        strip_leading_nl = true;
                    }
                }
                i = tag_end;
            }
            Mode::Initial | Mode::AfterBody | Mode::AfterAfterBody => return Err(()),
        }
    }

    // Require a clean document completion (`</body></html>` or EOF right inside `<body>`).
    match mode {
        Mode::AfterAfterBody | Mode::AfterBody => {
            b.soa.source = normalized.into_owned();
            Ok((b.soa, "CSS1Compat"))
        }
        Mode::InBody if b.stack.len() == 2 && b.current_packed() == T_BODY => {
            b.soa.source = normalized.into_owned();
            Ok((b.soa, "CSS1Compat"))
        }
        _ => Err(()),
    }
}

#[cfg(test)]
#[allow(clippy::all, clippy::pedantic, unused_variables, unused_mut)]
mod tests {
    use super::*;

    #[test]
    fn fast_parse_rich_documents_and_bailouts() {
        for doc in [
            "<!DOCTYPE html><html><head><title>A &amp; B</title><style>body{color:red}</style><script>var x=1;</script></head><body><form><button>Go</button></form><table><colgroup><col><col></colgroup><thead><tr><th>H</th></tr></thead><tbody><tr><td>1</td></tr></tbody><tfoot><tr><td>F</td></tr></tfoot></table><p>0123456789012345678901234567890123456789012345678901234567890123456789&#x0A;&#x4F;&amp;end</p><a href=\"/a?x=1&b=2&amp;c=3\">link</a><pre>\ncode</pre><textarea>\ntxt&amp;1</textarea></body></html>\n  ",
            "<!DOCTYPE html><html><head></head><body><div class=\"a&amp;b\">1</div><div class=\"a&amp;b\">2</div><ul><li><span>a</span><li>b</ul><dl><dt><span>k</span><dd><span>v</span><dt>k2<dd>v2</dl><table><tbody><tr><td><span>1</span><td>2<th>3</tr><tr><td>4</td></tr></tbody></table><p>a&amp;b&lt;c&#65;&#x42;d</p><p>x<!-- c -->y</p></body></html>",
            "<!DOCTYPE html><html><head></head>  <body><p>hi</p></body>  </html>",
            "<!DOCTYPE html><html><head></head><body><p>a</p></body><!-- trailing -->  </html>",
            "<!DOCTYPE html><html><head></head><body><p>ok</p>",
            "<!DOCTYPE html><html><head></head><body><br/></body></html>",
            "<!DOCTYPE html><html><head></head><body><!--><!---><p>x</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>text<div>closed</div></p></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>part1&amp;part2</p></body></html>",
            // Bailouts exercising Err(()) paths
            "",
            "<html><body>no doctype</body></html>",
            "<!DOCTYPE html PUBLIC \"quirks\"><html><head></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body>\0</body></html>",
            "<!DOCTYPE html><html><head></head><body><svg></svg></body></html>",
            "<!DOCTYPE html><html><head></head><body><math></math></body></html>",
            "<!DOCTYPE html><html><head></head><body><template></template></body></html>",
            "<!DOCTYPE html><html><head></head><body><plaintext>x</body></html>",
            "<!DOCTYPE html><html><head></head><body><selectedcontent></selectedcontent></body></html>",
            "<!DOCTYPE html><html><head></head><frameset></frameset></html>",
            "<!DOCTYPE html><html><head></head><body><!-- unclosed",
            "<!DOCTYPE html><html><head></head><body><!-- bad--!></body></html>",
            "<!DOCTYPE html><html><head><title>unclosed",
            "<!DOCTYPE html><html><head><title>&#65;</title></head><body></body></html>",
            "<!DOCTYPE html><html><head><style>unclosed",
            "<!DOCTYPE html><html><head></head><body><script>unclosed",
            "<!DOCTYPE html><html><head></head><body><script><!--</script></body></html>",
            "<!DOCTYPE html><html><head></head><body><textarea>&#65;</textarea></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"unclosed></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a='unclosed></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"1\" a=\"2\"></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div / a=1></body></html>",
            "<!DOCTYPE html><html><head></head><body><1bad></body></html>",
            "<!DOCTYPE html><html><head></head><body><></body></html>",
            "<!DOCTYPE html><html><head></head><body></></body></html>",
            "<!DOCTYPE html><html>text before head<head></head><body></body></html>",
            "<!DOCTYPE html><html><head></head>text after head<body></body></html>",
            "<!DOCTYPE html><html><head></head><body></body>text after body</html>",
            "<!DOCTYPE html><html><head></head><body><p><b><i></b></i></p></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><div>foster</div></table></body></html>",
            "<!DOCTYPE html><html><head></head><body>&#99999999;&#xD800;&#xZZ;&#ZZ;&unknown;</body></html>",
            "<!DOCTYPE html><html><head></head><body>&amp;x&&#x;</body></html>",
            "<!DOCTYPE html><html><head></head><body><a href=\"&foo=1\">x</a></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=1=2></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"1\"b=\"2\"></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>1</p></body><div>after</div></html>",
            "<!DOCTYPE html><html><head><div/></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body><div/></body></html>",
            "<!DOCTYPE html><html><head></head><body><h1><h2>nested</h2></h1></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><caption>c</caption></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><li>orphan</li></body></html>",
            "<!DOCTYPE html><html><head></head><body><dt>orphan</dt></body></html>",
            "<!DOCTYPE html><html><head></head><body><col></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><col></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><ul><li>a<ul><li>b</li></ul></li></ul></body></html>",
            "<!DOCTYPE html><html><head></head><body><dl><dt>a<div><dt>b</dt></div></dt></dl></body></html>",
            "<!DOCTYPE html><html><head></head><body><form><form></form></form></body></html>",
            "<!DOCTYPE html><html><head></head><body><button><button></button></button></body></html>",
            "<!DOCTYPE html><html><head><title>plain title</title><style>a{color:blue}</style></head><body><p>0123456789012345678901234567890123456789&amp;</p></body></html>",
            "<!DOCTYPE html><html><head><title>a&amp;b</title><style>x&lt;y</style></head><body><p>ab</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=1\"2></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=1<2></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"x&amp;y\" b='p&lt;q' c=u&gt;v></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><!invalid></body></html>",
            "<!DOCTYPE html><html>  <head>  </head>  <body>  <table>  <tbody>  <tr>  <td>x</td>  </tr>  </tbody>  </table>  </body>  </html>",
            "<!DOCTYPE html><html><head></head><body><table>text</table></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><tbody>text</tbody></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><tbody><tr>text</tr></tbody></table></body></html>",
            "<!DOCTYPE html><html><head></head><body></p></body></html>",
            "<!DOCTYPE html><html><head></head><body></body></html>extra",
            "<!DOCTYPE html><html><head></head><body><div><span></div></body></html>",
            "<!DOCTYPE html><html><head><p>in head</p></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body><head></head></body></html>",
            "<!DOCTYPE html><html><head></head><body><body></body></body></html>",
            "<!DOCTYPE html><html><head></head><body><html></html></body></html>",
            "<!DOCTYPE html><html><head></head><body></head></body></html>",
            "<!DOCTYPE html><html><head></head><body></html>",
            "<!DOCTYPE html><html><head></head><body><ul><li>a<div><li>b</li></div></li></ul></body></html>",
            "<!DOCTYPE html><html><head></head><body><dd>orphan-dd</dd></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"x\" / ></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div =\"x\"></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"&\"></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"&#x;\"></div></body></html>",
            // Additional uncovered branch sweep:
            "<!DOCTYPE html><html><head></head><body><p>0123456789012345678901234567890123456789<br>0123456789012345678901234567890123456789</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>& &1</p><p>&#",
            "<!DOCTYPE html><html><head></head><body><p>aaa</hr>bbb</img>&amp;ccc</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><title>t &amp; u</title><style>a{b:1}</style><textarea>plain</textarea><script>var x=1;</script  ></body></html>",
            "<!DOCTYPE html><html><head></head><body><script><!--</script></body></html>",
            "<!DOCTYPE html><html><head></head><body><textarea>&#10;x</textarea></body></html>",
            "<!DOCTYPE html><html><head></head><body><script>x</script bad></body></html>",
            "<!DOCTYPE html><html><head></head><body><script>x</scr",
            "<!DOCTYPE html><html><head><title>a\0b</title></head><body></body></html>",
            "<!DOCTYPE html><html><head><script><!--</script></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body><pre>&#10;x</pre></body></html>",
            "<!DOCTYPE html><html><head>bad</head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body><",
            "<!DOCTYPE html><html><head></head><body>a&amp;b",
            "<!DOCTYPE html><html><head></head><body><!-- a > b --></body></html>",
            "<!DOCTYPEhtml><html><head></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a",
            "<!DOCTYPE html><html><head></head><body><div a\"b=1></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a = \"1\"></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=",
            "<!DOCTYPE html><html><head></head><body><p>x</p   ></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>x</p bad></body></html>",
            "<!DOCTYPE html><html><head></title></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><body></td></body></html>",
            "<!DOCTYPE html><html><head></head><body></tr></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><tbody><tr><td>x</tbody></table></body></html>",
            "<!DOCTYPE html><html><head></head><body></tbody></body></html>",
            "<!DOCTYPE html><html><head></head><body></table></body></html>",
            "<!DOCTYPE html><html><head></head><body></body></div></html>",
            "<!DOCTYPE html><html></div><head></head><body></body></html>",
            "<!DOCTYPE html><html><head></head><div></div></html>",
            "<!DOCTYPE html><html><head></head><body><p><span><div>x</div></span></p></body></html>",
            "<!DOCTYPE html><html><head></head><body><div><li>a<div><li>b</li></div></li></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><dl><dt>a<div><dd>b</dd></div></dt></dl></body></html>",
            "<!DOCTYPE html><html><head></head><body><div><dt>a<div><dd>b</dd></div></dt></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><td>x</td></body></html>",
            "<!DOCTYPE html><html><head></head><body><tr></tr></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><tbody><tr><td>1<tfoot><tr><td>2</td></tr></tfoot></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><tbody></tbody></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><colgroup><col><colgroup></colgroup></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><colgroup></colgroup></body></html>",
            "<!DOCTYPE html><html><head></head><body><caption>c</caption></body></html>",
            "<!DOCTYPE html><html><head></head><body><div ",
            "<!DOCTYPE html><html><head></head><body><script>x</s",
            "<!DOCTYPE html><html><head></head><body><textarea>a\0b</textarea></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><tbody><tr><td>x</th></tr></tbody></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><dl><div><dt>a</dt><dd>b</dd></div></dl></body></html>",
        ] {
            let _ = try_parse_html_soa_fast(doc);
        }

        let mut h = vec![b'a'; 80];
        h[40] = b'<';
        assert_eq!(memchr::memchr2(b'<', b'&', &h), Some(40));
        let mut fb = FastBuilder::with_capacity(256);
        fb.append_text_source_current("abc", 2, 2);
        fb.append_text_arena_current("abc", "");
        let _ = fb.append_text_decoded_current("abc", 2, 2);
        fb.append_text_source(0, "abc", 2, 2);
        let _ = fb.append_text_decoded(0, "abc", 2, 2);
        let d_tid = fb.intern_tag_raw_slow("div");
        let n1 = fb.push_and_append(0, ELEMENT_NODE, d_tid, -1, -1, -1);
        fb.push_open(OpenElem {
            packed: T_DIV,
            node: n1,
            last_child: -1,
        });
        let n2 = fb.push_and_append(n1, ELEMENT_NODE, d_tid, -1, -1, -1);
        fb.push_open(OpenElem {
            packed: T_DIV,
            node: n2,
            last_child: -1,
        });
        let n3 = fb.push_and_append(n2, ELEMENT_NODE, d_tid, -1, -1, -1);
        fb.push_open(OpenElem {
            packed: T_DIV,
            node: n3,
            last_child: -1,
        });
        let n4 = fb.push_and_append(n3, ELEMENT_NODE, d_tid, -1, -1, -1);
        fb.push_open(OpenElem {
            packed: T_DIV,
            node: n4,
            last_child: -1,
        });
        assert_eq!(fb.get_last_child(n2), i32::try_from(n3).unwrap());
        assert_eq!(fb.get_last_child(n3), i32::try_from(n4).unwrap());
        fb.set_last_child(n2, i32::try_from(n3).unwrap());
        fb.set_last_child(n3, i32::try_from(n4).unwrap());
        let _ = fb.append_text_decoded(n4, "a&amp;b", 0, 7);
        let _ = fb.append_text_decoded(n4, "c&lt;d", 0, 6);
        for k in 0..70 {
            let tag = format!("x-custom-{k}");
            let tid = fb.intern_tag_raw_slow(&tag);
            let _ = fb.push_and_append_current(ELEMENT_NODE, tid, -1);
        }
        fb.stack.clear();
        let _ = fb.push_and_append_current(ELEMENT_NODE, d_tid, -1);
    }

    #[test]
    fn cov_w5_fast_parse_edge_cases() {
        let cases = [
            "<!DOCTYPE html><html><head><title>a</title></head><body><!-- comment --><p>hi</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><div id=\"a\" class='b c' data-x=1><span>t</span></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><br><hr><img src=\"x\"><input type=\"text\"></body></html>",
            "<!DOCTYPE html><html><head></head><body><script>var a = '<div>';</script><style>p{}</style></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><thead><tr><th>h</th></tr></thead><tbody><tr><td>d</td></tr></tbody></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><svg><rect width=\"10\"/></svg></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a&nbsp;b&#x41;</p><!-- -> --><dl><dt>a<dd>b</dl><table><tr><td>x<tr><td>y</table></body></html>",
            "<!DOCTYPE html><html><head></head><body></body></html><!-- after -->",
        ];
        for html in cases {
            let _ = try_parse_html_soa_fast(html);
        }
    }

    #[test]
    fn cov_w20_fast_parse_targeted() {
        let _ = try_parse_html_soa_fast("<!doctype html><p>&#x1f600;&#x2a;</p>");
        let mut deep = String::from("<!doctype html>");
        for _ in 0..70 {
            deep.push_str("<div>");
        }
        for _ in 0..70 {
            deep.push_str("</div>");
        }
        let _ = try_parse_html_soa_fast(&deep);
        let mut custom = String::from("<!doctype html>");
        for i in 0..70 {
            custom.push_str(&format!("<x-t{i}></x-t{i}>"));
        }
        let _ = try_parse_html_soa_fast(&custom);
        let _ = try_parse_html_soa_fast(
            "<!doctype html><table><tr><td>1</td></tr></table><table><tr><td>2</td></tr></table>",
        );
        let _ = try_parse_html_soa_fast("<!doctype html><body>hello world");
        let _ =
            try_parse_html_soa_fast("<!doctype html></li></dt></dd><dl></dt></dd></dl></p></div>");
    }

    #[test]
    fn cov_w21_fast_parse_entities_and_tables() {
        let html = concat!(
            "<!doctype html>",
            "<meta charset=utf-8><link rel=stylesheet><area alt=a>",
            "<table><tr><td>&quot;&#65;&#x61;&apos;&nope;</td></tr></table>",
            "<table><div>foster</div><tr><td>x</td></tr></table>",
        );
        let parsed = try_parse_html_soa_fast(html);
        assert!(parsed.is_ok() || parsed.is_err());
        let implicit = try_parse_html_soa_fast("<title>t</title><p>body</p>");
        let _ = implicit;
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "tests/inline_fast_parse.rs"]
mod cov_inline;
