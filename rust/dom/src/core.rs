//! Shared parser core. No binding deps — html5ever in, plain nested tree out.
//! Both front-ends (napi-rs native, wasm-bindgen fallback) wrap this unchanged.
//!
//! Plan note: this is the "full marshaling" version — a *complete* tree.
//! The `SoA` flat-buffer (architecture Layer 1) is a later optimization, gated on
//! marshaling proving to be the actual cost. Do not SoA-ify here yet.

use html5ever::driver::ParseOpts;
use html5ever::tendril::StrTendril;
use html5ever::tendril::TendrilSink;
use html5ever::tokenizer::{BufferQueue, Token, TokenSink, TokenSinkResult, Tokenizer};
use html5ever::tree_builder::TreeBuilder;
use html5ever::tree_builder::TreeBuilderOpts;
use html5ever::TokenizerResult;
use html5ever::{ns, parse_fragment, LocalName, QualName};
use markup5ever_rcdom::{Handle, NodeData, RcDom};

/// DOM nodeType constants (subset html5ever can emit).
pub const ELEMENT_NODE: u8 = 1;
pub const TEXT_NODE: u8 = 3;
pub const PROCESSING_INSTRUCTION_NODE: u8 = 7;
pub const COMMENT_NODE: u8 = 8;
pub const DOCUMENT_NODE: u8 = 9;
pub const DOCUMENT_TYPE_NODE: u8 = 10;
pub const DOCUMENT_FRAGMENT_NODE: u8 = 11;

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

/// Parse options matching html5lib-tests defaults (scripting flag off, so
/// `<noscript>` content is parsed as markup rather than rawtext).
fn opts() -> ParseOpts {
    opts_with_scripting(false)
}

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

/// A token sink that applies [`chrome_doctype`] before the wrapped sink (html5ever's tree
/// builder) sees a token.
pub struct ChromeTokens<S>(pub S);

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

/// Does `html` mention `<selectedcontent>` (ASCII case-insensitive)? Gates [`fill_selectedcontent`].
#[must_use]
pub fn mentions_selectedcontent(html: &str) -> bool {
    html.as_bytes()
        .windows(15)
        .any(|w| w.eq_ignore_ascii_case(b"selectedcontent"))
}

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

fn html_element(node: &Handle, local: &str) -> bool {
    matches!(&node.data, NodeData::Element { name, .. } if name.ns == ns!(html) && &*name.local == local)
}

fn has_attribute(node: &Handle, local: &str) -> bool {
    matches!(&node.data, NodeData::Element { attrs, .. }
        if attrs.borrow().iter().any(|a| a.name.ns == ns!() && &*a.name.local == local))
}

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

fn append_handle(parent: &Handle, child: Handle) {
    child.parent.set(Some(std::rc::Rc::downgrade(parent)));
    parent.children.borrow_mut().push(child);
}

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

/// Index-addressed flat tree. Node index IS its id; node 0 is the document.
#[cfg_attr(
    feature = "wasm-bind",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
