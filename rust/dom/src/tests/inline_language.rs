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
fn cov_inline_language() {
    let _ = consume_css_escape("", 0);
    let _ = consume_css_escape("4A ", 0);
    let _ = consume_css_escape("4A\r\n", 0);

    let _ = parse_css_string("abc", 0);
    let _ = parse_css_string("\"unterminated\n", 0);
    let _ = parse_css_string("\"trailing\\", 0);
}

#[test]
fn cov_w14_inline_language_targeted() {
    let _ = consume_css_escape("\\", 0);
    let _ = consume_css_escape("10FFFF ", 0);
    let _ = parse_css_string("'unterminated\n", 0);
    let _ = parse_css_string("'escaped\\20quote'", 0);
}
