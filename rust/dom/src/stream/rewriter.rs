//! Zero-DOM streaming HTML5 rewriter driven by CSS4 selectors (Cloudflare
//! `HTMLRewriter`-style transformations with O(depth) memory).
//!
//! Operates directly on `&[u8]`/`&str` via `nwsapi_stream::rewrite_nfa_single_pass`
//! and `nwsapi_stream::ChunkedRewriter` with **zero `html5ever` dependency**.
//! When the `html-parser` feature is enabled, sibling/positional rules fall back
//! to `html5ever::tokenizer::Tokenizer`.

use nwsapi_stream::{
    rewrite_nfa_single_pass, ChunkedRewriter, CompiledStreamSelector, NfaProgram, RewriteAction,
    StreamSelectorError,
};

#[cfg(feature = "html-parser")]
use super::matcher::{is_void_tag, StreamEngineState};
#[cfg(feature = "html-parser")]
use html5ever::tendril::StrTendril;
#[cfg(feature = "html-parser")]
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
#[cfg(feature = "html-parser")]
use nwsapi_stream::nfa::{apply_class_add, apply_class_remove, write_start_tag};
#[cfg(feature = "html-parser")]
use std::cell::RefCell;

/// Streaming HTML5 rewriter that transforms matching elements in a single pass
/// without building a DOM tree.
#[derive(Default)]
pub struct StreamingRewriter {
    selectors: Vec<CompiledStreamSelector>,
    selector_sources: Vec<String>,
    actions: Vec<RewriteAction>,
    nfa: Option<NfaProgram>,
    #[cfg(feature = "html-parser")]
    keep_all_siblings: bool,
    #[cfg(feature = "html-parser")]
    keep_prev_sibling: bool,
    #[cfg(feature = "html-parser")]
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
    /// Returns [`StreamSelectorError`] if `selector` is invalid, requires lookahead,
    /// or (without the `html-parser` feature) cannot be compiled into the 64-state NFA.
    pub fn on(
        &mut self,
        selector: &str,
        action: RewriteAction,
    ) -> Result<&mut Self, StreamSelectorError> {
        let compiled = CompiledStreamSelector::compile(selector)?;
        self.selectors.push(compiled);
        let nfa = NfaProgram::try_compile(&self.selectors);
        #[cfg(not(feature = "html-parser"))]
        if nfa.is_none() {
            self.selectors.pop();
            return Err(StreamSelectorError::Unsupported(
                "selector requires html-parser feature or exceeds 64-state NFA budget",
            ));
        }
        #[cfg(feature = "html-parser")]
        {
            let last = self.selectors.last().expect("just pushed");
            self.keep_all_siblings |= last.needs_general_sibling;
            self.keep_prev_sibling |= last.needs_adjacent_sibling;
            self.needs_type_counts |= last.needs_type_counts;
        }
        self.selector_sources.push(selector.to_owned());
        self.actions.push(action);
        self.nfa = nfa;
        Ok(self)
    }

    /// Rewrite `html` in a single streaming pass and return the transformed HTML.
    #[must_use]
    pub fn rewrite(&self, html: &str) -> String {
        if self.actions.is_empty() {
            return html.to_owned();
        }
        if let Some(ref nfa) = self.nfa {
            return rewrite_nfa_single_pass(nfa, &self.actions, html);
        }
        #[cfg(feature = "html-parser")]
        {
            self.rewrite_chunks_html5ever(std::iter::once(html), html.len())
        }
        #[cfg(not(feature = "html-parser"))]
        {
            html.to_owned()
        }
    }

    /// Rewrite a stream of HTML chunks in O(depth) memory.
    #[must_use]
    pub fn rewrite_chunks<'a>(&self, chunks: impl IntoIterator<Item = &'a str>) -> String {
        if self.actions.is_empty() {
            return chunks.into_iter().collect();
        }
        if self.nfa.is_some() {
            let mut chunked = ChunkedRewriter::new();
            for (sel, action) in self.selector_sources.iter().zip(&self.actions) {
                let _ = chunked.on(sel, action.clone());
            }
            let mut out = Vec::new();
            for c in chunks {
                chunked.write_bytes(c.as_bytes(), &mut out);
            }
            chunked.finish_bytes(&mut out);
            return String::from_utf8(out)
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
        }
        #[cfg(feature = "html-parser")]
        {
            self.rewrite_chunks_html5ever(chunks, 0)
        }
        #[cfg(not(feature = "html-parser"))]
        {
            chunks.into_iter().collect()
        }
    }

    #[cfg(feature = "html-parser")]
    fn rewrite_chunks_html5ever<'a>(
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
                actions: &self.actions,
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

#[cfg(feature = "html-parser")]
struct RewriteState<'a> {
    engine: StreamEngineState<'a>,
    actions: &'a [RewriteAction],
    out: String,
    skip_until_depth: Option<usize>,
    /// Stack of `(stack_depth_when_pushed, html_to_append_before_end_tag)`.
    pending_appends: Vec<(usize, String)>,
}

#[cfg(feature = "html-parser")]
struct RewriteSink<'a> {
    inner: RefCell<RewriteState<'a>>,
}

