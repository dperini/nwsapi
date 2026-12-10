//! Top-down forward NFA `u64` state machine + SIMD-accelerated (`memchr`)
//! zero-copy `&[u8]` HTML scanner for `nwsapi::stream`.
//!
//! When all compiled rules use only descendant/child combinators and simple
//! tag/id/class/attribute/`:root` predicates (total compound states <= 64),
//! matching advances active NFA states in 2-3 bitwise instructions per tag
//! with `u64`-packed ASCII tag matching, zero per-hit heap allocations, and
//! zero-copy `&str` slices for untouched markup during rewriting.

use super::compiler::{AttrMatcher, AttrOp, Combinator, CompiledStreamSelector, StreamPseudo};
use super::matcher::{StreamMatch, StreamMatchRef};
use rustc_hash::FxHashMap;
use smallvec::SmallVec;
use std::borrow::Cow;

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

/// Branchless SWAR ASCII lowercasing for 8 packed bytes in a `u64`.
#[inline]
const fn swar_lower_u64(w: u64) -> u64 {
    let high = w & 0x8080_8080_8080_8080;
    let ascii = w & !high;
    let ge_a = (ascii + 0x3f3f_3f3f_3f3f_3f3f) & 0x8080_8080_8080_8080;
    let gt_z = (ascii + 0x2525_2525_2525_2525) & 0x8080_8080_8080_8080;
    let is_upper = ge_a & !gt_z & !high;
    w | (is_upper >> 2)
}

