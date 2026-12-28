#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::{DocumentExt, Tree};

#[test]
fn fullscreen_state_detached_top_hits_shadow_host_fallback() {
    let mut tree = Tree::parse("<html><body><div id='a'><span id='b'></span></div></body></html>");
    let a = tree.query_selector("#a").unwrap();
    let b = tree.query_selector("#b").unwrap();
    assert!(tree.set_fullscreen_stack(&[b]));
    // Detach `b` after setting it fullscreen so `parent(b)` is None.
    tree.remove_child(a, b);
    assert!(!tree.is_fullscreen_ancestor(a));
}

#[test]
fn node_ref_query_selector_and_is_descendant_self() {
    let tree = Tree::parse("<html><body><div id='host'><div id='inner'></div></div></body></html>");
    let doc = tree.document();
    let host = doc.query_selector("#host").unwrap();
    let inner = host.query_selector("div").unwrap();
    assert_eq!(inner.handle(), tree.query_selector("#inner").unwrap());

    // `div` matches `host` itself, exercising `is_descendant(self.handle) == false`.
    let all_divs = host.query_selector_all("div");
    assert_eq!(all_divs.len(), 1);
    assert_eq!(all_divs[0].handle(), inner.handle());
}

#[test]
fn utf16_mutations_attributes_split_and_doctype_paths() {
    let mut tree = Tree::parse(
        "<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\" \"http://www.w3.org/TR/html4/strict.dtd\"><html><body><div id='d'>hello</div></body></html>",
    );
    let doc = tree.root();
    let doctype = tree.first_child(doc).unwrap();
    assert_eq!(
        String::from_utf16_lossy(&tree.doctype_public_id_utf16(doctype).unwrap()),
        "-//W3C//DTD HTML 4.01//EN"
    );
    assert_eq!(
        String::from_utf16_lossy(&tree.doctype_system_id_utf16(doctype).unwrap()),
        "http://www.w3.org/TR/html4/strict.dtd"
    );

    let created_dt = tree.create_document_type(
        "svg",
        "-//W3C//DTD SVG 1.1//EN",
        "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd",
    );
    assert_eq!(
        String::from_utf16_lossy(&tree.doctype_name_utf16(created_dt).unwrap()),
        "svg"
    );
    assert_eq!(
        String::from_utf16_lossy(&tree.doctype_public_id_utf16(created_dt).unwrap()),
        "-//W3C//DTD SVG 1.1//EN"
    );
    assert_eq!(
        String::from_utf16_lossy(&tree.doctype_system_id_utf16(created_dt).unwrap()),
        "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"
    );

    let div = tree.query_selector("#d").unwrap();
    // processing_instruction_target_utf16 on parsed node -> None
    assert!(tree.processing_instruction_target_utf16(div).is_none());
    // set_attribute_value_utf16 on non-attribute -> no-op
    tree.set_attribute_value_utf16(div, &[0xD800]);
    // set_attribute_ns_utf16 with namespace = None
    tree.set_attribute_ns_utf16(div, None, "data-u", &[0x0061, 0xD800]);
    assert_eq!(
        tree.get_attribute_utf16(div, "data-u").unwrap(),
        vec![0x0061, 0xD800]
    );

    // set_text_content_utf16 on element
    tree.set_text_content_utf16(div, &[0x0061, 0xD800, 0x0062]);
    let txt = tree.first_child(div).unwrap();
    assert_eq!(
        tree.node_value_utf16(txt).unwrap(),
        vec![0x0061, 0xD800, 0x0062]
    );

    // split_text_utf16 on parented text node
    let tail = tree.split_text_utf16(txt, 2);
    assert_eq!(tree.parent(tail), Some(div));
    assert_eq!(tree.node_value_utf16(txt).unwrap(), vec![0x0061, 0xD800]);
    assert_eq!(tree.node_value_utf16(tail).unwrap(), vec![0x0062]);

    // record_old_units when mutation recording is enabled
    tree.start_recording();
    tree.set_text_content_utf16(txt, &[0x0063]);
    let events = tree.take_mutation_events_utf16();
    assert!(!events.is_empty());
}

#[test]
fn tree_soa_postings_high_classes_attr_chunks_and_cdata_ns() {
    let mut html = String::from("<html><body>");
    for i in 0..80 {
        let cls = format!("c{}", i % 70);
        let id = if i % 8 == 0 {
            format!(" id='id{}'", i / 8)
        } else {
            String::new()
        };
        let attr = if i % 3 == 0 { " data-x='1'" } else { "" };
        let tag = if i % 2 == 0 { "div" } else { "span" };
        html.push_str(&format!("<{tag} class='{cls}'{id}{attr}></{tag}>"));
    }
    html.push_str("</body></html>");

    let mut tree = Tree::parse(&html);
    assert!(!tree.query_selector_all("[data-x]").is_empty());
    assert_eq!(tree.query_selector_all(".c65").len(), 1);
    assert_eq!(tree.query_selector_all("#id5").len(), 1);
    assert_eq!(tree.query_selector_all("span").len(), 40);
    assert!(!tree.query_selector_all("div[data-x]").is_empty());

    let body = tree.query_selector("body").unwrap();
    let cdata = tree.create_cdata_section_utf16(&[0x0063, 0x0064]);
    tree.append_child(body, cdata);
    assert_eq!(tree.node_value(cdata).as_deref(), Some("cd"));

    let custom = tree.create_element_namespace(Some("urn:custom"), "x:item");
    tree.append_child(body, custom);
    tree.set_attribute_ns(
        custom,
        Some("http://www.w3.org/2000/xmlns/"),
        "xmlns:foo",
        "urn:foo",
    );
    tree.set_attribute(custom, "plain", "1");
    tree.remove_attribute_ns(custom, None, "plain");
}

#[test]
fn prepared_selector_soa_chains_and_negation() {
    let mut html = String::from("<html><body><section id='sec'>");
    for i in 0..40 {
        let cls = format!("c{}", i % 70);
        let extra = if i == 35 { " id='target'" } else { "" };
        html.push_str(&format!(
            "<div class='{cls}'{extra}><p class='inner'></p><span></span><b></b></div>"
        ));
    }
    html.push_str("</section></body></html>");

    let tree = Tree::parse(&html);
    // Descendant & sibling chains with span > 32
    assert_eq!(tree.query_selector_all("section #target").len(), 1);
    assert_eq!(tree.query_selector_all("section div.c35").len(), 1);
    assert_eq!(tree.query_selector_all("section p.inner").len(), 40);
    assert_eq!(tree.query_selector_all("p + span ~ b").len(), 40);
    assert_eq!(tree.query_selector_all("div > p:not(.c65)").len(), 40);
    assert_eq!(tree.query_selector_all("div[data-never]").len(), 0);
    assert_eq!(tree.query_selector_all("div[class='c0']").len(), 1);
}
