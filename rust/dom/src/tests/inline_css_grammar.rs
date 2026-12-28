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
fn cov_inline_grammar() {
    let _ = position(&components("left left").unwrap());
    let _ = grid_line(&[]);
    let _ = track_list(&[]);
    let _ = path_text("path(\"M10-20L30 40\")");
    let _ = path_data_valid("path(none)");

    for (prop, val) in [
        ("list-style", "disc none"),
        ("list-style", "none none disc"),
        ("columns", "100px / 2 / 3"),
        ("container-type", "size 10px"),
        ("white-space", "preserve nowrap"),
        ("white-space", "normal"),
        (
            "font-variant-ligatures",
            "common-ligatures no-common-ligatures",
        ),
        ("font-variant-alternates", "unknown(a)"),
        ("font-family", "sans-serif, inherit"),
        ("grid-template-columns", "minmax(min-content, 1fr)"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "fit-content(10px)"),
        ("grid-template-columns", "repeat(10px)"),
        ("grid-template-columns", "repeat(foo, 10px)"),
        ("grid-template-columns", "repeat(2, repeat(2, 10px))"),
        ("grid-template-areas", "\"a$b\""),
        ("grid-template-areas", "\"a\" \"a b\""),
        ("grid-template-areas", "\"a .\" \"a a\""),
        ("grid-template", "10px / 10px / 10px"),
        ("grid-template", "\"a\" 10px [x] [y]"),
        ("grid", "auto-flow / 10px"),
        ("grid", "10px / dense"),
        ("border-image", "10 / / 10"),
        ("border-image", "10 unknown"),
        ("offset", "10px / left 10px top"),
        ("offset", "left 10px top path(\"M0 0\")"),
        ("offset", "path(\"\")"),
        ("offset", "10px / 20px / 30px"),
        ("offset", "10px 45deg"),
        ("background-repeat", "repeat no-repeat"),
        ("background", "border-box padding-box content-box"),
        ("mask", "unknown"),
        ("transition", "--Foo 1s"),
        ("transition", "none 1s, all 1s"),
        ("animation", "none 1s"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a 10% 20%"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w13_grammar_extra() {
    for (prop, val) in [
        ("container-type", "size inline-size"),
        ("font-variant-alternates", "styleset(a) styleset(b)"),
        ("font-variant-alternates", "foo(1)"),
        ("animation-name", "\"\""),
        ("grid-template-columns", "repeat(0, 10px)"),
        ("grid-template-columns", "repeat(1)"),
        ("grid-template-columns", "repeat(1px, 10px)"),
        ("grid-template-columns", "minmax(10px, 20px, 30px)"),
        ("grid-template", "\"a\" 10px / repeat(1, 10px)"),
        ("grid-template", "[a] 10px [b] [c] 20px / 10px"),
        ("border-image", "url(a) 10 / 5px / 1px"),
        ("border-image", "url(a) 10 / / 1px"),
        ("background-repeat", "repeat no-repeat"),
        ("background-repeat", "no-repeat repeat"),
        ("background", "border-box padding-box content-box"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a, --b"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w14_9_grammar() {
    for (prop, val) in [
        ("container", "my-name / foo"),
        ("font-variant", "small-caps all-small-caps"),
        ("font-variant-alternates", "historical-forms(1)"),
        ("font-variant-alternates", "foo(1)"),
        ("font", "12px inherit"),
        ("grid-template-columns", "minmax(auto, 1fr)"),
        ("grid-template-columns", "minmax(10px, 20px, 30px)"),
        ("grid-template-columns", "fit-content(10px)"),
        ("grid-template-columns", "repeat(2 10px)"),
        ("grid-template-columns", "repeat(foo, 10px)"),
        ("grid-template-columns", "repeat(2, repeat(2, 10px))"),
        ("grid-template-areas", "\"a\" 10px"),
        ("grid-template-areas", "\"a b\" \"a\""),
        ("grid-template-areas", "\"a a\" \"a b\""),
        ("grid-template", "foo() / 10px"),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / / 10px"),
        ("offset-rotate", "45deg auto"),
        ("offset-rotate", "45deg"),
        ("background", "url(a) repeat no-repeat"),
        ("background", "url(a) 10px 20px / 50px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "none 1s"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w17_9_css_grammar_gaps_b_1() {
    for (prop, val) in [
        ("container-type", "invalid"),
        ("font-variant-numeric", "lining-nums oldstyle-nums"),
        ("font-variant-alternates", "historical-forms 123"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "repeat(2)"),
        ("grid-template-columns", "repeat(invalid, 10px)"),
        ("grid-template-areas", "\"a 123\""),
        ("grid-template-areas", "\"a b\" \"a\""),
        ("grid-template-areas", "\"a b\" \"b a\""),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / / 1px"),
        ("background", "url(a) 10px 20px / 50px 50px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "1s none"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w10_grammar_extra() {
    for (prop, val) in [
        ("background-position", "left top center"),
        ("container-type", "size bad"),
        ("font-variant-numeric", "lining-nums lining-nums"),
        ("font-variant-alternates", "stylistic(a) bad()"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "repeat(2 10px)"),
        ("grid-template-columns", "repeat(auto-fill auto-fit, 10px)"),
        ("grid-template-columns", "repeat(2, repeat(2, 10px))"),
        ("grid-template-areas", "\"a!\""),
        ("grid-template-areas", "\"a\" \"a b\""),
        ("grid-template-areas", "\"a b\" \"a .\""),
        ("grid-template", "none / none / none"),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / 20px /"),
        ("offset", "left top center"),
        ("background", "10px / 20px"),
        ("mask", "alpha luminance"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w11_grammar_extra() {
    for (prop, val) in [
        ("white-space", "nowrap"),
        ("white-space", "bad"),
        ("white-space", "collapse collapse"),
        ("font-family", "inherit"),
        ("grid-template-columns", "auto min-content max-content"),
        ("grid-template-columns", "[a] 10px"),
        ("grid-template-columns", "repeat(10px)"),
        ("grid-template-columns", "repeat(10px 20px, 10px)"),
        ("grid-template-columns", "calc(10px)"),
        ("grid-template", "\"a\" 1fr / 100px"),
        ("grid-template", "[a] [b] \"x\" 10px / 10px"),
        ("offset", "10deg"),
        ("offset", "10deg auto"),
        ("background-repeat", "repeat no-repeat"),
        ("background", "url(a) left / 10px"),
        ("background", "border-box padding-box content-box"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a / 10% 20%"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w12_grammar_extra() {
    for (prop, val) in [
        ("container-type", "size foo"),
        ("container-type", "size size"),
        ("font-variant", "historical-forms historical-forms"),
        (
            "font-variant-ligatures",
            "common-ligatures common-ligatures",
        ),
        ("font-family", "\"inherit\""),
        ("grid-template-columns", "minmax(10px, auto)"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "fit-content(10px)"),
        ("grid-template-columns", "repeat(1, 10px)"),
        ("grid-template-columns", "repeat(auto-fill, 10px)"),
        ("grid-template-columns", "repeat(1, repeat(1, 10px))"),
        ("grid-template-areas", "\"a\" \"a b\""),
        ("grid-template-areas", "\"a b\" \"b a\""),
        ("grid-template-areas", "\"a!\""),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w13_grammar_extra_2() {
    for (prop, val) in [
        ("container-type", "size inline-size"),
        ("font-variant-alternates", "styleset(a) styleset(b)"),
        ("font-variant-alternates", "foo(1)"),
        ("animation-name", "\"\""),
        ("grid-template-columns", "repeat(0, 10px)"),
        ("grid-template-columns", "repeat(1)"),
        ("grid-template-columns", "repeat(1px, 10px)"),
        ("grid-template-columns", "minmax(10px, 20px, 30px)"),
        ("grid-template", "\"a\" 10px / repeat(1, 10px)"),
        ("grid-template", "[a] 10px [b] [c] 20px / 10px"),
        ("border-image", "url(a) 10 / 5px / 1px"),
        ("border-image", "url(a) 10 / / 1px"),
        ("background-repeat", "repeat no-repeat"),
        ("background-repeat", "no-repeat repeat"),
        ("background", "border-box padding-box content-box"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a, --b"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w14_9_grammar_2() {
    for (prop, val) in [
        ("container", "my-name / foo"),
        ("font-variant", "small-caps all-small-caps"),
        ("font-variant-alternates", "historical-forms(1)"),
        ("font-variant-alternates", "foo(1)"),
        ("font", "12px inherit"),
        ("grid-template-columns", "minmax(auto, 1fr)"),
        ("grid-template-columns", "minmax(10px, 20px, 30px)"),
        ("grid-template-columns", "fit-content(10px)"),
        ("grid-template-columns", "repeat(2 10px)"),
        ("grid-template-columns", "repeat(foo, 10px)"),
        ("grid-template-columns", "repeat(2, repeat(2, 10px))"),
        ("grid-template-areas", "\"a\" 10px"),
        ("grid-template-areas", "\"a b\" \"a\""),
        ("grid-template-areas", "\"a a\" \"a b\""),
        ("grid-template", "foo() / 10px"),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / / 10px"),
        ("offset-rotate", "45deg auto"),
        ("offset-rotate", "45deg"),
        ("background", "url(a) repeat no-repeat"),
        ("background", "url(a) 10px 20px / 50px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "none 1s"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w17_9_css_grammar_gaps_b_2() {
    for (prop, val) in [
        ("container-type", "invalid"),
        ("font-variant-numeric", "lining-nums oldstyle-nums"),
        ("font-variant-alternates", "historical-forms 123"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "repeat(2)"),
        ("grid-template-columns", "repeat(invalid, 10px)"),
        ("grid-template-areas", "\"a 123\""),
        ("grid-template-areas", "\"a b\" \"a\""),
        ("grid-template-areas", "\"a b\" \"b a\""),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / / 1px"),
        ("background", "url(a) 10px 20px / 50px 50px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "1s none"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w16_1_grammar() {
    for (prop, val) in [
        ("container", "my-name / foo"),
        ("font-variant", "small-caps all-small-caps"),
        ("font-variant-alternates", "historical-forms(1)"),
        ("grid-template-columns", "minmax(10px, 20px, 30px)"),
        ("grid-template-columns", "repeat(2 10px)"),
        ("grid-template-columns", "repeat(foo, 10px)"),
        ("grid-template-areas", "\"a\" 10px"),
        ("grid-template-areas", "\"a b\" \"a\""),
        ("grid-template-areas", "\"a a\" \"a b\""),
        ("grid-template-columns", "[a] [b] 10px"),
        ("offset-rotate", "45deg auto"),
        ("background", "url(a) 10px 20px / 50px"),
        ("animation", "none 1s"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w17_9_css_grammar_gaps_b_3() {
    for (prop, val) in [
        ("container-type", "invalid"),
        ("font-variant-numeric", "lining-nums oldstyle-nums"),
        ("font-variant-alternates", "historical-forms 123"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "repeat(2)"),
        ("grid-template-columns", "repeat(invalid, 10px)"),
        ("grid-template-areas", "\"a 123\""),
        ("grid-template-areas", "\"a b\" \"a\""),
        ("grid-template-areas", "\"a b\" \"b a\""),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / / 1px"),
        ("background", "url(a) 10px 20px / 50px 50px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "1s none"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w18_8_grammar_gaps() {
    for (prop, val) in [
        ("container-type", "size inline-size"),
        ("container-type", "size size"),
        ("font-variant-alternates", "styleset(a) historical-forms"),
        ("font-variant-alternates", "styleset(a) unknown(b)"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "repeat(2)"),
        ("grid-template-columns", "repeat(1px, 10px)"),
        ("grid-template-columns", "fit-content(10px)"),
        ("grid-template-areas", "\"a\" \"b c\""),
        ("grid-template-areas", "\"a b\" \"a a\""),
        ("grid-template-areas", "\"a\" 10px"),
        ("grid-template", "[a] [b] 10px / 10px"),
        ("border-image", "url(a) 10 / 20px / 30px / 40px"),
        ("background", "url(a) 10px 20px / 50px 50px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "none 1s"),
        ("animation", "\"none\" 1s"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a 10% 20%"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w19_grammar_gaps() {
    for (prop, val) in [
        ("container-type", "invalid"),
        ("font-variant-numeric", "lining-nums oldstyle-nums"),
        ("font-variant-alternates", "historical-forms styleset(a)"),
        ("grid-template-columns", "minmax(10px, 20px, 30px)"),
        ("grid-template-columns", "repeat(2)"),
        ("grid-template-columns", "repeat(1px, 10px)"),
        ("grid-template-areas", "\"a 10\""),
        ("grid-template-areas", "\"a\" \"b c\""),
        ("grid-template-areas", "\"a b\" \"a a\""),
        ("grid-template-columns", "[a] [b] 10px"),
        ("border-image", "url(a) 10 / / 10px"),
        ("background", "url(a) 10px / 20px"),
        ("background", "url(a) border-box padding-box content-box"),
        ("animation", "none 1s"),
        ("timeline-trigger", "none"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}

#[test]
fn cov_w22_4_css_grammar() {
    for (prop, val) in [
        ("container-type", "size foo"),
        ("font-variant", "small-caps all-small-caps"),
        ("font-variant-alternates", "stylistic(a) unknown"),
        ("grid-template-columns", "minmax(10px)"),
        ("grid-template-columns", "repeat(2 10px)"),
        ("grid-template-columns", "repeat(foo, 10px)"),
        ("grid-template-columns", "[a] 10px [b] [c] 20px"),
        ("grid-template-areas", "\"a\" 10px"),
        ("grid-template-areas", "\"a b\" \"c\""),
        ("grid-template-areas", "\"a b\" \"b a\""),
        ("border-image", "url(a.png) 10 / / 5px"),
        ("background", "url(a.png) 10px 20px / 50% 50% border-box"),
        ("background", "url(a.png) invalid-box"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a view(), --b scroll()"),
    ] {
        let _ = super::super::expand(prop, val);
    }
}
