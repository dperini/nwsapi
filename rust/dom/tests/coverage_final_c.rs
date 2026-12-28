#![allow(clippy::all, clippy::pedantic)]
use nwsapi::Tree;

#[test]
fn coverage_final_c_descendant_and_sibling_overflow_bloom() {
    let mut html = String::from("<!DOCTYPE html><html><body>");
    for i in 0..70 {
        html.push_str(&format!("<t{i}></t{i}>"));
    }
    html.push_str(
        "<t66><span class=\"hit\"></span><span class=\"hit\"></span></t66>\
         <i></i><span class=\"gs\"></span>\
         <div class=\"a\" data-x=\"1\"></div>\
         <div class=\"b\" data-x=\"1\" data-y=\"2\"></div>\
         </body></html>",
    );
    let tree = Tree::parse(&html);
    tree.warm_soa_index();

    for sel in [
        "t66 span.hit",
        "t66 ~ span.gs",
        "t66 span",
        "t66 ~ span",
        "div[data-x]",
        "div[data-x][data-y]",
        "div:not(.missing)",
    ] {
        let cs = tree.compile_selector(sel).unwrap();
        let all = cs.select(&tree, None);
        assert!(!all.is_empty(), "{sel}");
        assert_eq!(cs.first(&tree, None), Some(all[0]), "{sel}");
    }
}

#[test]
fn coverage_final_c_260_tags_and_hi_classes() {
    let mut html = String::from("<!DOCTYPE html><html><body>");
    for i in 0..260 {
        html.push_str(&format!("<u{i} class=\"tc\"></u{i}>"));
    }
    for i in 0..70 {
        html.push_str(&format!("<div class=\"hc{i}\" data-k=\"{i}\"></div>"));
    }
    html.push_str("</body></html>");
    let tree = Tree::parse(&html);
    tree.warm_soa_index();

    for sel in [
        "u258.tc",
        "div:not(.hc65)",
        "div:not(.hc65)[data-k]",
        "div:nth-child(odd)",
        "div:nth-child(even)",
    ] {
        let cs = tree.compile_selector(sel).unwrap();
        let all = cs.select(&tree, None);
        assert!(!all.is_empty(), "{sel}");
        assert_eq!(cs.first(&tree, None), Some(all[0]), "{sel}");
    }
}

#[test]
fn coverage_final_c_first_cache_eviction_and_scoped_nav() {
    let mut html = String::from("<!DOCTYPE html><html><body><div id=\"sc\">");
    for i in 0..40 {
        html.push_str(&format!("<span class=\"s{i}\"></span>"));
    }
    html.push_str("<span class=\"target\"></span></div></body></html>");
    let tree = Tree::parse(&html);
    tree.warm_soa_index();
    let sc = tree.get_element_by_id("sc").unwrap();

    let mut compiled = Vec::new();
    for i in 0..70 {
        let cs = tree.compile_selector(&format!("span.s{}", i % 40)).unwrap();
        let _ = cs.first(&tree, None);
        compiled.push(cs);
    }
    for cs in &compiled[..5] {
        assert!(cs.first(&tree, None).is_some());
    }

    let cs_scoped = tree.compile_selector(":scope > span.target").unwrap();
    assert!(cs_scoped.first(&tree, Some(sc)).is_some());

    let cs_has = tree.compile_selector("div:has(span.target)").unwrap();
    assert_eq!(cs_has.select(&tree, None), vec![sc]);

    let cs_pos = tree
        .compile_selector("span.s0:nth-child(1), span.target")
        .unwrap();
    assert!(!cs_pos.select(&tree, None).is_empty());
}
