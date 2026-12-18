//! Zero-DOM streaming CSS4 selector matcher, chunked HTML rewriter, and
//! streaming AI-agent distiller (`nwsapi::stream`).
//!
//! Core SIMD NFA scanning (`nfa`), chunk-resumable rewriting (`chunked`),
//! single-pass rewriting (`StreamingRewriter`), and AI-agent distillation
//! (`distill`) have **zero `html5ever` dependency** and work under
//! `--no-default-features`. When the optional `html-parser` feature is enabled,
//! [`StreamingMatcher`] and [`StreamingRewriter`] additionally support
//! `html5ever` token-stream fallback for sibling/positional selectors.

#[cfg(feature = "html-parser")]
mod matcher;
mod rewriter;

pub use nwsapi_stream::{
    chunked, compiler, count_nfa, count_nfa_total, distill, distill_html, distill_html_bytes, nfa,
    rewrite_nfa_single_pass, scan_nfa, scan_nfa_batch, scan_nfa_owned, scan_nfa_ref,
    ChunkedRewriter, CompiledStreamSelector, DistillOptions, NfaProgram, RewriteAction,
    ScanTagEvent, StreamDistillResult, StreamDistilledElement, StreamMatch, StreamMatchBatch,
    StreamMatchRef, StreamSelectorError, StreamingDistiller, DEFAULT_MAX_BUFFERED_TAG_BYTES,
};

#[cfg(feature = "html-parser")]
pub use matcher::StreamingMatcher;
pub use rewriter::StreamingRewriter;

#[cfg(test)]
mod core_stream_tests {
    use super::*;

