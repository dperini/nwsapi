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
fn cov_selector_set_empty_and_cache() {
    let mut tree = Tree::parse(
        "<!doctype html><html><body>\
         <section id='s1'><div id='d1' class='a b'><span>1</span><span>2</span></div></section>\
         </body></html>",
    );
    let empty = SelectorSet::compile(&[] as &[&str]).unwrap();
    let _ = empty.is_empty();
    let _ = empty.len();
    let d1 = tree.by_id(None, "d1")[0];
    let _ = empty.cascade(&tree, d1);
    let _ = empty.match_all_uncached(&tree, None);
    let mut flat = SelectorSetFlatResult::default();
    empty.match_all_flat_into(&tree, None, &mut flat);

    let set = SelectorSet::compile(&[
        "div, #d1",
        "section span",
        "span:nth-child(even)",
        "span:nth-last-child(1)",
        ":is(div, .a)",
        ":nth-child(2n of .a)",
        "*",
    ])
    .unwrap();

    // Uncached / non-SoA paths
    let _ = set.cascade(&tree, d1);
    set.match_all_flat_into(&tree, None, &mut flat);

    // SoA + cached paths
    let _ = tree.soa_snapshot();
    let _ = set.match_all(&tree, None);
    let _ = set.match_all(&tree, None);
    let mut grouped = SelectorSetResult {
        matches: Vec::new(),
        matched_rule_count: 0,
        elements_scanned: 0,
        bloom_pruned: 0,
    };
    set.match_all_into(&tree, None, &mut grouped);
    set.match_all_into(&tree, None, &mut grouped);

    set.match_all_flat_into(&tree, None, &mut flat);
    set.match_all_flat_into(&tree, None, &mut flat);

    // Scoped SoA paths
    let s1 = tree.by_id(None, "s1")[0];
    set.match_all_flat_into(&tree, Some(s1), &mut flat);
    let _ = set.match_all_uncached(&tree, Some(s1));

    // Detached node not in SoA snapshot
    let detached = tree.create_element("div");
    let _ = set.cascade(&tree, detached);
    set.match_all_flat_into(&tree, Some(detached), &mut flat);
}

#[test]
fn cov_selector_set_high_classes_and_attrs() {
    let mut html = String::from("<!doctype html><html><body><div id='root'>");
    for i in 0..72 {
        html.push_str(&format!("<p class='c{i}' data-a{i}='1'>x</p>"));
    }
    html.push_str("<h1>h</h1><p class='c0 c70'>y</p><p class='c1'>z</p></div></body></html>");
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    let set = SelectorSet::compile(&[
        "DIV.c0",
        "p.c70",
        "p:not(.c71)",
        "p[data-a70]",
        "h1 ~ p",
        "#root > p.c0",
        "section p.c0",
        "div.c70, span.c71",
    ])
    .unwrap();

    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);
    let _ = set.match_all_uncached(&tree, None);

    let root = tree.by_id(None, "root")[0];
    set.match_all_flat_into(&tree, Some(root), &mut flat);

    let _ = diff_sorted_handles(0, &[root], &[root]);
    let _ = diff_sorted_handles(0, &[], &[root]);
}

#[test]
fn cov_selector_set_invalidation_and_branches() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <div id='d1' class='s1' data-x='1'><span class='s1'>a</span><h6>h</h6>\
         <input type='text'/><details></details></div>\
         <div id='big'>",
    );
    for i in 0..70 {
        html.push_str(&format!("<span id='b{i}' class='c{i}' data-k='1'>x</span>"));
    }
    html.push_str("</div></body></html>");
    let mut tree = Tree::parse(&html);

    let set = SelectorSet::compile(&[
        ":heading",
        "input, details",
        "[data-x], [class], [id]",
        "#d1, #d1.s1",
        "div#d1 > span.s1",
        "div:has(span)",
        "section > div > span",
        ":is(div, span):where(.s1)",
        "span:nth-child(1 of .s1)",
        "*",
    ])
    .unwrap();

    let d1 = tree.by_id(None, "d1")[0];
    let big = tree.by_id(None, "big")[0];
    let _ = set.cascade(&tree, d1);

    let _ = tree.soa_snapshot();
    let _ = set.match_all(&tree, None);
    let _ = set.match_all(&tree, None);

    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);
    set.match_all_flat_into(&tree, Some(d1), &mut flat);
    let _ = set.match_all_uncached(&tree, Some(big));

    let _ = diff_sorted_handles(0, &[d1, big], &[big]);
    let _ = diff_sorted_handles(0, &[d1], &[d1, big]);
}

