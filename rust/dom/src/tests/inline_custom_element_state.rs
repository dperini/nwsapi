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
fn cov_inline_custom_element_state_edge_cases() {
    let mut tree =
        Tree::parse("<html><body><div is='my-el'>hi</div><my-tag></my-tag></body></html>");
    let div = tree.query_selector("div").unwrap();
    let txt = tree.first_child(div).unwrap();
    let _ = tree.set_custom_element_state(txt, CustomElementState::Custom);
    let tag = tree.query_selector("my-tag").unwrap();
    let _ = tree.set_custom_element_state(tag, CustomElementState::Custom);
    let _ = tree.set_custom_element_state(tag, CustomElementState::Custom);
    let _ = tree.custom_element_state(div);
}

#[test]
fn cov_w14_custom_element_state_extra() {
    let mut tree = Tree::parse("<html><body><div is='my-el'></div></body></html>");
    let div = tree.query_selector("div").unwrap();
    tree.record_parsed_states([div]);
    let _ = tree.custom_element_state(div);
}