/// Packs an ASCII tag name of length `1..=8` (lowercasing ASCII uppercase
/// letters inline via branchless SWAR) into a `u64`. Returns `0` for empty or
/// `> 8`-byte tags.
#[inline]
fn pack_tag_lower_u64(bytes: &[u8]) -> u64 {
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

const VOID_AREA: u64 = pack_tag_const(b"area");
const VOID_BASE: u64 = pack_tag_const(b"base");
const VOID_BR: u64 = pack_tag_const(b"br");
const VOID_COL: u64 = pack_tag_const(b"col");
const VOID_EMBED: u64 = pack_tag_const(b"embed");
const VOID_HR: u64 = pack_tag_const(b"hr");
const VOID_IMG: u64 = pack_tag_const(b"img");
const VOID_INPUT: u64 = pack_tag_const(b"input");
const VOID_LINK: u64 = pack_tag_const(b"link");
const VOID_META: u64 = pack_tag_const(b"meta");
const VOID_PARAM: u64 = pack_tag_const(b"param");
const VOID_SOURCE: u64 = pack_tag_const(b"source");
const VOID_TRACK: u64 = pack_tag_const(b"track");
const VOID_WBR: u64 = pack_tag_const(b"wbr");

const RAW_SCRIPT: u64 = pack_tag_const(b"script");
const RAW_STYLE: u64 = pack_tag_const(b"style");
const RAW_TEXTAREA: u64 = pack_tag_const(b"textarea");
const RAW_TITLE: u64 = pack_tag_const(b"title");
const RAW_XMP: u64 = pack_tag_const(b"xmp");
const RAW_IFRAME: u64 = pack_tag_const(b"iframe");
const RAW_NOEMBED: u64 = pack_tag_const(b"noembed");
const RAW_NOFRAMES: u64 = pack_tag_const(b"noframes");

#[inline]
const fn is_void_packed(packed: u64) -> bool {
    matches!(
        packed,
        VOID_AREA
            | VOID_BASE
            | VOID_BR
            | VOID_COL
            | VOID_EMBED
            | VOID_HR
            | VOID_IMG
            | VOID_INPUT
            | VOID_LINK
            | VOID_META
            | VOID_PARAM
            | VOID_SOURCE
            | VOID_TRACK
            | VOID_WBR
    )
}

#[inline]
fn is_rawtext_packed(packed: u64, raw_name: &str) -> bool {
    if packed != 0 {
        return matches!(
            packed,
            RAW_SCRIPT
                | RAW_STYLE
                | RAW_TEXTAREA
                | RAW_TITLE
                | RAW_XMP
                | RAW_IFRAME
                | RAW_NOEMBED
                | RAW_NOFRAMES
        );
    }
    raw_name.eq_ignore_ascii_case("plaintext")
}

pub(crate) enum FastAttrCheck {
    None,
    /// Single `[attr]` existence check where `attr.len() <= 8` (packed lowercase `u64`).
    SingleAttrExists(u64),
    /// Single `.class` token check with no id/other classes/attrs.
    SingleClass(String),
}

pub(crate) struct NfaState {
    pub id: Option<String>,
    pub classes: Vec<String>,
    pub attrs: Vec<AttrMatcher>,
    pub fast_attr: FastAttrCheck,
}

/// Compiled top-down forward NFA for up to 64 compound states.
pub(crate) struct NfaProgram {
    pub states: Vec<NfaState>,
    pub start_any_mask: u64,
    pub start_root_mask: u64,
    pub child_trans_mask: u64,
    pub desc_trans_mask: u64,
    pub accept_mask: u64,
    pub attr_check_mask: u64,
    pub root_check_mask: u64,
    pub wildcard_tag_mask: u64,
    /// Bit `b - b'a'` (`0..26`) set for every ASCII letter starting a watched tag
    /// (or `u32::MAX` when wildcard/non-ASCII tags exist). Enables O(1) first-byte
    /// fast-skip on non-candidate tags before `pack_tag_lower_u64`.
    pub tag_first_byte_mask: u32,
    /// `true` when at least one rule uses a combinator (`>`/` `) or `:root`.
    pub needs_stack: bool,
    /// Compact linear table for `<= 8`-byte lowercase ASCII tags (zero hashing!).
    pub small_tags: Vec<(u64, u64)>,
    /// Fallback map for `> 8`-byte tags only.
    pub long_tags: FxHashMap<String, u64>,
    pub accept_rule: [u16; 64],
}

impl NfaProgram {
    pub(crate) fn try_compile(rules: &[CompiledStreamSelector]) -> Option<Self> {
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
                if total_states > 64 {
                    return None;
                }
            }
        }
        if total_states == 0 {
            return None;
        }

        let mut states = Vec::with_capacity(total_states);
        let mut start_any_mask = 0u64;
        let mut start_root_mask = 0u64;
        let mut child_trans_mask = 0u64;
        let mut desc_trans_mask = 0u64;
        let mut accept_mask = 0u64;
        let mut attr_check_mask = 0u64;
        let mut root_check_mask = 0u64;
        let mut wildcard_tag_mask = 0u64;
        let mut tag_first_byte_mask = 0u32;
        let mut small_tags: Vec<(u64, u64)> = Vec::new();
        let mut long_tags: FxHashMap<String, u64> = FxHashMap::default();
        let mut accept_rule = [0u16; 64];

        for (rule_idx, rule) in rules.iter().enumerate() {
            for branch in &rule.branches {
                let base = states.len();
                let len = branch.compounds.len();
                for (step, comp) in branch.compounds.iter().enumerate() {
                    let bit_idx = base + step;
                    let bit = 1u64 << bit_idx;
                    let needs_root = comp.pseudos.iter().any(|p| matches!(p, StreamPseudo::Root));
                    let needs_attr_parse =
                        comp.id.is_some() || !comp.classes.is_empty() || !comp.attrs.is_empty();

                    if step == 0 {
                        if needs_root {
                            start_root_mask |= bit;
                        } else {
                            start_any_mask |= bit;
                        }
                    }
                    if needs_root {
                        root_check_mask |= bit;
                    }
                    if needs_attr_parse {
                        attr_check_mask |= bit;
                    }
                    if let Some(ref tag) = comp.tag {
                        if let Some(&first) = tag.as_bytes().first() {
                            let lb = first.to_ascii_lowercase();
                            if lb.is_ascii_lowercase() {
                                tag_first_byte_mask |= 1u32 << (lb - b'a');
                            } else {
                                tag_first_byte_mask = u32::MAX;
                            }
                        } else {
                            tag_first_byte_mask = u32::MAX;
                        }
                        let packed = pack_tag_lower_u64(tag.as_bytes());
                        if packed != 0 {
                            if let Some(entry) = small_tags.iter_mut().find(|e| e.0 == packed) {
                                entry.1 |= bit;
                            } else {
                                small_tags.push((packed, bit));
                            }
                        } else {
                            *long_tags.entry(tag.clone()).or_insert(0) |= bit;
                        }
                    } else {
                        wildcard_tag_mask |= bit;
                        tag_first_byte_mask = u32::MAX;
                    }
                    if step + 1 < len {
                        match branch.combinators[step] {
                            Combinator::Child => child_trans_mask |= bit,
                            Combinator::Descendant => desc_trans_mask |= bit,
                            Combinator::AdjacentSibling | Combinator::GeneralSibling => {
                                return None;
                            }
                        }
                    } else {
                        accept_mask |= bit;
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

        let needs_stack = child_trans_mask != 0
            || desc_trans_mask != 0
            || start_root_mask != 0
            || root_check_mask != 0;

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
            tag_first_byte_mask,
            needs_stack,
            small_tags,
            long_tags,
            accept_rule,
        })
    }

    #[inline]
    fn tag_mask_packed(&self, packed: u64, raw_name: &str, tag_buf: &mut [u8; 32]) -> u64 {
        if packed != 0 {
            let mut m = self.wildcard_tag_mask;
            for &(k, v) in &self.small_tags {
                if k == packed {
                    m |= v;
                    break;
                }
            }
            return m;
        }
        if self.long_tags.is_empty() {
            return self.wildcard_tag_mask;
        }
        let lower = to_lower_stack(raw_name, tag_buf);
        self.wildcard_tag_mask | self.long_tags.get(lower.as_ref()).copied().unwrap_or(0)
    }

    #[inline]
    fn evaluate_candidates(
        &self,
        mut candidates: u64,
        depth: usize,
        raw_attrs: &[(&str, &str)],
    ) -> u64 {
        if depth != 1 {
            candidates &= !self.root_check_mask;
        }
        if (candidates & self.attr_check_mask) == 0 {
            return candidates;
        }
        let mut matched = candidates & !self.attr_check_mask;
        let mut check = candidates & self.attr_check_mask;
        while check != 0 {
            let bit_idx = check.trailing_zeros() as usize;
            check &= check - 1;
            let st = &self.states[bit_idx];
            if state_matches_attrs(st, raw_attrs) {
                matched |= 1u64 << bit_idx;
            }
        }
        matched
    }
}

#[inline]
fn decode_entity_cow(raw: &str) -> Cow<'_, str> {
    if memchr::memchr(b'&', raw.as_bytes()).is_none() {
        return Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let rest = &raw[i + 1..];
            if let Some(semi) = rest.as_bytes().iter().take(10).position(|&b| b == b';') {
                let entity = &rest[..semi];
                let decoded = match entity {
                    "amp" | "AMP" => Some('&'),
                    "lt" | "LT" => Some('<'),
                    "gt" | "GT" => Some('>'),
                    "quot" | "QUOT" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some('\u{00a0}'),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                    }
                    _ if entity.starts_with('#') => {
                        entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += semi + 2;
                    continue;
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    Cow::Owned(out)
}

#[inline]
fn eq_str(a: &str, b: &str, ci: bool) -> bool {
    if ci {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn match_attr_raw(raw_attrs: &[(&str, &str)], matcher: &AttrMatcher) -> bool {
    let Some(&(_, raw_val)) = raw_attrs
        .iter()
        .find(|&&(k, _)| k.eq_ignore_ascii_case(&matcher.name))
    else {
        return false;
    };
    if matches!(matcher.op, AttrOp::Exists) {
        return true;
    }
    let val = decode_entity_cow(raw_val);
    let val = val.as_ref();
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

fn state_matches_attrs(st: &NfaState, raw_attrs: &[(&str, &str)]) -> bool {
    if let Some(ref want_id) = st.id {
        let Some(&(_, raw_val)) = raw_attrs
            .iter()
            .find(|&&(k, _)| k.eq_ignore_ascii_case("id"))
        else {
            return false;
        };
        let val = decode_entity_cow(raw_val);
        if val.as_ref() != want_id.as_str() {
            return false;
        }
    }
    if !st.classes.is_empty() {
        let Some(&(_, raw_cls)) = raw_attrs
            .iter()
            .find(|&&(k, _)| k.eq_ignore_ascii_case("class"))
        else {
            return false;
        };
        let cls_val = decode_entity_cow(raw_cls);
        for want_cls in &st.classes {
            if !cls_val
                .split_ascii_whitespace()
                .any(|tok| tok == want_cls.as_str())
            {
                return false;
            }
        }
    }
    for attr in &st.attrs {
        if !match_attr_raw(raw_attrs, attr) {
            return false;
        }
    }
    true
}

#[inline]
fn to_lower_stack<'a>(raw: &'a str, buf: &'a mut [u8; 32]) -> Cow<'a, str> {
    if !raw.bytes().any(|b| b.is_ascii_uppercase()) {
        return Cow::Borrowed(raw);
    }
    if raw.len() <= buf.len() {
        for (dst, &src) in buf.iter_mut().zip(raw.as_bytes()) {
            *dst = src.to_ascii_lowercase();
        }
        // SAFETY: `raw` is valid UTF-8 and `to_ascii_lowercase` only modifies
        // single-byte ASCII uppercase letters (0x41..=0x5A -> 0x61..=0x7A),
        // preserving UTF-8 validity identically.
        #[allow(unsafe_code)]
        let s = unsafe { std::str::from_utf8_unchecked(&buf[..raw.len()]) };
        return Cow::Borrowed(s);
    }
    Cow::Owned(raw.to_ascii_lowercase())
}

#[derive(Clone, Copy)]
enum TagScanState {
    BeforeAttrName,
    AttrName,
    AfterAttrName,
    BeforeAttrValue,
    UnquotedValue,
}

#[inline]
fn scan_tag_end_state_machine(bytes: &[u8], mut i: usize) -> Option<(usize, bool)> {
    let mut state = TagScanState::BeforeAttrName;
    let mut saw_slash = false;
    while i < bytes.len() {
        let b = bytes[i];
        match state {
            TagScanState::BeforeAttrName => match b {
                b'>' => return Some((i + 1, saw_slash)),
                b'/' => saw_slash = true,
                _ if b.is_ascii_whitespace() => {}
                _ => {
                    saw_slash = false;
                    state = TagScanState::AttrName;
                }
            },
            TagScanState::AttrName => match b {
                b'>' => return Some((i + 1, false)),
                b'=' => state = TagScanState::BeforeAttrValue,
                b'/' => {
                    saw_slash = true;
                    state = TagScanState::BeforeAttrName;
                }
                _ if b.is_ascii_whitespace() => state = TagScanState::AfterAttrName,
                _ => {}
            },
            TagScanState::AfterAttrName => match b {
                b'>' => return Some((i + 1, false)),
                b'=' => state = TagScanState::BeforeAttrValue,
                b'/' => {
                    saw_slash = true;
                    state = TagScanState::BeforeAttrName;
                }
                _ if b.is_ascii_whitespace() => {}
                _ => {
                    saw_slash = false;
                    state = TagScanState::AttrName;
                }
            },
            TagScanState::BeforeAttrValue => match b {
                b'>' => return Some((i + 1, false)),
                b'"' | b'\'' => {
                    let close_rel = memchr::memchr(b, &bytes[i + 1..])?;
                    i = i + 1 + close_rel + 1;
                    state = TagScanState::BeforeAttrName;
                    continue;
                }
                _ if b.is_ascii_whitespace() => {}
                _ => state = TagScanState::UnquotedValue,
            },
            TagScanState::UnquotedValue => match b {
                b'>' => return Some((i + 1, false)),
                _ if b.is_ascii_whitespace() => state = TagScanState::BeforeAttrName,
                _ => {}
            },
        }
        i += 1;
    }
    None
}

/// Find the end of a start/end tag `>` following HTML5 attribute quoting and
/// self-closing rules using SIMD `memchr3(b'>', b'"', b'\'')`.
#[inline]
fn scan_tag_end(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    // Fast path for attribute-less tags (`<p>`, `<div>`).
    if start < bytes.len() && bytes[start] == b'>' {
        return Some((start + 1, false));
    }
    let mut pos = start;
    while pos < bytes.len() {
        let rel = memchr::memchr3(b'>', b'"', b'\'', &bytes[pos..])?;
        let hit = pos + rel;
        let b = bytes[hit];
        if b == b'>' {
            if hit > start && bytes[hit - 1] == b'/' {
                // Only pay for exact unquoted-value vs self-closing check on `<.../>`.
                return scan_tag_end_state_machine(bytes, start);
            }
            return Some((hit + 1, false));
        }
        // Quote byte: only starts a quoted attribute value if preceded by `=`
        // (ignoring ASCII whitespace) AND that `=` is not itself inside an
        // unquoted attribute value (e.g. `data-x=a="b>c"`).
        let mut back = hit;
        while back > start && bytes[back - 1].is_ascii_whitespace() {
            back -= 1;
        }
        if back > start && bytes[back - 1] == b'=' {
            let mut tok = back - 1;
            while tok > start && !bytes[tok - 1].is_ascii_whitespace() {
                if bytes[tok - 1] == b'=' {
                    return scan_tag_end_state_machine(bytes, start);
                }
                tok -= 1;
            }
            let close_rel = memchr::memchr(b, &bytes[hit + 1..])?;
            pos = hit + 1 + close_rel + 1;
        } else {
            pos = hit + 1;
        }
    }
    None
}

/// Single-pass start-tag terminator + zero-copy attribute extractor: finds `>`
/// AND populates `out` in ONE pass (eliminating double-scanning of attributes!).
#[inline]
fn scan_tag_and_attrs<'a>(
    html: &'a str,
    start: usize,
    out: &mut SmallVec<[(&'a str, &'a str); 16]>,
) -> Option<(usize, bool)> {
    out.clear();
    let bytes = html.as_bytes();
    let len = bytes.len();
    if start < len && bytes[start] == b'>' {
        return Some((start + 1, false));
    }
    let mut i = start;
    let mut saw_slash = false;
    while i < len {
        let ws_start = i;
        while i < len && bytes[i].is_ascii_whitespace() {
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
            return Some((i + 1, saw_slash));
        }
        if b == b'/' {
            saw_slash = true;
            i += 1;
            continue;
        }
        saw_slash = false;
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let name = &html[name_start..i];
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let c = bytes[i];
            if c == b'>' {
                out.push((name, ""));
                return Some((i + 1, false));
            }
            let val = if c == b'"' || c == b'\'' {
                i += 1;
                let v_start = i;
                let rel = memchr::memchr(c, &bytes[i..])?;
                let v = &html[v_start..i + rel];
                i += rel + 1;
                v
            } else {
                let v_start = i;
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                &html[v_start..i]
            };
            out.push((name, val));
        } else {
            out.push((name, ""));
        }
    }
    None
}

/// Parse attributes inside `raw_attr_region` into `out` without allocating strings.
fn parse_raw_attrs<'a>(region: &'a str, out: &mut SmallVec<[(&'a str, &'a str); 16]>) {
    out.clear();
    let bytes = region.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' && bytes[i] != b'/' {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = &region[name_start..i];
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let val = if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let v_start = i;
                if let Some(rel) = memchr::memchr(q, &bytes[i..]) {
                    let v = &region[v_start..i + rel];
                    i += rel + 1;
                    v
                } else {
                    let v = &region[v_start..len];
                    i = len;
                    v
                }
            } else {
                let v_start = i;
                while i < len && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                &region[v_start..i]
            };
            out.push((name, val));
        } else {
            out.push((name, ""));
        }
    }
}

