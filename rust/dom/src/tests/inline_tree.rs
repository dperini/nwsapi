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
fn cov_inline_tree_internals_and_mutations() {
    let _ = Namespace::from_id(3);

    let cdata = NewNode::CData("hello".into());
    let _ = cdata.node_type();
    let _ = cdata.namespace();
    let _ = cdata.char_data();

    let mut arena = NodeArena::Sparse(rustc_hash::FxHashMap::default());
    arena.reserve(4);
    let h_dummy = Handle::from_raw(100);
    arena.insert(h_dummy, NewNode::Text("x".into()));
    let _ = arena.get_mut(h_dummy, 0);

    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div id='a' class='b c'><span>1</span></div></body></html>",
    );
    let body = tree.query_selector("body").unwrap();
    let div = tree.query_selector("#a").unwrap();
    let span = tree.query_selector("span").unwrap();

    // Attribute node queries
    let attr = tree.create_attribute(None, "data-x", "");
    tree.set_attribute_value(attr, "val");
    let _ = tree.local_name(attr);
    let _ = tree.namespace_uri(attr);
    let _ = tree.prefix(attr);
    let _ = tree.qualified_name(attr);
    let _ = tree.set_attribute_node(body, attr);
    let _ = tree.set_attribute_node(body, attr);
    let _ = tree.set_attribute_node(attr, attr);
    let _ = tree.remove_attribute_node(div, attr);
    let _ = tree.remove_attribute_node(body, attr);
    tree.set_attribute_value(div, "not-an-attr");

    // New node sibling/child queries
    let new_el = tree.create_element_fast("DIV");
    let new_txt = tree.create_text_node("t");
    let _ = tree.next_sibling(new_el);
    let _ = tree.previous_sibling(new_el);
    let _ = tree.previous_element_sibling(new_el);
    let _ = tree.next_element_sibling(new_el);
    let _ = tree.create_element_namespace(Some(nwsapi_has::engine_constants::MATHML_NS), "math");

    // Doctype / PI negative branches
    let _ = tree.doctype_public_id(new_el);
    let _ = tree.doctype_public_id(div);
    let _ = tree.doctype_system_id(new_el);
    let _ = tree.doctype_system_id(div);
    let _ = tree.processing_instruction_target(div);
    let _ = tree.processing_instruction_target(new_el);

    // Policy & form props
    tree.set_form_property(div, FormProp::Checked, true);

    // SoA Ready paths
    let _ = tree.query_selector_all("div.b");
    tree.set_attribute(div, "DATA-UPPER", "1");
    tree.remove_attribute(div, "data-upper");
    tree.set_attribute(div, "class", "d e");
    tree.remove_attribute(div, "class");

    tree.set_attribute(div, "style", "color:red");
    tree.set_attribute(div, "id", "a2");
    tree.remove_attribute(div, "id");
    tree.set_node_value(new_txt, "t2");
    tree.set_bulk_has_host_policy(None);

    // Mutation recording & child manipulation
    tree.start_recording();
    tree.append_child(div, new_el);
    tree.insert_before(div, new_el, Some(new_el));
    tree.remove_child(body, new_el);
    tree.before(span, &[div]);
    tree.after(span, &[div]);
    tree.replace_with(span, &[div]);
    tree.replace_with(span, &[span]);
    tree.replace_children(span, &[div]);
    tree.append_child(div, attr);
    let _ = tree.insert_adjacent_element(span, "beforeend", div);
    let _ = tree.take_template_contents(div);
    tree.stop_recording();

    // Shadow / slot
    let host = tree.create_element("div");
    let sr = tree.attach_shadow(host);
    let non_slot = tree.create_element("span");
    tree.append_child(sr, non_slot);
    let _ = tree.assigned_nodes(non_slot);
    let light_txt = tree.create_text_node("hi");
    let light_cmt = tree.create_comment("c");
    tree.append_child(host, light_txt);
    tree.append_child(host, light_cmt);
}

#[test]
fn cov_inline_tree_soa_and_postings() {
    let mut tree = Tree::parse("<html><body><div id='x' class='c1'></div></body></html>");
    let _ = tree.query_selector_all("div.c1");
    if let SoaState::Ready { ref snapshot, .. } = tree.qcache.borrow().soa {
        let _ = snapshot.id_posting(0);
        let _ = snapshot.dense_index(Handle::from_raw(9999));
    }
    let _soa_state = SoaState::Cold {
        version: 0,
        queries: 0,
    };

    let _slab = crate::core::Soa::default();
}

