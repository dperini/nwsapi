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
fn cov_w9_inline_extensions_branches() {
    // try_parse_brace_quant edge cases
    let mut pos = 0;
    let _ = try_parse_brace_quant(&['a'], &mut pos);
    let _ = try_parse_brace_quant(&['{', '1', ','], &mut pos);

    // OperatorPattern: case-insensitive range, Any on newline, brace quantifiers
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]{1,2}.", true) {
        let _ = pat.matches_full("a\n");
        let _ = pat.matches_full("abx");
    }
    if let Some(pat) = OperatorPattern::parse("a{2,3}") {
        let _ = pat.matches_full("a");
        let _ = pat.matches_full("aaa");
    }

    let mut ext = SelectorExtensions::default();
    let _ = ext.register_combinator('~', |_, _, _| false);
    // replace_combinator_with with mismatched name
    let _ = ext.replace_combinator_with("other", |_, _, _| true);

    // register_operator duplicate
    let _ = ext.register_operator("!", |_, _, _| false);
    let _ = ext.register_operator("!", |_, _, _| true);

    // compile with column combinator ||
    let _ = ext.compile("col || td");

    // compile_relative error paths
    let _ = ext.compile_relative("div, span");
    let _ = ext.compile_relative("");

    // has-slotted in bind_pseudo
    let _ = ext.compile(":has-slotted(div)");

    // pseudo-element followed by another pseudo
    let _ = ext.register_selector("::covpe", SelectorArity::Flag, |_, _, _| true);
    let _ = ext.compile("div::covpe:hover");

    // allows_operator with AttrMatch::Present
    let _ = ext.allows_operator(&super::super::AttrMatch::Present);
}

#[test]
fn cov_w11_extensions_extra() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]{1,2}", true) {
        let _ = pat.matches_full("B");
        let _ = pat.matches_full("1");
    }
    if let Some(pat) = OperatorPattern::parse("a{0,2}") {
        let _ = pat.matches_full("");
        let _ = pat.matches_full("aa");
        let _ = pat.matches_full("aaa");
    }
    let mut ext = SelectorExtensions::default();
    let _ = ext.register_operator("!", |_, _, _| false);
    let _ = ext.compile_relative("div > span");
    let _ = ext.compile_relative("div[a]");
    let _ = ext.compile_relative("div.cls");
    let _ = ext.compile_relative("svg|div");
}

#[test]
fn cov_w12_extensions_extra() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]", true) {
        let _ = pat.matches_full("b");
    }
    let mut ext = SelectorExtensions::default();
    let _ = ext.register_operator("!", |_, _, _| false);
    let _ = ext.register_operator("!", |_, _, _| false);
    let _ = ext.compile("col || td");
    let _ = ext.compile_relative("div, span");
}

#[test]
fn cov_w13_extensions_extra() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]", true) {
        let _ = pat.matches_full("B");
    }
    let mut ext = SelectorExtensions::default();
    let _ = ext.register_operator("badop", |_, _, _| false);
    let _ = ext.compile_relative("div > span");
    let _ = ext.compile_relative("div#id");
    let _ = ext.compile_relative(":is(div)");
}

#[test]
fn cov_w15_extensions_extra() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]", true) {
        let _ = pat.matches_full("b");
    }
    if let Some(pat) = OperatorPattern::parse("a{1,2}") {
        let _ = pat.matches_full("a");
        let _ = pat.matches_full("aa");
    }
    let mut ext = SelectorExtensions::default();
    let _ = ext.compile_relative("div");
}

#[test]
fn cov_w17_extensions_clusters() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]{1,2}", true) {
        let _ = pat.matches_full("M");
        let _ = pat.matches_full("1");
    }
    if let Some(pat) = OperatorPattern::parse("(a|a){1,2}") {
        let _ = pat.matches_full("a");
        let _ = pat.matches_full("aa");
    }

    let mut ext = SelectorExtensions::default();
    let _ = ext.register_combinator('^', |_, _, _| false);
    assert!(!ext.replace_combinator_with("wrong", |_, _, _| true));

    let _ = ext.register_operator("!", |_, _, _| false);
    assert!(!ext.register_operator("!", |_, _, _| true));

    let _ = ext.compile_for_adapter("col || td", false);
    let _ = ext.compile_relative("div, span");
    let _ = ext.compile_relative("svg|div");
    let _ = ext.compile_relative(":hover");

    let _ = ext.allows_operator(&super::super::AttrMatch::Present);
    let _ = ext.register_selector("::w17pe", SelectorArity::Flag, |_, _, _| true);
    let _ = ext.compile("div::w17pe:hover");
}

#[test]
fn cov_w18_extensions_extra() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]", true) {
        let _ = pat.matches_full("A");
    }
    let mut ext = SelectorExtensions::default();
    let _ = ext.compile_relative("div.cls");
    let _ = ext.compile_relative("div span");
    let _ = ext.register_selector("::w18pe", SelectorArity::Flag, |_, _, _| true);
    let _ = ext.compile("div::w18pe:first-child");
}

#[test]
fn cov_w19_extensions_gaps() {
    if let Some(pat) = OperatorPattern::parse_with_flags("[a-z]{1,2}", true) {
        let _ = pat.matches_full("A");
        let _ = pat.matches_full("AB");
    }
    let mut ext = SelectorExtensions::default();
    let _ = ext.replace_combinator_with("missing_comb_w19", |_, _, _| false);
    let _ = ext.register_operator("=", |_, _, _| true);
    let _ = ext.register_operator("~", |_, _, _| true);
    let _ = ext.register_operator("~", |_, _, _| false);
    let _ = ext.compile_relative("div, span");
    let _ = ext.compile_relative("*|div");
    let _ = ext.compile_relative("");
    let _ = ext.register_selector("::w19pe", SelectorArity::Flag, |_, _, _| true);
    let _ = ext.compile("div::w19pe:hover");
}

#[test]
fn cov_w22_3_extensions() {
    let mut ext = SelectorExtensions::default();
    let _ = ext.register_operator("!", |_, _, _| true);
    let _ = ext.register_operator("!", |_, _, _| false);
    // allows_operator checked in extensions.rs
    let _ = ext.compile_relative("div, span");
    let _ = ext.compile_relative("div:hover");
    let _ = ext.compile_relative(":hover");
}
