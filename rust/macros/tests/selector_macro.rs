use nwsapi::Tree;
use nwsapi_macros::{compiled_selector, selector, stream_selector};

#[test]
fn selector_macro_validates_css4_and_compiles_lazily() {
    const SEL: &str = selector!("section.cards > article:has(> button.primary)");
    assert_eq!(SEL, "section.cards > article:has(> button.primary)");

    let escaped = selector!(r#".sm\:flex.w-1\/2[data-label="café"]"#);
    assert_eq!(escaped, r#".sm\:flex.w-1\/2[data-label="café"]"#);

    // Multi-byte UTF-8 immediately after CSS backslash must not panic on char boundary.
    let utf8_escaped = selector!(r#".foo\é[data-x="\é"], *|div, |span"#);
    assert_eq!(utf8_escaped, r#".foo\é[data-x="\é"], *|div, |span"#);

    let html = concat!(
        "<!DOCTYPE html><html><body>",
        "<section class=\"cards\">",
        "<article id=\"a1\"><button class=\"primary\">Go</button></article>",
        "<article id=\"a2\"><button>No</button></article>",
        "</section></body></html>"
    );
    let tree = Tree::parse(html);
    let plan = compiled_selector!("section.cards > article:has(> button.primary)");
    let hits = plan.select(&tree, None);
    assert_eq!(hits.len(), 1);
    assert_eq!(tree.get_attribute(hits[0], "id"), Some("a1"));
    // Call a second time to exercise the already-initialized OnceCell path.
    assert_eq!(plan.select(&tree, None).len(), 1);

    macro_rules! wrap_sel {
        ($s:literal) => {
            selector!($s)
        };
    }
    assert_eq!(wrap_sel!("article#a1"), "article#a1");
}

#[test]
fn stream_selector_macro_validates_forward_streaming_selectors() {
    const STREAM_SEL: &str = stream_selector!(r#"main > a.ext[href^="https://"]"#);
    let mut rw = nwsapi_stream::ChunkedRewriter::new();
    rw.on(
        STREAM_SEL,
        nwsapi_stream::RewriteAction::AddClass("external".to_owned()),
    )
    .expect("pre-validated by stream_selector!");
    let out = rw.write(r#"<main><a class="ext" href="https://example.com">Link</a></main>"#)
        + &rw.finish();
    assert!(out.contains(r#"class="ext external""#));
}
