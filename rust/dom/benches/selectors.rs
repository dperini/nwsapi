use divan::Bencher;
use nwsapi::engine_constants::{
    EXPECTED_DISTILL_ELEMENTS, EXPECTED_PARITY_COUNTS, EXPECTED_SELECTOR_SET_TOTAL,
    EXPECTED_SIMD_PREFILTER_4096, PRESET_SELECTORS as SHARED_PRESET_SELECTORS, SIMD_BENCH_LEN,
};
use nwsapi::simd::{
    filter_soa_compact_into, filter_soa_into, filter_soa_scalar_into, SimdBenchFixture,
};
use nwsapi::stream::{distill_html_bytes, DistillOptions, StreamingMatcher};
use nwsapi::{SelectorSet, Tree};

use std::hint::black_box;
use std::time::Instant;

const SELECTORS_HTML: &str = include_str!("../../../bench/fixtures/selectors.html");

const PRESET_SELECTORS: &[&str] = &SHARED_PRESET_SELECTORS;

/// Unified cross-engine tight-loop harness matching Blood (`blood/bench/main.blood`)
/// and Rattle (`rattle/bench/src/main.rt`) warmup & iteration counts 1:1.
#[allow(clippy::too_many_lines)]
fn run_aligned_loop_bench() {
    for _ in 0..5 {
        black_box(Tree::parse(black_box(SELECTORS_HTML)));
    }
    let t0 = Instant::now();
    let mut tree = Tree::parse("");
    for _ in 0..25 {
        tree = Tree::parse(black_box(SELECTORS_HTML));
    }
    let parse_ns = t0.elapsed().as_nanos() / 25;
    println!("rust_parse_ns={parse_ns}");

    tree.warm_soa_index();
    let compiled: Vec<_> = PRESET_SELECTORS
        .iter()
        .map(|s| {
            tree.compile_selector(s)
                .unwrap_or_else(|e| panic!("compile {s}: {e:?}"))
        })
        .collect();

    // Verify initial cold/warm parity and prime query cache before the 2-pass
    // tight loop (matching `divan` `select_all` and Rattle `verify_runtime_correctness`).
    for (idx, (sel, c)) in PRESET_SELECTORS.iter().zip(compiled.iter()).enumerate() {
        let r1 = c.select(black_box(&tree), None);
        assert_eq!(
            r1.len(),
            EXPECTED_PARITY_COUNTS[idx],
            "initial select_all parity for {sel}"
        );
        black_box(r1);
        black_box(c.select(black_box(&tree), None));
    }

    for (idx, (sel, c)) in PRESET_SELECTORS.iter().zip(compiled.iter()).enumerate() {
        let mut count = 0usize;
        let mut ns = 0u128;
        for pass in 0..black_box(2usize) {
            let iters = black_box(if pass == 0 { 500usize } else { 5000usize });
            let s0 = Instant::now();
            for _ in 0..iters {
                let res = c.select(black_box(&tree), None);
                count = res.len();
                black_box(res);
            }
            ns = s0.elapsed().as_nanos() / (iters as u128);
        }
        assert_eq!(
            count, EXPECTED_PARITY_COUNTS[idx],
            "warm select_all parity for {sel}"
        );
        println!("rust_select_all {sel} matches={count} ns={ns}");
    }

    for (sel, c) in PRESET_SELECTORS.iter().zip(compiled.iter()) {
        let mut matched = false;
        let mut ns = 0u128;
        for pass in 0..black_box(2usize) {
            let iters = black_box(if pass == 0 { 2000usize } else { 20000usize });
            let s0 = Instant::now();
            for _ in 0..iters {
                let res = c.first(black_box(&tree), None);
                matched = res.is_some();
                black_box(res);
            }
            ns = s0.elapsed().as_nanos() / (iters as u128);
        }
        println!("rust_select_first {sel} matched={matched} ns={ns}");
    }

    let set = SelectorSet::compile(PRESET_SELECTORS).expect("valid preset set");
    let mut ss_count = 0usize;
    let mut ss_ns = 0u128;
    for pass in 0..black_box(2usize) {
        let iters = black_box(if pass == 0 { 200usize } else { 2000usize });
        let ss0 = Instant::now();
        for _ in 0..iters {
            let res = set.match_all_flat(black_box(&tree), None);
            ss_count = res.handles.len();
            black_box(res);
        }
        ss_ns = ss0.elapsed().as_nanos() / (iters as u128);
    }
    assert_eq!(
        ss_count, EXPECTED_SELECTOR_SET_TOTAL,
        "warm selector_set parity"
    );
    println!("rust_selector_set_single_pass matches={ss_count} ns={ss_ns}");

    for (idx, (sel, c)) in PRESET_SELECTORS.iter().zip(compiled.iter()).enumerate() {
        let mut count = 0usize;
        let mut ns = 0u128;
        for pass in 0..black_box(2usize) {
            let iters = black_box(if pass == 0 { 100usize } else { 1000usize });
            let s0 = Instant::now();
            for _ in 0..iters {
                let res = c.select_uncached(black_box(&tree), None);
                count = res.len();
                black_box(res);
            }
            ns = s0.elapsed().as_nanos() / (iters as u128);
        }
        assert_eq!(
            count, EXPECTED_PARITY_COUNTS[idx],
            "cold select_all parity for {sel}"
        );
        println!("rust_select_all_cold {sel} matches={count} ns={ns}");
    }

    for (sel, c) in PRESET_SELECTORS.iter().zip(compiled.iter()) {
        let mut matched = false;
        let mut ns = 0u128;
        for pass in 0..black_box(2usize) {
            let iters = black_box(if pass == 0 { 500usize } else { 5000usize });
            let s0 = Instant::now();
            for _ in 0..iters {
                let res = c.first_uncached(black_box(&tree), None);
                matched = res.is_some();
                black_box(res);
            }
            ns = s0.elapsed().as_nanos() / (iters as u128);
        }
        println!("rust_select_first_cold {sel} matched={matched} ns={ns}");
    }

    let mut ss_cold_count = 0usize;
    let mut ss_cold_ns = 0u128;
    for pass in 0..black_box(2usize) {
        let iters = black_box(if pass == 0 { 100usize } else { 500usize });
        let ssc0 = Instant::now();
        for _ in 0..iters {
            let res = set.match_all_flat_uncached(black_box(&tree), None);
            ss_cold_count = res.handles.len();
            black_box(res);
        }
        ss_cold_ns = ssc0.elapsed().as_nanos() / (iters as u128);
    }
    assert_eq!(
        ss_cold_count, EXPECTED_SELECTOR_SET_TOTAL,
        "cold selector_set parity"
    );
    println!("rust_selector_set_single_pass_cold matches={ss_cold_count} ns={ss_cold_ns}");

    let len = SIMD_BENCH_LEN;
    let fx = SimdBenchFixture::build();
    let cols = fx.columns();
    let cols_c = fx.compact_columns();
    let pred = fx.pred;
    let mut out = vec![0u32; len];

    let mut p_cnt = 0usize;
    let mut simd_ns = 0u128;
    for pass in 0..black_box(2usize) {
        let iters = black_box(if pass == 0 { 200usize } else { 5000usize });
        let p0 = Instant::now();
        for _ in 0..iters {
            p_cnt = filter_soa_into(black_box(&cols), 0, len, pred, black_box(&mut out));
            black_box(p_cnt);
        }
        simd_ns = p0.elapsed().as_nanos() / (iters as u128);
    }
    assert_eq!(p_cnt, EXPECTED_SIMD_PREFILTER_4096, "simd prefilter parity");
    println!("rust_simd_prefilter_4096 matches={p_cnt} ns={simd_ns}");

    let mut compact_ns = 0u128;
    for pass in 0..black_box(2usize) {
        let iters = black_box(if pass == 0 { 200usize } else { 5000usize });
        let pc0 = Instant::now();
        for _ in 0..iters {
            p_cnt = filter_soa_compact_into(black_box(&cols_c), 0, len, pred, black_box(&mut out));
            black_box(p_cnt);
        }
        compact_ns = pc0.elapsed().as_nanos() / (iters as u128);
    }
    assert_eq!(
        p_cnt, EXPECTED_SIMD_PREFILTER_4096,
        "simd compact u8 parity"
    );
    println!("rust_simd_compact_u8_4096 matches={p_cnt} ns={compact_ns}");

    let mut scalar_ns = 0u128;
    for pass in 0..black_box(2usize) {
        let iters = black_box(if pass == 0 { 200usize } else { 5000usize });
        let ps0 = Instant::now();
        for _ in 0..iters {
            p_cnt = filter_soa_scalar_into(black_box(&cols), 0, len, pred, black_box(&mut out));
            black_box(p_cnt);
        }
        scalar_ns = ps0.elapsed().as_nanos() / (iters as u128);
    }
    assert_eq!(
        p_cnt, EXPECTED_SIMD_PREFILTER_4096,
        "scalar prefilter parity"
    );
    println!("rust_scalar_prefilter_4096 matches={p_cnt} ns={scalar_ns}");

    let opts = DistillOptions::default();
    let html_bytes = SELECTORS_HTML.as_bytes();
    let mut d_count = 0usize;
    let mut d_ns = 0u128;
    for pass in 0..black_box(2usize) {
        let iters = black_box(if pass == 0 { 5usize } else { 50usize });
        let d0 = Instant::now();
        for _ in 0..iters {
            let d = distill_html_bytes(black_box(html_bytes), &opts);
            d_count = d.elements.len();
            black_box(d);
        }
        d_ns = d0.elapsed().as_nanos() / (iters as u128);
    }
    assert_eq!(d_count, EXPECTED_DISTILL_ELEMENTS, "distill parity");
    println!("rust_distill_html elements={d_count} ns={d_ns}");
}