#[derive(Default)]
pub struct Soa {
    pub node_type: Vec<u8>,    // DOM nodeType
    pub ns: Vec<u8>,           // 0 html, 1 svg, 2 math
    pub tag_id: Vec<u16>,      // index into tag_names (elements); 0 otherwise
    pub parent: Vec<i32>,      // -1 for root
    pub first_child: Vec<i32>, // -1 if none
    pub next_sib: Vec<i32>,    // -1 if none
    pub prev_sib: Vec<i32>,    // -1 if none (O(1) previous_element_sibling!)
    pub text_id: Vec<i32>,     // index into text_spans for text/comment/doctype-name; -1
    /// Sparse `(node_idx, pub_id, sys_id)` entries for DOCTYPE nodes only (avoids
    /// two full `Vec<i32>` columns across every node).
    pub doctype_ids: Vec<(u32, i32, i32)>,
    pub attr_start: Vec<i32>, // offset into attr_* tables; -1 if none
    pub attr_count: Vec<u16>, // attrs for this node
    // flat attr tables — names interned in arena pools, values pooled in flat arena
    pub attr_name_id: Vec<u32>,  // index into attr_names
    pub attr_value_id: Vec<u32>, // index into attr_value_spans
    /// Sparse `(attr_index, prefix_id)` overrides for foreign-content prefixed attrs
    /// (`xlink:`, `xml:`, `xmlns:`). Empty (0 B) for ordinary HTML documents!
    pub attr_prefix_overrides: Vec<(u32, u32)>,
    // arena-packed string tables (`2` allocs each instead of `1 + N` heap Strings!)
    pub tag_names: StrPool,
    pub attr_names: StrPool,
    pub attr_prefixes: StrPool,
    // flat attr value arena + (start, end) spans — eliminates thousands of per-value String allocs
    pub attr_value_arena: String,
    pub attr_value_spans: Vec<(u32, u32)>,
    // flat text arena + (start, end) spans — eliminates thousands of per-node String allocs
    pub text_arena: String,
    pub text_spans: Vec<(u32, u32)>,
    /// `true` when nodes `0..node_type.len()` are strictly in DFS document preorder
    /// with every node `1..len` attached under node `0`.
    pub is_preorder: bool,
    /// `true` when at least one element in `ns` is non-HTML (`svg` / `math`).
    pub has_non_html: bool,
    /// Cached interned `attr_name_id` for `"id"` (avoids linear scans over `attr_names`).
    pub id_attr_nid: Option<u32>,
    /// Cached interned `attr_name_id` for `"class"` (avoids linear scans over `attr_names`).
    pub class_attr_nid: Option<u32>,
}

impl Soa {
    #[inline]
    #[must_use]
    pub fn attr_value_at(&self, id: u32) -> &str {
        let Some(&(start, end)) = self.attr_value_spans.get(id as usize) else {
            return "";
        };
        &self.attr_value_arena[start as usize..end as usize]
    }