/// Find the matching `</tag>` for a rawtext element (`script`, `style`, etc.),
/// using `memchr::memchr(b'<', ...)` to skip non-tag bytes at SIMD speed.
fn find_rawtext_close(html: &str, start: usize, tag_raw: &str) -> usize {
    if tag_raw.eq_ignore_ascii_case("plaintext") {
        return html.len();
    }
    let bytes = html.as_bytes();
    let tag_bytes = tag_raw.as_bytes();
    let tlen = tag_bytes.len();
    let mut i = start;
    while i + 2 + tlen < bytes.len() {
        let Some(rel) = memchr::memchr(b'<', &bytes[i..]) else {
            return html.len();
        };
        let pos = i + rel;
        if pos + 2 + tlen >= bytes.len() {
            return html.len();
        }
        if bytes[pos + 1] == b'/' {
            let candidate = &bytes[pos + 2..pos + 2 + tlen];
            if candidate.eq_ignore_ascii_case(tag_bytes) {
                let after = bytes[pos + 2 + tlen];
                if after == b'>' || after == b'/' || after.is_ascii_whitespace() {
                    return pos;
                }
            }
        }
        i = pos + 1;
    }
    html.len()
}

/// Find the end of an HTML comment `<!-- ... -->` using `memchr(b'>', ...)`.
#[inline]
fn find_comment_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut pos = start;
    while pos < bytes.len() {
        let rel = memchr::memchr(b'>', &bytes[pos..])?;
        let gt = pos + rel;
        if gt >= start + 2 && bytes[gt - 1] == b'-' && bytes[gt - 2] == b'-' {
            return Some(gt + 1);
        }
        pos = gt + 1;
    }
    None
}

struct NfaFrame<'a> {
    tag_packed: u64,
    tag_raw: &'a str,
    child_ready: u64,
    desc_ready: u64,
}

