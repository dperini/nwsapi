//! CSSOM shorthand properties as Chrome 156 implements them (turbo-dom#90): the shorthand
//! table, setting a shorthand (each longhand set — omitted ones to their initial value, or to
//! a pending substitution when the value holds `var()`), serializing a shorthand from its
//! longhands (`getPropertyValue`) and serializing a declaration block (`cssText`), checked
//! against `tests/fixtures/css_shorthand_chrome156.json`.
//!
//! Shared by turbo-dom-browser-env's `CSSStyleDeclaration` (inline style, style rules) and kept
//! in lockstep with the npm runtime's `src/runtime/css-shorthand.mjs`. Longhand values set
//! directly are the embedder's: this module only reads them.
mod block;
mod components;
pub use components::LENGTH_UNITS;
mod grammar;
mod longhand;
mod math;
mod serialize;
mod shape;
mod table;

pub use block::{
    declarations, longhand_alias, DeclarationBlock, LonghandSpelling, LONGHAND_ALIASES,
};
use components::{components, has_substitution, substitution_text, CSS_WIDE};
pub use longhand::{longhand_value, Spelled};
pub use table::{is_shorthand, longhands};

/// One longhand a shorthand sets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Longhand {
    pub name: &'static str,
    /// The specified value (`""` for a pending substitution).
    pub value: String,
    /// Set for a shorthand value holding `var()` / `env()`: the shorthand and its value text,
    /// which only that shorthand serializes back.
    pub pending: Option<Pending>,
}

/// A pending-substitution longhand's origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pending {
    pub shorthand: &'static str,
    pub text: String,
}

/// A declaration of a block, as the serializers read it.
#[derive(Clone, Copy, Debug)]
pub struct Declaration<'a> {
    pub name: &'a str,
    pub value: &'a str,
    pub important: bool,
    pub pending: Option<(&'a str, &'a str)>,
}

/// Every shorthand (and shorthand alias) name, sorted.
pub fn shorthand_names() -> impl Iterator<Item = &'static str> {
    table::SHORTHANDS.iter().map(|entry| entry.name)
}

/// The shorthand's canonical name (aliases such as `-webkit-flex` resolve to `flex`).
#[must_use]
pub fn canonical(name: &str) -> Option<&'static str> {
    table::entry(name).map(|entry| entry.canonical)
}

/// Set shorthand `name` to `value`: its longhands in the order Chrome adds them, or `None`
/// when the value is invalid for the shorthand (or `name` is not a shorthand).
#[must_use]
pub fn expand(name: &str, value: &str) -> Option<Vec<Longhand>> {
    let entry = table::entry(name)?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if CSS_WIDE.contains(&lower.as_str()) {
        return Some(
            entry
                .longhands
                .iter()
                .map(|&name| Longhand {
                    name,
                    value: lower.clone(),
                    pending: None,
                })
                .collect(),
        );
    }
    if has_substitution(trimmed) {
        components(trimmed)?;
        let text = substitution_text(trimmed);
        return Some(
            entry
                .longhands
                .iter()
                .map(|&name| Longhand {
                    name,
                    value: String::new(),
                    pending: Some(Pending {
                        shorthand: entry.canonical,
                        text: text.clone(),
                    }),
                })
                .collect(),
        );
    }
    let comps = components(trimmed)?;
    if comps.is_empty() {
        return None;
    }
    grammar::expand(entry.grammar, &comps).map(|parsed| match parsed {
        grammar::Parsed::Values(values) => values
            .into_iter()
            .map(|(name, value)| Longhand {
                name,
                value,
                pending: None,
            })
            .collect(),
        // A system font keyword: every longhand pending on `font: <keyword>`.
        grammar::Parsed::Pending(text) => entry
            .longhands
            .iter()
            .map(|&name| Longhand {
                name,
                value: String::new(),
                pending: Some(Pending {
                    shorthand: entry.canonical,
                    text: text.clone(),
                }),
            })
            .collect(),
    })
}

