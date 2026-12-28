#![allow(
    clippy::all,
    clippy::pedantic,
    unused_imports,
    unused_variables,
    unused_mut,
    unused_assignments,
    dead_code
)]
use crate::rtdom::css_shorthand::{
    declarations, longhand_value, Declaration, DeclarationBlock, Spelled,
};
use crate::stream::StreamingMatcher;
use crate::Tree;

// ============================================================================
// stream/matcher.rs
// ============================================================================

#[test]
fn stream_matcher_uppercase_void_type_counts_and_siblings() {
    let matcher =
        StreamingMatcher::compile(&["DIV > SPAN:nth-of-type(2)", "BR + P", "P ~ EM", "IMG"])
            .expect("valid selectors");

    let counts = matcher.count_per_rule(
        "<DIV><SPAN>1</SPAN><SPAN>2</SPAN><BR><P>a</P><I>b</I><EM>c</EM><IMG src=\"x\"></DIV>",
    );
    assert_eq!(counts, vec![1, 1, 1, 1]);

    let m2 = StreamingMatcher::compile(&["div > span:nth-of-type(1)", "span + p"]).unwrap();
    let counts2 = m2.count_per_rule("<DIV><SPAN>1</SPAN><BR><P>2</P></DIV>");
    assert_eq!(counts2, vec![1, 0]);
}

// ============================================================================
// rtdom/query_cascade.rs
// ============================================================================

#[test]
fn query_cascade_pseudos_and_textarea_children() {
    let doc = Tree::parse("<div id='a'><textarea><!-- c -->hi</textarea></div>");
    let div = doc.query_selector("#a").unwrap();
    let ta = doc.query_selector("textarea").unwrap();

    // NEVER_PSEUDO_CLASSES & window-inactive / target-current
    assert!(!doc.matches(div, ":window-inactive"));
    assert!(!doc.matches(div, ":target-current"));
    assert!(!doc.matches(div, ":hover"));

    // :host() and :host-context()
    assert!(!doc.matches(div, ":host(div)"));
    assert!(!doc.matches(div, ":host-context(body)"));

    // :lang() with spaces and invalid trailing char
    assert!(!doc.matches(div, ":lang(\"  en  fr  \")"));
    assert!(!doc.matches(div, ":lang(\"en!\")"));

    // compound_only in :not() and :nth-child(of ...)
    assert!(!doc.matches(div, ":not(body div)"));
    let _ = doc.matches(div, ":nth-child(1 of body div)");

    // textarea with comment child + text child
    assert!(doc.matches(ta, ":read-write"));
}

// ============================================================================
// core.rs
// ============================================================================

#[test]
fn core_adoption_agency_foster_parenting_and_attrs() {
    // Adoption agency (unlink with prev >= 0 and next >= 0) + foster parenting text
    let html = concat!(
        "<!DOCTYPE html><html xml:lang='en'><body a='1'>",
        "<b>1<p>2<i>3</b>4</i></p>",
        "<table>a<b>b</b>c</table>",
        "<select><option>a</option><optgroup disabled><option>b</option></optgroup><datalist><option>c</option></datalist></select>",
        "<template><span>t</span></template>",
        "<body b='2'><html lang='en'>",
        "</body></html>"
    );
    let doc = Tree::parse(html);
    assert!(doc.query_selector("table").is_some());
    assert!(doc.query_selector("select").is_some());
    assert!(doc.query_selector("template").is_some());
}

// ============================================================================
// unit_tokenizer/mod.rs
// ============================================================================

#[test]
fn unit_tokenizer_edge_cases() {
    let cases = [
        "<div>a\r\nb</div>",
        "<script><!-- </1 --></script>",
        "<script><!-- - - - --- --></script>",
        "<script><!-- \0 --></script>",
        "<script><!-x</script>",
        "<script><!--x</script>",
        "<script><!-- <script> x </foo> </script>",
        "<div \"=1 a\"b=1 c \"d=1 e=\"x\ry\" f='z\rw'></div>",
        "<!-- <<!x --><!-- <!--! --><!-- <!--!--><!-- <!--!--->",
        "<!-- <",
        "<!-- <!",
        "<!-- <!-",
        "<!-- <!--",
    ];
    for html in cases {
        let doc = Tree::parse(html);
        assert!(doc.query_selector("html").is_some());
    }
}

// ============================================================================
// css_shorthand/* (serialize, grammar, components, longhand, math)
// ============================================================================