#[test]
fn cov_selector_set_complex_and_specificity() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <main id='m1' class='a b'>\
         <section id='s1' class='c'>\
         <div id='d1' class='d' data-k='v'>\
         <span class='e'>1</span>\
         <p class='f'>2</p>\
         </div>\
         </section>\
         </main>\
         </body></html>",
    );
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    let Ok(set) = SelectorSet::compile(&[
        "main, , section",
        "div:is(.d, #d1, span.e)",
        "span:nth-child(2n+1 of .e)",
        "p:nth-last-child(1 of .f)",
        "main > section > div > p",
        "div[data-k='v']",
        ":where(main, section) .d",
        "h1, h2, h3, h4, h5, h6",
    ]) else {
        return;
    };

    let _ = set.match_all(&tree, None);
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);
    let _ = set.match_all_uncached(&tree, None);

    let m1 = tree.by_id(None, "m1")[0];
    let _ = set.cascade(&tree, m1);
    set.match_all_flat_into(&tree, Some(m1), &mut flat);
    let _ = html.len();
}

#[test]
fn cov_selector_set_eval_arm_always_true_and_ancestor_bloom() {
    let tree = Tree::parse(
        "<!doctype html><html><body><section id='s1' class='wrap'><div id='d1' class='box'><span>x</span></div></section></body></html>",
    );
    let snap = tree.soa_snapshot();
    let live = LiveNavigator(&tree);
    let slice: Vec<u32> = (0..snap.len() as u32).collect();
    let ra = SoaResolvedArm {
        ancestor_bloom: 1,
        eval: SoaArmEval::AlwaysTrue,
        index: 0,
    };
    let mut bloom_pruned = 0usize;
    let mut out_handles: Vec<Handle> = Vec::new();
    eval_arm_over_slice_handles(
        &ra,
        &[],
        &[],
        &snap,
        &slice,
        &tree,
        live,
        &mut out_handles,
        &mut bloom_pruned,
    );
    let mut out_dense: Vec<u32> = Vec::new();
    eval_arm_over_slice_dense(
        &ra,
        &[],
        &[],
        &snap,
        &slice,
        &tree,
        live,
        &mut out_dense,
        &mut bloom_pruned,
    );
    let d1 = tree.by_id(None, "d1")[0];
    let _ = SelectorSet::ancestor_bloom_of(&tree, d1);
    let _ = (bloom_pruned, out_handles.len(), out_dense.len());
}

#[test]
fn cov_selector_set_75_classes_cw_hi_and_recalc_diff() {
    let mut html = String::from("<!doctype html><html><body><div>");
    for i in 0..75 {
        html.push_str(&format!("<span class='c{i}'>x</span>"));
    }
    html.push_str("</div></body></html>");
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    let set =
        SelectorSet::compile(&["span.c0", "span.c74", "div > span.c74", "span.c1.c2"]).unwrap();

    let _ = set.match_all_flat(&tree, None);
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);
    set.match_all_flat_into(&tree, None, &mut flat);

    let prev = set.match_all(&tree, None);
    let span0 = tree.by_class(None, "c0")[0];
    let mut batch = DirtyBatch::default();
    batch.classes.push((span0, "c0".to_owned()));
    batch.class_attr_touched = true;
    let _ = set.recalc_diff(&tree, &prev, &batch, None);

    let empty_batch = DirtyBatch::default();
    let _ = set.recalc_diff(&tree, &prev, &empty_batch, None);

    let mut full_batch = DirtyBatch::default();
    full_batch.full_recalc = true;
    let _ = set.recalc_diff(&tree, &prev, &full_batch, None);
    let _ = prev.matched_rule_count;
}

