//! Zero-DOM streaming CSS4 selector matcher and HTML rewriter (`nwsapi::stream`).
//!
//! Evaluates forward-matchable CSS4 selectors directly on `html5ever`'s token
//! stream using O(depth) stack memory and zero DOM tree allocation.

mod compiler;
mod matcher;
mod nfa;
mod rewriter;

pub use compiler::{CompiledStreamSelector, StreamSelectorError};
pub use matcher::{StreamMatch, StreamMatchRef, StreamingMatcher};
pub use rewriter::{RewriteAction, StreamingRewriter};

#[cfg(test)]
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
            streamed_by_rule[m.rule_index].push((m.tag, m.id));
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
}
