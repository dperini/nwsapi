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
fn cov_inline_serialize() {
    let _ = all_same(&["a", "b"]);
    let _ = range("normal", "10%", "auto");
    let _ = ranges("10%, 20%", "30%", "normal");
    let _ = value("text-wrap", &["nowrap", "balance"]);
    let _ = value("white-space", &["initial", "nowrap"]);
    let _ = value("white-space", &["preserve-breaks", "nowrap"]);
    let _ = value("font-synthesis", &["bad", "auto", "auto"]);
    let _ = value("grid-area", &["1", "2", "1", "2"]);
    let _ = value(
        "font",
        &[
            "normal",
            "all-small-caps",
            "normal",
            "normal",
            "normal",
            "16px",
            "normal",
            "sans-serif",
        ],
    );
    let font_names: &[&str] = &[
        "font-variant-ligatures",
        "font-variant-numeric",
        "font-variant-east-asian",
        "font-variant-alternates",
        "font-variant-position",
        "font-variant-emoji",
        "font-size-adjust",
        "font-kerning",
        "font-optical-sizing",
        "font-feature-settings",
        "font-variation-settings",
        "font-language-override",
        "font-variant-caps",
        "font-stretch",
        "font-style",
        "font-weight",
        "font-size",
        "line-height",
        "font-family",
    ];
    let _ = font(&Values {
        names: font_names,
        texts: &[
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
            "none",
            "auto",
            "auto",
            "normal",
            "normal",
            "normal",
            "all-small-caps",
            "100%",
            "normal",
            "normal",
            "16px",
            "normal",
            "sans-serif",
        ],
    });
    let _ = font(&Values {
        names: font_names,
        texts: &[
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
            "none",
            "auto",
            "auto",
            "normal",
            "normal",
            "normal",
            "small-caps",
            "50%",
            "italic",
            "bold",
            "16px",
            "1.5",
            "sans-serif",
        ],
    });
    let _ = font(&Values {
        names: font_names,
        texts: &[
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
            "none",
            "auto",
            "auto",
            "normal",
            "normal",
            "normal",
            "small-caps",
            "999%",
            "italic",
            "bold",
            "16px",
            "1.5",
            "sans-serif",
        ],
    });
    let _ = trigger("--t", "auto", ["normal", "normal"], ["auto", "50%"]);
    let bg_names: &[&str] = &[
        "background-image",
        "background-position-x",
        "background-position-y",
        "background-size",
        "background-repeat",
        "background-attachment",
        "background-origin",
        "background-clip",
        "background-color",
    ];
    let _ = background(&Values {
        names: bg_names,
        texts: &[
            "initial, url(a.png)",
            "initial, initial",
            "initial, initial",
            "initial, cover",
            "initial, initial",
            "initial, initial",
            "initial, initial",
            "initial, initial",
            "initial",
        ],
    });
    let _ = background(&Values {
        names: bg_names,
        texts: &[
            "initial", "initial", "initial", "cover", "initial", "initial", "initial", "initial",
            "initial",
        ],
    });
    let _ = value(
        "font",
        &[
            "normal",
            "normal",
            "normal",
            "75%",
            "normal",
            "16px",
            "normal",
            "sans-serif",
        ],
    );
    let _ = value(
        "font",
        &[
            "normal",
            "normal",
            "normal",
            "99%",
            "normal",
            "16px",
            "normal",
            "sans-serif",
        ],
    );
}

#[test]
fn cov_w10_serialize_extra() {
    let _ = ser_background_position(&["initial", "0%"]);
    let _ = value("grid-area", &["1", "auto", "auto", "auto"]);
    let _ = value("grid", &["none", "none", "\"a\"", "column", "auto", "auto"]);
    let _ = value("grid", &["100px", "none", "none", "column", "auto", "auto"]);
    let _ = value(
        "grid",
        &["100px", "100px", "none", "column", "auto", "auto"],
    );
    let _ = value("grid-template", &["100px", "none", "\"a\""]);
    let _ = value("grid-template", &["100px 200px", "none", "\"a\""]);
    let _ = value(
        "font",
        &[
            "normal",
            "normal",
            "normal",
            "50%",
            "normal",
            "16px",
            "normal",
            "sans-serif",
        ],
    );
    let _ = value(
        "mask",
        &[
            "none",
            "-webkit-initial",
            "-webkit-initial",
            "10px",
            "repeat",
            "padding-box",
            "padding-box",
            "border-box",
            "add",
        ],
    );
    let _ = value(
        "mask",
        &[
            "url(a)",
            "10px",
            "20px",
            "auto",
            "repeat",
            "border-box",
            "no-clip",
            "border-box",
            "add",
        ],
    );
    let _ = value(
        "animation",
        &[
            "1s", "ease", "0s", "1", "normal", "none", "running", "none", "scroll()", "normal",
            "normal",
        ],
    );
    let _ = value(
        "timeline-trigger",
        &["--a, --b", "auto", "normal", "normal", "normal", "normal"],
    );
}