#[inline]
fn pop_end_tag(stack: &mut SmallVec<[NfaFrame<'_>; 64]>, raw_name: &str) {
    let packed = pack_tag_lower_u64(raw_name.as_bytes());
    if let Some(last) = stack.last() {
        if (packed != 0 && last.tag_packed == packed)
            || (packed == 0 && last.tag_raw.eq_ignore_ascii_case(raw_name))
        {
            stack.pop();
            return;
        }
    }
    if packed != 0 {
        if let Some(pos) = stack.iter().rposition(|f| f.tag_packed == packed) {
            stack.truncate(pos);
        }
    } else if let Some(pos) = stack
        .iter()
        .rposition(|f| f.tag_raw.eq_ignore_ascii_case(raw_name))
    {
        stack.truncate(pos);
    }
}

/// Events emitted by the zero-copy byte scanner.
pub(crate) enum ScanTagEvent<'a, 'b> {
    Start {
        tag_start: usize,
        tag_end: usize,
        tag_lower: &'b str,
        attr_region: &'a str,
        self_closing: bool,
        void_or_self: bool,
        depth: usize,
        matched_rules: &'b [usize],
    },
    End {
        tag_start: usize,
        tag_end: usize,
        new_depth: usize,
    },
}

/// Execute the NFA over `html` in a single SIMD-accelerated zero-copy pass.
#[inline]
pub(crate) fn scan_nfa<'a>(
    nfa: &NfaProgram,
    html: &'a str,
    mut on_event: impl FnMut(ScanTagEvent<'a, '_>),
) {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut stack: SmallVec<[NfaFrame<'a>; 64]> = SmallVec::new();
    let mut raw_attrs: SmallVec<[(&'a str, &'a str); 16]> = SmallVec::new();
    let mut matched_rules: SmallVec<[usize; 8]> = SmallVec::new();
    let mut tag_buf = [0u8; 32];
    let mut i = 0usize;

    while i < len {
        let Some(rel_lt) = memchr::memchr(b'<', &bytes[i..]) else {
            break;
        };
        let lt = i + rel_lt;
        if lt + 1 >= len {
            break;
        }
        let next = bytes[lt + 1];

        if next == b'!' {
            if lt + 3 < len && bytes[lt + 2] == b'-' && bytes[lt + 3] == b'-' {
                if lt + 4 < len && bytes[lt + 4] == b'>' {
                    i = lt + 5;
                } else if lt + 5 < len && bytes[lt + 4] == b'-' && bytes[lt + 5] == b'>' {
                    i = lt + 6;
                } else if let Some(end_pos) = find_comment_end(bytes, lt + 4) {
                    i = end_pos;
                } else {
                    break;
                }
            } else if let Some(gt_rel) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                i = lt + 2 + gt_rel + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt_rel) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                i = lt + 2 + gt_rel + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            let mut j = name_start;
            while j < len
                && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'-' || bytes[j] == b':')
            {
                j += 1;
            }
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt_rel) = memchr::memchr(b'>', &bytes[j..]) {
                j + gt_rel + 1
            } else {
                break;
            };
            if j > name_start {
                let raw_name = &html[name_start..j];
                pop_end_tag(&mut stack, raw_name);
                on_event(ScanTagEvent::End {
                    tag_start: lt,
                    tag_end,
                    new_depth: stack.len(),
                });
            }
            i = tag_end;
            continue;
        }

        if !next.is_ascii_alphabetic() {
            i = lt + 1;
            continue;
        }

        let name_start = lt + 1;
        let mut j = name_start + 1;
        while j < len && !bytes[j].is_ascii_whitespace() && bytes[j] != b'>' && bytes[j] != b'/' {
            j += 1;
        }
        let raw_name = &html[name_start..j];
        let packed = pack_tag_lower_u64(raw_name.as_bytes());
        let depth = stack.len() + 1;

        let (parent_child, parent_desc) = stack
            .last()
            .map_or((0u64, 0u64), |f| (f.child_ready, f.desc_ready));
        let base_start = if depth == 1 {
            nfa.start_any_mask | nfa.start_root_mask
        } else {
            nfa.start_any_mask
        };
        let active = base_start | parent_child | parent_desc;
        let candidates = active & nfa.tag_mask_packed(packed, raw_name, &mut tag_buf);
        let filtered = if depth == 1 {
            candidates
        } else {
            candidates & !nfa.root_check_mask
        };
        let need_attrs = (filtered & nfa.attr_check_mask) != 0;

        let (tag_end, self_closing) = if need_attrs {
            let Some(res) = scan_tag_and_attrs(html, j, &mut raw_attrs) else {
                break;
            };
            res
        } else {
            let Some(res) = scan_tag_end(bytes, j) else {
                break;
            };
            res
        };
        let attr_end = if self_closing {
            let mut p = tag_end - 1;
            while p > j && bytes[p - 1].is_ascii_whitespace() {
                p -= 1;
            }
            p.saturating_sub(1)
        } else {
            tag_end - 1
        };
        let attr_region = if attr_end > j { &html[j..attr_end] } else { "" };

        let matched = if filtered == 0 {
            0u64
        } else if need_attrs {
            nfa.evaluate_candidates(filtered, depth, &raw_attrs)
        } else {
            filtered
        };

        matched_rules.clear();
        let mut hits = matched & nfa.accept_mask;
        if hits != 0 {
            let mut emitted_rule_bits = 0u64;
            while hits != 0 {
                let bit_idx = hits.trailing_zeros() as usize;
                hits &= hits - 1;
                let rule_idx = usize::from(nfa.accept_rule[bit_idx]);
                if rule_idx < 64 {
                    let rbit = 1u64 << rule_idx;
                    if (emitted_rule_bits & rbit) != 0 {
                        continue;
                    }
                    emitted_rule_bits |= rbit;
                } else if matched_rules.contains(&rule_idx) {
                    continue;
                }
                matched_rules.push(rule_idx);
            }
        }

        let void_or_self = self_closing || (packed != 0 && is_void_packed(packed));
        let tag_lower = to_lower_stack(raw_name, &mut tag_buf);
        on_event(ScanTagEvent::Start {
            tag_start: lt,
            tag_end,
            tag_lower: tag_lower.as_ref(),
            attr_region,
            self_closing,
            void_or_self,
            depth,
            matched_rules: &matched_rules,
        });

        if !void_or_self {
            let next_child = (matched & nfa.child_trans_mask) << 1;
            let next_desc = parent_desc | ((matched & nfa.desc_trans_mask) << 1);
            stack.push(NfaFrame {
                tag_packed: packed,
                tag_raw: raw_name,
                child_ready: next_child,
                desc_ready: next_desc,
            });
            if is_rawtext_packed(packed, raw_name) {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
}

const ATTR_CLASS: u64 = pack_tag_const(b"class");

/// Rawtext tag first letters (`s`cript/`s`tyle, `t`extarea/`t`itle, `x`mp,
/// `i`frame, `n`oembed/`n`oframes, `p`laintext).
const RAWTEXT_FIRST_BYTE_MASK: u32 = (1u32 << (b's' - b'a'))
    | (1u32 << (b't' - b'a'))
    | (1u32 << (b'x' - b'a'))
    | (1u32 << (b'i' - b'a'))
    | (1u32 << (b'n' - b'a'))
    | (1u32 << (b'p' - b'a'));

/// Lookup table for bytes that terminate a start-tag name (`>`, `/`, ASCII whitespace).
const TAG_NAME_STOP: [bool; 256] = {
    let mut t = [false; 256];
    t[b'>' as usize] = true;
    t[b'/' as usize] = true;
    t[b' ' as usize] = true;
    t[b'\t' as usize] = true;
    t[b'\n' as usize] = true;
    t[b'\r' as usize] = true;
    t[0x0c] = true;
    t
};

/// Lookup table for bytes allowed in an end-tag name (`[A-Za-z0-9:-]`).
const END_TAG_CONT: [bool; 256] = {
    let mut t = [false; 256];
    let mut b = b'a';
    while b <= b'z' {
        t[b as usize] = true;
        b += 1;
    }
    let mut b = b'A';
    while b <= b'Z' {
        t[b as usize] = true;
        b += 1;
    }
    let mut b = b'0';
    while b <= b'9' {
        t[b as usize] = true;
        b += 1;
    }
    t[b'-' as usize] = true;
    t[b':' as usize] = true;
    t
};

/// 64-byte NEON `<` structural bitmask scanner (`AArch64`) with portable `memchr`
/// fallback. Uses `vmaxvq_u8` fast-skip across non-tag 64-byte blocks and caches
/// a 64-bit `<` bitmask per tag-bearing block so consecutive `<` lookups complete
/// in a few scalar instructions with zero loads or calls.
struct LtScanner<'a> {
    bytes: &'a [u8],
    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    block_base: usize,
    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    block_end: usize,
    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    block_mask: u64,
}

