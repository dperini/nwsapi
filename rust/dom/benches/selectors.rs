use divan::Bencher;
use nwsapi::Tree;

#[global_allocator]
static ALLOC: divan::AllocProfiler = divan::AllocProfiler::system();

const SELECTORS_HTML: &str = include_str!("../../../bench/fixtures/selectors.html");

const PRESET_SELECTORS: &[&str] = &[
    "#title",
    ".note",
    "div.example",
    "div p",
    "div > p",
    "div + p",
    "div ~ p",
    "a[href]",
    "tr:nth-child(odd)",
    "p:not(.note)",
];

fn main() {
    divan::main();
}

#[divan::bench]
fn parse_selectors_html(bencher: Bencher) {
    bencher.bench(|| Tree::parse(divan::black_box(SELECTORS_HTML)));
}

#[divan::bench(args = PRESET_SELECTORS)]
fn select_all(bencher: Bencher, selector: &str) {
    let tree = Tree::parse(SELECTORS_HTML);
    let compiled = tree
        .compile_selector(selector)
        .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));
    bencher.bench_local(|| compiled.select(divan::black_box(&tree), None));
}

#[divan::bench(args = PRESET_SELECTORS)]
fn select_first(bencher: Bencher, selector: &str) {
    let tree = Tree::parse(SELECTORS_HTML);
    let compiled = tree
        .compile_selector(selector)
        .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));
    bencher.bench_local(|| compiled.first(divan::black_box(&tree), None));
}
