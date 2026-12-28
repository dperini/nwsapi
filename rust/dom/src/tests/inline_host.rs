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

fn u16_vec(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn push_u16(s: &str, units: &mut Vec<u16>) -> (u32, u32) {
    let off = units.len() as u32;
    units.extend(s.encode_utf16());
    (off, (units.len() as u32) - off)
}

#[test]
fn cov_inline_host_compile_and_regex_helpers() {
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let div_sel = u16_vec("div");
    let bad_sel = u16_vec("div:nonexistent-pseudo");
    let jq_bad = u16_vec("div[");

    let _ = CompiledSelector::parse_host_units_with_options(&bad_sel, true, false);
    let _ = CompiledSelector::parse_host_units_with_options(&bad_sel, false, false);
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some("x!?;"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_options(&jq_bad, true, false);
    let _ = tree.compile_host_selector_units_with_options(&bad_sel, false, false);
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some("x!?;"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some("x!Z"),
        false,
        None,
    );
    let _ = hex_word(b"12");
}

#[test]
fn cov_inline_host_snapshot_methods_and_batches() {
    let mut snap = HostSnapshot::default();
    let doc = snap.push(None, None, None, false, true, false).unwrap();
    let html = snap
        .push(
            Some(doc),
            Some("html"),
            Some("http://www.w3.org/1999/xhtml"),
            false,
            false,
            false,
        )
        .unwrap();
    let body = snap
        .push(
            Some(html),
            Some("body"),
            Some("http://www.w3.org/1999/xhtml"),
            true,
            false,
            false,
        )
        .unwrap();
    let div = snap
        .push(
            Some(body),
            Some("div"),
            Some("http://www.w3.org/1999/xhtml"),
            false,
            false,
            false,
        )
        .unwrap();
    let svg = snap
        .push(
            Some(body),
            Some("svg"),
            Some("http://www.w3.org/2000/svg"),
            false,
            false,
            false,
        )
        .unwrap();

    // Invalid push branches
    let _ = snap.push(None, None, None, false, false, false);
    let _ = snap.push(None, None, None, false, false, true);
    let _ = snap.push(Some(999), Some("p"), None, false, false, false);

    // Non-element (doc) rejections
    let _ = snap.set_attribute(doc, None, &u16_vec("id"), &[]);
    let _ = snap.set_form_property(doc, super::super::FormProp::Checked, true);
    let _ = snap.set_has_child(doc, true);
    let _ = snap.set_selector_state(doc, super::super::SelectorState::Target, true);
    let _ = snap.set_host_states(doc, &[]);
    let _ = snap.set_directionality(doc, "ltr");
    let _ = snap.set_custom_element_defined(doc, true);

    // Element branches
    let _ = snap.set_directionality(div, "ltr");
    let _ = snap.set_directionality(div, "invalid");
    let _ = snap.set_has_child(div, true);
    let _ = snap.set_custom_element_defined(svg, true);
    let _ = snap.set_custom_element_defined(div, false);

    // query_into & traverse
    let plan = CompiledSelector::parse("div").unwrap();
    let mut out = Vec::new();
    let _ = snap.query_into("match", &plan, div, &mut out);
    let _ = snap.query_into("closest", &plan, div, &mut out);
    let _ = snap.query_into("first", &plan, doc, &mut out);
    let _ = snap.query_into("bogus", &plan, doc, &mut out);
    let _ = snap.traverse("down", doc, None, None);
    let _ = snap.traverse("bogus", doc, Some(&plan), None);
    let _ = snap.traverse("up", div, None, None);

    // Flat batch with duplicate id/class + non-ASCII BMP
    let mut units = Vec::new();
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id1, l_id1) = push_u16("a\u{00e9}", &mut units);
    let (v_id2, l_id2) = push_u16("b", &mut units);
    let (n_cls, l_cls) = push_u16("class", &mut units);
    let (v_cls1, l_cls1) = push_u16("c1", &mut units);
    let (v_cls2, l_cls2) = push_u16("c2", &mut units);
    let attr_meta = [
        div,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id1,
        l_id1,
        div,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id2,
        l_id2,
        div,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls1,
        l_cls1,
        div,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls2,
        l_cls2,
    ];
    let mut flags = vec![0u32; snap.node_count() as usize];
    flags[div as usize] = (1 << 8) | (1 << 12) | (1 << 13);
    let _ = snap.push_attrs_and_flags_flat_batch(&attr_meta, &units, &flags);

    // Flag failure branches on non-element row 0
    for bit in [0, 2, 4, 6, 8, 10, 12] {
        let mut bad_flags = vec![0u32; snap.node_count() as usize];
        bad_flags[doc as usize] = 1 << bit;
        let _ = snap.push_attrs_and_flags_flat_batch(&[], &units, &bad_flags);
    }

    // Out-of-order / invalid flat batch
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[
            div,
            u32::MAX,
            0,
            n_id,
            l_id,
            v_id1,
            l_id1,
            body,
            u32::MAX,
            0,
            n_id,
            l_id,
            v_id2,
            l_id2,
        ],
        &units,
        &[],
    );
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[doc, u32::MAX, 0, n_id, l_id, v_id1, l_id1],
        &units,
        &[],
    );
}