#[test]
fn cov_inline_tree_soa_large_classes_tags_and_simd_early_exit() {
    // >63 classes to exercise class_bits_hi and CsrPostings::build_classes high-bit paths
    let classes: String = (0..70)
        .map(|i| format!("c{i}"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut html = format!("<html><body><div class='{classes}'></div>");
    // >255 distinct tag names to exercise tag_id_u32
    for i in 0..260 {
        html.push_str(&format!("<t{i}></t{i}>"));
    }
    // 16 divs for SIMD chunked attr scan early exit
    for i in 0..16 {
        html.push_str(&format!("<div data-k{i}='1'></div>"));
    }
    html.push_str("</body></html>");

    let tree = Tree::parse(&html);
    let _ = tree.query_selector_all(".c65");
    let _ = tree.query_selector_all("t258");
    for i in 0..8 {
        let _ = tree.query_selector(&format!("div[data-k{i}]"));
    }
    let qc = tree.qcache.borrow();
    if let SoaState::Ready { ref snapshot, .. } = qc.soa {
        if let Some(tp) = snapshot.tag_postings.get() {
            let _ = tp.handles_slice(999_999);
        }
    }
}

#[test]
fn cov_inline_tree_ns_attrs_recording_and_slots() {
    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div id='a' class='b'><span>1</span></div></body></html>",
    );
    let div = tree.query_selector("#a").unwrap();
    let span = tree.query_selector("span").unwrap();

    // Namespaced attributes & prefixed attribute lookup
    tree.set_attribute_ns(div, Some("http://example.com/ns"), "p:foo", "1");
    let _ = tree.get_attribute(div, "p:foo");
    tree.for_each_attr(div, |_, _| {});
    tree.remove_attribute_ns(div, Some("http://example.com/ns"), "foo");
    tree.set_attribute(span, "bar", "2");
    tree.remove_attribute_ns(span, Some("http://example.com/ns"), "bar");
    tree.remove_attribute_ns(span, None, "nonexistent");

    // Attached Attr node lifecycle
    let attr = tree.create_attribute(None, "data-k", "v1");
    let _ = tree.set_attribute_node(div, attr);
    tree.set_attribute(div, "data-k", "v2");
    tree.set_attribute_value(attr, "v3");
    tree.remove_attribute(div, "data-k");

    // Recording with id/class/style/text
    tree.start_recording();
    tree.set_attribute(div, "id", "a2");
    tree.remove_attribute(div, "id");
    tree.set_attribute(div, "class", "c2");
    tree.remove_attribute(div, "class");
    tree.set_attribute(div, "style", "color:red");
    let txt = tree.create_text_node("hello");
    tree.append_child(div, txt);
    tree.set_node_value(txt, "world");
    tree.stop_recording();

    // Fragment parsing with `is` and prefixed attr
    let _ = tree.set_inner_html(div, "<div is='x-foo' xlink:href='#'></div>");
}

#[test]
fn cov_inline_tree_soa_mutations_and_shadow() {
    // 8+ consecutive divs with data-all for SIMD emit_slice early exit (L1107)
    let mut html = String::from("<html><body>");
    for _ in 0..10 {
        html.push_str("<div data-all='1'></div>");
    }
    html.push_str("<span id='s1' class='c1'></span></body></html>");

    let mut tree = Tree::parse(&html);
    // Populate SoaState::Ready
    let _ = tree.query_selector("div[data-all]");
    let _ = tree.query_selector("#nonexistent");
    let span = tree.query_selector("#s1").unwrap();

    // Mutate after SoaState::Ready -> Cold (L2189-2194) and uppercase attr (L3534)
    tree.set_attribute(span, "DATA-UPPER", "1");
    tree.remove_attribute(span, "DATA-UPPER");

    // Shadow DOM (L4951, L4955-4956)
    let host = tree.query_selector("div").unwrap();
    let sr = tree.attach_shadow(host);
    let slot = tree.create_element("slot");
    tree.append_child(sr, slot);
    let txt = tree.create_text_node("hello");
    tree.append_child(host, txt);
    let comment = tree.create_comment("c");
    tree.append_child(host, comment);

    // is_new(fresh) without children_ov (L2565)
    let fresh = tree.create_element("section");
    let _ = tree.some_descendant(fresh, |_| true);

    // Dirty batch + style + text
    tree.start_recording();
    tree.set_attribute(span, "style", "display:none");
    tree.set_node_value(txt, "world");
    tree.stop_recording();
}

#[test]
fn cov_inline_tree_extra_branches() {
    let mut tree = Tree::parse("<html><body><div id='a'><span></span></div></body></html>");
    let div = tree.query_selector("#a").unwrap();
    let span = tree.query_selector("span").unwrap();
    let fresh = tree.create_element("p");
    let _ = tree.next_sibling_handle(fresh);
    let _ = tree.previous_sibling(fresh);
    let _ = tree.previous_element_sibling(fresh);
    let _ = tree.next_element_sibling(fresh);
    tree.set_form_property(span, FormProp::Checked, true);
    tree.set_form_property(span, FormProp::Checked, true);
    let sr = tree.attach_shadow(div);
    let c = tree.create_comment("x");
    tree.append_child(div, c);
    let _ = tree.assigned_nodes(div);
    let _ = tree.assigned_slot_in_shadow(c, sr);
}

#[test]
fn cov_w13_inline_tree_remaining_branches() {
    // 1. AttrStorage::Plain remove_ns with Some(ns)
    let mut tree = Tree::parse("<html><body><div a='1'></div></body></html>");
    let div = tree.query_selector("div").unwrap();
    tree.remove_attribute_ns(div, Some("http://example.com"), "a");

    // 2. some_descendant on is_new node
    let new_el = tree.create_element("section");
    let _ = tree.some_descendant(new_el, |_| false);

    // 3. append_child with NodeType::Attribute
    let attr = tree.create_attribute(None, "data-k", "v");
    let body = tree.query_selector("body").unwrap();
    tree.append_child(body, attr);

    // 4. Prefixed attribute in parsed HTML/SVG (xlink:href)
    let svg_tree = Tree::parse("<html><body><svg><a xlink:href='#x'></a></svg></body></html>");
    if let Some(a) = svg_tree.query_selector("a") {
        let _ = svg_tree.get_attribute(a, "xlink:href");
        svg_tree.for_each_attr(a, |_, _| {});
    }

    // 5. Querying >16 elements of same tag to hit tag_postings emit_one / emit_slice early return
    let mut html = String::from("<html><body>");
    for i in 0..20 {
        if i == 10 {
            html.push_str("<div data-hit='1'></div>");
        } else {
            html.push_str("<div></div>");
        }
    }
    html.push_str("</body></html>");
    let big_tree = Tree::parse(&html);
    let _ = big_tree.query_selector("div");
    let _ = big_tree.query_selector("div[data-hit]");

    // 6. >255 distinct tag names to hit set_tag_id(tid >= 255)
    let mut many_tags = String::from("<html><body>");
    for i in 0..265 {
        many_tags.push_str(&format!("<t{i}></t{i}>"));
    }
    many_tags.push_str("</body></html>");
    let mut tag_tree = Tree::parse(&many_tags);
    let _ = tag_tree.query_selector("t260");
    let t0 = tag_tree.query_selector("t0").unwrap();
    tag_tree.set_attribute(t0, "id", "x");

    // 7. >64 distinct classes to hit class_bits_hi
    let mut cls_html = String::from("<html><body><div class='");
    for i in 0..70 {
        if i > 0 {
            cls_html.push(' ');
        }
        cls_html.push_str(&format!("c{i}"));
    }
    cls_html.push_str("'></div></body></html>");
    let cls_tree = Tree::parse(&cls_html);
    let _ = cls_tree.query_selector(".c68");

    // 8. assigned_slot_in_shadow with node not child of host & Text node
    let mut sr_tree = Tree::parse("<html><body><div id='h'></div></body></html>");
    let host = sr_tree.query_selector("#h").unwrap();
    let sr = sr_tree.attach_shadow(host);
    let slot = sr_tree.create_element("slot");
    sr_tree.append_child(sr, slot);
    let outsider = sr_tree.create_element("p");
    let _ = sr_tree.assigned_slot_in_shadow(outsider, sr);
    let txt = sr_tree.create_text_node("hello");
    sr_tree.append_child(host, txt);
    let _ = sr_tree.assigned_slot_in_shadow(txt, sr);
}

#[test]
fn cov_inline_tree_w14_5_clusters() {
    // 1. remove_ns on Plain attrs with Some(ns)
    let mut tree = Tree::parse("<html><body><div id='d' data-a='1'></div></body></html>");
    let d = tree.query_selector("#d").unwrap();
    let _ = tree.remove_attribute_ns(d, Some("http://example.com"), "data-a");

    // 2. new node sibling / child helpers
    let fresh = tree.create_element("span");
    let _ = tree.some_element_child(fresh, |_| true);
    let _ = tree.next_sibling(fresh);
    let _ = tree.previous_sibling(fresh);
    let _ = tree.previous_element_sibling(fresh);
    let _ = tree.next_element_sibling(fresh);

    // 3. attribute node sync / detach / set_attribute_node / set_attribute_value
    let attr = tree.create_attribute(None, "data-k", "v1");
    let _ = tree.set_attribute_node(d, attr);
    tree.set_attribute(d, "data-k", "v2");
    tree.set_attribute_value(attr, "v3");
    let _ = tree.remove_attribute_node(d, attr);

    // 4. >255 distinct tag names -> set_tag_id escape & >64 classes -> build_classes
    let mut big_html = String::from("<html><body>");
    for i in 0..260 {
        big_html.push_str(&format!("<t{i} data-x='{i}'></t{i}>"));
    }
    big_html.push_str("<div id='big' class='");
    for i in 0..70 {
        if i > 0 {
            big_html.push(' ');
        }
        big_html.push_str(&format!("c{i}"));
    }
    big_html.push_str("'></div></body></html>");
    let mut big = Tree::parse(&big_html);
    let _ = big.query_selector("t259");
    let _ = big.query_selector("#big");
    let _ = big.query_selector(".c68");
    let _ = big.query_selector("[data-x]");
    let _ = big.query_selector_all("[data-x]");
    let big_div = big.query_selector("#big").unwrap();
    let _ = big.element_self_bloom(big_div);
    big.set_attribute(big_div, "data-x", "999");
    big.set_attribute(big_div, "data-y", "1");
    big.remove_attribute(big_div, "data-x");
    big.set_attribute(big_div, "class", "c0");

    // 5. insert_nodes skipping Attribute
    let attr2 = big.create_attribute(None, "data-z", "1");
    let _ = big.append_child(big_div, attr2);
}

#[test]
fn tree_coverage_attr_nodes_and_mutations() {
    let mut tree = Tree::parse("<div id='root'><span id='child'>hi</span></div>");
    let root = tree.query_selector("#root").unwrap();
    let child = tree.query_selector("#child").unwrap();

    // Non-attribute node passed to set_attribute_node / remove_attribute_node -> Err("TypeError")
    assert!(tree.set_attribute_node(root, child).is_err());
    assert!(tree.remove_attribute_node(root, child).is_err());

    // Recording id changes via set_attribute_node / remove_attribute_node
    tree.start_recording();
    let id_attr = tree.create_attribute(None, "id", "new-root");
    let _ = tree.set_attribute_node(root, id_attr);
    let _ = tree.remove_attribute_node(root, id_attr);

    // replace_children while recording
    let p = tree.create_element("p");
    tree.replace_children(root, &[p]);
    let _ = tree.take_dirty_batch();

    // patch_ordinary_attr with subtree_self_blooms + SoaState::invalidate (Ready -> Cold -> Cold)
    let _ = tree.query_selector_all("p");
    tree.set_attribute(root, "id", "root2");
    let b = tree.create_element("b");
    let _ = tree.append_child(root, b);
    let i = tree.create_element("i");
    let _ = tree.append_child(root, i);
}

#[test]
fn cov_w16_tree_tag_u32_escape_and_bloom_id() {
    let mut tree = Tree::parse("<div id='root'></div>");
    let root = tree.query_selector("#root").unwrap();
    // Create > 255 distinct tag names to trigger TAG_U8_ESCAPE and tag_id_u32 promotion.
    for idx in 0..270 {
        let tag = format!("x-tag-{idx}");
        let el = tree.create_element(&tag);
        let _ = tree.append_child(root, el);
    }
    let last = tree.query_selector("x-tag-269");
    assert!(last.is_some());

    // Non-empty id attribute in bloom hash path + empty id lookup.
    tree.set_attribute(root, "id", "non-empty-id");
    assert!(tree.query_selector("#non-empty-id").is_some());
    assert!(tree.query_selector("#missing-id").is_none());
}

#[test]
fn cov_w17_tree_gaps() {
    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div id='root' class='a b'><span>1</span></div></body></html>",
    );
    let root = tree.query_selector("#root").unwrap();
    let span = tree.query_selector("span").unwrap();

    // remove_ns on Plain with Some(namespace)
    tree.set_attribute(root, "data-plain", "1");
    tree.remove_attribute_ns(root, Some("http://example.com"), "data-plain");

    // visit_attr_handles early-return via query_selector on >8 elements
    for i in 0..20 {
        let el = tree.create_element("p");
        tree.set_attribute(el, "data-hit", &i.to_string());
        tree.append_child(root, el);
    }
    assert!(tree.query_selector("[data-hit]").is_some());

    // patch_ordinary_attr Ready -> Cold -> Cold
    let _ = tree.query_selector_all("div.a");
    tree.set_attribute(root, "data-x", "1");
    tree.set_attribute(root, "data-x", "2");

    // is_new sibling queries
    let new_el = tree.create_element("b");
    tree.append_child(root, new_el);
    let _ = tree.next_sibling(new_el);
    let _ = tree.previous_sibling(new_el);
    let _ = tree.previous_element_sibling(new_el);
    let _ = tree.next_element_sibling(new_el);

    // remove_child when child is not in parent
    let orphan = tree.create_element("i");
    tree.remove_child(root, orphan);

    // insert_nodes with NodeType::Attribute
    let attr = tree.create_attribute(None, "data-attr-node", "v");
    tree.before(span, &[attr]);

    // set_inner_html empty/non-empty with recording
    let empty_div = tree.create_element("div");
    tree.append_child(root, empty_div);
    tree.start_recording();
    tree.set_inner_html(empty_div, "");
    tree.set_inner_html(empty_div, "<em>hi</em>");
    tree.stop_recording();
}

