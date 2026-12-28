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
fn cov_w12_shape_extra() {
    for val in [
        "shape(from 0px 0px, line to 10px 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px from start / 6px 6px from end / 7px 7px)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px bad start)",
        "shape(from 0px 0px, curve by 10px 10px with 5px 5px)",
        "shape(from 0px 0px, hline by 10px, vline to 10px, hline bad 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px cw large rotate 45deg bad)",
        "shape(from 0px 0px, close,)",
        "shape(from 0px 0px, close) border-box",
        "shape(from 0px 0px, close) invalid-box",
        "shape(from 0px 0px, close) border-box extra",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}

#[test]
fn cov_shape_longhand_value_all_zero_branches() {
    for val in [
        "shape(from 0px 0px, line by 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px bad start)",
        "shape(from 0px 0px, curve by 10px 10px with 5px 5px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 1px / 2px 2px / 3px 3px)",
        "shape(from 0px 0px, hline foo 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px bogus)",
        "shape(from 0px 0px, line to 10px 10px, close,)",
        "shape(from 0px 0px, close) border-box extra",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let _ = super::super::longhand_value("clip-path", val);
    }
}

#[test]
fn cov_w14_9_shape() {
    for val in [
        "shape(from 0px, close)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px foo start)",
        "shape(from 0px 0px, curve by 10px 10px with 5px 5px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 1px / 2px 2px / 3px 3px)",
        "shape(from 0px 0px, curve to 10px 10px with invalid)",
        "shape(from 0px 0px, hline invalid)",
        "shape(from 0px 0px, arc to 10px 10px of 5px invalid)",
        "shape(from 0px 0px, close, )",
        "border-box padding-box",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}

#[test]
fn cov_w17_9_css_shape_gaps_b_1() {
    for val in [
        "shape(from 0px 0px, line to 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 2px bad start)",
        "shape(from 0px 0px, curve by 10px 10px with 1px 2px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 2px / 3px 4px / 5px 6px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px)",
        "shape(from 0px 0px, hline invalid 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px unknown)",
        "shape(from 0px 0px, close, )",
        "shape(from 0px 0px, close) border-box extra",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}

#[test]
fn cov_w16_1_shape() {
    for val in [
        "shape(from 0px 0px, line by 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px foo start)",
        "shape(from 0px 0px, curve by 10px 10px with 5px 5px)",
        "shape(from 0px 0px, smooth to 10px 10px with 5px 5px / 6px 6px)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px)",
        "shape(from 0px 0px, hline foo 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px foo)",
        "shape(from 0px 0px, close, )",
        "shape(from 0px 0px, close) border-box extra",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}

#[test]
fn cov_w17_9_css_shape_gaps_b_2() {
    for val in [
        "shape(from 0px 0px, line to 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 2px bad start)",
        "shape(from 0px 0px, curve by 10px 10px with 1px 2px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 2px / 3px 4px / 5px 6px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px)",
        "shape(from 0px 0px, hline invalid 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px unknown)",
        "shape(from 0px 0px, close, )",
        "shape(from 0px 0px, close) border-box extra",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}

#[test]
fn cov_w23_shape_targeted_edges() {
    for val in [
        "shape(from 0px 0px, line to 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 5px 5px bad start)",
        "shape(from 0px 0px, curve by 10px 10px with 5px 5px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 1px / 2px 2px / 3px 3px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px)",
        "shape(from 0px 0px, hline bad 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px bad)",
        "shape(from 0px 0px, close, )",
        "shape(from 0px 0px, close) border-box extra",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let css = format!("clip-path: {val};");
        let _ = crate::rtdom::css_shorthand::DeclarationBlock::parse(&css, &|_, _| None)
            .property_value("clip-path");
    }
}

#[test]
fn cov_w19_css_shape_gaps() {
    for val in [
        "shape(from 0px 0px, line to 10px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 2px bad start)",
        "shape(from 0px 0px, curve by 10px 10px with 1px 2px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px 2px / 3px 4px / 5px 6px)",
        "shape(from 0px 0px, curve to 10px 10px with 1px)",
        "shape(from 0px 0px, hline invalid 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px unknown)",
        "shape(from 0px 0px, close, )",
        "shape(from 0px 0px, close) border-box extra",
        "shape(from 0px 0px, close) invalid-box",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}

#[test]
fn cov_w22_4_css_shape() {
    for val in [
        "shape(from 0px 0px, line to 10px 20px)",
        "shape(from 0px 0px, move to 10px 20px from start)",
        "shape(from 0px 0px, move to 10px 20px bad 30px)",
        "shape(from 0px 0px, move to center)",
        "shape(from 0px 0px, hline by 10px)",
        "shape(from 0px 0px, hline bad 10px)",
        "shape(from 0px 0px, arc to 10px 10px of 5px cw large)",
    ] {
        let _ = super::super::expand("clip-path", val);
    }
}
