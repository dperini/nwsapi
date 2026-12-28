//! Shared parser core. No binding deps — html5ever in, plain nested tree out.
//! Both front-ends (napi-rs native, wasm-bindgen fallback) wrap this unchanged.
//!
//! Plan note: this is the "full marshaling" version — a *complete* tree.
//! The `SoA` flat-buffer (architecture Layer 1) is a later optimization, gated on
//! marshaling proving to be the actual cost. Do not SoA-ify here yet.

#[cfg(feature = "html-parser")]
use html5ever::driver::ParseOpts;
#[cfg(feature = "html-parser")]
use html5ever::tendril::StrTendril;
#[cfg(feature = "html-parser")]
use html5ever::tendril::TendrilSink;
#[cfg(feature = "html-parser")]
use html5ever::tokenizer::{BufferQueue, Token, TokenSink, TokenSinkResult, Tokenizer};
#[cfg(feature = "html-parser")]
use html5ever::tree_builder::TreeBuilder;
#[cfg(feature = "html-parser")]
use html5ever::tree_builder::TreeBuilderOpts;
#[cfg(feature = "html-parser")]
use html5ever::TokenizerResult;
#[cfg(feature = "html-parser")]
use html5ever::{ns, parse_fragment, LocalName, QualName};
#[cfg(feature = "html-parser")]
use markup5ever_rcdom::{Handle, NodeData, RcDom};

/// DOM nodeType constants (subset html5ever can emit).
pub const ELEMENT_NODE: u8 = nwsapi_has::engine_constants::NODE_TYPE_ELEMENT;
pub const TEXT_NODE: u8 = nwsapi_has::engine_constants::NODE_TYPE_TEXT;
pub const PROCESSING_INSTRUCTION_NODE: u8 =
    nwsapi_has::engine_constants::NODE_TYPE_PROCESSING_INSTRUCTION;
pub const COMMENT_NODE: u8 = nwsapi_has::engine_constants::NODE_TYPE_COMMENT;
pub const DOCUMENT_NODE: u8 = nwsapi_has::engine_constants::NODE_TYPE_DOCUMENT;
pub const DOCUMENT_TYPE_NODE: u8 = nwsapi_has::engine_constants::NODE_TYPE_DOCUMENT_TYPE;
pub const DOCUMENT_FRAGMENT_NODE: u8 = nwsapi_has::engine_constants::NODE_TYPE_DOCUMENT_FRAGMENT;

#[cfg_attr(
    feature = "wasm-bind",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
#[derive(Debug, Clone)]
pub struct Attr {
    pub name: String,
    pub value: String,
    /// Namespace prefix for foreign-content attrs ("xlink", "xml", "xmlns"); empty otherwise.
    pub prefix: String,
}

/// One marshaled DOM node. Nested children = complete tree, no lazy indices.
#[cfg_attr(
    feature = "wasm-bind",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
#[derive(Debug, Clone)]
pub struct Node {
    /// DOM nodeType.
    pub node_type: u8,
    /// Tag name (element) lowercased, or "#text"/"#comment"/"#document"/doctype name.
    pub name: String,
    /// Text/comment/PI data; empty for elements.
    pub value: String,
    /// Element namespace, html5lib-style short form: "" (html), "svg", "math". Empty for non-elements.
    pub namespace: String,
    /// Doctype PUBLIC id; empty otherwise.
    pub public_id: String,
    /// Doctype SYSTEM id; empty otherwise.
    pub system_id: String,
    pub attrs: Vec<Attr>,
    pub children: Vec<Node>,
}

#[cfg(feature = "html-parser")]
/// Parse options matching html5lib-tests defaults (scripting flag off, so
/// `<noscript>` content is parsed as markup rather than rawtext).
fn opts() -> ParseOpts {
    opts_with_scripting(false)
}

#[cfg(feature = "html-parser")]
/// html5ever's default options with an explicit scripting flag. With scripting
/// on (html5ever's own default) `<noscript>` content is raw text, as in a
/// browser with JavaScript enabled.
fn opts_with_scripting(scripting_enabled: bool) -> ParseOpts {
    ParseOpts {
        tree_builder: TreeBuilderOpts {
            scripting_enabled,
            ..Default::default()
        },
        ..Default::default()
    }
}

#[cfg(feature = "html-parser")]
/// Chrome 156 treats an empty DOCTYPE system identifier as missing when it picks the
/// document's quirks mode (miaskiewicz/turbo-dom#103): `<!DOCTYPE html PUBLIC "-//W3C//DTD
/// HTML 4.01 Transitional//EN" "">` is quirks (a `<table>` stays in an open `<p>`), where the
/// HTML spec (and html5ever) reads a present identifier. `doctype.systemId` is `""` both ways.
#[must_use]
pub fn chrome_doctype(token: Token) -> Token {
    match token {
        Token::DoctypeToken(mut doctype) if doctype.system_id.as_deref() == Some("") => {
            doctype.system_id = None;
            Token::DoctypeToken(doctype)
        }
        token => token,
    }
}

#[cfg(feature = "html-parser")]
/// A token sink that applies [`chrome_doctype`] before the wrapped sink (html5ever's tree
/// builder) sees a token.
pub struct ChromeTokens<S>(pub S);

#[cfg(feature = "html-parser")]
impl<S: TokenSink> TokenSink for ChromeTokens<S> {
    type Handle = S::Handle;
    fn process_token(&self, token: Token, line_number: u64) -> TokenSinkResult<S::Handle> {
        self.0.process_token(chrome_doctype(token), line_number)
    }
    fn end(&self) {
        self.0.end();
    }
    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.0
            .adjusted_current_node_present_but_not_in_html_namespace()
    }
}

#[cfg(feature = "html-parser")]
/// `html5ever::parse_document` over a whole string, with [`ChromeTokens`].
fn parse_document_dom(html: &str, opts: ParseOpts) -> RcDom {
    let builder = TreeBuilder::new(RcDom::default(), opts.tree_builder);
    let tokenizer = Tokenizer::new(ChromeTokens(builder), opts.tokenizer);
    let input = BufferQueue::default();
    input.push_back(StrTendril::from_slice(html));
    while !matches!(tokenizer.feed(&input), TokenizerResult::Done) {}
    tokenizer.end();
    let dom = tokenizer.sink.0.sink;
    if mentions_selectedcontent(html) {
        fill_selectedcontent(&dom.document);
    }
    dom
}

#[cfg(feature = "html-parser")]
/// Does `html` mention `<selectedcontent>` (ASCII case-insensitive)? Gates [`fill_selectedcontent`].
#[must_use]
pub fn mentions_selectedcontent(html: &str) -> bool {
    html.as_bytes()
        .windows(15)
        // canon: ignore-next(html-tag-set) -- Chrome 156 <selectedcontent> single-element DOM cloning hook, distinct from shared tag sets in .config/engine-constants.json
        .any(|w| w.eq_ignore_ascii_case(b"selectedcontent"))
}

#[cfg(feature = "html-parser")]
/// Chrome 156 fills every `<selectedcontent>` of a non-`multiple` `<select>` with a clone of
/// the selected option's content while it parses (the "maybe clone an option into
/// selectedcontent" step; miaskiewicz/turbo-dom#104): the last option with `selected`, else
/// the first option that is not disabled (itself or through its `<optgroup>`); with none,
/// the element keeps its content. `markup5ever_rcdom` 0.39's step never finds the element (its
/// descendant search compares the select's own name) and html5ever only runs it on an
/// explicit `</option>`, so the parsed tree is completed here — the final state Chrome's
/// per-option runs leave.
pub fn fill_selectedcontent(root: &Handle) {
    let mut pending = vec![root.clone()];
    while let Some(node) = pending.pop() {
        if html_element(&node, "select") && !has_attribute(&node, "multiple") {
            let (options, contents) = select_parts(&node);
            let selected = options
                .iter()
                .rev()
                .find(|(option, _)| has_attribute(option, "selected"))
                .or_else(|| options.iter().find(|(_, disabled)| !disabled));
            if let Some((option, _)) = selected {
                for content in &contents {
                    for old in content.children.take() {
                        old.parent.set(None);
                    }
                    for child in option.children.borrow().iter() {
                        append_handle(content, deep_clone(child));
                    }
                }
            }
        }
        pending.extend(node.children.borrow().iter().cloned());
    }
}

#[cfg(feature = "html-parser")]
fn html_element(node: &Handle, local: &str) -> bool {
    matches!(&node.data, NodeData::Element { name, .. } if name.ns == ns!(html) && &*name.local == local)
}

#[cfg(feature = "html-parser")]
fn has_attribute(node: &Handle, local: &str) -> bool {
    matches!(&node.data, NodeData::Element { attrs, .. }
        if attrs.borrow().iter().any(|a| a.name.ns == ns!() && &*a.name.local == local))
}

#[cfg(feature = "html-parser")]
/// A select's options (with whether each is disabled) and selectedcontent elements, in tree
/// order: an option counts unless an option, datalist or hr, or a second optgroup, lies
/// between it and the select; a selectedcontent inside an option is not the select's
/// (Chrome 156 leaves it as parsed).
fn select_parts(select: &Handle) -> (Vec<(Handle, bool)>, Vec<Handle>) {
    let (mut options, mut contents) = (Vec::new(), Vec::new());
    // (node, blocked, inside an option, inside an optgroup, inside a disabled optgroup)
    let mut pending: Vec<(Handle, bool, bool, bool, bool)> = select
        .children
        .borrow()
        .iter()
        .rev()
        .map(|child| (child.clone(), false, false, false, false))
        .collect();
    while let Some((node, mut blocked, mut in_option, mut grouped, mut group_disabled)) =
        pending.pop()
    {
        // canon: ignore-next(html-tag-set) -- Chrome 156 <selectedcontent> single-element DOM cloning hook, distinct from shared tag sets in .config/engine-constants.json
        if html_element(&node, "selectedcontent") && !in_option {
            contents.push(node);
            continue;
        }
        classify_select_child(
            &node,
            &mut blocked,
            &mut in_option,
            &mut grouped,
            &mut group_disabled,
            &mut options,
        );
        for child in node.children.borrow().iter().rev() {
            pending.push((child.clone(), blocked, in_option, grouped, group_disabled));
        }
    }
    (options, contents)
}

#[cfg(feature = "html-parser")]
fn classify_select_child(
    node: &Handle,
    blocked: &mut bool,
    in_option: &mut bool,
    grouped: &mut bool,
    group_disabled: &mut bool,
    options: &mut Vec<(Handle, bool)>,
) {
    if html_element(node, "option") {
        if !*blocked {
            options.push((
                node.clone(),
                *group_disabled || has_attribute(node, "disabled"),
            ));
        }
        *blocked = true;
        *in_option = true;
    } else if html_element(node, "datalist") || html_element(node, "hr") {
        *blocked = true;
    } else if html_element(node, "optgroup") {
        *blocked |= *grouped;
        *grouped = true;
        *group_disabled |= has_attribute(node, "disabled");
    }
}

#[cfg(feature = "html-parser")]
fn append_handle(parent: &Handle, child: Handle) {
    child.parent.set(Some(std::rc::Rc::downgrade(parent)));
    parent.children.borrow_mut().push(child);
}

#[cfg(feature = "html-parser")]
/// A deep copy of a parsed node (element attributes and template contents included).
fn deep_clone(node: &Handle) -> Handle {
    let data = match &node.data {
        NodeData::Element {
            name,
            attrs,
            template_contents,
            mathml_annotation_xml_integration_point,
        } => NodeData::Element {
            name: name.clone(),
            attrs: std::cell::RefCell::new(attrs.borrow().clone()),
            template_contents: std::cell::RefCell::new(
                template_contents.borrow().as_ref().map(deep_clone),
            ),
            mathml_annotation_xml_integration_point: *mathml_annotation_xml_integration_point,
        },
        NodeData::Text { contents } => NodeData::Text {
            contents: std::cell::RefCell::new(contents.borrow().clone()),
        },
        NodeData::Comment { contents } => NodeData::Comment {
            contents: contents.clone(),
        },
        NodeData::Document | NodeData::Doctype { .. } | NodeData::ProcessingInstruction { .. } => {
            unreachable!("an option holds elements, text and comments only")
        }
    };
    let copy = markup5ever_rcdom::Node::new(data);
    for child in node.children.borrow().iter() {
        append_handle(&copy, deep_clone(child));
    }
    copy
}