fn main() {
    if std::env::args().any(|a| a == "--aligned") {
        run_aligned_loop_bench();
        return;
    }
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
    // Warm query cache outside the timed loop (parity with Blood & Rattle).
    let expected = PRESET_SELECTORS
        .iter()
        .position(|&s| s == selector)
        .map(|i| EXPECTED_PARITY_COUNTS[i]);
    let first_res = compiled.select(&tree, None);
    if let Some(exp) = expected {
        assert_eq!(
            first_res.len(),
            exp,
            "warm select_all parity for {selector}"
        );
    }
    let _ = compiled.select(&tree, None);
    bencher.bench_local(|| compiled.select(divan::black_box(&tree), None));
}

#[divan::bench(args = PRESET_SELECTORS)]
fn select_all_cold(bencher: Bencher, selector: &str) {
    let tree = Tree::parse(SELECTORS_HTML);
    tree.warm_soa_index();
    let compiled = tree
        .compile_selector(selector)
        .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));
    let cold_res = compiled.select_uncached(&tree, None);
    if let Some(idx) = PRESET_SELECTORS.iter().position(|&s| s == selector) {
        assert_eq!(
            cold_res.len(),
            EXPECTED_PARITY_COUNTS[idx],
            "cold select_all parity for {selector}"
        );
    }
    bencher.bench_local(|| compiled.select_uncached(divan::black_box(&tree), None));
}