impl<'a> LtScanner<'a> {
    #[inline]
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
            block_base: 0,
            #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
            block_end: 0,
            #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
            block_mask: 0,
        }
    }

    #[inline]
    fn next_lt(&mut self, from: usize) -> Option<usize> {
        let len = self.bytes.len();
        if from >= len {
            return None;
        }
        #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
        {
            if from < self.block_end && from >= self.block_base {
                let rem = self.block_mask >> (from - self.block_base);
                if rem != 0 {
                    return Some(from + rem.trailing_zeros() as usize);
                }
                let next_pos = self.block_end;
                if next_pos >= len {
                    return None;
                }
                return self.scan_from_neon(next_pos);
            }
            self.scan_from_neon(from)
        }
        #[cfg(not(all(target_arch = "aarch64", target_endian = "little")))]
        {
            memchr::memchr(b'<', &self.bytes[from..]).map(|rel| from + rel)
        }
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    #[inline]
    fn scan_from_neon(&mut self, mut pos: usize) -> Option<usize> {
        use std::arch::aarch64::{
            vandq_u8, vceqq_u8, vdupq_n_u8, vgetq_lane_u64, vld1q_u8, vmaxvq_u8, vorrq_u8,
            vpaddq_u8, vreinterpretq_u64_u8,
        };
        const BIT_WEIGHTS: [u8; 16] = [1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128];
        let len = self.bytes.len();
        let ptr = self.bytes.as_ptr();
        // SAFETY: Every `vld1q_u8` reads strictly within `pos + 64 <= len`.
        unsafe {
            let v_lt = vdupq_n_u8(b'<');
            while pos + 64 <= len {
                let m0 = vceqq_u8(vld1q_u8(ptr.add(pos)), v_lt);
                let m1 = vceqq_u8(vld1q_u8(ptr.add(pos + 16)), v_lt);
                let m2 = vceqq_u8(vld1q_u8(ptr.add(pos + 32)), v_lt);
                let m3 = vceqq_u8(vld1q_u8(ptr.add(pos + 48)), v_lt);
                let any = vorrq_u8(vorrq_u8(m0, m1), vorrq_u8(m2, m3));
                if vmaxvq_u8(any) != 0 {
                    let v_w = vld1q_u8(BIT_WEIGHTS.as_ptr());
                    let t0 = vandq_u8(m0, v_w);
                    let t1 = vandq_u8(m1, v_w);
                    let t2 = vandq_u8(m2, v_w);
                    let t3 = vandq_u8(m3, v_w);
                    let p01 = vpaddq_u8(t0, t1);
                    let p23 = vpaddq_u8(t2, t3);
                    let q = vpaddq_u8(p01, p23);
                    let r = vpaddq_u8(q, q);
                    let mask = vgetq_lane_u64(vreinterpretq_u64_u8(r), 0);
                    self.block_base = pos;
                    self.block_end = pos + 64;
                    self.block_mask = mask;
                    return Some(pos + mask.trailing_zeros() as usize);
                }
                pos += 64;
            }
        }
        memchr::memchr(b'<', &self.bytes[pos..]).map(|rel| pos + rel)
    }
}

/// Inline single-pass `[attr]` existence check without populating `SmallVec`.
/// Returns `Some((tag_end, self_closing, attr_found))`.
#[inline]
fn scan_tag_check_attr_exists(
    bytes: &[u8],
    start: usize,
    want_packed: u64,
) -> Option<(usize, bool, bool)> {
    let len = bytes.len();
    if start < len && bytes[start] == b'>' {
        return Some((start + 1, false, false));
    }
    let mut i = start;
    let mut saw_slash = false;
    while i < len {
        let ws_start = i;
        while i < len && bytes[i].is_ascii_whitespace() {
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
            return Some((i + 1, saw_slash, false));
        }
        if b == b'/' {
            saw_slash = true;
            i += 1;
            continue;
        }
        saw_slash = false;
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let is_match = pack_tag_lower_u64(&bytes[name_start..i]) == want_packed;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let c = bytes[i];
            if c == b'>' {
                return Some((i + 1, false, is_match));
            }
            if c == b'"' || c == b'\'' {
                i += 1;
                let rel = memchr::memchr(c, &bytes[i..])?;
                i += rel + 1;
            } else {
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
            }
        }
        if is_match {
            let (tag_end, sc) = scan_tag_end(bytes, i)?;
            return Some((tag_end, sc, true));
        }
    }
    None
}

/// Inline single-pass `.class` token check without populating `SmallVec`.
/// Returns `Some((tag_end, self_closing, class_matched))`.
#[inline]
fn scan_tag_check_class(html: &str, start: usize, want_class: &str) -> Option<(usize, bool, bool)> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    if start < len && bytes[start] == b'>' {
        return Some((start + 1, false, false));
    }
    let mut i = start;
    let mut saw_slash = false;
    while i < len {
        let ws_start = i;
        while i < len && bytes[i].is_ascii_whitespace() {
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
            return Some((i + 1, saw_slash, false));
        }
        if b == b'/' {
            saw_slash = true;
            i += 1;
            continue;
        }
        saw_slash = false;
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let is_class = pack_tag_lower_u64(&bytes[name_start..i]) == ATTR_CLASS;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let val = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let c = bytes[i];
            if c == b'>' {
                return Some((i + 1, false, false));
            }
            if c == b'"' || c == b'\'' {
                i += 1;
                let v_start = i;
                let rel = memchr::memchr(c, &bytes[i..])?;
                let v = &html[v_start..i + rel];
                i += rel + 1;
                v
            } else {
                let v_start = i;
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                &html[v_start..i]
            }
        } else {
            ""
        };
        if is_class {
            let matched = if memchr::memchr(b'&', val.as_bytes()).is_none() {
                val.split_ascii_whitespace().any(|tok| tok == want_class)
            } else {
                let decoded = decode_entity_cow(val);
                decoded
                    .split_ascii_whitespace()
                    .any(|tok| tok == want_class)
            };
            let (tag_end, sc) = scan_tag_end(bytes, i)?;
            return Some((tag_end, sc, matched));
        }
    }
    None
}

/// Decode HTML entities into a caller-supplied stack buffer when it fits,
/// avoiding heap `String` allocations on `&amp;` inside `scan_nfa_ref`.
enum DecodedSlice<'a> {
    Borrowed(&'a str),
    Scratch(usize, usize),
    Heap(String),
}

impl<'a> DecodedSlice<'a> {
    #[inline]
    fn as_str<'b>(&'b self, scratch: &'b [u8]) -> &'b str
    where
        'a: 'b,
    {
        match self {
            Self::Borrowed(s) => s,
            Self::Scratch(st, en) => {
                // SAFETY: We only ever write valid UTF-8 (`char::encode_utf8` and ASCII bytes)
                // into `scratch[st..en]`.
                unsafe { std::str::from_utf8_unchecked(&scratch[*st..*en]) }
            }
            Self::Heap(s) => s.as_str(),
        }
    }
}

#[inline]
fn lower_into_scratch<'a>(
    raw: &'a str,
    scratch: &mut [u8],
    cursor: &mut usize,
) -> DecodedSlice<'a> {
    if !raw.bytes().any(|b| b.is_ascii_uppercase()) {
        return DecodedSlice::Borrowed(raw);
    }
    if *cursor + raw.len() <= scratch.len() {
        let start = *cursor;
        for &b in raw.as_bytes() {
            scratch[*cursor] = b.to_ascii_lowercase();
            *cursor += 1;
        }
        DecodedSlice::Scratch(start, *cursor)
    } else {
        DecodedSlice::Heap(raw.to_ascii_lowercase())
    }
}

