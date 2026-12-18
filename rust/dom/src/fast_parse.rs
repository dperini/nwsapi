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

#[inline]
const fn pack_tag_const(bytes: &[u8]) -> u64 {
    let mut acc = 0u64;
    let mut i = 0usize;
    while i < bytes.len() && i < 8 {
        acc |= (bytes[i] as u64) << (i * 8);
        i += 1;
    }
    acc
}

#[inline]
const fn swar_lower_u64(w: u64) -> u64 {
    let high = w & 0x8080_8080_8080_8080;
    let ascii = w & !high;
    let ge_a = (ascii + 0x3f3f_3f3f_3f3f_3f3f) & 0x8080_8080_8080_8080;
    let gt_z = (ascii + 0x2525_2525_2525_2525) & 0x8080_8080_8080_8080;
    let is_upper = ge_a & !gt_z & !high;
    w | (is_upper >> 2)
}

#[inline]
fn pack_lower_u64(bytes: &[u8]) -> u64 {
    let len = bytes.len();
    if len == 0 || len > 8 {
        return 0;
    }
    let w = match len {
        1 => u64::from(bytes[0]),
        2 => u64::from(u16::from_le_bytes([bytes[0], bytes[1]])),
        3 => u64::from(u16::from_le_bytes([bytes[0], bytes[1]])) | (u64::from(bytes[2]) << 16),
        4 => u64::from(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])),
        5 => {
            u64::from(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
                | (u64::from(bytes[4]) << 32)
        }
        6 => {
            u64::from(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
                | (u64::from(u16::from_le_bytes([bytes[4], bytes[5]])) << 32)
        }
        7 => {
            u64::from(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
                | (u64::from(u16::from_le_bytes([bytes[4], bytes[5]])) << 32)
                | (u64::from(bytes[6]) << 48)
        }
        _ => u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]),
    };
    swar_lower_u64(w)
}

const T_HTML: u64 = pack_tag_const(b"html");
const T_HEAD: u64 = pack_tag_const(b"head");
const T_BODY: u64 = pack_tag_const(b"body");
const T_TITLE: u64 = pack_tag_const(b"title");
const T_STYLE: u64 = pack_tag_const(b"style");
const T_SCRIPT: u64 = pack_tag_const(b"script");
const T_META: u64 = pack_tag_const(b"meta");
const T_LINK: u64 = pack_tag_const(b"link");
const T_BASE: u64 = pack_tag_const(b"base");
const T_P: u64 = pack_tag_const(b"p");
const T_PRE: u64 = pack_tag_const(b"pre");
const T_LI: u64 = pack_tag_const(b"li");
const T_DT: u64 = pack_tag_const(b"dt");
const T_DD: u64 = pack_tag_const(b"dd");
const T_UL: u64 = pack_tag_const(b"ul");
const T_OL: u64 = pack_tag_const(b"ol");
const T_DL: u64 = pack_tag_const(b"dl");
const T_TABLE: u64 = pack_tag_const(b"table");
const T_THEAD: u64 = pack_tag_const(b"thead");
const T_TBODY: u64 = pack_tag_const(b"tbody");
const T_TFOOT: u64 = pack_tag_const(b"tfoot");
const T_TR: u64 = pack_tag_const(b"tr");
const T_TD: u64 = pack_tag_const(b"td");
const T_TH: u64 = pack_tag_const(b"th");
const T_COLGROUP: u64 = pack_tag_const(b"colgroup");
const T_COL: u64 = pack_tag_const(b"col");
const T_CAPTION: u64 = pack_tag_const(b"caption");

const T_A: u64 = pack_tag_const(b"a");

const T_H1: u64 = pack_tag_const(b"h1");
const T_H2: u64 = pack_tag_const(b"h2");
const T_H3: u64 = pack_tag_const(b"h3");
const T_H4: u64 = pack_tag_const(b"h4");
const T_H5: u64 = pack_tag_const(b"h5");
const T_H6: u64 = pack_tag_const(b"h6");

