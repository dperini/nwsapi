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
fn cov_inline_query_utf16() {
    let mut idx = 0;
    let mut out = Vec::new();
    decode_escape(&[], &mut idx, true, &mut out);

    let mut i = 0;
    let custom_comb: Vec<u16> = "div\u{203a}span".encode_utf16().collect();
    let _ = ident(&custom_comb, &mut i);

    let mut tree = Tree::parse("");
    let body = tree.create_element("body");
    let div = tree.create_element("div");
    tree.append_child(body, div);
    let _ = tree.query_selector("span");

    let state_ws: Vec<u16> = "foo ".encode_utf16().collect();
    let _ = state_argument(&state_ws);

    let bad_complex: Vec<u16> = ")".encode_utf16().collect();
    let _ = complex(&bad_complex);

    let _ = custom_combinator_symbol('\u{203a}');

    let state_crlf: Vec<u16> = "foo\r\n".encode_utf16().collect();
    let _ = state_argument(&state_crlf);
}

#[test]
fn cov_w14_query_utf16_extra() {
    let tree = Tree::parse("<html><body><div id='a'></div></body></html>");
    let _ = tree.get_element_by_id("nonexistent");
    let _ = tree.query_selector("[ns|attr]");
    let _ = tree.query_selector("[id]");
    let state_esc: Vec<u16> = "a\\ b".encode_utf16().collect();
    let _ = state_argument(&state_esc);
}

#[test]
fn cov_w17_query_utf16_gaps() {
    let tree = Tree::parse("<html><body><div id='a'></div></body></html>");
    let _ = tree.get_element_by_id("missing");
    let _ = tree.query_selector("[ns|attr]");
    let _ = tree.query_selector("[id]");
    let state_crlf: Vec<u16> = "a\\\r\nb".encode_utf16().collect();
    let _ = state_argument(&state_crlf);
}

#[test]
fn cov_query_utf16_unit_attr_match_and_escapes() {
    for am in [
        AttrMatch::Includes("x".into()),
        AttrMatch::Prefix("x".into()),
        AttrMatch::Suffix("x".into()),
        AttrMatch::Substr("x".into()),
    ] {
        let u = UnitAttrMatch::scalar(&am);
        let _ = u.operator();
        let _ = u.is_plain_equals_one();
        let _ = u.supported_host_attribute("xml:lang");
    }
    let tree = Tree::parse("<!doctype html><html><body><div id='a' lang='en'></div></body></html>");
    for sel in ["[1bad]", "[1bad=foo]", "[*|id]", "[|id]", ":lang(123)"] {
        let units: Vec<u16> = sel.encode_utf16().collect();
        let _ = tree.query_selector_all_units(&units);
    }
}

#[test]
fn cov_w19_query_utf16_gaps() {
    let tree = Tree::parse("<html><body><div id='a'></div></body></html>");
    let _ = tree.get_element_by_id("missing");
    let _ = tree.query_selector("[ns|attr]");
    let _ = tree.query_selector("[id]");
    let state_crlf: Vec<u16> = "a\\\r\nb".encode_utf16().collect();
    let _ = state_argument(&state_crlf);
}

#[test]
fn cov_w22_query_utf16_gaps() {
    let custom_comb: Vec<u16> = "div\u{203a}span".encode_utf16().collect();
    let _ = complex(&custom_comb);
}