#[test]
fn cov_w18_visit_attr_handles_early_returns() {
    for pos in 0..8 {
        let mut html = String::from("<div>");
        for i in 0..16 {
            if i == pos {
                html.push_str("<p data-hit=\"1\"></p>");
            } else {
                html.push_str("<p></p>");
            }
        }
        html.push_str("</div>");
        let tree = Tree::parse(&html);
        let _ = tree.soa_snapshot();
        assert!(tree.query_selector("[data-hit]").is_some());
    }

    let mut html9 = String::from("<div>");
    for i in 0..16 {
        if i < 9 {
            html9.push_str("<p data-hit=\"1\"></p>");
        } else {
            html9.push_str("<p></p>");
        }
    }
    html9.push_str("</div>");
    let tree9 = Tree::parse(&html9);
    let _ = tree9.soa_snapshot();
    assert!(tree9.query_selector("[data-hit]").is_some());
}

#[test]
fn cov_w18_slab_csr_snap_and_soa_state() {
    let tree = Tree::parse("<div><span>a</span></div>");
    let snap = tree.soa_snapshot();
    assert!(snap.id_posting(0).is_empty());
    assert!(snap.id_postings_csr().handles_slice(999).is_empty());

    let mut slab = SoaSlab::new_zeroed(2, 2);
    slab.set_tag_id(0, 300);
    slab.set_tag_id(0, 5);

    let mut state = SoaState::Ready {
        version: 1,
        snapshot: snap,
    };
    state.patch_ordinary_attr(1, 2, |_| {});
    assert!(matches!(
        state,
        SoaState::Cold {
            version: 2,
            queries: 0
        }
    ));
    state.patch_ordinary_attr(2, 3, |_| {});
}

