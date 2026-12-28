#![allow(clippy::all, clippy::pedantic)]
use nwsapi::Tree;

#[test]
fn w5_s3_prepared_scoped_attr_nth_and_fast_path_b() {
    let html = "<!DOCTYPE html><html><body>\
        <div id=\"s1\"><p id=\"p1\" data-x=\"1\" class=\"a\">1</p><p id=\"p2\" data-x=\"2\" class=\"b\">2</p></div>\
        <div id=\"s2\"><span class=\"a\">3</span><p class=\"a\">4</p></div>\
        </body></html>";
    let tree = Tree::parse(html);
    assert_eq!(tree.query_selector_all("#s1 [data-x]").len(), 2);
    assert_eq!(tree.query_selector_all("#s1 p:nth-child(odd)").len(), 1);
    assert_eq!(tree.query_selector_all("#s1 p:nth-child(even)").len(), 1);
    assert_eq!(tree.query_selector_all("#s2 span + p").len(), 1);
    assert_eq!(tree.query_selector_all("#s2 span ~ p").len(), 1);
    assert_eq!(tree.query_selector_all("div:has(p)").len(), 2);
}

#[test]
fn w5_s3_native_sibling_and_query_utf16() {
    let html = "<!DOCTYPE html><html><body><div><a>1</a><b>2</b><c>3</c></div></body></html>";
    let tree = Tree::parse(html);
    assert_eq!(tree.query_selector_all("a + b").len(), 1);
    assert_eq!(tree.query_selector_all("a ~ c").len(), 1);
}

#[test]
fn w6_3_prepared_fast_paths_and_sinks() {
    let html = "<!DOCTYPE html><html><body>\
        <div id=\"root\">\
            <section><span class=\"x\"><p id=\"p1\" class=\"a\" data-x=\"1\">1</p></span></section>\
            <p id=\"p2\" class=\"b\" data-x=\"2\">2</p>\
            <p id=\"p3\" class=\"a\" data-x=\"3\">3</p>\
            <p id=\"p4\" class=\"a\">4</p>\
        </div>\
        </body></html>";
    let tree = Tree::parse(html);

    // IdOnly fast path & subject.id_is_candidate
    assert!(tree.query_selector("#p1").is_some());
    assert!(tree.query_selector("#nonexistent").is_none());
    assert!(tree.query_selector_all("#nonexistent").is_empty());
    assert!(tree.query_selector_all("div#p1").is_empty());

    // FirstSink with attr_presence + tag posting
    assert!(tree.query_selector("p[data-x]").is_some());
    assert!(tree.query_selector("p[data-missing]").is_none());

    // FirstSink with nth-child(odd), nth-child(even), nth-child(3n+1)
    assert!(tree.query_selector("p:nth-child(odd)").is_some());
    assert!(tree.query_selector("p:nth-child(even)").is_some());
    assert!(tree.query_selector("p:nth-child(3n+1)").is_some());

    // Fast path B with FirstSink (descendant multi-hop + general sibling)
    assert!(tree.query_selector("div p").is_some());
    assert!(tree.query_selector("section ~ p").is_some());

    // Chunked filter_soa_into with FirstSink
    assert!(tree.query_selector("p.a[data-x]").is_some());
}

#[test]
fn w6_3_has_large_subtree_and_utf16_escapes() {
    let mut html = String::from("<!DOCTYPE html><html><body><div id=\"big\">");
    for i in 0..40 {
        html.push_str(&format!("<span class=\"c{i}\">{i}</span>"));
    }
    html.push_str("<p class=\"target\" data-hit=\"1\">hit</p></div>");
    html.push_str("<div id=\"miss\"><span>no p</span></div></body></html>");

    let tree = Tree::parse(&html);
    assert_eq!(tree.query_selector_all("div:has(p)").len(), 1);
    assert_eq!(tree.query_selector_all("div:has(.target)").len(), 1);
    assert_eq!(tree.query_selector_all("div:has(p.target)").len(), 1);
    assert_eq!(
        tree.query_selector_all("div:has(p.target[data-hit])").len(),
        1
    );
    assert_eq!(tree.query_selector_all("div:has(.missing)").len(), 0);

    // query_utf16 edge cases: colon in attr name, trailing backslash escape, CRLF after escape
    assert_eq!(tree.query_selector_all("[xml\\:lang]").len(), 0);
    assert_eq!(tree.query_selector_all("[data-hit=\"1\\\r\n\"]").len(), 1);
    let _ = tree.query_selector_all("[data-hit=1\\");
}
