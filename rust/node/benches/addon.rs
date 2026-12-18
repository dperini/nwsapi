use divan::Bencher;
use nwsapi::{SelectorSet, Tree};

const SELECTORS_HTML: &str = include_str!("../../../bench/fixtures/selectors.html");

fn main() {
    divan::main();
}

#[divan::bench]
fn compile_and_query_selectors(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    let compiled = tree
        .compile_selector("div > p, a[href], .note")
        .expect("valid selector");
    bencher.bench_local(|| compiled.select(divan::black_box(&tree), None).len());
}

#[divan::bench]
fn selector_set_bulk_match(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    let set = SelectorSet::compile(&["#title", ".note", "div > p", "a[href]", "p:not(.note)"])
        .expect("valid selector set");
    bencher.bench_local(|| set.match_all(divan::black_box(&tree), None));
}
