//! Lightweight host-snapshot backend (`!full-dom`) for `nwsapi-wasm`.
//!
//! Decouples `BrowserSnapshot` from the full COW `Tree` runtime, `SoaSlab`,
//! `PreparedList`, and mutation overlay machinery while preserving 100%
//! selector, jQuery, shadow DOM, XML, quirks-mode, traversal, and bulk `:has()`
//! route-planner parity with `HostSnapshot`.

use super::{
    class_has_parts, compound_at, has_class, has_class_units_quirks, host, jquery, language,
    nth_match, units, Attr, AttrMatch, AttributeNamespace, BulkHasPlanner, BulkHasPlannerCallback,
    Combinator, CombinatorCallback, CompiledSelector, Complex, Compound, FormProp, Pseudo,
    RelativeSelector, SelectorCallback, SelectorState, TraversalTarget, TypeNamespace, HTML_NS,
    KNOWN_INPUT_TYPES, NATIVE_HAS_POLICY, READONLY_INPUT_TYPES,
};
use rustc_hash::FxHashMap;
use std::borrow::Cow;

const NO_NODE: u32 = nwsapi_has::engine_constants::NO_NODE;
const SVG_NS: &str = nwsapi_has::engine_constants::SVG_NS;
const XML_NS: &str = nwsapi_has::engine_constants::XML_NS;
const XLINK_NS: &str = nwsapi_has::engine_constants::XLINK_NS;

const KIND_DOCUMENT: u8 = 0;
const KIND_FRAGMENT: u8 = 1;
const KIND_SHADOW_ROOT: u8 = 2;
const KIND_ELEMENT: u8 = 3;
const KIND_MASK: u8 = 0x03;

const NS_NONE: u8 = 0;
const NS_HTML: u8 = 1;
const NS_SVG: u8 = 2;
const NS_OTHER: u8 = 3;
const NS_SHIFT: u8 = 2;
const NS_MASK: u8 = 0x0C;

const FLAG_HAS_TEXT_CHILD: u8 = 1 << 4;
const FLAG_HAS_COMMENT_CHILD: u8 = 1 << 5;

const FORM_CHECKED_SET: u16 = 1 << 0;
const FORM_CHECKED_VAL: u16 = 1 << 1;
const FORM_SELECTED_SET: u16 = 1 << 2;
const FORM_SELECTED_VAL: u16 = 1 << 3;
const FORM_DISABLED_SET: u16 = 1 << 4;
const FORM_DISABLED_VAL: u16 = 1 << 5;
const FORM_REQUIRED_SET: u16 = 1 << 6;
const FORM_REQUIRED_VAL: u16 = 1 << 7;
const FORM_READONLY_SET: u16 = 1 << 8;
const FORM_READONLY_VAL: u16 = 1 << 9;

const CE_UNCUSTOMIZED: u8 = 0;
const CE_CUSTOM: u8 = 1;
const CE_UNDEFINED: u8 = 2;
const CE_SHIFT: u8 = 6;
const CE_MASK: u8 = 0xC0;

#[inline]
const fn pack_node_flags(
    kind: LiteNodeKind,
    ns_code: u8,
    has_text_child: bool,
    has_comment_child: bool,
    ce_state: u8,
) -> u8 {
    let k = match kind {
        LiteNodeKind::Document => KIND_DOCUMENT,
        LiteNodeKind::Fragment => KIND_FRAGMENT,
        LiteNodeKind::ShadowRoot => KIND_SHADOW_ROOT,
        LiteNodeKind::Element => KIND_ELEMENT,
    };
    k | ((ns_code & 0x03) << NS_SHIFT)
        | if has_text_child {
            FLAG_HAS_TEXT_CHILD
        } else {
            0
        }
        | if has_comment_child {
            FLAG_HAS_COMMENT_CHILD
        } else {
            0
        }
        | ((ce_state & 0x03) << CE_SHIFT)
}

/// HTML's valid custom element name check (parity with `custom_element_state::is_custom_element_name`).
fn is_custom_element_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_lowercase())
        && name.contains('-')
        && !name.chars().any(|c| c.is_ascii_uppercase())
        && !nwsapi_has::engine_constants::CUSTOM_ELEMENT_RESERVED_NAMES.contains(&name)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LiteNodeKind {
    Document,
    Fragment,
    ShadowRoot,
    Element,
}

#[derive(Clone)]
struct LiteAttr {
    ns: Option<String>,
    qualified: String,
    /// Only stored when `ns.is_some()` and `qualified` contains `prefix:local`.
    /// Otherwise `local()` borrows `&self.qualified` with zero extra allocation.
    local_override: Option<String>,
    value: String,
    /// Only stored when the UTF-16 source contains unpaired surrogates
    /// (`!is_scalar()`). Scalar UTF-8 values avoid duplicating UTF-16 buffers.
    value_u16: Option<Vec<u16>>,
}

impl LiteAttr {
    #[inline]
    fn local(&self) -> &str {
        self.local_override.as_deref().unwrap_or(&self.qualified)
    }

    #[inline]
    fn is_scalar(&self) -> bool {
        self.value_u16.is_none()
    }

    #[inline]
    fn units_cow(&self) -> Cow<'_, [u16]> {
        if let Some(ref units) = self.value_u16 {
            Cow::Borrowed(units)
        } else {
            Cow::Owned(self.value.encode_utf16().collect())
        }
    }

    fn from_units(namespace: Option<&[u16]>, qualified: &[u16], value: &[u16]) -> Self {
        let ns = namespace
            .filter(|units| !units.is_empty())
            .map(String::from_utf16_lossy);
        let qualified_str = String::from_utf16_lossy(qualified);
        // Only namespaced attributes have a prefix; null-namespace attributes keep their full name.
        let local_override = if ns.is_some() {
            qualified_str
                .split_once(':')
                .map(|(_, local)| local.to_owned())
        } else {
            None
        };
        let (value_str, value_u16) = match String::from_utf16(value) {
            Ok(s) => (s, None),
            Err(_) => (String::from_utf16_lossy(value), Some(value.to_vec())),
        };
        Self {
            ns,
            qualified: qualified_str,
            local_override,
            value: value_str,
            value_u16,
        }
    }

    #[inline]
    const fn empty() -> Self {
        Self {
            ns: None,
            qualified: String::new(),
            local_override: None,
            value: String::new(),
            value_u16: None,
        }
    }

    fn from_str_pair(name: &str, value: &str) -> Self {
        Self {
            ns: None,
            qualified: name.to_owned(),
            local_override: None,
            value: value.to_owned(),
            value_u16: None,
        }
    }
}

/// Compact host DOM snapshot for `!full-dom` WebAssembly builds.
///
/// Row indices `0..node_count()` are the node handles directly — no COW `Tree`,
/// no mutation overlay, and no `handle_to_row` translation table.
pub struct LiteHostSnapshot {
    /// Packed 1B per node: bits 0..2 kind, 2..4 `ns_kind`, 4 `has_text_child`,
    /// 5 `has_comment_child`, 6..8 `ce_state`.
    packed_flags: Vec<u8>,
    parent: Vec<u32>,
    first_child: Vec<u32>,
    last_child: Vec<u32>,
    next_sib: Vec<u32>,
    prev_sib: Vec<u32>,
    tag_strings: Vec<String>,
    tag_map: FxHashMap<String, u32>,
    local_tag_id: Vec<u32>,
    /// Lazy: stays empty while every node's qualified tag equals its local tag.
    qual_tag_id: Vec<u32>,
    other_ns: FxHashMap<u32, String>,
    /// Flat attribute arena shared across all elements; `attr_span[row]` holds
    /// `(start, len)`, or `(_, u16::MAX)` when promoted to `attr_overflow`.
    attr_arena: Vec<LiteAttr>,
    attr_span: Vec<(u32, u16)>,
    attr_overflow: FxHashMap<u32, Vec<LiteAttr>>,
    id_index: FxHashMap<String, Vec<u32>>,
    last_pushed: u32,
    preorder_monotonic: bool,
    /// Lazy: stays empty until first selector state bit is set.
    state_bits: Vec<u64>,
    /// Lazy: stays empty until first form property override is set.
    form_bits: Vec<u16>,
    shadow_roots: FxHashMap<u32, u32>,
    shadow_hosts: FxHashMap<u32, u32>,
    custom_states: FxHashMap<u32, Vec<Vec<u16>>>,
    functional_states: FxHashMap<u32, Vec<String>>,
    slotted_selectors: FxHashMap<u32, Vec<String>>,
    xml_document: bool,
    quirks_document: bool,
    ids_dupes: bool,
    route_planner: bool,
    bulk_has_host_policy: Option<nwsapi_has::has_policy::Host>,
    bulk_has_planner: Option<BulkHasPlannerCallback>,
    has_shadow_root: bool,
}

impl Default for LiteHostSnapshot {
    fn default() -> Self {
        Self {
            packed_flags: Vec::new(),
            parent: Vec::new(),
            first_child: Vec::new(),
            last_child: Vec::new(),
            next_sib: Vec::new(),
            prev_sib: Vec::new(),
            tag_strings: vec![String::new()],
            tag_map: FxHashMap::default(),
            local_tag_id: Vec::new(),
            qual_tag_id: Vec::new(),
            other_ns: FxHashMap::default(),
            attr_arena: Vec::new(),
            attr_span: Vec::new(),
            attr_overflow: FxHashMap::default(),
            id_index: FxHashMap::default(),
            last_pushed: NO_NODE,
            preorder_monotonic: true,
            state_bits: Vec::new(),
            form_bits: Vec::new(),
            shadow_roots: FxHashMap::default(),
            shadow_hosts: FxHashMap::default(),
            custom_states: FxHashMap::default(),
            functional_states: FxHashMap::default(),
            slotted_selectors: FxHashMap::default(),
            xml_document: false,
            quirks_document: false,
            ids_dupes: true,
            route_planner: true,
            bulk_has_host_policy: None,
            bulk_has_planner: None,
            has_shadow_root: false,
        }
    }
}

impl LiteHostSnapshot {
    #[must_use]
    pub fn for_quirks_document() -> Self {
        Self {
            quirks_document: true,
            ..Self::default()
        }
    }

    #[must_use]
    pub fn for_xml_document() -> Self {
        Self {
            xml_document: true,
            ..Self::default()
        }
    }

    #[must_use]
    pub fn node_count(&self) -> u32 {
        u32::try_from(self.packed_flags.len()).unwrap_or(u32::MAX)
    }

    #[must_use]
    pub fn node_parent(&self, index: u32) -> Option<u32> {
        let p = *self.parent.get(index as usize)?;
        (p != NO_NODE).then_some(p)
    }

    pub fn set_ids_dupes(&mut self, enabled: bool) {
        self.ids_dupes = enabled;
    }

    pub fn set_route_planner(&mut self, enabled: bool) {
        self.route_planner = enabled;
    }

    pub fn set_route_planner_host(&mut self, host: Option<nwsapi_has::has_policy::Host>) {
        self.bulk_has_host_policy = host;
    }

    pub fn set_bulk_has_planner(&mut self, planner: Option<BulkHasPlanner>) {
        self.bulk_has_planner = planner.map(BulkHasPlannerCallback::new);
    }

    pub fn set_bulk_has_planner_with(
        &mut self,
        planner: impl Fn(nwsapi_has::has_policy::Features) -> nwsapi_has::has_policy::Route + 'static,
    ) {
        self.bulk_has_planner = Some(BulkHasPlannerCallback::new(planner));
    }

    fn intern_tag(&mut self, name: &str) -> u32 {
        if name.is_empty() {
            return 0;
        }
        if let Some(&id) = self.tag_map.get(name) {
            return id;
        }
        let id = u32::try_from(self.tag_strings.len()).unwrap_or(0);
        let owned = name.to_owned();
        self.tag_strings.push(owned.clone());
        self.tag_map.insert(owned, id);
        id
    }

    fn intern_tag_ascii_lower(&mut self, name: &str) -> u32 {
        if !name.bytes().any(|b| b.is_ascii_uppercase()) {
            return self.intern_tag(name);
        }
        if name.len() <= 64 {
            let mut buf = [0u8; 64];
            for (dst, &src) in buf.iter_mut().zip(name.as_bytes()) {
                *dst = src.to_ascii_lowercase();
            }
            // SAFETY: lowercasing ASCII bytes in valid UTF-8 preserves valid UTF-8.
            let lower = unsafe { std::str::from_utf8_unchecked(&buf[..name.len()]) };
            return self.intern_tag(lower);
        }
        let lower = name.to_ascii_lowercase();
        self.intern_tag(&lower)
    }

