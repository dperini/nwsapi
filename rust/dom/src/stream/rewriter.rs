//! Zero-DOM streaming HTML5 rewriter driven by CSS4 selectors (Cloudflare
//! `HTMLRewriter`-style transformations with O(depth) memory).

use super::compiler::{CompiledStreamSelector, StreamSelectorError};
use super::matcher::{is_void_tag, StreamEngineState};
use super::nfa::{parse_raw_attrs_owned, scan_nfa, NfaProgram, ScanTagEvent};
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;

/// Transformation applied to every element matching a streaming selector rule.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RewriteAction {
    /// Add a CSS class token if not already present.
    AddClass(String),
    /// Remove a CSS class token if present.
    RemoveClass(String),
    /// Set or replace an HTML attribute `(name, value)`.
    SetAttr(String, String),
    /// Remove an HTML attribute by lowercase name.
    RemoveAttr(String),
    /// Insert raw HTML immediately after the matched start tag.
    PrependInner(String),
    /// Insert raw HTML immediately before the matched end tag.
    AppendInner(String),
    /// Strip the entire matched element and its subtree from the stream.
    RemoveElement,
}

struct RewriteRule {
    action: RewriteAction,
}

/// Streaming HTML5 rewriter that transforms matching elements in a single pass
/// without building a DOM tree.
#[derive(Default)]
pub struct StreamingRewriter {
    selectors: Vec<CompiledStreamSelector>,
    rules: Vec<RewriteRule>,
    nfa: Option<NfaProgram>,
    keep_all_siblings: bool,
    keep_prev_sibling: bool,
    needs_type_counts: bool,
}

impl StreamingRewriter {
    /// Create an empty rewriter.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a CSS4 selector paired with a [`RewriteAction`].
    ///
    /// # Errors
    /// Returns [`StreamSelectorError`] if `selector` is invalid or requires lookahead.
    pub fn on(
        &mut self,
        selector: &str,
        action: RewriteAction,
    ) -> Result<&mut Self, StreamSelectorError> {
        let compiled = CompiledStreamSelector::compile(selector)?;
        self.keep_all_siblings |= compiled.needs_general_sibling;
        self.keep_prev_sibling |= compiled.needs_adjacent_sibling;
        self.needs_type_counts |= compiled.needs_type_counts;
        self.selectors.push(compiled);
        self.rules.push(RewriteRule { action });
        self.nfa = NfaProgram::try_compile(&self.selectors);
        Ok(self)
    }

    /// Rewrite `html` in a single streaming pass and return the transformed HTML.
    #[must_use]
    pub fn rewrite(&self, html: &str) -> String {
        if self.rules.is_empty() {
            return html.to_owned();
        }
        if let Some(ref nfa) = self.nfa {
            return self.rewrite_nfa(nfa, html);
        }
        self.rewrite_chunks_with_cap(std::iter::once(html), html.len())
    }

    /// Zero-copy `&[u8]` NFA rewriter: emits untouched HTML spans via direct
    /// slice copies without re-serializing or escaping unmodified tags.
    fn rewrite_nfa(&self, nfa: &NfaProgram, html: &str) -> String {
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
                ..
            } => {
                if skip_until_depth.is_some() {
                    return;
                }
                if matched_rules.is_empty() {
                    return;
                }
                let prev_depth = depth - 1;
                let mut remove_el = false;
                let mut needs_attr_rewrite = false;
                let mut prepends: Vec<&str> = Vec::new();
                let mut appends: Vec<&str> = Vec::new();

                for &rule_idx in matched_rules {
                    match &self.rules[rule_idx].action {
                        RewriteAction::RemoveElement => {
                            remove_el = true;
                        }
                        RewriteAction::PrependInner(s) => prepends.push(s.as_str()),
                        RewriteAction::AppendInner(s) => appends.push(s.as_str()),
                        RewriteAction::AddClass(_)
                        | RewriteAction::RemoveClass(_)
                        | RewriteAction::SetAttr(_, _)
                        | RewriteAction::RemoveAttr(_) => {
                            needs_attr_rewrite = true;
                        }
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
                            match &self.rules[rule_idx].action {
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
                    let combined = appends.concat();
                    pending_appends.push((prev_depth, combined));
                }
            }
            ScanTagEvent::End {
                tag_start,
                tag_end,
                new_depth,
                ..
            } => {
                if let Some(skip_depth) = skip_until_depth {
                    if new_depth <= skip_depth {
                        skip_until_depth = None;
                        flush_pos = tag_end;
                    }
                    return;
                }
                if pending_appends.last().is_some_and(|&(d, _)| d >= new_depth) {
                    out.push_str(&html[flush_pos..tag_start]);
                    while let Some(&(d, _)) = pending_appends.last() {
                        if d >= new_depth {
                            if let Some((_, snippet)) = pending_appends.pop() {
                                out.push_str(&snippet);
                            }
                        } else {
                            break;
                        }
                    }
                    flush_pos = tag_start;
                }
            }
        });