#[test]
fn cov_w18_dirty_batch_and_remaining() {
    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div id=\"a\" class=\"c\">hello</div></body></html>",
    );
    let div = tree.query_selector("#a").unwrap();
    let txt = tree.first_child(div).unwrap();

    tree.dirty_batch = Some(Default::default());
    tree.set_attribute(div, "id", "b");
    tree.remove_attribute(div, "id");
    tree.remove_attribute(div, "class");
    tree.set_attribute(div, "style", "color:red");
    tree.set_node_value(txt, "world");
    tree.bump();

    // Attribute node sync/detach/set_attribute_node/set_attribute_value
    let attr = tree.create_attribute(None, "data-n", "1");
    let _ = tree.set_attribute_node(div, attr);
    tree.set_attribute_value(attr, "2");
    tree.set_attribute(div, "data-n", "3");
    tree.remove_attribute(div, "data-n");

    // is_new parent sibling queries
    let p_new = tree.create_element("section");
    let c_new = tree.create_element("span");
    tree.append_child(p_new, c_new);
    let _ = tree.next_sibling(c_new);
    let _ = tree.previous_sibling(c_new);
    let _ = tree.previous_element_sibling(c_new);
    let _ = tree.next_element_sibling(c_new);

    // assigned_nodes on non-slot / non-shadow
    assert!(tree.assigned_nodes(div).is_empty());
}

