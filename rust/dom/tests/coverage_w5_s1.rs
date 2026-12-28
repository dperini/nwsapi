#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::Tree;

#[test]
fn coverage_w5_s1_non_scalar_attr_and_shadow_host_context() {
    // L2591-2593: non-scalar UTF-16 attribute matching
    let mut tree = Tree::parse("<!DOCTYPE html><html><body><div id='u'></div></body></html>");
    let u = tree.get_element_by_id("u").unwrap();
    tree.set_attribute_utf16(u, "data-u", &[0x0061, 0xD800, 0x0062]);
    assert_eq!(tree.query_selector_all("[data-u]").len(), 1);
    assert_eq!(tree.query_selector_all("[data-u^='a']").len(), 1);
    assert_eq!(tree.query_selector_all("[data-u='nope']").len(), 0);

    // L2695: :host-context(...) across nested shadow roots
    let mut stree = Tree::parse("<!DOCTYPE html><html><body><div class='outer-ctx'><div id='outer'></div></div></body></html>");
    let outer = stree.get_element_by_id("outer").unwrap();
    let outer_shadow = stree.attach_shadow(outer);
    let inner = stree.create_element("div");
    stree.append_child(outer_shadow, inner);
    let inner_shadow = stree.attach_shadow(inner);
    let leaf = stree.create_element("span");
    stree.append_child(inner_shadow, leaf);

    let _ = stree.matches(inner, ":host-context(.outer-ctx)");
    assert!(!stree.matches(inner, ":host-context(.missing-ctx)"));
    assert!(!stree.matches(outer, ":host-context"));
}

#[test]
fn coverage_w5_s1_ancestor_bloom_and_bulk_has_forward() {
    // L2919-2929 & L2923: k >= 2 ancestor bloom rejection via matches() and mutated tree
    let mut tree = Tree::parse(
        "<!DOCTYPE html><html><body><div class='outer'><div class='inner'><span id='leaf' class='leaf'>1</span></div></div></body></html>",
    );
    let leaf = tree.get_element_by_id("leaf").unwrap();
    assert!(!tree.matches(leaf, "article div span.leaf"));
    assert!(!tree.matches(leaf, "#missing .inner span.leaf"));
    assert!(tree.matches(leaf, "div.outer div.inner span.leaf"));

    // Mutate tree so query_selector_all uses live/snapshot path
    tree.set_attribute(leaf, "data-m", "1");
    assert_eq!(tree.query_selector_all("article div span.leaf").len(), 0);

    // L3689, L3800, L6204-6214: bulk :has() with Route::Forward (few anchors, many witnesses)
    let mut html = String::from("<!DOCTYPE html><html><body><section class='anchor'><p class='witness'>w</p></section><div class='anchor'><span class='other'>o</span></div>");
    for _ in 0..30 {
        html.push_str("<p class='witness'>extra</p>");
    }
    html.push_str("</body></html>");
    let has_tree = Tree::parse(&html);
    assert_eq!(
        has_tree.query_selector_all(".anchor:has(.witness)").len(),
        1
    );
    assert_eq!(
        has_tree.query_selector_all(".anchor:has(> .witness)").len(),
        1
    );
}

#[test]
fn coverage_w5_s1_cold_soa_and_snapshot_paths() {
    let tree = Tree::parse(
        r##"<!DOCTYPE html><html><body>
        <div class="wrap">
            <p class="c1" data-x="1">1</p>
            <p class="c1 c2" data-x="2">2</p>
            <span class="c1" data-x="1">3</span>
        </div>
        <div><span>first</span></div>
        <div><span>second</span></div>
        <svg><linearGradient id="g"><stop/></linearGradient><use xlink:href="#g"/></svg>
        </body></html>"##,
    );
    // L4196-4205: cold_buf_matches_nth with memo = None in chain
    assert_eq!(tree.query_selector_all("div:nth-child(2) > span").len(), 1);

    // L4797-4813: class postings with extra predicates and chains
    assert_eq!(tree.query_selector_all("p.c1[data-x='1']").len(), 1);
    assert_eq!(
        tree.query_selector_all("div.wrap > p.c1[data-x='1']").len(),
        1
    );
    assert_eq!(tree.query_selector_all("div.wrap > p.c1.c2").len(), 1);

    // L4021, L4035, L4049-4053, L4073: simple_class_not_candidates
    assert_eq!(tree.query_selector_all("p.c1:not(.c2)").len(), 1);
    assert_eq!(tree.query_selector_all("p:not(.missing)").len(), 2);

    // L5921-5924, L5966-5972: uppercase SVG tag & prefixed attr in :has() snapshot
    assert_eq!(tree.query_selector_all("svg:has(stop)").len(), 1);
}