#[test]
fn cov_selector_set_extra_paths() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <svg><rect id='r1' data-svg='1'/></svg>\
         <div id='big' class='b1'>",
    );
    for i in 0..70 {
        html.push_str(&format!("<t{i} class='c{i}'>x</t{i}>"));
    }
    html.push_str(
        "</div>\
         <div id='other' class='o1'><span>1</span><span>2</span></div>\
         </body></html>",
    );
    let mut tree = Tree::parse(&html);
    let big = tree.by_id(None, "big")[0];
    let other = tree.by_id(None, "other")[0];

    let set = SelectorSet::compile(&[
        "[class]",
        "span:nth-child(even)",
        "[data-svg]",
        "t68 t69",
        "div.b1",
        "span.c74",
    ])
    .unwrap();

    // Before SOA snapshot: cascade without snap
    let _ = set.cascade(&tree, big);

    // With SOA snapshot
    let _ = tree.soa_snapshot();
    let mut flat = SelectorSetFlatResult::default();
    // Scoped match_all_flat_into (use_cache == false, is_scoped == true)
    set.match_all_flat_into(&tree, Some(other), &mut flat);

    // recalc_diff with class_attr_touched
    let prev = set.match_all(&tree, None);
    tree.set_attribute(other, "class", "o1 b1");
    let mut batch = DirtyBatch::default();
    batch.class_attr_touched = true;
    batch.classes.push((other, "b1".to_owned()));
    let _ = set.recalc_diff(&tree, &prev, &batch, None);
    let _ = (big, flat.handles.len());
}

#[test]
fn cov_selector_set_tagless_classes_and_pred() {
    let mut html = String::from("<!doctype html><html><body>");
    for i in 0..75 {
        html.push_str(&format!("<div class='c{i}'></div>"));
    }
    html.push_str("</body></html>");
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    let set = SelectorSet::compile(&[".c68, .c69", ".c70"]).unwrap();
    let _ = set.match_all_uncached(&tree, None);
    let _ = set.match_all_flat_uncached(&tree, None);

    let mut res = set.match_all_uncached(&tree, None);
    set.match_all_into(&tree, None, &mut res);
    set.match_all_into(&tree, None, &mut res);

    let snap = tree.soa_snapshot();
    let sel =
        crate::rtdom::query::parse_selector_list_str("div.c68:not(.c69):nth-child(2n+1)[data-x]");
    if let Some(s) = sel.first() {
        let comp = &s.first;
        if let Some((pred, _)) = crate::rtdom::query::selector_set::SoaStepPred::from_compound(
            comp,
            Some(crate::rtdom::query::selector_set::SoaComb::Child),
            &snap,
        ) {
            let _ = pred.matches(&snap, 0);
        }
    }
}

#[test]
fn cov_selector_set_w15_4_clusters() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <div id='parent' class='p'>\
         <h1>H1</h1><h2>H2</h2>\
         <span id='s1' class='a'>1</span>\
         <span id='s2' class='b'>2</span>\
         </div>\
         <div id='many'>",
    );
    for i in 0..70 {
        html.push_str(&format!("<p id='p{i}' class='m{i}'>x</p>"));
    }
    html.push_str("</div></body></html>");
    let mut tree = Tree::parse(&html);
    let s1 = tree.by_id(None, "s1")[0];
    let many = tree.by_id(None, "many")[0];

    let _ = SelectorSet::compile(&["svg|rect"]);
    let set = SelectorSet::compile(&[
        ":heading(1, 2)",
        "div :is(span, p)",
        "span:nth-child(2n of .a)",
        "span.a",
        "#s1",
        "div span",
    ])
    .unwrap();

    // match_element & cascade without SOA snapshot (uses_ancestor_bloom = true)
    let _ = set.match_element(&tree, s1);
    let _ = set.cascade(&tree, s1);

    // With SOA snapshot, plus a newly created detached element (dense_index == None)
    let _ = tree.soa_snapshot();
    let _ = set.match_element(&tree, s1);
    let _ = set.cascade(&tree, s1);
    let detached = tree.create_element("span");
    let _ = set.match_element(&tree, detached);
    let _ = set.cascade(&tree, detached);

    // recalc_diff with > 64 mutated_children (triggers visited > 64 -> force_full)
    let prev = set.match_all(&tree, None);
    let mut batch = DirtyBatch::default();
    batch.mutated_children.push(many);
    let _ = set.recalc_diff(&tree, &prev, &batch, None);

    // diff_sorted_handles with > 16 elements
    let handles: Vec<_> = (0..20)
        .map(|i| tree.by_id(None, &format!("p{i}"))[0])
        .collect();
    let _ =
        crate::rtdom::query::selector_set::diff_sorted_handles(0, &handles[..18], &handles[2..]);
    let _ = crate::rtdom::query::selector_set::diff_sorted_handles(0, &handles, &handles);
}