#[inline]
fn decode_entity_into_scratch<'a>(
    raw: &'a str,
    scratch: &mut [u8],
    cursor: &mut usize,
) -> DecodedSlice<'a> {
    if memchr::memchr(b'&', raw.as_bytes()).is_none() {
        return DecodedSlice::Borrowed(raw);
    }
    // Decoded output is never longer than `raw.len()` bytes.
    if *cursor + raw.len() <= scratch.len() {
        let start = *cursor;
        let bytes = raw.as_bytes();
        let mut i = 0usize;
        let mut char_buf = [0u8; 4];
        while i < bytes.len() {
            if bytes[i] == b'&' {
                let rest = &raw[i + 1..];
                if let Some(semi) = rest.as_bytes().iter().take(10).position(|&b| b == b';') {
                    let entity = &rest[..semi];
                    let decoded = match entity {
                        "amp" | "AMP" => Some('&'),
                        "lt" | "LT" => Some('<'),
                        "gt" | "GT" => Some('>'),
                        "quot" | "QUOT" => Some('"'),
                        "apos" => Some('\''),
                        "nbsp" => Some('\u{00a0}'),
                        _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                            u32::from_str_radix(&entity[2..], 16)
                                .ok()
                                .and_then(char::from_u32)
                        }
                        _ if entity.starts_with('#') => {
                            entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                        }
                        _ => None,
                    };
                    if let Some(ch) = decoded {
                        let enc = ch.encode_utf8(&mut char_buf).as_bytes();
                        scratch[*cursor..*cursor + enc.len()].copy_from_slice(enc);
                        *cursor += enc.len();
                        i += semi + 2;
                        continue;
                    }
                }
            }
            let b = bytes[i];
            if b < 0x80 {
                scratch[*cursor] = b;
                *cursor += 1;
                i += 1;
            } else {
                let ch = raw[i..].chars().next().unwrap_or('\0');
                let enc = ch.encode_utf8(&mut char_buf).as_bytes();
                scratch[*cursor..*cursor + enc.len()].copy_from_slice(enc);
                *cursor += enc.len();
                i += ch.len_utf8();
            }
        }
        DecodedSlice::Scratch(start, *cursor)
    } else {
        DecodedSlice::Heap(decode_entity_cow(raw).into_owned())
    }
}

/// Dedicated zero-allocation total match counter (literal 0 B heap).
pub(crate) fn count_nfa_total(nfa: &NfaProgram, html: &str) -> usize {
    count_nfa_inner::<true>(nfa, html, &mut [])
}

/// Dedicated zero-callback, zero-allocation SIMD match-counting loop (64B NEON
/// `<` bitmask scanner, first-byte tag mask, inline single-attr check, stack-inline
/// frames/attrs).
pub(crate) fn count_nfa(nfa: &NfaProgram, html: &str, counts: &mut [usize]) {
    let _ = count_nfa_inner::<false>(nfa, html, counts);
}