#[cfg(feature = "html-parser")]
/// Parse a full HTML document. Always yields a Document root (nodeType 9).
#[must_use]
pub fn parse_html_document(html: &str) -> Node {
    let dom = parse_document_dom(html, opts());
    walk(&dom.document)
}

// ============================ SoA flat buffer ============================
// Structure-of-Arrays: parser emits compact parallel arrays once, crossed over
// the boundary as cheap typed-array copies. JS reads tree structure straight from
// the arrays and inflates node objects only on access (no eager full-tree alloc).

/// Compact flat string pool backed by 1 contiguous UTF-8 byte arena + `(start, end)`
/// spans (`2` heap allocations total regardless of entry count).
#[cfg_attr(
    feature = "wasm-bind",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
#[derive(Default)]
pub struct StrPool {
    pub arena: String,
    pub spans: Vec<(u32, u32)>,
}

impl StrPool {
    #[must_use]
    pub fn with_capacity(items: usize, bytes: usize) -> Self {
        Self {
            arena: String::with_capacity(bytes),
            spans: Vec::with_capacity(items),
        }
    }

    #[inline]
    #[must_use]
    pub fn len(&self) -> usize {
        self.spans.len()
    }

    #[inline]
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.spans.is_empty()
    }

    #[inline]
    #[must_use]
    pub fn get(&self, id: usize) -> &str {
        let (start, end) = self.spans[id];
        &self.arena[start as usize..end as usize]
    }

    #[inline]
    #[must_use]
    pub fn get_checked(&self, id: usize) -> Option<&str> {
        let &(start, end) = self.spans.get(id)?;
        Some(&self.arena[start as usize..end as usize])
    }

    #[inline]
    pub fn push(&mut self, s: &str) -> u32 {
        let id = self.spans.len() as u32;
        let start = self.arena.len() as u32;
        self.arena.push_str(s);
        let end = self.arena.len() as u32;
        self.spans.push((start, end));
        id
    }

    #[inline]
    pub fn iter(&self) -> impl Iterator<Item = &str> {
        self.spans
            .iter()
            .map(|&(start, end)| &self.arena[start as usize..end as usize])
    }

    #[inline]
    #[must_use]
    pub fn position(&self, needle: &str) -> Option<usize> {
        self.spans
            .iter()
            .position(|&(start, end)| &self.arena[start as usize..end as usize] == needle)
    }
}

/// Packed tree-topology pointers for a single node (`-1` if none).
#[cfg_attr(
    feature = "wasm-bind",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct NodeLinks {
    pub parent: i32,
    pub first_child: i32,
    pub next_sib: i32,
    pub prev_sib: i32,
}

/// Index-addressed flat tree. Node index IS its id; node 0 is the document.
#[cfg_attr(
    feature = "wasm-bind",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Soa {
    /// Packed `(ns << 4) | (node_type & 0x0F)` per node (`ns`: 0 html, 1 svg, 2 math).
    pub kind_ns: Vec<u8>,
    pub tag_id: Vec<u16>,      // index into tag_names (elements); 0 otherwise
    pub links: Vec<NodeLinks>, // parent, first_child, next_sib, prev_sib (-1 if none)
    /// Mutually-exclusive per-node payload: `attr_start` for element nodes,
    /// `text_id` for text/comment/doctype nodes, `-1` if none.
    pub payload: Vec<i32>,
    /// Sparse `(node_idx, pub_id, sys_id)` entries for DOCTYPE nodes only (avoids
    /// two full `Vec<i32>` columns across every node, inline for 0..=1 DOCTYPE).
    pub doctype_ids: smallvec::SmallVec<[(u32, i32, i32); 1]>,
    pub attr_count: Vec<u16>, // attrs for this node
    // flat attr tables — names interned in arena pools, values pooled in flat arena
    pub attr_name_id: Vec<u16>,  // index into attr_names
    pub attr_value_id: Vec<u32>, // index into attr_value_offsets
    /// Sparse `(attr_index, prefix_id)` overrides for foreign-content prefixed attrs
    /// (`xlink:`, `xml:`, `xmlns:`). Empty (0 B) for ordinary HTML documents!
    pub attr_prefix_overrides: Vec<(u32, u32)>,
    // arena-packed string tables (`2` allocs each instead of `1 + N` heap Strings!)
    pub tag_names: StrPool,
    pub attr_names: StrPool,
    pub attr_prefixes: StrPool,
    // flat attr value arena + monotonic offsets (`offsets[id]..offsets[id + 1]`)
    pub attr_value_arena: String,
    pub attr_value_offsets: Vec<u32>,
    // flat text arena + monotonic offsets (`offsets[id]..offsets[id + 1]`)
    pub text_arena: String,
    pub text_offsets: Vec<u32>,
    /// Optional owned HTML source backing zero-copy spans (`fast_parse`).
    pub source: String,
    /// Zero-copy `(start, end)` spans for attribute values (`fast_parse` only).
    /// Bit 31 of `start` = 0 -> slice into `source`; bit 31 = 1 -> slice into `attr_value_arena`.
    pub attr_val_spans: Vec<(u32, u32)>,
    /// Zero-copy `(start, end)` spans for text/comment/doctype strings (`fast_parse` only).
    /// Bit 31 of `start` = 0 -> slice into `source`; bit 31 = 1 -> slice into `text_arena`.
    pub text_spans: Vec<(u32, u32)>,
    /// `true` when nodes `0..kind_ns.len()` are strictly in DFS document preorder
    /// with every node `1..len` attached under node `0`.
    pub is_preorder: bool,
    /// `true` when at least one element in `kind_ns` is non-HTML (`svg` / `math`).
    pub has_non_html: bool,
    /// Cached interned `attr_name_id` for `"id"` (avoids linear scans over `attr_names`).
    pub id_attr_nid: Option<u32>,
    /// Cached interned `attr_name_id` for `"class"` (avoids linear scans over `attr_names`).
    pub class_attr_nid: Option<u32>,
    /// Compact parse-time `(elem_id, vid)` pairs that carry an `id` attribute (document preorder).
    pub id_nodes: Vec<(u32, u32)>,
    /// Compact parse-time `(elem_id, vid)` pairs that carry a `class` attribute (document preorder).
    pub class_nodes: Vec<(u32, u32)>,
    /// `true` when `id_nodes` and `class_nodes` cover every element in this `Soa`.
    pub has_parse_indices: bool,
    /// Exact parse-time element counts for tag IDs `< 64` (used for zero-grow `Vec::with_capacity`).
    pub tag_counts: [u32; 64],
}

impl Default for Soa {
    fn default() -> Self {
        Self {
            kind_ns: Vec::new(),
            tag_id: Vec::new(),
            links: Vec::new(),
            payload: Vec::new(),
            doctype_ids: smallvec::SmallVec::new(),
            attr_count: Vec::new(),
            attr_name_id: Vec::new(),
            attr_value_id: Vec::new(),
            attr_prefix_overrides: Vec::new(),
            tag_names: StrPool::default(),
            attr_names: StrPool::default(),
            attr_prefixes: StrPool::default(),
            attr_value_arena: String::new(),
            attr_value_offsets: vec![0],
            text_arena: String::new(),
            text_offsets: vec![0],
            source: String::new(),
            attr_val_spans: Vec::new(),
            text_spans: Vec::new(),
            is_preorder: false,
            has_non_html: false,
            id_attr_nid: None,
            class_attr_nid: None,
            id_nodes: Vec::new(),
            class_nodes: Vec::new(),
            has_parse_indices: false,
            tag_counts: [0; 64],
        }
    }
}

impl Soa {
    #[inline]
    #[must_use]
    pub const fn pack_kind_ns(node_type: u8, ns: u8) -> u8 {
        (ns << 4) | (node_type & 0x0F)
    }

    #[inline]
    #[must_use]
    pub fn clamp_attr_name_id(id: u32) -> u16 {
        u16::try_from(id).unwrap_or(u16::MAX)
    }

    #[inline]
    #[must_use]
    pub fn node_type_at(&self, idx: usize) -> u8 {
        self.kind_ns[idx] & 0x0F
    }

    #[inline]
    #[must_use]
    pub fn ns_at(&self, idx: usize) -> u8 {
        self.kind_ns[idx] >> 4
    }

    #[inline]
    #[must_use]
    pub fn parent_at(&self, idx: usize) -> i32 {
        self.links[idx].parent
    }

    #[inline]
    #[must_use]
    pub fn first_child_at(&self, idx: usize) -> i32 {
        self.links[idx].first_child
    }

    #[inline]
    #[must_use]
    pub fn next_sib_at(&self, idx: usize) -> i32 {
        self.links[idx].next_sib
    }

    #[inline]
    #[must_use]
    pub fn prev_sib_at(&self, idx: usize) -> i32 {
        self.links[idx].prev_sib
    }

    #[inline]
    #[must_use]
    pub fn text_id_at(&self, idx: usize) -> i32 {
        if self.node_type_at(idx) == ELEMENT_NODE {
            -1
        } else {
            self.payload[idx]
        }
    }

    #[inline]
    #[must_use]
    pub fn attr_start_at(&self, idx: usize) -> i32 {
        if self.node_type_at(idx) == ELEMENT_NODE {
            self.payload[idx]
        } else {
            -1
        }
    }