#[test]
fn css_shorthand_serialize_and_longhand_edge_cases() {
    // DeclarationBlock serialization edge cases
    let lh = |n: &str, v: &str| match longhand_value(n, v) {
        Spelled::Valid(s) => Some(s),
        _ => None,
    };
    let mut block = DeclarationBlock::new();
    block.set_property("grid-row-start", "1", "", &lh);
    block.set_property("grid-row-end", "2", "", &lh);
    block.set_property("grid-column-start", "3", "", &lh);
    block.set_property("grid-column-end", "4", "", &lh);
    assert_eq!(block.property_value("grid-area"), "1 / 3 / 2 / 4");

    let mut b2 = DeclarationBlock::new();
    b2.set_property("border-top-width", "1px", "", &lh);
    b2.set_property("border-right-width", "2px", "", &lh);
    b2.set_property("border-bottom-width", "1px", "", &lh);
    b2.set_property("border-left-width", "1px", "", &lh);
    assert_eq!(b2.property_value("border"), "");
    b2.set_property("border-right-width", "1px", "", &lh);
    b2.set_property("border-image-source", "url(\"a.png\")", "", &lh);
    assert_eq!(b2.property_value("border"), "");

    let mut b3 = DeclarationBlock::new();
    b3.set_property("font-synthesis-weight", "auto", "", &lh);
    b3.set_property("font-synthesis-style", "invalid", "", &lh);
    b3.set_property("font-synthesis-small-caps", "none", "", &lh);
    assert_eq!(b3.property_value("font-synthesis"), "");

    let mut b4 = DeclarationBlock::new();
    b4.set_property("font-variant-ligatures", "none", "", &lh);
    b4.set_property("font-variant-caps", "small-caps", "", &lh);
    assert_eq!(b4.property_value("font-variant"), "");

    let mut b5 = DeclarationBlock::new();
    b5.set_property("white-space-collapse", "preserve", "", &lh);
    b5.set_property("text-wrap-mode", "nowrap", "", &lh);
    assert_eq!(b5.property_value("white-space"), "pre");

    let mut b6 = DeclarationBlock::new();
    b6.set_property("font-style", "normal", "", &lh);
    b6.set_property("font-variant-caps", "all-small-caps", "", &lh);
    b6.set_property("font-weight", "400", "", &lh);
    b6.set_property("font-stretch", "100%", "", &lh);
    b6.set_property("font-size", "16px", "", &lh);
    b6.set_property("line-height", "normal", "", &lh);
    b6.set_property("font-family", "sans-serif", "", &lh);
    let _ = b6.property_value("font");

    b6.set_property("font-variant-caps", "normal", "", &lh);
    b6.set_property("font-stretch", "123%", "", &lh);
    let _ = b6.property_value("font");
    b6.set_property("font-stretch", "100%", "", &lh);
    let _ = b6.property_value("font");

    let mut b7 = DeclarationBlock::new();
    b7.set_property("animation-name", "a", "", &lh);
    b7.set_property("animation-timeline", "scroll()", "", &lh);
    let _ = b7.property_value("animation");

    let mut b8 = DeclarationBlock::new();
    b8.set_property("mask-image", "none", "", &lh);
    b8.set_property("mask-size", "10px 10px", "", &lh);
    b8.set_property("mask-origin", "border-box", "", &lh);
    b8.set_property("mask-clip", "no-clip", "", &lh);
    let _ = b8.property_value("mask");
    b8.set_property("mask-origin", "padding-box", "", &lh);
    b8.set_property("mask-clip", "padding-box", "", &lh);
    let _ = b8.property_value("mask");

    // declarations() and longhand_value() grammar/math/components edge cases
    let _ = declarations("container-type: size inline-size");
    let _ = declarations("container-type: size size");
    let _ = declarations("animation: \"\" 1s");
    let _ = declarations("animation: \"none\" 1s");
    let _ = declarations("grid-template-areas: \"a b\" \"a\"");
    let _ = declarations("grid-template-areas: \"a . a\"");
    let _ = declarations("grid-template-areas: \"!\"");
    let _ = declarations("grid-template-columns: minmax(1px)");
    let _ = declarations("grid-template-columns: fit-content(1px 2px)");
    let _ = declarations("grid-template-columns: repeat(auto-fill 1px)");

    let _ = longhand_value("font-style", "oblique 0");
    let _ = longhand_value("font-style", "oblique 91deg");
    let _ = longhand_value("font-style", "oblique calc(10deg)");
    let _ = longhand_value("font-family", "\"-a\"");
    let _ = longhand_value("font-family", "\"\"");
    let _ = longhand_value(
        "font-variant-alternates",
        "historical-forms historical-forms",
    );
    let _ = longhand_value("width", "calc(sibling-index() * 2px + 1px)");

    // Declaration struct smoke
    let d = Declaration {
        name: "color",
        value: "red",
        important: false,
        pending: None,
    };
    assert_eq!(d.name, "color");
}

