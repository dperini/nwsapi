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
fn cov_w9_inline_matcher_branches() {
    let rules = vec![
        CompiledStreamSelector::compile("div[a*=\"\"]").unwrap(),
        CompiledStreamSelector::compile("div > span:nth-of-type(1)").unwrap(),
    ];
    let matcher =
        StreamingMatcher::compile(&["div[a*=\"\"]", "div > span:nth-of-type(1)"]).unwrap();
    let _ = matcher.count("<DIV a=\"x\"><SPAN></SPAN></DIV>");

    // StreamEngineState with keep_prev_sibling=true, keep_all_siblings=false, needs_type_counts=true
    let mut state = StreamEngineState::new(&rules, true, true, false);
    let mk_tag = |name: &str, self_closing: bool| Tag {
        kind: TagKind::StartTag,
        name: html5ever::LocalName::from(name),
        self_closing,
        attrs: Vec::new(),
        had_duplicate_attributes: false,
    };
    let _ = state.push_start_tag(&mk_tag("DIV", false));
    let _ = state.push_start_tag(&mk_tag("SPAN", false));
    let _ = state.pop_end_tag(&mk_tag("SPAN", false));
    let _ = state.push_start_tag(&mk_tag("P", false));
    let _ = state.pop_end_tag(&mk_tag("P", false));
    state.push_skipped_start_tag(&mk_tag("BR", false));
    let _ = state.pop_end_tag(&mk_tag("DIV", false));
}

#[test]
fn cov_w11_matcher_extra() {
    let matcher = StreamingMatcher::compile(&["div > span:nth-of-type(2)", "div + p"]).unwrap();
    let _ = matcher.count("<div><span></span><span></span></div><p></p>");
}

#[test]
fn cov_w16_matcher_state_and_void() {
    let rules = vec![CompiledStreamSelector::compile("div > span:nth-of-type(1)").unwrap()];
    let mut state = StreamEngineState::new(&rules, true, false, true);
    let mk_tag = |name: &str| Tag {
        kind: TagKind::StartTag,
        name: html5ever::LocalName::from(name),
        self_closing: false,
        attrs: Vec::new(),
        had_duplicate_attributes: false,
    };
    let _ = state.push_start_tag(&mk_tag("div"));
    let _ = state.push_start_tag(&mk_tag("span"));
    let _ = state.pop_end_tag(&mk_tag("span"));
    let _ = state.push_start_tag(&mk_tag("span"));
    let _ = state.pop_end_tag(&mk_tag("span"));
    state.push_skipped_start_tag(&mk_tag("BR"));
    let _ = state.pop_end_tag(&mk_tag("div"));
}

#[test]
fn cov_w12_matcher_extra() {
    let rules = vec![
        CompiledStreamSelector::compile("div > span:nth-of-type(2)").unwrap(),
        CompiledStreamSelector::compile("div + p").unwrap(),
    ];
    let mut state = StreamEngineState::new(&rules, true, true, false);
    let mk_tag = |name: &str, self_closing: bool| Tag {
        kind: TagKind::StartTag,
        name: html5ever::LocalName::from(name),
        self_closing,
        attrs: Vec::new(),
        had_duplicate_attributes: false,
    };
    let _ = state.push_start_tag(&mk_tag("DIV", false));
    let _ = state.pop_end_tag(&mk_tag("SPAN", false));
    let _ = state.pop_end_tag(&mk_tag("DIV", false));

    let matcher = StreamingMatcher::compile(&["div > span:nth-of-type(2)", "div + p"]).unwrap();
    let _ = matcher.count("<div><SPAN></SPAN><span></span></div><p></p>");
}

#[test]
fn cov_w14_matcher_nth_child() {
    let matcher =
        StreamingMatcher::compile(&["div > :nth-child(2)", "div > span:nth-of-type(2)"]).unwrap();
    let _ = matcher.count("<div><span></span><SPAN></SPAN></div>");
}

#[test]
fn cov_w17_matcher_clusters() {
    let matcher = StreamingMatcher::compile(&["div + p", "span"]).unwrap();
    let counts = matcher.count_per_rule("<div></div><p></p><span></span>");
    assert_eq!(counts, vec![1, 1]);

    let rules = vec![CompiledStreamSelector::compile("div + p").unwrap()];
    let mut state = StreamEngineState::new(&rules, true, false, false);
    let mk_tag = |name: &str| Tag {
        kind: TagKind::StartTag,
        name: html5ever::LocalName::from(name),
        self_closing: false,
        attrs: Vec::new(),
        had_duplicate_attributes: false,
    };
    let _ = state.push_start_tag(&mk_tag("div"));
    let _ = state.pop_end_tag(&mk_tag("div"));
    let _ = state.push_start_tag(&mk_tag("p"));
    let _ = state.pop_end_tag(&mk_tag("p"));
    state.push_skipped_start_tag(&mk_tag("br"));
}

#[test]
fn cov_w19_8_matcher_gaps() {
    let matcher = StreamingMatcher::compile(&["div + p", "span"]).unwrap();
    let counts = matcher.count_per_rule("<div></div><p></p><span></span>");
    assert_eq!(counts, vec![1, 1]);

    let rules = vec![CompiledStreamSelector::compile("div + p").unwrap()];
    let mut state = StreamEngineState::new(&rules, true, false, false);
    let mk_tag = |name: &str| Tag {
        kind: TagKind::StartTag,
        name: html5ever::LocalName::from(name),
        self_closing: false,
        attrs: Vec::new(),
        had_duplicate_attributes: false,
    };
    let _ = state.push_start_tag(&mk_tag("div"));
    let _ = state.pop_end_tag(&mk_tag("div"));
    let _ = state.push_start_tag(&mk_tag("p"));
    let _ = state.pop_end_tag(&mk_tag("p"));
    state.push_skipped_start_tag(&mk_tag("br"));
}