    #[inline]
    #[must_use]
    pub fn attr_value_at(&self, id: u32) -> &str {
        let slot = id as usize;
        if !self.attr_val_spans.is_empty() {
            if slot >= self.attr_val_spans.len() {
                return "";
            }
            let (s, e) = self.attr_val_spans[slot];
            if (s & nwsapi_has::engine_constants::STRPOOL_ARENA_BIT) == 0 {
                return &self.source[s as usize..e as usize];
            }
            return &self.attr_value_arena
                [(s & nwsapi_has::engine_constants::STRPOOL_ARENA_MASK) as usize..e as usize];
        }
        if slot + 1 >= self.attr_value_offsets.len() {
            return "";
        }
        let start = self.attr_value_offsets[slot] as usize;
        let end = self.attr_value_offsets[slot + 1] as usize;
        &self.attr_value_arena[start..end]
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn attr_value_at_with_source<'a>(&'a self, id: u32, src: &'a str) -> &'a str {
        let slot = id as usize;
        let (s, e) = self.attr_val_spans[slot];
        if (s & nwsapi_has::engine_constants::STRPOOL_ARENA_BIT) == 0 {
            &src[s as usize..e as usize]
        } else {
            &self.attr_value_arena
                [(s & nwsapi_has::engine_constants::STRPOOL_ARENA_MASK) as usize..e as usize]
        }
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn push_attr_val_source_span(&mut self, start: u32, end: u32) -> u32 {
        let id = self.attr_val_spans.len() as u32;
        self.attr_val_spans.push((start, end));
        id
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn push_attr_val_arena_span(&mut self, s: &str) -> u32 {
        let id = self.attr_val_spans.len() as u32;
        let a_start = self.attr_value_arena.len() as u32;
        self.attr_value_arena.push_str(s);
        let a_end = self.attr_value_arena.len() as u32;
        self.attr_val_spans.push((
            nwsapi_has::engine_constants::STRPOOL_ARENA_BIT | a_start,
            a_end,
        ));
        id
    }

    #[inline]
    #[must_use]
    pub fn push_attr_value_raw(&mut self, s: &str) -> u32 {
        if !self.attr_val_spans.is_empty() {
            let id = self.attr_val_spans.len() as u32;
            let a_start = self.attr_value_arena.len() as u32;
            self.attr_value_arena.push_str(s);
            let a_end = self.attr_value_arena.len() as u32;
            self.attr_val_spans.push((
                nwsapi_has::engine_constants::STRPOOL_ARENA_BIT | a_start,
                a_end,
            ));
            return id;
        }
        if self.attr_value_offsets.is_empty() {
            self.attr_value_offsets.push(0);
        }
        let id = (self.attr_value_offsets.len() - 1) as u32;
        self.attr_value_arena.push_str(s);
        self.attr_value_offsets
            .push(self.attr_value_arena.len() as u32);
        id
    }

    #[inline]
    #[must_use]
    pub fn has_attr_prefixes(&self) -> bool {
        !self.attr_prefix_overrides.is_empty()
    }

    #[inline]
    #[must_use]
    pub fn attr_prefix_at(&self, attr_idx: usize) -> &str {
        if self.attr_prefix_overrides.is_empty() {
            return "";
        }
        let key = attr_idx as u32;
        if let Ok(pos) = self
            .attr_prefix_overrides
            .binary_search_by_key(&key, |&(idx, _)| idx)
        {
            let pid = self.attr_prefix_overrides[pos].1 as usize;
            return self.attr_prefixes.get(pid);
        }
        ""
    }

    #[inline]
    #[must_use]
    pub fn attr_prefix_id_at(&self, attr_idx: usize) -> Option<u32> {
        if self.attr_prefix_overrides.is_empty() {
            return None;
        }
        let key = attr_idx as u32;
        self.attr_prefix_overrides
            .binary_search_by_key(&key, |&(idx, _)| idx)
            .ok()
            .map(|pos| self.attr_prefix_overrides[pos].1)
    }

    #[inline]
    #[must_use]
    pub fn doctype_pub_id(&self, idx: usize) -> i32 {
        let key = idx as u32;
        self.doctype_ids
            .iter()
            .find(|&&(n, _, _)| n == key)
            .map_or(-1, |&(_, pub_id, _)| pub_id)
    }

    #[inline]
    #[must_use]
    pub fn doctype_sys_id(&self, idx: usize) -> i32 {
        let key = idx as u32;
        self.doctype_ids
            .iter()
            .find(|&&(n, _, _)| n == key)
            .map_or(-1, |&(_, _, sys_id)| sys_id)
    }

    #[inline]
    #[must_use]
    pub fn text_at(&self, id: i32) -> &str {
        if id < 0 {
            return "";
        }
        let slot = id as usize;
        if !self.text_spans.is_empty() {
            if slot >= self.text_spans.len() {
                return "";
            }
            let (s, e) = self.text_spans[slot];
            if (s & nwsapi_has::engine_constants::STRPOOL_ARENA_BIT) == 0 {
                return &self.source[s as usize..e as usize];
            }
            return &self.text_arena
                [(s & nwsapi_has::engine_constants::STRPOOL_ARENA_MASK) as usize..e as usize];
        }
        if slot + 1 >= self.text_offsets.len() {
            return "";
        }
        let start = self.text_offsets[slot] as usize;
        let end = self.text_offsets[slot + 1] as usize;
        &self.text_arena[start..end]
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn push_text_source_span(&mut self, start: u32, end: u32) -> i32 {
        let id = self.text_spans.len() as i32;
        self.text_spans.push((start, end));
        id
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn push_text_arena_span(&mut self, s: &str) -> i32 {
        let id = self.text_spans.len() as i32;
        let a_start = self.text_arena.len() as u32;
        self.text_arena.push_str(s);
        let a_end = self.text_arena.len() as u32;
        self.text_spans.push((
            nwsapi_has::engine_constants::STRPOOL_ARENA_BIT | a_start,
            a_end,
        ));
        id
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn append_to_text_span_zc(
        &mut self,
        text_id: i32,
        src: &str,
        extra: &str,
        extra_src_range: Option<(u32, u32)>,
    ) -> i32 {
        if extra.is_empty() || text_id < 0 {
            return text_id;
        }
        let slot = text_id as usize;
        let (s, e) = self.text_spans[slot];
        if (s & nwsapi_has::engine_constants::STRPOOL_ARENA_BIT) == 0 {
            if let Some((es, ee)) = extra_src_range {
                if e == es {
                    self.text_spans[slot] = (s, ee);
                    return text_id;
                }
            }
            let a_start = self.text_arena.len() as u32;
            self.text_arena.push_str(&src[s as usize..e as usize]);
            self.text_arena.push_str(extra);
            let a_end = self.text_arena.len() as u32;
            self.text_spans[slot] = (
                nwsapi_has::engine_constants::STRPOOL_ARENA_BIT | a_start,
                a_end,
            );
            return text_id;
        }
        let a_s = (s & nwsapi_has::engine_constants::STRPOOL_ARENA_MASK) as usize;
        let a_e = e as usize;
        if a_e == self.text_arena.len() {
            self.text_arena.push_str(extra);
            self.text_spans[slot] = (s, self.text_arena.len() as u32);
            return text_id;
        }
        let new_start = self.text_arena.len() as u32;
        self.text_arena.reserve((a_e - a_s) + extra.len());
        // SAFETY: `a_s..a_e` is a valid UTF-8 slice previously pushed into `self.text_arena`.
        #[allow(unsafe_code)]
        unsafe {
            self.text_arena.as_mut_vec().extend_from_within(a_s..a_e);
        }
        self.text_arena.push_str(extra);
        let new_end = self.text_arena.len() as u32;
        self.text_spans[slot] = (
            nwsapi_has::engine_constants::STRPOOL_ARENA_BIT | new_start,
            new_end,
        );
        text_id
    }

    #[inline]
    #[must_use]
    pub fn string_at(&self, id: i32) -> &str {
        self.text_at(id)
    }

    #[inline]
    pub(crate) fn push_text_span(&mut self, s: &str) -> i32 {
        if !self.text_spans.is_empty() {
            let id = self.text_spans.len() as i32;
            let a_start = self.text_arena.len() as u32;
            self.text_arena.push_str(s);
            let a_end = self.text_arena.len() as u32;
            self.text_spans.push((
                nwsapi_has::engine_constants::STRPOOL_ARENA_BIT | a_start,
                a_end,
            ));
            return id;
        }
        if self.text_offsets.is_empty() {
            self.text_offsets.push(0);
        }
        let id = (self.text_offsets.len() - 1) as i32;
        self.text_arena.push_str(s);
        self.text_offsets.push(self.text_arena.len() as u32);
        id
    }

    #[cfg(feature = "html-parser")]
    #[inline]
    pub(crate) fn append_to_text_span(&mut self, text_id: i32, extra: &str) -> i32 {
        if extra.is_empty() || text_id < 0 {
            return text_id;
        }
        let slot = text_id as usize;
        if slot + 2 == self.text_offsets.len() {
            self.text_arena.push_str(extra);
            self.text_offsets[slot + 1] = self.text_arena.len() as u32;
            text_id
        } else {
            let start = self.text_offsets[slot] as usize;
            let end = self.text_offsets[slot + 1] as usize;
            let new_id = (self.text_offsets.len() - 1) as i32;
            self.text_arena.reserve((end - start) + extra.len());
            // SAFETY: `self.text_arena` is valid UTF-8 and `start..end` is a valid UTF-8
            // slice previously pushed via `push_str` and recorded in `text_offsets`.
            // Appending valid UTF-8 bytes to the end of `text_arena` preserves UTF-8 validity.
            #[allow(unsafe_code)]
            unsafe {
                self.text_arena.as_mut_vec().extend_from_within(start..end);
            }
            self.text_arena.push_str(extra);
            self.text_offsets.push(self.text_arena.len() as u32);
            new_id
        }
    }
}

#[inline]
fn fx_hash_str(s: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = rustc_hash::FxHasher::default();
    s.hash(&mut h);
    h.finish()
}

pub(crate) struct StrInterner {
    table: hashbrown::HashTable<u32>,
}

impl StrInterner {
    pub(crate) fn with_capacity(cap: usize) -> Self {
        Self {
            table: hashbrown::HashTable::with_capacity(cap),
        }
    }

    #[inline]
    pub(crate) fn intern(&mut self, pool: &mut StrPool, s: &str) -> u32 {
        let hash = fx_hash_str(s);
        if let Some(&id) = self.table.find(hash, |&idx| pool.get(idx as usize) == s) {
            return id;
        }
        let id = pool.push(s);
        self.table
            .insert_unique(hash, id, |&idx| fx_hash_str(pool.get(idx as usize)));
        id
    }
}

#[cfg(feature = "html-parser")]
pub(crate) struct ArenaStrInterner {
    table: hashbrown::HashTable<u32>,
}

#[cfg(feature = "html-parser")]
impl ArenaStrInterner {
    pub(crate) fn with_capacity(cap: usize) -> Self {
        Self {
            table: hashbrown::HashTable::with_capacity(cap),
        }
    }

    #[inline]
    pub(crate) fn intern(&mut self, arena: &mut String, offsets: &mut Vec<u32>, s: &str) -> u32 {
        if offsets.is_empty() {
            offsets.push(0);
        }
        let hash = fx_hash_str(s);
        if let Some(&id) = self.table.find(hash, |&idx| {
            let i = idx as usize;
            let st = offsets[i] as usize;
            let en = offsets[i + 1] as usize;
            &arena[st..en] == s
        }) {
            return id;
        }
        let id = (offsets.len() - 1) as u32;
        arena.push_str(s);
        offsets.push(arena.len() as u32);
        self.table.insert_unique(hash, id, |&idx| {
            let i = idx as usize;
            let st = offsets[i] as usize;
            let en = offsets[i + 1] as usize;
            fx_hash_str(&arena[st..en])
        });
        id
    }
}

#[cfg(feature = "html-parser")]
struct SoaBuilder {
    soa: Soa,
    tag_map: StrInterner,
    attr_name_map: StrInterner,
    attr_prefix_map: StrInterner,
    attr_value_map: ArenaStrInterner,
}

#[cfg(feature = "html-parser")]
impl SoaBuilder {
    fn intern_tag(&mut self, name: &str) -> u32 {
        self.tag_map.intern(&mut self.soa.tag_names, name)
    }
    fn intern_attr_name(&mut self, name: &str) -> u32 {
        let id = self.attr_name_map.intern(&mut self.soa.attr_names, name);
        if self.soa.id_attr_nid.is_none() && name == "id" {
            self.soa.id_attr_nid = Some(id);
        } else if self.soa.class_attr_nid.is_none() && name == "class" {
            self.soa.class_attr_nid = Some(id);
        }
        id
    }
    fn intern_attr_prefix(&mut self, prefix: &str) -> u32 {
        self.attr_prefix_map
            .intern(&mut self.soa.attr_prefixes, prefix)
    }
    fn intern_attr_value(&mut self, value: &str) -> u32 {
        self.attr_value_map.intern(
            &mut self.soa.attr_value_arena,
            &mut self.soa.attr_value_offsets,
            value,
        )
    }
    fn push_string(&mut self, s: &str) -> i32 {
        self.soa.push_text_span(s)
    }

    // Allocate this node + descendants; return its index.
    fn alloc_node(&mut self, handle: &Handle, parent: i32) -> (i32, Option<Handle>) {
        let idx = self.soa.kind_ns.len();
        // push placeholders; fill scalars below
        self.soa.kind_ns.push(0);
        self.soa.tag_id.push(0);
        self.soa.links.push(NodeLinks {
            parent,
            first_child: -1,
            next_sib: -1,
            prev_sib: -1,
        });
        self.soa.payload.push(-1);
        self.soa.attr_count.push(0);

        let mut template_content: Option<Handle> = None;

        match &handle.data {
            NodeData::Document => self.soa.kind_ns[idx] = Soa::pack_kind_ns(DOCUMENT_NODE, 0),
            NodeData::Doctype {
                name,
                public_id,
                system_id,
            } => {
                self.soa.kind_ns[idx] = Soa::pack_kind_ns(DOCUMENT_TYPE_NODE, 0);
                self.soa.payload[idx] = self.push_string(name);
                let pub_id = self.push_string(public_id);
                let sys_id = self.push_string(system_id);
                self.soa.doctype_ids.push((idx as u32, pub_id, sys_id));
            }
            NodeData::Text { contents } => {
                self.soa.kind_ns[idx] = Soa::pack_kind_ns(TEXT_NODE, 0);
                self.soa.payload[idx] = self.push_string(&contents.borrow());
            }
            NodeData::Comment { contents } => {
                self.soa.kind_ns[idx] = Soa::pack_kind_ns(COMMENT_NODE, 0);
                self.soa.payload[idx] = self.push_string(contents);
            }
            NodeData::ProcessingInstruction { .. } => {
                unreachable!("html5ever's HTML tree builder never creates processing instructions")
            }
            NodeData::Element {
                name,
                attrs,
                template_contents,
                ..
            } => {
                let ns_code = if name.ns == ns!(svg) {
                    1
                } else if name.ns == ns!(mathml) {
                    2
                } else {
                    0
                };
                self.soa.kind_ns[idx] = Soa::pack_kind_ns(ELEMENT_NODE, ns_code);
                if ns_code != 0 {
                    self.soa.has_non_html = true;
                }
                self.soa.tag_id[idx] = self.intern_tag(&name.local) as u16;
                let borrowed = attrs.borrow();
                if !borrowed.is_empty() {
                    self.soa.payload[idx] = self.soa.attr_name_id.len() as i32;
                    self.soa.attr_count[idx] = borrowed.len() as u16;
                    for attr in borrowed.iter() {
                        let attr_idx = self.soa.attr_name_id.len() as u32;
                        let nid = self.intern_attr_name(&attr.name.local);
                        self.soa.attr_name_id.push(Soa::clamp_attr_name_id(nid));
                        let vid = self.intern_attr_value(&attr.value);
                        self.soa.attr_value_id.push(vid);
                        if let Some(pfx) = attr.name.prefix.as_ref().filter(|p| !p.is_empty()) {
                            let pid = self.intern_attr_prefix(pfx);
                            self.soa.attr_prefix_overrides.push((attr_idx, pid));
                        }
                    }
                }
                if &*name.local == "template" {
                    if let Some(c) = &*template_contents.borrow() {
                        template_content = Some(c.clone());
                    }
                }
            }
        }

        (idx as i32, template_content)
    }

    fn alloc(&mut self, root: &Handle, parent: i32) -> i32 {
        let mut pending = vec![(root.clone(), parent, false)];
        let mut last_child = Vec::new();
        let first = self.soa.kind_ns.len() as i32;
        while let Some((handle, parent, content)) = pending.pop() {
            let (index, template) = self.alloc_node(&handle, parent);
            last_child.push(-1);
            if content {
                self.soa.kind_ns[index as usize] = Soa::pack_kind_ns(DOCUMENT_FRAGMENT_NODE, 0);
                self.soa.tag_id[index as usize] = self.intern_tag("content") as u16;
            }
            if parent >= 0 {
                let previous = last_child[parent as usize];
                if previous < 0 {
                    self.soa.links[parent as usize].first_child = index;
                } else {
                    self.soa.links[previous as usize].next_sib = index;
                    self.soa.links[index as usize].prev_sib = previous;
                }
                last_child[parent as usize] = index;
            }
            if let Some(template) = template {
                pending.push((template, index, true));
            }
            for child in handle.children.borrow().iter().rev() {
                pending.push((child.clone(), index, false));
            }
        }
        first
    }
}

#[cfg(feature = "html-parser")]
struct SoaSinkInner {
    soa: Soa,
    last_child: Vec<i32>,
    node_qual: Vec<u32>,
    unique_quals: Vec<QualName>,
    html_qual_by_tag: Vec<u32>,
    foreign_quals: Vec<(u8, u32, u32)>,
    template_contents: Vec<(u32, u32)>,
    mathml_integration_points: Vec<u32>,
    tag_map: StrInterner,
    attr_name_map: StrInterner,
    attr_prefix_map: StrInterner,
    attr_value_map: ArenaStrInterner,
    saw_selectedcontent: bool,
    last_attached: u32,
    attached_count: usize,
}

#[cfg(feature = "html-parser")]
impl SoaSinkInner {
    fn with_capacity(html_len: usize) -> Self {
        let est_nodes = (html_len / 24).clamp(16, 1 << 20);
        let est_attrs = est_nodes;
        let est_text = (html_len / 2).clamp(64, 1 << 24);
        let est_attr_val_bytes = (html_len / 4).clamp(64, 1 << 22);

        let mut attr_value_offsets = Vec::with_capacity(257);
        attr_value_offsets.push(0);
        let mut text_offsets = Vec::with_capacity(est_nodes / 2 + 9);
        text_offsets.push(0);

        let mut tag_names = StrPool::with_capacity(48, 384);
        // Reserve `tag_id = 0` as sentinel `""` for non-element nodes so every
        // element has `tag_id >= 1`, unlocking SIMD `cold_buf_visit_tag_u16` scans.
        tag_names.push("");

        let soa = Soa {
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
            attr_names: StrPool::with_capacity(64, 640),
            attr_prefixes: StrPool::default(),
            attr_value_arena: String::with_capacity(est_attr_val_bytes),
            attr_value_offsets,
            text_arena: String::with_capacity(est_text),
            text_offsets,
            source: String::new(),
            attr_val_spans: Vec::new(),
            text_spans: Vec::new(),
            is_preorder: true,
            has_non_html: false,
            id_attr_nid: None,
            class_attr_nid: None,
            id_nodes: Vec::with_capacity((est_nodes / 8).clamp(8, 1 << 18)),
            class_nodes: Vec::with_capacity((est_nodes / 4).clamp(8, 1 << 18)),
            has_parse_indices: true,
            tag_counts: [0; 64],
        };
        let attr_prefix_map = StrInterner::with_capacity(0);

        let mut inner = Self {
            soa,
            last_child: Vec::with_capacity(est_nodes),
            node_qual: Vec::with_capacity(est_nodes),
            unique_quals: Vec::with_capacity(48),
            html_qual_by_tag: Vec::with_capacity(48),
            foreign_quals: Vec::new(),
            template_contents: Vec::new(),
            mathml_integration_points: Vec::new(),
            tag_map: StrInterner::with_capacity(48),
            attr_name_map: StrInterner::with_capacity(64),
            attr_prefix_map,
            attr_value_map: ArenaStrInterner::with_capacity(256),
            saw_selectedcontent: false,
            last_attached: 0,
            attached_count: 0,
        };
        // Node 0 is always the Document root.
        let doc = inner.push_node(DOCUMENT_NODE, 0, 0, -1, -1, -1);
        debug_assert_eq!(doc, 0);
        inner
    }

    #[inline]
    fn push_node(
        &mut self,
        node_type: u8,
        ns: u8,
        tag_id: u32,
        text_id: i32,
        pub_id: i32,
        sys_id: i32,
    ) -> u32 {
        let id = self.soa.kind_ns.len() as u32;
        self.soa.kind_ns.push(Soa::pack_kind_ns(node_type, ns));
        if ns != 0 {
            self.soa.has_non_html = true;
        }
        self.soa.tag_id.push(tag_id as u16);
        if node_type == ELEMENT_NODE && (tag_id as usize) < 64 {
            self.soa.tag_counts[tag_id as usize] += 1;
        }
        self.soa.links.push(NodeLinks {
            parent: -1,
            first_child: -1,
            next_sib: -1,
            prev_sib: -1,
        });
        self.soa.payload.push(text_id);
        if node_type == DOCUMENT_TYPE_NODE {
            self.soa.doctype_ids.push((id, pub_id, sys_id));
        }
        self.soa.attr_count.push(0);
        self.last_child.push(-1);
        self.node_qual.push(u32::MAX);
        id
    }

    #[inline]
    fn intern_qual(&mut self, ns_code: u8, tag_id: u32, name: QualName) -> u32 {
        if ns_code == 0 {
            let tid = tag_id as usize;
            if tid < self.html_qual_by_tag.len() && self.html_qual_by_tag[tid] != u32::MAX {
                return self.html_qual_by_tag[tid];
            }
            if tid >= self.html_qual_by_tag.len() {
                self.html_qual_by_tag.resize(tid + 1, u32::MAX);
            }
            let qid = self.unique_quals.len() as u32;
            self.unique_quals.push(name);
            self.html_qual_by_tag[tid] = qid;
            return qid;
        }
        for &(n, t, qid) in &self.foreign_quals {
            if n == ns_code && t == tag_id {
                return qid;
            }
        }
        let qid = self.unique_quals.len() as u32;
        self.unique_quals.push(name);
        self.foreign_quals.push((ns_code, tag_id, qid));
        qid
    }

    #[inline]
    fn unlink(&mut self, id: u32) {
        let idx = id as usize;
        let parent = self.soa.links[idx].parent;
        if parent < 0 {
            return;
        }
        self.soa.is_preorder = false;
        let p = parent as usize;
        let prev = self.soa.links[idx].prev_sib;
        let next = self.soa.links[idx].next_sib;
        if prev < 0 {
            self.soa.links[p].first_child = next;
        } else {
            self.soa.links[prev as usize].next_sib = next;
        }
        if next < 0 {
            self.last_child[p] = prev;
        } else {
            self.soa.links[next as usize].prev_sib = prev;
        }
        self.soa.links[idx].parent = -1;
        self.soa.links[idx].prev_sib = -1;
        self.soa.links[idx].next_sib = -1;
        self.attached_count = self.attached_count.saturating_sub(1);
    }

    #[inline]
    fn append_node(&mut self, parent: u32, id: u32) {
        let idx = id as usize;
        if self.soa.links[idx].parent >= 0 {
            self.unlink(id);
        }
        if self.soa.is_preorder {
            if id == self.last_attached + 1 {
                let mut cur = self.last_attached as i32;
                let target = parent as i32;
                let mut on_spine = false;
                while cur >= 0 {
                    if cur == target {
                        on_spine = true;
                        break;
                    }
                    cur = self.soa.links[cur as usize].parent;
                }
                if on_spine {
                    self.last_attached = id;
                } else {
                    self.soa.is_preorder = false;
                }
            } else {
                self.soa.is_preorder = false;
            }
        }
        self.attached_count += 1;
        let p = parent as usize;
        let prev = self.last_child[p];
        self.soa.links[idx].parent = parent as i32;
        self.soa.links[idx].prev_sib = prev;
        self.soa.links[idx].next_sib = -1;
        if prev < 0 {
            self.soa.links[p].first_child = id as i32;
        } else {
            self.soa.links[prev as usize].next_sib = id as i32;
        }
        self.last_child[p] = id as i32;
    }

    #[inline]
    fn insert_node_before(&mut self, sibling: u32, id: u32) {
        self.soa.is_preorder = false;
        let idx = id as usize;
        if self.soa.links[idx].parent >= 0 {
            self.unlink(id);
        }
        self.attached_count += 1;
        let sib = sibling as usize;
        let parent = self.soa.links[sib].parent;
        debug_assert!(parent >= 0);
        let prev = self.soa.links[sib].prev_sib;
        self.soa.links[idx].parent = parent;
        self.soa.links[idx].prev_sib = prev;
        self.soa.links[idx].next_sib = sibling as i32;
        self.soa.links[sib].prev_sib = id as i32;
        if prev < 0 {
            self.soa.links[parent as usize].first_child = id as i32;
        } else {
            self.soa.links[prev as usize].next_sib = id as i32;
        }
    }

    #[inline]
    fn push_attr(&mut self, attr: &html5ever::Attribute) -> u32 {
        let local = &*attr.name.local;
        let nid = self.attr_name_map.intern(&mut self.soa.attr_names, local);
        if self.soa.id_attr_nid.is_none() && local == "id" {
            self.soa.id_attr_nid = Some(nid);
        } else if self.soa.class_attr_nid.is_none() && local == "class" {
            self.soa.class_attr_nid = Some(nid);
        }
        let vid = self.attr_value_map.intern(
            &mut self.soa.attr_value_arena,
            &mut self.soa.attr_value_offsets,
            &attr.value,
        );
        let attr_idx = self.soa.attr_name_id.len() as u32;
        self.soa.attr_name_id.push(Soa::clamp_attr_name_id(nid));
        self.soa.attr_value_id.push(vid);
        if let Some(pfx) = attr.name.prefix.as_ref().filter(|p| !p.is_empty()) {
            let pid = self
                .attr_prefix_map
                .intern(&mut self.soa.attr_prefixes, pfx);
            self.soa.attr_prefix_overrides.push((attr_idx, pid));
        }
        vid
    }
}

#[cfg(feature = "html-parser")]
struct SoaTreeSink {
    inner: std::cell::RefCell<SoaSinkInner>,
    quirks_mode: std::cell::Cell<html5ever::tree_builder::QuirksMode>,
}

#[cfg(feature = "html-parser")]
impl SoaTreeSink {
    fn with_capacity(html_len: usize) -> Self {
        Self {
            inner: std::cell::RefCell::new(SoaSinkInner::with_capacity(html_len)),
            quirks_mode: std::cell::Cell::new(html5ever::tree_builder::QuirksMode::NoQuirks),
        }
    }
}

#[cfg(feature = "html-parser")]
impl html5ever::interface::TreeSink for SoaTreeSink {
    type Handle = u32;
    type Output = Self;
    type ElemName<'a> = std::cell::Ref<'a, QualName>;

    fn finish(self) -> Self {
        {
            let mut s = self.inner.borrow_mut();
            let templates = std::mem::take(&mut s.template_contents);
            if !templates.is_empty() {
                s.soa.is_preorder = false;
                for (tmpl, frag) in templates {
                    s.append_node(tmpl, frag);
                }
            }
            if s.attached_count + 1 != s.soa.kind_ns.len() {
                s.soa.is_preorder = false;
            }
            if !s.soa.is_preorder {
                s.soa.has_parse_indices = false;
            }
        }
        self
    }

    fn parse_error(&self, _msg: std::borrow::Cow<'static, str>) {}

    fn get_document(&self) -> u32 {
        0
    }

    fn elem_name<'a>(&'a self, target: &'a u32) -> Self::ElemName<'a> {
        let id = *target as usize;
        std::cell::Ref::map(self.inner.borrow(), |s| {
            let qid = s.node_qual[id] as usize;
            &s.unique_quals[qid]
        })
    }

    fn create_element(
        &self,
        name: QualName,
        attrs: Vec<html5ever::Attribute>,
        flags: html5ever::interface::ElementFlags,
    ) -> u32 {
        let mut s_ref = self.inner.borrow_mut();
        let s = &mut *s_ref;
        let ns_code = if name.ns == ns!(svg) {
            1
        } else if name.ns == ns!(mathml) {
            2
        } else {
            // canon: ignore-next(html-tag-set) -- Chrome 156 <selectedcontent> single-element DOM cloning hook, distinct from shared tag sets in .config/engine-constants.json
            if &*name.local == "selectedcontent" {
                s.saw_selectedcontent = true;
            }
            0
        };
        let tag_id = s.tag_map.intern(&mut s.soa.tag_names, &name.local);
        let qid = s.intern_qual(ns_code, tag_id, name);
        let id = s.push_node(ELEMENT_NODE, ns_code, tag_id, -1, -1, -1);
        s.node_qual[id as usize] = qid;
        if !attrs.is_empty() {
            s.soa.payload[id as usize] = s.soa.attr_name_id.len() as i32;
            s.soa.attr_count[id as usize] = attrs.len() as u16;
            let mut recorded_id = false;
            let mut recorded_class = false;
            for attr in &attrs {
                let vid = s.push_attr(attr);
                if attr.name.prefix.as_ref().is_none_or(|p| p.is_empty()) {
                    let local = &*attr.name.local;
                    if !recorded_id && local == "id" {
                        recorded_id = true;
                        s.soa.id_nodes.push((id, vid));
                    } else if !recorded_class && local == "class" {
                        recorded_class = true;
                        s.soa.class_nodes.push((id, vid));
                    }
                }
            }
        }
        if flags.template {
            let content_tag = s.tag_map.intern(&mut s.soa.tag_names, "content");
            let frag = s.push_node(DOCUMENT_FRAGMENT_NODE, 0, content_tag, -1, -1, -1);
            s.template_contents.push((id, frag));
        }
        if flags.mathml_annotation_xml_integration_point {
            s.mathml_integration_points.push(id);
        }
        id
    }

    fn create_comment(&self, text: StrTendril) -> u32 {
        let mut s = self.inner.borrow_mut();
        let text_id = s.soa.push_text_span(&text);
        s.push_node(COMMENT_NODE, 0, 0, text_id, -1, -1)
    }

    fn create_pi(&self, _target: StrTendril, _data: StrTendril) -> u32 {
        unreachable!("html5ever's HTML tree builder never creates processing instructions")
    }

    fn append(&self, parent: &u32, child: html5ever::interface::NodeOrText<u32>) {
        let mut s = self.inner.borrow_mut();
        match child {
            html5ever::interface::NodeOrText::AppendNode(id) => {
                s.append_node(*parent, id);
            }
            html5ever::interface::NodeOrText::AppendText(text) => {
                let last = s.last_child[*parent as usize];
                if last >= 0 && s.soa.node_type_at(last as usize) == TEXT_NODE {
                    let tid = s.soa.payload[last as usize];
                    let new_tid = s.soa.append_to_text_span(tid, &text);
                    s.soa.payload[last as usize] = new_tid;
                } else {
                    let text_id = s.soa.push_text_span(&text);
                    let id = s.push_node(TEXT_NODE, 0, 0, text_id, -1, -1);
                    s.append_node(*parent, id);
                }
            }
        }
    }

    fn append_based_on_parent_node(
        &self,
        element: &u32,
        prev_element: &u32,
        child: html5ever::interface::NodeOrText<u32>,
    ) {
        let has_parent = self.inner.borrow().soa.links[*element as usize].parent >= 0;
        if has_parent {
            self.append_before_sibling(element, child);
        } else {
            self.append(prev_element, child);
        }
    }

    fn append_doctype_to_document(
        &self,
        name: StrTendril,
        public_id: StrTendril,
        system_id: StrTendril,
    ) {
        let mut s = self.inner.borrow_mut();
        let text_id = s.soa.push_text_span(&name);
        let pub_id = s.soa.push_text_span(&public_id);
        let sys_id = s.soa.push_text_span(&system_id);
        let id = s.push_node(DOCUMENT_TYPE_NODE, 0, 0, text_id, pub_id, sys_id);
        s.append_node(0, id);
    }

    fn get_template_contents(&self, target: &u32) -> u32 {
        let s = self.inner.borrow();
        for &(tmpl, frag) in &s.template_contents {
            if tmpl == *target {
                return frag;
            }
        }
        unreachable!("get_template_contents called on non-template element")
    }

    fn same_node(&self, x: &u32, y: &u32) -> bool {
        *x == *y
    }

    fn set_quirks_mode(&self, mode: html5ever::tree_builder::QuirksMode) {
        self.quirks_mode.set(mode);
    }

    fn append_before_sibling(
        &self,
        sibling: &u32,
        new_node: html5ever::interface::NodeOrText<u32>,
    ) {
        let mut s = self.inner.borrow_mut();
        match new_node {
            html5ever::interface::NodeOrText::AppendNode(id) => {
                s.insert_node_before(*sibling, id);
            }
            html5ever::interface::NodeOrText::AppendText(text) => {
                let prev = s.soa.links[*sibling as usize].prev_sib;
                if prev >= 0 && s.soa.node_type_at(prev as usize) == TEXT_NODE {
                    let tid = s.soa.payload[prev as usize];
                    let new_tid = s.soa.append_to_text_span(tid, &text);
                    s.soa.payload[prev as usize] = new_tid;
                } else {
                    let text_id = s.soa.push_text_span(&text);
                    let id = s.push_node(TEXT_NODE, 0, 0, text_id, -1, -1);
                    s.insert_node_before(*sibling, id);
                }
            }
        }
    }

    fn add_attrs_if_missing(&self, target: &u32, attrs: Vec<html5ever::Attribute>) {
        if attrs.is_empty() {
            return;
        }
        let mut s = self.inner.borrow_mut();
        let idx = *target as usize;
        let existing_start = s.soa.attr_start_at(idx);
        let existing_count = s.soa.attr_count[idx] as usize;
        let mut missing = Vec::new();
        for attr in &attrs {
            let pfx: &str = attr.name.prefix.as_deref().unwrap_or("");
            let mut found = false;
            if existing_start >= 0 {
                let start = existing_start as usize;
                for i in start..start + existing_count {
                    let cur_name = s.soa.attr_names.get(s.soa.attr_name_id[i] as usize);
                    let cur_pfx = s.soa.attr_prefix_at(i);
                    if cur_name == &*attr.name.local && cur_pfx == pfx {
                        found = true;
                        break;
                    }
                }
            }
            if !found {
                missing.push(attr);
            }
        }
        if missing.is_empty() {
            return;
        }
        s.soa.has_parse_indices = false;
        let new_start = s.soa.attr_name_id.len();
        if existing_start >= 0 && existing_count > 0 {
            let start = existing_start as usize;
            if start + existing_count == new_start {
                // Element's attributes are already at the tail — append in place.
                for attr in &missing {
                    s.push_attr(attr);
                }
                s.soa.attr_count[idx] = (existing_count + missing.len()) as u16;
                return;
            }
            for i in start..start + existing_count {
                let new_attr_idx = s.soa.attr_name_id.len() as u32;
                let nid = s.soa.attr_name_id[i];
                let vid = s.soa.attr_value_id[i];
                let pid = s.soa.attr_prefix_id_at(i);
                s.soa.attr_name_id.push(nid);
                s.soa.attr_value_id.push(vid);
                if let Some(pid) = pid {
                    s.soa.attr_prefix_overrides.push((new_attr_idx, pid));
                }
            }
        }
        for attr in &missing {
            s.push_attr(attr);
        }
        s.soa.payload[idx] = new_start as i32;
        s.soa.attr_count[idx] = (existing_count + missing.len()) as u16;
    }

    fn remove_from_parent(&self, target: &u32) {
        self.inner.borrow_mut().unlink(*target);
    }

    fn reparent_children(&self, node: &u32, new_parent: &u32) {
        let mut s = self.inner.borrow_mut();
        let mut cur = s.soa.links[*node as usize].first_child;
        s.soa.links[*node as usize].first_child = -1;
        s.last_child[*node as usize] = -1;
        while cur >= 0 {
            let next = s.soa.links[cur as usize].next_sib;
            let c = cur as usize;
            s.soa.links[c].parent = -1;
            s.soa.links[c].prev_sib = -1;
            s.soa.links[c].next_sib = -1;
            s.append_node(*new_parent, cur as u32);
            cur = next;
        }
    }

    fn is_mathml_annotation_xml_integration_point(&self, handle: &u32) -> bool {
        self.inner
            .borrow()
            .mathml_integration_points
            .contains(handle)
    }
}

#[cfg(feature = "html-parser")]
/// Parse a full document into the `SoA` flat buffer.
#[must_use]
pub fn parse_html_soa(html: &str) -> Soa {
    parse_html_soa_with_compat_mode(html).0
}

#[cfg(feature = "html-parser")]
/// Parse once and retain html5ever's document compatibility mode.
#[must_use]
pub fn parse_html_soa_with_compat_mode(html: &str) -> (Soa, &'static str) {
    parse_html_soa_with_scripting(html, false)
}

#[cfg(feature = "html-parser")]
/// [`parse_html_soa_with_compat_mode`] with an explicit tree-builder scripting
/// flag (`false` everywhere else in this crate; `true` is html5ever's default and
/// what native layout consumers that render `<noscript>` as raw text use).
#[must_use]
pub fn parse_html_soa_with_scripting(html: &str, scripting: bool) -> (Soa, &'static str) {
    // Fast-path zero-alloc HTML5 parser for clean standards-mode documents
    // (bails out on `<noscript>`, `<template>`, foreign content, foster parenting,
    // adoption agency, Quirks doctype, etc., guaranteeing 100% html5ever parity).
    if let Ok(fast) = crate::fast_parse::try_parse_html_soa_fast(html) {
        return fast;
    }
    let parse_opts = opts_with_scripting(scripting);
    let sink = SoaTreeSink::with_capacity(html.len());
    let builder = TreeBuilder::new(sink, parse_opts.tree_builder);
    let tokenizer = Tokenizer::new(ChromeTokens(builder), parse_opts.tokenizer);
    let input = BufferQueue::default();
    input.push_back(StrTendril::from_slice(html));
    while !matches!(tokenizer.feed(&input), TokenizerResult::Done) {}
    tokenizer.end();
    let sink = html5ever::interface::TreeSink::finish(tokenizer.sink.0.sink);
    let quirks = sink.quirks_mode.get();
    let inner = sink.inner.into_inner();
    if inner.saw_selectedcontent {
        // Rare `<selectedcontent>` path: fall back to RcDom + fill_selectedcontent.
        let dom = parse_document_dom(html, opts_with_scripting(scripting));
        let mut b = SoaBuilder {
            soa: Soa::default(),
            tag_map: StrInterner::with_capacity(32),
            attr_name_map: StrInterner::with_capacity(64),
            attr_prefix_map: StrInterner::with_capacity(8),
            attr_value_map: ArenaStrInterner::with_capacity(128),
        };
        b.alloc(&dom.document, -1);
        b.soa.is_preorder = false;
        let mode = if dom.quirks_mode.get() == html5ever::tree_builder::QuirksMode::Quirks {
            "BackCompat"
        } else {
            "CSS1Compat"
        };
        return (b.soa, mode);
    }
    let mode = if quirks == html5ever::tree_builder::QuirksMode::Quirks {
        "BackCompat"
    } else {
        "CSS1Compat"
    };
    (inner.soa, mode)
}

#[cfg(feature = "html-parser")]
/// Parse a document and return only the node count — no `core::Node` tree, no
/// marshaling. Isolates raw html5ever parse cost from tree-build + boundary cost.
#[must_use]
pub fn parse_html_document_count(html: &str) -> u32 {
    let dom = parse_document_dom(html, opts());
    count(&dom.document)
}

#[cfg(feature = "html-parser")]
fn count(handle: &Handle) -> u32 {
    1 + handle.children.borrow().iter().map(count).sum::<u32>()
}

#[cfg(feature = "html-parser")]
/// Parse an HTML fragment (e.g. an `innerHTML=` set) in `<body>` context.
/// Returns a synthetic Document-fragment-ish root whose children are the parsed nodes.
#[must_use]
pub fn parse_html_fragment(html: &str) -> Node {
    parse_html_fragment_in(html, "", "body")
}

#[cfg(feature = "html-parser")]
/// Parse a fragment given an html5lib-style context string:
/// "" / "body" / "td" (html ns) or "svg path" / "math ms" (foreign ns).
#[must_use]
pub fn parse_html_fragment_context(html: &str, context: &str) -> Node {
    let (ns, local) = match context {
        "" => ("", "body"),
        s => match s.split_once(' ') {
            Some(("svg", local)) => ("svg", local),
            Some(("math", local)) => ("math", local),
            Some((_, local)) => ("", local),
            None => ("", s),
        },
    };
    parse_html_fragment_in(html, ns, local)
}

#[cfg(feature = "html-parser")]
/// Parse a fragment in an explicit context element.
/// `context_ns`: "" (html), "svg", or "math"; `context_local`: the element local name.
#[must_use]
pub fn parse_html_fragment_in(html: &str, context_ns: &str, context_local: &str) -> Node {
    let ns = match context_ns {
        "svg" => ns!(svg),
        "math" => ns!(mathml),
        _ => ns!(html),
    };
    let ctx = QualName::new(None, ns, LocalName::from(context_local));
    parse_html_fragment_with_context(html, ctx, Vec::new())
}

#[cfg(feature = "html-parser")]
/// Fragment contexts retain their namespace and integration-point attributes.
#[must_use]
pub fn parse_html_fragment_with_context(
    html: &str,
    context: QualName,
    attributes: Vec<html5ever::Attribute>,
) -> Node {
    if is_rcdata_context(&context) && html.contains('\0') {
        return rcdata_fragment(html.split('\0').map(|segment| {
            parse_html_fragment_with_context(segment, context.clone(), attributes.clone())
        }));
    }
    let mut options = opts();
    options.tokenizer.discard_bom = false;
    let dom = parse_fragment(RcDom::default(), options, context, attributes, false).one(html);
    if mentions_selectedcontent(html) {
        fill_selectedcontent(&dom.document);
    }
    fragment_of(walk(&dom.document))
}

#[cfg(feature = "html-parser")]
/// An HTML `textarea` / `title` fragment context: the tokenizer starts (and, a fragment
/// having no appropriate end tag, stays) in RCDATA, so the whole input is text.
pub(crate) fn is_rcdata_context(context: &QualName) -> bool {
    context.ns == ns!(html) && matches!(&*context.local, "textarea" | "title")
}

#[cfg(feature = "html-parser")]
/// Chrome 156 drops a literal U+0000 in an RCDATA-context fragment (Blink replaces it
/// only in the "text" insertion mode, which the fragment case never enters;
/// miaskiewicz/turbo-dom#92), while html5ever's RCDATA state emits U+FFFD. U+0000 can only
/// end a character reference there, so each NUL-free segment is parsed alone and the
/// segments' texts joined: one text node, or none.
pub(crate) fn rcdata_fragment(segments: impl Iterator<Item = Node>) -> Node {
    let mut frag = fragment_of(Node::default_document());
    let value: String = segments
        .flat_map(|segment| segment.children)
        .map(|text| text.value)
        .collect();
    if !value.is_empty() {
        frag.children.push(Node {
            node_type: TEXT_NODE,
            name: "#text".to_string(),
            value,
            ..Node::default_document()
        });
    }
    frag
}

#[cfg(feature = "html-parser")]
/// The fragment root (`#document-fragment`) of a walked fragment-parse document:
/// `parse_fragment` wraps results under a synthetic `<html>` element; unwrap it.
pub(crate) fn fragment_of(document: Node) -> Node {
    let mut frag = Node {
        name: "#document-fragment".to_string(),
        ..Node::default_document()
    };
    // The document's only child is that <html> root: the fragment case never enters
    // an insertion mode that appends to the Document (initial / before html, after
    // after body, after after frameset).
    for child in document.children {
        debug_assert!(child.node_type == ELEMENT_NODE && child.name == "html");
        frag.children.extend(child.children);
    }
    frag
}

#[cfg(feature = "html-parser")]
impl Node {
    /// An empty document node (`#document`, no data, no children).
    fn default_document() -> Node {
        Node {
            node_type: DOCUMENT_NODE,
            name: "#document".to_string(),
            value: String::new(),
            namespace: String::new(),
            public_id: String::new(),
            system_id: String::new(),
            attrs: Vec::new(),
            children: Vec::new(),
        }
    }
}

#[cfg(feature = "html-parser")]
fn shallow_node(handle: &Handle) -> Node {
    let node = handle;
    let mut public_id = String::new();
    let mut system_id = String::new();
    let (node_type, name, value, namespace, attrs) = match &node.data {
        NodeData::Document => (
            DOCUMENT_NODE,
            "#document".to_string(),
            String::new(),
            String::new(),
            Vec::new(),
        ),
        NodeData::Doctype {
            name,
            public_id: pub_id,
            system_id: sys_id,
        } => {
            public_id = pub_id.to_string();
            system_id = sys_id.to_string();
            (
                DOCUMENT_TYPE_NODE,
                name.to_string(),
                String::new(),
                String::new(),
                Vec::new(),
            )
        }
        NodeData::Text { contents } => (
            TEXT_NODE,
            "#text".to_string(),
            contents.borrow().to_string(),
            String::new(),
            Vec::new(),
        ),
        NodeData::Comment { contents } => (
            COMMENT_NODE,
            "#comment".to_string(),
            contents.to_string(),
            String::new(),
            Vec::new(),
        ),
        NodeData::ProcessingInstruction { .. } => {
            unreachable!("html5ever's HTML tree builder never creates processing instructions")
        }
        NodeData::Element { name, attrs, .. } => {
            let a = attrs
                .borrow()
                .iter()
                .map(|attr| Attr {
                    name: attr.name.local.to_string(),
                    value: attr.value.to_string(),
                    prefix: attr
                        .name
                        .prefix
                        .as_ref()
                        .map_or_default(std::string::ToString::to_string),
                })
                .collect();
            // html5lib short namespace form: "" (html), "svg", "math".
            let ns = if name.ns == ns!(svg) {
                "svg".to_string()
            } else if name.ns == ns!(mathml) {
                "math".to_string()
            } else {
                String::new()
            };
            (ELEMENT_NODE, name.local.to_string(), String::new(), ns, a)
        }
    };

    Node {
        node_type,
        name,
        value,
        namespace,
        public_id,
        system_id,
        attrs,
        children: Vec::new(),
    }
}

#[cfg(feature = "html-parser")]
pub(crate) fn walk(handle: &Handle) -> Node {
    enum Task {
        Enter(Handle, bool),
        Finish(Node, usize),
    }
    let mut tasks = vec![Task::Enter(handle.clone(), false)];
    let mut complete = Vec::new();
    while let Some(task) = tasks.pop() {
        match task {
            Task::Enter(handle, content) => {
                let mut node = shallow_node(&handle);
                if content {
                    node.node_type = DOCUMENT_FRAGMENT_NODE;
                    node.name = "content".into();
                }
                let children = handle.children.borrow();
                let template = match &handle.data {
                    NodeData::Element {
                        template_contents, ..
                    } => template_contents.borrow().clone(),
                    _ => None,
                };
                tasks.push(Task::Finish(
                    node,
                    children.len() + usize::from(template.is_some()),
                ));
                if let Some(template) = template {
                    tasks.push(Task::Enter(template, true));
                }
                for child in children.iter().rev() {
                    tasks.push(Task::Enter(child.clone(), false));
                }
            }
            Task::Finish(mut node, count) => {
                node.children = complete.split_off(complete.len() - count);
                complete.push(node);
            }
        }
    }
    complete.pop().expect("one parsed root")
}

/// Drain nested parser intermediates without recursive destructor calls.
/// This leaves the public marshaled Node representation unchanged.
pub fn discard_node(mut root: Node) {
    let mut pending = std::mem::take(&mut root.children);
    while let Some(mut node) = pending.pop() {
        pending.append(&mut node.children);
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::*;

    fn first<'a>(n: &'a Node, pred: &dyn Fn(&Node) -> bool) -> Option<&'a Node> {
        if pred(n) {
            return Some(n);
        }
        for c in &n.children {
            if let Some(h) = first(c, pred) {
                return Some(h);
            }
        }
        None
    }

    #[test]
    fn document_has_html_head_body() {
        let doc = parse_html_document("<div>hi</div>");
        assert_eq!(doc.node_type, DOCUMENT_NODE);
        assert!(first(&doc, &|n| n.node_type == ELEMENT_NODE && n.name == "html").is_some());
        assert!(first(&doc, &|n| n.node_type == ELEMENT_NODE && n.name == "head").is_some());
        assert!(first(&doc, &|n| n.node_type == ELEMENT_NODE && n.name == "body").is_some());
    }

    #[test]
    fn attrs_marshaled_in_order() {
        let doc = parse_html_document("<div id=\"a\" class=\"x\"></div>");
        let div = first(&doc, &|n| n.name == "div").unwrap();
        assert_eq!(div.attrs[0].name, "id");
        assert_eq!(div.attrs[0].value, "a");
        assert_eq!(div.attrs[1].name, "class");
    }

    #[test]
    fn doctype_public_system_captured() {
        let doc = parse_html_document(
            "<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\" \"http://x/strict.dtd\"><p>x",
        );
        let dt = first(&doc, &|n| n.node_type == DOCUMENT_TYPE_NODE).unwrap();
        assert_eq!(dt.name, "html");
        assert_eq!(dt.public_id, "-//W3C//DTD HTML 4.01//EN");
        assert_eq!(dt.system_id, "http://x/strict.dtd");
    }

    #[test]
    fn foster_parenting_table() {
        let doc = parse_html_document("<table>oops<tr><td>x</td></tr></table>");
        let body = first(&doc, &|n| n.name == "body").unwrap();
        let fostered = body
            .children
            .iter()
            .any(|c| c.node_type == TEXT_NODE && c.value.contains("oops"));
        assert!(fostered, "stray text must be fostered out of <table>");
    }

    #[test]
    fn svg_namespace_short_form() {
        let doc = parse_html_document("<svg><rect/></svg>");
        let svg = first(&doc, &|n| n.name == "svg").unwrap();
        assert_eq!(svg.namespace, "svg");
    }

    #[test]
    fn template_content_separated() {
        let frag = parse_html_fragment("<template>Hello</template>");
        let tmpl = first(&frag, &|n| n.name == "template").unwrap();
        let content = tmpl
            .children
            .iter()
            .find(|c| c.node_type == DOCUMENT_FRAGMENT_NODE)
            .expect("template has a content fragment");
        assert_eq!(content.name, "content");
        assert_eq!(content.children[0].value, "Hello");
    }

    #[test]
    fn fragment_context_namespace() {
        let frag = parse_html_fragment_context("<rect/>", "svg path");
        // context is svg path, so a bare <rect> parses in the SVG namespace
        let rect = first(&frag, &|n| n.name == "rect");
        assert!(rect.is_some_and(|n| n.namespace == "svg"));
    }

    fn soa_to_node(soa: &Soa, idx: usize) -> Node {
        let nt = soa.node_type_at(idx);
        let name = match nt {
            DOCUMENT_NODE => "#document".to_string(),
            TEXT_NODE => "#text".to_string(),
            COMMENT_NODE => "#comment".to_string(),
            DOCUMENT_TYPE_NODE => soa.text_at(soa.text_id_at(idx)).to_string(),
            _ => soa.tag_names.get(soa.tag_id[idx] as usize).to_string(),
        };
        let value = if nt == TEXT_NODE || nt == COMMENT_NODE {
            soa.text_at(soa.text_id_at(idx)).to_string()
        } else {
            String::new()
        };
        let namespace = if nt == ELEMENT_NODE {
            match soa.ns_at(idx) {
                1 => "svg".to_string(),
                2 => "math".to_string(),
                _ => String::new(),
            }
        } else {
            String::new()
        };
        let public_id = if nt == DOCUMENT_TYPE_NODE {
            soa.text_at(soa.doctype_pub_id(idx)).to_string()
        } else {
            String::new()
        };
        let system_id = if nt == DOCUMENT_TYPE_NODE {
            soa.text_at(soa.doctype_sys_id(idx)).to_string()
        } else {
            String::new()
        };
        let mut attrs = Vec::new();
        let attr_start = soa.attr_start_at(idx);
        if attr_start >= 0 {
            let start = attr_start as usize;
            let count = soa.attr_count[idx] as usize;
            for i in start..start + count {
                attrs.push(Attr {
                    name: soa.attr_names.get(soa.attr_name_id[i] as usize).to_string(),
                    value: soa.attr_value_at(soa.attr_value_id[i]).to_owned(),
                    prefix: soa.attr_prefix_at(i).to_string(),
                });
            }
        }
        let mut children = Vec::new();
        let mut child = soa.first_child_at(idx);
        let mut prev = -1i32;
        while child >= 0 {
            let ci = child as usize;
            assert_eq!(
                soa.parent_at(ci),
                idx as i32,
                "parent back-pointer mismatch"
            );
            assert_eq!(soa.prev_sib_at(ci), prev, "prev_sib back-pointer mismatch");
            children.push(soa_to_node(soa, ci));
            prev = child;
            child = soa.next_sib_at(ci);
        }
        Node {
            node_type: nt,
            name,
            value,
            namespace,
            public_id,
            system_id,
            attrs,
            children,
        }
    }

    fn assert_nodes_eq(a: &Node, b: &Node) {
        assert_eq!(a.node_type, b.node_type);
        assert_eq!(a.name, b.name);
        assert_eq!(a.value, b.value);
        assert_eq!(a.namespace, b.namespace);
        assert_eq!(a.public_id, b.public_id);
        assert_eq!(a.system_id, b.system_id);
        assert_eq!(a.attrs.len(), b.attrs.len());
        for (aa, ba) in a.attrs.iter().zip(b.attrs.iter()) {
            assert_eq!(aa.name, ba.name);
            assert_eq!(aa.value, ba.value);
            assert_eq!(aa.prefix, ba.prefix);
        }
        assert_eq!(a.children.len(), b.children.len());
        for (ac, bc) in a.children.iter().zip(b.children.iter()) {
            assert_nodes_eq(ac, bc);
        }
    }

    #[test]
    fn soa_tree_sink_matches_rcdom_on_pathological_html5_cases() {
        let cases = [
            // Foster parenting with stray text + elements inside <table>
            "<!doctype html><table>oops<span>foster</span><tr><td>cell</td></tr></table>",
            // Adoption agency algorithm (misnested formatting elements)
            "<!doctype html><p><b>1<i>2</b>3</i>4</p><a id=x><b><a id=y>z</a></b></a>",
            // Duplicate <html> and <body> attributes (add_attrs_if_missing)
            "<html lang=en data-a=1><body class=b1><html lang=fr data-b=2><body class=b2 id=main>hi</body></html>",
            // <template> with nested elements, text, and comments
            "<!doctype html><template id=t><p>a<!--c--><b>b</b></p></template><div>after</div>",
            // SVG + MathML foreign content + annotation-xml integration point
            "<!doctype html><svg><a xlink:href='#1'><rect/></a></svg><math><annotation-xml encoding='text/html'><p>hi</p></annotation-xml></math>",
            // <selectedcontent> fallback parity
            "<!doctype html><select><button><selectedcontent></selectedcontent></button><option>A</option><option selected><b>B</b></option></select>",
        ];
        for html in cases {
            let expected = parse_html_document(html);
            let soa = parse_html_soa(html);
            let actual = soa_to_node(&soa, 0);
            assert_nodes_eq(&actual, &expected);
        }
    }

    #[test]
    fn fast_path_html5_parser_matches_html5ever_on_selectors_fixture() {
        let html = include_str!("../../../bench/fixtures/selectors.html");
        let (fast_soa, mode) =
            crate::fast_parse::try_parse_html_soa_fast(html).expect("fast path should succeed");
        assert_eq!(mode, "CSS1Compat");
        assert!(fast_soa.is_preorder);
        let actual = soa_to_node(&fast_soa, 0);
        let expected = parse_html_document(html);
        assert_nodes_eq(&actual, &expected);
    }

    #[test]
    fn fast_path_html5_parser_edge_cases_and_bailouts() {
        let fast_cases = [
            "<!DOCTYPE html><html><head><title>A &amp; B</title></head><body><p>1<p>2<div>3</div><pre>\nline1\n</pre></body></html>",
            "<!doctype html><html lang=en><head><meta charset=utf-8></head><body><table><tr><td>a<td>b</tr></table><ul><li>1<li>2</ul><dl><dt>k<dd>v</dl></body></html>",
            "<!doctype html><html><head></head><body><div id='first' id='second' data-x=\"&lt;ok&gt;\">a & b &#65; &#x42;</div><br/></body></html>",
            "<!DOCTYPE html>\r\n<html>\r\n<head><title>CRLF</title></head>\r\n<body><p>before<form id=\"f1\"><input name=\"u\" value=\"a\r\nb\"><textarea name=\"bio\">\r\nHello &amp; <b>World</b>\r\nLine2</textarea><button type=\"submit\">Go</button></form><p>after\rline</p></body>\r\n</html>",
            "<!doctype html><html><head></head><body><p><button>InP</button></p><textarea>\r\n\r\nTwo</textarea><textarea></textarea></body></html>",
        ];
        for html in fast_cases {
            let (fast_soa, mode) =
                crate::fast_parse::try_parse_html_soa_fast(html).expect("expected fast path");
            assert_eq!(mode, "CSS1Compat");
            let actual = soa_to_node(&fast_soa, 0);
            let expected = parse_html_document(html);
            assert_nodes_eq(&actual, &expected);
        }
        let dense_html = format!(
            "<!doctype html><html><head></head><body>{}</body></html>",
            "<br>".repeat(1024)
        );
        let (dense_soa, dense_mode) =
            crate::fast_parse::try_parse_html_soa_fast(&dense_html).expect("expected fast path");
        assert_eq!(dense_mode, "CSS1Compat");
        assert_nodes_eq(
            &soa_to_node(&dense_soa, 0),
            &parse_html_document(&dense_html),
        );
        // Cases that MUST bail out cleanly and still produce exact html5ever parity via parse_html_soa
        let bailout_cases = [
            "<div>missing doctype</div>",
            "<!doctype html><html><head></head><body><table>stray<tr><td>1</td></tr></table></body></html>",
            "<!doctype html><html><head></head><body><b><i></b></i></body></html>",
            "<!doctype html><html><head></head><body><svg><rect/></svg></body></html>",
            "<!doctype html><html><head></head><body><template><p>x</p></template></body></html>",
            "<!doctype html><html><head></head><body><p>&mdash;</p></body></html>",
            "<!doctype html><html><head></head><body><form><form><input></form></form></body></html>",
            "<!doctype html><html><head></head><body><button><button>nested</button></button></body></html>",
            "<!doctype html><html><head></head><body><textarea>&#10;lead</textarea></body></html>",
            "<!doctype html><html><head><textarea>x</textarea></head><body></body></html>",
            "<!doctype html><html><head></head><body><table><form><tr><td>x</td></tr></form></table></body></html>",
            "<!doctype html><html><head></head><body><textarea>unclosed</body></html>",
        ];
        for html in bailout_cases {
            assert!(
                crate::fast_parse::try_parse_html_soa_fast(html).is_err(),
                "expected bailout for {html}"
            );
            let soa = parse_html_soa(html);
            let actual = soa_to_node(&soa, 0);
            let expected = parse_html_document(html);
            assert_nodes_eq(&actual, &expected);
        }
    }

    #[test]
    fn fast_path_html5_parser_differential_parity_battery() {
        let cases = [
            // F1: <title> inside <body> must parse as RCDATA, not child elements
            "<!DOCTYPE html><html><head></head><body><title><b>not-elem</b></title></body></html>",
            // F2: <center> and <summary> implicitly close <p>
            "<!DOCTYPE html><html><head></head><body><p>a<center>b</center></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a<center>b</center></p></body></html>",
            "<!DOCTYPE html><html><head></head><body><details><p>a<summary>b</summary></details></body></html>",
            "<!DOCTYPE html><html><head></head><body><details><p>a<summary>b</summary></p></details></body></html>",
            // F9: <pre>&#10; strips leading newline after entity decode
            "<!DOCTYPE html><html><head></head><body><pre>&#10;hello</pre></body></html>",
            "<!DOCTYPE html><html><head></head><body><pre>&#x0a;hello</pre></body></html>",
            // F12: void end tag before DOCTYPE must enter quirks mode & ignore DOCTYPE
            "</img><!DOCTYPE html><html><head></head><body><p>hi</p></body></html>",
            // More HTML5 edge cases to fuzz fast_parse vs html5ever:
            "<!DOCTYPE html><html><head></head><body><p>1</p></body><!-- c -->\n</html>\n",
            "<!DOCTYPE html><html><head></head><body>hi</body><!-- c -->\n</html>",
            "<!DOCTYPE html><html><head></head><body><table><caption><p>a</caption></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><colgroup>  <col></colgroup><tr><td>x</td></tr></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><img src=foo.png/><span>ok</span></body></html>",
            "<!DOCTYPE html><html><head></head><body><div /><span>inside</span></div></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a<blockquote>b</blockquote></p></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a<fieldset>b</fieldset></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a<figcaption>b</figcaption></body></html>",
            "<!DOCTYPE html><html><head></head><body><ul><li>a<p>b<li>c</ul></body></html>",
            "<!DOCTYPE html><html><head></head><body><ul><li><div><ul><li>a</ul></div><li>b</ul></body></html>",
            "<!DOCTYPE html><html><head></head><body><dl><dt>a<div><dt>b</div></dl></body></html>",
            "<!DOCTYPE html><html><head></head><body><b><p>1<div>2</div></b></body></html>",
            "<!DOCTYPE html><html><head></head><body><p><b>1<div>2</div></b></body></html>",
            "<!DOCTYPE html><html><head></head><body><h1><span><h2>x</h2></span></h1></body></html>",
            "<!DOCTYPE html><html><head></head><body><h1>a<h2>b</h2></h1></body></html>",
            "<!DOCTYPE html><html><head></head><body><script>var x = '<!-- </script> -->';</script><div>ok</div></body></html>",
            "<!DOCTYPE html><html><head></head><body><style>.a::before { content: '</stylefoo>'; }</style></body></html>",
            "<!DOCTYPE html><html><head></head><body><a href=\"?a=1&copy=2\">x</a></body></html>",
            "<!DOCTYPE html><html><head></head><body><a href=\"?a=1&amp=2\">x</a></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a &; b &#; c &#x; d</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>a &amp b &lt c</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><DIV DATA-X=\"1\" data-x=\"2\">hi</DIV></body></html>",
            "<!DOCTYPE html><html><head></head><body><base href=\"/\"><link rel=\"x\"><meta name=\"y\"></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>hi</p></br></body></html>",
            "<!DOCTYPE html><html><head></head><body><div></img></div></body></html>",
            "<!DOCTYPE html><html><head><title>a &lt; b</title><style>body{}</style><script>1<2</script></head><body><p>ok</p></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><thead><tr><th>h</th></tr></thead><tbody><tr><td>1</td><td>2</tr></tbody><tfoot><tr><td>f</td></tr></tfoot></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><table><tr><td>a<td>b</table></body></html>",
            "<!DOCTYPE html><html><head></head><body><p>x<table id=\"t\"><tr><td>1</td></tr></table></body></html>",
            "<!DOCTYPE html><html><head></head><body><pre>\n\nline</pre></body></html>",
            "<!DOCTYPE html><html><head></head><body><pre><!--c-->\nline</pre></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=1 b='2' c=\"3\" d>ok</div></body></html>",
            "<!DOCTYPE html><html><head></head><body><div a=\"1\" / >ok</div></body></html>",
            "<!DOCTYPE html><html>  <head>  </head>  <body>  </body>  </html>  ",
        ];
        let mut failures = Vec::new();
        for html in cases {
            let (soa, mode) = parse_html_soa_with_compat_mode(html);
            let actual = soa_to_node(&soa, 0);
            let expected = parse_html_document(html);
            let expected_mode = {
                let sink = SoaTreeSink::with_capacity(html.len());
                let sink = html5ever::parse_document(sink, ParseOpts::default())
                    .from_utf8()
                    .read_from(&mut html.as_bytes())
                    .unwrap();
                let qm = sink.quirks_mode.get();
                match qm {
                    html5ever::tree_builder::QuirksMode::Quirks => "BackCompat",
                    _ => "CSS1Compat",
                }
            };
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                assert_eq!(mode, expected_mode, "compat_mode mismatch for {html}");
                assert_nodes_eq(&actual, &expected);
            }));
            if res.is_err() {
                failures.push(html);
            }
        }
        assert!(
            failures.is_empty(),
            "fast_parse diverged from html5ever on {} cases:\n{:#?}",
            failures.len(),
            failures
        );
    }

    #[test]
    fn compact_soa_layout_accessors_offsets_and_attr_clamp() {
        assert_eq!(std::mem::size_of::<NodeLinks>(), 16);
        assert_eq!(Soa::clamp_attr_name_id(0), 0);
        assert_eq!(Soa::clamp_attr_name_id(u32::from(u16::MAX)), u16::MAX);
        assert_eq!(Soa::clamp_attr_name_id(u32::from(u16::MAX) + 1), u16::MAX);
        assert_eq!(Soa::clamp_attr_name_id(u32::MAX), u16::MAX);

        let mut soa = Soa::default();
        assert_eq!(soa.text_offsets, vec![0]);
        assert_eq!(soa.attr_value_offsets, vec![0]);

        let t0 = soa.push_text_span("hello");
        let t1 = soa.push_text_span("world");
        assert_eq!(soa.text_at(t0), "hello");
        assert_eq!(soa.text_at(t1), "world");
        // Tail append mutates t1 in place without allocating a new span id.
        let t1_after = soa.append_to_text_span(t1, "!");
        assert_eq!(t1_after, t1);
        assert_eq!(soa.text_at(t1_after), "world!");
        // Non-tail append allocates a new monotonic span and leaves t1 untouched.
        let t0_after = soa.append_to_text_span(t0, " there");
        assert_ne!(t0_after, t0);
        assert_eq!(soa.text_at(t0_after), "hello there");
        assert_eq!(soa.text_at(t1_after), "world!");

        let v0 = soa.push_attr_value_raw("alpha");
        let v1 = soa.push_attr_value_raw("beta");
        assert_eq!(soa.attr_value_at(v0), "alpha");
        assert_eq!(soa.attr_value_at(v1), "beta");
        assert_eq!(soa.attr_value_at(99), "");

        soa.kind_ns.push(Soa::pack_kind_ns(ELEMENT_NODE, 1));
        soa.kind_ns.push(Soa::pack_kind_ns(TEXT_NODE, 0));
        soa.links.push(NodeLinks {
            parent: -1,
            first_child: 1,
            next_sib: -1,
            prev_sib: -1,
        });
        soa.links.push(NodeLinks {
            parent: 0,
            first_child: -1,
            next_sib: -1,
            prev_sib: -1,
        });
        soa.payload.push(4);
        soa.payload.push(t0_after);

        assert_eq!(soa.node_type_at(0), ELEMENT_NODE);
        assert_eq!(soa.ns_at(0), 1);
        assert_eq!(soa.attr_start_at(0), 4);
        assert_eq!(soa.text_id_at(0), -1);
        assert_eq!(soa.first_child_at(0), 1);

        assert_eq!(soa.node_type_at(1), TEXT_NODE);
        assert_eq!(soa.ns_at(1), 0);
        assert_eq!(soa.text_id_at(1), t0_after);
        assert_eq!(soa.attr_start_at(1), -1);
        assert_eq!(soa.parent_at(1), 0);
    }

    #[cfg(feature = "html-parser")]
    #[test]
    fn zero_copy_soa_handles_mixed_raw_pushes_cleanly() {
        let mut soa = parse_html_soa(
            "<!DOCTYPE html><html><head></head><body><div class=\"a\">hi</div></body></html>",
        );
        assert_ne!(soa.attr_val_spans.len(), 0);
        assert_ne!(soa.text_spans.len(), 0);
        let extra_attr = soa.push_attr_value_raw("added-attr");
        let extra_text = soa.push_text_span("added-text");
        assert_eq!(soa.attr_value_at(extra_attr), "added-attr");
        assert_eq!(soa.text_at(extra_text), "added-text");

        // Cover parse_html_document_count, parse_html_fragment, parse_html_fragment_context (html/svg/math),
        // quirks mode fallback, and non-preorder html5ever fallback.
        assert!(
            parse_html_document_count("<!DOCTYPE html><html><body><p>1</p></body></html>") >= 4
        );
        let _ = parse_html_fragment("<div><span>hi</span></div>");
        let _ = parse_html_fragment_context("<rect/>", "svg g");
        let _ = parse_html_fragment_context("<mi>x</mi>", "math mrow");
        let _ = parse_html_fragment_context("<td>1</td>", "tr");
        let _ = parse_html_fragment_context("<p>1</p>", "");
        let _ = parse_html_fragment_context("<p>1</p>", "other div");
        let (_, qmode) = parse_html_soa_with_compat_mode(
            "<html><body><table><div>foster</div></table></body></html>",
        );
        assert_eq!(qmode, "BackCompat");
        let (_, smode) = parse_html_soa_with_compat_mode(
            "<!DOCTYPE html><html><body><svg><rect/></svg></body></html>",
        );
        assert_eq!(smode, "CSS1Compat");

        // Cover <selectedcontent> RcDom -> SoaBuilder path (optgroup disabled, nested option with comment & span,
        // template, svg xlink:href prefix override, math, quirks mode, comments, unlink via foster parenting)
        let sel_html = concat!(
            "<!DOCTYPE html><html><body>",
            "<!-- top comment -->",
            "<template><p>tpl</p></template>",
            "<svg><a xlink:href=\"#x\"><rect/></a></svg>",
            "<math><mi>x</mi></math>",
            "<select><button><selectedcontent></selectedcontent></button>",
            "<optgroup disabled><option>Dis</option></optgroup>",
            "<optgroup><option><span>Opt<!-- c -->1</span></option><option selected>Sel</option></optgroup>",
            "</select>",
            "<select><button><selectedcontent></selectedcontent></button><option>First</option></select>",
            "<select><button><selectedcontent></selectedcontent></button><optgroup><optgroup><option>Nested</option></optgroup></optgroup></select>",
            "<table><div>foster</div><tr><td>x</td></tr></table>",
            "<b><i></b></i>",
            "</body></html>",
        );
        let (sc_soa, sc_mode) = parse_html_soa_with_compat_mode(sel_html);
        assert_eq!(sc_mode, "CSS1Compat");
        assert_ne!(sc_soa.attr_prefix_overrides.len(), 0);
        assert!(sc_soa.has_non_html);
        // Check attr_prefix_at on both overridden and non-overridden attr indices
        let ov_idx = sc_soa.attr_prefix_overrides[0].0 as usize;
        assert_ne!(sc_soa.attr_prefix_at(ov_idx), "");
        assert_eq!(sc_soa.attr_prefix_at(usize::MAX), "");
        // Quirks mode <selectedcontent>
        let (_, qsc_mode) = parse_html_soa_with_compat_mode(
            "<html><body><select><button><selectedcontent></selectedcontent></button><option>A</option></select></body></html>",
        );
        assert_eq!(qsc_mode, "BackCompat");
        // StrPool::get_checked & Soa helper bounds & string_at & append_to_text_span_zc
        assert!(sc_soa.tag_names.get_checked(0).is_some());
        assert!(sc_soa.tag_names.get_checked(99_999).is_none());
        assert_eq!(sc_soa.attr_value_at(99_999), "");
        assert_eq!(sc_soa.text_at(-1), "");
        assert_eq!(sc_soa.text_at(99_999), "");
        assert_eq!(sc_soa.string_at(-1), "");
        let mut zc = Soa {
            source: "abcdef".to_owned(),
            ..Soa::default()
        };
        let tid = zc.push_text_source_span(0, 3);
        let tid = zc.append_to_text_span_zc(tid, "abcdef", "def", Some((3, 6)));
        assert_eq!(zc.text_at(tid), "abcdef");
        let tid = zc.append_to_text_span_zc(tid, "abcdef", "", None);
        assert_eq!(zc.text_at(tid), "abcdef");
        let tid = zc.append_to_text_span_zc(tid, "abcdef", "xyz", None);
        assert_eq!(zc.text_at(tid), "abcdefxyz");
        let tid = zc.append_to_text_span_zc(tid, "abcdef", "!", None);
        assert_eq!(zc.text_at(tid), "abcdefxyz!");
        // Wave 3: exercise TreeSink::remove_from_parent/unlink, add_attrs_if_missing,
        // append_to_text_span, and Comment NodeData cloning via html5ever slow parse
        let sink_html = concat!(
            "<!DOCTYPE html><html a=\"1\"><html b=\"2\"><body x=\"1\"><body y=\"2\">",
            "<b><i><p>a</b>b</i></p>",
            "<table><div>foster1</div>text-foster<tr><td>c</td></tr></table>",
            "<p>seg1<!-- -->seg2</p>",
            "</body></html>",
        );
        let (sink_soa, _) = parse_html_soa_with_compat_mode(sink_html);
        assert!(sink_soa.kind_ns.len() > 5);
        // Trigger append_to_text_span directly on arena & non-arena spans
        let mut s2 = Soa::default();
        let t1 = s2.push_text_span("hello");
        let t2 = s2.append_to_text_span(t1, " world");
        assert_eq!(s2.text_at(t2), "hello world");
        let t3 = s2.push_text_span("other");
        let t4 = s2.append_to_text_span(t2, "!");
        assert_eq!(s2.text_at(t4), "hello world!");
        assert_eq!(s2.text_at(t3), "other");
    }
}

#[cfg(all(test, feature = "full-dom"))]
mod cov_e_tests {
    use super::*;

    #[test]
    fn cov_e_core_soa_and_rcdata() {
        let mut soa = Soa::default();
        let tid1 = soa.push_text_span("hello");
        let tid2 = soa.append_to_text_span(tid1, " world");
        let tid3 = soa.append_to_text_span(tid2, "!");
        let _ = (tid1, tid2, tid3);
    }

    #[test]
    fn cov_w5_core_edge_cases() {
        let mut soa = Soa::default();
        assert_eq!(soa.attr_prefix_id_at(0), None);
        soa.attr_prefix_overrides.push((2, 10));
        soa.attr_prefix_overrides.push((5, 20));
        assert_eq!(soa.attr_prefix_id_at(2), Some(10));
        assert_eq!(soa.attr_prefix_id_at(3), None);

        assert_eq!(soa.append_to_text_span(-1, "x"), -1);
        assert_eq!(soa.append_to_text_span(0, ""), 0);

        let html = "<!DOCTYPE html><html a=1><body b=2><html c=3><body d=4><template><span>t</span></template><select><selectedcontent></selectedcontent><option selected>opt</option><hr><optgroup><option>o2</option></optgroup></select><svg><a xlink:href=\"x\"></a></svg><table><tr><div>foster</div></tr></table></body></html>";
        let (parsed, _) = parse_html_soa_with_compat_mode(html);
        assert!(parsed.kind_ns.len() > 5);
    }

    #[test]
    fn cov_w20_core_targeted() {
        let html = "<!DOCTYPE html><select><button><selectedcontent></selectedcontent></button><optgroup disabled><option selected>A<span>1</span><!--c--></option></optgroup></select>";
        let (parsed, _) = parse_html_soa_with_compat_mode(html);
        assert!(parsed.kind_ns.len() > 5);

        let mut soa = Soa::default();
        assert_eq!(soa.attr_value_at(999), "");
        assert_eq!(soa.text_at(999), "");

        assert_eq!(soa.push_attr_value_raw(""), 0);
        assert_eq!(soa.push_text_span(""), 0);

        let mut interner = StrInterner::with_capacity(8);
        let mut pool = StrPool::default();
        assert_eq!(interner.intern(&mut pool, ""), 0);
    }

    #[test]
    fn cov_w21_core_strpool_and_soa() {
        let mut interner = StrInterner::with_capacity(4);
        let mut pool = StrPool::default();
        let a = interner.intern(&mut pool, "alpha");
        let b = interner.intern(&mut pool, "alpha");
        assert_eq!(a, b);
        assert_ne!(interner.intern(&mut pool, "beta"), a);

        let mut soa = Soa::default();
        let av = soa.push_attr_value_raw("val");
        assert_eq!(soa.attr_value_at(av), "val");
        soa.attr_prefix_overrides.push((1, 7));
        soa.attr_prefix_overrides.push((4, 9));
        assert_eq!(soa.attr_prefix_id_at(4), Some(9));
        assert_eq!(soa.attr_prefix_id_at(0), None);
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "tests/inline_core.rs"]
mod cov_inline;
