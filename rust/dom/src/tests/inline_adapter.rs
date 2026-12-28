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
fn cov_inline_adapter() {
    let mut tree = Tree::parse("<!doctype html><html><body><div id='a'></div></body></html>");
    let root = tree.root();
    let mut adapter = DomSelector::new(&mut tree);
    let _ = adapter.query_selector_all("[invalid", root, QueryOptions::default());
}

#[test]
fn cov_w14_inline_adapter_targeted() {
    let mut tree =
        Tree::parse("<!doctype html><html><body><div id='a'><span></span></div></body></html>");
    let root = tree.root();
    let mut adapter = DomSelector::new(&mut tree);
    let _ = adapter.query_selector_all("div:has-slotted(span)", root, QueryOptions::default());
    let _ = adapter.query_selector_all("div:is(div, span)", root, QueryOptions::default());
}

#[test]
fn cov_w16_inline_adapter_extensions_and_noexcept() {
    let mut tree =
        Tree::parse("<!doctype html><html><body><div id='a'><span></span></div></body></html>");
    let root = tree.root();
    let div = tree.query_selector("div").unwrap();
    let ext = SelectorExtensions::default();
    let mut adapter = DomSelector::new(&mut tree);

    let _ = adapter.matches_with_extensions("[invalid", div, &ext);
    let _ = adapter.closest_with_extensions("[invalid", div, &ext);
    let _ = adapter.query_selector_with_extensions("[invalid", root, &ext);
    let _ = adapter.down_with_extensions(div, "[invalid", &ext);
    let _ = adapter.next_with_extensions(div, "[invalid", &ext);
    let _ = adapter.previous_with_extensions(div, "[invalid", &ext);

    let noexcept = QueryOptions { noexcept: true };
    assert_eq!(
        adapter.query_selector("[invalid", root, noexcept).unwrap(),
        None
    );
    assert!(adapter
        .query_selector_all("[invalid", root, noexcept)
        .unwrap()
        .is_empty());

    for i in 0..=STYLESHEET_CACHE_LIMIT {
        let _ = adapter.parse(&format!("div#s{i}"));
    }
}

#[test]
fn cov_w17_adapter_gaps() {
    let mut tree = Tree::parse("<html><body><div></div></body></html>");
    let root = tree.root();
    let mut adapter = DomSelector::new(&mut tree);
    let noexcept = QueryOptions { noexcept: true };
    let _ = adapter.query_selector("::slotted(div)", root, noexcept);
    let _ = adapter.query_selector("[invalid", root, noexcept);
}

#[test]
fn cov_w19_adapter_gaps() {
    let mut tree = Tree::parse("<html><body><div></div></body></html>");
    let root = tree.root();
    let mut adapter = DomSelector::new(&mut tree);
    let noexcept = QueryOptions { noexcept: true };
    let _ = adapter.query_selector_all("[invalid", root, noexcept);
    let _ = adapter.query_selector(":has-slotted(div)", root, noexcept);
}

#[test]
fn cov_adapter_w22_2() {
    let mut tree = Tree::parse("<!doctype html><html><body><div id='a'></div></body></html>");
    let root = tree.root();
    let mut adapter = DomSelector::new(&mut tree);
    let noexcept = QueryOptions { noexcept: true };
    let _ = adapter.query_selector_all("div[", root, noexcept);
    let _ = adapter.query_selector("div[", root, noexcept);
}
