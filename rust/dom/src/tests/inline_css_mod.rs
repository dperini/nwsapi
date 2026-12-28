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
fn cov_w12_mod_extra() {
    let _ = expand("margin", "");
    let mut block = DeclarationBlock::new();
    let _ = block.set_property("margin", "10px", "", &|_, _| None);
    let _ = block.set_property("color", "invalid", "", &|_, _| None);
}

#[test]
fn cov_w14_9_mod() {
    let mut block = DeclarationBlock::parse("margin: 10px !important; color: red;", &|_, _| None);
    let _ = block.property_value("margin");
    let _ = block.property_priority("margin");
    let _ = block.remove_property("margin");
    let _ = block.css_text();
}