#[test]
fn cov_inline_tree_w19_5_uncovered() {
    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div id='x' class='c1 c2'><span data-k='1'>a</span><b>b</b></div></body></html>",
    );
    let div = tree.query_selector("#x").unwrap();
    let span = tree.query_selector("span").unwrap();

    // remove_ns on Plain attribute store with namespace == None
    let plain_el = tree.create_element("div");
    tree.set_attribute_ns(plain_el, None, "a", "1");
    tree.remove_attribute_ns(plain_el, None, "a");

    // Dense NodeArena reserve
    let mut dense = NodeArena::Dense(Vec::new());
    dense.reserve(8);

    // Query to warm up SoA/bloom/index state, then patch ordinary & id attrs
    let _ = tree.query_selector_all("div.c1[data-k]");
    tree.set_attribute(span, "data-k", "2");
    tree.set_attribute(span, "data-new", "3");
    tree.remove_attribute_ns(div, None, "id");

    // record_child_list_batch early return when not recording or empty
    tree.record_child_list_batch(div, Vec::new(), Vec::new());

    // some_descendant visiting non-element (text node)
    let mut saw_non_el = false;
    tree.some_descendant(div, |d| {
        if tree.node_type(d) != NodeType::Element {
            saw_non_el = true;
        }
        false
    });
    let _ = saw_non_el;
}