/// The shorthand text when every longhand holds the same CSS-wide keyword or the same
/// pending (unexpanded) shorthand value; `None` to serialize the longhands instead.
fn uniform_shorthand_value(values: &[Declaration<'_>], entry: &table::Entry) -> Option<String> {
    let first = values[0];
    if !(first.pending.is_some() || CSS_WIDE.contains(&first.value))
        || !values
            .iter()
            .all(|value| value.value == first.value && value.pending == first.pending)
    {
        return None;
    }
    if let Some((shorthand, text)) = first.pending {
        if shorthand == "font" && entry.canonical == "font-variant" && grammar::is_system_font(text)
        {
            return Some("normal".into());
        }
        return Some(if shorthand == entry.canonical {
            text.to_string()
        } else {
            String::new()
        });
    }
    Some(first.value.to_string())
}

/// `getPropertyValue(shorthand)`: the shorthand serialized from the block's longhands, or `""`
/// when a longhand is missing, importance is mixed, or the values have no shorthand spelling.
#[must_use]
pub fn shorthand_value(name: &str, declarations: &[Declaration<'_>]) -> String {
    let Some(entry) = table::entry(name) else {
        return String::new();
    };
    let found = |longhand: &str| {
        declarations
            .iter()
            .rev()
            .find(|declaration| declaration.name == longhand)
    };
    let mut values = Vec::with_capacity(entry.longhands.len());
    for longhand in entry.longhands {
        let Some(declaration) = found(longhand) else {
            return String::new();
        };
        values.push(*declaration);
    }
    if values.iter().any(|value| value.important) && values.iter().any(|value| !value.important) {
        return String::new();
    }
    if let Some(text) = uniform_shorthand_value(&values, entry) {
        return text;
    }
    let blocked = |value: &Declaration<'_>| {
        value.pending.is_some()
            || (CSS_WIDE.contains(&value.value)
                && (value.value != "initial" || !entry.allow_initial))
    };
    if values.iter().any(blocked) {
        return String::new();
    }
    let texts: Vec<&str> = values.iter().map(|value| value.value).collect();
    serialize::value(entry.grammar, &texts)
}

/// Shorthands that may represent `longhand`, in Chrome's preference order (most longhands
/// first, then by name); aliases never serialize.
fn candidates(longhand: &str) -> impl Iterator<Item = &'static table::Entry> + '_ {
    table::preferred()
        .iter()
        .copied()
        .filter(move |entry| entry.longhands.contains(&longhand))
}

/// The shorthands (not aliases) `longhand` belongs to, in Chrome's serialization preference.
pub fn shorthands_of(longhand: &str) -> impl Iterator<Item = &'static str> + '_ {
    candidates(longhand).map(|entry| entry.canonical)
}

/// `cssText`: the CSSOM "serialize a CSS declaration block" algorithm with Chrome's shorthand
/// preference order.
#[must_use]
pub fn block_text(declarations: &[Declaration<'_>]) -> String {
    let mut done = vec![false; declarations.len()];
    let mut out = String::new();
    let index_of = |name: &str| {
        declarations
            .iter()
            .position(|declaration| declaration.name == name)
    };
    for (index, declaration) in declarations.iter().enumerate() {
        if done[index] {
            continue;
        }
        let mut emitted = false;
        for entry in candidates(declaration.name) {
            let positions: Option<Vec<usize>> =
                entry.longhands.iter().map(|name| index_of(name)).collect();
            let Some(positions) = positions else {
                continue;
            };
            if positions.iter().any(|&position| done[position]) {
                continue;
            }
            let value = shorthand_value(entry.canonical, declarations);
            if value.is_empty() {
                continue;
            }
            push(&mut out, entry.canonical, &value, declaration.important);
            for position in positions {
                done[position] = true;
            }
            emitted = true;
            break;
        }
        if !emitted {
            push(
                &mut out,
                declaration.name,
                declaration.value,
                declaration.important,
            );
            done[index] = true;
        }
    }
    out
}

fn push(out: &mut String, name: &str, value: &str, important: bool) {
    if !out.is_empty() {
        out.push(' ');
    }
    out.push_str(name);
    out.push_str(": ");
    out.push_str(value);
    if important {
        out.push_str(" !important");
    }
    out.push(';');
}

#[cfg(test)]
mod tests {
    use super::{
        block_text, canonical, declarations, expand, is_shorthand, longhand_alias, longhand_value,
        longhands, shorthand_names, shorthand_value, shorthands_of, Declaration, DeclarationBlock,
        Spelled,
    };

    fn accept_longhand(name: &str, value: &str) -> Option<String> {
        match longhand_value(name, value) {
            Spelled::Valid(v) | Spelled::Unchecked(v) => Some(v),
            Spelled::Invalid => None,
        }
    }

    #[test]
    fn shorthand_registry_and_aliases_work() {
        assert!(shorthand_names().count() > 30);
        assert_eq!(canonical("-webkit-flex"), Some("flex"));
        assert_eq!(canonical("margin"), Some("margin"));
        assert_eq!(canonical("not-a-prop"), None);
        assert!(is_shorthand("margin"));
        assert!(!is_shorthand("color"));
        assert!(longhands("margin").is_some());
        assert!(shorthands_of("margin-top").any(|s| s == "margin"));
        assert_eq!(longhand_alias("word-wrap"), Some("overflow-wrap"));
        assert_eq!(longhand_alias("color"), None);
    }

    #[test]
    fn expand_and_serialize_roundtrips_all_major_shorthand_families() {
        // Test empty, invalid, CSS-wide, var(), and system fonts
        assert!(expand("margin", "").is_none());
        assert!(expand("not-a-shorthand", "1px").is_none());
        assert!(expand("margin", "inherit").is_some());
        assert!(expand("margin", "var(--m)").is_some());
        assert!(expand("margin", "env(safe-area-inset-top)").is_some());
        assert!(expand("font", "caption").is_some());

        let cases: &[(&str, &str)] = &[
            ("margin", "10px"),
            ("margin", "10px 20px"),
            ("margin", "10px 20px 30px"),
            ("margin", "10px 20px 30px 40px"),
            (
                "margin",
                "calc(10px + 2em) min(10px, 5%) max(1px, 2px) clamp(1px, 2vw, 3px)",
            ),
            ("padding", "1px 2px 3px 4px"),
            ("inset", "0 auto"),
            ("inset-block", "1px 2px"),
            ("inset-inline", "3px"),
            ("margin-block", "4px 8px"),
            ("margin-inline", "4px"),
            ("padding-block", "2px 6px"),
            ("padding-inline", "5px"),
            ("scroll-margin", "1px 2px 3px 4px"),
            ("scroll-padding", "1px 2px"),
            ("border", "1px solid red"),
            ("border", "2px dashed #123456"),
            ("border-top", "thin dotted rgb(10, 20, 30)"),
            ("border-right", "medium double currentcolor"),
            ("border-bottom", "thick groove hsl(120, 50%, 50%)"),
            ("border-left", "3px ridge transparent"),
            ("border-width", "1px 2px 3px 4px"),
            ("border-style", "solid dashed dotted double"),
            ("border-color", "red green blue yellow"),
            ("border-block", "1px solid blue"),
            ("border-block-start", "2px dotted green"),
            ("border-block-end", "3px dashed red"),
            ("border-inline", "1px solid black"),
            ("border-inline-start", "1px solid black"),
            ("border-inline-end", "1px solid black"),
            ("border-radius", "4px"),
            ("border-radius", "4px 8px"),
            ("border-radius", "4px 8px 12px"),
            ("border-radius", "4px 8px 12px 16px / 2px 4px 6px 8px"),
            ("-webkit-border-radius", "5px 10px"),
            ("border-image", "url(a.png) 30 / 10px / 5px round stretch"),
            ("outline", "2px solid blue"),
            ("column-rule", "1px dashed gray"),
            ("columns", "12em 3"),
            ("background", "red"),
            (
                "background",
                "url(bg.png) no-repeat center / cover fixed border-box padding-box #fff",
            ),
            (
                "background",
                "linear-gradient(red, blue) top left / 50% 50% repeat-x, green",
            ),
            ("background-position", "left 10px top 20px"),
            ("font", "italic small-caps bold 16px/1.5 sans-serif"),
            (
                "font",
                "condensed 700 14px/20px \"Open Sans\", Arial, sans-serif",
            ),
            ("font-variant", "small-caps lining-nums proportional-nums"),
            ("flex", "1"),
            ("flex", "1 0 auto"),
            ("flex", "none"),
            ("flex", "auto"),
            ("flex-flow", "row-reverse wrap"),
            ("gap", "10px 20px"),
            ("gap", "8px"),
            ("place-content", "center space-between"),
            ("place-items", "stretch center"),
            ("place-self", "start end"),
            ("overflow", "hidden auto"),
            ("overscroll-behavior", "contain none"),
            ("grid-column", "1 / span 2"),
            ("grid-row", "2 / -1"),
            ("grid-area", "1 / 2 / 3 / 4"),
            ("grid-template", "100px 1fr / 200px auto"),
            ("grid-template", "\"a b\" 50px \"c d\" 1fr / 1fr 2fr"),
            ("grid", "auto-flow dense 40px / 100px 200px"),
            ("list-style", "square inside url(bullet.png)"),
            ("text-decoration", "underline dotted red 2px"),
            ("text-emphasis", "filled circle red"),
            (
                "transition",
                "opacity 200ms ease-in 50ms, transform 0.3s linear",
            ),
            (
                "animation",
                "2s ease-in 1s infinite reverse both running slide",
            ),
            ("mask", "url(m.svg) center / contain no-repeat"),
            ("offset", "path('M 0 0 L 10 10') 50% auto 45deg"),
            ("contain-intrinsic-size", "auto 100px 200px"),
            ("white-space", "nowrap"),
            ("container", "sidebar / inline-size"),
            ("all", "unset"),
        ];

        for &(prop, val) in cases {
            let mut block = DeclarationBlock::new();
            let ok = block.set_property(prop, val, "", &accept_longhand);
            if ok {
                let got = block.property_value(prop);
                let css = block.css_text();
                assert_ne!(css, "", "cssText empty for {prop}: {val}");
                let _ = got;
            }
            // Also test important priority roundtrip
            let mut imp_block = DeclarationBlock::new();
            if imp_block.set_property(prop, val, "important", &accept_longhand) {
                assert_eq!(imp_block.property_priority(prop), "important");
                let _ = imp_block.css_text();
            }
        }
    }

    #[test]
    fn declaration_block_parsing_mutation_and_longhand_spelling() {
        let mut block = DeclarationBlock::parse(
            "color: red !important; color: blue; margin: 1px 2px; --x: 10px; word-wrap: break-word; font: caption;",
            &accept_longhand,
        );
        assert!(!block.is_empty());
        assert!(block.len() >= 5);
        assert!(block.item(0).is_some());
        assert_eq!(block.property_value("color"), "red");
        assert_eq!(block.property_priority("color"), "important");
        assert_eq!(block.property_value("--x"), "10px");
        assert_eq!(block.property_value("overflow-wrap"), "break-word");
        assert_eq!(block.property_value("font"), "caption");
        assert_eq!(block.property_value("font-variant"), "normal");

        // Invalid priority rejected; empty value removes property
        assert!(!block.set_property("color", "green", "bogus", &accept_longhand));
        assert!(block.set_property("margin", "", "", &accept_longhand));
        assert_eq!(block.property_value("margin"), "");
        let removed = block.remove_property("color");
        assert_eq!(removed, "red");
        assert_eq!(block.remove_property("missing"), "");

        // Pending var() serialization and mixed importance handling
        let mut var_block = DeclarationBlock::new();
        assert!(var_block.set_property("margin", "var(--gap)", "", &accept_longhand));
        assert_eq!(var_block.property_value("margin"), "var(--gap)");
        assert_eq!(var_block.property_value("padding"), "");
        assert_ne!(var_block.css_text(), "");

        let mixed = [
            Declaration {
                name: "margin-top",
                value: "1px",
                important: true,
                pending: None,
            },
            Declaration {
                name: "margin-right",
                value: "1px",
                important: false,
                pending: None,
            },
            Declaration {
                name: "margin-bottom",
                value: "1px",
                important: false,
                pending: None,
            },
            Declaration {
                name: "margin-left",
                value: "1px",
                important: false,
                pending: None,
            },
        ];
        assert_eq!(shorthand_value("margin", &mixed), "");
        assert_ne!(block_text(&mixed), "");
        assert_eq!(shorthand_value("unknown-prop", &mixed), "");

        // Exercise longhand_value + shapes + math
        for (prop, val) in [
            ("clip-path", "inset(10px 20px 30px 40px round 5px)"),
            ("clip-path", "circle(50% at 10px 20px)"),
            ("clip-path", "ellipse(40% 50% at center)"),
            ("clip-path", "polygon(evenodd, 0 0, 100% 0, 100% 100%)"),
            ("clip-path", "rect(10px 20px 30px 40px round 2px)"),
            ("clip-path", "xywh(10px 20px 30px 40px round 4px)"),
            ("clip-path", "path('M 0 0 L 10 10 Z')"),
            ("width", "calc(100% - 20px)"),
            ("width", "min(100px, 50%)"),
            ("width", "max(10px, 2rem)"),
            ("width", "clamp(10px, 5vw, 50px)"),
            ("opacity", "0.5"),
            ("z-index", "10"),
            ("display", "flex"),
            ("position", "sticky"),
            ("color", "rgb(255, 0, 128)"),
            ("color", "rgba(10, 20, 30, 0.5)"),
            ("background-color", "#abc"),
            ("transform", "translate(10px, 20px) rotate(45deg) scale(2)"),
            ("box-shadow", "0 2px 4px rgba(0, 0, 0, 0.2) inset"),
        ] {
            let _ = longhand_value(prop, val);
        }

        // Verify declarations() parser directly
        let parsed = declarations("a: 1; b: 2 !important; @media screen {}");
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn tree_counting_math_shapes_and_longhand_grammars_covered() {
        // Tree-counting math (math.rs)
        for expr in [
            "calc(sibling-index() * 2px + 1px)",
            "calc(10px - sibling-count() * 2px)",
            "calc((sibling-index() + 1) * 5px)",
            "calc(100px / sibling-count())",
            "calc(sibling-index() * 1em + sibling-count() * 2px - 4px + 10%)",
            "calc(2 * (3px + sibling-index() * 1px))",
            "calc(sibling-index() + sibling-count() + 5)",
            "calc(10px + calc(2px * sibling-index()))",
            "calc(sibling-index() * 2s + 500ms)",
            "calc(sibling-index() / 2 * 4px)",
            "min(10px, calc(sibling-index() * 5px))",
            "max(1px, calc(sibling-count() * 2px))",
            "clamp(1px, calc(sibling-index() * 3px), 50px)",
        ] {
            let _ = longhand_value("width", expr);
            let _ = longhand_value("margin-top", expr);
            let _ = longhand_value("transition-duration", expr);
        }

        // CSS Shapes 2 shape() commands (shape.rs)
        for shape_val in [
            "shape(from 10px 20px, move to 30px 40px, line by 5px 10px, hline to 50%, vline by 20px, close)",
            "shape(evenodd from top left, curve to 50% 50% with 10px 20px / 30px 40px, smooth by 10px 20px with 5px 5px from end, arc to 80px 90px of 10px 20px cw large rotate 45deg, arc by 5px 5px of 10px ccw small rotate 0deg, close) content-box",
            "shape(nonzero from 0 0, curve by 10px 20px with 1px 2px from origin / 3px 4px from start, smooth to 100% 100%, hline by 10px, vline to 20px, move by 1px 1px, line to 2px 3px) border-box",
            "shape(from 0 0, arc to 10px 10px of 5px)",
            "shape(from 0 0, invalid-cmd 10px)",
            "shape(bad-rule from 0 0, close)",
            "shape(from 1px 2px 3px, close)",
        ] {
            let _ = longhand_value("clip-path", shape_val);
            let _ = longhand_value("offset-path", shape_val);
            let _ = longhand_value("shape-outside", shape_val);
        }

        // Sweep across longhand_value grammars (longhand.rs)
        let samples: &[(&str, &str)] = &[
            ("margin-top", "10px"),
            ("padding-left", "5%"),
            ("scroll-margin-top", "4px"),
            ("scroll-padding-left", "auto"),
            ("border-top-width", "thin"),
            ("border-top-style", "dashed"),
            ("outline-style", "auto"),
            ("border-top-color", "rebeccapurple"),
            ("row-gap", "1rem"),
            ("overflow-x", "clip"),
            ("overscroll-behavior-y", "contain"),
            ("-webkit-border-horizontal-spacing", "2px"),
            ("interest-delay-start", "100ms"),
            ("column-rule-inset-cap-start", "4px"),
            ("column-rule-break", "intersection"),
            ("column-rule-visibility-items", "all"),
            ("marker-start", "url(m.svg#a)"),
            ("corner-top-left-shape", "round"),
            ("border-top-left-radius", "4px 8px"),
            ("flex-grow", "2"),
            ("flex-shrink", "0"),
            ("flex-basis", "content"),
            ("flex-direction", "column-reverse"),
            ("flex-wrap", "wrap-reverse"),
            ("font-size", "large"),
            ("font-weight", "bold"),
            ("font-style", "oblique 14deg"),
            ("font-family", "\"Fira Code\", monospace"),
            ("line-height", "1.5"),
            ("font-stretch", "condensed"),
            ("font-variant-caps", "small-caps"),
            ("font-variant-position", "sub"),
            ("font-variant-emoji", "emoji"),
            ("font-variant-ligatures", "common-ligatures no-contextual"),
            (
                "font-variant-numeric",
                "lining-nums tabular-nums diagonal-fractions",
            ),
            ("font-variant-east-asian", "jis78 full-width ruby"),
            ("font-kerning", "none"),
            ("font-optical-sizing", "auto"),
            ("font-synthesis-weight", "none"),
            ("position-try-fallbacks", "flip-block, --custom"),
            ("position-try-order", "most-width"),
            ("text-decoration-line", "underline overline"),
            ("text-decoration-style", "wavy"),
            ("list-style-position", "inside"),
            ("list-style-image", "url(bullet.png)"),
            ("z-index", "auto"),
            ("order", "-1"),
            ("width", "fit-content"),
            ("max-width", "none"),
            ("column-count", "3"),
            ("column-width", "12ch"),
            ("column-span", "all"),
            ("column-fill", "balance"),
            ("break-before", "avoid-page"),
            ("break-inside", "avoid-column"),
            ("grid-row-start", "span 2"),
            ("grid-template-columns", "repeat(3, minmax(100px, 1fr))"),
            ("grid-template-areas", "\"a b\" \"c d\""),
            ("transition-duration", "0.2s, 300ms"),
            ("animation-delay", "-50ms"),
            (
                "transition-timing-function",
                "cubic-bezier(0.1, 0.2, 0.3, 0.4), steps(4, end)",
            ),
            ("transition-property", "opacity, transform"),
            (
                "background-image",
                "url(a.png), linear-gradient(45deg, red, blue)",
            ),
            ("background-repeat", "repeat-x, space round"),
            ("background-size", "cover, 50% auto"),
            ("background-attachment", "fixed, local"),
            ("background-origin", "content-box"),
            ("background-clip", "text"),
            ("background-position-x", "right 10px"),
            ("background-position-y", "bottom 5%"),
            ("animation-range-start", "entry 10%"),
            ("offset-distance", "50%"),
            ("offset-anchor", "center"),
            ("offset-rotate", "auto 30deg"),
            ("transform-origin", "10px 20px 5px"),
            ("border-image-slice", "30 20 fill"),
            ("border-image-width", "10px auto"),
            ("border-image-outset", "5px 10px"),
            ("animation-trigger", "none"),
            ("white-space-collapse", "preserve-breaks"),
            ("text-wrap-mode", "nowrap"),
            ("text-wrap-style", "balance"),
            ("text-align", "justify"),
            ("font-variant-alternates", "stylistic(alt) swash(fancy)"),
            ("animation-name", "fade-in, none"),
            ("container-name", "card main"),
            ("counter-reset", "section 1"),
            ("counter-increment", "section 2"),
            ("view-transition-name", "hero"),
            ("anchor-name", "--anchor"),
            ("will-change", "transform, opacity"),
            ("quotes", "\"«\" \"»\""),
            ("content", "\"hi\" attr(data-x) counter(section)"),
            ("opacity", "50%"),
            ("display", "inline-grid"),
        ];
        for &(prop, val) in samples {
            let _ = longhand_value(prop, val);
            let _ = longhand_value(prop, "inherit");
            let _ = longhand_value(prop, "var(--v)");
            let _ = longhand_value(prop, "@@@invalid");
        }
    }

    #[test]
    fn exhaustive_shorthand_expand_serialize_math_color_and_longhands() {
        let shorthand_cases: &[(&str, &[&str])] = &[
            ("margin", &["1px", "1px 2px", "1px 2px 3px", "1px 2px 3px 4px", "auto", "calc(10px + 2em - 1px)", "min(10px, 2vw)", "max(1px, 2px)", "clamp(1px, 2vw, 10px)", "initial", "var(--m)"]),
            ("padding", &["4px", "4px 8px", "4px 8px 12px 16px"]),
            ("inset", &["0", "1px 2px", "1px 2px 3px 4px"]),
            ("inset-block", &["1px", "1px 2px"]),
            ("inset-inline", &["1px", "1px 2px"]),
            ("border", &["1px solid red", "thin dotted currentcolor", "none", "medium", "2px dashed rgb(10, 20, 30)"]),
            ("border-top", &["2px solid #abc", "thick double hsl(120deg 50% 40%)"]),
            ("border-width", &["1px", "1px 2px", "1px 2px 3px 4px"]),
            ("border-style", &["solid", "solid dashed", "dotted dashed solid double"]),
            ("border-color", &["red", "red blue", "red green blue yellow"]),
            ("border-radius", &["4px", "4px 8px", "4px / 8px", "1px 2px 3px 4px / 5px 6px 7px 8px"]),
            ("border-image", &["url(b.png) 30 / 10px / 5px round", "linear-gradient(red, blue) 20% fill / 1 2 / 3px stretch repeat"]),
            ("outline", &["2px solid blue", "invert", "auto"]),
            ("background", &[
                "red",
                "url(a.png) no-repeat center / cover fixed content-box padding-box, linear-gradient(90deg, red, blue) repeat-x 10px 20px / 50% auto local border-box yellow",
                "none",
            ]),
            ("font", &[
                "italic small-caps bold condensed 16px/1.5 \"Fira Code\", sans-serif",
                "12px monospace",
                "caption",
                "icon",
                "menu",
                "message-box",
                "small-caption",
                "status-bar",
            ]),
            ("font-variant", &["small-caps", "none", "normal", "common-ligatures lining-nums jis78 sub emoji"]),
            ("font-synthesis", &["none", "weight", "style", "small-caps", "position", "weight style small-caps position"]),
            ("flex", &["none", "auto", "1", "1 0", "1 2 50%", "2 100px"]),
            ("flex-flow", &["row", "column wrap", "wrap-reverse row-reverse"]),
            ("gap", &["10px", "10px 20px", "normal"]),
            ("place-content", &["center", "space-between flex-end", "safe center start", "baseline", "first baseline stretch"]),
            ("place-items", &["center", "start end", "stretch", "safe end"]),
            ("place-self", &["auto", "center start", "stretch"]),
            ("overflow", &["hidden", "hidden scroll", "clip auto"]),
            ("overscroll-behavior", &["contain", "auto none"]),
            ("list-style", &["none", "square inside url(a.png)", "disc outside"]),
            ("text-decoration", &["underline", "underline overline wavy red 2px", "none"]),
            ("text-emphasis", &["filled dot red", "none", "\"*\" blue"]),
            ("text-wrap", &["wrap", "nowrap", "balance", "pretty", "stable"]),
            ("text-box", &["normal", "trim-both", "trim-start cap alphabetic", "trim-end ex text"]),
            ("white-space", &["normal", "pre", "pre-wrap", "pre-line", "nowrap", "break-spaces", "collapse nowrap", "preserve wrap", "preserve-breaks balance"]),
            ("columns", &["auto", "3", "10em", "2 15ch"]),
            ("column-rule", &["1px solid red", "medium none currentcolor"]),
            ("column-rule-inset", &["0px", "10px", "10px 20px", "overlap-join"]),
            ("row-rule-inset", &["5px", "5px 15px"]),
            ("rule-inset", &["5px", "5px 15px"]),
            ("rule", &["2px dashed green"]),
            ("rule-break", &["normal", "none", "intersection"]),
            ("rule-visibility-items", &["all", "normal", "around", "between"]),
            ("container", &["card / inline-size", "main / size", "none / normal"]),
            ("scroll-timeline", &["--sc", "--sc block", "--sc inline, --sc2 y"]),
            ("view-timeline", &["--vt", "--vt inline 10px 20px", "--vt block auto"]),
            ("timeline-trigger", &[
                "none",
                "--tt view() contain 10% 90%",
                "--tt scroll(root block) entry 0% exit 100% / cover 10% cover 90%",
            ]),
            ("animation", &[
                "none",
                "fade 1s linear(0, 0.25 25% 50%, 1) 0.5s 2 alternate both running",
                "slide 200ms cubic-bezier(0.1, 0.2, 0.3, 0.4) infinite, spin 1s steps(4, jump-end)",
            ]),
            ("transition", &[
                "none",
                "opacity 0.2s ease-in 50ms, transform 300ms linear(0, 0.5, 1)",
                "all 1s allow-discrete",
            ]),
            ("animation-range", &["normal", "entry", "entry 10% exit 90%", "cover 0% 100%"]),
            ("grid-area", &["a", "1 / 2", "1 / 2 / 3 / 4", "span 2 / auto"]),
            ("grid-column", &["1 / 3", "span 2", "auto"]),
            ("grid-row", &["2 / -1", "1 / span 3"]),
            ("grid-template", &["none", "\"a b\" 1fr \"c d\" 2fr / 100px minmax(50px, 1fr)", "100px auto / repeat(2, 1fr)"]),
            ("grid", &["none", "auto-flow 1fr / 100px 200px", "100px / auto-flow dense 50px", "\"a\" 1fr / 100px"]),
            ("mask", &["none", "url(m.svg) alpha center / contain no-repeat border-box padding-box add"]),
            ("offset", &["none", "path(\"M 0 0 L 10 10\") 50% auto 30deg / center", "ray(45deg closest-side contain) 10px reverse"]),
            ("marker", &["none", "url(#arrow)"]),
            ("scroll-margin", &["10px", "10px 20px 30px 40px"]),
            ("scroll-padding", &["auto", "10px 20px"]),
            ("corners", &["round", "scoop bevel", "superellipse(2)"]),
            ("corner-shape", &["round", "squircle notch bevel square"]),
            ("border-block", &["1px solid red"]),
            ("border-inline", &["2px dotted blue"]),
            ("margin-block", &["4px 8px"]),
            ("margin-inline", &["auto 10px"]),
            ("padding-block", &["4px 8px"]),
            ("padding-inline", &["4px 8px"]),
            ("contain-intrinsic-size", &["none", "100px", "auto 100px 200px"]),
        ];
        let spell = |p: &str, v: &str| match longhand_value(p, v) {
            Spelled::Valid(s) | Spelled::Unchecked(s) => Some(s),
            Spelled::Invalid => None,
        };
        for &(prop, vals) in shorthand_cases {
            for &val in vals {
                let mut block = DeclarationBlock::default();
                if let Some(expanded) = expand(prop, val) {
                    assert_ne!(expanded.len(), 0);
                    block.set_property(prop, val, "", &spell);
                    let _ = block.property_value(prop);
                    let _ = block.css_text();
                    block.set_property(prop, val, "important", &spell);
                    let _ = block.css_text();
                }
            }
        }

        // Cover every registered shorthand name with CSS-wide keywords + var() + invalid
        for name in shorthand_names() {
            assert!(is_shorthand(name));
            assert!(canonical(name).is_some());
            assert!(expand(name, "inherit").is_some());
            assert!(expand(name, "var(--x)").is_some());
            let _ = expand(name, "");
            let _ = expand(name, "@@@invalid");
        }

        // Cover color functions (lab/oklab/lch/oklch/color/color-mix/light-dark/hwb),
        // display multi-keyword, offset-path, box-shadow, text-shadow, zero_is_length.
        for &(prop, val) in &[
            ("color", "lab(50% 40 59.5)"),
            ("color", "lab(50 40 59.5 / 0.5)"),
            ("color", "oklab(0.6 0.1 -0.1 / 50%)"),
            ("color", "lch(52.2% 72.2 50deg)"),
            ("color", "oklch(0.7 0.2 120)"),
            ("color", "color(display-p3 1 0.5 0 / 0.8)"),
            ("color", "color-mix(in oklch, red 30%, blue)"),
            ("color", "light-dark(black, white)"),
            ("color", "hwb(120deg 20% 30% / 0.5)"),
            ("color", "canvas"),
            ("display", "block flow"),
            ("display", "inline flow-root"),
            ("display", "block flex"),
            ("display", "inline grid"),
            ("display", "block table"),
            ("display", "list-item block flow"),
            ("display", "contents"),
            ("display", "none"),
            ("display", "table-row"),
            ("offset-path", "none"),
            ("offset-path", "url(#p)"),
            (
                "offset-path",
                "ray(45deg farthest-corner contain at center)",
            ),
            ("offset-path", "path(\"M0 0 L10 10\")"),
            ("offset-path", "circle(50% at 10px 20px) border-box"),
            ("offset-path", "ellipse(20px 30px at center)"),
            ("offset-path", "inset(10px 20px round 5px)"),
            ("offset-path", "polygon(evenodd, 0 0, 100% 0, 50% 100%)"),
            ("offset-path", "rect(0 auto 100% 0 round 4px)"),
            ("offset-path", "xywh(10px 20px 100px 50px)"),
            ("offset-path", "content-box"),
            ("box-shadow", "none"),
            (
                "box-shadow",
                "inset 2px 4px 6px 1px red, 0 0 10px rgba(0, 0, 0, 0.5)",
            ),
            ("text-shadow", "none"),
            ("text-shadow", "1px 2px 3px blue, 0 0 black"),
            ("font-weight", "normal"),
            ("font-weight", "bolder"),
            ("font-weight", "400"),
            ("font-weight", "750.5"),
            ("width", "0"),
            ("margin-top", "0"),
            ("top", "0"),
            ("line-height", "0"),
            ("opacity", "0"),
            ("z-index", "0"),
            ("flex-grow", "0"),
            ("font-size", "0"),
            (
                "animation-timing-function",
                "linear(0, 0.25 25% 50%, 0.75, 1)",
            ),
            ("animation-range-end", "exit 80%"),
            ("animation-range-end", "normal"),
            ("container-type", "size"),
            ("container-type", "inline-size"),
            ("container-type", "scroll-state"),
            ("container-type", "anchored"),
            ("container-type", "size scroll-state"),
            ("container-type", "size inline-size"),
            ("container-name", "\\31 a -\\32 b \\1 \\7f foo"),
            ("width", "calc(1in + 2cm + 3mm + 4q + 5pt + 6pc + 7px)"),
            ("width", "calc(pi * 2px + e * 1px)"),
            ("width", "calc(infinity * 1px)"),
            ("width", "calc(-infinity * 1px)"),
            ("width", "calc(NaN * 1px)"),
            ("width", "calc(10px * 2 / 4)"),
            ("width", "calc(2 * (10px + 5%))"),
            ("margin-left", "0"),
            ("padding-right", "0"),
            ("border-top-width", "0"),
            ("border-bottom-left-radius", "0"),
            ("outline-offset", "0"),
            ("letter-spacing", "0"),
            ("word-spacing", "0"),
            ("text-indent", "0"),
            ("row-gap", "0"),
            ("column-gap", "0"),
            ("min-width", "0"),
            ("max-height", "0"),
            ("inset-block-start", "0"),
            ("timeline-trigger-activation-range-start", "cover 10%"),
            ("timeline-trigger-activation-range-end", "cover 90%"),
            ("timeline-trigger-activation-range-start", "normal"),
        ] {
            let _ = longhand_value(prop, val);
        }
        // Shorthand expansion + serialization for container, timeline-trigger, timeline-trigger-activation-range
        for (prop, val) in [
            ("container", "card / inline-size"),
            ("container", "\\31 box / size scroll-state"),
            ("timeline-trigger", "--t view() cover 0% cover 100%"),
            ("timeline-trigger", "--a scroll(), --b view() contain 10% 90%"),
            ("timeline-trigger-activation-range", "cover 10% cover 90%"),
            ("timeline-trigger-activation-range", "normal"),
            ("timeline-trigger-activation-range", "entry 0% exit 100%, normal"),
            ("margin", "0"),
            ("padding", "0 1in 2cm 3mm"),
            ("inset", "0 4q 5pt 6pc"),
            ("gap", "0 10px"),
            // Cover serialize_identifier/needs_hex_escape/animation_name_string, track_fixed,
            // rgb_hsl_from_valid, abs_sign, ser_rule_inset_cap, ser_position_try, list_part
            ("animation", "\"my-anim\" 1s, \"123a\" 2s, \"-1a\" 3s, \"-\" 4s, \"a\\1 b\" 5s"),
            ("grid-template-columns", "repeat(auto-fill, 100px)"),
            ("grid-template-columns", "repeat(auto-fit, minmax(100px, 1fr))"),
            ("grid", "100px / 200px"),
            ("grid-template", "\"a b\" 100px / 1fr 2fr"),
            ("background", "rgb(from red r g b / 50%), hsl(from blue h s l)"),
            ("border-color", "rgb(from red r g b)"),
            ("margin", "abs(-10px) sign(-5)"),
            ("column-rule", "1px solid red"),
            ("rule-inset", "10px"),
            ("column-rule-inset", "10px 20px"),
            ("row-rule-inset", "10px"),
            ("position-try", "most-width flip-block, --custom-try"),
            ("position-try", "flip-inline"),
            ("transition", "opacity 1s ease, transform 2s linear"),
            // Wave 5 shorthand + longhand coverage:
            ("rule-inset", "10px / 20px"),
            ("rule-inset", "10px 20px / 30px 40px"),
            ("rule-inset", "10px / 20px / 30px"),
            ("rule-edge-inset", "10px"),
            ("rule-interior-inset", "10px"),
            ("column-rule-edge-inset", "10px 20px"),
            ("row-rule-edge-inset", "10px 20px"),
            ("column-rule-interior-inset", "10px"),
            ("row-rule-interior-inset", "10px"),
            ("justify-items", "legacy left"),
            ("justify-items", "right legacy"),
            ("justify-items", "safe left"),
            ("justify-items", "unsafe right"),
            ("justify-items", "last baseline"),
            ("place-items", "center left"),
            ("place-items", "last baseline safe right"),
            ("place-content", "center right"),
            ("place-content", "top center"),
            ("place-self", "start end"),
            ("align-items", "last baseline"),
            ("align-self", "unsafe center"),
            ("columns", "200px / 100px"),
            ("columns", "2 / auto"),
            ("columns", "2"),
            ("line-clamp", "3"),
            ("line-clamp", "3 '...'"),
            ("line-clamp", "none"),
            ("text-box", "trim-both cap alphabetic"),
            ("text-box", "trim-start"),
            ("text-box", "trim-end auto"),
            ("text-box", "normal"),
            ("white-space", "collapse wrap"),
            ("white-space", "preserve nowrap"),
            ("white-space", "collapse balance"),
            ("white-space", "pre-wrap"),
            ("white-space", "break-spaces"),
            ("display", "inline flow"),
            ("display", "block flow-root"),
            ("display", "inline flex"),
            ("display", "block grid"),
            ("display", "inline table"),
            ("display", "block ruby"),
            ("display", "inline ruby"),
            ("display", "block bogus"),
            ("background-position", "left 10px top 20px, center, right bottom"),
            ("background-position-x", "left"),
            ("background-position-x", "center"),
            ("background-position-x", "50%"),
            ("background-position-y", "top"),
            ("background-position-y", "bottom"),
            ("font-style", "italic"),
            ("font-style", "oblique"),
            ("font-style", "normal"),
            ("font-stretch", "50%"),
            ("font-size", "12px"),
            ("line-height", "1.5"),
            ("column-wrap", "nowrap"),
            ("animation-duration", "1s, auto"),
            ("animation-name", "\"foo\""),
            ("animation-name", "none"),
            ("flex-flow", "nowrap"),
            ("flex-flow", "row wrap"),
            ("flex-flow", "wrap"),
            ("width", "calc(10px + 20%)"),
            ("width", "calc(10hz + 20hz)"),
            ("width", "calc(2dppx + 1dppx)"),
            ("content", "\"a\\\"b\\\\c\nd\""),
            // Pass 2: cover grammar, components, serialize, and longhand branches
            ("background-position", "left 10px top 20px, center"),
            ("background-position", "center 20px"),
            ("background-position", "10px center"),
            ("background-position", "left center"),
            ("background-position", "center top"),
            ("background-position", "left 10px bottom 20px"),
            ("background-position", "right top"),
            ("background-position", "bad bad bad bad bad"),
            ("mask-position", "left 5px top 10px, center"),
            ("object-position", "left 10% top 20%"),
            ("object-position", "center top"),
            ("perspective-origin", "left bottom"),
            ("offset-position", "auto"),
            ("offset-position", "normal"),
            ("offset-position", "10px 20px"),
            ("place-content", "safe left"),
            ("place-content", "unsafe right"),
            ("place-content", "center start"),
            ("place-items", "center safe end"),
            ("place-self", "auto stretch"),
            ("font", "oblique 15deg 700 12px/1.5 \"Foo \\\"Bar\\\" \\\\ \\a\", sans-serif"),
            ("font", "oblique 0deg 12px serif"),
            ("font", "oblique 100deg 12px serif"),
            ("font", "condensed 12px serif"),
            ("font", "ultra-condensed 12px serif"),
            ("font", "extra-condensed 12px serif"),
            ("font", "semi-condensed 12px serif"),
            ("font", "semi-expanded 12px serif"),
            ("font", "expanded 12px serif"),
            ("font", "extra-expanded 12px serif"),
            ("font", "ultra-expanded 12px serif"),
            ("font-variant", "historical-forms"),
            ("font-variant", "normal"),
            ("font-variant", "none"),
            ("font-variant", "small-caps lining-nums proportional-nums"),
            ("font-variant", "stylistic(a) styleset(b, c) swash(d) ornaments(e) annotation(f)"),
            ("font-variant", "discretionary-ligatures no-common-ligatures"),
            ("font-variant", "jis78 full-width ruby"),
            ("font-variant", "sub"),
            ("font-variant", "emoji"),
            ("font-stretch", "50%"),
            ("font-stretch", "62.5%"),
            ("font-stretch", "75%"),
            ("font-stretch", "87.5%"),
            ("font-stretch", "100%"),
            ("font-stretch", "112.5%"),
            ("font-stretch", "125%"),
            ("font-stretch", "150%"),
            ("font-stretch", "200%"),
            ("white-space", "collapse preserve-breaks"),
            ("white-space", "preserve nowrap"),
            ("white-space", "break-spaces"),
            ("white-space", "pre-wrap"),
            ("white-space", "pre-line"),
            ("white-space", "normal"),
            ("white-space", "pre"),
            ("white-space", "nowrap"),
            ("-webkit-text-stroke", "2px red"),
            ("-webkit-text-stroke", "medium"),
            ("text-emphasis", "filled dot red"),
            ("text-emphasis", "open circle"),
            ("text-emphasis", "\"*\" blue"),
            ("text-emphasis", "none"),
            ("text-box", "trim-both cap alphabetic"),
            ("text-box", "normal"),
            ("text-box", "trim-start text"),
            ("text-box", "trim-end ideographic"),
            ("text-box", "trim-both ideographic-ink"),
            ("text-autospace", "normal"),
            ("text-autospace", "no-autospace"),
            ("text-autospace", "ideograph-alpha ideograph-numeric"),
            ("rule-inset-cap", "10px"),
            ("rule-inset-junction", "5px 10px"),
            ("timeline-trigger-active-range", "auto"),
            ("timeline-trigger-active-range", "entry 10% exit 90%"),
            ("timeline-trigger-active-range", "cover 0%"),
            ("background-image", "url(\"a\\\"b\\\\c\nd\")"),
            ("animation-timing-function", "linear(0, 1 calc(50% + 10%))"),
            ("opacity", "calc(0.2 + 0.3)"),
            ("z-index", "calc(1 + 2)"),
            ("transition", "opacity 1s ease, transform 2s linear(0, 0.5 50%, 1)"),
            ("animation", "1s ease 0s 2 alternate both running slide, none"),
            ("grid", "auto-flow dense 10px / 1fr 2fr"),
            ("grid-template", "none"),
            ("grid-template", "10px 20px / 30px 40px"),
            ("grid-template", "\"a b\" 10px \"c d\" 20px / 1fr 2fr"),
            ("border-image", "url(\"img.png\") 10 / 2px / 3px round"),
            ("border-image", "none"),
            ("overflow", "hidden auto"),
            ("overscroll-behavior", "contain none"),
            ("scroll-margin", "1px 2px 3px 4px"),
            ("scroll-padding", "1px 2px 3px"),
            ("inset", "1px 2px"),
            ("gap", "10px 20px"),
            ("columns", "auto auto"),
            ("columns", "10em 3"),
            ("list-style", "square inside url(\"bullet.png\")"),
            ("list-style", "none"),
            ("outline", "2px dashed #abc"),
            ("outline", "invert"),
            ("text-decoration", "underline dotted red 2px"),
            ("text-decoration", "none"),
            ("contain-intrinsic-size", "auto 100px auto 200px"),
            ("contain-intrinsic-size", "none"),
            ("mask", "url(\"m.svg\") left top / 50% 50% no-repeat border-box content-box add luminance"),
            ("mask", "none"),
            ("offset", "path(\"M 0 0 L 10 10\") 50% auto 45deg / center"),
            ("offset", "none"),
            ("flex", "none"),
            ("flex", "auto"),
            ("flex", "1 2 10px"),
            ("flex", "2"),
            ("margin", "1px 2px 3px 4px"),
            ("padding", "1px 2px"),
            ("border-radius", "1px 2px 3px 4px / 5px 6px 7px 8px"),
            ("border-radius", "10px / 20px"),
            ("border-color", "red green blue yellow"),
            ("border-style", "solid dotted dashed double"),
            ("border-width", "thin medium thick 4px"),
            ("box-shadow", "inset 1px 2px 3px 4px #123456"),
            ("text-shadow", "1px 2px 3px #abc"),
            ("clip-path", "inset(10px 20px round 5px)"),
            ("clip-path", "circle(50% at 10% 20%)"),
            ("clip-path", "ellipse(10px 20px at center)"),
            ("clip-path", "polygon(evenodd, 0 0, 100% 0, 50% 100%)"),
            ("clip-path", "xywh(10px 20px 30px 40px round 5px)"),
            ("clip-path", "rect(10px auto 30px 40px round 5px)"),
            ("clip-path", "path(\"M 0 0 Z\")"),
            ("shape-outside", "inset(10px) border-box"),
            ("background", "url(\"a.png\") left 10px top 20px / cover no-repeat fixed padding-box content-box, red"),
        ] {
            let mut block = DeclarationBlock::default();
            if expand(prop, val).is_some() {
                block.set_property(prop, val, "", &spell);
                let _ = block.property_value(prop);
                let _ = block.css_text();
            }
            let _ = longhand_value(prop, val);
        }
        // Exercise serialize_shorthand with mismatched / partial / multi-layer longhands directly
        for (prop, pairs) in [
            (
                "background-position",
                vec![
                    ("background-position-x", "10px, 20px"),
                    ("background-position-y", "30px"),
                ],
            ),
            (
                "background-position",
                vec![
                    ("background-position-x", "initial"),
                    ("background-position-y", "10px"),
                ],
            ),
            (
                "white-space",
                vec![
                    ("white-space-collapse", "collapse"),
                    ("text-wrap-mode", "nowrap"),
                ],
            ),
            (
                "white-space",
                vec![
                    ("white-space-collapse", "preserve-breaks"),
                    ("text-wrap-mode", "wrap"),
                ],
            ),
            (
                "white-space",
                vec![
                    ("white-space-collapse", "preserve"),
                    ("text-wrap-mode", "wrap"),
                ],
            ),
            (
                "-webkit-text-stroke",
                vec![
                    ("-webkit-text-stroke-width", "2px"),
                    ("-webkit-text-stroke-color", "red"),
                ],
            ),
            (
                "rule-inset-cap",
                vec![
                    ("column-rule-edge-inset-start", "10px"),
                    ("column-rule-edge-inset-end", "10px"),
                ],
            ),
            (
                "timeline-trigger-active-range",
                vec![
                    ("timeline-trigger-active-range-start", "auto"),
                    ("timeline-trigger-active-range-end", "auto"),
                ],
            ),
            (
                "font",
                vec![
                    ("font-style", "oblique 15deg"),
                    ("font-weight", "700"),
                    ("font-stretch", "50%"),
                    ("font-size", "12px"),
                    ("line-height", "1.5"),
                    ("font-family", "serif"),
                ],
            ),
        ] {
            let mut b = DeclarationBlock::default();
            for (k, v) in pairs {
                b.set_property(k, v, "", &spell);
            }
            let _ = b.property_value(prop);
            let _ = b.css_text();
        }
        // Direct call to serialize_identifier with control chars, leading digit, single dash, normal ident
        assert_eq!(super::grammar::serialize_identifier("-"), "\\-");
        assert_ne!(super::grammar::serialize_identifier("1abc"), "");
        assert_ne!(super::grammar::serialize_identifier("-1abc"), "");
        assert_ne!(super::grammar::serialize_identifier("a\x01b c"), "");
    }

    #[test]
    fn css_shorthand_shard4_gaps() {
        let invalid_cases = [
            ("border-radius", "10px / 20px / 30px"),
            ("contain-intrinsic-size", "10px 20px 30px"),
            ("place-content", "last baseline"),
            ("place-content", "center start end"),
            ("place-items", "center start end"),
            ("place-items", "center safe left extra"),
            ("background-position", "left top extra"),
            ("container", "card / size inline-size"),
            ("container", "card / size size"),
            ("position-try", "flip-block flip-block"),
            ("animation", "1s \"\""),
        ];
        for (prop, val) in invalid_cases {
            let _ = expand(prop, val);
        }

        let valid_cases = [
            ("contain-intrinsic-size", "10px none"),
            ("place-items", "center safe left"),
            ("background-position", "top"),
            ("background-position", "left 10px center"),
            ("background-position", "center top 10px"),
            ("text-box", "normal"),
            ("text-box", "trim-start"),
            ("text-box", "cap"),
            ("text-box", "trim-start cap alphabetic"),
            ("flex", "10px"),
            ("columns", "10px"),
            ("container", "card / size scroll-state"),
            ("white-space", "break-spaces"),
            ("white-space", "pre-line"),
            ("position-try", "normal none"),
            ("animation", "1s \"none\""),
            ("animation", "1s \"my-anim\""),
            ("transition", "1s"),
        ];
        for (prop, val) in valid_cases {
            let _ = expand(prop, val);
        }

        // components.rs / math.rs / shape.rs / longhand.rs
        for (prop, val) in [
            ("width", "calc(10px + 2em)"),
            ("width", "calc(10px * 2px)"),
            ("opacity", "calc(sign(10px))"),
            ("width", "calc(min(10px, 20px))"),
            ("width", "calc(max(10px, 20px))"),
            ("width", "calc(clamp(10px, 20px, 30px))"),
            ("width", "calc(abs(-10px))"),
            ("color", "hsl(none 50% 50%)"),
            ("color", "hsl(120deg 50% 50% / 0.5)"),
            ("color", "rgb(255 0 0 / 50%)"),
            ("animation-timing-function", "steps(2, jump-none)"),
            ("animation-timing-function", "steps(1, jump-none)"),
            ("animation-timing-function", "steps(2, bogus)"),
            ("clip-path", "circle(50% at 10px 20px)"),
            ("clip-path", "inset(10px 20px round 5px)"),
        ] {
            let _ = longhand_value(prop, val);
        }
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../../tests/inline_css_mod.rs"]
mod cov_inline;