#[test]
fn cov_inline_host_batch_and_query_edge_cases() {
    let mut snap = HostSnapshot::default();
    // index 0 with tag & no parent -> ensure_fragment
    let _ = snap.push(None, Some("div"), None, false, false, false);

    let mut snap2 = HostSnapshot::default();
    // index 0 with no tag & no parent -> ensure_fragment
    let _ = snap2.push(None, None, None, false, false, false);

    // push_inner with text child
    let mut batch_snap = HostSnapshot::default();
    let _ = batch_snap.push(None, Some("div"), None, true, false, false);
    let _ = batch_snap.push(Some(0), Some("span"), None, false, false, false);

    // Flat batch on parsed/direct SoA elements with duplicate id & class
    let mut units = Vec::new();
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id1, l_id1) = push_u16("i1", &mut units);
    let (v_id2, l_id2) = push_u16("i2", &mut units);
    let (n_cls, l_cls) = push_u16("class", &mut units);
    let (v_cls1, l_cls1) = push_u16("c1", &mut units);
    let (v_cls2, l_cls2) = push_u16("c2", &mut units);
    let attr_meta = [
        0u32,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id1,
        l_id1,
        0,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id2,
        l_id2,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls1,
        l_cls1,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls2,
        l_cls2,
    ];
    let _ = batch_snap.push_attrs_and_flags_flat_batch(&attr_meta, &units, &[]);

    // Invalid flat batch cases
    let _ = batch_snap.push_attrs_and_flags_flat_batch(&[0, 123, 0, 0, 0, 0, 0], &units, &[]);
    let _ =
        batch_snap.push_attrs_and_flags_flat_batch(&[999, u32::MAX, 0, 0, 0, 0, 0], &units, &[]);
    let _ =
        batch_snap.push_attrs_and_flags_flat_batch(&[0, u32::MAX, 0, 999, 1, 0, 0], &units, &[]);
    let _ = batch_snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, n_id, l_id, 999, 1],
        &units,
        &[],
    );

    // query_into miss branches
    let plan_p = CompiledSelector::parse("p").unwrap();
    let mut out = Vec::new();
    let _ = batch_snap.query_into("match", &plan_p, 0, &mut out);
    let _ = batch_snap.query_into("closest", &plan_p, 0, &mut out);
    let _ = batch_snap.query_into("first", &plan_p, 0, &mut out);

    // Pseudo-element selector compilation
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let before_sel = u16_vec("div::before");
    let _ = CompiledSelector::parse_host_units_with_options(&before_sel, false, false);
    let _ = tree.compile_host_selector_units_with_options(&before_sel, false, false);
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &before_sel,
        false,
        false,
        Some(""),
        false,
        None,
    );
}

