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
fn cov_w12_parser_units_branches() {
    let mut units: Vec<u16> =
        "<html><body><div id='a' is='my-el'><svg><a xlink:href='x'></a></svg></div></body></html>"
            .encode_utf16()
            .collect();
    units.push(0xD800);
    let mut tree = Tree::parse_utf16(&units);
    if let Some(div) = tree.query_selector("#a") {
        let mut frag: Vec<u16> = "<span>x</span>".encode_utf16().collect();
        frag.push(0xD800);
        for pos in ["beforebegin", "afterend", "afterbegin", "beforeend"] {
            tree.insert_adjacent_html_utf16(div, pos, &frag);
        }
    }
}

#[test]
fn cov_w14_parser_units_escape_and_inner_html() {
    let units: Vec<u16> = "<html><body><div id='a' a='\x1b'>\x1b</div></body></html>"
        .encode_utf16()
        .collect();
    let mut tree = Tree::parse_utf16(&units);
    if let Some(div) = tree.query_selector("#a") {
        let frag: Vec<u16> = "<span>\x1b</span>".encode_utf16().collect();
        tree.set_inner_html_utf16(div, &frag);
    }
}

#[test]
fn cov_w17_parser_units_recording() {
    let mut tree = Tree::parse("<html><body><div id='a'><span>old</span></div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    let frag: Vec<u16> = "<b>new</b>".encode_utf16().collect();
    tree.set_inner_html_utf16(div, &frag);
}

#[test]
fn cov_w19_parser_units_gaps() {
    let mut tree = Tree::parse("<html><body><div id='a'><span>old</span></div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    let frag: Vec<u16> = "<b>new</b>".encode_utf16().collect();
    tree.set_inner_html_utf16(div, &frag);
}

#[test]
fn cov_w22_4_parser_units() {
    let mut tree = crate::rtdom::Tree::parse("<div>\u{1F600}</div>");
    if let Some(div) = tree.query_selector("div") {
        let _ = tree.set_inner_html(div, "<span>hi</span>");
    }
}

#[test]
fn cov_w23_parser_units_encode_decode() {
    let units = [0x0041u16, 0x001B, 0xD800, 0x0042];
    let encoded = encode(&units);
    let decoded = decode(&encoded);
    assert_eq!(decoded, units);
}