#[test]
fn cov_w20_4_inline_tree() {
    let mut html = String::from("<!doctype html><html><body>");
    for _ in 0..8 {
        html.push_str("<div data-a=\"1\"></div>");
    }
    html.push_str("<div></div>");
    for _ in 0..8 {
        html.push_str("<div data-a=\"1\"></div>");
    }
    for i in 0..8 {
        if i % 2 == 0 {
            html.push_str("<div data-a=\"1\"></div>");
        } else {
            html.push_str("<div></div>");
        }
    }
    html.push_str("</body></html>");
    let mut tree = Tree::parse(&html);
    let snap = tree.soa_snapshot();
    let tcsr = snap.tag_postings_csr();
    let div_tid = snap.tags.get("div").unwrap() as usize;
    assert_eq!(tcsr.common_attr_mask(div_tid), 0);
    let attr_mask = tcsr.abits_slice(div_tid)[0];
    assert_ne!(attr_mask, 0);
    let mut count = 0usize;
    tcsr.visit_attr_handles(div_tid, attr_mask, &mut |_| false, &mut |slice| {
        count += slice.len();
        true
    });
    assert!(count > 0);
    for stop_at in 0..8usize {
        let mut i = 0usize;
        tcsr.visit_attr_handles(
            div_tid,
            attr_mask,
            &mut |_| {
                let stop = i == stop_at;
                i += 1;
                stop
            },
            &mut |_| false,
        );
    }

    // patch_ordinary_attr Ready -> Cold (L2180-2183)
    let div = tree.query_selector("div").unwrap();
    drop(snap);
    tree.version += 1;
    tree.set_attribute(div, "data-a", "2");
}