#[divan::bench(args = PRESET_SELECTORS)]
fn select_first(bencher: Bencher, selector: &str) {
    let tree = Tree::parse(SELECTORS_HTML);
    let compiled = tree
        .compile_selector(selector)
        .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));
    let _ = compiled.first(&tree, None);
    let _ = compiled.first(&tree, None);
    bencher.bench_local(|| compiled.first(divan::black_box(&tree), None));
}

#[divan::bench(args = PRESET_SELECTORS)]
fn select_first_cold(bencher: Bencher, selector: &str) {
    let tree = Tree::parse(SELECTORS_HTML);
    tree.warm_soa_index();
    let compiled = tree
        .compile_selector(selector)
        .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));
    let _ = compiled.first_uncached(&tree, None);
    bencher.bench_local(|| compiled.first_uncached(divan::black_box(&tree), None));
}

#[divan::bench]
fn selector_set_single_pass(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    let set = SelectorSet::compile(PRESET_SELECTORS).expect("valid preset set");
    let warm = set.match_all_flat(&tree, None);
    assert_eq!(
        warm.handles.len(),
        EXPECTED_SELECTOR_SET_TOTAL,
        "warm selector_set flat parity"
    );
    bencher.bench_local(|| set.match_all_flat(divan::black_box(&tree), None));
}

#[divan::bench]
fn selector_set_single_pass_cold(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    tree.warm_soa_index();
    let set = SelectorSet::compile(PRESET_SELECTORS).expect("valid preset set");
    let cold = set.match_all_flat_uncached(&tree, None);
    assert_eq!(
        cold.handles.len(),
        EXPECTED_SELECTOR_SET_TOTAL,
        "cold selector_set flat parity"
    );
    bencher.bench_local(|| set.match_all_flat_uncached(divan::black_box(&tree), None));
}

