//! Top-down forward NFA `u64` state machine + SIMD-accelerated (`memchr`)
//! zero-copy `&[u8]` HTML scanner for `nwsapi::stream`.
//!
//! When all compiled rules use only descendant/child combinators and simple
//! tag/id/class/attribute/`:root` predicates (total compound states <= 64),
//! matching advances active NFA states in 2-3 bitwise instructions per tag
//! with `u64`-packed ASCII tag matching, zero per-hit heap allocations, and
//! zero-copy `&str` slices for untouched markup during rewriting.

use super::compiler::{AttrMatcher, AttrOp, Combinator, CompiledStreamSelector, StreamPseudo};
use super::{RewriteAction, StreamMatch, StreamMatchRef};
use smallvec::SmallVec;
use std::borrow::Cow;

#[cfg(test)]
#[inline]
pub(crate) const fn pack_tag_const(bytes: &[u8]) -> u64 {
    let mut acc = 0u64;
    let mut i = 0usize;
    while i < bytes.len() && i < 8 {
        acc |= (bytes[i] as u64) << (i * 8);
        i += 1;
    }
    acc
}

/// Packs an ASCII tag name of length `1..=8` (lowercasing ASCII uppercase
/// letters inline via branchless SWAR) into a `u64`. Returns `0` for empty or
/// `> 8`-byte tags.
#[inline]
pub(crate) const fn pack_tag_lower_u64(bytes: &[u8]) -> u64 {
    crate::engine_constants::pack_lower_u64(bytes)
}

pub(crate) use crate::engine_constants::{
    is_effective_void_or_self_closing, is_rawtext_long, is_rawtext_packed, next_foreign_state,
};

/// WHATWG HTML5 §13.2.6.4 implicit end-tag table: returns `true` when opening
/// `new_tag` implicitly closes an immediately open `open_tag` on the stack.
pub use crate::engine_constants::should_implicitly_close;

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
pub struct NfaProgram {
    pub(crate) states: Vec<NfaState>,
    pub(crate) start_any_mask: u64,
    pub(crate) start_root_mask: u64,
    pub(crate) child_trans_mask: u64,
    pub(crate) desc_trans_mask: u64,
    pub(crate) accept_mask: u64,
    pub(crate) attr_check_mask: u64,
    pub(crate) root_check_mask: u64,
    pub(crate) wildcard_tag_mask: u64,
    /// Bit `b - b'a'` (`0..26`) set for every ASCII letter starting a watched tag
    /// (or `u32::MAX` when wildcard/non-ASCII tags exist). Enables O(1) first-byte
    /// fast-skip on non-candidate tags before `pack_tag_lower_u64`.
    pub(crate) tag_first_byte_mask: u32,
    /// `true` when at least one rule uses a combinator (`>`/` `) or `:root`.
    pub(crate) needs_stack: bool,
    /// 64-slot direct-mapped O(1) hash table `(packed_tag_u64, state_mask)` for `small_tags`.
    pub(crate) tag_table: [(u64, u64); 64],
    /// Compact linear table for `<= 8`-byte lowercase ASCII tags (fallback on direct-map collision).
    pub(crate) small_tags: Vec<(u64, u64)>,
    /// Fallback table for `> 8`-byte tags only (avoids hashing overhead in WASM).
    pub(crate) long_tags: Vec<(String, u64)>,
    pub(crate) accept_rule: [u16; 64],
}

#[inline]
const fn tag_table_slot(packed: u64) -> usize {
    (packed.wrapping_mul(crate::engine_constants::FAST_PARSE_CACHE_HASH_MUL)
        >> crate::engine_constants::FAST_PARSE_TAG_CACHE_SHIFT) as usize
}

impl NfaProgram {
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
        let mut long_tags: Vec<(String, u64)> = Vec::new();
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
                        } else if let Some(entry) =
                            long_tags.iter_mut().find(|e| e.0.as_str() == tag.as_str())
                        {
                            entry.1 |= bit;
                        } else {
                            long_tags.push((tag.clone(), bit));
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

        let mut tag_table = [(0u64, 0u64); 64];
        for &(k, v) in &small_tags {
            let slot = tag_table_slot(k);
            if tag_table[slot].0 == 0 {
                tag_table[slot] = (k, v);
            } else {
                // Mark collision with sentinel `u64::MAX` so lookup falls back to `small_tags`.
                tag_table[slot] = (u64::MAX, 0);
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
            tag_first_byte_mask,
            needs_stack,
            tag_table,
            small_tags,
            long_tags,
            accept_rule,
        })
    }

    #[inline]
    pub(crate) fn tag_mask_packed(
        &self,
        packed: u64,
        raw_name: &str,
        tag_buf: &mut [u8; 32],
    ) -> u64 {
        if packed != 0 {
            let entry = self.tag_table[tag_table_slot(packed)];
            if entry.0 == packed {
                return self.wildcard_tag_mask | entry.1;
            }
            if entry.0 != u64::MAX {
                return self.wildcard_tag_mask;
            }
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
        let lower_ref = lower.as_ref();
        let mut m = self.wildcard_tag_mask;
        for (k, v) in &self.long_tags {
            if k.as_str() == lower_ref {
                m |= *v;
                break;
            }
        }
        m
    }

    #[inline]
    pub(crate) fn evaluate_candidates(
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
pub(crate) fn decode_entity_cow(raw: &str) -> Cow<'_, str> {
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
        AttrOp::Equals | AttrOp::Exists => eq_str(val, &matcher.value, ci),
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
                // `matcher.value` is already ASCII-lowercased at compile time.
                contains_ascii_icase(val.as_bytes(), matcher.value.as_bytes())
            } else {
                val.contains(&matcher.value)
            }
        }
    }
}

/// Zero-allocation ASCII case-insensitive substring check where `needle_lower`
/// is already ASCII-lowercased.
#[inline]
fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let nlen = needle_lower.len();
    if nlen == 0 {
        return true;
    }
    if haystack.len() < nlen {
        return false;
    }
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let limit = haystack.len() - nlen;
    let mut i = 0usize;
    while i <= limit {
        let rel = if first_lo == first_hi {
            memchr::memchr(first_lo, &haystack[i..=limit])
        } else {
            memchr::memchr2(first_lo, first_hi, &haystack[i..=limit])
        };
        let Some(off) = rel else {
            return false;
        };
        let start = i + off;
        if haystack[start + 1..start + nlen].eq_ignore_ascii_case(&needle_lower[1..]) {
            return true;
        }
        i = start + 1;
    }
    false
}