#[inline]
fn count_nfa_inner<const TOTAL_ONLY: bool>(
    nfa: &NfaProgram,
    html: &str,
    counts: &mut [usize],
) -> usize {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut scanner = LtScanner::new(bytes);
    let mut stack: SmallVec<[NfaFrame<'_>; 64]> = SmallVec::new();
    let mut raw_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
    let mut tag_buf = [0u8; 32];
    let needs_stack = nfa.needs_stack;
    let tag_first_mask = nfa.tag_first_byte_mask;
    let mut total = 0usize;
    let mut i = 0usize;

    while i < len {
        let Some(lt) = scanner.next_lt(i) else {
            break;
        };
        if lt + 1 >= len {
            break;
        }
        let next = bytes[lt + 1];

        if next == b'!' {
            if lt + 3 < len && bytes[lt + 2] == b'-' && bytes[lt + 3] == b'-' {
                if lt + 4 < len && bytes[lt + 4] == b'>' {
                    i = lt + 5;
                } else if lt + 5 < len && bytes[lt + 4] == b'-' && bytes[lt + 5] == b'>' {
                    i = lt + 6;
                } else if let Some(end_pos) = find_comment_end(bytes, lt + 4) {
                    i = end_pos;
                } else {
                    break;
                }
            } else if let Some(gt_rel) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                i = lt + 2 + gt_rel + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt_rel) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                i = lt + 2 + gt_rel + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            let mut j = name_start;
            while j < len && END_TAG_CONT[bytes[j] as usize] {
                j += 1;
            }
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt_rel) = memchr::memchr(b'>', &bytes[j..]) {
                j + gt_rel + 1
            } else {
                break;
            };
            if needs_stack && j > name_start && !stack.is_empty() {
                pop_end_tag(&mut stack, &html[name_start..j]);
            }
            i = tag_end;
            continue;
        }

        let lb = next | 0x20;
        if !lb.is_ascii_lowercase() {
            i = lt + 1;
            continue;
        }

        let name_start = lt + 1;
        let mut j = name_start + 1;
        while j < len && !TAG_NAME_STOP[bytes[j] as usize] {
            j += 1;
        }
        let raw_name = &html[name_start..j];
        let first_bit = 1u32 << (lb - b'a');

        // Ultra-fast skip when first byte cannot start any watched tag!
        if (tag_first_mask & first_bit) == 0 {
            let Some((tag_end, self_closing)) = scan_tag_end(bytes, j) else {
                break;
            };
            let packed = if needs_stack || (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0 {
                pack_tag_lower_u64(raw_name.as_bytes())
            } else {
                0
            };
            if !self_closing && (packed == 0 || !is_void_packed(packed)) {
                if needs_stack {
                    let parent_desc = stack.last().map_or(0u64, |f| f.desc_ready);
                    stack.push(NfaFrame {
                        tag_packed: packed,
                        tag_raw: raw_name,
                        child_ready: 0,
                        desc_ready: parent_desc,
                    });
                }
                if (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0 && is_rawtext_packed(packed, raw_name)
                {
                    i = find_rawtext_close(html, tag_end, raw_name);
                    continue;
                }
            }
            i = tag_end;
            continue;
        }

        let packed = pack_tag_lower_u64(raw_name.as_bytes());
        let depth = stack.len() + 1;
        let (parent_child, parent_desc) = if needs_stack {
            stack
                .last()
                .map_or((0u64, 0u64), |f| (f.child_ready, f.desc_ready))
        } else {
            (0u64, 0u64)
        };
        let base_start = if depth == 1 {
            nfa.start_any_mask | nfa.start_root_mask
        } else {
            nfa.start_any_mask
        };
        let active = base_start | parent_child | parent_desc;
        let candidates = active & nfa.tag_mask_packed(packed, raw_name, &mut tag_buf);
        let filtered = if depth == 1 {
            candidates
        } else {
            candidates & !nfa.root_check_mask
        };
        let attr_check = filtered & nfa.attr_check_mask;

        let (tag_end, self_closing, matched) = if attr_check == 0 {
            let Some((te, sc)) = scan_tag_end(bytes, j) else {
                break;
            };
            (te, sc, filtered)
        } else if attr_check.is_power_of_two() {
            let bit_idx = attr_check.trailing_zeros() as usize;
            match &nfa.states[bit_idx].fast_attr {
                FastAttrCheck::SingleAttrExists(want_packed) => {
                    let Some((te, sc, ok)) = scan_tag_check_attr_exists(bytes, j, *want_packed)
                    else {
                        break;
                    };
                    let m = if ok { filtered } else { filtered & !attr_check };
                    (te, sc, m)
                }
                FastAttrCheck::SingleClass(want_cls) => {
                    let Some((te, sc, ok)) = scan_tag_check_class(html, j, want_cls) else {
                        break;
                    };
                    let m = if ok { filtered } else { filtered & !attr_check };
                    (te, sc, m)
                }
                FastAttrCheck::None => {
                    let Some((te, sc)) = scan_tag_and_attrs(html, j, &mut raw_attrs) else {
                        break;
                    };
                    let m = if raw_attrs.is_empty() {
                        filtered & !nfa.attr_check_mask
                    } else {
                        nfa.evaluate_candidates(filtered, depth, &raw_attrs)
                    };
                    (te, sc, m)
                }
            }
        } else {
            let Some((te, sc)) = scan_tag_and_attrs(html, j, &mut raw_attrs) else {
                break;
            };
            let m = if raw_attrs.is_empty() {
                filtered & !nfa.attr_check_mask
            } else {
                nfa.evaluate_candidates(filtered, depth, &raw_attrs)
            };
            (te, sc, m)
        };

        let mut hits = matched & nfa.accept_mask;
        if hits != 0 {
            if TOTAL_ONLY && hits.is_power_of_two() {
                total += 1;
            } else {
                let mut emitted_rule_bits = 0u64;
                while hits != 0 {
                    let bit_idx = hits.trailing_zeros() as usize;
                    hits &= hits - 1;
                    let rule_idx = usize::from(nfa.accept_rule[bit_idx]);
                    if rule_idx < 64 {
                        let rbit = 1u64 << rule_idx;
                        if (emitted_rule_bits & rbit) != 0 {
                            continue;
                        }
                        emitted_rule_bits |= rbit;
                    }
                    if TOTAL_ONLY {
                        total += 1;
                    } else if let Some(slot) = counts.get_mut(rule_idx) {
                        *slot += 1;
                    }
                }
            }
        }

        if !self_closing && (packed == 0 || !is_void_packed(packed)) {
            if needs_stack {
                let next_child = (matched & nfa.child_trans_mask) << 1;
                let next_desc = parent_desc | ((matched & nfa.desc_trans_mask) << 1);
                stack.push(NfaFrame {
                    tag_packed: packed,
                    tag_raw: raw_name,
                    child_ready: next_child,
                    desc_ready: next_desc,
                });
            }
            if (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0 && is_rawtext_packed(packed, raw_name) {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
    total
}

/// Dedicated zero-allocation borrowed streaming scan via the NFA.
/// Uses 64B NEON `<` bitmask scanner, first-byte tag skip, stack-inline
/// `SmallVec`s, and a stack `[u8; 512]` entity-decoding scratch buffer (`0 B` heap).
pub(crate) fn scan_nfa_ref<'a>(
    nfa: &NfaProgram,
    html: &'a str,
    mut on_match: impl FnMut(StreamMatchRef<'_>),
) {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut scanner = LtScanner::new(bytes);
    let mut stack: SmallVec<[NfaFrame<'a>; 64]> = SmallVec::new();
    let mut raw_attrs: SmallVec<[(&'a str, &'a str); 16]> = SmallVec::new();
    let mut classes_buf: SmallVec<[&'a str; 8]> = SmallVec::new();
    let mut matched_rules: SmallVec<[usize; 8]> = SmallVec::new();
    let mut decoded_slices: SmallVec<[(DecodedSlice<'a>, DecodedSlice<'a>); 16]> = SmallVec::new();
    let mut entity_scratch = [0u8; 512];
    let mut tag_buf = [0u8; 32];
    let tag_first_mask = nfa.tag_first_byte_mask;
    let mut i = 0usize;

    while i < len {
        let Some(lt) = scanner.next_lt(i) else {
            break;
        };
        if lt + 1 >= len {
            break;
        }
        let next = bytes[lt + 1];

        if next == b'!' {
            if lt + 3 < len && bytes[lt + 2] == b'-' && bytes[lt + 3] == b'-' {
                if lt + 4 < len && bytes[lt + 4] == b'>' {
                    i = lt + 5;
                } else if lt + 5 < len && bytes[lt + 4] == b'-' && bytes[lt + 5] == b'>' {
                    i = lt + 6;
                } else if let Some(end_pos) = find_comment_end(bytes, lt + 4) {
                    i = end_pos;
                } else {
                    break;
                }
            } else if let Some(gt_rel) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                i = lt + 2 + gt_rel + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt_rel) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                i = lt + 2 + gt_rel + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            let mut j = name_start;
            while j < len && END_TAG_CONT[bytes[j] as usize] {
                j += 1;
            }
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt_rel) = memchr::memchr(b'>', &bytes[j..]) {
                j + gt_rel + 1
            } else {
                break;
            };
            if j > name_start && !stack.is_empty() {
                pop_end_tag(&mut stack, &html[name_start..j]);
            }
            i = tag_end;
            continue;
        }

        let lb = next | 0x20;
        if !lb.is_ascii_lowercase() {
            i = lt + 1;
            continue;
        }

        let name_start = lt + 1;
        let mut j = name_start + 1;
        while j < len && !TAG_NAME_STOP[bytes[j] as usize] {
            j += 1;
        }
        let raw_name = &html[name_start..j];
        let first_bit = 1u32 << (lb - b'a');
        let packed = pack_tag_lower_u64(raw_name.as_bytes());

        if (tag_first_mask & first_bit) == 0 {
            let Some((tag_end, self_closing)) = scan_tag_end(bytes, j) else {
                break;
            };
            if !self_closing && (packed == 0 || !is_void_packed(packed)) {
                let parent_desc = stack.last().map_or(0u64, |f| f.desc_ready);
                stack.push(NfaFrame {
                    tag_packed: packed,
                    tag_raw: raw_name,
                    child_ready: 0,
                    desc_ready: parent_desc,
                });
                if (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0 && is_rawtext_packed(packed, raw_name)
                {
                    i = find_rawtext_close(html, tag_end, raw_name);
                    continue;
                }
            }
            i = tag_end;
            continue;
        }

        let depth = stack.len() + 1;

        let (parent_child, parent_desc) = stack
            .last()
            .map_or((0u64, 0u64), |f| (f.child_ready, f.desc_ready));
        let base_start = if depth == 1 {
            nfa.start_any_mask | nfa.start_root_mask
        } else {
            nfa.start_any_mask
        };
        let active = base_start | parent_child | parent_desc;
        let candidates = active & nfa.tag_mask_packed(packed, raw_name, &mut tag_buf);
        let filtered = if depth == 1 {
            candidates
        } else {
            candidates & !nfa.root_check_mask
        };
        let need_attrs = (filtered & nfa.attr_check_mask) != 0;

        let (tag_end, self_closing) = if need_attrs {
            let Some(res) = scan_tag_and_attrs(html, j, &mut raw_attrs) else {
                break;
            };
            res
        } else {
            let Some(res) = scan_tag_end(bytes, j) else {
                break;
            };
            res
        };

        let matched = if filtered == 0 {
            0u64
        } else if need_attrs {
            if raw_attrs.is_empty() {
                filtered & !nfa.attr_check_mask
            } else {
                nfa.evaluate_candidates(filtered, depth, &raw_attrs)
            }
        } else {
            filtered
        };

        let mut hits = matched & nfa.accept_mask;
        if hits != 0 {
            matched_rules.clear();
            let mut emitted_rule_bits = 0u64;
            while hits != 0 {
                let bit_idx = hits.trailing_zeros() as usize;
                hits &= hits - 1;
                let rule_idx = usize::from(nfa.accept_rule[bit_idx]);
                if rule_idx < 64 {
                    let rbit = 1u64 << rule_idx;
                    if (emitted_rule_bits & rbit) != 0 {
                        continue;
                    }
                    emitted_rule_bits |= rbit;
                } else if matched_rules.contains(&rule_idx) {
                    continue;
                }
                matched_rules.push(rule_idx);
            }

            if !need_attrs {
                let attr_end = if self_closing {
                    let mut p = tag_end - 1;
                    while p > j && bytes[p - 1].is_ascii_whitespace() {
                        p -= 1;
                    }
                    p.saturating_sub(1)
                } else {
                    tag_end - 1
                };
                if attr_end > j {
                    parse_raw_attrs(&html[j..attr_end], &mut raw_attrs);
                } else {
                    raw_attrs.clear();
                }
            }

            let tag_lower = to_lower_stack(raw_name, &mut tag_buf);
            let needs_decode = raw_attrs.iter().any(|&(k, v)| {
                k.bytes().any(|b| b.is_ascii_uppercase())
                    || memchr::memchr(b'&', v.as_bytes()).is_some()
            });
            if needs_decode {
                decoded_slices.clear();
                let mut scratch_cursor = 0usize;
                for &(k, v) in &raw_attrs {
                    let k_dec = lower_into_scratch(k, &mut entity_scratch, &mut scratch_cursor);
                    let v_dec =
                        decode_entity_into_scratch(v, &mut entity_scratch, &mut scratch_cursor);
                    decoded_slices.push((k_dec, v_dec));
                }
                let mut slow_refs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
                let mut slow_classes: SmallVec<[&str; 8]> = SmallVec::new();
                let mut id: Option<&str> = None;
                for (k, v) in &decoded_slices {
                    let ks = k.as_str(&entity_scratch);
                    let vs = v.as_str(&entity_scratch);
                    if ks == "id" && id.is_none() {
                        id = Some(vs);
                    } else if ks == "class" {
                        slow_classes.extend(vs.split_ascii_whitespace());
                    }
                    slow_refs.push((ks, vs));
                }
                for &rule_index in &matched_rules {
                    on_match(StreamMatchRef {
                        rule_index,
                        tag: tag_lower.as_ref(),
                        id,
                        classes: &slow_classes,
                        attrs: &slow_refs,
                        depth,
                    });
                }
            } else {
                classes_buf.clear();
                let mut id: Option<&'a str> = None;
                for &(ks, vs) in &raw_attrs {
                    if ks == "id" && id.is_none() {
                        id = Some(vs);
                    } else if ks == "class" {
                        classes_buf.extend(vs.split_ascii_whitespace());
                    }
                }
                for &rule_index in &matched_rules {
                    on_match(StreamMatchRef {
                        rule_index,
                        tag: tag_lower.as_ref(),
                        id,
                        classes: &classes_buf,
                        attrs: &raw_attrs,
                        depth,
                    });
                }
            }
        }

        if !self_closing && (packed == 0 || !is_void_packed(packed)) {
            let next_child = (matched & nfa.child_trans_mask) << 1;
            let next_desc = parent_desc | ((matched & nfa.desc_trans_mask) << 1);
            stack.push(NfaFrame {
                tag_packed: packed,
                tag_raw: raw_name,
                child_ready: next_child,
                desc_ready: next_desc,
            });
            if (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0 && is_rawtext_packed(packed, raw_name) {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
}

/// Fast owned `StreamMatch` scan via the NFA (only allocates `String`/`Vec` on
/// actual hits, never on non-matching elements!).
pub(crate) fn scan_nfa_owned(nfa: &NfaProgram, html: &str, mut on_match: impl FnMut(StreamMatch)) {
    scan_nfa_ref(nfa, html, |m| {
        on_match(m.to_owned_match());
    });
}

pub(crate) fn parse_raw_attrs_owned(attr_region: &str) -> Vec<(String, String)> {
    let mut raw: SmallVec<[(&str, &str); 16]> = SmallVec::new();
    parse_raw_attrs(attr_region, &mut raw);
    raw.into_iter()
        .map(|(k, v)| {
            let key = if k.bytes().any(|b| b.is_ascii_uppercase()) {
                k.to_ascii_lowercase()
            } else {
                k.to_owned()
            };
            let val = decode_entity_cow(v).into_owned();
            (key, val)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_tag_end_handles_unquoted_equals_quote_before_gt() {
        let html = r#"<div data-x=a="b>c"><span>hi</span></div>"#;
        // Start right after `<div` (offset 4). The tag ends at the `>` after `b`.
        let expected_end = html.find('>').unwrap() + 1;
        assert_eq!(
            scan_tag_end(html.as_bytes(), 4),
            Some((expected_end, false))
        );
        assert_eq!(
            scan_tag_end_state_machine(html.as_bytes(), 4),
            Some((expected_end, false))
        );
    }

    #[test]
    fn scan_tag_and_attrs_resets_slash_after_whitespace() {
        let html = "<div / ><span>hi</span></div>";
        let mut attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
        let expected_end = html.find('>').unwrap() + 1;
        assert_eq!(
            scan_tag_and_attrs(html, 4, &mut attrs),
            Some((expected_end, false))
        );
        assert_eq!(
            scan_tag_end(html.as_bytes(), 4),
            Some((expected_end, false))
        );
    }

    #[test]
    fn lt_scanner_matches_memchr_across_block_boundaries_and_offsets() {
        for len in [0usize, 1, 15, 16, 63, 64, 65, 127, 128, 129, 256] {
            let mut buf = vec![b'a'; len];
            for offset in 0..len.min(70) {
                buf.fill(b'a');
                buf[offset] = b'<';
                if offset + 7 < len {
                    buf[offset + 7] = b'<';
                }
                if len > 130 {
                    buf[130] = b'<';
                }
                let mut scanner = LtScanner::new(&buf);
                let mut pos = 0usize;
                loop {
                    let expected = memchr::memchr(b'<', &buf[pos..]).map(|rel| pos + rel);
                    let actual = scanner.next_lt(pos);
                    assert_eq!(actual, expected, "len={len} offset={offset} pos={pos}");
                    match actual {
                        Some(hit) => pos = hit + 1,
                        None => break,
                    }
                }
            }
        }
    }

    #[test]
    fn nfa_count_and_scan_ref_match_dom_and_nfa_apis_on_edge_html() {
        use crate::stream::StreamingMatcher;
        use crate::Tree;

        let pad = "x".repeat(64);
        let html = format!(
            "<!doctype html><html><body><!-- <a href=1> --><script>var s = '<a href=2><div class=example><p>no</p></div>';</script>\
             {pad}<DIV CLASS=\"foo example\" data-v=\"a&amp;b\"><P>one</P><a HREF=\"/x\">two</a></DIV>\
             <div class=example><br/><p>three</p><a href>four</a></div>\
             <style>div > p {{ color: red; }}</style><plaintext><a href=3>ignored</a>"
        );
        let selectors = ["div.example", "a[href]", "div > p"];
        let matcher = StreamingMatcher::compile(&selectors).unwrap();
        assert!(matcher.uses_nfa());

        let tree = Tree::parse(&html);
        let dom_per_rule: Vec<usize> = selectors
            .iter()
            .map(|sel| {
                tree.compile_selector(sel)
                    .unwrap()
                    .select(&tree, None)
                    .len()
            })
            .collect();

        let mut ref_matches = Vec::new();
        matcher.scan_with_ref(&html, |m| ref_matches.push(m.to_owned_match()));
        let owned_matches = matcher.scan(&html);
        let per_rule = matcher.count_per_rule(&html);
        let total = matcher.count(&html);

        assert_eq!(ref_matches, owned_matches);
        assert_eq!(per_rule, dom_per_rule);
        assert_eq!(total, dom_per_rule.iter().sum::<usize>());
        assert_eq!(ref_matches.len(), total);
        assert_eq!(
            ref_matches[0].attrs,
            vec![
                ("class".to_string(), "foo example".to_string()),
                ("data-v".to_string(), "a&b".to_string()),
            ]
        );
    }
}
