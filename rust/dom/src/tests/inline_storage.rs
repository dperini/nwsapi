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
fn cov_inline_storage_edge_cases() {
    let mut tree = Tree::parse("<!DOCTYPE html><html><body><div>hi</div></body></html>");
    let body = tree.query_selector("body").unwrap();
    let pi = tree.create_processing_instruction("xml", "version='1.0'");
    tree.set_node_value(pi, "version='1.1'");
    let c = tree.create_comment("c1");
    tree.set_node_value(c, "c2");
    let frag = tree.create_document_fragment();
    tree.append_child(body, pi);
    tree.append_child(body, c);
    let _ = tree.storage_stats();
}

#[test]
fn cov_w14_storage_budget_exceeded() {
    let mut tree = Tree::parse("<!DOCTYPE html><html><body><div>hi</div></body></html>");
    let root = tree.root();
    let budget = CollectionBudget {
        max_nodes: 100,
        max_edges: 100,
        max_payload_bytes: 1,
    };
    let _ = tree.collect_unreachable(&[root], budget);
}

#[test]
fn cov_w17_9_storage_gaps_b_1() {
    let mut tree = Tree::parse("<html><body><div id='a'>hello</div></body></html>");
    let frag = tree.create_document_fragment();
    let pi = tree.create_processing_instruction("xml", "version='1.0'");
    let txt = tree.create_text_node("world");
    tree.set_node_value(pi, "updated");
    tree.set_node_value(txt, "updated_txt");
    let _ = tree.storage_stats();
    let _ = frag;
}

#[test]
fn cov_w16_storage_materialize_overrides() {
    let mut tree = Tree::parse("<!DOCTYPE html><html><body><div>hi</div></body></html>");
    let root = tree.root();
    let body = tree.query_selector("body").unwrap();
    let pi = tree.create_processing_instruction("xml", "version='1.0'");
    tree.set_node_value(pi, "version='1.1'");
    let c = tree.create_comment("c1");
    tree.set_node_value(c, "c2");
    tree.append_child(body, pi);
    tree.append_child(body, c);
    let budget = CollectionBudget {
        max_nodes: 1000,
        max_edges: 1000,
        max_payload_bytes: 100_000,
    };
    let _ = tree.collect_unreachable(&[root], budget);
}

#[test]
fn cov_w17_9_storage_gaps_b_2() {
    let mut tree = Tree::parse("<html><body><div id='a'>hello</div></body></html>");
    let frag = tree.create_document_fragment();
    let pi = tree.create_processing_instruction("xml", "version='1.0'");
    let txt = tree.create_text_node("world");
    tree.set_node_value(pi, "updated");
    tree.set_node_value(txt, "updated_txt");
    let _ = tree.storage_stats();
    let _ = frag;
}

#[test]
fn cov_w19_storage_gaps() {
    let mut tree = Tree::parse("<html><body><div id='a'>hello</div></body></html>");
    let frag = tree.create_document_fragment();
    let pi = tree.create_processing_instruction("xml", "version='1.0'");
    let txt = tree.create_text_node("world");
    tree.set_node_value(pi, "updated");
    tree.set_node_value(txt, "updated_txt");
    let _ = tree.storage_stats();
    let _ = frag;
}

#[test]
fn cov_w22_4_storage() {
    let mut tree = crate::rtdom::Tree::parse("<div>hello</div>");
    let frag = tree.create_document_fragment();
    let _ = tree.storage_stats();
    let pi = tree.create_processing_instruction("target", "data");
    tree.append_child(frag, pi);
    tree.set_node_value(pi, "updated");
    let _ = tree.node_value(pi);
}

#[test]
fn cov_w23_serialize_attr_and_dirty_batch_overflow() {
    let mut tree = Tree::parse("<html><body><div id='a' class='c0'>hi</div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    tree.set_attribute(div, "data-x", "a<b>c\u{00A0}d");
    let html = crate::rtdom::serialize::serialize_outer(&tree, div);
    assert!(html.contains("&lt;b&gt;c&nbsp;d"));

    let mut batch = crate::rtdom::mutations::DirtyBatch::default();
    for i in 0..300 {
        let old = format!("c{i}");
        let new = format!("c{}", i + 1);
        batch.record_class_change(div, &old, &new);
    }
    let mut id_batch = crate::rtdom::mutations::DirtyBatch::default();
    for i in 0..300 {
        let old = format!("id{i}");
        let new = format!("id{}", i + 1);
        id_batch.record_id_change(div, &old, &new);
    }
}