#[test]
fn cov_inline_host_direct_soa_and_grammar() {
    let mut snap = HostSnapshot::default();
    let _ = snap.push(None, Some("div"), None, false, false, false);
    let _ = snap.push(Some(0), Some("span"), None, false, false, false);

    // Flat batch with duplicate id, duplicate class, and non-ASCII BMP char
    let mut units = Vec::new();
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id1, l_id1) = push_u16("i1", &mut units);
    let (v_id2, l_id2) = push_u16("i2", &mut units);
    let (n_cls, l_cls) = push_u16("class", &mut units);
    let (v_cls1, l_cls1) = push_u16("c1", &mut units);
    let (v_cls2, l_cls2) = push_u16("c\u{00e9}", &mut units);
    let attr_meta = [
        0u32,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id1,
        l_id1,
        0,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id2,
        l_id2,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls1,
        l_cls1,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls2,
        l_cls2,
    ];
    let _ = snap.push_attrs_and_flags_flat_batch(&attr_meta, &units, &[]);

    // Unsorted row in flat batch (L3589) & colon in name (L3615)
    let (n_colon, l_colon) = push_u16("x:y", &mut units);
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[
            1,
            u32::MAX,
            0,
            n_id,
            l_id,
            v_id1,
            l_id1,
            0,
            u32::MAX,
            0,
            n_id,
            l_id,
            v_id1,
            l_id1,
        ],
        &units,
        &[],
    );
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, n_colon, l_colon, v_id1, l_id1],
        &units,
        &[],
    );

    // Pseudo-element with jquery_enabled=true (L473-478) & :nth-last-of-type (L1780)
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let before_sel = u16_vec("div::before");
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &before_sel,
        true,
        false,
        None,
        false,
        None,
    );
    let _ = tree.compile_host_selector_units(&u16_vec("div:nth-last-of-type(2n+1)"));
}

#[test]
fn cov_inline_host_extra_branches() {
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let div_sel = u16_vec("div");
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some(""),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some(""),
        false,
        None,
    );
    let _ = CompiledSelector::parse_host_units_with_options(&u16_vec("div::before"), false, false);
}

#[test]
fn cov_w13_inline_host_remaining_branches() {
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let div_sel = u16_vec("div");
    let pseudo_sel = u16_vec("div::before");

    // Pseudo-element in compile_host_selector_units_with_operator_grammar
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &pseudo_sel,
        true,
        false,
        None,
        false,
        None,
    );
    // Invalid operator grammar in both parse and compile
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some("O!?"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &div_sel,
        false,
        false,
        Some("O!?"),
        false,
        None,
    );
}

#[test]
fn cov_w14_inline_host_targeted() {
    let mut snap = HostSnapshot::default();
    let _ = snap.push(None, Some("div"), None, false, false, false);
    let mut units = Vec::new();
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id1, l_id1) = push_u16("a", &mut units);
    let (v_id2, l_id2) = push_u16("b", &mut units);
    let (n_cls, l_cls) = push_u16("class", &mut units);
    let (v_cls1, l_cls1) = push_u16("c1", &mut units);
    let (v_cls2, l_cls2) = push_u16("c2", &mut units);
    let attr_meta = [
        0u32,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id1,
        l_id1,
        0,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id2,
        l_id2,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls1,
        l_cls1,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls2,
        l_cls2,
    ];
    let _ = snap.push_attrs_and_flags_flat_batch(&attr_meta, &units, &[]);
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[0u32, u32::MAX, 0, 9999, 1, v_id1, l_id1],
        &units,
        &[],
    );
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[0u32, u32::MAX, 0, n_id, l_id, 9999, 1],
        &units,
        &[],
    );

    let tree = Tree::parse("<html><body><div></div></body></html>");
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u16_vec("div::before"),
        true,
        false,
        None,
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u16_vec("div"),
        false,
        false,
        Some("O!?"),
        false,
        None,
    );
}

#[test]
fn cov_w15_inline_host_extensions_and_batch_update() {
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let ext = super::super::SelectorExtensions::default();
    let _ = tree.compile_host_selector_units_with_extensions(&u16_vec("div::before"), &ext, false);
    let _ =
        tree.compile_host_selector_units_with_extensions(&u16_vec("div:nonexistent"), &ext, true);

    let mut snap = HostSnapshot::default();
    let doc = snap.push(None, None, None, false, true, false).unwrap();
    let div = snap
        .push(Some(doc), Some("div"), None, false, false, false)
        .unwrap();
    let mut units = Vec::new();
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id1, l_id1) = push_u16("a", &mut units);
    let (v_id2, l_id2) = push_u16("b", &mut units);
    let (n_cls, l_cls) = push_u16("class", &mut units);
    let (v_cls1, l_cls1) = push_u16("c1", &mut units);
    let (v_cls2, l_cls2) = push_u16("c2", &mut units);
    let (n_u, l_u) = push_u16("data-u", &mut units);
    let (v_u, l_u_val) = push_u16("é中", &mut units);
    let attr_meta = [
        div,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id1,
        l_id1,
        div,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id2,
        l_id2,
        div,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls1,
        l_cls1,
        div,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls2,
        l_cls2,
        div,
        u32::MAX,
        0,
        n_u,
        l_u,
        v_u,
        l_u_val,
    ];
    assert!(snap.push_attrs_and_flags_flat_batch(&attr_meta, &units, &[]));
    assert!(snap.traverse("unknown", div, None, None).is_none());
    assert!(snap.traverse("up", doc, None, Some(0)).is_none());
}

