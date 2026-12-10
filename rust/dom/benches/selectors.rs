use divan::Bencher;
use nwsapi::simd::{
    filter_soa_compact_into, filter_soa_into, filter_soa_scalar_into, SoaColumns,
    SoaColumnsCompact, SoaFilterPredicate,
};
use nwsapi::stream::StreamingMatcher;
use nwsapi::{SelectorSet, Tree};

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

#[divan::bench]
fn selector_set_single_pass(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    let set = SelectorSet::compile(PRESET_SELECTORS).expect("valid preset set");
    bencher.bench_local(|| set.match_all(divan::black_box(&tree), None));
}

#[divan::bench]
fn selector_set_individual_loop(bencher: Bencher) {
    let tree = Tree::parse(SELECTORS_HTML);
    let compiled: Vec<_> = PRESET_SELECTORS
        .iter()
        .map(|s| tree.compile_selector(s).expect("valid preset"))
        .collect();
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
    let len = 4096usize;
    let tag_id: Vec<u32> = (0..len)
        .map(|i| u32::try_from(i % 11 + 1).unwrap_or(1))
        .collect();
    let class_bits: Vec<u32> = (0..len)
        .map(|i| {
            if i % 16 == 0 {
                0x0001_0005
            } else {
                0x0000_0001
            }
        })
        .collect();
    let bloom_lo: Vec<u32> = (0..len)
        .map(|i| if i % 4 == 0 { 0x0000_000f } else { 0 })
        .collect();
    let bloom_hi = vec![0x8000_0001u32; len];
    let cols = SoaColumns {
        tag_id: &tag_id,
        class_bits: &class_bits,
        bloom_lo: &bloom_lo,
        bloom_hi: &bloom_hi,
    };
    let pred = SoaFilterPredicate {
        tag_id: 3,
        class_mask: 0x0001_0005,
        bloom_lo: 0x0000_000f,
        bloom_hi: 0x8000_0001,
    };
    let mut out = vec![0u32; len];
    bencher.bench_local(|| {
        filter_soa_into(
            divan::black_box(&cols),
            0,
            len,
            pred,
            divan::black_box(&mut out),
        )
    });
}

#[divan::bench]
fn simd_compact_u8_4096(bencher: Bencher) {
    let len = 4096usize;
    let tag_id_u8: Vec<u8> = (0..len)
        .map(|i| u8::try_from(i % 11 + 1).unwrap_or(1))
        .collect();
    let class_bits: Vec<u32> = (0..len)
        .map(|i| {
            if i % 16 == 0 {
                0x0001_0005
            } else {
                0x0000_0001
            }
        })
        .collect();
    let bloom_lo: Vec<u32> = (0..len)
        .map(|i| if i % 4 == 0 { 0x0000_000f } else { 0 })
        .collect();
    let bloom_hi = vec![0x8000_0001u32; len];
    let cols = SoaColumnsCompact {
        tag_id_u8: &tag_id_u8,
        class_bits: &class_bits,
        bloom_lo: &bloom_lo,
        bloom_hi: &bloom_hi,
    };
    let pred = SoaFilterPredicate {
        tag_id: 3,
        class_mask: 0x0001_0005,
        bloom_lo: 0x0000_000f,
        bloom_hi: 0x8000_0001,
    };
    let mut out = vec![0u32; len];
    bencher.bench_local(|| {
        filter_soa_compact_into(
            divan::black_box(&cols),
            0,
            len,
            pred,
            divan::black_box(&mut out),
        )
    });
}

#[divan::bench]
fn scalar_prefilter_4096(bencher: Bencher) {
    let len = 4096usize;
    let tag_id: Vec<u32> = (0..len)
        .map(|i| u32::try_from(i % 11 + 1).unwrap_or(1))
        .collect();
    let class_bits: Vec<u32> = (0..len)
        .map(|i| {
            if i % 16 == 0 {
                0x0001_0005
            } else {
                0x0000_0001
            }
        })
        .collect();
    let bloom_lo: Vec<u32> = (0..len)
        .map(|i| if i % 4 == 0 { 0x0000_000f } else { 0 })
        .collect();
    let bloom_hi = vec![0x8000_0001u32; len];
    let cols = SoaColumns {
        tag_id: &tag_id,
        class_bits: &class_bits,
        bloom_lo: &bloom_lo,
        bloom_hi: &bloom_hi,
    };
    let pred = SoaFilterPredicate {
        tag_id: 3,
        class_mask: 0x0001_0005,
        bloom_lo: 0x0000_000f,
        bloom_hi: 0x8000_0001,
    };
    let mut out = vec![0u32; len];
    bencher.bench_local(|| {
        filter_soa_scalar_into(
            divan::black_box(&cols),
            0,
            len,
            pred,
            divan::black_box(&mut out),
        )
    });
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