#[test]
fn cov_w11_serialize_extra() {
    let _ = value(
        "column-rule",
        &["1px", "solid", "red", "2px", "solid", "blue"],
    );
    let _ = value(
        "border",
        &[
            "1px", "solid", "red", "1px", "solid", "red", "1px", "solid", "red", "1px", "solid",
            "red", "url(a)", "100%", "1", "0", "stretch",
        ],
    );
    let _ = value(
        "border",
        &[
            "1px", "solid", "red", "2px", "solid", "red", "1px", "solid", "red", "1px", "solid",
            "red", "none", "100%", "1", "0", "stretch",
        ],
    );
    let _ = value(
        "text-decoration",
        &["none", "solid", "currentcolor", "auto"],
    );
    let _ = value("font-synthesis", &["none", "none", "auto"]);
    let _ = value("grid-area", &["1", "1", "auto", "auto"]);
    let _ = value(
        "timeline-trigger",
        &["--a", "auto", "normal", "normal", "normal", "10%"],
    );
    let _ = value("grid-template", &["[a] 100px", "none", "\"x\""]);
    let _ = value(
        "background",
        &[
            "none",
            "0%",
            "0%",
            "auto",
            "repeat",
            "scroll",
            "border-box",
            "border-box",
            "transparent",
        ],
    );
    let _ = value(
        "background",
        &[
            "none, url(a)",
            "0%, 0%",
            "0%, 0%",
            "10px, auto",
            "repeat, repeat",
            "scroll, scroll",
            "border-box, border-box",
            "border-box, border-box",
            "transparent",
        ],
    );
    let _ = value(
        "mask",
        &[
            "none",
            "initial",
            "initial",
            "10px",
            "repeat",
            "initial",
            "initial",
            "border-box",
            "add",
        ],
    );
    let _ = value("transition", &["all", "0s", "ease", "0s", "normal"]);
}

#[test]
fn cov_w12_serialize_extra() {
    let _ = value("font-synthesis", &["none", "small-caps", "auto"]);
    let _ = value("grid-area", &["1", "1", "1", "1"]);
    let _ = value(
        "timeline-trigger",
        &["--a", "normal", "normal", "normal", "normal", "10%"],
    );
}

#[test]
fn cov_w13_serialize_extra() {
    let _ = value("grid-area", &["1", "1", "2", "1"]);
    let _ = value("font-synthesis", &["none", "none", "auto"]);
    let _ = value(
        "font",
        &[
            "normal",
            "small-caps",
            "normal",
            "16px",
            "normal",
            "100%",
            "sans-serif",
        ],
    );
    let _ = value(
        "font",
        &[
            "normal",
            "all-small-caps",
            "normal",
            "16px",
            "normal",
            "normal",
            "sans-serif",
        ],
    );
    let _ = value(
        "font",
        &[
            "normal",
            "small-caps",
            "normal",
            "16px",
            "normal",
            "123%",
            "sans-serif",
        ],
    );
    let _ = value(
        "mask",
        &[
            "none", "initial", "initial", "initial", "initial", "initial", "initial", "initial",
            "initial",
        ],
    );
    let _ = value(
        "background",
        &[
            "none",
            "initial",
            "initial",
            "10px",
            "repeat",
            "scroll",
            "border-box",
            "border-box",
            "transparent",
        ],
    );
    let _ = value(
        "background",
        &[
            "url(a)",
            "initial",
            "initial",
            "10px",
            "repeat",
            "scroll",
            "border-box",
            "border-box",
            "transparent",
        ],
    );
    let _ = value("grid-template", &["100px auto", "none", "\"a\" \"b\""]);
}