#[test]
fn cov_w16_host_pseudo_element_and_invalid_row() {
    let tree = Tree::parse("<html><body><div id='a' class='b'></div></body></html>");
    let ext = super::super::SelectorExtensions::default();
    let _ = tree.compile_host_selector_units_with_extensions(&u16_vec("div::after"), &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(&u16_vec("div:lang(en)"), &ext, false);

    let mut snap = HostSnapshot::default();
    let doc = snap.push(None, None, None, false, true, false).unwrap();
    let div = snap
        .push(Some(doc), Some("div"), None, false, false, false)
        .unwrap();
    let compiled = tree
        .compile_host_selector_units(&u16_vec("div"))
        .expect("div should compile");
    let _ = compiled;
    let _ = snap.traverse("up", div, None, None);
}

#[test]
fn cov_w17_operator_grammar_and_pseudo_element_edges() {
    let long_suffix = "a".repeat(513);
    let long_spec = format!("R=0^a:$ {long_suffix};").replace(' ', "");
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u16_vec("div"),
        false,
        false,
        None,
        false,
        Some(&long_spec),
    );

    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u16_vec("div"),
        false,
        false,
        None,
        false,
        Some("R=0^a:?b;"),
    );

    let _ = CompiledSelector::parse_host_units_with_options(&u16_vec("div:lang(en)"), false, true);
    assert!(
        CompiledSelector::parse_host_units_with_options(&u16_vec("div::before"), false, true,)
            .is_some()
    );

    let tree = Tree::parse("<html><body><div></div></body></html>");
    let ext = super::super::SelectorExtensions::default();
    let _ = tree.compile_host_selector_units_with_extensions(&u16_vec("div:lang(en)"), &ext, true);
    assert!(tree
        .compile_host_selector_units_with_extensions(&u16_vec("div::before"), &ext, true)
        .is_some());
    let _ = tree.compile_host_selector_units_with_options(&u16_vec("div:lang(en)"), false, true);
    assert!(tree
        .compile_host_selector_units_with_options(&u16_vec("div::before"), false, true)
        .is_some());
}

#[test]
fn cov_w18_operator_grammar_duplicates_and_errors() {
    let div_sel = u16_vec("div");
    for spec in ["Ffoo;Ffoo;", "C>;C>;", "R=0^a:$b;R=0^c:$d;", "R=0^a:?b;"] {
        let _ = CompiledSelector::parse_host_units_with_operator_grammar(
            &div_sel,
            false,
            false,
            None,
            false,
            Some(spec),
        );
    }

    let tree = Tree::parse("<html><body><div></div></body></html>");
    for spec in ["Ffoo;Ffoo;", "R=0^a:$b;R=0^c:$d;", "R=0^a:?b;", "O?;O?;"] {
        let _ = tree.compile_host_selector_units_with_operator_grammar(
            &div_sel,
            false,
            false,
            None,
            false,
            Some(spec),
        );
    }
}

