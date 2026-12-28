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
fn cov_inline_math() {
    let parse = |s: &str| components(s).unwrap();
    for expr in [
        "sibling-index()",
        "10px + 20px",
        "(10px + sibling-index() * 1px) + 20px",
        "10px - (20px + sibling-index() * 1px)",
        "(2px * sibling-index()) * 3",
        "10px + sibling-index() * 1px - sibling-count() * 1px",
        "2 * sibling-index() / sibling-count()",
        "(10px + 20px) * sibling-index()",
    ] {
        let comps = parse(expr);
        let _ = calc_text_of(&comps);
        let _ = argument_text(&comps);
    }
}

#[test]
fn cov_w14_9_math() {
    for expr in [
        "calc(10px + 20px)",
        "min(10px, 20px)",
        "clamp(10px, 20px, 30px)",
        "sin(0.5)",
    ] {}
}

#[test]
fn cov_w22_4_css_math() {
    let parse = |s: &str| components(s).unwrap();
    for expr in [
        "10px * sibling-index()",
        "sibling-index() * 10px",
        "(10px + 20px) + (30px - 40px)",
        "10px / (2 + sibling-index())",
        "10px * 2 * sibling-index()",
    ] {
        let comps = parse(expr);
        let _ = calc_text_of(&comps);
        let _ = argument_text(&comps);
    }
}