pub(crate) fn state_matches_attrs(st: &NfaState, raw_attrs: &[(&str, &str)]) -> bool {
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
pub(crate) fn to_lower_stack<'a>(raw: &'a str, buf: &'a mut [u8; 32]) -> Cow<'a, str> {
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
                _ if b.is_ascii_whitespace() => {
                    saw_slash = false;
                }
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
pub(crate) fn scan_tag_end(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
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
            while tok > start && !bytes[tok - 1].is_ascii_whitespace() && bytes[tok - 1] != b'/' {
                if bytes[tok - 1] == b'=' || bytes[tok - 1] == b'"' || bytes[tok - 1] == b'\'' {
                    return scan_tag_end_state_machine(bytes, start);
                }
                tok -= 1;
            }
            if tok == back - 1 {
                return scan_tag_end_state_machine(bytes, start);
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
pub(crate) fn scan_tag_and_attrs<'a>(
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
pub(crate) fn parse_raw_attrs<'a>(region: &'a str, out: &mut SmallVec<[(&'a str, &'a str); 16]>) {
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
pub(crate) fn find_rawtext_close(html: &str, start: usize, tag_raw: &str) -> usize {
    if is_rawtext_long(tag_raw) {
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

/// Find the end of an HTML5 comment (`<!-- ... -->`, `<!-- ... --!>`, `<!-->`, `<!--->`).
#[inline]
pub(crate) fn find_comment_end(bytes: &[u8], start: usize) -> Option<usize> {
    if start < bytes.len() && bytes[start] == b'>' {
        return Some(start + 1);
    }
    if start + 1 < bytes.len() && bytes[start] == b'-' && bytes[start + 1] == b'>' {
        return Some(start + 2);
    }
    let mut pos = start;
    while pos < bytes.len() {
        let rel = memchr::memchr(b'>', &bytes[pos..])?;
        let gt = pos + rel;
        let closed = (gt >= start + 2 && bytes[gt - 1] == b'-' && bytes[gt - 2] == b'-')
            || (gt >= start + 3
                && bytes[gt - 1] == b'!'
                && bytes[gt - 2] == b'-'
                && bytes[gt - 3] == b'-');
        if closed {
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
    in_foreign: bool,
}

#[inline]
fn pop_end_tag(stack: &mut SmallVec<[NfaFrame<'_>; 64]>, packed: u64, raw_name: &str) {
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

/// Events emitted by the zero-copy SIMD byte scanner.
pub enum ScanTagEvent<'a, 'b> {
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

/// Execute the NFA over `html` in a single SIMD-accelerated (`StructBlockScanner`)
/// zero-copy pass without any `html5ever` dependency.
#[inline]
pub fn scan_nfa<'a>(
    nfa: &NfaProgram,
    html: &'a str,
    mut on_event: impl FnMut(ScanTagEvent<'a, '_>),
) {
    scan_nfa_dyn(nfa, html, &mut on_event);
}

fn scan_nfa_dyn<'a>(
    nfa: &NfaProgram,
    html: &'a str,
    on_event: &mut dyn FnMut(ScanTagEvent<'a, '_>),
) {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut scanner = StructBlockScanner::new(bytes);
    let mut stack: SmallVec<[NfaFrame<'a>; 64]> = SmallVec::new();
    let mut raw_attrs: SmallVec<[(&'a str, &'a str); 16]> = SmallVec::new();
    let mut matched_rules: SmallVec<[usize; 8]> = SmallVec::new();
    let mut tag_buf = [0u8; 32];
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
            } else if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            let (j, end_packed) = read_tag_swar(bytes, name_start);
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt) = scanner.next_gt(j) {
                gt + 1
            } else {
                break;
            };
            if j > name_start {
                let raw_name = &html[name_start..j];
                pop_end_tag(&mut stack, end_packed, raw_name);
                on_event(ScanTagEvent::End {
                    tag_start: lt,
                    tag_end,
                    new_depth: stack.len(),
                });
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
        let (j, packed) = read_tag_swar(bytes, name_start);
        let raw_name = &html[name_start..j];

        // Implicitly close WHATWG auto-closing open elements (e.g. `<p>a<p>b`).
        while let Some(top) = stack.last() {
            if !top.in_foreign && should_implicitly_close(top.tag_packed, packed, raw_name) {
                stack.pop();
                on_event(ScanTagEvent::End {
                    tag_start: lt,
                    tag_end: lt,
                    new_depth: stack.len(),
                });
            } else {
                break;
            }
        }

        let depth = stack.len() + 1;
        let (parent_child, parent_desc, parent_in_foreign) =
            stack.last().map_or((0u64, 0u64, false), |f| {
                (f.child_ready, f.desc_ready, f.in_foreign)
            });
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
            let Some(res) = scanner.scan_tag_end_fast(j) else {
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

        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        let tag_lower = if matched_rules.is_empty() {
            Cow::Borrowed(raw_name)
        } else {
            to_lower_stack(raw_name, &mut tag_buf)
        };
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
            let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            stack.push(NfaFrame {
                tag_packed: packed,
                tag_raw: raw_name,
                child_ready: next_child,
                desc_ready: next_desc,
                in_foreign: child_foreign,
            });
            if !parent_in_foreign && is_rawtext_packed(packed, raw_name) {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
}

const ATTR_CLASS: u64 = crate::engine_constants::PATTR_CLASS;

#[cfg(all(target_arch = "aarch64", target_endian = "little"))]
use crate::engine_constants::NEON_BIT_WEIGHTS;
use crate::engine_constants::{RAWTEXT_FIRST_BYTE_MASK, TAG_END_LUT};

/// 64-byte NEON 2-mask structural bitmask scanner (`<` and `>|"|'`) on `AArch64`
/// 64-byte SIMD structural scanner (`aarch64` NEON, `x86_64` AVX2/SSE2,
/// `wasm32` SIMD128) with portable `memchr` fallback. Computes `lt_mask` AND a
/// lazy `gt_q_mask` (`>` | `"` | `'`) in 64-byte blocks, resolving >95% of
/// quoted tags in-register without `memchr`/`memchr3` calls.
pub(crate) struct StructBlockScanner<'a> {
    bytes: &'a [u8],
    #[cfg(any(
        all(target_arch = "aarch64", target_endian = "little"),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    block_base: usize,
    #[cfg(any(
        all(target_arch = "aarch64", target_endian = "little"),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    block_end: usize,
    #[cfg(any(
        all(target_arch = "aarch64", target_endian = "little"),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    lt_mask: u64,
    #[cfg(any(
        all(target_arch = "aarch64", target_endian = "little"),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    gt_q_mask: u64,
    #[cfg(any(
        all(target_arch = "aarch64", target_endian = "little"),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    gt_q_ready: bool,
    #[cfg(target_arch = "x86_64")]
    has_avx2: bool,
}

impl<'a> StructBlockScanner<'a> {
    #[inline]
    pub(crate) fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            #[cfg(any(
                all(target_arch = "aarch64", target_endian = "little"),
                target_arch = "x86_64",
                all(target_arch = "wasm32", target_feature = "simd128")
            ))]
            block_base: 0,
            #[cfg(any(
                all(target_arch = "aarch64", target_endian = "little"),
                target_arch = "x86_64",
                all(target_arch = "wasm32", target_feature = "simd128")
            ))]
            block_end: 0,
            #[cfg(any(
                all(target_arch = "aarch64", target_endian = "little"),
                target_arch = "x86_64",
                all(target_arch = "wasm32", target_feature = "simd128")
            ))]
            lt_mask: 0,
            #[cfg(any(
                all(target_arch = "aarch64", target_endian = "little"),
                target_arch = "x86_64",
                all(target_arch = "wasm32", target_feature = "simd128")
            ))]
            gt_q_mask: 0,
            #[cfg(any(
                all(target_arch = "aarch64", target_endian = "little"),
                target_arch = "x86_64",
                all(target_arch = "wasm32", target_feature = "simd128")
            ))]
            gt_q_ready: false,
            #[cfg(target_arch = "x86_64")]
            has_avx2: std::is_x86_feature_detected!("avx2"),
        }
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    #[inline]
    fn compute_gt_q_mask_at(&self, pos: usize) -> u64 {
        use std::arch::aarch64::{
            vandq_u8, vceqq_u8, vdupq_n_u8, vgetq_lane_u64, vld1q_u8, vorrq_u8, vpaddq_u8,
            vreinterpretq_u64_u8,
        };
        // SAFETY: Caller guarantees `pos + 64 <= self.bytes.len()`.
        unsafe {
            let ptr = self.bytes.as_ptr().add(pos);
            let b0 = vld1q_u8(ptr);
            let b1 = vld1q_u8(ptr.add(16));
            let b2 = vld1q_u8(ptr.add(32));
            let b3 = vld1q_u8(ptr.add(48));
            let v_w = vld1q_u8(NEON_BIT_WEIGHTS.as_ptr());
            let vec_gt = vdupq_n_u8(b'>');
            let vec_dquote = vdupq_n_u8(b'"');
            let vec_apos = vdupq_n_u8(b'\'');
            let g0 = vorrq_u8(
                vorrq_u8(vceqq_u8(b0, vec_gt), vceqq_u8(b0, vec_dquote)),
                vceqq_u8(b0, vec_apos),
            );
            let g1 = vorrq_u8(
                vorrq_u8(vceqq_u8(b1, vec_gt), vceqq_u8(b1, vec_dquote)),
                vceqq_u8(b1, vec_apos),
            );
            let g2 = vorrq_u8(
                vorrq_u8(vceqq_u8(b2, vec_gt), vceqq_u8(b2, vec_dquote)),
                vceqq_u8(b2, vec_apos),
            );
            let g3 = vorrq_u8(
                vorrq_u8(vceqq_u8(b3, vec_gt), vceqq_u8(b3, vec_dquote)),
                vceqq_u8(b3, vec_apos),
            );
            let p01 = vpaddq_u8(vandq_u8(g0, v_w), vandq_u8(g1, v_w));
            let p23 = vpaddq_u8(vandq_u8(g2, v_w), vandq_u8(g3, v_w));
            let q = vpaddq_u8(p01, p23);
            let r = vpaddq_u8(q, q);
            vgetq_lane_u64(vreinterpretq_u64_u8(r), 0)
        }
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    #[inline]
    fn ensure_gt_q_mask(&mut self) -> u64 {
        if !self.gt_q_ready {
            self.gt_q_mask = self.compute_gt_q_mask_at(self.block_base);
            self.gt_q_ready = true;
        }
        self.gt_q_mask
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    #[inline]
    fn load_block_simd(&mut self, pos: usize) {
        use std::arch::aarch64::{
            vandq_u8, vceqq_u8, vdupq_n_u8, vgetq_lane_u64, vld1q_u8, vorrq_u8, vpaddq_u8,
            vreinterpretq_u64_u8,
        };
        // SAFETY: Caller guarantees `pos + 64 <= self.bytes.len()`.
        unsafe {
            let ptr = self.bytes.as_ptr().add(pos);
            let b0 = vld1q_u8(ptr);
            let b1 = vld1q_u8(ptr.add(16));
            let b2 = vld1q_u8(ptr.add(32));
            let b3 = vld1q_u8(ptr.add(48));
            let v_w = vld1q_u8(NEON_BIT_WEIGHTS.as_ptr());

            let v_lt = vdupq_n_u8(b'<');
            let vec_gt = vdupq_n_u8(b'>');
            let vec_dquote = vdupq_n_u8(b'"');
            let vec_apos = vdupq_n_u8(b'\'');
            let lt_quad = vpaddq_u8(
                vpaddq_u8(
                    vandq_u8(vceqq_u8(b0, v_lt), v_w),
                    vandq_u8(vceqq_u8(b1, v_lt), v_w),
                ),
                vpaddq_u8(
                    vandq_u8(vceqq_u8(b2, v_lt), v_w),
                    vandq_u8(vceqq_u8(b3, v_lt), v_w),
                ),
            );
            let g0 = vorrq_u8(
                vorrq_u8(vceqq_u8(b0, vec_gt), vceqq_u8(b0, vec_dquote)),
                vceqq_u8(b0, vec_apos),
            );
            let g1 = vorrq_u8(
                vorrq_u8(vceqq_u8(b1, vec_gt), vceqq_u8(b1, vec_dquote)),
                vceqq_u8(b1, vec_apos),
            );
            let g2 = vorrq_u8(
                vorrq_u8(vceqq_u8(b2, vec_gt), vceqq_u8(b2, vec_dquote)),
                vceqq_u8(b2, vec_apos),
            );
            let g3 = vorrq_u8(
                vorrq_u8(vceqq_u8(b3, vec_gt), vceqq_u8(b3, vec_dquote)),
                vceqq_u8(b3, vec_apos),
            );
            let gtq_quad = vpaddq_u8(
                vpaddq_u8(vandq_u8(g0, v_w), vandq_u8(g1, v_w)),
                vpaddq_u8(vandq_u8(g2, v_w), vandq_u8(g3, v_w)),
            );
            let packed = vreinterpretq_u64_u8(vpaddq_u8(lt_quad, gtq_quad));
            self.lt_mask = vgetq_lane_u64(packed, 0);
            self.gt_q_mask = vgetq_lane_u64(packed, 1);
            self.gt_q_ready = true;
            self.block_base = pos;
            self.block_end = pos + 64;
        }
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    // `_mm256_loadu_si256` performs unaligned 32-byte loads from arbitrary byte offsets.
    #[allow(clippy::cast_ptr_alignment)]
    unsafe fn load_block_avx2_raw(ptr: *const u8, skip_if_no_lt: bool) -> (u64, u64) {
        use std::arch::x86_64::{
            __m256i, _mm256_cmpeq_epi8, _mm256_loadu_si256, _mm256_movemask_epi8, _mm256_or_si256,
            _mm256_set1_epi8,
        };
        // SAFETY: Caller guarantees `ptr..ptr+64` is valid for reads and AVX2 is supported.
        unsafe {
            let b0 = _mm256_loadu_si256(ptr.cast::<__m256i>());
            let b1 = _mm256_loadu_si256(ptr.add(32).cast::<__m256i>());
            let v_lt = _mm256_set1_epi8(b'<' as i8);
            let lt0 = u64::from(_mm256_movemask_epi8(_mm256_cmpeq_epi8(b0, v_lt)).cast_unsigned());
            let lt1 = u64::from(_mm256_movemask_epi8(_mm256_cmpeq_epi8(b1, v_lt)).cast_unsigned());
            let lt = lt0 | (lt1 << 32);
            if skip_if_no_lt && lt == 0 {
                return (0, 0);
            }
            let vec_gt = _mm256_set1_epi8(b'>' as i8);
            let vec_dquote = _mm256_set1_epi8(b'"' as i8);
            let vec_apos = _mm256_set1_epi8(b'\'' as i8);
            let g0 = _mm256_or_si256(
                _mm256_or_si256(
                    _mm256_cmpeq_epi8(b0, vec_gt),
                    _mm256_cmpeq_epi8(b0, vec_dquote),
                ),
                _mm256_cmpeq_epi8(b0, vec_apos),
            );
            let g1 = _mm256_or_si256(
                _mm256_or_si256(
                    _mm256_cmpeq_epi8(b1, vec_gt),
                    _mm256_cmpeq_epi8(b1, vec_dquote),
                ),
                _mm256_cmpeq_epi8(b1, vec_apos),
            );
            let gq0 = u64::from(_mm256_movemask_epi8(g0).cast_unsigned());
            let gq1 = u64::from(_mm256_movemask_epi8(g1).cast_unsigned());
            (lt, gq0 | (gq1 << 32))
        }
    }

    #[cfg(target_arch = "x86_64")]
    #[inline]
    // `_mm_loadu_si128` performs unaligned 16-byte loads from arbitrary byte offsets.
    #[allow(clippy::cast_ptr_alignment)]
    fn load_block_simd(&mut self, pos: usize, skip_if_no_lt: bool) -> bool {
        // SAFETY: Caller guarantees `pos + 64 <= self.bytes.len()`.
        unsafe {
            let ptr = self.bytes.as_ptr().add(pos);
            let (lt, gq) = if self.has_avx2 {
                Self::load_block_avx2_raw(ptr, skip_if_no_lt)
            } else {
                use std::arch::x86_64::{
                    __m128i, _mm_cmpeq_epi8, _mm_loadu_si128, _mm_movemask_epi8, _mm_or_si128,
                    _mm_set1_epi8,
                };
                let b0 = _mm_loadu_si128(ptr.cast::<__m128i>());
                let b1 = _mm_loadu_si128(ptr.add(16).cast::<__m128i>());
                let b2 = _mm_loadu_si128(ptr.add(32).cast::<__m128i>());
                let b3 = _mm_loadu_si128(ptr.add(48).cast::<__m128i>());
                let v_lt = _mm_set1_epi8(b'<' as i8);
                let lt = u64::from(_mm_movemask_epi8(_mm_cmpeq_epi8(b0, v_lt)).cast_unsigned())
                    | (u64::from(_mm_movemask_epi8(_mm_cmpeq_epi8(b1, v_lt)).cast_unsigned())
                        << 16)
                    | (u64::from(_mm_movemask_epi8(_mm_cmpeq_epi8(b2, v_lt)).cast_unsigned())
                        << 32)
                    | (u64::from(_mm_movemask_epi8(_mm_cmpeq_epi8(b3, v_lt)).cast_unsigned())
                        << 48);
                if skip_if_no_lt && lt == 0 {
                    return false;
                }
                let vec_gt = _mm_set1_epi8(b'>' as i8);
                let vec_dquote = _mm_set1_epi8(b'"' as i8);
                let vec_apos = _mm_set1_epi8(b'\'' as i8);
                let g0 = _mm_or_si128(
                    _mm_or_si128(_mm_cmpeq_epi8(b0, vec_gt), _mm_cmpeq_epi8(b0, vec_dquote)),
                    _mm_cmpeq_epi8(b0, vec_apos),
                );
                let g1 = _mm_or_si128(
                    _mm_or_si128(_mm_cmpeq_epi8(b1, vec_gt), _mm_cmpeq_epi8(b1, vec_dquote)),
                    _mm_cmpeq_epi8(b1, vec_apos),
                );
                let g2 = _mm_or_si128(
                    _mm_or_si128(_mm_cmpeq_epi8(b2, vec_gt), _mm_cmpeq_epi8(b2, vec_dquote)),
                    _mm_cmpeq_epi8(b2, vec_apos),
                );
                let g3 = _mm_or_si128(
                    _mm_or_si128(_mm_cmpeq_epi8(b3, vec_gt), _mm_cmpeq_epi8(b3, vec_dquote)),
                    _mm_cmpeq_epi8(b3, vec_apos),
                );
                let gq = u64::from(_mm_movemask_epi8(g0).cast_unsigned())
                    | (u64::from(_mm_movemask_epi8(g1).cast_unsigned()) << 16)
                    | (u64::from(_mm_movemask_epi8(g2).cast_unsigned()) << 32)
                    | (u64::from(_mm_movemask_epi8(g3).cast_unsigned()) << 48);
                (lt, gq)
            };
            if skip_if_no_lt && lt == 0 {
                return false;
            }
            self.lt_mask = lt;
            self.gt_q_mask = gq;
            self.gt_q_ready = true;
            self.block_base = pos;
            self.block_end = pos + 64;
            true
        }
    }

    #[cfg(any(
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    #[inline]
    fn ensure_gt_q_mask(&mut self) -> u64 {
        if !self.gt_q_ready {
            let _ = self.load_block_simd(self.block_base, false);
        }
        self.gt_q_mask
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    #[inline(never)]
    // `v128_load` performs unaligned 16-byte loads from arbitrary byte offsets.
    #[allow(clippy::cast_ptr_alignment)]
    fn load_block_simd(&mut self, pos: usize, skip_if_no_lt: bool) -> bool {
        use std::arch::wasm32::{
            i8x16_bitmask, i8x16_eq, i8x16_splat, v128_any_true, v128_load, v128_or,
        };
        // SAFETY: Caller guarantees `pos + 64 <= self.bytes.len()`.
        unsafe {
            let ptr = self.bytes.as_ptr().add(pos);
            let b0 = v128_load(ptr.cast());
            let b1 = v128_load(ptr.add(16).cast());
            let b2 = v128_load(ptr.add(32).cast());
            let b3 = v128_load(ptr.add(48).cast());
            let v_lt = i8x16_splat(b'<' as i8);
            let l0 = i8x16_eq(b0, v_lt);
            let l1 = i8x16_eq(b1, v_lt);
            let l2 = i8x16_eq(b2, v_lt);
            let l3 = i8x16_eq(b3, v_lt);
            if skip_if_no_lt && !v128_any_true(v128_or(v128_or(l0, l1), v128_or(l2, l3))) {
                return false;
            }
            self.lt_mask = u64::from(i8x16_bitmask(l0))
                | (u64::from(i8x16_bitmask(l1)) << 16)
                | (u64::from(i8x16_bitmask(l2)) << 32)
                | (u64::from(i8x16_bitmask(l3)) << 48);
            let vec_gt = i8x16_splat(b'>' as i8);
            let vec_dquote = i8x16_splat(b'"' as i8);
            let vec_apos = i8x16_splat(b'\'' as i8);
            let g0 = v128_or(
                v128_or(i8x16_eq(b0, vec_gt), i8x16_eq(b0, vec_dquote)),
                i8x16_eq(b0, vec_apos),
            );
            let g1 = v128_or(
                v128_or(i8x16_eq(b1, vec_gt), i8x16_eq(b1, vec_dquote)),
                i8x16_eq(b1, vec_apos),
            );
            let g2 = v128_or(
                v128_or(i8x16_eq(b2, vec_gt), i8x16_eq(b2, vec_dquote)),
                i8x16_eq(b2, vec_apos),
            );
            let g3 = v128_or(
                v128_or(i8x16_eq(b3, vec_gt), i8x16_eq(b3, vec_dquote)),
                i8x16_eq(b3, vec_apos),
            );
            self.gt_q_mask = u64::from(i8x16_bitmask(g0))
                | (u64::from(i8x16_bitmask(g1)) << 16)
                | (u64::from(i8x16_bitmask(g2)) << 32)
                | (u64::from(i8x16_bitmask(g3)) << 48);
            self.gt_q_ready = true;
            self.block_base = pos;
            self.block_end = pos + 64;
            true
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[cfg_attr(not(target_arch = "wasm32"), inline)]
    pub(crate) fn next_lt(&mut self, from: usize) -> Option<usize> {
        let len = self.bytes.len();
        if from >= len {
            return None;
        }
        #[cfg(any(
            all(target_arch = "aarch64", target_endian = "little"),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        ))]
        {
            if from < self.block_end && from >= self.block_base {
                let rem = self.lt_mask >> (from - self.block_base);
                if rem != 0 {
                    return Some(from + rem.trailing_zeros() as usize);
                }
                let next_pos = self.block_end;
                if next_pos >= len {
                    return None;
                }
                return self.scan_lt_simd(next_pos);
            }
            self.scan_lt_simd(from)
        }
        #[cfg(not(any(
            all(target_arch = "aarch64", target_endian = "little"),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        )))]
        {
            memchr::memchr(b'<', &self.bytes[from..]).map(|rel| from + rel)
        }
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    #[inline]
    fn scan_lt_simd(&mut self, mut pos: usize) -> Option<usize> {
        use std::arch::aarch64::{
            vandq_u8, vceqq_u8, vdupq_n_u8, vgetq_lane_u64, vld1q_u8, vmaxvq_u8, vorrq_u8,
            vpaddq_u8, vreinterpretq_u64_u8,
        };
        let len = self.bytes.len();
        let ptr = self.bytes.as_ptr();
        // SAFETY: Every `vld1q_u8` reads strictly within `pos + 64 <= len`.
        unsafe {
            let v_lt = vdupq_n_u8(b'<');
            while pos + 64 <= len {
                let b0 = vld1q_u8(ptr.add(pos));
                let b1 = vld1q_u8(ptr.add(pos + 16));
                let b2 = vld1q_u8(ptr.add(pos + 32));
                let b3 = vld1q_u8(ptr.add(pos + 48));
                let m0 = vceqq_u8(b0, v_lt);
                let m1 = vceqq_u8(b1, v_lt);
                let m2 = vceqq_u8(b2, v_lt);
                let m3 = vceqq_u8(b3, v_lt);
                let any = vorrq_u8(vorrq_u8(m0, m1), vorrq_u8(m2, m3));
                if vmaxvq_u8(any) != 0 {
                    let v_w = vld1q_u8(NEON_BIT_WEIGHTS.as_ptr());
                    let p01 = vpaddq_u8(vandq_u8(m0, v_w), vandq_u8(m1, v_w));
                    let p23 = vpaddq_u8(vandq_u8(m2, v_w), vandq_u8(m3, v_w));
                    let q = vpaddq_u8(p01, p23);
                    let r = vpaddq_u8(q, q);
                    let lt = vgetq_lane_u64(vreinterpretq_u64_u8(r), 0);
                    self.block_base = pos;
                    self.block_end = pos + 64;
                    self.lt_mask = lt;
                    self.gt_q_ready = false;
                    return Some(pos + lt.trailing_zeros() as usize);
                }
                pos += 64;
            }
        }
        memchr::memchr(b'<', &self.bytes[pos..]).map(|rel| pos + rel)
    }

    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    #[inline]
    // `_mm256_loadu_si256` performs unaligned 32-byte loads from arbitrary byte offsets.
    #[allow(clippy::cast_ptr_alignment)]
    fn scan_lt_simd(&mut self, mut pos: usize) -> Option<usize> {
        use std::arch::x86_64::{
            __m256i, _mm256_cmpeq_epi8, _mm256_loadu_si256, _mm256_movemask_epi8, _mm256_set1_epi8,
        };
        let len = self.bytes.len();
        let base_ptr = self.bytes.as_ptr();
        // SAFETY: `pos + 64 <= len` guarantees 64 readable bytes at `base_ptr.add(pos)`,
        // and `cfg(target_feature = "avx2")` guarantees AVX2 is enabled at compile time.
        unsafe {
            let v_lt = _mm256_set1_epi8(b'<' as i8);
            while pos + 64 <= len {
                let p = base_ptr.add(pos);
                let b0 = _mm256_loadu_si256(p.cast::<__m256i>());
                let b1 = _mm256_loadu_si256(p.add(32).cast::<__m256i>());
                let lt0 =
                    u64::from(_mm256_movemask_epi8(_mm256_cmpeq_epi8(b0, v_lt)).cast_unsigned());
                let lt1 =
                    u64::from(_mm256_movemask_epi8(_mm256_cmpeq_epi8(b1, v_lt)).cast_unsigned());
                let lt = lt0 | (lt1 << 32);
                if lt != 0 {
                    self.lt_mask = lt;
                    self.gt_q_ready = false;
                    self.block_base = pos;
                    self.block_end = pos + 64;
                    return Some(pos + lt.trailing_zeros() as usize);
                }
                pos += 64;
            }
        }
        memchr::memchr(b'<', &self.bytes[pos..]).map(|rel| pos + rel)
    }

    #[cfg(any(
        all(target_arch = "x86_64", not(target_feature = "avx2")),
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[cfg_attr(not(target_arch = "wasm32"), inline)]
    fn scan_lt_simd(&mut self, mut pos: usize) -> Option<usize> {
        let len = self.bytes.len();
        while pos + 64 <= len {
            if self.load_block_simd(pos, true) {
                return Some(pos + self.lt_mask.trailing_zeros() as usize);
            }
            pos += 64;
        }
        memchr::memchr(b'<', &self.bytes[pos..]).map(|rel| pos + rel)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[cfg_attr(not(target_arch = "wasm32"), inline)]
    pub(crate) fn next_gt(&mut self, from: usize) -> Option<usize> {
        let len = self.bytes.len();
        if from >= len {
            return None;
        }
        #[cfg(any(
            all(target_arch = "aarch64", target_endian = "little"),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        ))]
        {
            if from < self.block_end && from >= self.block_base {
                let gq = self.ensure_gt_q_mask();
                let mut rem = gq >> (from - self.block_base);
                while rem != 0 {
                    let hit = from + rem.trailing_zeros() as usize;
                    if self.bytes[hit] == b'>' {
                        return Some(hit);
                    }
                    rem &= rem - 1;
                }
            }
        }
        memchr::memchr(b'>', &self.bytes[from..]).map(|rel| from + rel)
    }

    /// In-register 64-byte structural-mask tag-end scanner (`>` / `"` / `'`),
    /// resolving >95% of HTML tags without any `memchr`/`memchr3` calls.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[cfg_attr(not(target_arch = "wasm32"), inline)]
    pub(crate) fn scan_tag_end_fast(&mut self, start: usize) -> Option<(usize, bool)> {
        let bytes = self.bytes;
        let len = bytes.len();
        if start < len && bytes[start] == b'>' {
            return Some((start + 1, false));
        }
        #[cfg(any(
            all(target_arch = "aarch64", target_endian = "little"),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        ))]
        {
            let mut pos = start;
            while pos < len {
                if pos < self.block_base || pos >= self.block_end {
                    if pos + 64 <= len {
                        #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
                        self.load_block_simd(pos);
                        #[cfg(not(all(target_arch = "aarch64", target_endian = "little")))]
                        {
                            let _ = self.load_block_simd(pos, false);
                        }
                    } else {
                        return scan_tag_end(bytes, start);
                    }
                }
                let gq = self.ensure_gt_q_mask();
                let off = pos - self.block_base;
                let any = gq >> off;
                if any == 0 {
                    pos = self.block_end;
                    continue;
                }
                let hit = pos + any.trailing_zeros() as usize;
                let b = bytes[hit];
                if b == b'>' {
                    if hit > start && bytes[hit - 1] == b'/' {
                        return scan_tag_end_state_machine(bytes, start);
                    }
                    return Some((hit + 1, false));
                }
                let mut back = hit;
                while back > start && bytes[back - 1].is_ascii_whitespace() {
                    back -= 1;
                }
                if back > start && bytes[back - 1] == b'=' {
                    let mut tok = back - 1;
                    while tok > start
                        && !bytes[tok - 1].is_ascii_whitespace()
                        && bytes[tok - 1] != b'/'
                    {
                        if bytes[tok - 1] == b'='
                            || bytes[tok - 1] == b'"'
                            || bytes[tok - 1] == b'\''
                        {
                            return scan_tag_end_state_machine(bytes, start);
                        }
                        tok -= 1;
                    }
                    if tok == back - 1 {
                        return scan_tag_end_state_machine(bytes, start);
                    }
                    let q_next = hit + 1;
                    if q_next < self.block_end {
                        let mut rem_q = self.gt_q_mask >> (q_next - self.block_base);
                        let mut found_close = None;
                        while rem_q != 0 {
                            let cand = q_next + rem_q.trailing_zeros() as usize;
                            if bytes[cand] == b {
                                found_close = Some(cand + 1);
                                break;
                            }
                            rem_q &= rem_q - 1;
                        }
                        if let Some(next_p) = found_close {
                            pos = next_p;
                            continue;
                        }
                    }
                    let close_rel = memchr::memchr(b, &bytes[q_next..])?;
                    pos = q_next + close_rel + 1;
                } else {
                    pos = hit + 1;
                }
            }
            None
        }
        #[cfg(not(any(
            all(target_arch = "aarch64", target_endian = "little"),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        )))]
        {
            scan_tag_end(bytes, start)
        }
    }
}

