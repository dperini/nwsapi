#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::query::SelectorSet;
use nwsapi::rtdom::tree::Tree;

#[test]
fn w5_s2_soa_arm_eval_multi_arm_dense_and_bloom_overflow() {
    // Build a standards-mode document with:
    // - standard tags (div, p, span) for <64 tag IDs
    // - 72 custom tags (<t0>..<t71>) to trigger tag_id >= 64 / bloom overflow
    let mut html = String::from(
        "<!DOCTYPE html><html><body>\
         <div id=\"wrap\" class=\"c0\">\
           <p class=\"c1\" data-x=\"v\">first</p>\
           <span class=\"c1\">mid</span>\
           <p class=\"c1\" data-x=\"v\">second</p>\
         </div>\
         <section id=\"overflow\">",
    );
    for i in 0..72 {
        html.push_str(&format!(
            "<t{i} class=\"c1\"><t{i}child></t{i}child></t{i}>"
        ));
    }
    html.push_str("<span id=\"real_id\">r</span></section></body></html>");

    let tree = Tree::parse(&html);
    let set = SelectorSet::compile(&[
        ".c1, #real_id",
        "div .c1, #real_id",
        "p.c1, #real_id",
        "div > p, #real_id",
        "div + section, #real_id",
        "p + span, #real_id",
        "div p, #real_id",
        "t70 t70child, #real_id",
        "p ~ p, #real_id",
        "t0 ~ t70, #real_id",
        "div > p.c1[data-x=v], #real_id",
        "p:first-child, #real_id",
    ])
    .expect("compile");

    let matches = set.match_all(&tree, None);
    assert!(!matches.matches.is_empty());

    let mut res_buf = set.match_all(&tree, None);
    set.match_all_into(&tree, None, &mut res_buf);
    set.match_all_into(&tree, None, &mut res_buf);
    let mut flat_buf = nwsapi::SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut flat_buf);
    set.match_all_flat_into(&tree, None, &mut flat_buf);
    let _ = set.match_all_flat_uncached(&tree, None);
}

#[test]
fn w5_s2_selector_set_class_watch_hi_above_64() {
    let mut html = String::from("<!DOCTYPE html><html><body>");
    for i in 0..71 {
        html.push_str(&format!("<p class=\"c{i}\">{i}</p>"));
    }
    html.push_str("<span id=\"real_id\" class=\"c68 c70\">b</span></body></html>");
    let tree = Tree::parse(&html);
    let set = SelectorSet::compile(&[".c68, #real_id", ".c70"]).expect("compile");

    let matches = set.match_all(&tree, None);
    assert_eq!(matches.matches.len(), 2);
    let _ = set.match_all_uncached(&tree, None);
    let _ = set.match_all_flat_uncached(&tree, None);
}

#[test]
fn w6_2_compiled_and_soa_edge_cases() {
    // 260 custom tags to exceed u8 tag_id (255), >64 classes, >64 attributes, SVG element
    let mut html = String::from(
        "<!DOCTYPE html><html><body>\
         <div id=\"root1\" class=\"a b c0\" data-k0=\"1\">\
           <p id=\"p1\" class=\"a c70\">one</p>\
           <p id=\"p2\" class=\"b\">two</p>\
           <span class=\"a\">three</span>\
           <svg><rect data-k0=\"1\"/></svg>\
         </div>\
         <div id=\"root2\" class=\"c0\">",
    );
    for i in 0..260 {
        html.push_str(&format!("<t{i} data-a{i}=\"v\"></t{i}>"));
    }
    html.push_str("</div></body></html>");

    let tree = Tree::parse(&html);

    // compiled.rs: closest returning None, by_id, by_tag with tid >= 255
    let p1 = tree.get_element_by_id("p1").expect("p1");
    assert!(tree.closest(p1, "article").is_none());
    assert_eq!(tree.get_elements_by_tag_name("t258").len(), 1);
    assert_eq!(tree.get_elements_by_tag_name("t259").len(), 1);

    // selector_set.rs: empty set
    let empty_set = SelectorSet::compile::<&str>(&[]).expect("empty");
    assert_eq!(empty_set.match_all_uncached(&tree, None).matches.len(), 0);

    // selector_set.rs: rich rules exercising SoaStepPred, SoaArmEval, bloom pruning, caching
    let set = SelectorSet::compile(&[
        "DIV#p1.a.c70",
        "div#p1",
        "div.a.b",
        "div.c70.c71",
        "p:not(.c70):not(.missing_cls)",
        "p:nth-child(even)",
        "p:nth-child(odd)",
        "p:nth-last-child(2n+1)",
        "p:first-child:last-child",
        "*:nth-child(odd)",
        "*:nth-child(even)",
        "rect[data-k0]",
        "t258[data-a258]",
        "p[data-k0=\"1\"]",
        "div .a",
        "div > .b",
        "article p",
        "t258",
        "t70 ~ t71",
        "div > rect",
    ])
    .expect("compile");

    // First call + second call (cached_doc_result hit)
    let m1 = set.match_all(&tree, None);
    let m2 = set.match_all(&tree, None);
    assert_eq!(m1.matches.len(), m2.matches.len());

    // Uncached + flat
    let u = set.match_all_uncached(&tree, None);
    assert_eq!(u.matches.len(), m1.matches.len());
    let flat = set.match_all_flat(&tree, None);
    assert!(!flat.offsets.is_empty());

    // Scoped to root2 (c70 is in root1, not root2 -> cw_hi empty slice)
    let root2 = tree.get_element_by_id("root2").expect("root2");
    let scoped = set.match_all(&tree, Some(root2));
    assert!(!scoped.matches.is_empty());
    let scoped_flat = set.match_all_flat(&tree, Some(root2));
    assert!(!scoped_flat.offsets.is_empty());

    // Scoped to a text node (subtree_range returns None)
    if let Some(text_node) = tree.first_child(p1) {
        let none_scoped = set.match_all(&tree, Some(text_node));
        assert!(none_scoped.matches.iter().all(Vec::is_empty));
    }
}