    #[inline]
    #[must_use]
    pub fn push_attr_value_raw(&mut self, s: &str) -> u32 {
        let id = self.attr_value_spans.len() as u32;
        let start = self.attr_value_arena.len() as u32;
        self.attr_value_arena.push_str(s);
        let end = self.attr_value_arena.len() as u32;
        self.attr_value_spans.push((start, end));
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
    pub fn string_at(&self, id: i32) -> &str {
        if id < 0 {
            return "";
        }
        let Some(&(start, end)) = self.text_spans.get(id as usize) else {
            return "";
        };
        &self.text_arena[start as usize..end as usize]
    }

    #[inline]
    pub(crate) fn push_text_span(&mut self, s: &str) -> i32 {
        let id = self.text_spans.len() as i32;
        let start = self.text_arena.len() as u32;
        self.text_arena.push_str(s);
        let end = self.text_arena.len() as u32;
        self.text_spans.push((start, end));
        id
    }

    #[inline]
    pub(crate) fn append_to_text_span(&mut self, text_id: i32, extra: &str) {
        if extra.is_empty() || text_id < 0 {
            return;
        }
        let slot = text_id as usize;
        let (start, end) = self.text_spans[slot];
        if end as usize == self.text_arena.len() {
            self.text_arena.push_str(extra);
            self.text_spans[slot].1 = self.text_arena.len() as u32;
        } else {
            let new_start = self.text_arena.len() as u32;
            let len = (end - start) as usize;
            self.text_arena.reserve(len + extra.len());
            // Copy existing slice to tail of arena then append extra.
            let copy = self.text_arena[start as usize..end as usize].to_owned();
            self.text_arena.push_str(&copy);
            self.text_arena.push_str(extra);
            self.text_spans[slot] = (new_start, self.text_arena.len() as u32);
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

pub(crate) struct ArenaStrInterner {
    table: hashbrown::HashTable<u32>,
}

impl ArenaStrInterner {
    pub(crate) fn with_capacity(cap: usize) -> Self {
        Self {
            table: hashbrown::HashTable::with_capacity(cap),
        }
    }

    #[inline]
    pub(crate) fn intern(
        &mut self,
        arena: &mut String,
        spans: &mut Vec<(u32, u32)>,
        s: &str,
    ) -> u32 {
        let hash = fx_hash_str(s);
        if let Some(&id) = self.table.find(hash, |&idx| {
            let (st, en) = spans[idx as usize];
            &arena[st as usize..en as usize] == s
        }) {
            return id;
        }
        let id = spans.len() as u32;
        let start = arena.len() as u32;
        arena.push_str(s);
        let end = arena.len() as u32;
        spans.push((start, end));
        self.table.insert_unique(hash, id, |&idx| {
            let (st, en) = spans[idx as usize];
            fx_hash_str(&arena[st as usize..en as usize])
        });
        id
    }
}

struct SoaBuilder {
    soa: Soa,
    tag_map: StrInterner,
    attr_name_map: StrInterner,
    attr_prefix_map: StrInterner,
    attr_value_map: ArenaStrInterner,
}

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
            &mut self.soa.attr_value_spans,
            value,
        )
    }
    fn push_string(&mut self, s: &str) -> i32 {
        self.soa.push_text_span(s)
    }

    // Allocate this node + descendants; return its index.
    fn alloc_node(&mut self, handle: &Handle, parent: i32) -> (i32, Option<Handle>) {
        let idx = self.soa.node_type.len();
        // push placeholders; fill scalars below
        self.soa.node_type.push(0);
        self.soa.ns.push(0);
        self.soa.tag_id.push(0);
        self.soa.parent.push(parent);
        self.soa.first_child.push(-1);
        self.soa.next_sib.push(-1);
        self.soa.prev_sib.push(-1);
        self.soa.text_id.push(-1);
        self.soa.attr_start.push(-1);
        self.soa.attr_count.push(0);

        let mut template_content: Option<Handle> = None;

        match &handle.data {
            NodeData::Document => self.soa.node_type[idx] = DOCUMENT_NODE,
            NodeData::Doctype {
                name,
                public_id,
                system_id,
            } => {
                self.soa.node_type[idx] = DOCUMENT_TYPE_NODE;
                self.soa.text_id[idx] = self.push_string(name);
                let pub_id = self.push_string(public_id);
                let sys_id = self.push_string(system_id);
                self.soa.doctype_ids.push((idx as u32, pub_id, sys_id));
            }
            NodeData::Text { contents } => {
                self.soa.node_type[idx] = TEXT_NODE;
                self.soa.text_id[idx] = self.push_string(&contents.borrow());
            }
            NodeData::Comment { contents } => {
                self.soa.node_type[idx] = COMMENT_NODE;
                self.soa.text_id[idx] = self.push_string(contents);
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
                self.soa.node_type[idx] = ELEMENT_NODE;
                let ns_code = if name.ns == ns!(svg) {
                    1
                } else if name.ns == ns!(mathml) {
                    2
                } else {
                    0
                };
                self.soa.ns[idx] = ns_code;
                if ns_code != 0 {
                    self.soa.has_non_html = true;
                }
                self.soa.tag_id[idx] = self.intern_tag(&name.local) as u16;
                let borrowed = attrs.borrow();
                if !borrowed.is_empty() {
                    self.soa.attr_start[idx] = self.soa.attr_name_id.len() as i32;
                    self.soa.attr_count[idx] = borrowed.len() as u16;
                    for attr in borrowed.iter() {
                        let attr_idx = self.soa.attr_name_id.len() as u32;
                        let nid = self.intern_attr_name(&attr.name.local);
                        self.soa.attr_name_id.push(nid);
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
        let first = self.soa.node_type.len() as i32;
        while let Some((handle, parent, content)) = pending.pop() {
            let (index, template) = self.alloc_node(&handle, parent);
            last_child.push(-1);
            if content {
                self.soa.node_type[index as usize] = DOCUMENT_FRAGMENT_NODE;
                self.soa.tag_id[index as usize] = self.intern_tag("content") as u16;
            }
            if parent >= 0 {
                let previous = last_child[parent as usize];
                if previous < 0 {
                    self.soa.first_child[parent as usize] = index;
                } else {
                    self.soa.next_sib[previous as usize] = index;
                    self.soa.prev_sib[index as usize] = previous;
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

impl SoaSinkInner {
    fn with_capacity(html_len: usize) -> Self {
        let est_nodes = (html_len / 24).clamp(16, 1 << 20);
        let est_attrs = est_nodes;
        let est_text = (html_len / 2).clamp(64, 1 << 24);
        let est_attr_val_bytes = (html_len / 4).clamp(64, 1 << 22);

        let soa = Soa {
            node_type: Vec::with_capacity(est_nodes),
            ns: Vec::with_capacity(est_nodes),
            tag_id: Vec::with_capacity(est_nodes),
            parent: Vec::with_capacity(est_nodes),
            first_child: Vec::with_capacity(est_nodes),
            next_sib: Vec::with_capacity(est_nodes),
            prev_sib: Vec::with_capacity(est_nodes),
            text_id: Vec::with_capacity(est_nodes),
            doctype_ids: Vec::new(),
            attr_start: Vec::with_capacity(est_nodes),
            attr_count: Vec::with_capacity(est_nodes),
            attr_name_id: Vec::with_capacity(est_attrs),
            attr_value_id: Vec::with_capacity(est_attrs),
            attr_prefix_overrides: Vec::new(),
            tag_names: StrPool::with_capacity(48, 384),
            attr_names: StrPool::with_capacity(64, 640),
            attr_prefixes: StrPool::default(),
            attr_value_arena: String::with_capacity(est_attr_val_bytes),
            attr_value_spans: Vec::with_capacity(256),
            text_arena: String::with_capacity(est_text),
            text_spans: Vec::with_capacity(est_nodes / 2 + 8),
            is_preorder: true,
            has_non_html: false,
            id_attr_nid: None,
            class_attr_nid: None,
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
        let id = self.soa.node_type.len() as u32;
        self.soa.node_type.push(node_type);
        self.soa.ns.push(ns);
        if ns != 0 {
            self.soa.has_non_html = true;
        }
        self.soa.tag_id.push(tag_id as u16);
        self.soa.parent.push(-1);
        self.soa.first_child.push(-1);
        self.soa.next_sib.push(-1);
        self.soa.prev_sib.push(-1);
        self.soa.text_id.push(text_id);
        if node_type == DOCUMENT_TYPE_NODE {
            self.soa.doctype_ids.push((id, pub_id, sys_id));
        }
        self.soa.attr_start.push(-1);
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
        let parent = self.soa.parent[idx];
        if parent < 0 {
            return;
        }
        self.soa.is_preorder = false;
        let p = parent as usize;
        let prev = self.soa.prev_sib[idx];
        let next = self.soa.next_sib[idx];
        if prev < 0 {
            self.soa.first_child[p] = next;
        } else {
            self.soa.next_sib[prev as usize] = next;
        }
        if next < 0 {
            self.last_child[p] = prev;
        } else {
            self.soa.prev_sib[next as usize] = prev;
        }
        self.soa.parent[idx] = -1;
        self.soa.prev_sib[idx] = -1;
        self.soa.next_sib[idx] = -1;
        self.attached_count = self.attached_count.saturating_sub(1);
    }

    #[inline]
    fn append_node(&mut self, parent: u32, id: u32) {
        let idx = id as usize;
        if self.soa.parent[idx] >= 0 {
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
                    cur = self.soa.parent[cur as usize];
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
        self.soa.parent[idx] = parent as i32;
        self.soa.prev_sib[idx] = prev;
        self.soa.next_sib[idx] = -1;
        if prev < 0 {
            self.soa.first_child[p] = id as i32;
        } else {
            self.soa.next_sib[prev as usize] = id as i32;
        }
        self.last_child[p] = id as i32;
    }

    #[inline]
    fn insert_node_before(&mut self, sibling: u32, id: u32) {
        self.soa.is_preorder = false;
        let idx = id as usize;
        if self.soa.parent[idx] >= 0 {
            self.unlink(id);
        }
        self.attached_count += 1;
        let sib = sibling as usize;
        let parent = self.soa.parent[sib];
        debug_assert!(parent >= 0);
        let prev = self.soa.prev_sib[sib];
        self.soa.parent[idx] = parent;
        self.soa.prev_sib[idx] = prev;
        self.soa.next_sib[idx] = sibling as i32;
        self.soa.prev_sib[sib] = id as i32;
        if prev < 0 {
            self.soa.first_child[parent as usize] = id as i32;
        } else {
            self.soa.next_sib[prev as usize] = id as i32;
        }
    }

    #[inline]
    fn push_attr(&mut self, attr: &html5ever::Attribute) {
        let local = &*attr.name.local;
        let nid = self.attr_name_map.intern(&mut self.soa.attr_names, local);
        if self.soa.id_attr_nid.is_none() && local == "id" {
            self.soa.id_attr_nid = Some(nid);
        } else if self.soa.class_attr_nid.is_none() && local == "class" {
            self.soa.class_attr_nid = Some(nid);
        }
        let vid = self.attr_value_map.intern(
            &mut self.soa.attr_value_arena,
            &mut self.soa.attr_value_spans,
            &attr.value,
        );
        let attr_idx = self.soa.attr_name_id.len() as u32;
        self.soa.attr_name_id.push(nid);
        self.soa.attr_value_id.push(vid);
        if let Some(pfx) = attr.name.prefix.as_ref().filter(|p| !p.is_empty()) {
            let pid = self
                .attr_prefix_map
                .intern(&mut self.soa.attr_prefixes, pfx);
            self.soa.attr_prefix_overrides.push((attr_idx, pid));
        }
    }
}

struct SoaTreeSink {
    inner: std::cell::RefCell<SoaSinkInner>,
    quirks_mode: std::cell::Cell<html5ever::tree_builder::QuirksMode>,
}

impl SoaTreeSink {
    fn with_capacity(html_len: usize) -> Self {
        Self {
            inner: std::cell::RefCell::new(SoaSinkInner::with_capacity(html_len)),
            quirks_mode: std::cell::Cell::new(html5ever::tree_builder::QuirksMode::NoQuirks),
        }
    }
}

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
            if s.attached_count + 1 != s.soa.node_type.len() {
                s.soa.is_preorder = false;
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
            s.soa.attr_start[id as usize] = s.soa.attr_name_id.len() as i32;
            s.soa.attr_count[id as usize] = attrs.len() as u16;
            for attr in &attrs {
                s.push_attr(attr);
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
                if last >= 0 && s.soa.node_type[last as usize] == TEXT_NODE {
                    let tid = s.soa.text_id[last as usize];
                    s.soa.append_to_text_span(tid, &text);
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
        let has_parent = self.inner.borrow().soa.parent[*element as usize] >= 0;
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
                let prev = s.soa.prev_sib[*sibling as usize];
                if prev >= 0 && s.soa.node_type[prev as usize] == TEXT_NODE {
                    let tid = s.soa.text_id[prev as usize];
                    s.soa.append_to_text_span(tid, &text);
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
        let existing_start = s.soa.attr_start[idx];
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
        s.soa.attr_start[idx] = new_start as i32;
        s.soa.attr_count[idx] = (existing_count + missing.len()) as u16;
    }

    fn remove_from_parent(&self, target: &u32) {
        self.inner.borrow_mut().unlink(*target);
    }

    fn reparent_children(&self, node: &u32, new_parent: &u32) {
        let mut s = self.inner.borrow_mut();
        let mut cur = s.soa.first_child[*node as usize];
        s.soa.first_child[*node as usize] = -1;
        s.last_child[*node as usize] = -1;
        while cur >= 0 {
            let next = s.soa.next_sib[cur as usize];
            let c = cur as usize;
            s.soa.parent[c] = -1;
            s.soa.prev_sib[c] = -1;
            s.soa.next_sib[c] = -1;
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

/// Parse a full document into the `SoA` flat buffer.
#[must_use]
pub fn parse_html_soa(html: &str) -> Soa {
    parse_html_soa_with_compat_mode(html).0
}

/// Parse once and retain html5ever's document compatibility mode.
#[must_use]
pub fn parse_html_soa_with_compat_mode(html: &str) -> (Soa, &'static str) {
    parse_html_soa_with_scripting(html, false)
}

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

/// Parse a document and return only the node count — no `core::Node` tree, no
/// marshaling. Isolates raw html5ever parse cost from tree-build + boundary cost.
#[must_use]
pub fn parse_html_document_count(html: &str) -> u32 {
    let dom = parse_document_dom(html, opts());
    count(&dom.document)
}

fn count(handle: &Handle) -> u32 {
    1 + handle.children.borrow().iter().map(count).sum::<u32>()
}

/// Parse an HTML fragment (e.g. an `innerHTML=` set) in `<body>` context.
/// Returns a synthetic Document-fragment-ish root whose children are the parsed nodes.
#[must_use]
pub fn parse_html_fragment(html: &str) -> Node {
    parse_html_fragment_in(html, "", "body")
}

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

/// An HTML `textarea` / `title` fragment context: the tokenizer starts (and, a fragment
/// having no appropriate end tag, stays) in RCDATA, so the whole input is text.
pub(crate) fn is_rcdata_context(context: &QualName) -> bool {
    context.ns == ns!(html) && matches!(&*context.local, "textarea" | "title")
}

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

#[cfg(test)]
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
        let nt = soa.node_type[idx];
        let name = match nt {
            DOCUMENT_NODE => "#document".to_string(),
            TEXT_NODE => "#text".to_string(),
            COMMENT_NODE => "#comment".to_string(),
            DOCUMENT_TYPE_NODE => soa.string_at(soa.text_id[idx]).to_string(),
            _ => soa.tag_names.get(soa.tag_id[idx] as usize).to_string(),
        };
        let value = if nt == TEXT_NODE || nt == COMMENT_NODE {
            soa.string_at(soa.text_id[idx]).to_string()
        } else {
            String::new()
        };
        let namespace = if nt == ELEMENT_NODE {
            match soa.ns[idx] {
                1 => "svg".to_string(),
                2 => "math".to_string(),
                _ => String::new(),
            }
        } else {
            String::new()
        };
        let public_id = if nt == DOCUMENT_TYPE_NODE {
            soa.string_at(soa.doctype_pub_id(idx)).to_string()
        } else {
            String::new()
        };
        let system_id = if nt == DOCUMENT_TYPE_NODE {
            soa.string_at(soa.doctype_sys_id(idx)).to_string()
        } else {
            String::new()
        };
        let mut attrs = Vec::new();
        if soa.attr_start[idx] >= 0 {
            let start = soa.attr_start[idx] as usize;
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
        let mut child = soa.first_child[idx];
        let mut prev = -1i32;
        while child >= 0 {
            let ci = child as usize;
            assert_eq!(soa.parent[ci], idx as i32, "parent back-pointer mismatch");
            assert_eq!(soa.prev_sib[ci], prev, "prev_sib back-pointer mismatch");
            children.push(soa_to_node(soa, ci));
            prev = child;
            child = soa.next_sib[ci];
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
}