/// Fast tag-name reader: stops in 1–4 byte checks for common HTML tags (`a`,
/// `p`, `td`, `tr`, `li`, `div`, `span`, `pre`) and packs into a lowercased
/// `u64` inline without a second pass.
#[inline]
pub(crate) fn read_tag_swar(bytes: &[u8], start: usize) -> (usize, u64) {
    let len = bytes.len();
    let mut j = start;
    let mut acc = 0u64;
    let mut shift = 0u32;
    while j < len {
        let b = bytes[j];
        if TAG_END_LUT[b as usize] != 0 {
            return (j, acc);
        }
        if shift < 64 {
            let lb = if b.is_ascii_uppercase() { b | 0x20 } else { b };
            acc |= u64::from(lb) << shift;
            shift += 8;
        } else {
            acc = 0;
        }
        j += 1;
    }
    (j, acc)
}

/// Compact L1-friendly NFA nesting stack: 64 inline `u64` frames + register-top
/// `cur_child`/`cur_desc` + cold overflow storage for depth > 64 or tag len > 8.
struct CompactNfaStack<'a> {
    tags: [u64; 64],
    child: [u64; 64],
    desc: [u64; 64],
    foreign: [bool; 64],
    len: usize,
    cur_child: u64,
    cur_desc: u64,
    cur_foreign: bool,
    long_tags: SmallVec<[(usize, &'a str); 4]>,
    overflow: Vec<NfaFrame<'a>>,
}

impl<'a> CompactNfaStack<'a> {
    #[inline]
    fn new() -> Self {
        Self {
            tags: [0u64; 64],
            child: [0u64; 64],
            desc: [0u64; 64],
            foreign: [false; 64],
            len: 0,
            cur_child: 0,
            cur_desc: 0,
            cur_foreign: false,
            long_tags: SmallVec::new(),
            overflow: Vec::new(),
        }
    }

    #[inline]
    fn depth(&self) -> usize {
        self.len + self.overflow.len()
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[inline]
    fn push(
        &mut self,
        tag_packed: u64,
        tag_raw: &'a str,
        next_child: u64,
        next_desc: u64,
        in_foreign: bool,
    ) {
        if self.len < 64 && self.overflow.is_empty() {
            let idx = self.len;
            self.tags[idx] = tag_packed;
            self.child[idx] = next_child;
            self.desc[idx] = next_desc;
            self.foreign[idx] = in_foreign;
            if tag_packed == 0 {
                self.long_tags.push((idx, tag_raw));
            }
            self.len = idx + 1;
        } else {
            self.overflow.push(NfaFrame {
                tag_packed,
                tag_raw,
                child_ready: next_child,
                desc_ready: next_desc,
                in_foreign,
            });
        }
        self.cur_child = next_child;
        self.cur_desc = next_desc;
        self.cur_foreign = in_foreign;
    }

    #[inline]
    fn pop_implicit(&mut self, new_packed: u64, new_raw: &str) {
        while !self.cur_foreign {
            let top_packed = if let Some(last) = self.overflow.last() {
                last.tag_packed
            } else if self.len > 0 {
                self.tags[self.len - 1]
            } else {
                return;
            };
            if !should_implicitly_close(top_packed, new_packed, new_raw) {
                return;
            }
            if self.overflow.pop().is_none() {
                self.len -= 1;
            }
            self.refresh_top();
        }
    }

    #[inline]
    fn refresh_top(&mut self) {
        if let Some(last) = self.overflow.last() {
            self.cur_child = last.child_ready;
            self.cur_desc = last.desc_ready;
            self.cur_foreign = last.in_foreign;
        } else if self.len > 0 {
            let idx = self.len - 1;
            self.cur_child = self.child[idx];
            self.cur_desc = self.desc[idx];
            self.cur_foreign = self.foreign[idx];
        } else {
            self.cur_child = 0;
            self.cur_desc = 0;
            self.cur_foreign = false;
        }
    }

    #[inline]
    fn pop_end(&mut self, packed: u64, raw_name: &str) {
        if self.overflow.is_empty() {
            if self.len == 0 {
                return;
            }
            let top = self.len - 1;
            if packed != 0 && self.tags[top] == packed {
                self.len = top;
                if top > 0 {
                    self.cur_child = self.child[top - 1];
                    self.cur_desc = self.desc[top - 1];
                    self.cur_foreign = self.foreign[top - 1];
                } else {
                    self.cur_child = 0;
                    self.cur_desc = 0;
                    self.cur_foreign = false;
                }
                return;
            }
            if packed != 0 {
                let mut k = top;
                while k > 0 {
                    k -= 1;
                    if self.tags[k] == packed {
                        self.len = k;
                        if !self.long_tags.is_empty() {
                            self.long_tags.retain(|entry| entry.0 < k);
                        }
                        self.refresh_top();
                        return;
                    }
                }
            } else if let Some(lt_pos) = self
                .long_tags
                .iter()
                .rposition(|&(_, s)| s.eq_ignore_ascii_case(raw_name))
            {
                let cut = self.long_tags[lt_pos].0;
                self.len = cut;
                self.long_tags.truncate(lt_pos);
                self.refresh_top();
            }
            return;
        }
        // Cold overflow path (depth > 64)
        if let Some(pos) = self.overflow.iter().rposition(|f| {
            (packed != 0 && f.tag_packed == packed)
                || (packed == 0 && f.tag_raw.eq_ignore_ascii_case(raw_name))
        }) {
            self.overflow.truncate(pos);
            self.refresh_top();
            return;
        }
        if packed != 0 {
            for k in (0..self.len).rev() {
                if self.tags[k] == packed {
                    self.overflow.clear();
                    self.len = k;
                    if !self.long_tags.is_empty() {
                        self.long_tags.retain(|entry| entry.0 < k);
                    }
                    self.refresh_top();
                    return;
                }
            }
        } else if let Some(lt_pos) = self
            .long_tags
            .iter()
            .rposition(|&(_, s)| s.eq_ignore_ascii_case(raw_name))
        {
            let cut = self.long_tags[lt_pos].0;
            self.overflow.clear();
            self.len = cut;
            self.long_tags.truncate(lt_pos);
            self.refresh_top();
        }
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
#[must_use]
pub fn count_nfa_total(nfa: &NfaProgram, html: &str) -> usize {
    count_nfa_inner(nfa, html, None)
}

/// Dedicated zero-callback, zero-allocation SIMD match-counting loop (64B NEON
/// `<` bitmask scanner, first-byte tag mask, inline single-attr check, stack-inline
/// frames/attrs).
pub fn count_nfa(nfa: &NfaProgram, html: &str, counts: &mut [usize]) {
    let _ = count_nfa_inner(nfa, html, Some(counts));
}

#[inline]
fn count_nfa_inner(nfa: &NfaProgram, html: &str, mut counts: Option<&mut [usize]>) -> usize {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut scanner = StructBlockScanner::new(bytes);
    let mut stack = CompactNfaStack::new();
    let mut raw_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
    let mut tag_buf = [0u8; 32];
    let needs_stack = nfa.needs_stack;
    let track_depth = nfa.start_root_mask != 0 || nfa.root_check_mask != 0;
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
            } else if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            if stack.is_empty() {
                if let Some(gt) = scanner.next_gt(name_start) {
                    i = gt + 1;
                } else {
                    break;
                }
                continue;
            }
            let (j, end_packed) = read_tag_swar(bytes, name_start);
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt) = scanner.next_gt(j) {
                gt + 1
            } else {
                break;
            };
            if j > name_start {
                stack.pop_end(end_packed, &html[name_start..j]);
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
        let (j, packed) = read_tag_swar(bytes, name_start);
        let raw_name = &html[name_start..j];
        let first_bit = 1u32 << (lb - b'a');
        if !stack.is_empty() {
            stack.pop_implicit(packed, raw_name);
        }

        // Ultra-fast skip when first byte cannot start any watched tag!
        if (tag_first_mask & first_bit) == 0 {
            let Some((tag_end, self_closing)) = scanner.scan_tag_end_fast(j) else {
                break;
            };
            let parent_in_foreign = stack.cur_foreign;
            let void_or_self =
                is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
            if !void_or_self {
                let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                if (needs_stack && (track_depth || !stack.is_empty()))
                    || parent_in_foreign
                    || child_foreign
                {
                    let parent_desc = stack.cur_desc;
                    stack.push(packed, raw_name, 0, parent_desc, child_foreign);
                }
                if !parent_in_foreign
                    && (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0
                    && is_rawtext_packed(packed, raw_name)
                {
                    i = find_rawtext_close(html, tag_end, raw_name);
                    continue;
                }
            }
            i = tag_end;
            continue;
        }

        let depth = stack.depth() + 1;
        let parent_child = stack.cur_child;
        let parent_desc = stack.cur_desc;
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
            let Some((te, sc)) = scanner.scan_tag_end_fast(j) else {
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
            if counts.is_none() && hits.is_power_of_two() {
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
                    total += 1;
                    if let Some(slot) = counts.as_deref_mut().and_then(|c| c.get_mut(rule_idx)) {
                        *slot += 1;
                    }
                }
            }
        }

        let parent_in_foreign = stack.cur_foreign;
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        if !void_or_self {
            let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            if needs_stack || parent_in_foreign || child_foreign {
                let next_child = (matched & nfa.child_trans_mask) << 1;
                let next_desc = parent_desc | ((matched & nfa.desc_trans_mask) << 1);
                if track_depth
                    || !stack.is_empty()
                    || next_child != 0
                    || next_desc != 0
                    || parent_in_foreign
                    || child_foreign
                {
                    stack.push(packed, raw_name, next_child, next_desc, child_foreign);
                }
            }
            if !parent_in_foreign
                && (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0
                && is_rawtext_packed(packed, raw_name)
            {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
    total
}

/// Dedicated zero-allocation borrowed streaming scan via the NFA.
/// Uses 64B NEON 4-mask structural scanner, SWAR tag loader, compact `[u64; 64]`
/// stack, `FastAttrCheck` prefilter, and single-pass hit metadata extraction.
pub fn scan_nfa_ref(nfa: &NfaProgram, html: &str, mut on_match: impl FnMut(StreamMatchRef<'_>)) {
    scan_nfa_ref_dyn(nfa, html, &mut on_match);
}

fn scan_nfa_ref_dyn<'a>(
    nfa: &NfaProgram,
    html: &'a str,
    on_match: &mut dyn FnMut(StreamMatchRef<'_>),
) {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut scanner = StructBlockScanner::new(bytes);
    let mut stack = CompactNfaStack::new();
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
            } else if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            let (j, end_packed) = read_tag_swar(bytes, name_start);
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt) = scanner.next_gt(j) {
                gt + 1
            } else {
                break;
            };
            if j > name_start && !stack.is_empty() {
                stack.pop_end(end_packed, &html[name_start..j]);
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
        let (j, packed) = read_tag_swar(bytes, name_start);
        let raw_name = &html[name_start..j];
        let first_bit = 1u32 << (lb - b'a');
        if !stack.is_empty() {
            stack.pop_implicit(packed, raw_name);
        }

        if (tag_first_mask & first_bit) == 0 {
            let Some((tag_end, self_closing)) = scanner.scan_tag_end_fast(j) else {
                break;
            };
            let parent_in_foreign = stack.cur_foreign;
            let void_or_self =
                is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
            if !void_or_self {
                let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                let parent_desc = stack.cur_desc;
                stack.push(packed, raw_name, 0, parent_desc, child_foreign);
                if !parent_in_foreign
                    && (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0
                    && is_rawtext_packed(packed, raw_name)
                {
                    i = find_rawtext_close(html, tag_end, raw_name);
                    continue;
                }
            }
            i = tag_end;
            continue;
        }

        let depth = stack.depth() + 1;
        let parent_child = stack.cur_child;
        let parent_desc = stack.cur_desc;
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
        let mut parsed_attrs = false;

        let (tag_end, self_closing, matched) = if attr_check == 0 {
            let Some((te, sc)) = scanner.scan_tag_end_fast(j) else {
                break;
            };
            (te, sc, filtered)
        } else if attr_check.is_power_of_two()
            && matches!(
                nfa.states[attr_check.trailing_zeros() as usize].fast_attr,
                FastAttrCheck::SingleClass(_)
            )
        {
            let bit_idx = attr_check.trailing_zeros() as usize;
            let FastAttrCheck::SingleClass(ref want_cls) = nfa.states[bit_idx].fast_attr else {
                unreachable!()
            };
            let Some((te, sc, ok)) = scan_tag_check_class(html, j, want_cls) else {
                break;
            };
            let m = if ok { filtered } else { filtered & !attr_check };
            (te, sc, m)
        } else {
            let Some((te, sc)) = scan_tag_and_attrs(html, j, &mut raw_attrs) else {
                break;
            };
            parsed_attrs = true;
            let m = if raw_attrs.is_empty() {
                filtered & !nfa.attr_check_mask
            } else {
                nfa.evaluate_candidates(filtered, depth, &raw_attrs)
            };
            (te, sc, m)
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

            if !parsed_attrs {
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
            classes_buf.clear();
            let mut id: Option<&'a str> = None;
            let mut needs_decode = false;
            for &(ks, vs) in &raw_attrs {
                if ks.bytes().any(|b| b.is_ascii_uppercase())
                    || memchr::memchr(b'&', vs.as_bytes()).is_some()
                {
                    needs_decode = true;
                    break;
                }
                if ks == "id" && id.is_none() {
                    id = Some(vs);
                } else if ks == "class" {
                    classes_buf.extend(vs.split_ascii_whitespace());
                }
            }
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
                let mut slow_id: Option<&str> = None;
                for (k, v) in &decoded_slices {
                    let ks = k.as_str(&entity_scratch);
                    let vs = v.as_str(&entity_scratch);
                    if ks == "id" && slow_id.is_none() {
                        slow_id = Some(vs);
                    } else if ks == "class" {
                        slow_classes.extend(vs.split_ascii_whitespace());
                    }
                    slow_refs.push((ks, vs));
                }
                for &rule_index in &matched_rules {
                    on_match(StreamMatchRef {
                        rule_index,
                        tag: tag_lower.as_ref(),
                        id: slow_id,
                        classes: &slow_classes,
                        attrs: &slow_refs,
                        depth,
                    });
                }
            } else {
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

        let parent_in_foreign = stack.cur_foreign;
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        if !void_or_self {
            let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            let next_child = (matched & nfa.child_trans_mask) << 1;
            let next_desc = parent_desc | ((matched & nfa.desc_trans_mask) << 1);
            stack.push(packed, raw_name, next_child, next_desc, child_foreign);
            if !parent_in_foreign
                && (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0
                && is_rawtext_packed(packed, raw_name)
            {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
}

/// Compact flat-SoA batch of NFA streaming hits storing `(rule_index, tag_start, tag_end)`
/// byte offsets into the input HTML without per-hit `SmallVec`/`String` materialization.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StreamMatchBatch {
    /// Matched rule index for each hit.
    pub rule_indices: Vec<u32>,
    /// Start byte offset of `<tag...>` in the source HTML.
    pub tag_starts: Vec<u32>,
    /// Exclusive end byte offset (one past `>`) in the source HTML.
    pub tag_ends: Vec<u32>,
}

impl StreamMatchBatch {
    /// Clears all stored hits while retaining allocated capacity.
    #[inline]
    pub fn clear(&mut self) {
        self.rule_indices.clear();
        self.tag_starts.clear();
        self.tag_ends.clear();
    }

    /// Number of recorded hits.
    #[inline]
    #[must_use]
    pub fn len(&self) -> usize {
        self.rule_indices.len()
    }

    /// Returns `true` when no hits have been recorded.
    #[inline]
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rule_indices.is_empty()
    }

    #[inline]
    fn push(&mut self, rule_index: usize, tag_start: usize, tag_end: usize) {
        self.rule_indices.push(rule_index as u32);
        self.tag_starts.push(tag_start as u32);
        self.tag_ends.push(tag_end as u32);
    }
}

/// Zero-allocation-per-hit NFA scan writing matched `(rule_index, tag_start, tag_end)`
/// tuples into a reusable [`StreamMatchBatch`] with active-transition stack skipping.
pub fn scan_nfa_batch(nfa: &NfaProgram, html: &str, out: &mut StreamMatchBatch) {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut scanner = StructBlockScanner::new(bytes);
    let mut stack = CompactNfaStack::new();
    let mut raw_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
    let mut tag_buf = [0u8; 32];
    let needs_stack = nfa.needs_stack;
    let track_depth = nfa.start_root_mask != 0 || nfa.root_check_mask != 0;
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
            } else if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'?' {
            if let Some(gt) = scanner.next_gt(lt + 2) {
                i = gt + 1;
            } else {
                break;
            }
            continue;
        }

        if next == b'/' {
            let name_start = lt + 2;
            if stack.is_empty() {
                if let Some(gt) = scanner.next_gt(name_start) {
                    i = gt + 1;
                } else {
                    break;
                }
                continue;
            }
            let (j, end_packed) = read_tag_swar(bytes, name_start);
            let tag_end = if j < len && bytes[j] == b'>' {
                j + 1
            } else if let Some(gt) = scanner.next_gt(j) {
                gt + 1
            } else {
                break;
            };
            if j > name_start {
                stack.pop_end(end_packed, &html[name_start..j]);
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
        let (j, packed) = read_tag_swar(bytes, name_start);
        let raw_name = &html[name_start..j];
        let first_bit = 1u32 << (lb - b'a');
        if !stack.is_empty() {
            stack.pop_implicit(packed, raw_name);
        }

        if (tag_first_mask & first_bit) == 0 {
            let Some((tag_end, self_closing)) = scanner.scan_tag_end_fast(j) else {
                break;
            };
            let parent_in_foreign = stack.cur_foreign;
            let void_or_self =
                is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
            if !void_or_self {
                let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
                if (needs_stack && (track_depth || !stack.is_empty()))
                    || parent_in_foreign
                    || child_foreign
                {
                    let parent_desc = stack.cur_desc;
                    stack.push(packed, raw_name, 0, parent_desc, child_foreign);
                }
                if !parent_in_foreign
                    && (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0
                    && is_rawtext_packed(packed, raw_name)
                {
                    i = find_rawtext_close(html, tag_end, raw_name);
                    continue;
                }
            }
            i = tag_end;
            continue;
        }

        let depth = stack.depth() + 1;
        let parent_child = stack.cur_child;
        let parent_desc = stack.cur_desc;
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
            let Some((te, sc)) = scanner.scan_tag_end_fast(j) else {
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
                out.push(rule_idx, lt, tag_end);
            }
        }

        let parent_in_foreign = stack.cur_foreign;
        let void_or_self =
            is_effective_void_or_self_closing(packed, self_closing, parent_in_foreign);
        if !void_or_self {
            let child_foreign = next_foreign_state(parent_in_foreign, packed, raw_name);
            if needs_stack || parent_in_foreign || child_foreign {
                let next_child = (matched & nfa.child_trans_mask) << 1;
                let next_desc = parent_desc | ((matched & nfa.desc_trans_mask) << 1);
                if track_depth
                    || !stack.is_empty()
                    || next_child != 0
                    || next_desc != 0
                    || parent_in_foreign
                    || child_foreign
                {
                    stack.push(packed, raw_name, next_child, next_desc, child_foreign);
                }
            }
            if !parent_in_foreign
                && (RAWTEXT_FIRST_BYTE_MASK & first_bit) != 0
                && is_rawtext_packed(packed, raw_name)
            {
                i = find_rawtext_close(html, tag_end, raw_name);
                continue;
            }
        }

        i = tag_end;
    }
}

/// Fast owned `StreamMatch` scan via the NFA (only allocates `String`/`Vec` on
/// actual hits, never on non-matching elements!).
pub fn scan_nfa_owned(nfa: &NfaProgram, html: &str, mut on_match: impl FnMut(StreamMatch)) {
    scan_nfa_ref(nfa, html, |m| {
        on_match(m.to_owned_match());
    });
}

#[must_use]
pub fn parse_raw_attrs_owned(attr_region: &str) -> Vec<(String, String)> {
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

/// Stream escaped attribute value directly into `out` without allocating an
/// intermediate `String`.
#[inline]
pub fn write_escaped_attr_value(out: &mut String, val: &str) {
    let bytes = val.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc = match b {
            b'&' => "&amp;",
            b'"' => "&quot;",
            _ => continue,
        };
        if i > start {
            out.push_str(&val[start..i]);
        }
        out.push_str(esc);
        start = i + 1;
    }
    if start < val.len() {
        out.push_str(&val[start..]);
    }
}

/// Stream escaped attribute value directly into a byte buffer without allocating.
#[inline]
pub(crate) fn write_escaped_attr_value_bytes(out: &mut Vec<u8>, val: &str) {
    let bytes = val.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: &[u8] = match b {
            b'&' => b"&amp;",
            b'"' => b"&quot;",
            _ => continue,
        };
        if i > start {
            out.extend_from_slice(&bytes[start..i]);
        }
        out.extend_from_slice(esc);
        start = i + 1;
    }
    if start < bytes.len() {
        out.extend_from_slice(&bytes[start..]);
    }
}

/// Zero-alloc start-tag serializer writing directly into a `&mut Vec<u8>` output buffer.
pub(crate) fn write_start_tag_bytes(
    out: &mut Vec<u8>,
    tag_name: &str,
    attrs: &[(Cow<'_, str>, Cow<'_, str>)],
    self_closing: bool,
) {
    out.push(b'<');
    out.extend_from_slice(tag_name.as_bytes());
    for (k, v) in attrs {
        out.push(b' ');
        out.extend_from_slice(k.as_bytes());
        out.extend_from_slice(b"=\"");
        write_escaped_attr_value_bytes(out, v.as_ref());
        out.push(b'"');
    }
    if self_closing {
        out.extend_from_slice(b" />");
    } else {
        out.push(b'>');
    }
}

pub(crate) fn apply_class_add_cow<'a>(
    attrs: &mut SmallVec<[(Cow<'a, str>, Cow<'a, str>); 16]>,
    cls: &'a str,
) {
    if let Some((_, val)) = attrs.iter_mut().find(|(k, _)| k.as_ref() == "class") {
        if !val.split_ascii_whitespace().any(|t| t == cls) {
            let owned = val.to_mut();
            if !owned.is_empty() {
                owned.push(' ');
            }
            owned.push_str(cls);
        }
    } else {
        attrs.push((Cow::Borrowed("class"), Cow::Borrowed(cls)));
    }
}

pub(crate) fn apply_class_remove_cow<'a>(
    attrs: &mut SmallVec<[(Cow<'a, str>, Cow<'a, str>); 16]>,
    cls: &str,
) {
    if let Some(pos) = attrs.iter().position(|(k, _)| k.as_ref() == "class") {
        let mut rebuilt = String::new();
        for tok in attrs[pos].1.split_ascii_whitespace() {
            if tok != cls {
                if !rebuilt.is_empty() {
                    rebuilt.push(' ');
                }
                rebuilt.push_str(tok);
            }
        }
        if rebuilt.is_empty() {
            attrs.remove(pos);
        } else {
            attrs[pos].1 = Cow::Owned(rebuilt);
        }
    }
}

pub fn write_start_tag(
    out: &mut String,
    tag_name: &str,
    attrs: &[(String, String)],
    self_closing: bool,
) {
    out.push('<');
    out.push_str(tag_name);
    for (k, v) in attrs {
        out.push(' ');
        out.push_str(k);
        out.push_str("=\"");
        write_escaped_attr_value(out, v);
        out.push('"');
    }
    if self_closing {
        out.push_str(" />");
    } else {
        out.push('>');
    }
}

pub fn apply_class_add(attrs: &mut Vec<(String, String)>, cls: &str) {
    if let Some((_, val)) = attrs.iter_mut().find(|(k, _)| k == "class") {
        if !val.split_ascii_whitespace().any(|t| t == cls) {
            if !val.is_empty() {
                val.push(' ');
            }
            val.push_str(cls);
        }
    } else {
        attrs.push(("class".to_owned(), cls.to_owned()));
    }
}

pub fn apply_class_remove(attrs: &mut Vec<(String, String)>, cls: &str) {
    if let Some(pos) = attrs.iter().position(|(k, _)| k == "class") {
        let filtered: Vec<&str> = attrs[pos]
            .1
            .split_ascii_whitespace()
            .filter(|&t| t != cls)
            .collect();
        if filtered.is_empty() {
            attrs.remove(pos);
        } else {
            attrs[pos].1 = filtered.join(" ");
        }
    }
}

/// Zero-copy `&[u8]` single-pass NFA rewriter with `StructBlockScanner` SIMD
/// scanning, foreign `/>` handling, and EOF `pending_appends` flushing.
#[must_use]
pub fn rewrite_nfa_single_pass(nfa: &NfaProgram, actions: &[RewriteAction], html: &str) -> String {
    let mut out = String::with_capacity(html.len() + 64);
    let mut flush_pos = 0usize;
    let mut skip_until_depth: Option<usize> = None;
    let mut pending_appends: Vec<(usize, String)> = Vec::new();

    scan_nfa(nfa, html, |ev| match ev {
        ScanTagEvent::Start {
            tag_start,
            tag_end,
            tag_lower,
            attr_region,
            self_closing,
            void_or_self,
            depth,
            matched_rules,
        } => {
            if skip_until_depth.is_some() || matched_rules.is_empty() {
                return;
            }
            let prev_depth = depth - 1;
            let mut remove_el = false;
            let mut needs_attr_rewrite = false;
            let mut prepends: Vec<&str> = Vec::new();
            let mut appends: Vec<&str> = Vec::new();

            for &rule_idx in matched_rules {
                match &actions[rule_idx] {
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
                out.push_str(&html[flush_pos..tag_start]);
                flush_pos = tag_end;
                if !void_or_self {
                    skip_until_depth = Some(prev_depth);
                }
                return;
            }

            if needs_attr_rewrite || !prepends.is_empty() {
                out.push_str(&html[flush_pos..tag_start]);
                if needs_attr_rewrite {
                    let mut attrs = parse_raw_attrs_owned(attr_region);
                    for &rule_idx in matched_rules {
                        match &actions[rule_idx] {
                            RewriteAction::AddClass(cls) => apply_class_add(&mut attrs, cls),
                            RewriteAction::RemoveClass(cls) => apply_class_remove(&mut attrs, cls),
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
                    write_start_tag(&mut out, tag_lower, &attrs, self_closing);
                } else {
                    out.push_str(&html[tag_start..tag_end]);
                }
                for snippet in prepends {
                    out.push_str(snippet);
                }
                flush_pos = tag_end;
            }

            if !void_or_self && !appends.is_empty() {
                pending_appends.push((prev_depth, appends.concat()));
            }
        }
        ScanTagEvent::End {
            tag_start,
            tag_end,
            new_depth,
        } => {
            if let Some(skip_depth) = skip_until_depth {
                if new_depth > skip_depth {
                    return;
                }
                skip_until_depth = None;
                if new_depth == skip_depth {
                    flush_pos = tag_end;
                    return;
                }
                // `new_depth < skip_depth`: this end tag closed an ancestor of
                // the removed element, so preserve the ancestor's end tag and
                // flush any ancestor `pending_appends` before it.
                flush_pos = tag_start;
            }
            if pending_appends.last().is_some_and(|&(d, _)| d >= new_depth) {
                out.push_str(&html[flush_pos..tag_start]);
                while pending_appends.last().is_some_and(|&(d, _)| d >= new_depth) {
                    if let Some((_, snippet)) = pending_appends.pop() {
                        out.push_str(&snippet);
                    }
                }
                flush_pos = tag_start;
            }
        }
    });

    if skip_until_depth.is_none() && flush_pos < html.len() {
        out.push_str(&html[flush_pos..]);
    }
    let limit_depth = skip_until_depth.unwrap_or(usize::MAX);
    while let Some((d, snippet)) = pending_appends.pop() {
        if d < limit_depth {
            out.push_str(&snippet);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_tag_end_handles_unquoted_equals_quote_before_gt() {
        let html = r#"<div data-x=a="b>c"><span>hi</span></div>"#;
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
                let mut scanner = StructBlockScanner::new(&buf);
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
    fn nfa_ignores_html_self_closing_div_and_honors_foreign_svg_and_math() {
        let html = concat!(
            r#"<div /><span class="child-of-div">ok</span></div>"#,
            r#"<svg><path d="M0 0" /><rect class="in-svg" /><foreignObject><div /><em class="in-fo">x</em></div></foreignObject></svg>"#,
            r#"<svg /><b class="after-svg">after</b>"#,
            r#"<math><mspace /><mi class="in-math">x</mi></math>"#
        );
        let selectors = [
            "div > span.child-of-div",
            "svg > rect.in-svg",
            "path > rect.in-svg",
            "foreignobject > div > em.in-fo",
            "svg > b.after-svg",
            "math > mi.in-math",
            "mspace > mi.in-math",
        ];
        let compiled: Vec<_> = selectors
            .iter()
            .map(|s| CompiledStreamSelector::compile(s).unwrap())
            .collect();
        let nfa = NfaProgram::try_compile(&compiled).unwrap();
        let mut counts = vec![0usize; selectors.len()];
        count_nfa(&nfa, html, &mut counts);
        assert_eq!(counts, vec![1, 1, 0, 1, 0, 1, 0]);

        let mut scan_counts = vec![0usize; selectors.len()];
        scan_nfa(&nfa, html, |ev| {
            if let ScanTagEvent::Start { matched_rules, .. } = ev {
                for &r in matched_rules {
                    scan_counts[r] += 1;
                }
            }
        });
        assert_eq!(scan_counts, vec![1, 1, 0, 1, 0, 1, 0]);
    }

    #[test]
    fn rewrite_nfa_flushes_pending_appends_at_eof_and_on_implicit_close() {
        let selectors = [
            CompiledStreamSelector::compile("main").unwrap(),
            CompiledStreamSelector::compile("p").unwrap(),
        ];
        let nfa = NfaProgram::try_compile(&selectors).unwrap();
        let actions = [
            RewriteAction::AppendInner("[MAIN]".to_owned()),
            RewriteAction::AppendInner("[P]".to_owned()),
        ];
        let out = rewrite_nfa_single_pass(&nfa, &actions, "<main><p>hello<p>world");
        assert_eq!(out, "<main><p>hello[P]<p>world[P][MAIN]");
    }

    #[test]
    fn count_nfa_and_batch_pop_foreign_svg_even_when_selector_has_no_combinators() {
        let html = concat!(
            r#"<svg><path /><title><span class="hit">in-svg-title</span></title></svg>"#,
            r#"<script>const fake = '<span class="hit">ignored</span>';</script>"#,
            r#"<span class="hit">real</span>"#
        );
        let compiled = [CompiledStreamSelector::compile("span.hit").unwrap()];
        let nfa = NfaProgram::try_compile(&compiled).unwrap();
        assert!(!nfa.needs_stack);
        assert_eq!(count_nfa_total(&nfa, html), 2);

        let mut counts = [0usize; 1];
        count_nfa(&nfa, html, &mut counts);
        assert_eq!(counts[0], 2);

        let mut batch = StreamMatchBatch::default();
        scan_nfa_batch(&nfa, html, &mut batch);
        assert_eq!(batch.len(), 2);
    }

    #[test]
    fn rewrite_nfa_preserves_ancestor_end_tag_and_append_when_closing_unclosed_removed_child() {
        let selectors = [
            CompiledStreamSelector::compile("div.outer").unwrap(),
            CompiledStreamSelector::compile("span.ad").unwrap(),
        ];
        let nfa = NfaProgram::try_compile(&selectors).unwrap();
        let actions = [
            RewriteAction::AppendInner("[OUTER]".to_owned()),
            RewriteAction::RemoveElement,
        ];
        let out = rewrite_nfa_single_pass(
            &nfa,
            &actions,
            r#"<div class="outer"><span class="ad">removed</div>"#,
        );
        assert_eq!(out, r#"<div class="outer">[OUTER]</div>"#);
    }

    #[test]
    fn nfa_helpers_batch_owned_ref_and_count_work() {
        let mut s = String::new();
        write_escaped_attr_value(&mut s, r#"a&b"c<d>e"#);
        assert_ne!(s, "");

        let attrs = parse_raw_attrs_owned(r#" id="x" class="a b" disabled data-v='1' "#);
        assert_eq!(attrs.len(), 4);
        let mut attrs_mut = attrs;
        apply_class_add(&mut attrs_mut, "c");
        apply_class_add(&mut attrs_mut, "a");
        apply_class_remove(&mut attrs_mut, "b");
        apply_class_remove(&mut attrs_mut, "nonexistent");

        let mut tag_out = String::new();
        write_start_tag(&mut tag_out, "div", &attrs_mut, false);
        assert!(tag_out.starts_with("<div "));
        assert!(tag_out.ends_with('>'));

        let rules = [
            CompiledStreamSelector::compile("div > span.hit").unwrap(),
            CompiledStreamSelector::compile("p#main").unwrap(),
            CompiledStreamSelector::compile("ul li").unwrap(),
        ];
        let nfa = NfaProgram::try_compile(&rules).expect("compile");
        let html = r#"<!DOCTYPE html><!-- c --><style>div>span.hit{}</style><script>var x="<p id='main'>";</script><div><span class="hit">ok</span></div><p id="main">hi</p><ul><li>1<li>2</ul>"#;

        assert_eq!(count_nfa_total(&nfa, html), 4);
        let mut counts = vec![0usize; rules.len()];
        count_nfa(&nfa, html, &mut counts);
        assert_eq!(counts, vec![1, 1, 2]);

        let mut ref_hits = 0usize;
        scan_nfa_ref(&nfa, html, |_m| ref_hits += 1);
        assert_eq!(ref_hits, 4);

        let mut owned_hits = 0usize;
        scan_nfa_owned(&nfa, html, |_m| owned_hits += 1);
        assert_eq!(owned_hits, 4);

        let mut batch = StreamMatchBatch::default();
        assert!(batch.is_empty());
        assert_eq!(batch.len(), 0);
        scan_nfa_batch(&nfa, html, &mut batch);
        assert_eq!(batch.len(), 4);
        assert!(!batch.is_empty());
        batch.clear();
        assert!(batch.is_empty());

        // Exercise attr operators (exists, =, ~=, |=, ^=, $=, *=, case-insensitive),
        // implicit close (blockquote, th, td, tr, option, optgroup), deep stack overflow,
        // long tags, entities, and all RewriteAction variants.
        let ext_rules = [
            CompiledStreamSelector::compile(":root").unwrap(),
            CompiledStreamSelector::compile("*").unwrap(),
            CompiledStreamSelector::compile("a[href]").unwrap(),
            CompiledStreamSelector::compile(r#"div[data-t~="beta" i]"#).unwrap(),
            CompiledStreamSelector::compile(r#"p[lang|="en" i]"#).unwrap(),
            CompiledStreamSelector::compile(r#"span[data-v^="Pre" i]"#).unwrap(),
            CompiledStreamSelector::compile(r#"span[data-v$="Suf" i]"#).unwrap(),
            CompiledStreamSelector::compile(r#"span[data-v*="Mid" i]"#).unwrap(),
            CompiledStreamSelector::compile("section p").unwrap(),
            CompiledStreamSelector::compile("custom-long-tag-name > b").unwrap(),
        ];
        let ext_nfa = NfaProgram::try_compile(&ext_rules).expect("ext nfa");
        let mut ext_html = String::from(
            r#"<!DOCTYPE html><!--> <!---> <?pi x?><html><body><section><div data-t="Alpha BETA" data-unq=u1 data-sq='a&amp;b&lt;c&gt;d&quot;e&apos;f' boolattr><a href="https://x.test">L</a><p lang="en-US"><span data-v="PreMidSuf">S</span></p></div><custom-long-tag-name><b>B</b></custom-long-tag-name><p>a<blockquote>b</blockquote><table><tr><td>1<th>2<tr><td>3</table><select><optgroup><option>1<option>2</select></section>"#,
        );
        for _ in 0..68 {
            ext_html.push_str("<div>");
        }
        ext_html.push_str("<section><article><p>deep</section>");
        for _ in 0..68 {
            ext_html.push_str("</div>");
        }
        ext_html.push_str("<> </> <1bad> <span unclosed");
        let mut ext_counts = vec![0usize; ext_rules.len()];
        count_nfa(&ext_nfa, &ext_html, &mut ext_counts);
        assert!(ext_counts[2] >= 1);
        assert!(ext_counts[9] >= 1);
        let mut ref_c = 0usize;
        scan_nfa_ref(&ext_nfa, &ext_html, |m| {
            ref_c += 1;
            let _ = m.to_owned_match();
        });
        assert!(ref_c > 0);
        let mut own_c = 0usize;
        scan_nfa_owned(&ext_nfa, &ext_html, |_| own_c += 1);
        assert_eq!(own_c, ref_c);

        // Rewrite with PrependInner, RemoveClass, SetAttr overwrite, RemoveAttr
        let rw_sels = [
            CompiledStreamSelector::compile("div.keep").unwrap(),
            CompiledStreamSelector::compile("div.keep").unwrap(),
            CompiledStreamSelector::compile("div.keep").unwrap(),
            CompiledStreamSelector::compile("div.keep").unwrap(),
            CompiledStreamSelector::compile("div.keep").unwrap(),
        ];
        let rw_nfa = NfaProgram::try_compile(&rw_sels).unwrap();
        let rw_acts = [
            RewriteAction::PrependInner("[PRE]".to_owned()),
            RewriteAction::RemoveClass("old".to_owned()),
            RewriteAction::SetAttr("data-k".to_owned(), "a&b<c>\"d'".to_owned()),
            RewriteAction::SetAttr("data-new".to_owned(), "v2".to_owned()),
            RewriteAction::RemoveAttr("boolattr".to_owned()),
        ];
        let out = rewrite_nfa_single_pass(
            &rw_nfa,
            &rw_acts,
            r#"<div class="keep old" DATA-K="v1" boolattr>body</div>"#,
        );
        assert!(out.contains("[PRE]"));
        assert!(!out.contains("boolattr"));
        assert!(out.contains("&amp;"));

        // Cover scan_tag_check_class, scan_tag_check_attr_exists, CompactNfaStack long_tags pop_end,
        // wildcard rules, rawtext/comment/CDATA/PI/plaintext across all NFA entry points.
        let adv_html = concat!(
            "<div class='a&amp;b hit'>e</div><div class=hit>u</div><div class=\"\">empty</div>",
            "<!DOCTYPE html><!--><!---><!-- c --!><!----!><?pi?><![CDATA[x]]>",
            "<script>var a='<div class=\"hit\">';</script>",
            "<style>.hit{}</style><textarea><div class=\"hit\"></div></textarea>",
            "<title><div class=\"hit\"></div></title>",
            "<p>a<blockquote><p>b<fieldset><figcaption>c</figcaption></fieldset></blockquote>",
            "<dl><dt>k<dd>v</dl><svg><p class=\"hit\">in-svg</p></svg>",
            "<custom-very-long-element-name class=\"hit\" data-k=\"alpha beta\" data-d=\"en-US\" data-s=\"Hello World\" data-e=\"a&nbsp;&#x21;&#65;&unknown;\">",
            "012345678901234567890123456789012345678901234567890123456789",
            "<div class=\"hit\" a='1' b=2 c / ><a href=\"/1\" class=\"cls\">ok</a><a href=\"/2\">2</a>",
            "</custom-very-long-element-name>",
            "<span class=\"only\"></span><plaintext><div class=\"hit\">plain</div>",
        );
        let cls_only = [CompiledStreamSelector::compile(".hit").unwrap()];
        let nfa_cls = NfaProgram::try_compile(&cls_only).unwrap();
        let mut c_cls = [0usize; 1];
        count_nfa(&nfa_cls, adv_html, &mut c_cls);
        assert!(c_cls[0] >= 5);
        let mut r_cls = 0usize;
        scan_nfa_ref(&nfa_cls, adv_html, |_| r_cls += 1);
        assert_eq!(r_cls, c_cls[0]);
        let mut b_cls = StreamMatchBatch::default();
        scan_nfa_batch(&nfa_cls, adv_html, &mut b_cls);
        assert_eq!(b_cls.len(), c_cls[0]);
        let mut o_cls = 0usize;
        scan_nfa_owned(&nfa_cls, adv_html, |_| o_cls += 1);
        assert_eq!(o_cls, c_cls[0]);

        let ah = [CompiledStreamSelector::compile("a[href]").unwrap()];
        let nfa_ah = NfaProgram::try_compile(&ah).unwrap();
        let mut c_ah = [0usize; 1];
        count_nfa(&nfa_ah, adv_html, &mut c_ah);
        assert_eq!(c_ah[0], 2);
        let mut b_ah = StreamMatchBatch::default();
        scan_nfa_batch(&nfa_ah, adv_html, &mut b_ah);
        assert_eq!(b_ah.len(), 2);
        let mut r_ah = 0usize;
        scan_nfa_ref(&nfa_ah, adv_html, |_| r_ah += 1);
        assert_eq!(r_ah, 2);

        let long_comb =
            [
                CompiledStreamSelector::compile("section > custom-very-long-element-name > p")
                    .unwrap(),
            ];
        let nfa_long = NfaProgram::try_compile(&long_comb).unwrap();
        let long_doc = "<section><custom-very-long-element-name><p>1</p><custom-second-very-long-name><p>2</p></section><custom-very-long-element-name><p>3</p></custom-very-long-element-name>";
        let mut lc = [0usize; 1];
        count_nfa(&nfa_long, long_doc, &mut lc);
        assert_eq!(lc[0], 1);
        let mut lb = StreamMatchBatch::default();
        scan_nfa_batch(&nfa_long, long_doc, &mut lb);
        assert_eq!(lb.len(), 1);
        let mut lr = 0usize;
        scan_nfa_ref(&nfa_long, long_doc, |_| lr += 1);
        assert_eq!(lr, 1);

        let drop_cls_sels = [CompiledStreamSelector::compile("span.only").unwrap()];
        let drop_cls_nfa = NfaProgram::try_compile(&drop_cls_sels).unwrap();
        let rc_out = rewrite_nfa_single_pass(
            &drop_cls_nfa,
            &[RewriteAction::RemoveClass("only".to_owned())],
            r#"<span class="only">x</span><span class="only keep1 keep2">y</span>"#,
        );
        assert!(rc_out.contains("<span>x</span>"));
        assert!(rc_out.contains(r#"class="keep1 keep2""#));

        let small_tag_sels: Vec<_> = [
            "div, .dup",
            "span",
            "p",
            "a",
            "ul",
            "li",
            "em",
            "b",
            "i",
            "section > p",
            "custom-very-long-outer > p",
        ]
        .iter()
        .map(|s| CompiledStreamSelector::compile(s).unwrap())
        .collect();
        let nfa_st = NfaProgram::try_compile(&small_tag_sels).unwrap();
        let mut big_nfa_html =
            String::from("<!-- 012345678901234567890123456789012345678901234567890123456789 -->");
        big_nfa_html.push_str(
            r#"<div class="dup" data-long="01234567890123456789012345678901234567890123456789" data-utf="café&#x41;naïve" disabled><p>a<thead><tr><th>1<tbody><tr><td>2<tfoot><tr><td>3</table><p>b<fieldset><figcaption>c</figcaption></fieldset></div>"#,
        );
        big_nfa_html.push_str("<custom-very-long-outer>");
        for _ in 0..70 {
            big_nfa_html.push_str("<section>");
        }
        big_nfa_html.push_str("<p>inside</p></custom-very-long-outer>");
        big_nfa_html.push_str("<section><custom-very-long-inner>");
        for _ in 0..70 {
            big_nfa_html.push_str("<div>");
        }
        big_nfa_html.push_str("<p>deep2</p></section><div / ><span a=1 b=2");
        let mut st_counts = vec![0usize; small_tag_sels.len()];
        count_nfa(&nfa_st, &big_nfa_html, &mut st_counts);
        assert!(st_counts[0] >= 1);
        let mut st_batch = StreamMatchBatch::default();
        scan_nfa_batch(&nfa_st, &big_nfa_html, &mut st_batch);
        let mut st_ref = 0usize;
        scan_nfa_ref(&nfa_st, &big_nfa_html, |_| st_ref += 1);
        assert_eq!(st_ref, st_batch.len());
        let mut st_scan = 0usize;
        scan_nfa(&nfa_st, &big_nfa_html, |ev| {
            if let ScanTagEvent::Start { matched_rules, .. } = ev {
                st_scan += matched_rules.len();
            }
        });
        assert_eq!(st_scan, st_ref);
        let st_rw = rewrite_nfa_single_pass(
            &nfa_st,
            &vec![RewriteAction::AddClass("rw".to_owned()); small_tag_sels.len()],
            &big_nfa_html,
        );
        assert!(st_rw.contains("rw"));

        let dedup_sels = [
            CompiledStreamSelector::compile("div, div.dup").unwrap(),
            CompiledStreamSelector::compile("span > p").unwrap(),
        ];
        let nfa_dedup = NfaProgram::try_compile(&dedup_sels).unwrap();
        let dedup_html = r#"<div class="dup"><span><p>x<fieldset>f</fieldset><figcaption>c</figcaption></span></div>"#;
        let mut dc = [0usize; 2];
        count_nfa(&nfa_dedup, dedup_html, &mut dc);
        assert_eq!(dc[0], 1);
        let mut db = StreamMatchBatch::default();
        scan_nfa_batch(&nfa_dedup, dedup_html, &mut db);
        let mut dr = 0usize;
        scan_nfa_ref(&nfa_dedup, dedup_html, |_| dr += 1);
        assert_eq!(dr, db.len());
        let _ = rewrite_nfa_single_pass(
            &nfa_dedup,
            &[
                RewriteAction::AddClass("d".to_owned()),
                RewriteAction::AddClass("p".to_owned()),
            ],
            r#"<div class="dup"   >x</div>"#,
        );

        assert!(NfaProgram::try_compile(&[]).is_none());
        let sib_sel = [CompiledStreamSelector::compile("div + p").unwrap()];
        assert!(NfaProgram::try_compile(&sib_sel).is_none());
        let over64: Vec<_> = (0..66)
            .map(|i| CompiledStreamSelector::compile(&format!("div.c{i}")).unwrap())
            .collect();
        assert!(NfaProgram::try_compile(&over64).is_none());

        let many_tags = [
            "a",
            "b",
            "i",
            "p",
            "u",
            "s",
            "q",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "dd",
            "dt",
            "dl",
            "ul",
            "ol",
            "li",
            "tr",
            "td",
            "th",
            "em",
            "br",
            "hr",
            "nav",
            "div",
            "pre",
            "svg",
            "img",
            "sub",
            "sup",
            "kbd",
            "var",
            "del",
            "ins",
            "a.cls",
            "custom-very-long-tag-alpha",
            "custom-very-long-tag-alpha.cls",
        ];
        let many_compiled: Vec<_> = many_tags
            .iter()
            .map(|s| CompiledStreamSelector::compile(s).unwrap())
            .collect();
        let nfa_many = NfaProgram::try_compile(&many_compiled).unwrap();
        let many_html = "<a></a><b></b><div class=\"cls\"></div><custom-very-long-tag-alpha class=\"cls\"></custom-very-long-tag-alpha><unknown-tag></unknown-tag>";
        let mut many_counts = vec![0usize; many_tags.len()];
        count_nfa(&nfa_many, many_html, &mut many_counts);
        assert_eq!(many_counts[0], 1);

        assert!(contains_ascii_icase(b"abc", b""));
        assert!(!contains_ascii_icase(b"a", b"abc"));
        assert!(contains_ascii_icase(b"a-1b", b"-1"));
        assert!(!contains_ascii_icase(b"a-2b", b"-1"));
        assert!(!contains_ascii_icase(b"abac", b"ad"));
        assert!(contains_ascii_icase(b"abac", b"ac"));
        assert!(match_attr_raw(
            &[("x", "anything")],
            &crate::compiler::AttrMatcher {
                name: "x".to_owned(),
                op: crate::compiler::AttrOp::Exists,
                value: String::new(),
                case_insensitive: false,
            }
        ));
        assert!(!match_attr_raw(
            &[("x", "anything")],
            &crate::compiler::AttrMatcher {
                name: "x".to_owned(),
                op: crate::compiler::AttrOp::Substring,
                value: String::new(),
                case_insensitive: false,
            }
        ));
        assert_eq!(scan_tag_end_state_machine(b"<div a/>", 4), Some((8, true)));
        assert_eq!(scan_tag_end_state_machine(b"<div a >", 4), Some((8, false)));
        assert_eq!(
            scan_tag_end_state_machine(b"<div a b>", 4),
            Some((9, false))
        );
        assert_eq!(scan_tag_end_state_machine(b"<div a=>", 4), Some((8, false)));
        assert_eq!(scan_tag_end_state_machine(b"<div a=\"unclosed", 4), None);
        assert_eq!(
            scan_tag_end_state_machine(b"<div a / >", 4),
            Some((10, false))
        );

        let mut tmp_attrs: SmallVec<[(&str, &str); 16]> = SmallVec::new();
        assert!(scan_tag_and_attrs("<div a = \"1\" b=>", 4, &mut tmp_attrs).is_some());
        assert!(scan_tag_and_attrs("<div a = ", 4, &mut tmp_attrs).is_none());
        assert!(scan_tag_and_attrs("<div a", 4, &mut tmp_attrs).is_none());
        assert!(scan_tag_and_attrs("<div a=\"unclosed", 4, &mut tmp_attrs).is_none());
        assert!(scan_tag_and_attrs("<div a=unq", 4, &mut tmp_attrs).is_none());
        assert!(scan_tag_and_attrs("<div   />", 4, &mut tmp_attrs).is_some());

        assert_eq!(find_rawtext_close("<script>unclosed", 8, "script"), 16);
        assert_eq!(find_rawtext_close("<script>a</scr", 8, "script"), 14);
        assert_eq!(find_rawtext_close("<script>a</scriptx>", 8, "script"), 19);
        assert_eq!(find_comment_end(b"<!-->", 4), Some(5));
        assert_eq!(find_comment_end(b"<!--->", 4), Some(6));
        assert_eq!(find_comment_end(b"<!-- a > b -->", 4), Some(14));
        assert_eq!(find_comment_end(b"<!-- unclosed", 4), None);

        let long_upper_attr = format!("DATA-{}", "A".repeat(70));
        let long_entity_val = format!("{}&amp;{}", "x".repeat(70), "y".repeat(10));
        let fast_sels = [
            CompiledStreamSelector::compile("a[href]").unwrap(),
            CompiledStreamSelector::compile("div.k").unwrap(),
            CompiledStreamSelector::compile("span#id1.c1").unwrap(),
            CompiledStreamSelector::compile("p[data-x=\"1\"]").unwrap(),
            CompiledStreamSelector::compile("em").unwrap(),
            CompiledStreamSelector::compile("section > em").unwrap(),
            CompiledStreamSelector::compile(&format!(
                "b[{}]",
                long_upper_attr.to_ascii_lowercase()
            ))
            .unwrap(),
        ];
        let fast_nfa = NfaProgram::try_compile(&fast_sels).unwrap();
        let fast_actions = vec![
            RewriteAction::AddClass("hit".to_owned()),
            RewriteAction::RemoveClass("k".to_owned()),
            RewriteAction::SetAttr("data-set".to_owned(), "a&\"<>b".to_owned()),
            RewriteAction::RemoveAttr("data-x".to_owned()),
            RewriteAction::AppendInner("!".to_owned()),
            RewriteAction::RemoveElement,
            RewriteAction::SetAttr("data-ok".to_owned(), "1".to_owned()),
        ];
        let long_attr_doc = format!(
            r#"<b {long_upper_attr}="{long_entity_val}"></b><a ></a><a / ></a><a href = "1"></a><a href=></a><a data-z=unq></a><div class = "k" ></div><div class=></div><div class></div><span id="id1" class="c1" /> <section><em class="">x</em></section><div class="a k b">y</div><div class="">z</div><input class="k"   />"#
        );
        let malformed_docs: Vec<String> = vec![
            long_attr_doc,
            "<div></div>trailing text without lt".to_owned(),
            "<div></div><".to_owned(),
            "<!-- unclosed comment".to_owned(),
            "<!unclosed bang".to_owned(),
            "<?unclosed pi".to_owned(),
            "</unclosed end".to_owned(),
            "<div></div   >".to_owned(),
            "<1notatag>".to_owned(),
            "<em unclosed".to_owned(),
            "<section><em unclosed".to_owned(),
            "<a href=\"1\"".to_owned(),
            "<a href = ".to_owned(),
            "<a ".to_owned(),
            "<div class=\"k\"".to_owned(),
            "<div class = ".to_owned(),
            "<div ".to_owned(),
            "<p data-x=\"1\"".to_owned(),
            "<unknown unclosed".to_owned(),
            format!("<!-- {} -->", "a".repeat(80)),
            format!("<div data-pad=\"{}\"></div>", "a".repeat(80)),
            "</div ></div>".to_owned(),
        ];
        for doc in &malformed_docs {
            let mut c = vec![0usize; fast_sels.len()];
            count_nfa(&fast_nfa, doc, &mut c);
            let _ = count_nfa_total(&fast_nfa, doc);
            let mut b = StreamMatchBatch::default();
            scan_nfa_batch(&fast_nfa, doc, &mut b);
            scan_nfa_ref(&fast_nfa, doc, |_| {});
            scan_nfa(&fast_nfa, doc, |_| {});
            let _ = rewrite_nfa_single_pass(&fast_nfa, &fast_actions, doc);
        }
        let nostack_sels = [
            CompiledStreamSelector::compile("a[href]").unwrap(),
            CompiledStreamSelector::compile("div.k").unwrap(),
            CompiledStreamSelector::compile("p[data-x=\"1\"]").unwrap(),
            CompiledStreamSelector::compile("em").unwrap(),
        ];
        let nostack_nfa = NfaProgram::try_compile(&nostack_sels).unwrap();
        assert!(!nostack_nfa.needs_stack);
        for doc in &malformed_docs {
            let mut c = vec![0usize; nostack_sels.len()];
            count_nfa(&nostack_nfa, doc, &mut c);
            let mut b = StreamMatchBatch::default();
            scan_nfa_batch(&nostack_nfa, doc, &mut b);
            scan_nfa_ref(&nostack_nfa, doc, |_| {});
            scan_nfa(&nostack_nfa, doc, |_| {});
        }
        let pad64 = format!("{}<", "z".repeat(40));
        assert_eq!(memchr::memchr(b'<', pad64.as_bytes()), Some(40));
        let pad70 = format!("aaaaa y{}", "z".repeat(70));
        assert_eq!(memchr::memchr2(b'x', b'y', pad70.as_bytes()), Some(6));
        let huge_upper = format!("DATA-{}", "A".repeat(600));
        let huge_val = format!("{}&amp;{}", "v".repeat(600), "w".repeat(10));
        let heap_sels = [CompiledStreamSelector::compile("span.c1").unwrap()];
        let heap_nfa = NfaProgram::try_compile(&heap_sels).unwrap();
        let heap_doc = format!(r#"<span ID="my-id" class="c1" {huge_upper}="{huge_val}"></span>"#);
        let mut got_id = false;
        scan_nfa_ref(&heap_nfa, &heap_doc, |m| {
            assert_eq!(m.id, Some("my-id"));
            got_id = true;
        });
        assert!(got_id);
        scan_nfa_ref(&heap_nfa, r#"<span class="c1"></span>"#, |m| {
            assert_eq!(m.id, None);
        });
        let svg_sels = [CompiledStreamSelector::compile("svg > rect.k").unwrap()];
        let svg_nfa = NfaProgram::try_compile(&svg_sels).unwrap();
        for svg_doc in [
            "<svg><rect class=\"k\"   /></svg>",
            "<svg></svg   >",
            "<svg></svg unclosed",
            "<svg><p data-x=\"1\"",
        ] {
            scan_nfa_ref(&svg_nfa, svg_doc, |_| {});
            scan_nfa(&svg_nfa, svg_doc, |_| {});
            let mut sc = [0usize; 1];
            count_nfa(&svg_nfa, svg_doc, &mut sc);
            let _ = count_nfa_total(&svg_nfa, svg_doc);
            let mut sb = StreamMatchBatch::default();
            scan_nfa_batch(&svg_nfa, svg_doc, &mut sb);
        }
        let gen_sels =
            [CompiledStreamSelector::compile(r#"section > p[data-x="1"][data-y="2"]"#).unwrap()];
        let gen_nfa = NfaProgram::try_compile(&gen_sels).unwrap();
        let gen_doc = r#"<section><p data-x="1" data-y="2">ok</p><p data-x="1" data-y="2""#;
        let mut gc = [0usize; 1];
        count_nfa(&gen_nfa, gen_doc, &mut gc);
        let mut gb = StreamMatchBatch::default();
        scan_nfa_batch(&gen_nfa, gen_doc, &mut gb);
        let mut gr = 0usize;
        scan_nfa_ref(&gen_nfa, gen_doc, |_| {
            gr += 1;
        });
        assert_eq!(gr, 1);
        scan_nfa(&gen_nfa, gen_doc, |_| {});
        let mut pa: SmallVec<[(&str, &str); 16]> = SmallVec::new();
        parse_raw_attrs("  a = \"unclosed", &mut pa);
        assert_eq!(pa.len(), 1);
        parse_raw_attrs("=val a=1", &mut pa);
        let mut deep_unmatched = String::from("</div>");
        for _ in 0..70 {
            deep_unmatched.push_str("<div>");
        }
        deep_unmatched.push_str("</span></custom-missing-tag>");
        let mut dc2 = [0usize; 1];
        count_nfa(&gen_nfa, &deep_unmatched, &mut dc2);
        scan_nfa(&gen_nfa, &deep_unmatched, |_| {});
        let rw_edge_sels = [
            CompiledStreamSelector::compile("div.a").unwrap(),
            CompiledStreamSelector::compile("img.rm").unwrap(),
            CompiledStreamSelector::compile("section.rm").unwrap(),
            CompiledStreamSelector::compile("p.app").unwrap(),
        ];
        let rw_edge_nfa = NfaProgram::try_compile(&rw_edge_sels).unwrap();
        let rw_edge_acts = [
            RewriteAction::SetAttr("data-q".to_owned(), "\"".to_owned()),
            RewriteAction::RemoveElement,
            RewriteAction::RemoveElement,
            RewriteAction::AppendInner("[P]".to_owned()),
        ];
        let _ = rewrite_nfa_single_pass(
            &rw_edge_nfa,
            &rw_edge_acts,
            r#"<div class="a">1</div><img class="rm"/><section class="rm"><p class="app">unclosed"#,
        );
        let mut owned_attrs = vec![("class".to_owned(), String::new())];
        apply_class_add(&mut owned_attrs, "x");
        apply_class_remove(&mut vec![("id".to_owned(), "1".to_owned())], "x");
        let mut cow_attrs: SmallVec<[(Cow<'_, str>, Cow<'_, str>); 16]> =
            smallvec::smallvec![(Cow::Borrowed("class"), Cow::Borrowed(""))];
        apply_class_add_cow(&mut cow_attrs, "x");
        apply_class_add_cow(&mut cow_attrs, "x");
        let mut cow_rm: SmallVec<[(Cow<'_, str>, Cow<'_, str>); 16]> =
            smallvec::smallvec![(Cow::Borrowed("id"), Cow::Borrowed("1"))];
        apply_class_remove_cow(&mut cow_rm, "x");
        let mut raw_esc = Vec::new();
        write_escaped_attr_value_bytes(&mut raw_esc, "a&b\"c");
        assert_eq!(raw_esc, b"a&amp;b&quot;c");
        let ah_sels = [CompiledStreamSelector::compile("a[href]").unwrap()];
        let ah_nfa = NfaProgram::try_compile(&ah_sels).unwrap();
        assert_eq!(count_nfa_total(&ah_nfa, "<a></a><a href=\"1\"   ></a>"), 1);
        let non_ascii_sel = [CompiledStreamSelector::compile("é").unwrap()];
        let _ = NfaProgram::try_compile(&non_ascii_sel);

        let rich_sels = [
            CompiledStreamSelector::compile("div > ul > li > a[href]").unwrap(),
            CompiledStreamSelector::compile(r#"p.msg[data-x*="Mid"]"#).unwrap(),
            CompiledStreamSelector::compile("svg path, math mi").unwrap(),
            CompiledStreamSelector::compile("custom-long-tag[data-very-long-attr]").unwrap(),
        ];
        let rich_nfa = NfaProgram::try_compile(&rich_sels).unwrap();
        let rich_corpus = [
            r#"<!DOCTYPE html><!---><!--><?xml version="1.0"?><1><!-- comment --><div><ul><li><a href="/1">ok</a><li><a href="/2">ok</a></ul></div>"#,
            r#"<script>const s = "<p class='msg' data-x='aMidb'>no</p>";</script><style>a{content:"<a>"}</style>"#,
            r#"<textarea><a href="no">x</a></textarea><title><p>t</p></title><xmp><a>x</a></xmp>"#,
            r#"<p>plain</p><p class="msg" data-x="preMidpost" data-gt="a>b">1<p class="msg" data-x="other">2</p><p class="msg" data-x="Mid"   /><div class="a"   /><p class="msg" unclosed"#,
            r#"<svg><path d="M0 0"/><g><path/></g></svg><math><mi>x</mi></math><br/><img src="x">"#,
            r#"<CUSTOM-LONG-TAG data-very-long-attr="1">hi</CUSTOM-LONG-TAG><div unclosed"#,
        ];
        let mut rich_sink = 0usize;
        let mut rich_counts = [0usize; 4];
        for _ in 0..80 {
            for doc in rich_corpus {
                scan_nfa_ref(&rich_nfa, doc, |_| {
                    rich_sink += 1;
                });
                scan_nfa(&rich_nfa, doc, |_| {
                    rich_sink += 1;
                });
                rich_sink += count_nfa_total(&rich_nfa, doc);
                count_nfa(&rich_nfa, doc, &mut rich_counts);
                let mut rb = StreamMatchBatch::default();
                scan_nfa_batch(&rich_nfa, doc, &mut rb);
            }
        }
        let rich_actions = vec![
            RewriteAction::AddClass("x".into()),
            RewriteAction::AddClass("y".into()),
            RewriteAction::AddClass("z".into()),
            RewriteAction::AddClass("w".into()),
        ];
        for doc in rich_corpus {
            let _ = rewrite_nfa_single_pass(&rich_nfa, &rich_actions, doc);
        }
        assert_eq!(find_comment_end(b"no close > here", 0), None);
        assert_eq!(count_nfa_total(&rich_nfa, "<script>abc</scr"), 0);

        // CompactNfaStack::pop_end empty, long_tags retain, and >64 depth long-tag overflow unwind.
        let mut cstack = CompactNfaStack::new();
        cstack.pop_end(pack_tag_const(b"div"), "div");
        let mut deep_html = String::from("<div><custom-long-tag><span></div><custom-long-tag>");
        for _ in 0..66 {
            deep_html.push_str("<div>");
        }
        deep_html.push_str("</custom-long-tag>");
        let _ = count_nfa_total(&rich_nfa, &deep_html);
        assert_eq!(count_nfa_total(&ah_nfa, "<a href=>ok</a><a x=1"), 1);
        assert!(rich_sink > 0 && rich_counts[0] > 0 && rich_counts[1] > 0);

        // Wave 3: pack_tag_const runtime call, sibling rejection, empty/high-index rules (>= 64),
        // evaluate_candidates no-attr fast return, unclosed 2-attr tag in count_nfa/scan_nfa_batch
        let p_rt = std::hint::black_box(b"div".as_slice());
        assert_eq!(pack_tag_const(p_rt), pack_tag_lower_u64(b"div"));
        assert!(NfaProgram::try_compile(&[]).is_none());
        let sib_sel = [CompiledStreamSelector::compile("div + p").unwrap()];
        assert!(NfaProgram::try_compile(&sib_sel).is_none());
        let mut empty_sel = CompiledStreamSelector::compile("div").unwrap();
        empty_sel.branches.clear();
        assert!(NfaProgram::try_compile(&[empty_sel]).is_none());
        let mut empty_tag_sel = CompiledStreamSelector::compile("div").unwrap();
        empty_tag_sel.branches[0].compounds[0].tag = Some(String::new());
        let _ = NfaProgram::try_compile(&[empty_tag_sel]);
        let mix_sels = [
            CompiledStreamSelector::compile("p").unwrap(),
            CompiledStreamSelector::compile("div.a").unwrap(),
        ];
        let mix_nfa = NfaProgram::try_compile(&mix_sels).unwrap();
        let mut tb = [0u8; 32];
        let p_cands = mix_nfa.tag_mask_packed(pack_tag_const(b"p"), "p", &mut tb);
        assert_ne!(mix_nfa.evaluate_candidates(p_cands, 1, &[]), 0);
        // Rule index >= 64 with multi-branch selector `div.a, div.b`
        let mut high_rules: Vec<CompiledStreamSelector> = Vec::with_capacity(66);
        for _ in 0..65 {
            let mut e = CompiledStreamSelector::compile("p").unwrap();
            e.branches.clear();
            high_rules.push(e);
        }
        high_rules.push(CompiledStreamSelector::compile("div.a, div.b").unwrap());
        let high_nfa = NfaProgram::try_compile(&high_rules).unwrap();
        let high_html = r#"<div class="a b">hi</div>"#;
        scan_nfa(&high_nfa, high_html, |_| {});
        scan_nfa_ref(&high_nfa, high_html, |_| {});
        let mut hcounts = vec![0usize; 66];
        count_nfa(&high_nfa, high_html, &mut hcounts);
        let mut hbatch = StreamMatchBatch::default();
        scan_nfa_batch(&high_nfa, high_html, &mut hbatch);
        // 2-attr rule on unclosed tag & uppercase tag name in `to_lower_stack`
        let two_attr_sels =
            [CompiledStreamSelector::compile(r#"div[data-a="1"][data-b="2"]"#).unwrap()];
        let two_attr_nfa = NfaProgram::try_compile(&two_attr_sels).unwrap();
        let unclosed_two = r#"<DIV data-a="1" data-b="2" unclosed"#;
        let mut tc2 = [0usize; 1];
        count_nfa(&two_attr_nfa, unclosed_two, &mut tc2);
        let _ = count_nfa_total(&two_attr_nfa, unclosed_two);
        let mut tb2 = StreamMatchBatch::default();
        scan_nfa_batch(&two_attr_nfa, unclosed_two, &mut tb2);
        let mut ltbuf = [0u8; 32];
        assert_eq!(
            to_lower_stack("VERY-LONG-UPPER-TAG-NAME-OVER-32-BYTES-HERE", &mut ltbuf),
            "very-long-upper-tag-name-over-32-bytes-here"
        );
    }

    #[test]
    fn nfa_empty_input_and_rawtext_elements() {
        let sels = [CompiledStreamSelector::compile("div").unwrap()];
        let nfa = NfaProgram::try_compile(&sels).unwrap();
        let mut counts = [0usize; 1];
        count_nfa(&nfa, "", &mut counts);
        assert_eq!(counts[0], 0);
        assert_eq!(
            count_nfa_total(
                &nfa,
                "<script><div></div></script><textarea><div></div></textarea>"
            ),
            0
        );
        let mut batch = StreamMatchBatch::default();
        scan_nfa_batch(&nfa, "<style><div></div></style><div></div>", &mut batch);
        assert_eq!(batch.rule_indices.len(), 1);
    }

    #[test]
    fn nfa_whitespace_eof_and_comment_edge_cases() {
        let sels = [CompiledStreamSelector::compile("div").unwrap()];
        let nfa = NfaProgram::try_compile(&sels).unwrap();
        let mut counts = [0usize; 1];
        count_nfa(&nfa, "   \t\n  ", &mut counts);
        assert_eq!(counts[0], 0);
        assert_eq!(
            count_nfa_total(
                &nfa,
                "<!DOCTYPE html><?xml version=\"1.0\"?><!-- <div></div> -->"
            ),
            0
        );
        assert_eq!(count_nfa_total(&nfa, "<!-- unclosed <div>"), 0);
        assert_eq!(count_nfa_total(&nfa, "<script><div></scri"), 0);
        assert_eq!(count_nfa_total(&nfa, "<title><div></div></title>"), 0);

        let mut batch = StreamMatchBatch::default();
        scan_nfa_batch(&nfa, "<div id=\"unclosed", &mut batch);
        assert_eq!(batch.rule_indices.len(), 0);
    }

    #[test]
    fn nfa_attribute_operators_and_case_edges() {
        let sels = [
            CompiledStreamSelector::compile(r"div[data-a]").unwrap(),
            CompiledStreamSelector::compile(r#"div[data-b=""]"#).unwrap(),
            CompiledStreamSelector::compile(r#"div[data-c~="word"]"#).unwrap(),
            CompiledStreamSelector::compile(r#"div[data-d|="en"]"#).unwrap(),
            CompiledStreamSelector::compile(r#"div[data-e^="pre"]"#).unwrap(),
            CompiledStreamSelector::compile(r#"div[data-f$="suf"]"#).unwrap(),
            CompiledStreamSelector::compile(r#"div[data-g*="mid"]"#).unwrap(),
            CompiledStreamSelector::compile(r#"div[data-h="ABC" i]"#).unwrap(),
        ];
        let nfa = NfaProgram::try_compile(&sels).unwrap();
        let html = concat!(
            r#"<div data-a data-b="" data-c='one word two' data-d=en-US "#,
            r#"data-e="prefix" data-f='xsuf' data-g=amidx data-h="abc"></div>"#
        );
        let mut counts = [0usize; 8];
        count_nfa(&nfa, html, &mut counts);
        assert_eq!(counts, [1; 8]);
        assert_eq!(count_nfa_total(&nfa, html), 8);

        let mut batch = StreamMatchBatch::default();
        scan_nfa_batch(&nfa, html, &mut batch);
        assert_eq!(batch.rule_indices.len(), 8);
    }
}

#[cfg(test)]
#[path = "tests/inline_stream_nfa.rs"]
mod cov_inline;