#[cfg(feature = "html-parser")]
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
            match &self.actions[rule_idx] {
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
            if new_depth > skip_depth {
                return;
            }
            self.skip_until_depth = None;
            if new_depth == skip_depth {
                return;
            }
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

    fn on_eof(&mut self) {
        let limit_depth = self.skip_until_depth.unwrap_or(usize::MAX);
        while let Some((d, snippet)) = self.pending_appends.pop() {
            if d < limit_depth {
                self.out.push_str(&snippet);
            }
        }
    }
}

#[cfg(feature = "html-parser")]
impl TokenSink for RewriteSink<'_> {
    type Handle = ();

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        let mut st = self.inner.borrow_mut();
        match token {
            Token::TagToken(tag) => match tag.kind {
                TagKind::StartTag => {
                    st.on_start_tag(&tag);
                    return super::matcher::start_tag_raw_result(tag.name.as_ref());
                }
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
            Token::EOFToken => st.on_eof(),
            Token::NullCharacterToken | Token::ParseError(_) => {}
        }
        TokenSinkResult::Continue
    }
}

#[cfg(test)]
mod tests {
    use super::StreamingRewriter;
    use nwsapi_stream::RewriteAction;

    #[test]
    fn empty_and_nfa_streaming_rewriter_single_and_chunked() {
        let empty = StreamingRewriter::new();
        assert_eq!(empty.rewrite("<p>hi</p>"), "<p>hi</p>");
        assert_eq!(empty.rewrite_chunks(["<p>", "hi", "</p>"]), "<p>hi</p>");

        let mut rw = StreamingRewriter::new();
        rw.on("div.a", RewriteAction::AddClass("hit".to_owned()))
            .expect("nfa selector");
        rw.on("div.a", RewriteAction::AppendInner("<em>!</em>".to_owned()))
            .expect("append");
        let html = r#"<div class="a">hello</div>"#;
        let single = rw.rewrite(html);
        let chunked = rw.rewrite_chunks([r#"<div class=""#, r#"a">hel"#, "lo</div>"]);
        assert!(single.contains("hit"));
        assert!(single.contains("<em>!</em>"));
        assert_eq!(single, chunked);
    }

    #[cfg(feature = "html-parser")]
    #[test]
    fn html5ever_fallback_rewriter_covers_all_actions_and_tokens() {
        let mut rw = StreamingRewriter::new();
        // Adjacent + general sibling selectors force the html5ever fallback path.
        rw.on("h1 + p", RewriteAction::AddClass("lead".to_owned()))
            .expect("add");
        rw.on("h1 + p", RewriteAction::RemoveClass("old".to_owned()))
            .expect("rm cls");
        rw.on(
            "h1 + p",
            RewriteAction::SetAttr("data-x".to_owned(), "2".to_owned()),
        )
        .expect("set existing attr");
        rw.on(
            "h1 + p",
            RewriteAction::SetAttr("data-new".to_owned(), "ok".to_owned()),
        )
        .expect("set new attr");
        rw.on("h1 + p", RewriteAction::RemoveAttr("data-drop".to_owned()))
            .expect("rm attr");
        rw.on(
            "h1 + p",
            RewriteAction::PrependInner("<b>pre</b>".to_owned()),
        )
        .expect("prepend");
        rw.on(
            "h1 + p",
            RewriteAction::AppendInner("<i>post</i>".to_owned()),
        )
        .expect("append");
        rw.on("h1 ~ span.rm", RewriteAction::RemoveElement)
            .expect("remove element");
        rw.on("h1 ~ br.rm", RewriteAction::RemoveElement)
            .expect("remove void");

        let html = concat!(
            "<!DOCTYPE html><!-- note -->",
            "<h1>Title</h1>",
            r#"<p class="old" data-x="1" data-drop="y">Body</P>"#,
            r#"<span class="rm"><b>skip</b><!--skip--></span>"#,
            r#"<br class="rm">"#,
            "<!DOCTYPE>"
        );
        let out = rw.rewrite(html);
        assert!(out.contains("<!DOCTYPE html>"));
        assert!(out.contains("<!-- note -->"));
        assert!(out.contains("lead"));
        assert!(!out.contains("old"));
        assert!(out.contains(r#"data-x="2""#));
        assert!(out.contains(r#"data-new="ok""#));
        assert!(!out.contains("data-drop"));
        assert!(out.contains("<b>pre</b>"));
        assert!(out.contains("<i>post</i>"));
        assert!(out.contains("</p>"));
        assert!(!out.contains("skip"));

        // Chunked html5ever path + EOF flushing of unclosed element with pending append.
        let unclosed = rw.rewrite_chunks(["<h1>T</h1>", r#"<p class="old">open"#]);
        assert!(unclosed.contains("<i>post</i>"));
    }

    #[test]
    fn rewriter_shard4_gaps() {
        let mut rw = StreamingRewriter::new();
        rw.on("script", RewriteAction::RemoveElement).unwrap();
        rw.on("div", RewriteAction::AppendInner("<!--end-->".into()))
            .unwrap();
        let out = rw.rewrite_chunks(["<DIV><script>alert(1)</script><p>ok</p></DIV>"]);
        assert!(out.contains("<!--end-->"));
        assert!(!out.contains("alert(1)"));
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../tests/inline_rewriter.rs"]
mod cov_inline;
