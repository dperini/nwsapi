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
fn cov_inline_cssom_edge_cases() {
    let mut tree = crate::rtdom::tree::Tree::parse(
        "<html><body><style>div { color: red; }</style><div></div></body></html>",
    );
    let st = tree.query_selector("style").unwrap();
    let _ = tree.delete_style_rule(st, 0);
    tree.insert_style_rule(st, "p { ; : bad; margin: 0 }", 0);
    let _ = tree.delete_style_rule(st, 99);
    tree.insert_style_rule(st, "/* c */ ; { } p { color: blue }", 0);
}

#[test]
fn cov_w14_cssom_extra() {
    let _ = parse_declarations(" ; : bad; color: red; ");
    let _ = parse_stylesheet(" { } div { color: red; } ");
}