    #[inline]
    fn node_kind(&self, idx: usize) -> LiteNodeKind {
        match self.packed_flags[idx] & KIND_MASK {
            KIND_DOCUMENT => LiteNodeKind::Document,
            KIND_FRAGMENT => LiteNodeKind::Fragment,
            KIND_SHADOW_ROOT => LiteNodeKind::ShadowRoot,
            _ => LiteNodeKind::Element,
        }
    }

    #[inline]
    fn is_first_document(&self) -> bool {
        self.packed_flags
            .first()
            .is_some_and(|&f| (f & KIND_MASK) == KIND_DOCUMENT)
    }

    #[inline]
    fn node_ns(&self, idx: usize) -> u8 {
        (self.packed_flags[idx] & NS_MASK) >> NS_SHIFT
    }

    #[inline]
    fn node_has_text(&self, idx: usize) -> bool {
        (self.packed_flags[idx] & FLAG_HAS_TEXT_CHILD) != 0
    }

    #[inline]
    fn node_has_comment(&self, idx: usize) -> bool {
        (self.packed_flags[idx] & FLAG_HAS_COMMENT_CHILD) != 0
    }

    #[inline]
    fn node_ce(&self, idx: usize) -> u8 {
        (self.packed_flags[idx] & CE_MASK) >> CE_SHIFT
    }

    #[inline]
    fn set_node_ce(&mut self, idx: usize, ce: u8) {
        self.packed_flags[idx] = (self.packed_flags[idx] & !CE_MASK) | ((ce & 0x03) << CE_SHIFT);
    }

    #[inline]
    fn ensure_state_bits(&mut self) -> &mut [u64] {
        let len = self.packed_flags.len();
        if self.state_bits.len() < len {
            self.state_bits.resize(len, 0);
        }
        &mut self.state_bits
    }

    #[inline]
    fn ensure_form_bits(&mut self) -> &mut [u16] {
        let len = self.packed_flags.len();
        if self.form_bits.len() < len {
            self.form_bits.resize(len, 0);
        }
        &mut self.form_bits
    }

    #[inline]
    fn node_attrs(&self, node: u32) -> &[LiteAttr] {
        let (start, len) = self.attr_span[node as usize];
        if len == 0 {
            &[]
        } else if len == u16::MAX {
            self.attr_overflow.get(&node).map_or(&[], Vec::as_slice)
        } else {
            let s = start as usize;
            &self.attr_arena[s..s + len as usize]
        }
    }

    fn promote_attrs_to_overflow(&mut self, row: u32) -> &mut Vec<LiteAttr> {
        let idx = row as usize;
        let (start, len) = self.attr_span[idx];
        if len != u16::MAX {
            let mut list = Vec::with_capacity(len as usize + 1);
            let s = start as usize;
            let e = s + len as usize;
            for slot in &mut self.attr_arena[s..e] {
                list.push(std::mem::replace(slot, LiteAttr::empty()));
            }
            if e == self.attr_arena.len() {
                self.attr_arena.truncate(s);
            }
            self.attr_span[idx] = (0, u16::MAX);
            self.attr_overflow.insert(row, list);
        }
        self.attr_overflow.entry(row).or_default()
    }

    fn push_attr_to_node(&mut self, row: u32, attr: LiteAttr) {
        let idx = row as usize;
        let (start, len) = self.attr_span[idx];
        if len == u16::MAX {
            self.attr_overflow.entry(row).or_default().push(attr);
            return;
        }
        if len == 0 {
            if let Ok(s) = u32::try_from(self.attr_arena.len()) {
                self.attr_arena.push(attr);
                self.attr_span[idx] = (s, 1);
                return;
            }
        } else if len < u16::MAX - 1 && (start as usize) + (len as usize) == self.attr_arena.len() {
            self.attr_arena.push(attr);
            self.attr_span[idx].1 = len + 1;
            return;
        }
        self.promote_attrs_to_overflow(row).push(attr);
    }

    fn add_id_index(&mut self, row: u32, id: &str) {
        let entry = self.id_index.entry(id.to_owned()).or_default();
        if entry.last().is_none_or(|&last| last < row) {
            entry.push(row);
        } else if let Err(pos) = entry.binary_search(&row) {
            entry.insert(pos, row);
        }
    }

    fn remove_id_index(&mut self, row: u32, id: &str) {
        if let Some(entry) = self.id_index.get_mut(id) {
            if let Ok(pos) = entry.binary_search(&row) {
                entry.remove(pos);
            }
            if entry.is_empty() {
                self.id_index.remove(id);
            }
        }
    }

    fn reserve(&mut self, additional: usize) {
        self.packed_flags.reserve(additional);
        self.parent.reserve(additional);
        self.first_child.reserve(additional);
        self.last_child.reserve(additional);
        self.next_sib.reserve(additional);
        self.prev_sib.reserve(additional);
        self.local_tag_id.reserve(additional);
        if !self.qual_tag_id.is_empty() {
            self.qual_tag_id.reserve(additional);
        }
        self.attr_span.reserve(additional);
        if !self.state_bits.is_empty() {
            self.state_bits.reserve(additional);
        }
        if !self.form_bits.is_empty() {
            self.form_bits.reserve(additional);
        }
    }

    fn link_child(&mut self, parent: u32, child: u32) {
        let p = parent as usize;
        let c = child as usize;
        let prev = self.last_child[p];
        self.parent[c] = parent;
        self.prev_sib[c] = prev;
        self.next_sib[c] = NO_NODE;
        if prev == NO_NODE {
            self.first_child[p] = child;
        } else {
            self.next_sib[prev as usize] = child;
        }
        self.last_child[p] = child;
    }

    #[allow(clippy::fn_params_excessive_bools)]
    pub fn push(
        &mut self,
        parent: Option<u32>,
        tag: Option<&str>,
        namespace: Option<&str>,
        has_text_child: bool,
        document: bool,
        shadow_root: bool,
    ) -> Option<u32> {
        let index = u32::try_from(self.packed_flags.len()).ok()?;
        if (shadow_root && (document || tag.is_some())) || (tag.is_none() && namespace.is_some()) {
            return None;
        }
        let (kind, link_parent, shadow_host, local_id, qual_id, ns_code, other_ns_val) = if document
        {
            if index != 0 || tag.is_some() || parent.is_some() {
                return None;
            }
            (LiteNodeKind::Document, None, None, 0, 0, NS_NONE, None)
        } else if let Some(tag) = tag {
            let link_p = match parent {
                Some(p) if (p as usize) < self.packed_flags.len() => Some(p),
                None if index == 0 => None,
                _ => return None,
            };
            let (local_id, qual_id, ns_code, other_ns_val) = if let Some(ns) = namespace {
                let ns_opt = (!ns.is_empty()).then_some(ns);
                let local = tag.split_once(':').map_or(tag, |(_, l)| l);
                let local_id = self.intern_tag(local);
                let qual_id = if local.len() == tag.len() {
                    local_id
                } else {
                    self.intern_tag(tag)
                };
                let (code, other) = match ns_opt {
                    None => (NS_NONE, None),
                    Some(HTML_NS) => (NS_HTML, None),
                    Some(SVG_NS) => (NS_SVG, None),
                    Some(s) => (NS_OTHER, Some(s.to_owned())),
                };
                (local_id, qual_id, code, other)
            } else if self.xml_document {
                let local = tag.split_once(':').map_or(tag, |(_, l)| l);
                let local_id = self.intern_tag(local);
                let qual_id = if local.len() == tag.len() {
                    local_id
                } else {
                    self.intern_tag(tag)
                };
                (local_id, qual_id, NS_NONE, None)
            } else {
                let lower_id = self.intern_tag_ascii_lower(tag);
                (lower_id, lower_id, NS_HTML, None)
            };
            (
                LiteNodeKind::Element,
                link_p,
                None,
                local_id,
                qual_id,
                ns_code,
                other_ns_val,
            )
        } else if shadow_root {
            match parent {
                Some(host) if (host as usize) < self.packed_flags.len() => (
                    LiteNodeKind::ShadowRoot,
                    None,
                    Some(host),
                    0,
                    0,
                    NS_NONE,
                    None,
                ),
                None if index == 0 => (LiteNodeKind::Fragment, None, None, 0, 0, NS_NONE, None),
                _ => return None,
            }
        } else {
            if index != 0 || parent.is_some() {
                return None;
            }
            (LiteNodeKind::Fragment, None, None, 0, 0, NS_NONE, None)
        };

        let is_custom = kind == LiteNodeKind::Element
            && ns_code == NS_HTML
            && is_custom_element_name(&self.tag_strings[local_id as usize]);
        let ce = if is_custom {
            CE_UNDEFINED
        } else {
            CE_UNCUSTOMIZED
        };

        self.packed_flags.push(pack_node_flags(
            kind,
            ns_code,
            kind == LiteNodeKind::Element && has_text_child,
            false,
            ce,
        ));
        self.parent.push(NO_NODE);
        self.first_child.push(NO_NODE);
        self.last_child.push(NO_NODE);
        self.next_sib.push(NO_NODE);
        self.prev_sib.push(NO_NODE);
        self.local_tag_id.push(local_id);
        if self.qual_tag_id.is_empty() {
            if qual_id != local_id {
                self.qual_tag_id = self.local_tag_id.clone();
                if let Some(last) = self.qual_tag_id.last_mut() {
                    *last = qual_id;
                }
            }
        } else {
            self.qual_tag_id.push(qual_id);
        }
        if let Some(other) = other_ns_val {
            self.other_ns.insert(index, other);
        }
        self.attr_span.push((0, 0));
        if !self.state_bits.is_empty() {
            self.state_bits.push(0);
        }
        if !self.form_bits.is_empty() {
            self.form_bits.push(0);
        }

        if let Some(p) = link_parent {
            if self.preorder_monotonic && self.last_pushed != NO_NODE {
                let mut cur = self.last_pushed;
                let mut on_spine = false;
                while cur != NO_NODE {
                    if cur == p {
                        on_spine = true;
                        break;
                    }
                    cur = self.parent[cur as usize];
                }
                if !on_spine {
                    self.preorder_monotonic = false;
                }
            }
            self.link_child(p, index);
            self.last_pushed = index;
        } else if index == 0 {
            self.last_pushed = 0;
        }
        if let Some(host) = shadow_host {
            self.shadow_roots.insert(host, index);
            self.shadow_hosts.insert(index, host);
        }
        self.has_shadow_root |= shadow_root;
        Some(index)
    }

    pub fn push_nodes_flat_batch(&mut self, meta: &[u32], strings: &str) -> u32 {
        #[inline]
        fn slice_str(strings: &str, off: u32, len: u32) -> Result<Option<&str>, ()> {
            if len == 0 {
                return Ok(None);
            }
            let start = off as usize;
            let end = start.checked_add(len as usize).ok_or(())?;
            strings.get(start..end).map(Some).ok_or(())
        }

        let chunks = meta.as_chunks::<6>().0;
        self.reserve(chunks.len());
        let mut pushed = 0u32;
        for chunk in chunks {
            let parent = (chunk[0] != NO_NODE).then_some(chunk[0]);
            let Ok(tag) = slice_str(strings, chunk[1], chunk[2]) else {
                break;
            };
            let Ok(ns) = slice_str(strings, chunk[3], chunk[4]) else {
                break;
            };
            let flags = chunk[5];
            let has_text_child = (flags & 1) != 0;
            let document = (flags & 2) != 0;
            let shadow_root = (flags & 4) != 0;
            if self
                .push(parent, tag, ns, has_text_child, document, shadow_root)
                .is_none()
            {
                break;
            }
            pushed = pushed.saturating_add(1);
        }
        pushed
    }

