#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::query::{SelectorSet, SelectorSetFlatResult};
use nwsapi::rtdom::Tree;

#[test]
fn final_b_empty_set_caching_and_reuse() {
    let mut html = String::from("<!DOCTYPE html><html><body><div id='wrap'>");
    for i in 0..10 {
        html.push_str(&format!("<span id='s{i}' class='a'>x</span>"));
    }
    html.push_str("</div></body></html>");
    let tree = Tree::parse(&html);
    let wrap = tree.get_element_by_id("wrap").unwrap();
    let s0 = tree.get_element_by_id("s0").unwrap();

    // Empty SelectorSet
    let empty = SelectorSet::compile::<&str>(&[]).unwrap();
    let mut flat_out = SelectorSetFlatResult::default();
    empty.match_all_flat_into(&tree, None, &mut flat_out);
    assert_eq!(flat_out.matched_rule_count, 0);
    assert_eq!(flat_out.offsets, vec![0]);

    let res_empty = empty.match_all(&tree, Some(wrap));
    assert_eq!(res_empty.matched_rule_count, 0);
    assert!(empty.cascade(&tree, tree.root()).is_empty());
    assert!(empty.cascade(&tree, s0).is_empty());

    // Caching & reuse paths
    let set = SelectorSet::compile(&["div", "span.a", "#s0"]).unwrap();

    // match_all_flat twice -> 2nd hits cached_doc_flat_result
    let f1 = set.match_all_flat(&tree, None);
    let f2 = set.match_all_flat(&tree, None);
    assert_eq!(f1.handles, f2.handles);
    assert_eq!(f1.offsets, f2.offsets);

    // match_all_flat_into -> hits cached_doc_flat_result
    let mut f_into = SelectorSetFlatResult::default();
    set.match_all_flat_into(&tree, None, &mut f_into);
    assert_eq!(f_into.handles, f1.handles);

    // match_all_flat scoped -> hits match_all_uncached
    let f_scoped = set.match_all_flat(&tree, Some(wrap));
    assert_eq!(f_scoped.matched_rule_count, 2);

    // match_all_into -> 1st populates cache, 2nd hits cache with len !=, 3rd hits cache with len ==
    let mut m_into = empty.match_all(&tree, None);
    set.match_all_into(&tree, None, &mut m_into);
    let mut m_into2 = empty.match_all(&tree, None);
    set.match_all_into(&tree, None, &mut m_into2);
    set.match_all_into(&tree, None, &mut m_into2);
    assert_eq!(m_into.matches, m_into2.matches);

    // match_all_into scoped with pre-sized out.matches.len() == rule_count
    set.match_all_into(&tree, Some(wrap), &mut m_into2);
    assert_eq!(m_into2.matched_rule_count, 2);
}

#[test]
fn final_b_soa_arm_eval_all_variants_and_overflows() {
    let mut extra_classes = String::new();
    for i in 0..70 {
        extra_classes.push_str(&format!(" c{i}"));
    }
    let mut extra_attrs = String::new();
    for i in 0..70 {
        extra_attrs.push_str(&format!(" data-a{i}='1'"));
    }

    let mut html = format!(
        "<!DOCTYPE html><html><body>\
        <section id='sec' class='p{extra_classes}'{extra_attrs}>\
          <div id='wrap' class='a'>\
            <p class='a b'>\
              <span id='s1' class='a'>1</span>\
              <b id='b1' class='b'>2</b>\
              <em id='e1'>3</em>\
              <i id='i1'>4</i>\
            </p>\
            <span id='s2' class='b'>s2</span>\
            <span id='s3' class='a c65'>s3</span>\
          </div>\
          <ul id='list'>"
    );
    for i in 0..10 {
        html.push_str(&format!("<li class='li{i}'>item</li>"));
    }
    html.push_str(
        "</ul>\
        <svg id='svg'><rect id='r1' data-x='1'/></svg>\
        </section></body></html>",
    );

    let tree = Tree::parse(&html);

    let selectors = [
        // Single-arm rules (eval_arm_over_slice_handles)
        "span",
        ".a",
        "span:not(.a)",
        "li:nth-child(odd)",
        "li:nth-child(even)",
        "li:nth-last-child(2)",
        "div > span",
        "span + b",
        "section span",
        "span ~ i",
        "section *",
        "#s1",
        "section.p > p.a > span.a:not(.b)",
        // Multi-arm rules (eval_arm_over_slice_dense)
        "span, em",
        ".a, .b",
        "span:not(.a), b:not(.a)",
        "li:nth-child(odd), em:nth-child(even)",
        "div > span, p > b",
        "span + b, b + em",
        "section span, section em",
        "span ~ i, b ~ i",
        "#s1, #s2",
        // High class bits, attr overflow, non-html, nth overflow, id/class mismatches
        ".c65",
        "span:not(.c65)",
        "[data-a65]",
        "[data-x]",
        "li:nth-child(9999999999n+1)",
        "li:nth-last-child(9999999999n+1)",
        "#s1.b",
        "span#s2.a",
        "span, div > span#s1",
    ];

    let set = SelectorSet::compile(&selectors).unwrap();
    let grouped = set.match_all(&tree, None);
    let flat = set.match_all_flat(&tree, None);
    assert!(grouped.matched_rule_count > 10);
    assert!(flat.matched_rule_count > 10);

    // Cascade specificity update (lower arm `span` then higher arm `div > span#s1`)
    let s1 = tree.get_element_by_id("s1").unwrap();
    let casc = set.cascade(&tree, s1);
    assert!(!casc.is_empty());

    // Scoped match_all
    let sec = tree.get_element_by_id("sec").unwrap();
    let scoped = set.match_all(&tree, Some(sec));
    assert!(scoped.matched_rule_count > 10);
}