#[test]
fn cov_selector_set_w15_4_soa_eval() {
    let mut html = String::from("<!doctype html><html><body><div id='d1' class='c0'>");
    for i in 0..70 {
        html.push_str(&format!("<span class='c{i}'></span>"));
    }
    html.push_str("</div></body></html>");
    let mut tree = Tree::parse(&html);
    let snap = tree.soa_snapshot();

    let set = SelectorSet::compile(&[
        "span",
        ".c0",
        "section span",
        "span:not(.c68)",
        "div > span.c1",
    ])
    .unwrap();
    let _ = set.match_all(&tree, None);
    let _ = set.match_all_flat_uncached(&tree, None);

    // SoaStepPred::from_compound with namespace != Default
    let sel_ns = crate::rtdom::query::parse_selector_list_str("svg|rect");
    if let Some(s) = sel_ns.first() {
        let _ =
            crate::rtdom::query::selector_set::SoaStepPred::from_compound(&s.first, None, &snap);
    }
}

#[test]
fn cov_selector_set_w16_5_clusters() {
    let tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='d1' class='a b'><span id='s1' class='c'>1</span></div>\
         </body></html>",
    );
    let set = SelectorSet::compile(&[
        ":is(div, #d1)",
        ":nth-child(2n of .a, .b)",
        "#s1",
        ".c",
        "*",
    ])
    .unwrap();

    let _ = tree.soa_snapshot();
    let prev = set.match_all(&tree, None);

    // Trigger invalidation in recalc_diff
    let s1 = tree.by_id(None, "s1")[0];
    let mut batch = DirtyBatch::default();
    batch.mutated_children.push(s1);
    let _ = set.recalc_diff(&tree, &prev, &batch, None);
}

#[test]
fn cov_selector_set_parser_and_flat_bloom() {
    let _ = split_top_level_commas(",div,");
    let _ = skip_balanced(b"((a))", 0, b'(', b')');
    let _ = single_specificity(":is(div)");
    let _ = single_specificity(":nth-child(2n of .a)");
    let _ = split_complex(" div ");
    let _ = analyze_branch("");

    let mut tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='d1' class='a b'><span id='s1' class='c'>1</span></div>\
         </body></html>",
    );
    let flat_set = SelectorSet::compile(&[".a", "#s1"]).unwrap();
    let d1 = tree.by_id(None, "d1")[0];
    let s1 = tree.by_id(None, "s1")[0];
    let _ = flat_set.match_element(&tree, d1);
    let _ = flat_set.cascade(&tree, s1);

    // Detached node not in SoA snapshot
    let _ = tree.soa_snapshot();
    let detached = tree.create_element("div");
    let _ = flat_set.match_element(&tree, detached);

    // Uncached flat matching
    let mut flat = SelectorSetFlatResult::default();
    flat_set.match_all_flat_into_inner(&tree, None, &mut flat, false);
}

#[test]
fn cov_selector_set_soa_variants_and_recalc_diff() {
    let tree = Tree::parse(
        "<!doctype html><html><body>\
         <form id='f1'><input id='i1' class='a b' data-x='1'><span class='c'>1</span><p class='d'>2</p><b>3</b></form>\
         <svg><rect id='r1' data-x='1'/></svg>\
         </body></html>",
    );
    let set = SelectorSet::compile(&[
        "span",
        ".c",
        "b:nth-child(even)",
        "form span",
        "input ~ p",
        "p + b",
        "input.a#i1",
        "form > input.a",
        "span:not(.missing)",
        "span:first-child:nth-child(1)",
        "input[data-x='1']",
        "rect[data-x]",
    ])
    .unwrap();

    let _ = tree.soa_snapshot();
    let prev = set.match_all(&tree, None);
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);

    // recalc_diff with form element and unchanged tree
    let f1 = tree.by_id(None, "f1")[0];
    let mut batch = DirtyBatch::default();
    batch.mutated_children.push(f1);
    let _ = set.recalc_diff(&tree, &prev, &batch, None);
}

