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
fn cov_inline_longhand() {
    for (name, val) in [
        ("flex-basis", "10px"),
        ("font-weight", "calc(100 + 200)"),
        ("font-variant-ligatures", "none"),
        ("width", "fit-content(10px)"),
        ("text-decoration-line", "none"),
        ("opacity", "calc(50% + 10%)"),
        ("box-shadow", "none"),
        ("box-shadow", "1px"),
        ("border-image-slice", "fill"),
        ("border-image-slice", "1 2 3 4 5"),
        ("font-variant-alternates", "normal"),
        ("animation-trigger", "--a"),
        ("animation-trigger", "--a play pause"),
        ("width", ""),
        ("width", "/**/"),
    ] {
        let _ = longhand_value(name, val);
    }
    let _ = quad(&[], |c| c.length(false));
}

#[test]
fn cov_w14_9_longhand() {
    for (name, val) in [
        ("font-variant-ligatures", "none"),
        ("font-variant-east-asian", "ruby"),
        ("max-width", "fit-content(10px)"),
        ("max-width", "none"),
    ] {
        let _ = longhand_value(name, val);
    }
}

#[test]
fn cov_w22_4_css_longhand() {
    for (name, val) in [
        ("font-variant-numeric", "none"),
        ("font-variant-east-asian", "none"),
        ("font-variant-position", "sub"),
        ("animation-timeline", "none"),
    ] {
        let _ = longhand_value(name, val);
    }
}