    #[test]
    fn scan_nfa_and_rewriter_work_without_html_parser_feature() {
        let mut rewriter = StreamingRewriter::new();
        rewriter
            .on(
                "a.ext",
                RewriteAction::SetAttr("rel".to_owned(), "noopener".to_owned()),
            )
            .expect("rule 1")
            .on("button.cta", RewriteAction::AddClass("tracked".to_owned()))
            .expect("rule 2")
            .on("div.ad", RewriteAction::RemoveElement)
            .expect("rule 3")
            .on("p", RewriteAction::AppendInner("[EOF]".to_owned()))
            .expect("rule 4");

        let html = r#"<main><div class="ad">skip</div><a class="ext" href="/x">X</a><button class="cta">Go</button><p>Unclosed"#;
        let out = rewriter.rewrite(html);
        assert!(!out.contains("skip"));
        assert!(out.contains(r#"rel="noopener""#));
        assert!(out.contains(r#"class="cta tracked""#));
        assert!(out.ends_with("<p>Unclosed[EOF]"));

        // Direct NFA scan & chunked rewriter also operate without `html-parser`.
        let compiled = [CompiledStreamSelector::compile("svg > path").unwrap()];
        let nfa = NfaProgram::try_compile(&compiled).unwrap();
        let mut counts = [0usize; 1];
        count_nfa(&nfa, "<svg><path /><rect /></svg>", &mut counts);
        assert_eq!(counts[0], 1);

        let distilled = distill_html(html, &DistillOptions::default());
        assert_eq!(distilled.elements.len(), 3); // main, a, button
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::*;
    use crate::Tree;

    #[test]
    fn streaming_matcher_achieves_parity_with_full_tree_queries() {
        let html = r#"<!DOCTYPE html>
<html>
<body>
  <main id="app" class="shell">
    <nav class="nav">
      <a id="l1" class="link active" href="/home">Home</a>
      <a id="l2" class="link" href="/docs">Docs</a>
    </nav>
    <section class="cards">
      <article id="c1" class="card featured" data-role="hero">
        <h2 class="title">Alpha</h2>
        <p id="p1" class="lead">First</p>
        <p id="p2" class="body">Second</p>
      </article>
      <article id="c2" class="card" data-role="normal">
        <h2 class="title">Beta</h2>
        <p id="p3" class="body">Third</p>
      </article>
    </section>
  </main>
</body>
</html>"#;

        let selectors = [
            "main#app > section.cards > article.featured h2.title",
            "nav.nav a.link[href^=\"/\"]",
            "article.card > p:first-of-type",
            "h2.title + p.lead",
            "h2.title ~ p.body",
            ":is(article.featured, nav.nav) > :not(.lead)",
            "a.link:nth-child(2)",
            ":root",
        ];

        let matcher = StreamingMatcher::compile(&selectors).expect("valid streaming selectors");
        // Feed in small chunks to verify chunk-boundary streaming safety.
        let mut streamed_by_rule: Vec<Vec<(String, Option<String>)>> =
            vec![Vec::new(); selectors.len()];
        let chunks: Vec<&str> = html
            .as_bytes()
            .chunks(19)
            .map(|c| std::str::from_utf8(c).expect("ascii chunks"))
            .collect();
        matcher.scan_chunks(chunks, |m| {
            streamed_by_rule[m.rule_index].push((m.tag.to_string(), m.id.map(Into::into)));
        });

        let tree = Tree::parse(html);
        for (idx, sel) in selectors.iter().enumerate() {
            let expected: Vec<(String, Option<String>)> = tree
                .query_selector_all(sel)
                .iter()
                .map(|&h| {
                    (
                        tree.local_name(h).unwrap_or("").to_ascii_lowercase(),
                        tree.get_attribute_local(h, "id").map(str::to_owned),
                    )
                })
                .collect();
            assert_eq!(
                streamed_by_rule[idx], expected,
                "streaming parity mismatch for selector: {sel}"
            );
        }
    }

    #[test]
    fn streaming_compiler_rejects_lookahead_only_selectors() {
        assert!(matches!(
            CompiledStreamSelector::compile("li:last-child"),
            Err(StreamSelectorError::Unsupported(":last-child"))
        ));
        assert!(matches!(
            CompiledStreamSelector::compile("div:has(> span)"),
            Err(StreamSelectorError::Unsupported(":has()"))
        ));
        assert!(matches!(
            CompiledStreamSelector::compile("p:empty"),
            Err(StreamSelectorError::Unsupported(":empty"))
        ));
    }

    #[test]
    fn streaming_rewriter_transforms_html_in_single_pass() {
        let mut rewriter = StreamingRewriter::new();
        rewriter
            .on(
                "a.external",
                RewriteAction::SetAttr("rel".to_owned(), "noopener".to_owned()),
            )
            .expect("rule 1")
            .on("button.cta", RewriteAction::AddClass("tracked".to_owned()))
            .expect("rule 2")
            .on("div.ad", RewriteAction::RemoveElement)
            .expect("rule 3")
            .on(
                "main > h1",
                RewriteAction::AppendInner("<span>!</span>".to_owned()),
            )
            .expect("rule 4");

        let input = r#"<main><h1>Hello</h1><div class="ad"><p>Buy now</p></div><a class="external" href="https://x.test">Link</a><button class="cta">Go</button></main>"#;
        let output = rewriter.rewrite(input);
        assert!(output.contains("<h1>Hello<span>!</span></h1>"));
        assert!(!output.contains("Buy now"));
        assert!(output.contains(r#"rel="noopener""#));
        assert!(output.contains(r#"class="cta tracked""#));
    }

    #[test]
    fn streaming_nfa_handles_rawtext_entities_and_borrowed_ref_api() {
        let html = r#"<!DOCTYPE html>
<html><body>
  <script>const fake = '<a class="link" href="/fake">nope</a>';</script>
  <main id="app" class="shell">
    <a id="ok" class="link" href="/a?x=1&amp;y=2">Real</a>
    <DIV CLASS="CARD"><span class="inner">Hi</span></DIV>
  </main>
</body></html>"#;

        let selectors = [
            "main#app a.link[href=\"/a?x=1&y=2\"]",
            "main > div.CARD > span.inner",
            ":root",
        ];
        let matcher = StreamingMatcher::compile(&selectors).expect("nfa eligible");
        assert!(matcher.uses_nfa(), "expected top-down NFA fast path");
        assert_eq!(matcher.count_per_rule(html), vec![1, 1, 1]);
        assert_eq!(matcher.count(html), 3);

        let mut seen = Vec::new();
        matcher.scan_with_ref(html, |m| {
            seen.push((m.rule_index, m.tag.to_owned(), m.id.map(str::to_owned)));
        });
        assert_eq!(
            seen,
            vec![
                (2, "html".to_owned(), None),
                (0, "a".to_owned(), Some("ok".to_owned())),
                (1, "span".to_owned(), None),
            ]
        );
    }

    #[test]
    fn nfa_handles_utf8_rawtext_unquoted_attrs_and_abrupt_comments() {
        let html = concat!(
            "<!--><div id=\"after-empty-comment\" class=\"hit\">a</div>",
            "<!---><div id=\"after-3dash-comment\" class=\"hit\">b</div>",
            "<script>const x = \"</日本語>\"; const y = \"</🚀>\";</script>",
            "<div data-x=it's><span id=\"after-apostrophe\" class=\"hit\">ok</span></div>",
            "<a href=https://example.com/><em id=\"inside-url-link\" class=\"hit\">in</em></a>",
            "<p class=\"hit\" id=\"before-pt\">ok</p><plaintext><p class=\"hit\">ignored</p>"
        );
        let matcher = StreamingMatcher::compile(&[
            ".hit",
            "div span.hit",
            "a[href=\"https://example.com/\"] em.hit",
        ])
        .unwrap();
        assert!(matcher.uses_nfa());

        let nfa_matches = matcher.scan(html);
        let mut chunked_matches = Vec::new();
        matcher.scan_chunks(std::iter::once(html), |m| chunked_matches.push(m));
        assert_eq!(
            nfa_matches
                .iter()
                .map(|m| (m.rule_index, m.tag.as_str(), m.id.as_deref()))
                .collect::<Vec<_>>(),
            vec![
                (0, "div", Some("after-empty-comment")),
                (0, "div", Some("after-3dash-comment")),
                (0, "span", Some("after-apostrophe")),
                (1, "span", Some("after-apostrophe")),
                (0, "em", Some("inside-url-link")),
                (2, "em", Some("inside-url-link")),
                (0, "p", Some("before-pt")),
            ]
        );
        // Must match html5ever chunked tokenizer on valid HTML cases (before <plaintext>,
        // where html5ever's tokenizer without tree-builder switch doesn't enter PLAINTEXT).
        let html_no_pt = html.split("<plaintext>").next().unwrap();
        let nfa_no_pt = matcher.scan(html_no_pt);
        let mut h5_no_pt = Vec::new();
        matcher.scan_chunks(std::iter::once(html_no_pt), |m| h5_no_pt.push(m));
        assert_eq!(nfa_no_pt, h5_no_pt);
    }

    #[test]
    fn scan_chunks_respects_rawtext_rcdata_and_plaintext() {
        let html = concat!(
            "<div id=\"a\"></div>",
            "<script>var x = \"<div class=fake></div>\";</script>",
            "<style>.x::after { content: \"<div class=fake></div>\"; }</style>",
            "<textarea><div class=fake></div></textarea>",
            "<title><div class=fake></div></title>",
            "<div id=\"b\" class=\"real\"></div>",
            "<plaintext><div id=\"c\" class=\"fake\"></div>"
        );
        let matcher = StreamingMatcher::compile(&["div", ".fake", ".real"]).unwrap();
        let mut chunked = Vec::new();
        matcher.scan_chunks(
            html.as_bytes()
                .chunks(17)
                .map(|c| std::str::from_utf8(c).unwrap()),
            |m| chunked.push((m.rule_index, m.id.clone())),
        );
        assert_eq!(
            chunked,
            vec![
                (0, Some("a".into())),
                (0, Some("b".into())),
                (2, Some("b".into())),
            ]
        );
    }

    #[test]
    fn nfa_scan_tag_end_fast_quote_at_64b_boundary_near_eof() {
        let prefix = "<div ".to_string() + &"a".repeat(58) + "=";
        assert_eq!(prefix.len(), 64);
        let html = format!("{prefix}\"x>y\"><span class=\"hit\">ok</span></div>");
        let matcher = StreamingMatcher::compile(&["span.hit"]).unwrap();
        assert!(matcher.uses_nfa());
        assert_eq!(matcher.count(&html), 1);
        assert_eq!(matcher.count_per_rule(&html), vec![1]);
        let mut refs = 0usize;
        matcher.scan_with_ref(&html, |_| refs += 1);
        assert_eq!(refs, 1);

        let html2 = format!("{prefix}\"x><span class='hit'></span>\"></div>");
        assert_eq!(matcher.count(&html2), 0);
        assert_eq!(matcher.count_per_rule(&html2), vec![0]);
        let mut refs2 = 0usize;
        matcher.scan_with_ref(&html2, |_| refs2 += 1);
        assert_eq!(refs2, 0);
    }

    #[test]
    fn noscript_parity_between_dom_nfa_and_scan_chunks() {
        let html = "<!DOCTYPE html><html><body><noscript><span class=\"x\"></span></noscript></body></html>";
        let tree = crate::rtdom::Tree::parse(html);
        let dom_count = tree.query_selector_all(".x").len();
        let matcher = StreamingMatcher::compile(&[".x"]).unwrap();
        let nfa_count = matcher.count(html);
        let mut chunk_count = 0usize;
        matcher.scan_chunks(std::iter::once(html), |_| chunk_count += 1);
        assert_eq!(dom_count, nfa_count, "DOM vs NFA noscript parity");
        assert_eq!(dom_count, chunk_count, "DOM vs scan_chunks noscript parity");
    }
}