#[test]
fn cov_w20_5_inline_tree() {
    // Sibling traversal on parsed nodes (prev/next_element_sibling skipping text, previous_sibling)
    let mut tree =
        Tree::parse("<!doctype html><html><body><p id='a'></p>txt<p id='b'></p></body></html>");
    let a = tree.get_element_by_id("a").unwrap();
    let b = tree.get_element_by_id("b").unwrap();
    assert_eq!(tree.previous_element_sibling(b), Some(a));
    assert_eq!(tree.previous_element_sibling(a), None);
    assert!(tree.previous_sibling(b).is_some());
    assert_eq!(tree.previous_sibling(a), None);

    // Sibling traversal with children_ov (append_child materializes children_ov)
    let body = tree.query_selector("body").unwrap();
    let c = tree.create_element("span");
    tree.append_child(body, c);
    assert_eq!(tree.previous_element_sibling(c), Some(b));
    assert_eq!(tree.next_element_sibling(b), Some(c));

    // Sibling traversal on new detached nodes
    let new_p = tree.create_element("div");
    assert_eq!(tree.previous_sibling(new_p), None);
    assert_eq!(tree.previous_element_sibling(new_p), None);
    assert_eq!(tree.next_element_sibling(new_p), None);

    // set_attribute_node / remove_attribute_node / set_attribute_value
    let attr1 = tree.create_attribute(None, "data-k", "");
    tree.set_attribute_value(attr1, "v1");
    assert_eq!(tree.set_attribute_node(new_p, attr1), Ok(None));
    // Re-setting same attribute node on same owner
    assert_eq!(tree.set_attribute_node(new_p, attr1), Ok(Some(attr1)));
    // Updating owned attribute value
    tree.set_attribute_value(attr1, "v2");
    // InUseAttributeError on another element
    assert_eq!(
        tree.set_attribute_node(a, attr1),
        Err("InUseAttributeError")
    );
    // Replacing existing attribute node with a new one (detach_attribute_node)
    let attr2 = tree.create_attribute(None, "data-k", "");
    tree.set_attribute_value(attr2, "v3");
    assert_eq!(tree.set_attribute_node(new_p, attr2), Ok(Some(attr1)));
    // Error cases
    let txt = tree.create_text_node("hello");
    assert_eq!(tree.set_attribute_node(txt, attr1), Err("TypeError"));
    assert_eq!(tree.set_attribute_node(new_p, txt), Err("TypeError"));
    assert_eq!(tree.remove_attribute_node(a, attr2), Err("NotFoundError"));
    assert_eq!(tree.remove_attribute_node(new_p, attr2), Ok(attr2));
    tree.set_attribute_value(txt, "ignored");

    // bump_ordinary_attribute while SoaState::Ready (class, id, uppercase attr, remove_attribute)
    let mut t2 = Tree::parse("<!doctype html><html><body><div id='p' class='c1' data-x='1'><span></span></div></body></html>");
    let _snap = t2.soa_snapshot();
    drop(_snap);
    let p = t2.get_element_by_id("p").unwrap();
    t2.set_attribute(p, "class", "c2 c3");
    t2.set_attribute(p, "id", "p2");
    t2.set_attribute(p, "DATA-X", "2");
    t2.remove_attribute(p, "data-x");
}

#[test]
fn cov_w21_inline_tree_soa_invalidate() {
    let mut tree =
        Tree::parse("<!doctype html><html><body><div id='a'><span>1</span></div></body></html>");
    let _snap = tree.soa_snapshot();
    drop(_snap);
    let div = tree.get_element_by_id("a").unwrap();
    let p = tree.create_element("p");
    // Mutating tree structure while SoaState::Ready -> Cold (L2180-2183)
    tree.append_child(div, p);
}

#[test]
fn cov_w22_3_tree() {
    let mut tree = Tree::parse(
        "<html><body><div id='d'></div><svg><a xlink:href='#x'></a></svg></body></html>",
    );
    let div = tree.get_element_by_id("d").unwrap();
    let new_el = tree.create_element("span");
    tree.append_child(div, new_el);
    assert!(tree.next_sibling(new_el).is_none());
    assert!(tree.previous_sibling(new_el).is_none());
    assert!(tree.next_element_sibling(new_el).is_none());
    assert!(tree.previous_element_sibling(new_el).is_none());

    tree.set_attribute_ns(new_el, Some("urn:test"), "k", "v");
    tree.remove_attribute_ns(new_el, None, "k");

    let svg_a = tree.query_selector("a").unwrap();
    // clone_subtree removed; svg_a already tested above
}

#[test]
fn cov_w23_3_tree() {
    let mut tree = Tree::parse("<html><body><div id='a' class='b'></div></body></html>");
    let _ = tree.soa_snapshot();
    tree.qcache
        .borrow_mut()
        .soa
        .patch_ordinary_attr(999_999, 1_000_000, |_| {});
    let div = tree.get_element_by_id("a").unwrap();
    tree.remove_attribute_ns(div, Some("urn:test"), "class");
}