#[test]
fn cov_w14_9_serialize() {
    for (css, prop) in [
        (
            "column-rule-inset: 10px; row-rule-inset: 20px;",
            "rule-inset",
        ),
        (
            "column-rule-inset-start: 10px; row-rule-inset-start: 20px;",
            "rule-inset-start",
        ),
        (
            "border-block-start: 1px solid red; border-block-end: 2px solid red;",
            "border-block",
        ),
        ("text-decoration: none;", "text-decoration"),
        (
            "font-variant-ligatures: none; font-variant-caps: small-caps;",
            "font-variant",
        ),
        (
            "grid-row-start: 1; grid-column-start: 1; grid-row-end: 2; grid-column-end: 2;",
            "grid-area",
        ),
        ("color: red;", "unknown-prop"),
        ("timeline-trigger: --a view() auto 10%;", "timeline-trigger"),
        (
            "font: 12px/14px sans-serif; font-variant-caps: all-small-caps;",
            "font",
        ),
        ("font: 12px sans-serif; font-stretch: 50%;", "font"),
        ("font: 12px sans-serif; font-stretch: 77%;", "font"),
        ("grid-template: 10px  20px / 10px;", "grid-template"),
        (
            "background-image: none; background-size: 10px;",
            "background",
        ),
        ("background: none, none;", "background"),
    ] {
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None)
            .property_value(prop);
    }
}

#[test]
fn cov_w23_serialize_targeted_font_and_bg() {
    let decl1 = crate::rtdom::css_shorthand::DeclarationBlock::parse(
        "font-style: normal; font-variant-caps: all-small-caps; font-weight: 400; font-stretch: normal; font-size: 12px; line-height: normal; font-family: serif;",
        &|_, _| None,
    );
    assert_eq!(decl1.property_value("font"), "");

    let decl2 = crate::rtdom::css_shorthand::DeclarationBlock::parse(
        "font-style: normal; font-variant-caps: normal; font-weight: 400; font-stretch: 75%; font-size: 12px; line-height: normal; font-family: serif;",
        &|_, _| None,
    );
    let _ = decl2.property_value("font");

    let decl3 = crate::rtdom::css_shorthand::DeclarationBlock::parse(
        "font-style: normal; font-variant-caps: normal; font-weight: 400; font-stretch: 123%; font-size: 12px; line-height: normal; font-family: serif;",
        &|_, _| None,
    );
    assert_eq!(decl3.property_value("font"), "");

    let decl4 = crate::rtdom::css_shorthand::DeclarationBlock::parse(
        "background-image: none, url(a); background-color: transparent;",
        &|_, _| None,
    );
    let bg = decl4.property_value("background");
    let _ = bg;
}

#[test]
fn cov_w17_9_css_serialize_gaps_b_1() {
    for (css, prop) in [
        ("column-rule-inset-start: 10px; column-rule-inset-end: 20px; row-rule-inset-start: 10px; row-rule-inset-end: 10px;", "rule-inset"),
        ("text-decoration-line: none; text-decoration-style: solid; text-decoration-color: currentcolor;", "text-decoration"),
        ("font-variant-ligatures: none; font-variant-caps: small-caps;", "font-variant"),
        ("grid-row-start: a; grid-column-start: b; grid-row-end: a; grid-column-end: b;", "grid-area"),
        ("color: red;", "unknown-shorthand"),
        ("font: 12px sans-serif; font-variant-caps: all-small-caps;", "font"),
        ("font: 12px sans-serif; font-stretch: 100%;", "font"),
        ("font: 12px sans-serif; font-stretch: 77%;", "font"),
        ("grid-template: [a] 10px [b] 20px / 10px;", "grid-template"),
        ("background-image: none; background-size: 10px 20px;", "background"),
        ("background-image: none, url(a);", "background"),
    ] {
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None)
            .property_value(prop);
    }
}

#[test]
fn cov_w16_1_serialize() {
    for (css, prop) in [
        (
            "column-rule-inset: 10px; row-rule-inset: 20px;",
            "rule-inset",
        ),
        ("text-decoration: none;", "text-decoration"),
        (
            "border-block-start: 1px solid red; border-block-end: 2px solid red;",
            "border-block",
        ),
        ("color: red;", "unknown-prop"),
        (
            "font: 12px/14px sans-serif; font-variant-caps: all-small-caps;",
            "font",
        ),
        ("font: 12px sans-serif; font-stretch: 50%;", "font"),
        ("font: 12px sans-serif; font-stretch: 77%;", "font"),
        ("grid-template: 10px  20px / 10px;", "grid-template"),
        (
            "background-image: none; background-size: 10px;",
            "background",
        ),
        ("background: none, none;", "background"),
    ] {
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None)
            .property_value(prop);
    }
}

