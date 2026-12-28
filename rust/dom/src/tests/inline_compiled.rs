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
fn cov_compiled_soa_fast_paths() {
    let mut tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='a' class='foo bar'></div>\
         <div id='b' class='foo'></div>\
         <custom-elem-x>hi</custom-elem-x>\
         </body></html>",
    );
    let _ = tree.soa_snapshot();
    let _ = tree.by_class(None, "foo bar");
    let _ = tree.by_class(None, "missing_cls");
    let _ = tree.by_id(None, "a");
    let _ = tree.by_id(None, "missing_id");
    let _ = tree.by_tag(None, "div");
    let _ = tree.by_tag(None, "DIV");
    let _ = tree.by_tag(None, "*");
    let _ = tree.by_tag(None, "nonexistent_tag");
    let _ = CompiledSelector::parse("xtag260")
        .unwrap()
        .select(&tree, None);
}

#[test]
fn cov_w15_compiled_extra() {
    let mut html = String::from("<!doctype html><html><body>");
    for i in 0..260 {
        html.push_str(&format!("<t{i} id='x'>v</t{i}>"));
    }
    html.push_str("</body></html>");
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();
    let _ = tree.by_tag(None, "t259");
    let root = tree.root();
    let _ = tree.by_id(Some(root), "x");
}

#[test]
fn cov_w17_compiled_clusters() {
    let mut tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='dup' class='alpha beta'></div>\
         <div id='dup' class='alpha'></div>\
         </body></html>",
    );
    let _ = tree.soa_snapshot();
    let root = tree.root();
    let _ = CompiledSelector::parse("nonexistent_w17")
        .unwrap()
        .select(&tree, None);
    let _ = tree.by_class(Some(root), "alpha beta");
    let _ = tree.by_class(None, "nonexistent_cls_w17");
    let _ = tree.by_id(Some(root), "dup");
    let _ = tree.by_id(None, "nonexistent_id_w17");
    let _ = tree.by_tag(Some(root), "div");
    let _ = tree.by_tag(None, "nonexistent_tag_w17");
}

#[test]
fn cov_w19_compiled_gaps() {
    let mut tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='dup' class='alpha beta'></div>\
         <div id='dup' class='alpha'></div>\
         </body></html>",
    );
    let _ = tree.soa_snapshot();
    let _ = tree.by_class(None, "alpha");
    let _ = tree.by_id(None, "dup");
    let _ = tree.by_tag(None, "div");
    let _ = CompiledSelector::parse(".alpha")
        .unwrap()
        .select(&tree, None);
    let _ = CompiledSelector::parse("#dup").unwrap().select(&tree, None);
    let _ = CompiledSelector::parse("div").unwrap().select(&tree, None);
}

#[test]
fn cov_compiled_w22_2() {
    let tree = Tree::parse(
        "<!doctype html><html><body><div id='a' class='c1 c2'><span class='c1'>x</span></div></body></html>",
    );
    let _ = tree.soa_snapshot();
    for sel in ["div#a", ".c1.c2", "span.c1", "div > span"] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ = cs.select(&tree, None);
        let _ = cs.first(&tree, None);
    }
}