    pub fn push_attrs_and_flags_flat_batch(
        &mut self,
        attr_meta: &[u32],
        attr_units: &[u16],
        node_flags: &[u32],
    ) -> bool {
        #[inline]
        fn slice_units(units: &[u16], off: u32, len: u32) -> Option<&[u16]> {
            let start = off as usize;
            let end = start.checked_add(len as usize)?;
            units.get(start..end)
        }

        if !attr_meta.len().is_multiple_of(7) || node_flags.len() > self.packed_flags.len() {
            return false;
        }
        let chunks = attr_meta.as_chunks::<7>().0;
        self.attr_arena.reserve(chunks.len());
        for chunk in chunks {
            let row = chunk[0];
            let ns = if chunk[1] == NO_NODE {
                None
            } else {
                let Some(s) = slice_units(attr_units, chunk[1], chunk[2]) else {
                    return false;
                };
                Some(s)
            };
            let Some(name) = slice_units(attr_units, chunk[3], chunk[4]) else {
                return false;
            };
            let Some(val) = slice_units(attr_units, chunk[5], chunk[6]) else {
                return false;
            };
            if !self.set_attribute(row, ns, name, val) {
                return false;
            }
        }
        for (idx, &flags) in node_flags.iter().enumerate() {
            if flags == 0 {
                continue;
            }
            let row = idx as u32;
            if (flags & (1 << 0)) != 0
                && !self.set_form_property(row, FormProp::Checked, (flags & (1 << 1)) != 0)
            {
                return false;
            }
            if (flags & (1 << 2)) != 0
                && !self.set_form_property(row, FormProp::Selected, (flags & (1 << 3)) != 0)
            {
                return false;
            }
            if (flags & (1 << 4)) != 0
                && !self.set_selector_state(row, SelectorState::Target, (flags & (1 << 5)) != 0)
            {
                return false;
            }
            if (flags & (1 << 6)) != 0
                && !self.set_custom_element_defined(row, (flags & (1 << 7)) != 0)
            {
                return false;
            }
            if (flags & (1 << 8)) != 0 {
                let dir = if (flags & (1 << 9)) != 0 {
                    "rtl"
                } else {
                    "ltr"
                };
                if !self.set_directionality(row, dir) {
                    return false;
                }
            }
            if (flags & (1 << 10)) != 0 && !self.set_has_child(row, (flags & (1 << 11)) != 0) {
                return false;
            }
            if (flags & (1 << 12)) != 0
                && !self.set_selector_state(
                    row,
                    SelectorState::HasOffsetDimensions,
                    (flags & (1 << 13)) != 0,
                )
            {
                return false;
            }
        }
        true
    }

