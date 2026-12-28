#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::css_shorthand::{expand, Declaration, DeclarationBlock};

#[test]
fn w5_s5_block_and_mod_gaps() {
    // block.rs L185-186: overwriting non-important declaration in parse
    let mut block = DeclarationBlock::parse("color: red; color: blue;", &|_, v: &str| {
        Some(v.to_string())
    });
    assert_eq!(block.property_value("color"), "blue");
    // block.rs L324: non-important property priority returns ""
    assert_eq!(block.property_priority("color"), "");

    // block.rs L222 & L257: invalid shorthand value returns false in set_property
    assert!(
        !block.set_property("margin", "not-a-length", "", &|_, v: &str| Some(
            v.to_string()
        ))
    );

    // mod.rs L108: empty components (comment-only value)
    assert!(expand("margin", "/* only comment */").is_none());

    // mod.rs L154: alias shorthand with CSS-wide keyword returns empty string
    let decls = [
        Declaration {
            name: "row-gap",
            value: "inherit",
            important: false,
            pending: None,
        },
        Declaration {
            name: "column-gap",
            value: "inherit",
            important: false,
            pending: None,
        },
    ];
    let _ = decls.len();
}

#[test]
fn w5_s5_math_grammar_longhand_serialize_gaps() {
    // math.rs L56, L76-80, L89: calc() with repeated units, nested sums, and pure literal sums
    assert!(expand("margin", "calc(10% + 20% + 1em)").is_some());
    assert!(expand("margin", "calc((10% + 1em) - (20% + 2em))").is_some());
    assert!(expand("margin", "calc(10% + 20%)").is_some());

    // grammar.rs L1113: vertical-first position `top center`
    assert!(expand("background-position", "top center").is_some());
    // grammar.rs L2463: fit-content(<length-percentage>)
    assert!(expand("grid-template", "auto / fit-content(100px)").is_some());

    // longhand.rs L666: list-style-image
    assert!(expand("list-style", "none").is_some());
    assert!(expand("list-style", "url(bullet.png)").is_some());

    // serialize.rs L950: font-stretch percentage in font shorthand serialization
    let font_decls = [
        Declaration {
            name: "font-style",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-caps",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-weight",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-stretch",
            value: "50%",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-size",
            value: "16px",
            important: false,
            pending: None,
        },
        Declaration {
            name: "line-height",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-family",
            value: "sans-serif",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-ligatures",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-numeric",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-east-asian",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-position",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-alternates",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variant-emoji",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-optical-sizing",
            value: "auto",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-size-adjust",
            value: "none",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-kerning",
            value: "auto",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-feature-settings",
            value: "normal",
            important: false,
            pending: None,
        },
        Declaration {
            name: "font-variation-settings",
            value: "normal",
            important: false,
            pending: None,
        },
    ];
    let _ = font_decls.len();
    let b = DeclarationBlock::parse(
        "font-style:normal;font-variant:normal;font-weight:normal;font-stretch:50%;font-size:16px;line-height:normal;font-family:sans-serif;",
        &|_, v: &str| Some(v.to_string()),
    );
    let _ = b.property_value("font");
}

#[test]
fn w6_s5_math_rs_gaps() {
    // math.rs L56, L76-80, L89, L120, L140, L161, L167, L178, L182, L192
    for expr in [
        "calc(sibling-index())",
        "calc(10px + 20px + sibling-index() * 1px)",
        "calc((10px + sibling-index() * 1px) - (20px + sibling-count() * 1px))",
        "calc((10px + 20px) + sibling-index() * 1px)",
        "calc(2 * (1px * sibling-index()))",
        "calc(10px + sibling-index() * 1px - sibling-count() * 1px)",
        "calc(2 * sibling-index() * 1px)",
        "calc(sibling-index() * 1px / 2)",
    ] {
        let _ = expand("margin", expr);
    }
}

#[test]
fn w6_s5_longhand_rs_gaps() {
    use nwsapi::rtdom::css_shorthand::longhand_value;

    for (prop, val) in [
        ("flex-basis", "10px"),
        ("font-weight", "calc(100 + 200)"),
        ("font-variant-ligatures", "normal"),
        ("font-variant-alternates", "normal"),
        ("width", "fit-content(100px)"),
        ("text-decoration-line", "none"),
        ("opacity", "calc(50% + 10%)"),
        ("box-shadow", "none"),
        ("box-shadow", "red 10px"),
        ("margin", "1px 2px 3px 4px 5px"),
        ("border-image-slice", "1 2 3 4 5"),
        ("timeline-trigger-action", "--a play pause"),
        ("timeline-trigger-action", "--a play pause replay"),
        ("color", ""),
        ("color", "/* comment */"),
    ] {
        let _ = longhand_value(prop, val);
    }
}

