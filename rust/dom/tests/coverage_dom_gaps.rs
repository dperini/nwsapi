#![allow(clippy::all, clippy::pedantic)]
//! Coverage gap tests for rtdom tree, css_shorthand, unit_tokenizer, core, stream/matcher, and fast_parse.

use nwsapi::rtdom::cascade::computed_style;
use nwsapi::rtdom::tree::Tree;

#[test]
fn fast_parse_entities_buttons_custom_tags_and_foster_parenting() {
    let html = concat!(
        "<!doctype html><html><head><title>T &amp; &#x4A;</title></head><body>",
        "<button id='b1'>Click</button>",
        "<custom-el data-x='1'>&LT;&GT;&QUOT;&apos;&#x4B;</custom-el>",
        "<p>abc&amp;def\rghi</p>",
        "<table><div>fostered</div><tr><td>cell</td></tr></table>",
        "<!-- a comment -->",
        "<script>var x = 1 < 2;</script>",
        "<style>a > b { color: red; }</style>",
        "<textarea>text &amp; more</textarea>",
        "</body></html>"
    );
    let rt = Tree::parse(html);
    assert!(rt.query_selector("button#b1").is_some());
    assert!(rt.query_selector("custom-el").is_some());
}

#[test]
fn core_and_unit_tokenizer_gaps() {
    let html = concat!(
        "<!doctype html>\r\n<html><body>",
        "<!-- a < b <!-- c --!> -->",
        "<!-- dash - \0 end -->",
        "<script><!-- <script> -- </script> \0 --></script>",
        "<div \0='1' \"b\"=2 <c=3 a=\"val\"\t/></div>",
        "<select><selectedcontent></selectedcontent><option>Opt<!-- c --></option></select>",
        "<svg><g xlink:href='#a'></g></svg>",
        "<div xml:lang='en'>hello<!-- split -->world</div>",
        "<table><tr><div>foster</div><td>1</td></tr></table>",
        "<b><i>1</b>2</i>",
        "</body></html>"
    );
    let tree = Tree::parse(html);
    assert!(tree.query_selector("select").is_some());
}

#[test]
fn css_shorthand_all_properties_via_cascade() {
    let html = r#"<!doctype html><html><head><style>
        .all {
            margin: 1px 2px 3px 4px;
            padding: 5px 10px;
            border: 2px solid red;
            border-radius: 4px 8px / 2px 6px;
            border-image: url(a.png) 10 20 fill / 1px / 2px round;
            outline: 1px dashed blue;
            background: url(bg.png) no-repeat center / cover fixed content-box #fff;
            font: italic small-caps bold 16px/1.5 "Helvetica Neue", sans-serif;
            font-style: oblique 15deg;
            font-stretch: 120%;
            font-variant: common-ligatures oldstyle-nums jis78;
            flex: 1 0 auto;
            grid: auto-flow dense / 100px 1fr;
            grid-area: 1 / 2 / 3 / 4;
            grid-column: 1 / span 2;
            grid-row: 2 / -1;
            gap: 10px 20px;
            place-items: center start;
            place-content: space-between center;
            place-self: stretch end;
            overflow: hidden auto;
            overscroll-behavior: contain none;
            inset: 1px 2px 3px;
            text-decoration: underline wavy red 2px;
            list-style: square inside url(dot.png);
            columns: 200px 3;
            column-rule: 1px solid #000;
            animation: slide 2s ease-in 1s infinite alternate both running;
            transition: all 0.3s ease-out 0.1s;
            scroll-margin: 10px 20px;
            scroll-padding: 5px 15px 25px;
            mask: url(m.svg) alpha no-repeat center / contain;
            offset: path("M 0 0 L 10 10") 50% auto 45deg;
            contain-intrinsic-size: auto 100px auto 200px;
            position-try-fallbacks: flip-block, --custom;
            z-index: 42;
        }
        .kw {
            font-variant-ligatures: none;
            font-variant-numeric: normal;
            font-variant-east-asian: normal;
            position-try-fallbacks: none;
            z-index: auto;
            font-weight: 700;
            line-height: normal;
        }
    </style></head><body><div class="all kw">text</div></body></html>"#;

    let tree = Tree::parse(html);
    let div = tree.query_selector("div.all").unwrap();
    let style = computed_style(&tree, div);
    assert!(!style.is_empty());
}

#[test]
fn tree_dom_manipulation_and_traversal_gaps() {
    let mut tree = Tree::parse("<!doctype html><html><body><div id='root' class='a b'><p id='p1'>one</p><p id='p2'>two</p></div></body></html>");
    let root = tree.get_element_by_id("root").unwrap();
    let p1 = tree.get_element_by_id("p1").unwrap();
    let p2 = tree.get_element_by_id("p2").unwrap();

    let span = tree.create_element("span");
    let txt = tree.create_text_node("hello");
    let txt2 = tree.create_text_node(" world");
    let cmt = tree.create_comment("note");
    tree.append_child(span, txt);
    tree.append_child(span, txt2);
    tree.append_child(span, cmt);
    tree.insert_before(root, span, Some(p2));

    tree.replace_children(root, &[span, p1]);

    tree.set_attribute(span, "data-k", "v");
    assert_eq!(tree.get_attribute(span, "data-k").as_deref(), Some("v"));
    tree.remove_attribute(span, "data-k");
    assert_eq!(tree.get_attribute(span, "data-k"), None);

    assert!(tree.closest(span, "#root").is_some());
    assert!(tree.matches(root, "div#root.a"));
    assert!(!tree.get_elements_by_tag_name("span").is_empty());
    assert!(!tree.text_content(root).is_empty());
    tree.set_inner_html(root, "<em id='em1'>hi</em>");
    assert!(tree.get_element_by_id("em1").is_some());
}

#[test]
fn css_shorthand_variants_and_system_fonts() {
    let html = r#"<!doctype html><html><head><style>
        .v1 {
            margin: 10px;
            padding: 10px 20px 30px;
            border-width: 1px 2px;
            border-style: solid dashed dotted double;
            border-color: red green blue;
            border-top: 1px solid #111;
            border-right: 2px dotted #222;
            border-bottom: 3px dashed #333;
            border-left: 4px double #444;
            background: url(a.png), linear-gradient(red, blue);
            font: caption;
            flex: none;
            grid-template: "a b" 1fr / 100px 200px;
            text-emphasis: filled circle red;
            scroll-margin-block: 5px 10px;
            scroll-padding-inline: 8px 16px;
            inset-block: 1px 2px;
            inset-inline: 3px 4px;
            place-items: center;
            place-content: start;
            place-self: end;
            overflow: hidden;
            overscroll-behavior: contain;
        }
        .v2 { font: icon; flex: 1; }
        .v3 { font: menu; flex: 1 100px; }
        .v4 { font: message-box; }
        .v5 { font: small-caption; }
        .v6 { font: status-bar; }
    </style></head><body>
        <div class="v1"></div><div class="v2"></div><div class="v3"></div>
        <div class="v4"></div><div class="v5"></div><div class="v6"></div>
    </body></html>"#;

    let tree = Tree::parse(html);
    for cls in [".v1", ".v2", ".v3", ".v4", ".v5", ".v6"] {
        let el = tree.query_selector(cls).unwrap();
        let style = computed_style(&tree, el);
        assert!(!style.is_empty());
    }
}