    pub fn patch_ordinary_attribute(&mut self, row: u32, name: &str, value: Option<&str>) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        let html_lower = !self.xml_document && self.node_ns(idx) == NS_HTML;
        let normalized;
        let target_name = if html_lower && name.bytes().any(|b| b.is_ascii_uppercase()) {
            normalized = name.to_ascii_lowercase();
            normalized.as_str()
        } else {
            name
        };
        let is_id = target_name == "id";
        let mut old_id: Option<String> = None;
        let (start, len) = self.attr_span[idx];
        match value {
            Some(v) => {
                let mut updated = false;
                if len == u16::MAX {
                    if let Some(list) = self.attr_overflow.get_mut(&row) {
                        if let Some(existing) = list
                            .iter_mut()
                            .find(|a| a.ns.is_none() && a.qualified == target_name)
                        {
                            if is_id && existing.is_scalar() && existing.value != v {
                                old_id = Some(existing.value.clone());
                            }
                            existing.value.clear();
                            existing.value.push_str(v);
                            existing.value_u16 = None;
                            updated = true;
                        }
                    }
                } else if len > 0 {
                    let s = start as usize;
                    let e = s + len as usize;
                    if let Some(existing) = self.attr_arena[s..e]
                        .iter_mut()
                        .find(|a| a.ns.is_none() && a.qualified == target_name)
                    {
                        if is_id && existing.is_scalar() && existing.value != v {
                            old_id = Some(existing.value.clone());
                        }
                        existing.value.clear();
                        existing.value.push_str(v);
                        existing.value_u16 = None;
                        updated = true;
                    }
                }
                if !updated {
                    self.push_attr_to_node(row, LiteAttr::from_str_pair(target_name, v));
                }
            }
            None => {
                if len == u16::MAX {
                    if let Some(list) = self.attr_overflow.get_mut(&row) {
                        if let Some(pos) = list
                            .iter()
                            .position(|a| a.ns.is_none() && a.qualified == target_name)
                        {
                            let removed = list.remove(pos);
                            if is_id && removed.is_scalar() {
                                old_id = Some(removed.value);
                            }
                        }
                    }
                } else if len > 0 {
                    let s = start as usize;
                    let e = s + len as usize;
                    if let Some(pos) = self.attr_arena[s..e]
                        .iter()
                        .position(|a| a.ns.is_none() && a.qualified == target_name)
                    {
                        let removed =
                            std::mem::replace(&mut self.attr_arena[s + pos], LiteAttr::empty());
                        if is_id && removed.is_scalar() {
                            old_id = Some(removed.value);
                        }
                        self.attr_arena[s + pos..e].rotate_left(1);
                        self.attr_span[idx].1 = len - 1;
                        if e == self.attr_arena.len() {
                            self.attr_arena.pop();
                        }
                    }
                }
            }
        }
        if let Some(old) = old_id {
            self.remove_id_index(row, &old);
        }
        if is_id {
            if let Some(v) = value {
                self.add_id_index(row, v);
            }
        }
        true
    }

    pub fn set_attribute(
        &mut self,
        row: u32,
        namespace: Option<&[u16]>,
        name: &[u16],
        value: &[u16],
    ) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        let attr = LiteAttr::from_units(namespace, name, value);
        let new_id = (attr.ns.is_none() && attr.local() == "id" && attr.is_scalar())
            .then(|| attr.value.clone());
        let mut old_id: Option<String> = None;
        let (start, len) = self.attr_span[idx];
        let mut replaced = false;
        if len == u16::MAX {
            if let Some(list) = self.attr_overflow.get_mut(&row) {
                if let Some(existing) = list
                    .iter_mut()
                    .find(|a| a.ns == attr.ns && a.local() == attr.local())
                {
                    if existing.ns.is_none() && existing.local() == "id" && existing.is_scalar() {
                        old_id = Some(existing.value.clone());
                    }
                    *existing = attr.clone();
                    replaced = true;
                }
            }
        } else if len > 0 {
            let s = start as usize;
            let e = s + len as usize;
            if let Some(existing) = self.attr_arena[s..e]
                .iter_mut()
                .find(|a| a.ns == attr.ns && a.local() == attr.local())
            {
                if existing.ns.is_none() && existing.local() == "id" && existing.is_scalar() {
                    old_id = Some(existing.value.clone());
                }
                *existing = attr.clone();
                replaced = true;
            }
        }
        if !replaced {
            self.push_attr_to_node(row, attr);
        }
        if let Some(old) = old_id {
            if new_id.as_deref() != Some(old.as_str()) {
                self.remove_id_index(row, &old);
            }
        }
        if let Some(id) = new_id {
            self.add_id_index(row, &id);
        }
        true
    }

    pub fn set_form_property(&mut self, row: u32, prop: FormProp, value: bool) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        let (set_bit, val_bit) = match prop {
            FormProp::Checked => (FORM_CHECKED_SET, FORM_CHECKED_VAL),
            FormProp::Selected => (FORM_SELECTED_SET, FORM_SELECTED_VAL),
            FormProp::Disabled => (FORM_DISABLED_SET, FORM_DISABLED_VAL),
            FormProp::Required => (FORM_REQUIRED_SET, FORM_REQUIRED_VAL),
            FormProp::ReadOnly => (FORM_READONLY_SET, FORM_READONLY_VAL),
        };
        let form_bits = self.ensure_form_bits();
        form_bits[idx] |= set_bit;
        if value {
            form_bits[idx] |= val_bit;
        } else {
            form_bits[idx] &= !val_bit;
        }
        true
    }

    pub fn set_has_child(&mut self, row: u32, value: bool) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        if value {
            self.packed_flags[idx] |= FLAG_HAS_COMMENT_CHILD;
        }
        true
    }

    pub fn set_selector_state(&mut self, row: u32, state: SelectorState, value: bool) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        if !value && self.state_bits.is_empty() {
            return true;
        }
        let bit = state.bit();
        let state_bits = self.ensure_state_bits();
        if value {
            state_bits[idx] |= bit;
        } else {
            state_bits[idx] &= !bit;
        }
        true
    }

    pub fn set_host_states(&mut self, row: u32, states: &[String]) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        if states.iter().any(|name| !host::valid_host_state_name(name)) {
            return false;
        }
        for name in states {
            if let Some(selector) = name.strip_prefix("functional:") {
                let entry = self.functional_states.entry(row).or_default();
                if !entry.iter().any(|s| s == selector) {
                    entry.push(selector.to_owned());
                }
                continue;
            }
            if let Some(selector) = name.strip_prefix("has-slotted-selector:") {
                let entry = self.slotted_selectors.entry(row).or_default();
                if !entry.iter().any(|s| s == selector) {
                    entry.push(selector.to_owned());
                }
                continue;
            }
            if name == "has-slotted" {
                self.ensure_state_bits()[idx] |= SelectorState::HostHasSlotted.bit();
                continue;
            }
            if let Some(value) = name.strip_prefix("state:") {
                let u16s: Vec<u16> = value.encode_utf16().collect();
                let entry = self.custom_states.entry(row).or_default();
                if !entry.iter().any(|existing| existing == &u16s) {
                    entry.push(u16s);
                }
                continue;
            }
            let state = SelectorState::from_pseudo(name).expect("prevalidated state");
            self.ensure_state_bits()[idx] |= state.bit();
        }
        true
    }

    pub fn set_directionality(&mut self, row: u32, direction: &str) -> bool {
        if !self.is_element(row) {
            return false;
        }
        let rtl = match direction {
            "ltr" => false,
            "rtl" => true,
            _ => return false,
        };
        self.set_selector_state(row, SelectorState::HostDirectionRtl, rtl);
        self.set_selector_state(row, SelectorState::HostDirectionLtr, !rtl);
        true
    }

    pub fn set_custom_element_defined(&mut self, row: u32, defined: bool) -> bool {
        let idx = row as usize;
        if !self.is_element(row) {
            return false;
        }
        if self.node_ns(idx) != NS_HTML {
            return true;
        }
        let custom_name = self.local_name_str(row).contains('-');
        if !custom_name && !self.has_attr(row, "is") {
            self.set_node_ce(idx, CE_UNCUSTOMIZED);
            return true;
        }
        self.set_node_ce(idx, if defined { CE_CUSTOM } else { CE_UNDEFINED });
        true
    }

    // -------------------------------------------------------------------------
    // Internal DOM accessors
    // -------------------------------------------------------------------------

    #[inline]
    fn is_element(&self, node: u32) -> bool {
        self.packed_flags
            .get(node as usize)
            .is_some_and(|&f| (f & KIND_MASK) == KIND_ELEMENT)
    }

    #[inline]
    fn is_html(&self, node: u32) -> bool {
        self.packed_flags
            .get(node as usize)
            .is_some_and(|&f| ((f & NS_MASK) >> NS_SHIFT) == NS_HTML)
    }

    #[inline]
    fn local_name_str(&self, node: u32) -> &str {
        &self.tag_strings[self.local_tag_id[node as usize] as usize]
    }

    #[inline]
    fn qualified_name_str(&self, node: u32) -> &str {
        let id = if self.qual_tag_id.is_empty() {
            self.local_tag_id[node as usize]
        } else {
            self.qual_tag_id[node as usize]
        };
        &self.tag_strings[id as usize]
    }

    #[inline]
    fn is_html_named(&self, node: u32, names: &[&str]) -> bool {
        self.is_html(node) && names.contains(&self.local_name_str(node))
    }

    #[inline]
    fn ns_uri(&self, node: u32) -> Option<&str> {
        let f = *self.packed_flags.get(node as usize)?;
        match (f & NS_MASK) >> NS_SHIFT {
            NS_NONE => None,
            NS_HTML => Some(HTML_NS),
            NS_SVG => Some(SVG_NS),
            _ => self.other_ns.get(&node).map(String::as_str),
        }
    }

    #[inline]
    fn qualified_name_of(&self, node: u32) -> Option<&str> {
        self.is_element(node).then(|| self.qualified_name_str(node))
    }

    fn tag_name_of(&self, node: u32) -> Option<String> {
        let qn = self.qualified_name_of(node)?;
        if self.is_html(node) {
            Some(qn.to_ascii_uppercase())
        } else {
            Some(qn.to_owned())
        }
    }

    #[inline]
    fn has_state(&self, node: u32, state: SelectorState) -> bool {
        (self.state_bits.get(node as usize).copied().unwrap_or(0) & state.bit()) != 0
    }

    #[inline]
    fn find_attr_ns(&self, node: u32, ns: Option<&str>, local: &str) -> Option<&LiteAttr> {
        self.node_attrs(node)
            .iter()
            .find(|a| a.ns.as_deref() == ns && a.local() == local)
    }

    #[inline]
    fn find_attr_qualified(&self, node: u32, name: &str) -> Option<&LiteAttr> {
        self.node_attrs(node).iter().find(|a| a.qualified == name)
    }

    #[inline]
    fn get_attr(&self, node: u32, name: &str) -> Option<&str> {
        self.find_attr_ns(node, None, name)
            .map(|a| a.value.as_str())
    }

    #[inline]
    fn has_attr(&self, node: u32, name: &str) -> bool {
        self.find_attr_ns(node, None, name).is_some()
    }

    #[inline]
    fn form_state(&self, node: u32, prop: FormProp, attr: &str) -> bool {
        let bits = self.form_bits.get(node as usize).copied().unwrap_or(0);
        if bits == 0 {
            return self.has_attr(node, attr);
        }
        let override_val = match prop {
            FormProp::Checked => {
                (bits & FORM_CHECKED_SET != 0).then_some(bits & FORM_CHECKED_VAL != 0)
            }
            FormProp::Selected => {
                (bits & FORM_SELECTED_SET != 0).then_some(bits & FORM_SELECTED_VAL != 0)
            }
            FormProp::Disabled => {
                (bits & FORM_DISABLED_SET != 0).then_some(bits & FORM_DISABLED_VAL != 0)
            }
            FormProp::Required => {
                (bits & FORM_REQUIRED_SET != 0).then_some(bits & FORM_REQUIRED_VAL != 0)
            }
            FormProp::ReadOnly => {
                (bits & FORM_READONLY_SET != 0).then_some(bits & FORM_READONLY_VAL != 0)
            }
        };
        override_val.unwrap_or_else(|| self.has_attr(node, attr))
    }

    #[inline]
    fn parent_of(&self, node: u32) -> Option<u32> {
        let p = self.parent[node as usize];
        (p != NO_NODE).then_some(p)
    }

    #[inline]
    fn prev_elem_sib(&self, node: u32) -> Option<u32> {
        let mut cur = self.prev_sib[node as usize];
        while cur != NO_NODE {
            if self.node_kind(cur as usize) == LiteNodeKind::Element {
                return Some(cur);
            }
            cur = self.prev_sib[cur as usize];
        }
        None
    }

    #[inline]
    fn next_elem_sib(&self, node: u32) -> Option<u32> {
        let mut cur = self.next_sib[node as usize];
        while cur != NO_NODE {
            if self.node_kind(cur as usize) == LiteNodeKind::Element {
                return Some(cur);
            }
            cur = self.next_sib[cur as usize];
        }
        None
    }

    fn element_siblings(&self, node: u32) -> Vec<u32> {
        let Some(p) = self.parent_of(node) else {
            return vec![node];
        };
        let mut out = Vec::new();
        let mut cur = self.first_child[p as usize];
        while cur != NO_NODE {
            if self.node_kind(cur as usize) == LiteNodeKind::Element {
                out.push(cur);
            }
            cur = self.next_sib[cur as usize];
        }
        out
    }

    #[inline]
    fn same_element_type(&self, a: u32, b: u32) -> bool {
        self.ns_uri(a) == self.ns_uri(b)
            && self.local_tag_id[a as usize] == self.local_tag_id[b as usize]
    }

    #[inline]
    fn shadow_host(&self, node: u32) -> Option<u32> {
        self.shadow_hosts.get(&node).copied()
    }

    #[inline]
    fn shadow_root(&self, host: u32) -> Option<u32> {
        self.shadow_roots.get(&host).copied()
    }

    fn shadow_root_of(&self, mut node: u32) -> Option<u32> {
        loop {
            if self.node_kind(node as usize) == LiteNodeKind::ShadowRoot {
                return Some(node);
            }
            let p = self.parent[node as usize];
            if p == NO_NODE {
                return None;
            }
            node = p;
        }
    }

    fn root_of(&self, mut node: u32) -> u32 {
        loop {
            let p = self.parent[node as usize];
            if p == NO_NODE {
                return node;
            }
            node = p;
        }
    }

    fn some_descendant(&self, root: u32, pred: &mut dyn FnMut(u32) -> bool) -> bool {
        let first = self.first_child[root as usize];
        if first == NO_NODE {
            return false;
        }
        let mut cur = first;
        loop {
            if self.node_kind(cur as usize) == LiteNodeKind::Element && pred(cur) {
                return true;
            }
            let fc = self.first_child[cur as usize];
            if fc != NO_NODE {
                cur = fc;
                continue;
            }
            loop {
                if cur == root {
                    return false;
                }
                let ns = self.next_sib[cur as usize];
                if ns != NO_NODE {
                    cur = ns;
                    break;
                }
                let p = self.parent[cur as usize];
                if p == NO_NODE || p == root {
                    return false;
                }
                cur = p;
            }
        }
    }

    fn some_element_child(&self, root: u32, pred: &mut dyn FnMut(u32) -> bool) -> bool {
        let mut cur = self.first_child[root as usize];
        while cur != NO_NODE {
            if self.node_kind(cur as usize) == LiteNodeKind::Element && pred(cur) {
                return true;
            }
            cur = self.next_sib[cur as usize];
        }
        false
    }

    fn some_self_or_descendant(&self, root: u32, pred: &mut dyn FnMut(u32) -> bool) -> bool {
        (self.is_element(root) && pred(root)) || self.some_descendant(root, pred)
    }

    #[inline]
    fn is_strict_descendant(&self, root: u32, mut node: u32) -> bool {
        loop {
            let p = self.parent[node as usize];
            if p == NO_NODE {
                return false;
            }
            if p == root {
                return true;
            }
            node = p;
        }
    }

    #[inline]
    fn is_self_or_descendant(&self, root: u32, node: u32) -> bool {
        node == root || self.is_strict_descendant(root, node)
    }

    fn first_element_by_id(&self, root: u32, id: &str) -> Option<u32> {
        if self.preorder_monotonic {
            let rows = self.id_index.get(id)?;
            return rows
                .iter()
                .copied()
                .find(|&node| self.is_element(node) && self.is_self_or_descendant(root, node));
        }
        let mut found = None;
        self.some_self_or_descendant(root, &mut |node| {
            if let Some(a) = self.find_attr_ns(node, None, "id") {
                if a.is_scalar() && a.value == id {
                    found = Some(node);
                    return true;
                }
            }
            false
        });
        found
    }

    // -------------------------------------------------------------------------
    // HTML / CSS4 semantic helpers (parity with query.rs)
    // -------------------------------------------------------------------------

    fn is_root(&self, node: u32) -> bool {
        self.parent_of(node)
            .is_some_and(|p| self.node_kind(p as usize) == LiteNodeKind::Document)
    }

    fn is_empty(&self, node: u32) -> bool {
        if self.node_has_text(node as usize) {
            return false;
        }
        let mut cur = self.first_child[node as usize];
        while cur != NO_NODE {
            if self.node_kind(cur as usize) == LiteNodeKind::Element {
                return false;
            }
            cur = self.next_sib[cur as usize];
        }
        true
    }

    fn is_link(&self, node: u32) -> bool {
        if self.is_html_named(node, &["a", "area"]) {
            return self.has_attr(node, "href");
        }
        self.node_ns(node as usize) == NS_SVG
            && self.local_name_str(node) == "a"
            && (self.find_attr_ns(node, None, "href").is_some()
                || self.find_attr_ns(node, Some(XLINK_NS), "href").is_some())
    }

    fn is_actually_disabled(&self, node: u32) -> bool {
        if self.form_state(node, FormProp::Disabled, "disabled") {
            return true;
        }
        let mut child = node;
        let mut anc = self.parent_of(node);
        while let Some(a) = anc {
            if self.is_html_named(a, &["fieldset"])
                && self.form_state(a, FormProp::Disabled, "disabled")
            {
                let mut first_legend = None;
                let mut c = self.first_child[a as usize];
                while c != NO_NODE {
                    if self.is_html_named(c, &["legend"]) {
                        first_legend = Some(c);
                        break;
                    }
                    c = self.next_sib[c as usize];
                }
                if first_legend != Some(child) {
                    return true;
                }
            }
            child = a;
            anc = self.parent_of(a);
        }
        false
    }

    fn disabled_state(&self, node: u32) -> Option<bool> {
        if !self.is_html(node) {
            return None;
        }
        match self.local_name_str(node) {
            "button" | "input" | "select" | "textarea" | "fieldset" => {
                Some(self.is_actually_disabled(node))
            }
            "optgroup" => Some(self.form_state(node, FormProp::Disabled, "disabled")),
            "option" => {
                if self.form_state(node, FormProp::Disabled, "disabled") {
                    return Some(true);
                }
                let mut parent = self.parent_of(node);
                if let Some(group) = parent.filter(|&p| self.is_html_named(p, &["optgroup"])) {
                    if self.form_state(group, FormProp::Disabled, "disabled") {
                        return Some(true);
                    }
                    parent = self.parent_of(group);
                }
                Some(
                    parent
                        .filter(|&p| self.is_html_named(p, &["select"]))
                        .is_some_and(|select| self.is_actually_disabled(select)),
                )
            }
            _ => None,
        }
    }

    fn is_required(&self, node: u32) -> bool {
        if !self.is_html(node) {
            return false;
        }
        match self.local_name_str(node) {
            "select" | "textarea" => self.form_state(node, FormProp::Required, "required"),
            "input" => {
                let kind = self.get_attr(node, "type").unwrap_or("text");
                ![
                    "hidden", "range", "color", "button", "submit", "reset", "image",
                ]
                .iter()
                .any(|excluded| kind.eq_ignore_ascii_case(excluded))
                    && self.form_state(node, FormProp::Required, "required")
            }
            _ => false,
        }
    }

    fn is_editable(&self, node: u32) -> bool {
        let mut cur = Some(node);
        while let Some(n) = cur {
            if self.is_element(n) && self.is_html(n) {
                if let Some(value) = self.get_attr(n, "contenteditable") {
                    if value.is_empty()
                        || value.eq_ignore_ascii_case("true")
                        || value.eq_ignore_ascii_case("plaintext-only")
                    {
                        return true;
                    }
                    if value.eq_ignore_ascii_case("false") {
                        return false;
                    }
                }
            }
            cur = self.parent_of(n);
        }
        false
    }

    fn read_write(&self, node: u32) -> bool {
        if !self.is_html(node) {
            return self.is_editable(node);
        }
        match self.local_name_str(node) {
            "input" => {
                let readonly_applies = self.get_attr(node, "type").is_none_or(|kind| {
                    READONLY_INPUT_TYPES
                        .iter()
                        .any(|t| kind.eq_ignore_ascii_case(t))
                        || !KNOWN_INPUT_TYPES
                            .iter()
                            .any(|t| kind.eq_ignore_ascii_case(t))
                });
                readonly_applies
                    && !self.form_state(node, FormProp::ReadOnly, "readonly")
                    && !self.is_actually_disabled(node)
            }
            "textarea" => {
                !self.form_state(node, FormProp::ReadOnly, "readonly")
                    && !self.is_actually_disabled(node)
            }
            _ => self.is_editable(node),
        }
    }

    fn form_owner(&self, control: u32) -> Option<u32> {
        if let Some(id) = self.get_attr(control, "form") {
            if !self.is_first_document() {
                return None;
            }
            return self
                .first_element_by_id(0, id)
                .filter(|&form| self.is_html_named(form, &["form"]));
        }
        let mut anc = self.parent_of(control);
        while let Some(node) = anc {
            if self.is_html_named(node, &["form"]) {
                return Some(node);
            }
            anc = self.parent_of(node);
        }
        None
    }

    fn is_default(&self, node: u32) -> bool {
        if !self.is_html(node) {
            return false;
        }
        match self.local_name_str(node) {
            "option" => return self.has_attr(node, "selected"),
            "input" => {
                let kind = self.get_attr(node, "type").unwrap_or("text");
                if kind.eq_ignore_ascii_case("checkbox") || kind.eq_ignore_ascii_case("radio") {
                    return self.has_attr(node, "checked");
                }
                if !kind.eq_ignore_ascii_case("submit") && !kind.eq_ignore_ascii_case("image") {
                    return false;
                }
            }
            "button" => {
                let kind = self.get_attr(node, "type").unwrap_or("submit");
                if kind.eq_ignore_ascii_case("button") || kind.eq_ignore_ascii_case("reset") {
                    return false;
                }
            }
            _ => return false,
        }
        let Some(form) = self.form_owner(node) else {
            return false;
        };
        if !self.is_first_document() {
            return false;
        }
        let mut default = None;
        self.some_descendant(0, &mut |candidate| {
            if !self.is_html(candidate) || self.form_owner(candidate) != Some(form) {
                return false;
            }
            let kind = self.get_attr(candidate, "type").unwrap_or_default();
            let submitter = match self.local_name_str(candidate) {
                "input" => {
                    kind.eq_ignore_ascii_case("submit") || kind.eq_ignore_ascii_case("image")
                }
                "button" => {
                    !kind.eq_ignore_ascii_case("button") && !kind.eq_ignore_ascii_case("reset")
                }
                _ => false,
            };
            if submitter {
                default = Some(candidate);
                true
            } else {
                false
            }
        });
        default == Some(node)
    }

    fn is_rtl(&self, mut node: u32) -> bool {
        loop {
            if self.is_html(node) {
                if let Some(dir) = self.get_attr(node, "dir") {
                    if dir.eq_ignore_ascii_case("ltr") {
                        return false;
                    }
                    if dir.eq_ignore_ascii_case("rtl") {
                        return true;
                    }
                    if dir.eq_ignore_ascii_case("auto") {
                        return false;
                    }
                } else if self.local_name_str(node) == "bdi"
                    || (self.local_name_str(node) == "input"
                        && self
                            .get_attr(node, "type")
                            .is_some_and(|t| t.eq_ignore_ascii_case("tel")))
                {
                    return false;
                }
            }
            let next = match self.parent_of(node) {
                Some(p) if self.node_kind(p as usize) == LiteNodeKind::ShadowRoot => {
                    self.shadow_host(p)
                }
                Some(p) if self.is_element(p) => Some(p),
                _ => None,
            };
            match next {
                Some(p) => node = p,
                None => return false,
            }
        }
    }

    fn html_control_type(&self, node: u32) -> Option<&str> {
        if !self.is_html(node) {
            return None;
        }
        let kind = self.get_attr(node, "type").unwrap_or_default();
        let (valid, default): (&[&str], &str) = match self.local_name_str(node) {
            "input" => (
                &[
                    "button",
                    "checkbox",
                    "color",
                    "date",
                    "datetime-local",
                    "email",
                    "file",
                    "hidden",
                    "image",
                    "month",
                    "number",
                    "password",
                    "radio",
                    "range",
                    "reset",
                    "search",
                    "submit",
                    "tel",
                    "text",
                    "time",
                    "url",
                    "week",
                ],
                "text",
            ),
            "button" => (&["button", "reset", "submit"], "submit"),
            _ => return None,
        };
        Some(if valid.iter().any(|v| kind.eq_ignore_ascii_case(v)) {
            kind
        } else {
            default
        })
    }

    fn jquery_tag_at(&self, node: u32, mut index: Option<usize>) -> Option<u32> {
        let tag = self.tag_name_of(node)?;
        let root = if self.is_first_document() {
            0
        } else {
            self.root_of(node)
        };
        let mut result = None;
        let mut visit = |candidate: u32| -> bool {
            if self.tag_name_of(candidate).as_deref() != Some(tag.as_str()) {
                return false;
            }
            match &mut index {
                Some(remaining) if *remaining > 0 => {
                    *remaining -= 1;
                    false
                }
                Some(_) => {
                    result = Some(candidate);
                    true
                }
                None => {
                    result = Some(candidate);
                    false
                }
            }
        };
        self.some_self_or_descendant(root, &mut visit);
        result
    }

    fn matches_jquery(&self, node: u32, test: jquery::Test) -> bool {
        let name = self.qualified_name_of(node).unwrap_or_default();
        match test {
            jquery::Test::InputType(expected) => self
                .html_control_type(node)
                .is_some_and(|kind| kind.eq_ignore_ascii_case(expected)),
            jquery::Test::Button => {
                name.eq_ignore_ascii_case("button")
                    || (name.eq_ignore_ascii_case("input")
                        && self
                            .html_control_type(node)
                            .is_some_and(|kind| kind.eq_ignore_ascii_case("button")))
            }
            jquery::Test::Input => ["button", "input", "select", "textarea"]
                .iter()
                .any(|tag| name.eq_ignore_ascii_case(tag)),
            jquery::Test::Header => matches!(name.as_bytes(), [b'h' | b'H', b'1'..=b'6']),
            jquery::Test::Visible(expected) => {
                self.has_state(node, SelectorState::HasOffsetDimensions) == expected
            }
            jquery::Test::Parent => {
                self.first_child[node as usize] != NO_NODE
                    || self.node_has_text(node as usize)
                    || self.node_has_comment(node as usize)
            }
            jquery::Test::TagIndex(index) => usize::try_from(index)
                .is_ok_and(|idx| self.jquery_tag_at(node, Some(idx)) == Some(node)),
            jquery::Test::TagLast => self.jquery_tag_at(node, None) == Some(node),
        }
    }

    fn matches_lang(&self, element: u32, ranges: &[language::LanguageRange]) -> bool {
        let mut cur = Some(element);
        while let Some(node) = cur {
            let lang = self
                .find_attr_ns(node, Some(XML_NS), "lang")
                .map(|a| a.value.as_str())
                .or_else(|| {
                    self.is_html(node)
                        .then(|| self.get_attr(node, "lang"))
                        .flatten()
                });
            if let Some(lang) = lang {
                return language::matches_language(lang, ranges);
            }
            cur = self.parent_of(node).or_else(|| self.shadow_host(node));
        }
        language::matches_language("", ranges)
    }

    fn matches_has_slotted(&self, slot: u32, selector: Option<&Complex>) -> bool {
        if !(self.is_html(slot) && self.local_name_str(slot) == "slot") {
            return false;
        }
        let Some(root) = self.shadow_root_of(slot) else {
            return false;
        };
        let mut stack = vec![slot];
        while let Some(current) = stack.pop() {
            let is_cur_slot = self.is_html(current) && self.local_name_str(current) == "slot";
            let cur_sr = if is_cur_slot {
                self.shadow_root_of(current)
            } else {
                None
            };
            let Some(sr) = cur_sr else {
                if selector.is_none_or(|cx| {
                    let ctx = EvalCtx {
                        scope: Some(current),
                        shadow_scope: None,
                    };
                    self.matches_complex(&ctx, current, cx)
                }) {
                    return true;
                }
                continue;
            };
            let Some(host) = self.shadow_host(sr) else {
                continue;
            };
            let name = self.get_attr(current, "name").unwrap_or_default();
            let mut first = None;
            self.some_descendant(sr, &mut |node| {
                if self.is_html(node)
                    && self.local_name_str(node) == "slot"
                    && self.get_attr(node, "name").unwrap_or_default() == name
                {
                    first = Some(node);
                    true
                } else {
                    false
                }
            });
            let start = stack.len();
            let mut has_assigned_text = false;
            if first == Some(current) {
                let mut c = self.first_child[host as usize];
                while c != NO_NODE {
                    if self.is_element(c) && self.get_attr(c, "slot").unwrap_or_default() == name {
                        stack.push(c);
                    }
                    c = self.next_sib[c as usize];
                }
                if name.is_empty() && self.node_has_text(host as usize) {
                    has_assigned_text = true;
                    if selector.is_none() {
                        return true;
                    }
                }
            }
            if start == stack.len() && !has_assigned_text {
                let mut c = self.first_child[current as usize];
                while c != NO_NODE {
                    if self.is_element(c) {
                        stack.push(c);
                    }
                    c = self.next_sib[c as usize];
                }
                if self.node_has_text(current as usize) && selector.is_none() {
                    return true;
                }
            }
            stack[start..].reverse();
            let _ = root;
        }
        false
    }

    // -------------------------------------------------------------------------
    // Compound & Complex selector matching
    // -------------------------------------------------------------------------

    fn classes_match(&self, node: u32, compound: &Compound) -> bool {
        if compound.classes.is_empty() {
            return true;
        }
        let Some(attr) = self.find_attr_ns(node, None, "class") else {
            return false;
        };
        let quirks = self.quirks_document && !self.xml_document;
        if quirks {
            if attr.is_scalar() {
                return compound.classes.iter().all(|cls| {
                    !cls.is_empty()
                        && attr
                            .value
                            .split([' ', '\t', '\n', '\r', '\x0c'])
                            .any(|token| token.eq_ignore_ascii_case(cls))
                });
            }
            let units = attr.units_cow();
            return compound.classes.iter().all(|cls| {
                let wanted: Vec<u16> = cls.encode_utf16().collect();
                has_class_units_quirks(&units, &wanted)
            });
        }
        if !compound
            .classes
            .iter()
            .all(|cls| !cls.is_empty() && (attr.value == *cls || has_class(&attr.value, cls)))
        {
            return false;
        }
        attr.is_scalar() || {
            let units = attr.units_cow();
            compound.classes.iter().all(|cls| {
                let wanted: Vec<u16> = cls.encode_utf16().collect();
                units::has_class_units(&units, &wanted)
            })
        }
    }

    fn attr_matches(&self, node: u32, a: &Attr) -> bool {
        let html = !self.xml_document && self.is_html(node);
        let name = if html {
            a.html_name.as_deref().unwrap_or(&a.name)
        } else {
            &a.name
        };
        if let AttrMatch::Units(m) = &a.m {
            let xml = self.xml_document;
            let host_html = !xml && html;
            match a.namespace {
                AttributeNamespace::Any => {
                    let wanted = if xml {
                        a.name.clone()
                    } else {
                        a.name.to_ascii_lowercase()
                    };
                    return self.node_attrs(node).iter().any(|attr| {
                        let matches_name = if xml {
                            attr.local() == wanted
                        } else {
                            attr.local().eq_ignore_ascii_case(&wanted)
                        };
                        matches_name
                            && m.matches_case(
                                &attr.units_cow(),
                                !xml && html && units::v3_default_insensitive(&wanted),
                            )
                    });
                }
                AttributeNamespace::Default if !xml => {
                    return self.find_attr_qualified(node, name).map_or_else(
                        || {
                            host_html
                                && m.matches_missing_html(
                                    html && units::v3_default_insensitive(name),
                                )
                        },
                        |attr| {
                            m.matches_case(
                                &attr.units_cow(),
                                html && units::v3_default_insensitive(name),
                            )
                        },
                    );
                }
                AttributeNamespace::Default | AttributeNamespace::Null => {
                    return self.find_attr_ns(node, None, name).is_some_and(|attr| {
                        m.matches_case(
                            &attr.units_cow(),
                            html && units::v3_default_insensitive(name),
                        )
                    });
                }
            }
        }
        if a.namespace == AttributeNamespace::Any {
            return false;
        }
        match self.find_attr_ns(node, None, name) {
            Some(attr) => {
                a.m.matches(&attr.value)
                    && (attr.is_scalar()
                        || units::UnitAttrMatch::scalar(&a.m).matches(&attr.units_cow()))
            }
            None => false,
        }
    }

    fn matches_compound_inner(
        &self,
        ctx: &EvalCtx,
        node: u32,
        c: &Compound,
        is_host: bool,
    ) -> bool {
        if !self.is_element(node) {
            return false;
        }
        match c.namespace {
            TypeNamespace::Default | TypeNamespace::Any => {}
            TypeNamespace::Null if self.ns_uri(node).is_none() => {}
            TypeNamespace::Null | TypeNamespace::Invalid => return false,
        }
        if let Some(tag) = &c.tag {
            let name = self.local_name_str(node);
            if !(name == tag.as_str() || (!self.xml_document && name.eq_ignore_ascii_case(tag))) {
                return false;
            }
        }
        if let Some(id) = &c.id {
            let matched = self
                .find_attr_ns(node, None, "id")
                .is_some_and(|a| a.is_scalar() && a.value == *id);
            if !matched {
                return false;
            }
        }
        if !self.classes_match(node, c) {
            return false;
        }
        if c.attrs.iter().any(|a| !self.attr_matches(node, a)) {
            return false;
        }
        c.pseudos.iter().all(|p| {
            if is_host {
                self.matches_host_pseudo(ctx, node, p)
            } else {
                self.matches_pseudo(ctx, node, p)
            }
        })
    }

    fn matches_host_pseudo(&self, ctx: &EvalCtx, host: u32, pseudo: &Pseudo) -> bool {
        let Pseudo::Host {
            selectors,
            contextual,
        } = pseudo
        else {
            return self.matches_pseudo(ctx, host, pseudo);
        };
        if self.shadow_root(host).is_none()
            || ctx
                .shadow_scope
                .is_some_and(|scope| self.shadow_host(scope) != Some(host))
        {
            return false;
        }
        let Some(selectors) = selectors else {
            return true;
        };
        let mut candidate = Some(host);
        while let Some(element) = candidate {
            if selectors
                .iter()
                .any(|selector| self.matches_complex(ctx, element, selector))
            {
                return true;
            }
            if !contextual {
                break;
            }
            candidate = if element == host {
                self.parent_of(host)
            } else {
                self.parent_of(element)
                    .or_else(|| self.shadow_host(element))
            };
            while candidate.is_some_and(|anc| !self.is_element(anc)) {
                candidate =
                    candidate.and_then(|anc| self.parent_of(anc).or_else(|| self.shadow_host(anc)));
            }
        }
        false
    }

    fn child_index(&self, node: u32) -> i64 {
        let mut idx = 1i64;
        let mut cur = node;
        while let Some(prev) = self.prev_elem_sib(cur) {
            idx += 1;
            cur = prev;
        }
        idx
    }

    fn child_last_index(&self, node: u32) -> i64 {
        let mut idx = 1i64;
        let mut cur = node;
        while let Some(next) = self.next_elem_sib(cur) {
            idx += 1;
            cur = next;
        }
        idx
    }

    fn is_first_of_type(&self, node: u32) -> bool {
        let mut cur = node;
        while let Some(prev) = self.prev_elem_sib(cur) {
            if self.same_element_type(prev, node) {
                return false;
            }
            cur = prev;
        }
        true
    }

    fn is_last_of_type(&self, node: u32) -> bool {
        let mut cur = node;
        while let Some(next) = self.next_elem_sib(cur) {
            if self.same_element_type(next, node) {
                return false;
            }
            cur = next;
        }
        true
    }

    fn type_index(&self, node: u32) -> i64 {
        let mut idx = 1i64;
        let mut cur = node;
        while let Some(prev) = self.prev_elem_sib(cur) {
            if self.same_element_type(prev, node) {
                idx += 1;
            }
            cur = prev;
        }
        idx
    }

    fn type_last_index(&self, node: u32) -> i64 {
        let mut idx = 1i64;
        let mut cur = node;
        while let Some(next) = self.next_elem_sib(cur) {
            if self.same_element_type(next, node) {
                idx += 1;
            }
            cur = next;
        }
        idx
    }

    fn matches_pseudo(&self, ctx: &EvalCtx, node: u32, p: &Pseudo) -> bool {
        match p {
            Pseudo::Unknown(unknown)
                if unknown.name.eq_ignore_ascii_case("current")
                    || unknown
                        .name
                        .eq_ignore_ascii_case("active-view-transition-type") =>
            {
                let arg = unknown.arg.as_deref().unwrap_or("");
                self.functional_states.get(&node).is_some_and(|v| {
                    v.iter().any(|s| {
                        s.strip_prefix(':')
                            .and_then(|rest| rest.strip_suffix(')'))
                            .and_then(|rest| rest.split_once('('))
                            .is_some_and(|(name, a)| {
                                a == arg
                                    && name.len() == unknown.name.len()
                                    && name
                                        .bytes()
                                        .zip(unknown.name.bytes())
                                        .all(|(x, y)| x == y.to_ascii_lowercase())
                            })
                    })
                })
            }
            Pseudo::State(value) => self
                .custom_states
                .get(&node)
                .is_some_and(|v| v.iter().any(|s| s == value)),
            Pseudo::Heading(levels) => {
                matches!(
                    self.local_name_str(node).as_bytes(),
                    [b'h', digit @ b'1'..=b'6'] if levels & (1 << (*digit - b'1')) != 0
                ) && self.is_html(node)
            }
            Pseudo::FirstChild => self.prev_elem_sib(node).is_none(),
            Pseudo::LastChild => self.next_elem_sib(node).is_none(),
            Pseudo::OnlyChild => {
                self.prev_elem_sib(node).is_none() && self.next_elem_sib(node).is_none()
            }
            Pseudo::FirstOfType => self.is_first_of_type(node),
            Pseudo::LastOfType => self.is_last_of_type(node),
            Pseudo::OnlyOfType => self.is_first_of_type(node) && self.is_last_of_type(node),
            Pseudo::NthChild(a, b) => nth_match(*a, *b, self.child_index(node)),
            Pseudo::NthLastChild(a, b) => nth_match(*a, *b, self.child_last_index(node)),
            Pseudo::NthChildOf(a, b, of) | Pseudo::NthLastChildOf(a, b, of) => {
                let matches_of = |c: u32| of.iter().any(|cx| self.matches_complex(ctx, c, cx));
                if !matches_of(node) {
                    return false;
                }
                let sibs: Vec<u32> = self
                    .element_siblings(node)
                    .into_iter()
                    .filter(|&c| c == node || matches_of(c))
                    .collect();
                let last = matches!(p, Pseudo::NthLastChildOf(..));
                sibs.iter().position(|&c| c == node).is_some_and(|idx| {
                    let index = if last {
                        sibs.len() as i64 - idx as i64
                    } else {
                        idx as i64 + 1
                    };
                    nth_match(*a, *b, index)
                })
            }
            Pseudo::NthOfType(a, b) => nth_match(*a, *b, self.type_index(node)),
            Pseudo::NthLastOfType(a, b) => nth_match(*a, *b, self.type_last_index(node)),
            Pseudo::Empty => self.is_empty(node),
            Pseudo::Root => self.is_root(node),
            Pseudo::Scope => ctx
                .scope
                .map_or_else(|| self.is_root(node), |scope| node == scope),
            Pseudo::Checked => {
                let ln = self.local_name_str(node);
                if ln == "option" {
                    self.form_state(node, FormProp::Selected, "selected")
                } else {
                    ln == "input"
                        && self.get_attr(node, "type").is_some_and(|kind| {
                            kind.eq_ignore_ascii_case("checkbox")
                                || kind.eq_ignore_ascii_case("radio")
                        })
                        && self.form_state(node, FormProp::Checked, "checked")
                }
            }
            Pseudo::Disabled => self.disabled_state(node) == Some(true),
            Pseudo::Enabled => self.disabled_state(node) == Some(false),
            Pseudo::Required => self.is_required(node),
            Pseudo::Optional => {
                self.is_html(node)
                    && matches!(
                        self.local_name_str(node),
                        "button" | "input" | "select" | "textarea"
                    )
                    && !self.is_required(node)
            }
            Pseudo::ReadOnly => !self.read_write(node),
            Pseudo::ReadWrite => self.read_write(node),
            Pseudo::Selected => self.form_state(node, FormProp::Selected, "selected"),
            Pseudo::Link => self.is_link(node),
            Pseudo::Host { .. } => ctx
                .shadow_scope
                .and_then(|scope| self.shadow_host(scope))
                .is_some_and(|host| self.matches_host_pseudo(ctx, host, p)),
            Pseudo::Unknown(_) | Pseudo::JqueryPosition(_) => false,
            Pseudo::Is(list)
            | Pseudo::Matches(list)
            | Pseudo::Where(list)
            | Pseudo::WebkitAny(list) => list
                .iter()
                .any(|cx| self.matches_chain(ctx, node, cx, cx.rest.len(), None)),
            Pseudo::Not(list) => !list
                .iter()
                .any(|cx| self.matches_chain(ctx, node, cx, cx.rest.len(), None)),
            Pseudo::Has(list) => list.iter().any(|rel| self.has_match(ctx, node, rel)),
            Pseudo::Defined => self.node_ce(node as usize) != CE_UNDEFINED,
            Pseudo::Open(open) => {
                matches!(self.local_name_str(node), "details" | "dialog")
                    && self.is_html(node)
                    && self.has_attr(node, "open") == *open
                    || if *open {
                        self.has_state(node, SelectorState::Open)
                    } else {
                        self.has_state(node, SelectorState::Closed)
                    }
            }
            Pseudo::HostState(SelectorState::Modal) => {
                self.has_state(node, SelectorState::Modal)
                    || self.has_state(node, SelectorState::Fullscreen)
            }
            Pseudo::HostState(SelectorState::PopoverOpen) => {
                self.has_attr(node, "popover") && self.has_state(node, SelectorState::PopoverOpen)
            }
            Pseudo::HostState(SelectorState::Visited) => {
                self.is_link(node) && self.has_state(node, SelectorState::Visited)
            }
            Pseudo::HostState(SelectorState::Default) => {
                self.is_default(node) || self.has_state(node, SelectorState::Default)
            }
            Pseudo::HostState(state) => self.has_state(node, *state),
            Pseudo::HasSlotted(selector, source) => {
                let host_match = if let Some(source) = source {
                    self.slotted_selectors
                        .get(&node)
                        .is_some_and(|v| v.iter().any(|s| s == source))
                } else {
                    self.has_state(node, SelectorState::HostHasSlotted)
                };
                host_match || self.matches_has_slotted(node, selector.as_deref())
            }
            Pseudo::Fullscreen => self.has_state(node, SelectorState::Fullscreen),
            Pseudo::Lang(ranges) => self.matches_lang(node, ranges),
            Pseudo::Dir(rtl) => rtl.is_some_and(|rtl| {
                let host_rtl = self.has_state(node, SelectorState::HostDirectionRtl);
                let host_ltr = self.has_state(node, SelectorState::HostDirectionLtr);
                if host_rtl || host_ltr {
                    host_rtl == rtl
                } else {
                    self.is_rtl(node) == rtl
                }
            }),
            Pseudo::Jquery(test) => self.matches_jquery(node, *test),
            Pseudo::Extension(cb, _) => match cb {
                SelectorCallback::Stub => false,
                SelectorCallback::LocalName(expected) => self.local_name_str(node) == *expected,
                SelectorCallback::Const(val) => *val,
            },
        }
    }

    fn matches_complex(&self, ctx: &EvalCtx, node: u32, cx: &Complex) -> bool {
        self.matches_chain(ctx, node, cx, cx.rest.len(), None)
    }

    fn matches_chain(
        &self,
        ctx: &EvalCtx,
        node: u32,
        cx: &Complex,
        k: usize,
        scope: Option<&(Combinator, u32)>,
    ) -> bool {
        if !self.matches_compound_inner(ctx, node, compound_at(cx, k), false) {
            return false;
        }
        self.continue_chain(ctx, node, cx, k, scope)
    }

    fn matches_shadow_host_chain(
        &self,
        ctx: &EvalCtx,
        host: u32,
        cx: &Complex,
        k: usize,
        scope: Option<&(Combinator, u32)>,
    ) -> bool {
        let compound = compound_at(cx, k);
        compound
            .pseudos
            .iter()
            .any(|p| matches!(p, Pseudo::Host { .. }))
            && self.matches_compound_inner(ctx, host, compound, true)
            && self.continue_chain(ctx, host, cx, k, scope)
    }

    fn continue_chain(
        &self,
        ctx: &EvalCtx,
        node: u32,
        cx: &Complex,
        k: usize,
        scope: Option<&(Combinator, u32)>,
    ) -> bool {
        if k == 0 {
            return match scope {
                None => true,
                Some((comb, el)) => self.relates_to_scope(node, comb, *el),
            };
        }
        match &cx.rest[k - 1].0 {
            Combinator::Child => {
                self.parent_of(node)
                    .is_some_and(|parent| match self.node_kind(parent as usize) {
                        LiteNodeKind::Element => self.matches_chain(ctx, parent, cx, k - 1, scope),
                        LiteNodeKind::ShadowRoot => self.shadow_host(parent).is_some_and(|host| {
                            self.matches_shadow_host_chain(ctx, host, cx, k - 1, scope)
                        }),
                        _ => false,
                    })
            }
            Combinator::Descendant => {
                let mut cur = self.parent_of(node);
                while let Some(anc) = cur {
                    match self.node_kind(anc as usize) {
                        LiteNodeKind::Element => {
                            if self.matches_chain(ctx, anc, cx, k - 1, scope) {
                                return true;
                            }
                        }
                        LiteNodeKind::ShadowRoot => {
                            if self.shadow_host(anc).is_some_and(|host| {
                                self.matches_shadow_host_chain(ctx, host, cx, k - 1, scope)
                            }) {
                                return true;
                            }
                            return false;
                        }
                        _ => return false,
                    }
                    cur = self.parent_of(anc);
                }
                false
            }
            Combinator::Adjacent => self
                .prev_elem_sib(node)
                .is_some_and(|prev| self.matches_chain(ctx, prev, cx, k - 1, scope)),
            Combinator::GeneralSibling => {
                let mut cur = self.prev_elem_sib(node);
                while let Some(prev) = cur {
                    if self.matches_chain(ctx, prev, cx, k - 1, scope) {
                        return true;
                    }
                    cur = self.prev_elem_sib(prev);
                }
                false
            }
            // Host queries accept `||` syntactically but never match it (matching HostSnapshot).
            Combinator::Column => false,
            Combinator::Custom(_, resolver) => match resolver {
                Some(CombinatorCallback::Identity) => {
                    self.matches_chain(ctx, node, cx, k - 1, scope)
                }
                _ => false,
            },
        }
    }

    fn relates_to_scope(&self, node: u32, comb: &Combinator, el: u32) -> bool {
        match comb {
            Combinator::Child => self.parent_of(node) == Some(el),
            Combinator::Adjacent => self.prev_elem_sib(node) == Some(el),
            Combinator::GeneralSibling => {
                let mut prev = self.prev_elem_sib(node);
                while let Some(s) = prev {
                    if s == el {
                        return true;
                    }
                    prev = self.prev_elem_sib(s);
                }
                false
            }
            Combinator::Descendant => {
                let mut anc = self.parent_of(node);
                while let Some(a) = anc {
                    if a == el {
                        return true;
                    }
                    anc = self.parent_of(a);
                }
                false
            }
            Combinator::Custom(_, Some(CombinatorCallback::Identity)) => node == el,
            Combinator::Column | Combinator::Custom(..) => false,
        }
    }

    fn has_match(&self, ctx: &EvalCtx, node: u32, rel: &RelativeSelector) -> bool {
        let scope = (rel.combinator.clone(), node);
        let k = rel.complex.rest.len();
        if k == 0 && matches!(rel.combinator, Combinator::Child) {
            return self.some_element_child(node, &mut |child| {
                self.matches_compound_inner(ctx, child, &rel.complex.first, false)
            });
        }
        let mut target = |x: u32| self.matches_chain(ctx, x, &rel.complex, k, Some(&scope));
        if matches!(rel.combinator, Combinator::Custom(..) | Combinator::Column)
            || rel
                .complex
                .rest
                .iter()
                .any(|(c, _)| matches!(c, Combinator::Custom(..) | Combinator::Column))
        {
            let root = self.root_of(node);
            return self.some_self_or_descendant(root, &mut target);
        }
        match rel.combinator {
            Combinator::Custom(..) | Combinator::Column => false,
            Combinator::Adjacent => self
                .next_elem_sib(node)
                .is_some_and(|sib| self.some_self_or_descendant(sib, &mut target)),
            Combinator::GeneralSibling => {
                let mut sib = self.next_elem_sib(node);
                while let Some(s) = sib {
                    if self.some_self_or_descendant(s, &mut target) {
                        return true;
                    }
                    sib = self.next_elem_sib(s);
                }
                false
            }
            Combinator::Child | Combinator::Descendant => self.some_descendant(node, &mut target),
        }
    }

    // -------------------------------------------------------------------------
    // Bulk `:has()` route planner (parity with Candidates::BulkHas)
    // -------------------------------------------------------------------------

    fn try_bulk_class_has(&self, root: u32, plan: &CompiledSelector) -> Option<Vec<u32>> {
        use nwsapi_has::has_policy::{Features, HostFeatures, Route};
        if self.node_kind(root as usize) != LiteNodeKind::Document {
            return None;
        }
        let (anchor, witness, relationship, attributes, dense_inverse) =
            class_has_parts(&plan.0.selectors)?;
        let mut anchors = Vec::new();
        let mut witnesses = Vec::new();
        let match_ca = |node: u32, compound: &Compound| -> bool {
            self.classes_match(node, compound)
                && compound.attrs.iter().all(|a| self.attr_matches(node, a))
        };
        self.some_descendant(root, &mut |node| {
            if match_ca(node, anchor) {
                anchors.push(node);
            }
            if match_ca(node, witness) {
                witnesses.push(node);
            }
            false
        });
        if anchors.is_empty() || witnesses.is_empty() {
            return Some(Vec::new());
        }
        let mut features = Features {
            relationship,
            anchors: u32::try_from(anchors.len()).unwrap_or(u32::MAX),
            witnesses: u32::try_from(witnesses.len()).unwrap_or(u32::MAX),
            sibling_anchors: true,
            attributes,
            dense_inverse,
        };
        let planner = self.bulk_has_planner.as_ref();
        let host_policy = (planner.is_none() && !self.xml_document && !self.quirks_document)
            .then_some(self.bulk_has_host_policy)
            .flatten()
            .map(|host| {
                nwsapi_has::has_policy::choose_host(
                    host,
                    HostFeatures {
                        anchors: features.anchors,
                        witnesses: features.witnesses,
                        attributes: features.attributes,
                        dense_inverse: features.dense_inverse,
                    },
                )
            });
        let default_route = host_policy.unwrap_or_else(|| NATIVE_HAS_POLICY.choose(features));
        if self.route_planner && (planner.is_some() || default_route == Route::Forward) {
            let p0 = self.parent_of(anchors[0]);
            features.sibling_anchors = anchors.iter().all(|&a| self.parent_of(a) == p0);
            let route = planner.map_or_else(
                || host_policy.unwrap_or_else(|| NATIVE_HAS_POLICY.choose(features)),
                |choose| choose.choose(features),
            );
            if route == Route::Forward {
                let mut out = Vec::new();
                for &a in &anchors {
                    let matched = match relationship {
                        nwsapi_has::Relationship::Descendant => {
                            self.some_descendant(a, &mut |h| match_ca(h, witness))
                        }
                        nwsapi_has::Relationship::Child => {
                            self.some_element_child(a, &mut |h| match_ca(h, witness))
                        }
                    };
                    if matched {
                        out.push(a);
                    }
                }
                return Some(out);
            }
        }
        let word_count = self.packed_flags.len().div_ceil(64);
        let mut anchor_bits = vec![0u64; word_count];
        let mut matched_bits = vec![0u64; word_count];
        for &a in &anchors {
            let idx = a as usize;
            anchor_bits[idx >> 6] |= 1u64 << (idx & 63);
        }
        for &w in &witnesses {
            match relationship {
                nwsapi_has::Relationship::Child => {
                    if let Some(p) = self.parent_of(w) {
                        let idx = p as usize;
                        if (anchor_bits[idx >> 6] & (1u64 << (idx & 63))) != 0 {
                            matched_bits[idx >> 6] |= 1u64 << (idx & 63);
                        }
                    }
                }
                nwsapi_has::Relationship::Descendant => {
                    let mut cur = self.parent_of(w);
                    while let Some(p) = cur {
                        let idx = p as usize;
                        if (anchor_bits[idx >> 6] & (1u64 << (idx & 63))) != 0 {
                            matched_bits[idx >> 6] |= 1u64 << (idx & 63);
                        }
                        cur = self.parent_of(p);
                    }
                }
            }
        }
        Some(
            anchors
                .into_iter()
                .filter(|&a| {
                    let idx = a as usize;
                    (matched_bits[idx >> 6] & (1u64 << (idx & 63))) != 0
                })
                .collect(),
        )
    }

    // -------------------------------------------------------------------------
    // Public query & traversal entrypoints
    // -------------------------------------------------------------------------

    fn document_id_seed_matches(&self, root: u32, node: u32, selector: &Complex) -> bool {
        let subject = selector
            .rest
            .last()
            .map_or(&selector.first, |(_, compound)| compound);
        subject
            .id_is_candidate
            .then_some(subject.id.as_deref())
            .flatten()
            .is_none_or(|id| self.first_element_by_id(root, id) == Some(node))
    }

    fn matches_plan_arm(
        &self,
        ctx: &EvalCtx,
        plan: &CompiledSelector,
        node: u32,
        index: usize,
    ) -> bool {
        let mut count = 0usize;
        let positions_match = plan.0.positions.as_ref().is_none_or(|positions| {
            positions[index].iter().all(|step| {
                if !self.matches_complex(ctx, node, &step.prefix) {
                    return false;
                }
                let ok = step.position.matches(count);
                count += 1;
                ok
            })
        });
        positions_match && self.matches_complex(ctx, node, &plan.0.selectors[index])
    }

    fn matches_plan(&self, plan: &CompiledSelector, node: u32, scope: Option<u32>) -> bool {
        let ctx = EvalCtx {
            scope,
            shadow_scope: None,
        };
        if plan.0.positions.is_some() {
            return (0..plan.0.selectors.len())
                .any(|index| self.matches_plan_arm(&ctx, plan, node, index));
        }
        plan.0
            .selectors
            .iter()
            .any(|selector| self.matches_complex(&ctx, node, selector))
    }

    fn visit_preorder_tag_matches(&self, wanted_id: u32, mut on_match: impl FnMut(u32) -> bool) {
        let tags = &self.local_tag_id;
        let len = tags.len();
        let mut i = 1usize;
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::{u32x4_bitmask, u32x4_eq, u32x4_splat, v128, v128_load};
            let needle = u32x4_splat(wanted_id);
            let ptr = tags.as_ptr();
            while i + 4 <= len {
                // SAFETY: `i + 4 <= tags.len()`, so 4 `u32` elements (16 bytes) are readable
                // at `ptr.add(i)`, and WASM `v128_load` natively handles unaligned loads.
                #[allow(clippy::cast_ptr_alignment)]
                let chunk = unsafe { v128_load(ptr.add(i).cast::<v128>()) };
                let mut mask = u32x4_bitmask(u32x4_eq(chunk, needle));
                while mask != 0 {
                    let tz = mask.trailing_zeros() as usize;
                    if on_match((i + tz) as u32) {
                        return;
                    }
                    mask &= mask - 1;
                }
                i += 4;
            }
        }
        while i < len {
            if tags[i] == wanted_id && on_match(i as u32) {
                return;
            }
            i += 1;
        }
    }

    fn visit_selected(
        &self,
        plan: &CompiledSelector,
        root: u32,
        mut stop: impl FnMut(u32) -> bool,
    ) {
        let scope = self.is_element(root).then_some(root);
        let ctx = EvalCtx {
            scope,
            shadow_scope: None,
        };
        let document_id_seed =
            self.node_kind(root as usize) == LiteNodeKind::Document && !self.ids_dupes;
        let Some(positions) = &plan.0.positions else {
            // O(1) `#id` index fast path for single-branch ID-anchored selectors
            // when node indices are in strict DFS preorder.
            if self.preorder_monotonic && plan.0.selectors.len() == 1 {
                let selector = &plan.0.selectors[0];
                let subject = selector
                    .rest
                    .last()
                    .map_or(&selector.first, |(_, compound)| compound);
                if subject.id_is_candidate {
                    if let Some(id) = subject.id.as_deref() {
                        if let Some(rows) = self.id_index.get(id) {
                            for &node in rows {
                                if !self.is_element(node) || !self.is_strict_descendant(root, node)
                                {
                                    continue;
                                }
                                if (!document_id_seed
                                    || self.document_id_seed_matches(root, node, selector))
                                    && self.matches_complex(&ctx, node, selector)
                                    && stop(node)
                                {
                                    return;
                                }
                            }
                        }
                        return;
                    }
                }
                // Linear / WASM simd128 preorder tag-ID scan when scanning from root 0
                // with no shadow roots (all indices `1..len` are strict descendants of 0).
                if root == 0 && !self.has_shadow_root {
                    if let Some(tag) = subject.tag.as_deref() {
                        let mut matched_tag_id = 0u32;
                        let mut match_count = 0u32;
                        for (tid, name) in self.tag_strings.iter().enumerate().skip(1) {
                            if name == tag || (!self.xml_document && name.eq_ignore_ascii_case(tag))
                            {
                                matched_tag_id = tid as u32;
                                match_count += 1;
                                if match_count > 1 {
                                    break;
                                }
                            }
                        }
                        if match_count == 0 {
                            return;
                        }
                        if match_count == 1 {
                            let pure_tag = selector.rest.is_empty()
                                && matches!(
                                    subject.namespace,
                                    TypeNamespace::Default | TypeNamespace::Any
                                )
                                && subject.id.is_none()
                                && subject.classes.is_empty()
                                && subject.attrs.is_empty()
                                && subject.pseudos.is_empty();
                            if pure_tag {
                                self.visit_preorder_tag_matches(matched_tag_id, &mut stop);
                            } else {
                                self.visit_preorder_tag_matches(matched_tag_id, |node| {
                                    (!document_id_seed
                                        || self.document_id_seed_matches(root, node, selector))
                                        && self.matches_complex(&ctx, node, selector)
                                        && stop(node)
                                });
                            }
                            return;
                        }
                    }
                }
            }
            self.some_descendant(root, &mut |node| {
                let selected = plan.0.selectors.iter().any(|selector| {
                    (!document_id_seed || self.document_id_seed_matches(root, node, selector))
                        && self.matches_complex(&ctx, node, selector)
                });
                selected && stop(node)
            });
            return;
        };
        let mut counts = vec![0usize; positions.len()];
        self.some_descendant(root, &mut |node| {
            let mut selected = false;
            for ((selector, filters), count) in plan
                .0
                .selectors
                .iter()
                .zip(positions.iter())
                .zip(&mut counts)
            {
                if !document_id_seed || self.document_id_seed_matches(root, node, selector) {
                    let mut branch_matches = true;
                    for filter in filters {
                        if !self.matches_complex(&ctx, node, &filter.prefix) {
                            branch_matches = false;
                            break;
                        }
                        let accepts = filter.position.matches(*count);
                        *count += 1;
                        if !accepts {
                            branch_matches = false;
                            break;
                        }
                    }
                    selected |= branch_matches && self.matches_complex(&ctx, node, selector);
                }
            }
            selected && stop(node)
        });
    }

    fn target_matches(&self, target: TraversalTarget<'_>, node: u32, index: usize) -> bool {
        match target {
            TraversalTarget::Index(wanted) => index == wanted,
            TraversalTarget::Selector(plan) => self.matches_plan(plan, node, Some(node)),
        }
    }

    fn walk_elements(
        &self,
        node: u32,
        target: TraversalTarget<'_>,
        mut step: impl FnMut(u32) -> Option<u32>,
    ) -> Option<u32> {
        let mut current = node;
        for index in 0.. {
            current = step(current)?;
            if self.target_matches(target, current, index) {
                return Some(current);
            }
        }
        None
    }

    fn traverse(
        &self,
        method: &str,
        context: u32,
        selector: Option<&CompiledSelector>,
        index: Option<usize>,
    ) -> Option<u32> {
        if (context as usize) >= self.packed_flags.len() {
            return None;
        }
        let target = match (selector, index) {
            (Some(plan), None) => Some(TraversalTarget::Selector(plan)),
            (None, Some(idx)) => Some(TraversalTarget::Index(idx)),
            (None, None) if method == "down" => None,
            _ => return None,
        };
        match method {
            "up" => self.walk_elements(context, target?, |n| {
                self.parent_of(n).filter(|&p| self.is_element(p))
            }),
            "next" => self.walk_elements(context, target?, |n| self.next_elem_sib(n)),
            "previous" => self.walk_elements(context, target?, |n| self.prev_elem_sib(n)),
            "down" => {
                let mut found = None;
                if let Some(target) = target {
                    if self.target_matches(target, context, 0) {
                        return Some(context);
                    }
                    let mut idx = 0usize;
                    self.some_descendant(context, &mut |candidate| {
                        idx += 1;
                        if !self.target_matches(target, candidate, idx) {
                            return false;
                        }
                        found = Some(candidate);
                        true
                    });
                } else {
                    self.some_element_child(context, &mut |child| {
                        found = Some(child);
                        true
                    });
                }
                found
            }
            _ => None,
        }
    }

    pub fn query_into(
        &self,
        method: &str,
        plan: &CompiledSelector,
        context: u32,
        out: &mut Vec<u32>,
    ) -> bool {
        out.clear();
        if self.has_shadow_root {
            let complete_document_ancestry = self.is_first_document();
            let supported_in_shadow = if host::plan_has_pseudo_element(plan) {
                host::supported_plan_with_pseudo_elements(plan)
            } else {
                plan.0.selectors.iter().all(|selector| {
                    host::supported_selector(selector, true, complete_document_ancestry)
                })
            };
            if !supported_in_shadow {
                return false;
            }
        }
        if let Some(traversal) = method.strip_prefix("traverse:") {
            let Some((direction, target)) = traversal.split_once(':') else {
                return false;
            };
            let result = match target {
                "none" => self.traverse(direction, context, None, None),
                "selector" => self.traverse(direction, context, Some(plan), None),
                value if value.starts_with("index:") => {
                    let Some(parsed) = value.strip_prefix("index:").and_then(|s| s.parse().ok())
                    else {
                        return false;
                    };
                    self.traverse(direction, context, None, Some(parsed))
                }
                _ => return false,
            };
            if let Some(node) = result {
                out.push(node);
            }
            return true;
        }
        if (context as usize) >= self.packed_flags.len() {
            return false;
        }
        match method {
            "match" => {
                if self.matches_plan(plan, context, Some(context)) {
                    out.push(context);
                }
                true
            }
            "closest" => {
                let mut cur = Some(context);
                while let Some(el) = cur.filter(|&n| self.is_element(n)) {
                    if self.matches_plan(plan, el, Some(context)) {
                        out.push(el);
                        return true;
                    }
                    cur = self.parent_of(el);
                }
                true
            }
            "first" => {
                self.visit_selected(plan, context, |node| {
                    out.push(node);
                    true
                });
                true
            }
            "select" => {
                if let Some(bulk) = self.try_bulk_class_has(context, plan) {
                    out.extend(bulk);
                    return true;
                }
                self.visit_selected(plan, context, |node| {
                    out.push(node);
                    false
                });
                true
            }
            _ => false,
        }
    }

    #[must_use]
    pub fn query(&self, method: &str, plan: &CompiledSelector, context: u32) -> Option<Vec<u32>> {
        let mut out = Vec::new();
        self.query_into(method, plan, context, &mut out)
            .then_some(out)
    }
}

