use nwsapi::Tree;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::hint::black_box;
use std::time::Instant;

fn median_ns(samples: &mut [f64]) -> f64 {
    samples.sort_by(f64::total_cmp);
    let mid = samples.len() / 2;
    if samples.len().is_multiple_of(2) {
        (samples[mid - 1] + samples[mid]) * 0.5
    } else {
        samples[mid]
    }
}

fn main() {
    let input_path = env::args()
        .nth(1)
        .expect("usage: bench_corpus <corpus.json>");
    let raw = fs::read_to_string(&input_path).expect("read corpus json");
    let corpus: Value = serde_json::from_str(&raw).expect("parse corpus json");

    let mut trees: HashMap<String, (Tree, f64)> = HashMap::new();
    for (name, html_val) in corpus["documents"].as_object().expect("documents object") {
        let html = html_val.as_str().expect("html string");
        let start = Instant::now();
        let tree = Tree::parse(html);
        let parse_ms = start.elapsed().as_secs_f64() * 1000.0;
        trees.insert(name.clone(), (tree, parse_ms));
    }

    let mut rows = Vec::new();
    for entry in corpus["cases"].as_array().expect("cases array") {
        let category = entry["category"].as_str().expect("category");
        let selector = entry["selector"].as_str().expect("selector");
        let (tree, _) = &trees[category];
        let compiled = tree
            .compile_selector(selector)
            .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));

        // Warmup
        let mut count = 0usize;
        for _ in 0..200 {
            let res = compiled.select(tree, None);
            count = res.len();
            black_box(res);
        }

        // 9 rounds, ~20ms each
        let mut round_ns = Vec::with_capacity(9);
        for _ in 0..9 {
            let mut iters = 0u64;
            let t0 = Instant::now();
            while t0.elapsed().as_millis() < 20 || iters < 64 {
                for _ in 0..16 {
                    let res = compiled.select(tree, None);
                    black_box(res);
                }
                iters += 16;
            }
            let ns = t0.elapsed().as_secs_f64() * 1e9 / (iters as f64);
            round_ns.push(ns);
        }

        let med_ns = median_ns(&mut round_ns);
        rows.push(json!({
            "category": category,
            "selector": selector,
            "matches": count,
            "nanoseconds": med_ns,
            "milliseconds": med_ns / 1e6
        }));
    }

    let mut first_rows = Vec::new();
    if let Some(first_cases) = corpus.get("firstCases").and_then(Value::as_array) {
        for entry in first_cases {
            let category = entry["category"].as_str().expect("category");
            let selector = entry["selector"].as_str().expect("selector");
            let (tree, _) = &trees[category];
            let compiled = tree
                .compile_selector(selector)
                .unwrap_or_else(|e| panic!("compile {selector}: {e:?}"));

            let mut matched = false;
            for _ in 0..200 {
                let res = compiled.first(tree, None);
                matched = res.is_some();
                black_box(res);
            }

            let mut round_ns = Vec::with_capacity(9);
            for _ in 0..9 {
                let mut iters = 0u64;
                let t0 = Instant::now();
                while t0.elapsed().as_millis() < 20 || iters < 64 {
                    for _ in 0..16 {
                        let res = compiled.first(tree, None);
                        black_box(res);
                    }
                    iters += 16;
                }
                let ns = t0.elapsed().as_secs_f64() * 1e9 / (iters as f64);
                round_ns.push(ns);
            }

            let med_ns = median_ns(&mut round_ns);
            first_rows.push(json!({
                "category": category,
                "selector": selector,
                "matched": matched,
                "nanoseconds": med_ns,
                "milliseconds": med_ns / 1e6
            }));
        }
    }

    let mut preset_rows = Vec::new();
    if let Some(preset_cases) = corpus.get("presetCases").and_then(Value::as_array) {
        for entry in preset_cases {
            let category = entry["category"].as_str().expect("category");
            let group = entry["group"].as_str().expect("group");
            let selector = entry["selector"].as_str().expect("selector");
            let (tree, _) = &trees[category];
            match tree.compile_selector(selector) {
                Ok(compiled) => {
                    let mut count = 0usize;
                    for _ in 0..200 {
                        let res = compiled.select(tree, None);
                        count = res.len();
                        black_box(res);
                    }
                    let mut round_ns = Vec::with_capacity(9);
                    for _ in 0..9 {
                        let mut iters = 0u64;
                        let t0 = Instant::now();
                        while t0.elapsed().as_millis() < 20 || iters < 64 {
                            for _ in 0..16 {
                                let res = compiled.select(tree, None);
                                black_box(res);
                            }
                            iters += 16;
                        }
                        let ns = t0.elapsed().as_secs_f64() * 1e9 / (iters as f64);
                        round_ns.push(ns);
                    }
                    let med_ns = median_ns(&mut round_ns);
                    preset_rows.push(json!({
                        "group": group,
                        "selector": selector,
                        "matches": count,
                        "nanoseconds": med_ns,
                        "milliseconds": med_ns / 1e6
                    }));
                }
                Err(e) => {
                    preset_rows.push(json!({
                        "group": group,
                        "selector": selector,
                        "error": format!("{e:?}")
                    }));
                }
            }
        }
    }

    let parse_summary: HashMap<&String, f64> = trees.iter().map(|(k, (_, ms))| (k, *ms)).collect();
    let out = json!({
        "parseMs": parse_summary,
        "rows": rows,
        "firstRows": first_rows,
        "presetRows": preset_rows
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