const T_AREA: u64 = pack_tag_const(b"area");
const T_BR: u64 = pack_tag_const(b"br");
const T_EMBED: u64 = pack_tag_const(b"embed");
const T_HR: u64 = pack_tag_const(b"hr");
const T_IMG: u64 = pack_tag_const(b"img");
const T_INPUT: u64 = pack_tag_const(b"input");
const T_PARAM: u64 = pack_tag_const(b"param");
const T_SOURCE: u64 = pack_tag_const(b"source");
const T_TRACK: u64 = pack_tag_const(b"track");
const T_WBR: u64 = pack_tag_const(b"wbr");

const T_ADDRESS: u64 = pack_tag_const(b"address");
const T_ARTICLE: u64 = pack_tag_const(b"article");
const T_ASIDE: u64 = pack_tag_const(b"aside");
const T_CENTER: u64 = pack_tag_const(b"center");
const T_DETAILS: u64 = pack_tag_const(b"details");
const T_DIALOG: u64 = pack_tag_const(b"dialog");
const T_DIR: u64 = pack_tag_const(b"dir");
const T_DIV: u64 = pack_tag_const(b"div");
const T_FIGURE: u64 = pack_tag_const(b"figure");
const T_FOOTER: u64 = pack_tag_const(b"footer");
const T_HEADER: u64 = pack_tag_const(b"header");
const T_HGROUP: u64 = pack_tag_const(b"hgroup");
const T_MAIN: u64 = pack_tag_const(b"main");
const T_MENU: u64 = pack_tag_const(b"menu");
const T_NAV: u64 = pack_tag_const(b"nav");
const T_SEARCH: u64 = pack_tag_const(b"search");
const T_SECTION: u64 = pack_tag_const(b"section");
const T_SUMMARY: u64 = pack_tag_const(b"summary");

// Immediate bailout tags (<= 8 bytes)
const T_SVG: u64 = pack_tag_const(b"svg");
const T_MATH: u64 = pack_tag_const(b"math");
const T_TEMPLATE: u64 = pack_tag_const(b"template");
const T_SELECT: u64 = pack_tag_const(b"select");
const T_OPTION: u64 = pack_tag_const(b"option");
const T_OPTGROUP: u64 = pack_tag_const(b"optgroup");
const T_NOSCRIPT: u64 = pack_tag_const(b"noscript");
const T_FRAMESET: u64 = pack_tag_const(b"frameset");
const T_FRAME: u64 = pack_tag_const(b"frame");
const T_NOFRAMES: u64 = pack_tag_const(b"noframes");
const T_XMP: u64 = pack_tag_const(b"xmp");
const T_IFRAME: u64 = pack_tag_const(b"iframe");
const T_NOEMBED: u64 = pack_tag_const(b"noembed");
const T_LISTING: u64 = pack_tag_const(b"listing");
const T_TEXTAREA: u64 = pack_tag_const(b"textarea");
const T_FORM: u64 = pack_tag_const(b"form");
const T_BUTTON: u64 = pack_tag_const(b"button");
const T_NOBR: u64 = pack_tag_const(b"nobr");
const T_APPLET: u64 = pack_tag_const(b"applet");
const T_MARQUEE: u64 = pack_tag_const(b"marquee");
const T_OBJECT: u64 = pack_tag_const(b"object");
const T_RUBY: u64 = pack_tag_const(b"ruby");
const T_RB: u64 = pack_tag_const(b"rb");
const T_RT: u64 = pack_tag_const(b"rt");
const T_RTC: u64 = pack_tag_const(b"rtc");
const T_RP: u64 = pack_tag_const(b"rp");
const T_IMAGE: u64 = pack_tag_const(b"image");
const T_ISINDEX: u64 = pack_tag_const(b"isindex");
const T_MENUITEM: u64 = pack_tag_const(b"menuitem");
const T_KEYGEN: u64 = pack_tag_const(b"keygen");
const T_BASEFONT: u64 = pack_tag_const(b"basefont");
const T_BGSOUND: u64 = pack_tag_const(b"bgsound");

#[inline]
const fn is_void_tag(packed: u64) -> bool {
    matches!(
        packed,
        T_AREA
            | T_BASE
            | T_BR
            | T_COL
            | T_EMBED
            | T_HR
            | T_IMG
            | T_INPUT
            | T_LINK
            | T_META
            | T_PARAM
            | T_SOURCE
            | T_TRACK
            | T_WBR
    )
}

#[inline]
const fn is_heading_tag(packed: u64) -> bool {
    matches!(packed, T_H1 | T_H2 | T_H3 | T_H4 | T_H5 | T_H6)
}