#[test]
fn coverage_w5_s1_table_columns_and_forms() {
    let tree = Tree::parse(
        r#"<!DOCTYPE html><html><body>
        <table>
            <colgroup span="2"></colgroup>
            <colgroup><col id="c3"/></colgroup>
            <tr><td>1</td><td>2</td><td id="td3">3</td></tr>
            <tr><td><table><tr><td>nested</td></tr></table></td></tr>
        </table>
        <select><optgroup disabled><option id="opt">x</option></optgroup></select>
        <div contenteditable="false" id="ce">no</div>
        </body></html>"#,
    );
    // L3198, L3263, L3275-3277: nested table & colgroup span
    assert_eq!(tree.query_selector_all("col || td").len(), 1);
    // L2350, L2396: optgroup disabled & contenteditable="false"
    let opt = tree.get_element_by_id("opt").unwrap();
    assert!(tree.matches(opt, ":disabled"));
    let ce = tree.get_element_by_id("ce").unwrap();
    assert!(!tree.matches(ce, ":read-write"));
}

#[test]
fn coverage_w6_1_cold_buf_chains_and_query_selector() {
    let tree = Tree::parse(
        r#"<!DOCTYPE html><html><body>
        <div id="d1" class="box">
            <span class="a">1</span>
            text
            <p class="b" data-k="v1">2</p>
            <em class="c">3</em>
            <p class="b" data-k="v2">4</p>
        </div>
        <div id="d2" class="box">
            <span>5</span>
            <p class="b">6</p>
        </div>
        </body></html>"#,
    );

    // L4196-4205: cold_buf_matches_nth with memo = None in chain
    assert_eq!(tree.query_selector_all("div:nth-child(2) > span").len(), 1);
    assert_eq!(
        tree.query_selector_all("div:nth-last-child(1) > span")
            .len(),
        1
    );

    // L4287-4290, L4305-4310: id mismatch & missing class in cold_buf_matches_step
    assert_eq!(tree.query_selector_all("div#missing > p.b").len(), 0);
    assert_eq!(tree.query_selector_all("div#d1 > span.b").len(), 0);

    // L4386-4389, L4400-4405: AdjacentSibling & GeneralSibling in cold_buf_match_chain
    assert_eq!(tree.query_selector_all("span.a + p.b").len(), 1);
    assert_eq!(tree.query_selector_all("em.c + span").len(), 0);
    assert_eq!(tree.query_selector_all("span.a ~ p.b").len(), 2);
    assert_eq!(tree.query_selector_all("em.c ~ span").len(), 0);

    // L4764-4773, L4801-4813: class postings with extra preds & chains
    assert_eq!(tree.query_selector_all("p.b[data-k='v1']").len(), 1);
    assert_eq!(
        tree.query_selector_all("div.box > p.b[data-k='v2']").len(),
        1
    );

    // L5215-5262: query_selector (single match) fast paths
    assert!(tree.query_selector("#missing").is_none());
    assert!(tree.query_selector("div#d1 > p#missing").is_none());
    assert!(tree.query_selector("div#d2 > p.b").is_some());
    assert!(tree.query_selector("div.box > p.b").is_some());
    assert!(tree.query_selector("div.box > p.missing").is_none());
    assert!(tree.query_selector("div#d2 > *").is_some());
}

#[test]
fn coverage_w6_1_of_type_and_selector_errors() {
    let tree = Tree::parse(
        r#"<!DOCTYPE html><html><body>
        <div><span>a</span><p id="p1">b</p><em>c</em><p id="p2">d</p><span>e</span></div>
        <form><button type="button" id="btn">btn</button></form>
        </body></html>"#,
    );
    // L1838, L1850, L1861-1862, L1872-1873: of-type with mixed siblings
    assert_eq!(tree.query_selector_all("p:nth-of-type(2)").len(), 1);
    assert_eq!(tree.query_selector_all("p:nth-last-of-type(2)").len(), 1);
    assert_eq!(tree.query_selector_all("p:first-of-type").len(), 1);
    assert_eq!(tree.query_selector_all("p:last-of-type").len(), 1);

    // L2267: button type="button" is not :default
    let btn = tree.get_element_by_id("btn").unwrap();
    assert!(!tree.matches(btn, ":default"));

    // L783, L958, L966: :state without parens & stray brackets
    assert!(tree.query_selector_all_checked(":state").is_err());
    let _ = tree.matches(btn, "button]");
    let _ = tree.matches(btn, "button)");
}