        if skip_until_depth.is_none() && flush_pos < html.len() {
            out.push_str(&html[flush_pos..]);
        }
        out
    }

    /// Rewrite a stream of HTML chunks in O(depth) memory.
    #[must_use]
    pub fn rewrite_chunks<'a>(&self, chunks: impl IntoIterator<Item = &'a str>) -> String {
        self.rewrite_chunks_with_cap(chunks, 0)
    }

    fn rewrite_chunks_with_cap<'a>(
        &self,
        chunks: impl IntoIterator<Item = &'a str>,
        initial_cap: usize,
    ) -> String {
        let sink = RewriteSink {
            inner: RefCell::new(RewriteState {
                engine: StreamEngineState::new(
                    &self.selectors,
                    self.keep_all_siblings,
                    self.keep_prev_sibling,
                    self.needs_type_counts,
                ),
                rules: &self.rules,
                out: String::with_capacity(initial_cap),
                skip_until_depth: None,
                pending_appends: Vec::new(),
            }),
        };
        let tokenizer = Tokenizer::new(sink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        for chunk in chunks {
            queue.push_back(StrTendril::from(chunk));
            let _ = tokenizer.feed(&queue);
        }
        tokenizer.end();
        tokenizer.sink.inner.into_inner().out
    }
}

struct RewriteState<'a> {
    engine: StreamEngineState<'a>,
    rules: &'a [RewriteRule],
    out: String,
    skip_until_depth: Option<usize>,
    /// Stack of `(stack_depth_when_pushed, html_to_append_before_end_tag)`.
    pending_appends: Vec<(usize, String)>,
}

struct RewriteSink<'a> {
    inner: RefCell<RewriteState<'a>>,
}

/// Stream escaped attribute value directly into `out` without allocating an
/// intermediate `String`.
#[inline]
fn write_escaped_attr_value(out: &mut String, val: &str) {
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

fn write_start_tag(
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

fn apply_class_add(attrs: &mut Vec<(String, String)>, cls: &str) {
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

fn apply_class_remove(attrs: &mut Vec<(String, String)>, cls: &str) {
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

impl RewriteState<'_> {
    fn on_start_tag(&mut self, tag: &Tag) {
        if self.skip_until_depth.is_some() {
            self.engine.push_skipped_start_tag(tag);
            return;
        }
        let prev_depth = self.engine.depth();
        let (elem, matched, pushed) = self.engine.push_start_tag(tag);
        let mut attrs = elem.attrs;
        let mut prepends = Vec::new();
        let mut appends = Vec::new();
        let mut remove_el = false;

        for rule_idx in matched {
            match &self.rules[rule_idx].action {
                RewriteAction::AddClass(cls) => apply_class_add(&mut attrs, cls),
                RewriteAction::RemoveClass(cls) => apply_class_remove(&mut attrs, cls),
                RewriteAction::SetAttr(k, v) => {
                    let lower = k.to_ascii_lowercase();
                    if let Some((_, existing)) = attrs.iter_mut().find(|(ek, _)| *ek == lower) {
                        existing.clone_from(v);
                    } else {
                        attrs.push((lower, v.clone()));
                    }
                }
                RewriteAction::RemoveAttr(k) => {
                    let lower = k.to_ascii_lowercase();
                    attrs.retain(|(ek, _)| *ek != lower);
                }
                RewriteAction::PrependInner(html) => prepends.push(html.as_str()),
                RewriteAction::AppendInner(html) => appends.push(html.as_str()),
                RewriteAction::RemoveElement => remove_el = true,
            }
        }

        if remove_el {
            if pushed {
                self.skip_until_depth = Some(prev_depth);
            }
            return;
        }

        let void_or_self = tag.self_closing || is_void_tag(&elem.tag);
        write_start_tag(&mut self.out, &elem.tag, &attrs, tag.self_closing);
        for snippet in prepends {
            self.out.push_str(snippet);
        }
        if !void_or_self && !appends.is_empty() {
            let combined = appends.concat();
            self.pending_appends.push((prev_depth, combined));
        }
    }

    fn on_end_tag(&mut self, tag: &Tag) {
        let new_depth = self.engine.pop_end_tag(tag);
        if let Some(skip_depth) = self.skip_until_depth {
            if new_depth <= skip_depth {
                self.skip_until_depth = None;
            }
            return;
        }
        while let Some(&(d, _)) = self.pending_appends.last() {
            if d >= new_depth {
                if let Some((_, snippet)) = self.pending_appends.pop() {
                    self.out.push_str(&snippet);
                }
            } else {
                break;
            }
        }
        self.out.push_str("</");
        let name = tag.name.as_ref();
        if name.bytes().any(|b| b.is_ascii_uppercase()) {
            self.out.push_str(&name.to_ascii_lowercase());
        } else {
            self.out.push_str(name);
        }
        self.out.push('>');
    }
}

impl TokenSink for RewriteSink<'_> {
    type Handle = ();

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        let mut st = self.inner.borrow_mut();
        match token {
            Token::TagToken(tag) => match tag.kind {
                TagKind::StartTag => st.on_start_tag(&tag),
                TagKind::EndTag => st.on_end_tag(&tag),
            },
            Token::CharacterTokens(text) => {
                if st.skip_until_depth.is_none() {
                    st.out.push_str(&text);
                }
            }
            Token::CommentToken(comment) => {
                if st.skip_until_depth.is_none() {
                    st.out.push_str("<!--");
                    st.out.push_str(&comment);
                    st.out.push_str("-->");
                }
            }
            Token::DoctypeToken(dt) => {
                if st.skip_until_depth.is_none() {
                    st.out.push_str("<!DOCTYPE ");
                    if let Some(name) = dt.name {
                        st.out.push_str(&name);
                    } else {
                        st.out.push_str("html");
                    }
                    st.out.push('>');
                }
            }
            Token::NullCharacterToken | Token::EOFToken | Token::ParseError(_) => {}
        }
        TokenSinkResult::Continue
    }
}