struct EvalCtx {
    scope: Option<u32>,
    shadow_scope: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn form_prop_readonly_override_updates_read_only_and_read_write() {
        let mut snap = LiteHostSnapshot::default();
        assert_eq!(snap.push(None, None, None, false, true, false), Some(0));
        assert_eq!(
            snap.push(Some(0), Some("input"), None, false, false, false),
            Some(1)
        );
        assert_eq!(
            snap.push(Some(0), Some("input"), None, false, false, false),
            Some(2)
        );
        assert!(snap.set_attribute(2, None, &utf16("readonly"), &utf16("")));

        let ro = CompiledSelector::parse_host_units_with_operator_grammar(
            &utf16("input:read-only"),
            false,
            false,
            None,
            true,
            None,
        )
        .expect("valid :read-only");
        let rw = CompiledSelector::parse_host_units_with_operator_grammar(
            &utf16("input:read-write"),
            false,
            false,
            None,
            true,
            None,
        )
        .expect("valid :read-write");

        assert_eq!(snap.query("select", &ro, 0), Some(vec![2]));
        assert_eq!(snap.query("select", &rw, 0), Some(vec![1]));

        assert!(snap.set_form_property(1, FormProp::ReadOnly, true));
        assert!(snap.set_form_property(2, FormProp::ReadOnly, false));
        assert_eq!(snap.query("select", &ro, 0), Some(vec![1]));
        assert_eq!(snap.query("select", &rw, 0), Some(vec![2]));
    }