// ============================================================================
// rtdom/tree.rs
// ============================================================================

#[test]
fn cov_w8_tree_namespaces_attrs_and_simd_queries() {
    let html = concat!(
        "<svg xmlns='http://www.w3.org/2000/svg' xmlns:xlink='http://www.w3.org/1999/xlink' xml:lang='en'>",
        "<a xlink:href='#x'></a></svg>",
        "<math><mi>x</mi></math>",
        "<div id='d0' class='c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 c10 c11 c12 c13 c14 c15 ",
        "c16 c17 c18 c19 c20 c21 c22 c23 c24 c25 c26 c27 c28 c29 c30 c31 ",
        "c32 c33 c34 c35 c36 c37 c38 c39 c40 c41 c42 c43 c44 c45 c46 c47 ",
        "c48 c49 c50 c51 c52 c53 c54 c55 c56 c57 c58 c59 c60 c61 c62 c63 c64 c65'></div>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
        "<p class='p' data-a='1'></p><p class='p' data-a='1'></p>",
    );
    let mut tree = Tree::parse(html);
    let _ = tree.query_selector("p.p[data-a='1']");
    let _ = tree.query_selector_all("p.p[data-a='1']");
    let _ = tree.query_selector(".c65");
    let _ = tree.query_selector_all(".c65");
    let _ = tree.query_selector("#nonexistent");
    if let Some(a) = tree.query_selector("a") {
        let _ = tree.remove_attribute_ns(a, Some("http://www.w3.org/1999/xlink"), "href");
        let _ = tree.remove_attribute(a, "xlink:href");
    }
    if let Some(d0) = tree.query_selector("#d0") {
        let _ = tree.set_attribute(d0, "data-b", "2");
        let _ = tree.remove_attribute(d0, "data-b");
        let _ = tree.remove_attribute_ns(d0, None, "id");
    }
}

// ============================================================================
// rtdom/unit_tokenizer/mod.rs
// ============================================================================

#[test]
fn cov_w8_unit_tokenizer_edge_cases() {
    let inputs = [
        "a\r\nb\0c",
        "<title>&amp;\0</title>",
        "<div a=\"&amp;\0\" b='&amp;\0' c=&amp;\0 d\"e'f<g=1>",
        "<script><!-- a - b -- c --!> d <!-- e --\0 --> </script>",
        "<script><!-- <script> --x </script> --></script>",
        "<!-- <<! --!> <!-- --x -->",
        "<!--",
        "<!--<!",
        "<!--<!-",
        "<!--<!--",
        "<![CDATA[abc]]>",
        "<![CDATA[abc",
    ];
    for html in inputs {
        let _ = Tree::parse(html);
    }
}

// ============================================================================
// rtdom/css_shorthand/grammar.rs & serialize.rs
// ============================================================================

#[test]
fn cov_w8_css_shorthand_grammar_and_serialize() {
    let decls = [
        "background: url(a) 10px 20px / cover no-repeat repeat border-box content-box red",
        "background: / 10px",
        "background: 0% 0% / 10px",
        "background: none, none",
        "background-repeat: repeat no-repeat",
        "background-repeat: no-repeat repeat",
        "background-size: auto",
        "background-size: 10px",
        "mask: url(a) 10px 20px / 10px alpha",
        "mask: / 10px",
        "mask: border-box no-clip",
        "mask: content-box content-box",
        "grid-template: \"a\" 10px [l1] [l2] / 10px",
        "grid: auto-flow dense 10px / 20px",
        "grid: 20px / auto-flow dense 10px",
        "grid-area: 1 / 2 / 3 / 4",
        "grid-area: 1 / 1 / 1 / 1",
        "border-image: url(a) 10 / 2px / 1px stretch",
        "border: 1px solid red",
        "font: italic bold 12px/14px sans-serif",
        "font-synthesis: none",
        "font-synthesis: weight",
        "font-variant: none",
        "white-space: collapse nowrap",
        "white-space: preserve wrap",
        "white-space: preserve-breaks wrap",
        "white-space: break-spaces wrap",
        "white-space: preserve nowrap",
        "animation: none 1s",
        "animation-range: normal auto",
        "timeline-trigger: none",
        "timeline-trigger: a view() entry 0% entry 100%",
        "container: a / size inline-size",
    ];
    for d in decls {
        let block = DeclarationBlock::parse(d, &|_, v: &str| Some(v.to_string()));
        let _ = block.property_value("container");
    }
}

#[test]
fn w8_matcher_nth_child() {
    let m2 = crate::stream::StreamingMatcher::compile(&["div > p:nth-child(2)"]).unwrap();
    let _ = m2.count_per_rule("<div><span></span><p></p></div>");
}