#[test]
fn cov_w18_flat_batch_bmp_bounds_and_soa_tags() {
    let mut snap = HostSnapshot::default();
    let _ = snap.push(None, Some("div"), None, false, false, false);

    // Non-ASCII BMP char 'é' (0x00E9) + duplicate id/class updates
    let mut units = Vec::new();
    let (n_bmp, l_bmp) = push_u16("data-é", &mut units);
    let (v_bmp, lv_bmp) = push_u16("café", &mut units);
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id1, l_id1) = push_u16("a", &mut units);
    let (v_id2, l_id2) = push_u16("b", &mut units);
    let (n_cls, l_cls) = push_u16("class", &mut units);
    let (v_cls1, l_cls1) = push_u16("c1", &mut units);
    let (v_cls2, l_cls2) = push_u16("c2", &mut units);
    let valid_meta = [
        0u32,
        u32::MAX,
        0,
        n_bmp,
        l_bmp,
        v_bmp,
        lv_bmp,
        0,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id1,
        l_id1,
        0,
        u32::MAX,
        0,
        n_id,
        l_id,
        v_id2,
        l_id2,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls1,
        l_cls1,
        0,
        u32::MAX,
        0,
        n_cls,
        l_cls,
        v_cls2,
        l_cls2,
    ];
    assert!(snap.push_attrs_and_flags_flat_batch(&valid_meta, &units, &[]));

    // Out-of-bounds name slice, out-of-bounds val slice
    assert!(!snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, 9999, 1, v_bmp, lv_bmp],
        &units,
        &[],
    ));
    assert!(!snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, n_bmp, l_bmp, 9999, 1],
        &units,
        &[],
    ));

    // ':' in attr name and 0xD800 surrogate in attr name / val
    let (n_colon, l_colon) = push_u16("a:b", &mut units);
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, n_colon, l_colon, v_bmp, lv_bmp],
        &units,
        &[],
    );
    let sur_off = units.len() as u32;
    units.push(0xD800);
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, sur_off, 1, v_bmp, lv_bmp],
        &units,
        &[],
    );
    let _ = snap.push_attrs_and_flags_flat_batch(
        &[0, u32::MAX, 0, n_bmp, l_bmp, sur_off, 1],
        &units,
        &[],
    );

    // > 65 distinct tag names in try_build_direct_soa_batch
    let mut tag_strings = String::new();
    let mut node_meta = Vec::new();
    for i in 0..66u32 {
        let tag = format!("t{i}");
        let off = tag_strings.len() as u32;
        tag_strings.push_str(&tag);
        let len = tag.len() as u32;
        let parent = if i == 0 { u32::MAX } else { 0 };
        node_meta.extend_from_slice(&[parent, off, len, u32::MAX, 0, 0]);
    }
    let mut soa_snap = HostSnapshot::default();
    let _ = soa_snap.push_nodes_flat_batch(&node_meta, &tag_strings);
}

