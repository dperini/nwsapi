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
fn cov_w12_parser_positions_branches() {
    use crate::rtdom::Tree;
    let _ = Tree::parse_with_source_positions(
        "<!doctype html><html><body id='b' data-x='1'><div><p>hi</p></div></body><body class='c'></body></html>",
    );
}

#[test]
fn cov_w14_parser_positions_escape() {
    use crate::rtdom::Tree;
    let _ = Tree::parse_with_source_positions("<div a='&#27;'>&#27;</div>");
}

#[test]
fn cov_w16_parser_positions_attrs_and_none() {
    use crate::rtdom::Tree;
    let tree = Tree::parse_with_source_positions(
        "<html id='a'><body id='b'><html id='a' class='c'><body id='b' class='d'></body></html>",
    );
    assert!(tree.source_attribute_position(tree.root(), "id").is_none());
}

#[test]
fn cov_w17_parser_positions_gaps() {
    use crate::rtdom::Tree;
    let tree = Tree::parse_with_source_positions(
        "<html a='1'><html b='2'><body id='x'><body class='y'><div>\u{10000}</div></body></html>",
    );
    if let Some(div) = tree.query_selector("div") {
        let _ = tree.source_position(div);
    }
    if let Some(body) = tree.query_selector("body") {
        let _ = tree.source_attribute_position(body, "id");
        let _ = tree.source_attribute_position(body, "class");
    }
}

#[test]
fn cov_w19_parser_positions_gaps() {
    use crate::rtdom::Tree;
    let tree = Tree::parse_with_source_positions(
        "<html a='1'><html b='2'><body id='x'><body class='y'><div>\u{10000}</div></body></html>",
    );
    if let Some(div) = tree.query_selector("div") {
        let _ = tree.source_position(div);
    }
    if let Some(body) = tree.query_selector("body") {
        let _ = tree.source_attribute_position(body, "id");
        let _ = tree.source_attribute_position(body, "class");
    }
}

#[test]
fn cov_w22_4_parser_positions() {
    let html =
        "<html><body class=\"a\"><body class=\"b\"><div x=\"1\" x=\"2\"></div></body></html>";
    let tree = crate::Tree::parse(html);
    assert!(tree.query_selector("div").is_some());
}
