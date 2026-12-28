#![allow(
    clippy::all,
    clippy::pedantic,
    unused_imports,
    unused_variables,
    unused_mut,
    unused_assignments,
    dead_code
)]
use super::*;

#[test]
fn cov_inline_cascade_edge_cases() {
    let mut tree = Tree::parse(
        "<html><body><div id='a' style='padding: 4px; border: 1px solid red; color: blue !IMPORTANT'></div></body></html>",
    );
    let div = tree.query_selector("#a").unwrap();
    let style = computed_style(&tree, div);
    let _ = style.get("padding-top");
    let _ = style.get("border-width");
    let _ = style.get("border-style");
    let _ = style.get("border-color");
    let _ = style.get("color");
    let sr = tree.attach_shadow(div);
    let st = tree.create_element("style");
    tree.append_child(sr, st);
    tree.insert_style_rule(st, "span { color: green; }", 0);
    let sp = tree.create_element("span");
    tree.append_child(sr, sp);
    let _ = computed_style(&tree, sp);
}

#[test]
fn cov_w14_cascade_extra() {
    let mut tree = Tree::parse("<html><body><style>div { padding: 1px 2px 3px 4px; border: 1px solid red; color: #ff0000 !important; }</style><div></div></body></html>");
    let div = tree.query_selector("div").unwrap();
    let style = computed_style(&tree, div);
    let _ = style.get("padding-top");
    let _ = style.get("padding-right");
    let _ = style.get("border-top-width");
    let _ = style.get("border-style");
    let _ = style.get("border-color");
    let _ = style.get("color");
}

#[test]
fn cov_w17_cascade_gaps() {
    let tree = Tree::parse(
        "<style>.a{padding:1px;border:2px solid rgb(1,2,3);color:red !important}</style><div class=a></div>",
    );
    if let Some(el) = tree.query_selector(".a") {
        let style = computed_style(&tree, el);
        let _ = style.get("padding-top");
        let _ = style.get("border-top-width");
        let _ = style.get("border-style");
        let _ = style.get("border-color");
        let _ = style.get("color");
    }
}

#[test]
fn cov_w19_cascade_gaps() {
    let tree = Tree::parse(
        "<style>.a{padding:1px;border:2px solid rgb(1,2,3);color:red !important}</style><div class=a>hi</div>",
    );
    if let Some(el) = tree.query_selector(".a") {
        let style = computed_style(&tree, el);
        let _ = style.get("padding-top");
        let _ = style.get("border-top-width");
        let _ = style.get("border-style");
        let _ = style.get("border-color");
        let _ = style.get("color");
        if let Some(txt) = tree.first_child(el) {
            let map = computed_style(&tree, txt);
            assert!(map.is_empty());
        }
    }
}

#[test]
fn cov_w22_4_cascade() {
    let html = "<html><head><style>
        div { padding-top: 1px; border: 2px dashed red; color: rgb(255, 0, 0) !important; }
    </style></head><body><div><span>hi</span></div></body></html>";
    let tree = crate::rtdom::Tree::parse(html);
    if let Some(el) = tree.query_selector("div") {
        let style = computed_style(&tree, el);
        let _ = style.get("padding-top");
        let _ = style.get("border-style");
        let _ = style.get("border-color");
        let _ = style.get("color");
    }
}