#[test]
fn cov_inline_host_w19_5_uncovered() {
    let tree = Tree::parse("<html><body><div id='a' class='b'></div></body></html>");
    let div_sel = u16_vec("div");
    let before_sel = u16_vec("div::before");
    let bad_pseudo_before = u16_vec("div:nonexistent-pseudo::before");
    let scope_lang_before = u16_vec(":scope:lang(en)::before");

    // Duplicate flag/operator registrations & invalid regex/operator grammar
    for grammar in [
        "f?div;f?span;",
        "o!div;o!span;",
        "r:x;",
        "r:$a;r:$b;",
        "o#a;",
    ] {
        let _ = CompiledSelector::parse_host_units_with_operator_grammar(
            &div_sel,
            false,
            false,
            Some(grammar),
            false,
            None,
        );
        let _ = tree.compile_host_selector_units_with_operator_grammar(
            &div_sel,
            false,
            false,
            Some(grammar),
            false,
            None,
        );
    }

    // Pseudo-element & extension compilation paths
    let ext = super::super::SelectorExtensions::default();
    let _ = tree.compile_host_selector_units_with_extensions(&before_sel, &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(&bad_pseudo_before, &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(&scope_lang_before, &ext, false);
    let _ = CompiledSelector::parse_host_units_with_options(&before_sel, false, true);
    let _ = tree.compile_host_selector_units_with_options(&before_sel, false, true);

    // Regex decoding & matching edge cases
    let _ = decode_regex_tokens(br"\xZZ");
    if let Some(toks) = decode_regex_tokens(b"[a-z]?[a-z]+") {
        let hay = u16_vec("XA");
        let _ = regex_tokens_match(&hay, &toks, false, false, true);
    }

    // HostSnapshot: fragment reuse and query_into with missing context
    let mut snap = HostSnapshot::default();
    let _ = snap.ensure_fragment();
    let _ = snap.ensure_fragment();

    let mut out = Vec::new();
    if let Some(plan) = CompiledSelector::parse_host_units_with_options(&div_sel, false, false) {
        assert!(!snap.query_into("select", &plan, 9999, &mut out));
    }
}

#[test]
fn cov_w20_4_inline_host() {
    let mk_snap = |xml_after: bool| {
        let mut s = HostSnapshot::default();
        s.tree.host_document = Some(HostDocumentKind::Html);
        let tags = "HTMLdivspan";
        let meta = [
            u32::MAX,
            0,
            0,
            0,
            0,
            2,
            0,
            0,
            4,
            0,
            0,
            0,
            1,
            4,
            3,
            0,
            0,
            1,
            2,
            7,
            4,
            0,
            0,
            0,
        ];
        assert_eq!(s.push_nodes_flat_batch(&meta, tags), 4);
        if xml_after {
            s.tree.host_document = Some(HostDocumentKind::Xml);
        }
        s
    };
    let units: Vec<u16> = "ID\u{00E9}val1val2a:b"
        .encode_utf16()
        .chain([0xD800])
        .collect();
    // Guard failures on fresh batch snapshots
    let _ = mk_snap(false).push_attrs_and_flags_flat_batch(
        &[2, u32::MAX, 0, 0, 2, 3, 4, 1, u32::MAX, 0, 0, 2, 3, 4],
        &units,
        &[],
    );
    let _ = mk_snap(false).push_attrs_and_flags_flat_batch(&[1, 0, 0, 0, 2, 3, 4], &units, &[]);
    let _ =
        mk_snap(false).push_attrs_and_flags_flat_batch(&[99, u32::MAX, 0, 0, 2, 3, 4], &units, &[]);
    let _ =
        mk_snap(false).push_attrs_and_flags_flat_batch(&[0, u32::MAX, 0, 0, 2, 3, 4], &units, &[]);
    let _ =
        mk_snap(false).push_attrs_and_flags_flat_batch(&[1, u32::MAX, 0, 99, 2, 3, 4], &units, &[]);
    let _ =
        mk_snap(false).push_attrs_and_flags_flat_batch(&[1, u32::MAX, 0, 0, 2, 99, 4], &units, &[]);
    let _ =
        mk_snap(false).push_attrs_and_flags_flat_batch(&[1, u32::MAX, 0, 11, 3, 3, 4], &units, &[]);
    let sur_off = (units.len() - 1) as u32;
    let _ = mk_snap(false).push_attrs_and_flags_flat_batch(
        &[1, u32::MAX, 0, sur_off, 1, 3, 4],
        &units,
        &[],
    );
    let _ = mk_snap(false).push_attrs_and_flags_flat_batch(
        &[1, u32::MAX, 0, 0, 2, sur_off, 1],
        &units,
        &[],
    );
    // Valid batch on HTML & XML with uppercase ASCII + non-ASCII BMP, duplicate id/class, multiple rows
    let ok_units: Vec<u16> = "IDClass\u{00E9}v1v2c1c2".encode_utf16().collect();
    let ok_chunks = [
        1,
        u32::MAX,
        0,
        0,
        2,
        8,
        2,
        1,
        u32::MAX,
        0,
        0,
        2,
        10,
        2,
        1,
        u32::MAX,
        0,
        2,
        5,
        12,
        2,
        1,
        u32::MAX,
        0,
        2,
        5,
        14,
        2,
        2,
        u32::MAX,
        0,
        7,
        1,
        8,
        2,
        3,
        u32::MAX,
        0,
        0,
        2,
        8,
        2,
    ];
    let mut s_html = mk_snap(false);
    assert!(s_html.push_attrs_and_flags_flat_batch(&ok_chunks, &ok_units, &[]));
    assert!(s_html.tree.is_unmutated_attrs());
    assert!(mk_snap(true).push_attrs_and_flags_flat_batch(&ok_chunks, &ok_units, &[]));

    // host.rs:L473-478
    let tree = Tree::parse("<html><body><div></div></body></html>");
    let ext = super::super::SelectorExtensions::default();
    let before = u16_vec("div::before");
    let hover = u16_vec(":hover");
    let unknown = u16_vec(":unknown-pseudo");
    let _ = tree.compile_host_selector_units_with_extensions(&before, &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(&before, &ext, true);
    let _ = tree.compile_host_selector_units_with_extensions(&hover, &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(&unknown, &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(&unknown, &ext, true);
}

#[test]
fn cov_w20_5_inline_host() {
    // host.rs:L71-145 extension spec parsing (:S, :F, CI, =G, invalid)
    let div = u16_vec("div");
    for spec in [
        ":Smyflag;",
        ":Fmyother;",
        "~CI",
        "~=G0^foo:$bar;",
        "~=G1-a:-b;",
        "XXbad",
        "~=G0^short",
    ] {
        let _ = super::CompiledSelector::parse_host_units_with_operator_grammar(
            &div,
            false,
            false,
            Some(spec),
            false,
            None,
        );
    }
}

#[test]
fn cov_w21_inline_host_extensions_and_regex() {
    let tree = Tree::parse("<html><body><div id='a' class='b'></div></body></html>");
    let div = u16_vec("div");

    // Duplicate flag, invalid regex op, duplicate regex op, invalid op char
    for spec in [
        ":Fdup;:Fdup;",
        "~=G0^a:x;",
        "~=G0^foo:$bar;~=G0^foo:$baz;",
        "~=Xfoo;",
    ] {
        let _ = CompiledSelector::parse_host_units_with_operator_grammar(
            &div,
            false,
            false,
            Some(spec),
            false,
            None,
        );
        let _ = tree.compile_host_selector_units_with_operator_grammar(
            &div,
            false,
            false,
            Some(spec),
            false,
            None,
        );
    }

    // :scope with allow_scope=false (L1775, L217, L527)
    let scope_sel = u16_vec(":scope");
    let _ = CompiledSelector::parse_host_units_with_options(&scope_sel, false, false);
    let _ = tree.compile_host_selector_units_with_options(&scope_sel, false, false);

    // Regex matching: unanchored, ZeroOrOne/One, case-insensitive lowercase haystack (L768, L782, L870)
    if let Some(toks) = decode_regex_tokens(b"[a-z]?[a-z]") {
        let hay = u16_vec("ab");
        let _ = regex_tokens_match(&hay, &toks, false, false, true);
    }

    // parse_host_units_with_options with pseudo-element
    let pseudo_sel = u16_vec("div::before");
    let _ = CompiledSelector::parse_host_units_with_options(&pseudo_sel, false, false);
    let _ = CompiledSelector::parse_host_units_with_options(&pseudo_sel, false, true);
}

#[test]
fn cov_inline_host_final_branches() {
    let tree = Tree::parse("<!doctype html><html><body><div></div></body></html>");
    let ext = crate::SelectorExtensions::default();
    let _ = tree.compile_host_selector_units_with_extensions(&u16_vec("div:bogus"), &ext, true);
    let _ = tree.compile_host_selector_units_with_extensions(&u16_vec("div::before"), &ext, false);
    let _ = tree.compile_host_selector_units_with_extensions(
        &u16_vec("div:nth-child(100000)::before"),
        &ext,
        false,
    );

    // Pre-populated buf.attr_names in try_push_attrs_direct_soa (L3624)
    let mut snap = HostSnapshot::default();
    let doc = snap.push(None, None, None, false, true, false).unwrap();
    let div = snap
        .push(
            Some(doc),
            Some("div"),
            Some("http://www.w3.org/1999/xhtml"),
            false,
            false,
            false,
        )
        .unwrap();
    let _ = snap.tree.buf.attr_names.push("id");
    let mut units = Vec::new();
    let (n_id, l_id) = push_u16("id", &mut units);
    let (v_id, l_vid) = push_u16("x", &mut units);
    let meta = [div, u32::MAX, 0, n_id, l_id, v_id, l_vid];
    let flags = vec![0u32; snap.node_count() as usize];
    let _ = snap.push_attrs_and_flags_flat_batch(&meta, &units, &flags);

    // query_utf16::has_class_units (L197-202) & non-scalar class in query.rs (L2490-2496)
    let _ = crate::rtdom::query::units::has_class_units(
        &[u16::from(b'a'), 32, u16::from(b'b')],
        &[u16::from(b'b')],
    );
    let mut tree_u16 = Tree::parse("<!doctype html><html><body><div id='u'></div></body></html>");
    let u = tree_u16.by_id(None, "u")[0];
    let _ = tree_u16.set_attribute_utf16(u, "class", &[0xD800, 32, u16::from(b'a')]);
    let _ = tree_u16.query_selector_all(".a");
}