    #[test]
    fn id_index_tracks_updates_removals_and_duplicates() {
        let mut snap = LiteHostSnapshot::default();
        assert_eq!(snap.push(None, None, None, false, true, false), Some(0));
        assert_eq!(
            snap.push(Some(0), Some("div"), None, false, false, false),
            Some(1)
        );
        assert_eq!(
            snap.push(Some(0), Some("div"), None, false, false, false),
            Some(2)
        );
        assert!(snap.set_attribute(1, None, &utf16("id"), &utf16("target")));
        assert!(snap.set_attribute(2, None, &utf16("id"), &utf16("target")));

        let by_id = CompiledSelector::parse_host_units_with_operator_grammar(
            &utf16("#target"),
            false,
            false,
            None,
            true,
            None,
        )
        .expect("valid #target");

        assert_eq!(snap.query("select", &by_id, 0), Some(vec![1, 2]));
        snap.set_ids_dupes(false);
        assert_eq!(snap.query("select", &by_id, 0), Some(vec![1]));
        snap.set_ids_dupes(true);

        // Patching id on node 1 updates the index immediately.
        assert!(snap.patch_ordinary_attribute(1, "id", Some("other")));
        assert_eq!(snap.query("select", &by_id, 0), Some(vec![2]));

        // Removing id on node 2 clears it from the index.
        assert!(snap.patch_ordinary_attribute(2, "id", None));
        assert_eq!(snap.query("select", &by_id, 0), Some(vec![]));
    }

