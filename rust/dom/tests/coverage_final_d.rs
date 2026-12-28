#![allow(clippy::all, clippy::pedantic)]
use nwsapi::{CompiledSelector, Dom, SelectorExtensions, Tree};

#[test]
fn cov_d_tree_and_dom_edges() {
    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div id=\"a\" class=\"c1\"><span>hi</span></div></body></html>",
    );
    let _root = tree.root();
    let div = tree.get_element_by_id("a").unwrap();
    let span = tree.children(div)[0];
    let txt = tree.children(span)[0];

    // doctype_public_id / doctype_system_id / processing_instruction_target on non-matching nodes
    assert_eq!(tree.doctype_public_id(div), None);
    assert_eq!(tree.doctype_system_id(div), None);
    assert_eq!(tree.processing_instruction_target(div), None);

    let dt = tree.create_document_type(
        "html",
        "-//W3C//DTD HTML 4.01//EN",
        "http://www.w3.org/TR/html4/strict.dtd",
    );
    assert_eq!(
        tree.doctype_public_id(dt),
        Some("-//W3C//DTD HTML 4.01//EN")
    );
    assert_eq!(
        tree.doctype_system_id(dt),
        Some("http://www.w3.org/TR/html4/strict.dtd")
    );

    let pi = tree.create_processing_instruction("xml-stylesheet", "href=\"style.css\"");
    assert_eq!(
        tree.processing_instruction_target(pi),
        Some("xml-stylesheet")
    );

    // Other namespace element
    let custom = tree.create_element("ex:widget");
    assert_eq!(tree.local_name(custom), Some("ex:widget"));

    // Attribute node errors
    let attr = tree.create_attribute(None, "data-test", "1");
    assert!(tree.set_attribute_node(txt, attr).is_err());
    assert!(tree.set_attribute_node(div, attr).is_ok());
    assert!(tree.set_attribute_node(div, attr).is_ok()); // same node
    assert!(tree.remove_attribute_node(span, attr).is_err()); // wrong owner
    tree.set_attribute_value(div, "ignored"); // non-attribute

    // remove_child when not a child
    tree.remove_child(span, div);

    // insert_before with reference == Some(child)
    tree.insert_before(div, span, Some(span));

    // after / before / replace_with / replace_children with inclusive ancestor
    tree.after(span, &[div]);
    tree.before(span, &[div]);
    tree.replace_with(span, &[div]);
    tree.replace_children(span, &[div]);
    tree.replace_with(span, &[span]); // nodes.contains(&h)

    // take_template_contents on non-template
    assert_eq!(tree.take_template_contents(div), None);

    // assigned_nodes on non-slot
    assert!(tree.assigned_nodes(div).is_empty());

    // query_selector_all with empty class
    assert!(tree.query_selector_all(".nonexistent-cls").is_empty());
}

#[test]
fn cov_d_extensions_and_cascade_edges() {
    let mut ext = SelectorExtensions::default();
    assert!(ext.register_jquery());
    assert!(!ext.register_jquery()); // duplicate jquery

    assert!(!ext.register_operator("bad", |_, _, _| false));
    assert!(ext.register_operator("!=", |a, b, _| a != b));
    assert!(!ext.register_operator("!=", |a, b, _| a != b)); // duplicate

    // Column combinator ||
    let plan = ext.compile_with_forgiving("col.c || td", false);
    assert!(plan.is_ok());

    // compile_relative error paths
    assert!(ext.compile_relative("div, span").is_ok());
    assert!(ext.compile_relative("div").is_ok());
}

#[test]
fn cov_d_compiled_native_and_utf16_edges() {
    // Build a document with > 63 distinct classes to exercise class_bits_hi in compiled.rs
    let mut html = String::from("<!DOCTYPE html><html><body>");
    for i in 0..70 {
        html.push_str(&format!("<div class=\"cls{i}\"></div>"));
    }
    html.push_str("<p id=\"p1\"><span>a</span><b>b</b></p>");
    html.push_str("</body></html>");

    let tree = Tree::parse(&html);
    let _root = tree.root();
    // Warm up SoA snapshot
    for _ in 0..4 {
        let _ = tree.query_selector_all(".cls65");
        let _ = tree.get_elements_by_tag_name("div");
    }
    assert_eq!(tree.query_selector_all(".cls65").len(), 1);
    assert_eq!(tree.get_elements_by_tag_name("div").len(), 70);

    // Native matcher: absent attribute on hot SoA snapshot, adjacent/general sibling
    let absent_plan = CompiledSelector::parse("[data-never-present]").unwrap();
    assert!(absent_plan.select(&tree, None).is_empty());

    let adj_plan = CompiledSelector::parse("span + b").unwrap();
    assert_eq!(adj_plan.select(&tree, None).len(), 1);

    let gen_plan = CompiledSelector::parse("span ~ b").unwrap();
    assert_eq!(gen_plan.select(&tree, None).len(), 1);

    // UTF-16 query cache
    let dom = Dom::parse(&html);
    let _divs = dom.tree.query_selector_all("div");
    let sel_u16: Vec<u16> = "span".encode_utf16().collect();
    let _ = dom.tree.query_selector_all_units(&sel_u16);
}