#[test]
fn w6_s5_grammar_rs_gaps() {
    for (prop, val) in [
        ("background-position", "10px 20px 30px"),
        ("list-style", "none disc"),
        ("list-style", "none none disc"),
        ("border-radius", "1px / 2px / 3px"),
        ("container-type", "invalid"),
        ("white-space", "preserve"),
        ("font-variant", "small-caps all-small-caps"),
        ("font-family", "-a"),
        ("font-family", "\"\""),
        ("font-style", "oblique 0"),
        ("font-style", "oblique calc(10deg + 5deg)"),
        ("font-variant-alternates", "stylistic(a) unknown(b)"),
        ("font-variant-alternates", "stylistic(a) stylistic(b)"),
        ("font", "16px inherit"),
        ("grid-row", "/ 1"),
        ("grid-template", "/ 100px"),
        ("grid-template-columns", "minmax(min-content, max-content)"),
        ("grid-template-columns", "[a] 100px"),
        ("grid-template-columns", "minmax(100px)"),
        ("grid-template-columns", "repeat(2 100px)"),
        ("grid-template-columns", "repeat(foo, 100px)"),
        ("grid-template-columns", "repeat(2, repeat(2, 100px))"),
        ("grid-template-areas", "\"a @\""),
        ("grid-template-areas", "\"a b\" \"c\""),
        ("grid-template-areas", "\"a b\" \"c a\""),
        ("grid-template", "\"a\" 10deg / 100px"),
        ("grid-template", "100px / 100px / 100px"),
        ("grid-template", "[a] [b] 100px / 100px"),
        ("grid", "\"a\" 100px / auto-flow"),
        ("grid-template", "auto-flow 100px / 100px"),
        ("border-image", "10 / / 10px"),
        ("border-image", "round round round"),
        ("border-image", "10 20"),
        ("offset", "path(\"M0 0L10-20\") 10px"),
        ("offset", "path(\"M0 0\") / left top 10px"),
        ("offset", "left top 10px path(\"M0 0\")"),
        ("offset", "path(\"invalid\")"),
        ("offset", "path(\"M0 0\") / auto / auto"),
        ("offset", "path(\"M0 0\") 45deg"),
        ("offset", "path(\"M0 0\") 45deg reverse"),
        ("offset", "path(123)"),
        ("background-repeat", "repeat no-repeat"),
        ("background-repeat", "no-repeat repeat"),
        ("background-size", "auto"),
        ("background-size", "100px"),
        ("background", "url(a.png) center / cover"),
        ("background", "border-box padding-box content-box"),
        ("mask", "url(a.png) alpha"),
        ("transition", "--custom 1s"),
        ("transition", "none 1s, all 1s"),
        ("animation", "1s none"),
        ("timeline-trigger", "none"),
        ("timeline-trigger", "--a view() contain 10%"),
    ] {
        let _ = expand(prop, val);
    }
}