#[test]
fn cov_selector_set_helpers_and_soa_pred_paths() {
    let _ = single_specificity(":is()");
    let _ = single_specificity(":nth-child(2n)");
    let _ = split_complex("> div");
    assert!(!is_simple_bucket_only("*", &BucketKey::Universal));
    assert!(SoaNthKind::Even.matches(2, 4));
    assert!(diff_sorted_handles(0, &[], &[]).is_none());

    let mut tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='d1' class='c0 c1'><span id='s1' data-a='1'>x</span></div>\
         <svg><rect a='1'/></svg>\
         </body></html>",
    );
    let snap = tree.soa_snapshot();

    for sel in [
        ":nth-child(99999999999n)",
        ":nth-last-child(99999999999n)",
        ":first-child:last-child",
        "[a]",
        "[a=b]",
    ] {
        let _ = SelectorSet::compile(&[sel]).unwrap().match_all(&tree, None);
    }

    let mut pred = SoaStepPred {
        tag_id: 1,
        id_id: 1,
        cls_lo: 0,
        cls_hi: 1,
        neg_lo: 0,
        neg_hi: 0,
        attr_presence: 0,
        attr_bloom: 0,
        nth: None,
        combinator: None,
    };
    pred.strip_bucket_constraint(BucketConstraint::Id(999));
    pred.strip_bucket_constraint(BucketConstraint::Tag(999));
    assert_eq!(pred.id_id, 1);
    assert_eq!(pred.tag_id, 1);

    // Mismatched id_id and cls_hi on dense index 0
    let mut mismatch_id = pred;
    mismatch_id.tag_id = 0;
    mismatch_id.id_id = 999;
    assert!(!mismatch_id.matches(&snap, 0));

    let mut mismatch_cls_hi = SoaStepPred {
        tag_id: 0,
        id_id: 0,
        cls_lo: 0,
        cls_hi: 1,
        neg_lo: 0,
        neg_hi: 0,
        attr_presence: 0,
        attr_bloom: 0,
        nth: None,
        combinator: None,
    };
    assert!(!mismatch_cls_hi.matches(&snap, 0));
    mismatch_cls_hi.cls_hi = 0;

    // specialize_single with tid >= 255
    let high_tid_pred = SoaStepPred {
        tag_id: 255,
        id_id: 0,
        cls_lo: 0,
        cls_hi: 0,
        neg_lo: 0,
        neg_hi: 0,
        attr_presence: 0,
        attr_bloom: 0,
        nth: None,
        combinator: None,
    };
    let mut pool = Vec::new();
    let eval = SoaResolvedArm::specialize_single(high_tid_pred, &mut pool);
    assert!(matches!(eval, SoaArmEval::ExactSingle(_)));
}

#[test]
fn cov_selector_set_soa_eval_and_chain_paths() {
    let tree = Tree::parse(
        "<!doctype html><html><body>\
         <section id='sec' class='a'><div class='b'><p id='p1'>1</p><span class='c'>2</span><b>3</b></div></section>\
         </body></html>",
    );
    let set = SelectorSet::compile(&[
        "span",
        ".c",
        "section b",
        "div > span",
        "p + span",
        "p ~ b",
        "span:nth-child(even)",
        "p:nth-child(odd)",
        "div.b",
    ])
    .unwrap();
    let _ = tree.soa_snapshot();
    let _ = set.match_all(&tree, None);
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);
    let p1 = tree.by_id(None, "p1")[0];
    let _ = set.cascade(&tree, p1);
}

#[test]
fn cov_selector_set_specificity_and_universal_bucket() {
    let tree = Tree::parse(
        "<!doctype html><html><body>\
         <div class='a' data-x='1'><p class='a'>1</p><span>2</span></div>\
         </body></html>",
    );
    let set = SelectorSet::compile(&[
        "*",
        "[data-x]",
        ":is(div, .a)",
        ":where(span)",
        ":nth-child(2n of .a)",
        ":nth-last-child(odd of p)",
        ":nth-child(even)",
    ])
    .unwrap();
    let res = set.match_all(&tree, None);
    assert!(!res.matches.is_empty());
}

