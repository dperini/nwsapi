#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::Tree;

#[test]
fn shard1_public_query_and_adapter_coverage() {
    let tree = Tree::parse(
        "<!DOCTYPE html><html><body>\
        <div id=\"root\" class=\"c1 c2\" data-x=\"alpha beta\" lang=\"en-US\">\
          <span class=\"item\">a</span>\
          <p class=\"item\">b</p>\
        </div>\
        </body></html>",
    );

    assert!(tree.get_element_by_id("root").is_some());
    assert_eq!(
        tree.query_selector_all("div.c1[data-x~=\"alpha\"]").len(),
        1
    );
    assert_eq!(tree.query_selector_all("div:has(> span.item)").len(), 1);
    assert_eq!(tree.query_selector_all("span, p").len(), 2);

    let u16_sel: Vec<u16> = "div.c1[lang|=\"en\"]".encode_utf16().collect();
    assert_eq!(tree.query_selector_all_units(&u16_sel).len(), 1);
    assert!(tree.query_selector_units(&u16_sel).is_some());
}