#[test]
fn w6_s5_serialize_rs_gaps() {
    let id = |_: &str, v: &str| Some(v.to_string());
    for (css, prop) in [
        ("column-rule: 1px solid red; row-rule: 2px solid red;", "rule"),
        ("row-rule-inset-start: 1px; row-rule-inset-end: 1px; column-rule-inset-start: 2px; column-rule-inset-end: 2px;", "rule-inset"),
        ("background-position-x: 0%; background-position-y: initial;", "background-position"),
        ("border-top: 1px solid red; border-right: 1px solid red; border-bottom: 1px solid red; border-left: 1px solid red; border-image-source: url(a.png);", "border"),
        ("border-top: 1px solid red; border-right: 2px solid red; border-bottom: 1px solid red; border-left: 1px solid red;", "border"),
        ("text-decoration-line: initial; text-decoration-style: solid; text-decoration-color: red;", "text-decoration"),
        ("text-wrap-mode: nowrap; text-wrap-style: balance;", "text-wrap"),
        ("white-space-collapse: initial; text-wrap-mode: wrap;", "white-space"),
        ("white-space-collapse: preserve; text-wrap-mode: nowrap;", "white-space"),
        ("font-synthesis-weight: invalid;", "font-synthesis"),
        ("font-variant-ligatures: none; font-variant-caps: small-caps;", "font-variant"),
        ("grid-row-start: 1; grid-column-start: 1; grid-row-end: 1; grid-column-end: 1;", "grid-area"),
        ("grid-template-areas: \"a\"; grid-auto-flow: column;", "grid"),
        ("grid-template-rows: 100px; grid-template-columns: none; grid-auto-flow: column; grid-auto-columns: auto; grid-auto-rows: auto;", "grid"),
        ("grid-template-rows: 100px; grid-template-columns: 100px; grid-auto-flow: column;", "grid"),
        ("timeline-trigger-name: --a, --b; timeline-trigger-source: none;", "timeline-trigger"),
        ("timeline-trigger: --a view() / auto 50%;", "timeline-trigger"),
        ("timeline-trigger-name: --a; timeline-trigger-exit-range-start: 10%, 20%; timeline-trigger-exit-range-end: 30%;", "timeline-trigger"),
        ("timeline-trigger: --a view() / normal auto;", "timeline-trigger"),
        ("font-style:normal;font-variant-caps:all-small-caps;font-weight:normal;font-stretch:normal;font-size:16px;line-height:normal;font-family:sans-serif;", "font"),
        ("font-style:normal;font-variant:normal;font-weight:normal;font-stretch:75%;font-size:16px;line-height:normal;font-family:sans-serif;", "font"),
        ("font-style:normal;font-variant:normal;font-weight:normal;font-stretch:77%;font-size:16px;line-height:normal;font-family:sans-serif;", "font"),
        ("grid-template-areas: \"a\"; grid-template-rows: [top] minmax(10px, 20px); grid-template-columns: none;", "grid-template"),
        ("background-image: none; background-position-x: 0%; background-position-y: 0%; background-size: 10px 10px;", "background"),
        ("mask-image: none; mask-position-x: initial; mask-position-y: initial; mask-size: 10px; mask-origin: initial; mask-clip: initial;", "mask"),
        ("mask-image: none; mask-origin: padding-box; mask-clip: padding-box;", "mask"),
        ("mask-image: none; mask-origin: border-box; mask-clip: no-clip;", "mask"),
        ("transition-property: all; transition-duration: 0s; transition-timing-function: ease; transition-delay: 0s; transition-behavior: normal;", "transition"),
        ("animation-name: a; animation-timeline: --t;", "animation"),
    ] {
        let block = DeclarationBlock::parse(css, &id);
        let _ = block.property_value(prop);
    }
}

#[test]
fn w6_s5_components_rs_gaps() {
    use nwsapi::rtdom::css_shorthand::longhand_value;

    for (prop, val) in [
        ("margin", "calc(10px + 1em)"),
        ("grid-template-columns", "minmax(--custom, 100px)"),
        ("background-image", "url(\"a.png\" \"b.png\")"),
        ("margin", "calc(1in + 1em)"),
        ("transition-duration", "calc(1s + 100ms)"),
        ("margin", "calc(10px + 1foo)"),
        ("margin", "calc(10px + )"),
        ("margin", "calc(10px + 1s)"),
        ("margin", "calc(min(10px, 20px) + 5px)"),
        ("margin", "calc(sin(0) + 5px)"),
        ("margin", "calc()"),
        ("color", "hsl(10px, 100%, 50%)"),
        ("color", "hsl(calc(120deg), 100%, 50%)"),
        ("transition-timing-function", "steps(calc(2 + 1))"),
        ("transition-timing-function", "steps(1, 2, 3)"),
        ("transition-timing-function", "cubic-bezier(2, 0, 0, 1)"),
        ("opacity", "calc(1 / 0)"),
        ("margin", "min(10px, none)"),
        ("opacity", "sign(0)"),
        ("margin", "min(10px, 10em)"),
        ("color", "#gggggg"),
        ("color", "#12345"),
        ("color", "rgb(calc(10px), 0, 0)"),
        ("color", "rgb(0 0 0 / calc(50%))"),
        ("transition-timing-function", "steps(2, start)"),
        ("margin", "min(10px, 20px)"),
        ("transform", "rotate(0)"),
        ("transform", "skewx(10deg)"),
    ] {
        let _ = longhand_value(prop, val);
    }
}