    #[test]
    fn id_index_preserves_document_order_on_non_preorder_pushes() {
        let mut snap = LiteHostSnapshot::default();
        assert_eq!(snap.push(None, None, None, false, true, false), Some(0));
        assert_eq!(
            snap.push(Some(0), Some("div"), None, false, false, false),
            Some(1)
        );
        assert_eq!(
            snap.push(Some(0), Some("div"), None, false, false, false),
            Some(2)
        );
        // Push child of second sibling (node 2) BEFORE child of first sibling (node 1).
        // Document order is: 0 -> 1 -> 4 -> 2 -> 3.
        assert_eq!(
            snap.push(Some(2), Some("span"), None, false, false, false),
            Some(3)
        );
        assert_eq!(
            snap.push(Some(1), Some("span"), None, false, false, false),
            Some(4)
        );
        assert!(snap.set_attribute(3, None, &utf16("id"), &utf16("dup")));
        assert!(snap.set_attribute(4, None, &utf16("id"), &utf16("dup")));

        let by_id = CompiledSelector::parse_host_units_with_operator_grammar(
            &utf16("#dup"),
            false,
            false,
            None,
            true,
            None,
        )
        .expect("valid #dup");
        assert_eq!(snap.query("select", &by_id, 0), Some(vec![4, 3]));
        assert_eq!(snap.query("first", &by_id, 0), Some(vec![4]));
        snap.set_ids_dupes(false);
        assert_eq!(snap.query("select", &by_id, 0), Some(vec![4]));
    }