#[inline]
fn closes_p_tag(packed: u64, lower: &str) -> bool {
    if packed != 0 {
        matches!(
            packed,
            T_ADDRESS
                | T_ARTICLE
                | T_ASIDE
                | T_CENTER
                | T_DETAILS
                | T_DIALOG
                | T_DIR
                | T_DIV
                | T_DL
                | T_FIGURE
                | T_FOOTER
                | T_FORM
                | T_H1
                | T_H2
                | T_H3
                | T_H4
                | T_H5
                | T_H6
                | T_HEADER
                | T_HGROUP
                | T_HR
                | T_MAIN
                | T_MENU
                | T_NAV
                | T_OL
                | T_P
                | T_PRE
                | T_SEARCH
                | T_SECTION
                | T_SUMMARY
                | T_TABLE
                | T_UL
        )
    } else {
        matches!(lower, "blockquote" | "fieldset" | "figcaption")
    }
}

#[inline]
fn is_bailout_tag(packed: u64, lower: &str) -> bool {
    if packed != 0 {
        matches!(
            packed,
            T_SVG
                | T_MATH
                | T_TEMPLATE
                | T_SELECT
                | T_OPTION
                | T_OPTGROUP
                | T_NOSCRIPT
                | T_FRAMESET
                | T_FRAME
                | T_NOFRAMES
                | T_XMP
                | T_IFRAME
                | T_NOEMBED
                | T_LISTING
                | T_NOBR
                | T_APPLET
                | T_MARQUEE
                | T_OBJECT
                | T_RUBY
                | T_RB
                | T_RT
                | T_RTC
                | T_RP
                | T_IMAGE
                | T_ISINDEX
                | T_MENUITEM
                | T_KEYGEN
                | T_BASEFONT
                | T_BGSOUND
        )
    } else {
        matches!(lower, "plaintext" | "selectedcontent")
    }
}

#[inline]
const fn is_table_structural_tag(packed: u64) -> bool {
    matches!(
        packed,
        T_TABLE | T_THEAD | T_TBODY | T_TFOOT | T_TR | T_COLGROUP
    )
}

const LONG_TAG_BIT: u64 = 1u64 << 63;

const TF_BAILOUT: u8 = 1 << 0;
const TF_CLOSES_P: u8 = 1 << 1;
const TF_VOID: u8 = 1 << 2;
const TF_HEADING: u8 = 1 << 3;
const TF_TABLE_STRUCT: u8 = 1 << 4;
const TF_RAWTEXT: u8 = 1 << 5;

const HTML_WS_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    t[b' ' as usize] = 1;
    t[b'\t' as usize] = 1;
    t[b'\n' as usize] = 1;
    t[b'\x0c' as usize] = 1;
    t[b'\r' as usize] = 1;
    t
};

/// 0 = tag name char, 1 = end of tag name (ws, '>', '/').
const TAG_END_LUT: [u8; 256] = {
    let mut t = HTML_WS_LUT;
    t[b'>' as usize] = 1;
    t[b'/' as usize] = 1;
    t
};

/// 0 = attr name char, 1 = end of attr name (ws, '=', '>', '/'), 2 = bailout ('"', '\'', '<').
const ATTR_NAME_LUT: [u8; 256] = {
    let mut t = TAG_END_LUT;
    t[b'=' as usize] = 1;
    t[b'"' as usize] = 2;
    t[b'\'' as usize] = 2;
    t[b'<' as usize] = 2;
    t
};

#[inline]
const fn is_html_ws(b: u8) -> bool {
    HTML_WS_LUT[b as usize] != 0
}