#[test]
fn cov_selector_set_uncached_and_no_snapshot() {
    let tree = Tree::parse(
        "<!doctype html><html><body>\
         <div id='wrap'><span id='s1'>hi</span></div>\
         </body></html>",
    );
    let set = SelectorSet::compile(&["div span", "span"]).unwrap();
    let s1 = tree.by_id(None, "s1")[0];
    // No soa_snapshot() yet -> exercises ancestor_bloom_of fallback in match_element.
    let m = set.match_element(&tree, s1);
    assert!(!m.is_empty());

    let wrap = tree.by_id(None, "wrap")[0];
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, Some(wrap), &mut flat);
    let _ = flat;
}

#[test]
fn cov_selector_set_soa_from_compound_edge_cases() {
    let tree = Tree::parse(
        "<!doctype html><html><body>\
         <svg><rect data-x='FOO'/></svg>\
         <div class='a'><p class='a' data-x='FOO'>1</p><p class='a'>2</p></div>\
         </body></html>",
    );
    let set = SelectorSet::compile(&[
        "[data-x]",
        "[data-x='foo' i]",
        "p:nth-child(odd):nth-child(even)",
        "p:nth-child(2n of .a)",
        "p:nth-last-child(2n of .a)",
    ])
    .unwrap();
    let _ = tree.soa_snapshot();
    let res = set.match_all(&tree, None);
    assert!(!res.matches.is_empty());
}

#[test]
fn cov_selector_set_soa_arm_eval_and_diff() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <div id='d1' class='c1 c2' data-a='1'><span id='s1'>1</span>\
         <ul><li>a</li><b>b</b><i>i</i></ul></div>\
         <div id='d2' class='c1 bad' data-a='1'></div>\
         <p id='p1'>2</p><t70></t70><p id='p2'>3</p>",
    );
    for i in 0..75 {
        html.push_str(&format!("<t{}>", i));
    }
    html.push_str("<span id='deep'>deep</span>");
    for i in (0..75).rev() {
        html.push_str(&format!("</t{}>", i));
    }
    html.push_str("</body></html>");
    let mut tree = Tree::parse(&html);
    let _snap = tree.soa_snapshot();
    let s1 = tree.by_id(None, "s1")[0];
    let p1 = tree.by_id(None, "p1")[0];
    assert!(diff_sorted_handles(0, &[s1, p1], &[s1, p1]).is_none());
    let _ = diff_sorted_handles(0, &[s1, p1], &[p1, s1]);

    let set = SelectorSet::compile(&[
        "span",
        ".c1",
        "div span",
        "section span",
        "t70 span",
        "t74 span",
        "div ~ p",
        "t70 ~ p",
        "div#d1.c1.c2:not(.bad)[data-a]",
        "div.c1 > ul li + b ~ i",
        "section.c1 > ul li + b ~ i",
    ])
    .unwrap();
    let _ = tree.soa_snapshot();
    for _ in 0..3 {
        let state = set.match_all(&tree, None);
        assert!(!state.matches.is_empty());
        let mut flat = SelectorSetFlatResult::default();
        set.match_all_flat_into(&tree, None, &mut flat);
        assert!(!flat.handles.is_empty());
    }
}