    #[test]
    fn attr_arena_interleaved_overflow_promotion_patch_remove_and_readd() {
        let mut snap = LiteHostSnapshot::default();
        assert_eq!(snap.push(None, None, None, false, true, false), Some(0));
        assert_eq!(
            snap.push(Some(0), Some("div"), None, false, false, false),
            Some(1)
        );
        assert_eq!(
            snap.push(Some(0), Some("div"), None, false, false, false),
            Some(2)
        );
        // Push attrs on node 1, then node 2, then add another attr to node 1 so
        // node 1's arena span is no longer at the arena tail and promotes to overflow.
        assert!(snap.set_attribute(1, None, &utf16("id"), &utf16("first")));
        assert!(snap.set_attribute(2, None, &utf16("class"), &utf16("two")));
        assert!(snap.set_attribute(1, None, &utf16("data-a"), &utf16("1")));
        assert!(snap.patch_ordinary_attribute(1, "data-b", Some("2")));
        // Remove and re-add id + data-a on overflow-promoted node 1, plus mutate node 2 in-arena.
        assert!(snap.patch_ordinary_attribute(1, "id", None));
        assert!(snap.patch_ordinary_attribute(1, "data-a", None));
        assert!(snap.patch_ordinary_attribute(1, "id", Some("reborn")));
        assert!(snap.patch_ordinary_attribute(1, "data-a", Some("3")));
        assert!(snap.patch_ordinary_attribute(2, "class", None));
        assert!(snap.patch_ordinary_attribute(2, "class", Some("updated")));

        let q = |sel: &str| {
            CompiledSelector::parse_host_units_with_operator_grammar(
                &utf16(sel),
                false,
                false,
                None,
                true,
                None,
            )
            .expect("valid selector")
        };
        assert_eq!(snap.query("select", &q("#first"), 0), Some(vec![]));
        assert_eq!(
            snap.query("select", &q("#reborn[data-a='3'][data-b='2']"), 0),
            Some(vec![1])
        );
        assert_eq!(snap.query("select", &q("div.two"), 0), Some(vec![]));
        assert_eq!(snap.query("select", &q("div.updated"), 0), Some(vec![2]));
    }
}