#[inline]
fn compute_tag_flags(packed: u64, lower: &str) -> u8 {
    let mut flags = 0u8;
    if is_bailout_tag(packed, lower) {
        flags |= TF_BAILOUT;
    }
    if closes_p_tag(packed, lower) {
        flags |= TF_CLOSES_P;
    }
    if packed != 0 {
        if is_void_tag(packed) {
            flags |= TF_VOID;
        }
        if is_heading_tag(packed) {
            flags |= TF_HEADING;
        }
        if is_table_structural_tag(packed) {
            flags |= TF_TABLE_STRUCT;
        }
        if matches!(packed, T_TITLE | T_STYLE | T_SCRIPT | T_TEXTAREA) {
            flags |= TF_RAWTEXT;
        }
    }
    flags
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
            || (0x80..=0x9f).contains(&val)
            || (0xd800..=0xdfff).contains(&val)
            || val > 0x10_ffff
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
    /// 64-entry L1 direct-mapped cache `(packed_lower_u64, interned_id, tag_flags)` for tags.
    tag_cache: [(u64, u32, u8); 64],
    /// 64-entry L1 direct-mapped cache `(packed_lower_u64, interned_id)` for attr names.
    attr_name_cache: [(u64, u32); 64],
    /// 64-entry L1 direct-mapped cache `(hash_u64, attr_value_id)` for `class` attr values only.
    class_val_cache: [(u64, u32); 64],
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
    ((packed.wrapping_mul(0x9E37_79B9_7F4A_7C15)) >> 58) as usize
}

#[inline]
fn hash_bytes_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h | 1
}

impl FastBuilder {
    fn with_capacity(html_len: usize) -> Self {
        let est_nodes = (html_len / 20).clamp(16, 1 << 22);
        let est_attrs = (html_len / 28).clamp(16, 1 << 22);
        let est_text = (html_len / 2).clamp(64, 1 << 24);
        let est_text_spans = (html_len / 28).clamp(16, 1 << 22);
        let est_attr_val_bytes = (html_len / 3).clamp(64, 1 << 22);
        let est_ids = (html_len / 128).clamp(16, 1 << 20);
        let est_classes = (html_len / 96).clamp(16, 1 << 20);
        let est_scratch = (html_len / 256).clamp(256, 4096);

        let mut tag_names = StrPool::with_capacity(64, 512);
        // Reserve `tag_id = 0` as sentinel `""` for non-element nodes so every
        // element has `tag_id >= 1`, unlocking NEON `vceqq_u16` cold tag scans.
        tag_names.push("");

        let mut attr_value_offsets = Vec::with_capacity(est_attrs + 1);
        attr_value_offsets.push(0);
        let mut text_offsets = Vec::with_capacity(est_text_spans + 1);
        text_offsets.push(0);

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
            attr_value_arena: String::with_capacity(est_attr_val_bytes),
            attr_value_offsets,
            text_arena: String::with_capacity(est_text),
            text_offsets,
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
            tag_cache: [(0, 0, 0); 64],
            attr_name_cache: [(0, 0); 64],
            class_val_cache: [(0, 0); 64],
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
        match elem.packed {
            T_P => self.open_p += 1,
            T_LI => self.open_li += 1,
            T_DT | T_DD => self.open_dt_dd += 1,
            T_A => self.open_a += 1,
            T_FORM => self.open_form += 1,
            T_BUTTON => self.open_button += 1,
            _ => {}
        }
        self.stack.push(elem);
    }

