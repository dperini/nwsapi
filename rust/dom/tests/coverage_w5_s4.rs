#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::{
    events::{Dom, Event},
    tree::Tree,
};

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

#[test]
fn host_pseudo_elements_and_custom_operator_grammar() {
    let tree = Tree::parse("<div><span>hi</span></div>");

    let plan_before = tree.compile_host_selector_units(&units("div::before"));
    assert!(plan_before.is_some());
    let plan_after = tree.compile_host_selector_units(&units("div.a:first-child::after"));
    assert!(plan_after.is_some());

    assert!(tree
        .compile_host_selector_units_with_operator_grammar(
            &units("div"),
            false,
            false,
            Some(""),
            false,
            None,
        )
        .is_none());

    let custom = tree.compile_host_selector_units_with_operator_grammar(
        &units(":isspan"),
        false,
        false,
        Some(":Lisspan:span;"),
        false,
        None,
    );
    assert!(custom.is_some());

    // Duplicate :L, :B, C, invalid R, duplicate R
    assert!(tree
        .compile_host_selector_units_with_operator_grammar(
            &units("div"),
            false,
            false,
            Some(":Lfoo:div;:Lfoo:span;"),
            false,
            None,
        )
        .is_none());
    assert!(tree
        .compile_host_selector_units_with_operator_grammar(
            &units("div"),
            false,
            false,
            Some(":Bbar:1;:Bbar:0;"),
            false,
            None,
        )
        .is_none());
    assert!(tree
        .compile_host_selector_units_with_operator_grammar(
            &units("div"),
            false,
            false,
            Some("C>;C>;"),
            false,
            None,
        )
        .is_none());
    assert!(tree
        .compile_host_selector_units_with_operator_grammar(
            &units("div"),
            false,
            false,
            Some("R==00bad;"),
            false,
            None,
        )
        .is_none());
}
#[test]
fn tree_custom_tags_promotion_and_events_smoke() {
    // L1665-1673: >255 custom tags triggering tag_id_u32 promotion
    let mut html = String::from("<!DOCTYPE html><html><body><div>");
    for i in 0..265 {
        html.push_str(&format!("<x-tag-{i}></x-tag-{i}>"));
    }
    html.push_str("</div></body></html>");
    let mut tree = Tree::parse(&html);
    let last = tree.get_elements_by_tag_name("x-tag-264");
    assert_eq!(last.len(), 1);

    // L1112-1133: early return in chunked handle scan
    let first = tree.query_selector("x-tag-2");
    assert!(first.is_some());

    // L2189-2194: Ready -> Cold attr cache transition on mutation
    let target = last[0];
    tree.set_attribute(target, "data-k", "v1");
    let _ = tree.query_selector("[data-k='v1']");
    tree.set_attribute(target, "data-k", "v2");

    // events Dom + Event
    let mut dom = Dom::parse("<div><button>ok</button></div>");
    let btn = dom.tree.get_elements_by_tag_name("button")[0];
    let mut ev = Event::new("click", true, true);
    assert!(dom.dispatch_event(btn, &mut ev));
}