#[test]
fn cov_inline_selector_set_direct_arm_and_slice() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <div id='d1' class='c1 c2' data-a='1'><span>a</span><em>b</em><p>c</p><b>d</b></div>\
         <div id='d2' class='c1 bad'></div>",
    );
    for i in 0..72 {
        html.push_str(&format!("<t{i}></t{i}>"));
    }
    html.push_str(
        "<t70><span id='deep'>deep</span></t70><t70></t70><p id='sib'>s</p></body></html>",
    );
    let mut tree = Tree::parse(&html);
    let snap = tree.soa_snapshot();
    let live = LiveNavigator(&tree);

    let div_tid = snap.tags.get("div").unwrap() as u8;
    let t70_tid = snap.tags.get("t70").unwrap() as u8;
    let cls_c1 = snap.classes.get_bit_128("c1").unwrap().0;
    let cls_bad = snap.classes.get_bit_128("bad").unwrap().0;
    let attr_a = match snap.attr_names.lookup("data-a") {
        crate::rtdom::tree::AttrPresenceLookup::Bit(b) => b,
        _ => 0,
    };

    let mut pred_pool = Vec::new();
    let fallback_pool = Vec::new();
    let mut p0 = SoaStepPred::empty(None);
    p0.tag_id = u32::from(div_tid);
    pred_pool.push(p0);
    let mut p1 = SoaStepPred::empty(Some(SoaComb::Child));
    p1.tag_id = u32::from(div_tid);
    pred_pool.push(p1);

    let evals = [
        SoaArmEval::AlwaysTrue,
        SoaArmEval::TagOnly(div_tid),
        SoaArmEval::AttrPresenceOnly(attr_a),
        SoaArmEval::ClassLoOnly(cls_c1),
        SoaArmEval::NotClassLoOnly(cls_bad),
        SoaArmEval::NthOdd,
        SoaArmEval::NthEven,
        SoaArmEval::ChildTagOnly(div_tid),
        SoaArmEval::AdjacentTagOnly(div_tid),
        SoaArmEval::DescendantTagOnly(div_tid),
        SoaArmEval::DescendantTagOnly(t70_tid),
        SoaArmEval::GeneralSiblingTagOnly(div_tid),
        SoaArmEval::GeneralSiblingTagOnly(t70_tid),
        SoaArmEval::ExactSingle(0),
        SoaArmEval::ExactChain(0, 2),
    ];

    for (idx, eval) in evals.into_iter().enumerate() {
        let arm = SoaResolvedArm {
            index: idx as u32,
            ancestor_bloom: if idx == 0 { 1 } else { 0 },
            eval,
        };
        for d in 0..snap.len() {
            let _ = arm.matches(&pred_pool, &fallback_pool, &snap, d, &tree, live);
        }
    }
}

#[test]
fn cov_selector_set_extra_paths_2() {
    // 1. Universal selector + non-HTML (SVG) elements + attr_bloom + pseudo fallback
    let tree_svg = Tree::parse(
        "<!doctype html><html><body>\
         <svg><rect id='r1' class='c1' data-x='1'/></svg>\
         <div class='a'><span><p data-y='2'></p></span></div>\
         </body></html>",
    );
    let set_svg = SelectorSet::compile(&[
        "*",
        "rect[data-x='1']",
        "div span p[data-y]",
        "p:first-of-type",
        "div[|data-x]",
    ])
    .unwrap();
    let _ = tree_svg.soa_snapshot();
    let res = set_svg.match_all(&tree_svg, None);
    assert!(res.matched_rule_count > 0);

    // 2. match_all_flat_into with scoped root (uncached path)
    let root_div = tree_svg.by_id(None, "r1").first().copied();
    let mut flat = SelectorSetFlatResult::default();
    set_svg.match_all_flat_into(&tree_svg, root_div, &mut flat);

    // 3. PrefilterFallback with ancestor_bloom pruning
    let tree_bloom = Tree::parse(
        "<!doctype html><html><body>\
         <section><div class='x' data-k='1'></div></section>\
         <article><div class='x' data-k='1'></div></article>\
         </body></html>",
    );
    let set_bloom = SelectorSet::compile(&["section div.x[data-k='1']"]).unwrap();
    let _ = tree_bloom.soa_snapshot();
    let res_bloom = set_bloom.match_all(&tree_bloom, None);
    assert_eq!(res_bloom.matches[0].len(), 1);
}

#[test]
fn cov_selector_set_w22_2() {
    let mut html = String::from("<!doctype html><html><body><section id='s'>");
    for i in 0..20 {
        html.push_str(&format!(
            "<div><em>{i}</em><span data-x='1'>a</span><span>b</span><p>c</p></div>"
        ));
    }
    html.push_str("</section></body></html>");
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();
    let set = SelectorSet::compile(&[
        "span[data-x]",
        "span:nth-child(odd)",
        "span:nth-child(even)",
        "em + span",
        "div span",
        "em ~ span",
        "p:nth-child(3n+1)",
        "p:nth-last-child(3n+1)",
        "p:nth-child(2n):last-child",
        "section div[data-x='1']",
    ])
    .unwrap();
    let _ = set.match_all(&tree, None);
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat);

    // Uncached match_all_flat_into with a non-root element (e.g. document fragment)
    let frag = tree.create_document_fragment();
    set.match_all_flat_into(&tree, Some(frag), &mut flat);

    // Universal bucket and detached node ancestor_bloom_of fallback
    let univ_set = SelectorSet::compile(&["*", "div *", "div span"]).unwrap();
    let _ = univ_set.match_all(&tree, None);
    let detached_span = tree.create_element("span");
    let _ = univ_set.match_element(&tree, detached_span);
}