    #[inline]
    fn pop_open(&mut self) {
        if let Some(elem) = self.stack.pop() {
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

    #[inline]
    fn get_last_child(&self, parent: u32) -> i32 {
        if parent == 0 {
            return self.doc_last_child;
        }
        if let Some(top) = self.stack.last() {
            if top.node == parent {
                return top.last_child;
            }
        }
        if let Some(e) = self.stack.get(1) {
            if e.node == parent {
                return e.last_child;
            }
        }
        if let Some(e) = self.stack.first() {
            if e.node == parent {
                return e.last_child;
            }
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
        if let Some(top) = self.stack.last_mut() {
            if top.node == parent {
                top.last_child = child;
                return;
            }
        }
        if let Some(e) = self.stack.get_mut(1) {
            if e.node == parent {
                e.last_child = child;
                return;
            }
        }
        if let Some(e) = self.stack.first_mut() {
            if e.node == parent {
                e.last_child = child;
                return;
            }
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
        if (id as usize) == self.soa.kind_ns.capacity() {
            let extra = (id as usize).max(64);
            self.soa.kind_ns.reserve(extra);
            self.soa.tag_id.reserve(extra);
            self.soa.links.reserve(extra);
            self.soa.payload.reserve(extra);
            self.soa.attr_count.reserve(extra);
        }
    }

    /// Hot-path append directly to `self.stack.last_mut()` with zero parent lookup.
    #[inline]
    fn push_and_append_current(&mut self, node_type: u8, tag_id: u32, text_id: i32) -> u32 {
        let id = self.soa.kind_ns.len() as u32;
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

        self.soa.kind_ns.push(Soa::pack_kind_ns(node_type, 0));
        self.soa.tag_id.push(tag_id as u16);
        if (tag_id as usize) < 64 {
            self.soa.tag_counts[tag_id as usize] += 1;
        }
        self.soa.links.push(NodeLinks {
            parent: parent as i32,
            first_child: -1,
            next_sib: -1,
            prev_sib: prev,
        });
        self.soa.payload.push(text_id);
        self.soa.attr_count.push(0);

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
        let id = self.soa.kind_ns.len() as u32;
        self.reserve_node_if_full(id);
        let p = parent as usize;
        let prev = self.get_last_child(parent);

        self.soa.kind_ns.push(Soa::pack_kind_ns(node_type, 0));
        self.soa.tag_id.push(tag_id as u16);
        if (tag_id as usize) < 64 {
            self.soa.tag_counts[tag_id as usize] += 1;
        }
        self.soa.links.push(NodeLinks {
            parent: parent as i32,
            first_child: -1,
            next_sib: -1,
            prev_sib: prev,
        });
        self.soa.payload.push(text_id);
        if node_type == DOCUMENT_TYPE_NODE {
            self.soa.doctype_ids.push((id, pub_id, sys_id));
        }
        self.soa.attr_count.push(0);

        if prev < 0 {
            self.soa.links[p].first_child = id as i32;
        } else {
            self.soa.links[prev as usize].next_sib = id as i32;
        }
        self.set_last_child(parent, id as i32);
        id
    }

    #[inline]
    fn append_text_raw_current(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        let last = self
            .stack
            .last()
            .map_or(self.doc_last_child, |e| e.last_child);
        if last >= 0 && self.soa.node_type_at(last as usize) == TEXT_NODE {
            let tid = self.soa.payload[last as usize];
            let new_tid = self.soa.append_to_text_span(tid, s);
            self.soa.payload[last as usize] = new_tid;
            return;
        }
        let text_id = self.soa.push_text_span(s);
        self.push_and_append_current(TEXT_NODE, 0, text_id);
    }

    #[inline]
    fn append_text_decoded_current(&mut self, raw: &str) -> Result<(), ()> {
        if raw.is_empty() {
            return Ok(());
        }
        if memchr::memchr(b'&', raw.as_bytes()).is_none() {
            self.append_text_raw_current(raw);
            return Ok(());
        }
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        let res = decode_text_into(raw, &mut buf, false);
        if res.is_ok() {
            self.append_text_raw_current(&buf);
        }
        self.scratch = buf;
        res
    }

    #[inline]
    fn append_text_raw(&mut self, parent: u32, s: &str) {
        if s.is_empty() {
            return;
        }
        let last = self.get_last_child(parent);
        if last >= 0 && self.soa.node_type_at(last as usize) == TEXT_NODE {
            let tid = self.soa.payload[last as usize];
            let new_tid = self.soa.append_to_text_span(tid, s);
            self.soa.payload[last as usize] = new_tid;
            return;
        }
        let text_id = self.soa.push_text_span(s);
        self.push_and_append(parent, TEXT_NODE, 0, text_id, -1, -1);
    }

    #[inline]
    fn append_text_decoded(&mut self, parent: u32, raw: &str) -> Result<(), ()> {
        if raw.is_empty() {
            return Ok(());
        }
        if memchr::memchr(b'&', raw.as_bytes()).is_none() {
            self.append_text_raw(parent, raw);
            return Ok(());
        }
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        let res = decode_text_into(raw, &mut buf, false);
        if res.is_ok() {
            self.append_text_raw(parent, &buf);
        }
        self.scratch = buf;
        res
    }

    #[inline]
    fn append_comment(&mut self, parent: u32, data: &str) {
        let text_id = self.soa.push_text_span(data);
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
            let slot = cache_slot(packed);
            let entry = self.attr_name_cache[slot];
            if entry.0 == packed {
                return entry.1;
            }
            let id = self.intern_attr_name_slow(raw);
            self.attr_name_cache[slot] = (packed, id);
            return id;
        }
        self.intern_attr_name_slow(raw)
    }

    #[cold]
    fn intern_attr_name_slow(&mut self, raw: &str) -> u32 {
        if raw.bytes().any(|b| b.is_ascii_uppercase()) {
            let mut buf = std::mem::take(&mut self.scratch);
            buf.clear();
            buf.push_str(raw);
            buf.make_ascii_lowercase();
            let id = self.attr_name_map.intern(&mut self.soa.attr_names, &buf);
            if self.soa.id_attr_nid.is_none() && buf == "id" {
                self.soa.id_attr_nid = Some(id);
            } else if self.soa.class_attr_nid.is_none() && buf == "class" {
                self.soa.class_attr_nid = Some(id);
            }
            self.scratch = buf;
            id
        } else {
            let id = self.attr_name_map.intern(&mut self.soa.attr_names, raw);
            if self.soa.id_attr_nid.is_none() && raw == "id" {
                self.soa.id_attr_nid = Some(id);
            } else if self.soa.class_attr_nid.is_none() && raw == "class" {
                self.soa.class_attr_nid = Some(id);
            }
            id
        }
    }

    #[inline]
    fn intern_class_val(&mut self, val: &str) -> u32 {
        let h = hash_bytes_64(val.as_bytes());
        let slot = cache_slot(h);
        let entry = self.class_val_cache[slot];
        if entry.0 == h && self.soa.attr_value_at(entry.1) == val {
            return entry.1;
        }
        let vid = self.soa.push_attr_value_raw(val);
        self.class_val_cache[slot] = (h, vid);
        vid
    }

    #[inline]
    fn intern_attr_val_fast(
        &mut self,
        raw: &str,
        has_amp: bool,
        is_class: bool,
    ) -> Result<u32, ()> {
        if !has_amp {
            if is_class {
                return Ok(self.intern_class_val(raw));
            }
            return Ok(self.soa.push_attr_value_raw(raw));
        }
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        let res = decode_text_into(raw, &mut buf, true);
        let vid = if res.is_ok() {
            if is_class {
                Ok(self.intern_class_val(&buf))
            } else {
                Ok(self.soa.push_attr_value_raw(&buf))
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
            let (raw_val, has_amp) = if i < len && bytes[i] == b'=' {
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
                    // Single-pass `memchr2(q, b'&')`: avoids a second pass over attribute values without `&`.
                    let rel = memchr::memchr2(q, b'&', &bytes[i..]).ok_or(())?;
                    let hit = i + rel;
                    let (v_end, amp) = if bytes[hit] == q {
                        (hit, false)
                    } else {
                        let q_rel = memchr::memchr(q, &bytes[hit + 1..]).ok_or(())?;
                        (hit + 1 + q_rel, true)
                    };
                    let v = &html[v_start..v_end];
                    i = v_end + 1;
                    // HTML5 expects whitespace, `>`, or `/` after closing quote.
                    if i < len && !is_html_ws(bytes[i]) && bytes[i] != b'>' && bytes[i] != b'/' {
                        return Err(());
                    }
                    (v, amp)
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
                    (&html[v_start..i], amp)
                }
            } else {
                ("", false)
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
                let vid = self.intern_attr_val_fast(raw_val, has_amp, is_class)?;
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

/// HTML5 §13.2.3.5 input-stream newline normalization (`\r\n` -> `\n`, lone `\r` -> `\n`).
/// Zero-copy when no `\r` byte is present.
fn normalize_crlf_cow(html: &str) -> std::borrow::Cow<'_, str> {
    let bytes = html.as_bytes();
    let Some(first_cr) = memchr::memchr(b'\r', bytes) else {
        return std::borrow::Cow::Borrowed(html);
    };
    let mut out = String::with_capacity(html.len());
    out.push_str(&html[..first_cr]);
    let mut i = first_cr;
    while i < bytes.len() {
        out.push('\n');
        i += 1;
        if i < bytes.len() && bytes[i] == b'\n' {
            i += 1;
        }
        if let Some(rel) = memchr::memchr(b'\r', &bytes[i..]) {
            let next_cr = i + rel;
            out.push_str(&html[i..next_cr]);
            i = next_cr;
        } else {
            out.push_str(&html[i..]);
            break;
        }
    }
    std::borrow::Cow::Owned(out)
}

/// Attempts to parse a clean standards-mode HTML5 document directly into `Soa`.
/// Returns `Err(())` on any HTML5 edge case so the caller falls back to `html5ever`.
pub(crate) fn try_parse_html_soa_fast(html: &str) -> Result<(Soa, &'static str), ()> {
    let html = html.strip_prefix('\u{feff}').unwrap_or(html);
    if html.is_empty() || memchr::memchr(0, html.as_bytes()).is_some() {
        return Err(());
    }
    let normalized = normalize_crlf_cow(html);
    let html = normalized.as_ref();
    let bytes = html.as_bytes();
    let len = bytes.len();

    let mut b = FastBuilder::with_capacity(len);
    let mut mode = Mode::Initial;
    let mut i = 0usize;
    let mut strip_leading_nl = false;

    while i < len {
        let next_lt = match memchr::memchr(b'<', &bytes[i..]) {
            None => len,
            Some(rel) => i + rel,
        };
        if next_lt > i {
            let mut text = &html[i..next_lt];
            if strip_leading_nl {
                if let Some(rest) = text.strip_prefix('\n') {
                    text = rest;
                } else if text.starts_with("&#") {
                    // Numeric character reference (e.g. `&#10;` / `&#x0a;`) right after `<pre>` may decode to `\n` -> bail out.
                    return Err(());
                }
            }
            if !text.is_empty() {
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
                        b.append_text_raw_current(text);
                    }
                    Mode::AfterHead => {
                        if !is_all_html_ws(text.as_bytes()) {
                            return Err(());
                        }
                        b.append_text_raw(b.html_node, text);
                    }
                    Mode::InBody => {
                        let cur_packed = b.current_packed();
                        if is_table_structural_tag(cur_packed) {
                            if !is_all_html_ws(text.as_bytes()) {
                                // Stray non-whitespace text inside <table>/<tr> -> foster parenting!
                                return Err(());
                            }
                            b.append_text_raw_current(text);
                        } else {
                            b.append_text_decoded_current(text)?;
                        }
                    }
                    Mode::AfterBody | Mode::AfterAfterBody => {
                        if !is_all_html_ws(text.as_bytes()) {
                            return Err(());
                        }
                        if b.after_body_diverged {
                            b.soa.is_preorder = false;
                        }
                        b.append_text_raw(b.body_node, text);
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
                let comment_data = &html[data_start..end_pos - 2];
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
                b.append_comment(parent, comment_data);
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
                let name_id = b.soa.push_text_span("html");
                let pub_id = b.soa.push_text_span("");
                let sys_id = b.soa.push_text_span("");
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
        if tid >= u32::from(u16::MAX) || (tflags & TF_BAILOUT) != 0 {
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
                        b.append_text_decoded(node, body)?;
                    } else {
                        b.append_text_raw(node, body);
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
                let cur_p = b.current_packed();
                if matches!(packed, T_TD | T_TH) {
                    if matches!(cur_p, T_TD | T_TH) {
                        b.pop_open();
                    }
                    if b.current_packed() != T_TR {
                        return Err(());
                    }
                } else if packed == T_TR {
                    if matches!(cur_p, T_TD | T_TH) {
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
                    if matches!(cur_p, T_TD | T_TH) {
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
                    let mut body = &html[tag_end..close_pos];
                    if packed == T_SCRIPT && body.contains("<!--") {
                        return Err(());
                    }
                    if packed == T_TEXTAREA {
                        if let Some(rest) = body.strip_prefix('\n') {
                            body = rest;
                        } else if body.starts_with("&#") {
                            return Err(());
                        }
                        b.append_text_decoded(node, body)?;
                    } else if packed == T_TITLE {
                        b.append_text_decoded(node, body)?;
                    } else {
                        b.append_text_raw(node, body);
                    }
                    i = after_close;
                    continue;
                }

                if (tflags & TF_VOID) == 0 {
                    b.push_open(OpenElem {
                        packed: open_key,
                        node,
                        last_child: -1,
                    });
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
        Mode::AfterAfterBody | Mode::AfterBody => Ok((b.soa, "CSS1Compat")),
        Mode::InBody if b.stack.len() == 2 && b.current_packed() == T_BODY => {
            Ok((b.soa, "CSS1Compat"))
        }
        _ => Err(()),
    }
}
