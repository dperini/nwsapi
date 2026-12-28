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
fn cov_inline_components() {
    for expr in [
        "calc(10px + 10%)",
        "foo(Bar)",
        "url()",
        "calc(10px + 1em)",
        "calc(1s + 10%)",
        "calc(1em + 10px)",
        "calc(foo)",
        "calc(1px +)",
        "calc(1px , 2px)",
        "calc(1px + 1s)",
        "calc()",
        "calc(infinity)",
        "min(10px, none)",
        "min(10px, none, 20px)",
        "min(1em, 10px)",
        "sign(0)",
        "steps(calc(2 + 1))",
        "steps(4)",
        "steps(4, start, extra)",
        "cubic-bezier(a, 0, 1, 1)",
        "hsl(min(10deg, 20deg), 100%, 50%)",
        "hsl(sin(1), 100%, 50%)",
        "hsl(\"bad\", 100%, 50%)",
        "hsl(calc(10deg + 20deg), 100%, 50%)",
        "rgb(calc(10px), 0, 0)",
        "rgb(100%, 0%, calc(50%))",
        "foo(bar(1))",
    ] {
        let _ = components(expr);
    }
    let _ = hex_color("zzz");
    let _ = hex_color("12345");
    if let Some(c) = components("calc(10px + 1em)") {
        let _ = c[0].length(false);
    }
    if let Some(c) = components("0") {
        let _ = c[0].angle();
    }
    let _ = camel_function("rotatex");
}

#[test]
fn cov_w11_components_extra() {
    for expr in [
        "calc(10px + 10%)",
        "calc(10px + 1em)",
        "calc(10px + 20px)",
        "calc(10px * 2)",
        "calc(10px / 2)",
        "calc(10px - 5px)",
        "calc(10vw + 10px)",
        "calc(10dpi + 10dpi)",
        "calc(10deg + 10deg)",
        "calc(10s + 10ms)",
        "calc(10hz + 10khz)",
        "calc(10foo + 10foo)",
        "min(10px, 20px)",
        "max(10px, 20px)",
        "clamp(10px, 15px, 20px)",
        "clamp(none, 15px, none)",
        "abs(-10px)",
        "sign(10px)",
        "sibling-index()",
        "sibling-count()",
        "foo(--bar)",
        "url(a b)",
    ] {
        let _ = components(expr);
    }
}

#[test]
fn cov_w12_components_extra() {
    for expr in [
        "url(\"a\" \"b\")",
        "calc(10px + 1em)",
        "calc(10px * 2px)",
        "calc(10px / 2px)",
        "calc(min(10px, 20px) + 5px)",
        "calc(1 + 2% + 3px)",
        "calc(10px +)",
    ] {
        let _ = components(expr);
    }
}

#[test]
fn cov_w14_9_components() {
    for expr in [
        "calc(10px + 10%)",
        "calc(10px + 1em)",
        "calc(10px * )",
        "calc(min(10px, 20px) + 5px)",
        "calc(1 + 2% + 3px)",
        "min(none, 10px)",
        "min(10px, 1em)",
        "rgb(10, 20, 30)",
    ] {
        let _ = components(expr);
    }
}

#[test]
fn cov_w17_9_css_components_gaps_b_1() {
    for (prop, val) in [
        ("color", "hsl(calc(120deg + 10deg), 100%, 50%)"),
        ("width", "calc(10px * )"),
        ("width", "calc(min(10px, 20px))"),
        ("width", "min(none, 10px)"),
        ("width", "min(10px, 10em)"),
        ("width", "calc(foo())"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w16_1_components() {
    for expr in [
        "url(\"a\" \"b\")",
        "calc(10px + 20px +)",
        "calc(min(10px, 20px) + 5px)",
        "calc(1 + 2% + 3px)",
        "min(none, 10px)",
        "clamp(10px, 20px, 30px)",
        "linear(0, 1 50%, 1)",
        "rgb(10, 20, 30)",
    ] {
        let _ = components(expr);
    }
}

#[test]
fn cov_w17_9_css_components_gaps_b_2() {
    for (prop, val) in [
        ("color", "hsl(calc(120deg + 10deg), 100%, 50%)"),
        ("width", "calc(10px * )"),
        ("width", "calc(min(10px, 20px))"),
        ("width", "min(none, 10px)"),
        ("width", "min(10px, 10em)"),
        ("width", "calc(foo())"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w18_8_components_gaps() {
    for expr in [
        "calc(10px + 20px)",
        "calc(10px * 2)",
        "calc(10px +)",
        "min(10px, none)",
        "clamp(none, 10px, none)",
        "sign(10px)",
        "abs(-10px)",
        "linear(0, 1 50%, 1)",
    ] {
        let _ = components(expr);
    }
    for (prop, val) in [
        ("color", "hsl(calc(120deg + 10deg), 100%, 50%)"),
        ("width", "calc(10px * )"),
        ("width", "min(none, 10px)"),
        ("width", "min(10px, 10em)"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w19_components_gaps() {
    for expr in ["calc((10px))", "calc(1 + 2)", "calc(10px *)"] {
        let _ = components(expr);
    }
    for (prop, val) in [
        ("color", "hsl(calc(120deg + 10deg), 100%, 50%)"),
        ("width", "calc(10px * )"),
        ("width", "min(none, 10px)"),
        ("width", "min(10px, 10em)"),
        ("width", "calc(min(10px, 20px) + 5px)"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w22_4_css_components() {
    for expr in [
        "calc(10px + 20px * 2)",
        "calc(10px / 2)",
        "calc(sign(10px) + sibling-index() + sibling-count())",
        "min(none, 10px, 20px)",
        "linear(0, 1 25% 75%, 1)",
        "calc(min(10px, 20px) * 2)",
    ] {
        let _ = components(expr);
    }
    for (prop, val) in [
        ("width", "calc(10px + 20px * 2)"),
        ("width", "min(none, 10px, 20px)"),
        ("animation-timing-function", "linear(0, 1 25% 75%, 1)"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}