#[divan::bench]
fn selector_set_individual_loop(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    let compiled: Vec<_> = PRESET_SELECTORS
        .iter()
        .map(|s| tree.compile_selector(s).expect("valid preset"))
        .collect();
    for c in &compiled {
        let _ = c.select(&tree, None);
        let _ = c.select(&tree, None);
    }
    bencher.bench_local(|| {
        let mut total = 0usize;
        for c in &compiled {
            total += c.select(divan::black_box(&tree), None).len();
        }
        total
    });
}

#[divan::bench]
fn simd_prefilter_4096(bencher: Bencher) {
    let fx = SimdBenchFixture::build();
    let len = SIMD_BENCH_LEN;
    let cols = fx.columns();
    let mut out = vec![0u32; len];
    assert_eq!(
        filter_soa_into(&cols, 0, len, fx.pred, &mut out),
        EXPECTED_SIMD_PREFILTER_4096,
        "simd prefilter parity"
    );
    bencher.bench_local(|| {
        filter_soa_into(
            divan::black_box(&cols),
            0,
            len,
            fx.pred,
            divan::black_box(&mut out),
        )
    });
}

#[divan::bench]
fn simd_compact_u8_4096(bencher: Bencher) {
    let fx = SimdBenchFixture::build();
    let len = SIMD_BENCH_LEN;
    let cols = fx.compact_columns();
    let mut out = vec![0u32; len];
    assert_eq!(
        filter_soa_compact_into(&cols, 0, len, fx.pred, &mut out),
        EXPECTED_SIMD_PREFILTER_4096,
        "simd compact u8 parity"
    );
    bencher.bench_local(|| {
        filter_soa_compact_into(
            divan::black_box(&cols),
            0,
            len,
            fx.pred,
            divan::black_box(&mut out),
        )
    });
}

#[divan::bench]
fn scalar_prefilter_4096(bencher: Bencher) {
    let fx = SimdBenchFixture::build();
    let len = SIMD_BENCH_LEN;
    let cols = fx.columns();
    let mut out = vec![0u32; len];
    assert_eq!(
        filter_soa_scalar_into(&cols, 0, len, fx.pred, &mut out),
        EXPECTED_SIMD_PREFILTER_4096,
        "scalar prefilter parity"
    );
    bencher.bench_local(|| {
        filter_soa_scalar_into(
            divan::black_box(&cols),
            0,
            len,
            fx.pred,
            divan::black_box(&mut out),
        )
    });
}

#[divan::bench]
fn distill_html_default(bencher: Bencher) {
    let opts = DistillOptions::default();
    let html = SELECTORS_HTML.as_bytes();
    assert_eq!(
        distill_html_bytes(html, &opts).elements.len(),
        EXPECTED_DISTILL_ELEMENTS,
        "distill parity"
    );
    bencher.bench_local(|| distill_html_bytes(divan::black_box(html), &opts));
}

#[divan::bench]
fn stream_match_zero_dom(bencher: Bencher) {
    let matcher = StreamingMatcher::compile(&["div.example", "a[href]", "div > p"])
        .expect("valid streaming selectors");
    bencher.bench_local(|| {
        let mut count = 0usize;
        matcher.scan_with(divan::black_box(SELECTORS_HTML), |_| count += 1);
        count
    });
}

#[divan::bench]
fn stream_match_ref_zero_dom(bencher: Bencher) {
    let matcher = StreamingMatcher::compile(&["div.example", "a[href]", "div > p"])
        .expect("valid streaming selectors");
    bencher.bench_local(|| {
        let mut count = 0usize;
        matcher.scan_with_ref(divan::black_box(SELECTORS_HTML), |_| count += 1);
        count
    });
}

#[divan::bench]
fn stream_count_zero_dom(bencher: Bencher) {
    let matcher = StreamingMatcher::compile(&["div.example", "a[href]", "div > p"])
        .expect("valid streaming selectors");
    bencher.bench_local(|| matcher.count(divan::black_box(SELECTORS_HTML)));
}

#[divan::bench]
fn tree_parse_and_query(bencher: Bencher) {
    let scratch = Tree::parse("");
    let compiled: Vec<_> = ["div.example", "a[href]", "div > p"]
        .iter()
        .map(|s| scratch.compile_selector(s).expect("valid"))
        .collect();
    bencher.bench_local(|| {
        let tree = Tree::parse(divan::black_box(SELECTORS_HTML));
        let mut count = 0usize;
        for c in &compiled {
            count += c.select(&tree, None).len();
        }
        count
    });
}