#[test]
fn cov_w17_9_css_serialize_gaps_b_2() {
    for (css, prop) in [
        ("column-rule-inset-start: 10px; column-rule-inset-end: 20px; row-rule-inset-start: 10px; row-rule-inset-end: 10px;", "rule-inset"),
        ("text-decoration-line: none; text-decoration-style: solid; text-decoration-color: currentcolor;", "text-decoration"),
        ("font-variant-ligatures: none; font-variant-caps: small-caps;", "font-variant"),
        ("grid-row-start: a; grid-column-start: b; grid-row-end: a; grid-column-end: b;", "grid-area"),
        ("color: red;", "unknown-shorthand"),
        ("font: 12px sans-serif; font-variant-caps: all-small-caps;", "font"),
        ("font: 12px sans-serif; font-stretch: 100%;", "font"),
        ("font: 12px sans-serif; font-stretch: 77%;", "font"),
        ("grid-template: [a] 10px [b] 20px / 10px;", "grid-template"),
        ("background-image: none; background-size: 10px 20px;", "background"),
        ("background-image: none, url(a);", "background"),
    ] {
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None)
            .property_value(prop);
    }
}

#[test]
fn cov_w18_8_serialize_gaps() {
    for (css, prop) in [
        ("column-rule-inset-start: 10px; column-rule-inset-end: 20px; row-rule-inset-start: 10px; row-rule-inset-end: 10px;", "rule-inset"),
        ("text-decoration-line: underline; text-decoration-style: solid; text-decoration-color: currentcolor;", "text-decoration"),
        ("text-decoration-line: none; text-decoration-style: solid; text-decoration-color: currentcolor;", "text-decoration"),
        ("font-variant-ligatures: none; font-variant-caps: small-caps;", "font-variant"),
        ("grid-row-start: 1; grid-column-start: 1; grid-row-end: 2; grid-column-end: 1;", "grid-area"),
        ("color: red;", "unknown-prop"),
        ("font: 12px sans-serif; font-variant-caps: all-small-caps;", "font"),
        ("font: 12px sans-serif; font-stretch: 100%;", "font"),
        ("font: 12px sans-serif; font-stretch: 77%;", "font"),
        ("grid-template: [a] 10px [b] 20px / 10px;", "grid-template"),
        ("background-image: none; background-size: 10px 20px;", "background"),
        ("background-image: none, url(a);", "background"),
    ] {
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None)
            .property_value(prop);
    }
}

#[test]
fn cov_w19_serialize_gaps() {
    for (css, prop) in [
        ("column-rule-inset-start: 10px; column-rule-inset-end: 20px; row-rule-inset-start: 10px; row-rule-inset-end: 10px;", "rule-inset"),
        ("text-decoration-line: none; text-decoration-style: solid; text-decoration-color: currentcolor;", "text-decoration"),
        ("font-variant-ligatures: normal; font-variant-caps: all-small-caps;", "font-variant"),
        ("grid-row-start: 1; grid-column-start: 1; grid-row-end: 1; grid-column-end: 1;", "grid-area"),
        ("color: red;", "unknown-prop"),
        ("font: 12px sans-serif; font-variant-caps: all-small-caps;", "font"),
        ("font: 12px sans-serif; font-stretch: 100%;", "font"),
        ("font: 12px sans-serif; font-stretch: 77%;", "font"),
        ("grid-template: [a] 10px [b] 20px / 10px;", "grid-template"),
        ("background-image: none; background-size: 10px 20px;", "background"),
        ("background-image: none, url(a);", "background"),
    ] {
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None)
            .property_value(prop);
    }
}

#[test]
fn cov_w22_4_css_serialize() {
    let cases = [
        ("grid-template: \"a\" 10px / 20px", "grid-template"),
        ("grid-template: none", "grid-template"),
        ("font: small-caps 16px sans-serif", "font"),
        ("font: condensed 16px sans-serif", "font"),
        ("font: 75% 16px sans-serif", "font"),
        (
            "font-stretch: 75%; font-size: 16px; font-family: sans-serif",
            "font",
        ),
        (
            "font-variant-caps: petite-caps; font-size: 16px; font-family: sans-serif",
            "font",
        ),
        ("background: none, url(a.png)", "background"),
        ("background: 0% 0% / auto", "background"),
        (
            "border-image: url(a.png) 10 / 20px / 5px stretch",
            "border-image",
        ),
        (
            "border-image-source: url(a.png); border-image-slice: 10",
            "border-image",
        ),
        ("animation: none", "animation"),
        ("timeline-trigger: none", "timeline-trigger"),
    ];
    for (css, prop) in cases {
        let block = crate::rtdom::css_shorthand::DeclarationBlock::parse(css, &|_, _| None);
        let _ = block.property_value(prop);
    }
}
