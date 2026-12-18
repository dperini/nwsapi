use divan::Bencher;
use nwsapi_stream::{
    count_nfa_total, distill_html_bytes, CompiledStreamSelector, DistillOptions, NfaProgram,
};

const SELECTORS_HTML: &str = include_str!("../../../bench/fixtures/selectors.html");

fn main() {
    divan::main();
}

#[divan::bench]
fn nfa_compile_and_count(bencher: Bencher) {
    let selectors = [
        CompiledStreamSelector::compile("div > p").expect("valid selector"),
        CompiledStreamSelector::compile("a[href]").expect("valid selector"),
        CompiledStreamSelector::compile(".note").expect("valid selector"),
    ];
    let program = NfaProgram::try_compile(&selectors).expect("valid NFA");
    bencher.bench(|| count_nfa_total(&program, divan::black_box(SELECTORS_HTML)));
}

#[divan::bench]
fn distill_html_default(bencher: Bencher) {
    let options = DistillOptions::default();
    let html = SELECTORS_HTML.as_bytes();
    bencher.bench(|| distill_html_bytes(divan::black_box(html), &options));
}
