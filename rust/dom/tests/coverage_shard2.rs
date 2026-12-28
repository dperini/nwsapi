#![allow(clippy::all, clippy::pedantic)]
#![cfg(all(feature = "full-dom", feature = "html-parser"))]

use nwsapi::Tree;

#[test]
fn resolver_cache_get_returns_none_then_some() {
    let mut tree = Tree::parse("<div><p class=a></p></div>");
    let compiled = tree.compile_selector("p.a").unwrap();
    let mut cache = tree.match_lambdas();
    assert!(cache.get("p.a").is_none());
    let _ = cache.set("p.a", compiled);
    assert!(cache.get("p.a").is_some());
}
