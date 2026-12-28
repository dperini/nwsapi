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
fn cov_inline_utf16_edge_cases() {
    let mut tree = Tree::parse("<!DOCTYPE html><html><body><div>hi</div></body></html>");
    let doc = tree.root();
    let dt = tree.first_child(doc).unwrap();
    let _ = tree.doctype_name_utf16(dt);
    let _ = tree.doctype_public_id_utf16(dt);
    let _ = tree.doctype_system_id_utf16(dt);
    let new_dt = tree.create_document_type("html", "-//W3C//DTD", "http://w3.org");
    let _ = tree.doctype_name_utf16(new_dt);
    let _ = tree.doctype_public_id_utf16(new_dt);
    let _ = tree.doctype_system_id_utf16(new_dt);
    let div = tree.query_selector("div").unwrap();
    let _ = tree.processing_instruction_target_utf16(div);
    let attr = tree.create_attribute(None, "data-a", "1");
    tree.set_attribute_value_utf16(attr, &[0x0041]);
    let txt = tree.create_text_node_utf16(&[0x0041, 0x0042]);
    let _ = tree.split_text_utf16(txt, 1);
}

#[test]
fn cov_w17_utf16_clusters() {
    let mut tree = Tree::parse("<html><body><div id='a'>hello</div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    tree.set_text_content_utf16(div, &[0x0041, 0x0042]);
}

#[test]
fn cov_w19_utf16_gaps() {
    let mut tree = Tree::parse("<html><body><div id='a'>hello</div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    tree.set_text_content_utf16(div, &[0x0041, 0x0042]);
}

#[test]
fn cov_w22_4_utf16() {
    let mut tree = crate::rtdom::Tree::parse("<!DOCTYPE html><div>hi</div>");
    let dt = tree.create_document_type("html", "-//W3C//DTD", "http://example.com");
    let _ = tree.doctype_name_utf16(dt);
    let _ = tree.doctype_public_id_utf16(dt);
    let _ = tree.doctype_system_id_utf16(dt);
}

#[test]
fn cov_w23_utf16_names_and_scalar() {
    let mut tree = Tree::parse("<html><body><div id='a'>hi</div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    assert!(tree.local_name_scalar(div).is_some());
    assert!(!tree.has_non_scalar_attributes());
    assert!(tree.attribute_is_scalar(div, "id"));
    let el = tree.create_element_units(&[b'D' as u16, b'I' as u16, b'V' as u16]);
    assert_eq!(tree.local_name_scalar(el), Some("div"));
}
