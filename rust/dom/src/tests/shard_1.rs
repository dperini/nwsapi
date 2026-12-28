#![allow(
    clippy::all,
    clippy::pedantic,
    unused_imports,
    unused_variables,
    unused_mut,
    unused_assignments,
    dead_code
)]
use crate::Tree;

#[test]
pub(crate) fn compiled_closest_none_and_snapshot_queries() {
    let mut tree = Tree::parse(
        r#"<div id="root"><section class="alpha beta"><p id="dup">1</p><span id="dup">2</span></section></div>"#,
    );
    let p = tree.query_selector("p").unwrap();
    let sel = tree.compile_selector(".nonexistent").unwrap();
    assert_eq!(sel.closest(&tree, p), None);

    // Exercise queries.
    assert_eq!(tree.query_selector_all(".alpha.beta").len(), 1);
    assert!(tree.get_element_by_id("dup").is_some());
    assert_eq!(tree.query_selector_all("#dup").len(), 2);
    assert_eq!(tree.get_elements_by_tag_name("section").len(), 1);

    let mut xml_tree = Tree::parse("");
    let root = xml_tree.root();
    let el = xml_tree.create_element("CustomTag");
    xml_tree.append_child(root, el);
    assert_eq!(xml_tree.get_elements_by_tag_name("CustomTag").len(), 1);
}

#[test]
pub(crate) fn query_of_type_and_ancestor_bloom_and_has() {
    let tree = Tree::parse(
        r#"<main><article class="card"><em class="badge">x</em><span>1</span><p>a</p><span>2</span></article><div class="other"><span>3</span></div></main>"#,
    );
    // nth-of-type / nth-last-of-type / first-of-type / last-of-type
    assert_eq!(tree.query_selector_all("span:first-of-type").len(), 2);
    assert_eq!(tree.query_selector_all("span:last-of-type").len(), 2);
    assert_eq!(tree.query_selector_all("span:nth-of-type(2)").len(), 1);
    assert_eq!(tree.query_selector_all("span:nth-last-of-type(2)").len(), 1);

    // Ancestor bloom filter rejection (k >= 2, no shadow scope)
    assert_eq!(tree.query_selector_all("nav article span").len(), 0);

    // class_has_parts (.card:has(.badge))
    assert_eq!(tree.query_selector_all(".card:has(.badge)").len(), 1);
    assert_eq!(tree.query_selector_all(".other:has(.badge)").len(), 0);
}