#[test]
fn cov_selector_set_final_branches() {
    // 1. Quirks-mode uncached fallback in match_all_flat_into_inner (L1219)
    let quirks_tree = Tree::parse("<html><body><div id='s'><p class='a'>x</p></div></body></html>");
    let set = SelectorSet::compile(&["div", "p.a"]).unwrap();
    let mut flat = SelectorSetFlatResult::default();
    set.match_all_flat_into(&quirks_tree, None, &mut flat);
    set.match_all_flat_into_inner(&quirks_tree, None, &mut flat, false);

    // 2. Warm cached out.matches.clone_from(&cached.matches) vs reuse (L2058..2065)
    let std_tree = Tree::parse(
        "<!doctype html><html><body><div id='s'><p class='a'>x</p></div></body></html>",
    );
    let _ = std_tree.soa_snapshot();
    let _ = set.match_all(&std_tree, None);
    let mut empty_out = SelectorSetResult {
        matches: Vec::new(),
        matched_rule_count: 0,
        elements_scanned: 0,
        bloom_pruned: 0,
    };
    set.match_all_into(&std_tree, None, &mut empty_out);
    set.match_all_into(&std_tree, None, &mut empty_out);

    // 3. Non-exact SoaStepPred arms: multiple pseudos, :empty, svg, >64 attrs, col || td
    let mut attr_html = String::from(
        "<!doctype html><html><body><svg><rect data-k='v'/></svg>\
         <table><colgroup><col/></colgroup><tr><td>x</td></tr></table><p ",
    );
    for i in 0..68 {
        attr_html.push_str(&format!("data-a{i}='1' "));
    }
    attr_html.push_str(">hi</p></body></html>");
    let attr_tree = Tree::parse(&attr_html);
    let _ = attr_tree.soa_snapshot();
    let non_exact_set = SelectorSet::compile(&[
        "p:first-child:last-child",
        "p:empty",
        "rect[data-k='v']",
        "p[data-a67='1']",
        "col || td",
        "div#missing",
        "span.missing",
        "p[data-missing='1']",
        "a[href^='https']",
        "a[href$='.html']",
        "a[href*='ex']",
        "a[class~='b']",
        "a[lang|='en']",
        "div > span[data-k='v']",
        "em + span[data-k='v']",
        "em ~ span[data-k='v']",
        "div span[data-k='v']",
    ])
    .unwrap();
    let _ = non_exact_set.match_all(&attr_tree, None);
    let _ = non_exact_set.match_all(&std_tree, Some(std_tree.by_id(None, "s")[0]));

    // DescendantTagOnly overflow_bloom_mask + p0 == last_parent && last_ok (L3243-3246)
    let mut big_tag_html = String::from("<!doctype html><html><body>");
    for i in 0..70 {
        big_tag_html.push_str(&format!("<st{i}></st{i}>"));
    }
    big_tag_html.push_str(
        "<st68><span>1</span><span>2</span></st68><st68></st68><div></div><span>sib</span></body></html>",
    );
    let big_tag_tree = Tree::parse(&big_tag_html);
    let _ = big_tag_tree.soa_snapshot();
    let tag_set = SelectorSet::compile(&["st68 span", "st68 ~ span"]).unwrap();
    let _ = tag_set.match_all(&big_tag_tree, None);

    // recalc_diff with id_attr_touched & full_recalc
    let diff_set = SelectorSet::compile(&["[id]", ".a", "#x"]).unwrap();
    let prev = diff_set.match_all(&big_tag_tree, None);
    let mut batch = DirtyBatch::default();
    batch.id_attr_touched = true;
    batch.class_attr_touched = true;
    let _ = diff_set.recalc_diff(&big_tag_tree, &prev, &batch, None);
    batch.full_recalc = true;
    let _ = diff_set.recalc_diff(&big_tag_tree, &prev, &batch, None);

    let mut ovf_cls = DirtyBatch::default();
    let h0 = Handle::from_raw(0);
    for i in 0..300 {
        ovf_cls.record_class_change(h0, &format!("old{i}"), &format!("new{i}"));
    }
    let mut ovf_id = DirtyBatch::default();
    for i in 0..300 {
        ovf_id.record_id_change(h0, &format!("oid{i}"), &format!("nid{i}"));
    }
}