#[test]
pub(crate) fn query_cold_buf_and_xml_attr_and_qcache() {
    let tree =
        Tree::parse(r#"<div class="a b" data-x="1"><span class="c" id="s1">hi</span></div>"#);
    assert_eq!(tree.query_selector_all(".a[data-x='1']").len(), 1);
    assert_eq!(tree.query_selector_all("div.a > span.c").len(), 1);
    assert_eq!(tree.query_selector_all("#s1").len(), 1);

    // XML case-sensitive attribute matching
    let mut xml = Tree::parse("");
    let root = xml.root();
    let node = xml.create_element("Item");
    xml.set_attribute(node, "DataKey", "Val");
    xml.append_child(root, node);
    let _ = xml.query_selector_all("[DataKey='Val']");
    let _ = xml.query_selector_all("[datakey='Val']");

    // Overflow QCACHE_SLOTS to hit cache clear
    for i in 0..70 {
        let q = format!("div[data-k='{i}']");
        let _ = tree.query_selector_all(&q);
    }
}

#[test]
pub(crate) fn selector_set_unsnapshot_and_soa_filters() {
    use crate::SelectorSet;

    // Unsnapshotted tree: hits Self::ancestor_bloom_of(tree, node) and bloom pruning.
    let tree = Tree::parse(r#"<main><section><p id="p1" class="c1">hi</p></section></main>"#);
    let _p = tree.query_selector("#p1").unwrap();
    let set = SelectorSet::compile(&["nav section p", "main section p.c1"]).unwrap();
    let _m1 = set.match_all(&tree, None);
    let _c1 = set.match_all_flat(&tree, None);

    // Snapshotted tree with >65 classes and >65 attributes to exercise cls_hi, neg_hi, attr_bloom, and ancestor_bloom in SOA.
    let mut html = String::from("<div class=\"");
    for i in 0..70 {
        if i > 0 {
            html.push(' ');
        }
        html.push_str(&format!("k{i}"));
    }
    html.push('"');
    for i in 0..70 {
        html.push_str(&format!(" data-a{i}=\"1\""));
    }
    html.push_str(
        "><span id=\"s1\" class=\"k0\">a</span><p class=\"k68\" data-a68=\"1\">b</p></div>",
    );
    html.push_str("<nav><p class=\"k68\" data-a68=\"1\">c</p></nav>");

    let big = Tree::parse(&html);
    let big_set = SelectorSet::compile(&[
        "div > span#s1.k68",
        "div > p.k68:not(.k69)[data-a68][data-a69]",
        "div > p.k68",
        "main p.k68",
    ])
    .unwrap();
    let _ = big_set.match_all(&big, None);
}

#[test]
pub(crate) fn query_cold_buf_siblings_and_snapshot_uppercase_prefixed() {
    // Cold buffer adjacent/general sibling misses and missing class attribute.
    let tree = Tree::parse(r#"<div>text<span class="a">1</span><b>2</b><p class="b">3</p></div>"#);
    assert_eq!(tree.query_selector_all("h1 + span.a").len(), 0);
    assert_eq!(tree.query_selector_all("span.missing + b").len(), 0);
    assert_eq!(tree.query_selector_all("h1 ~ p.b").len(), 0);

    // Snapshot with uppercase tag name (linearGradient) and prefixed attribute (xlink:href).
    let svg_tree = Tree::parse(
        r##"<svg><defs><linearGradient id="g1"></linearGradient></defs><use xlink:href="#g1"></use></svg>"##,
    );
    assert_eq!(svg_tree.query_selector_all("linearGradient").len(), 1);
}

#[test]
pub(crate) fn query_cold_buf_first_and_all_variants() {
    let html = r#"<div id="wrap"><section class="c1 c2" data-x="1"><p id="p1" class="c1">a</p><span class="c2" data-x="2">b</span></section></div>"#;

    // Fresh Tree per query to hit cold_buf_query_first / cold_buf_query_all.
    let _ = Tree::parse(html).query_selector("#p1");
    let _ = Tree::parse(html).query_selector("#missing");
    let _ = Tree::parse(html).query_selector("div > section > #p1[data-x]");
    let _ = Tree::parse(html).query_selector(".c1");
    let _ = Tree::parse(html).query_selector(".c1.c2");
    let _ = Tree::parse(html).query_selector("div > section.c1[data-x]");
    let _ = Tree::parse(html).query_selector(".missing");
    let _ = Tree::parse(html).query_selector("span");
    let _ = Tree::parse(html).query_selector("div > section > span[data-x='2']");
    let _ = Tree::parse(html).query_selector("article");

    let _ = Tree::parse(html).query_selector_all("div > section > .c1[data-x]");
    let _ = Tree::parse(html).query_selector_all("section.c1");
    let _ = Tree::parse(html).query_selector_all("div > section.c1");
    let _ = Tree::parse(html).query_selector_all("span[data-x='2']");
    let _ = Tree::parse(html).query_selector_all("div > section > span[data-x='2']");
}

#[test]
pub(crate) fn query_snapshot_bloom_has_and_qcache() {
    let tree = Tree::parse(
        r##"<main><div class="a"><section class="b"><article class="c"><p class="d">x</p></article></section></div><div class="anchor"><span class="witness">w</span></div><svg><use xlink:href="#g"></use><linearGradient id="g"></linearGradient></svg></main>"##,
    );
    // Force snapshot build and exercise ancestor bloom rejection + class_has_parts.
    let _ = tree.query_selector_all("main div.a section.b article.c p.d");
    let _ = tree.query_selector_all("main div.missing section.b article.c p.d");
    let _ = tree.query_selector_all(".anchor:has(.witness)");
    let _ = tree.query_selector_all(".anchor:has(> .witness)");
    let _ = tree.query_selector_all("use:has(*)");

    // Evict QCACHE_SLOTS.
    for i in 0..70 {
        let sel = format!("[data-qcache-{i}]");
        let _ = tree.query_selector_all(&sel);
    }
}

#[test]
pub(crate) fn query_of_type_form_table_and_xml() {
    let tree = Tree::parse(
        r#"<div><a>1</a><b>2</b><a>3</a><b>4</b><a>5</a></div>
        <table><tr><td>1</td></tr><tr><td><table><tr><td>nested</td></tr></table></td></tr></table>
        <form><button type="button">b</button><button type="submit">s</button><select disabled><optgroup><option>o</option></optgroup></select></form>"#,
    );
    let _ = tree.query_selector_all("a:first-of-type");
    let _ = tree.query_selector_all("a:last-of-type");
    let _ = tree.query_selector_all("a:nth-of-type(2)");
    let _ = tree.query_selector_all("a:nth-last-of-type(2)");
    let _ = tree.query_selector_all("option:disabled");
    let _ = tree.query_selector_all("button:default");
    let _ = tree.query_selector_all("table tr");

    let mut xml = Tree::parse("");
    let root = xml.root();
    let el = xml.create_element("Item");
    xml.set_attribute(el, "Data-Key", "Val");
    xml.append_child(root, el);
    let _ = xml.query_selector_all(r#"[Data-Key="Val"]"#);
    let _ = xml.query_selector_all(":host-context");
}
